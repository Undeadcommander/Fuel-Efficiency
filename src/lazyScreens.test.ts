// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { Component, createElement, Suspense, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { afterPageLoad, whenOnline, whenOnlineWithin } from './lazyImport';
import { retryableLazy, shouldPrefetchLikelyNext, shouldPrefetchScreens, shouldPrefetchStyleStep } from './lazyScreens';

class Catch extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? createElement('div', null, 'load-failed') : this.props.children;
  }
}

describe('prefetch network gating', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('allows both StyleStep and heavy screen prefetch when Network Information API is absent or fast 4g', () => {
    vi.stubGlobal('navigator', { ...navigator, connection: undefined });
    expect(shouldPrefetchStyleStep()).toBe(true);
    expect(shouldPrefetchScreens()).toBe(true);

    vi.stubGlobal('navigator', {
      ...navigator,
      connection: { saveData: false, effectiveType: '4g', downlink: 10, rtt: 50 },
    });
    expect(shouldPrefetchStyleStep()).toBe(true);
    expect(shouldPrefetchScreens()).toBe(true);
  });

  it('trusts effectiveType over a fresh browser\'s low downlink estimate for the heavy chunks', () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      connection: { saveData: false, effectiveType: '4g', downlink: 1.25, rtt: 100 },
    });
    expect(shouldPrefetchScreens()).toBe(true);
  });

  it('warms the next steps on every link except Save-Data and 2G', () => {
    for (const effectiveType of ['4g', '3g']) {
      vi.stubGlobal('navigator', { ...navigator, onLine: true, connection: { saveData: false, effectiveType, downlink: 0.3 } });
      expect(shouldPrefetchLikelyNext()).toBe(true);
    }
    for (const connection of [{ saveData: true, effectiveType: '4g' }, { effectiveType: '2g' }, { effectiveType: 'slow-2g' }]) {
      vi.stubGlobal('navigator', { ...navigator, onLine: true, connection });
      expect(shouldPrefetchLikelyNext()).toBe(false);
    }
  });

  it('a preload made without a connection waits for one instead of being dropped', async () => {
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    let ran = false;
    const waiting = whenOnline().then(() => {
      ran = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(ran).toBe(false);
    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await waiting;
    expect(ran).toBe(true);
  });

  it('shares one listener while offline, and a check someone waits on gives up after its time limit', async () => {
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    const add = vi.spyOn(window, 'addEventListener');
    const a = whenOnline();
    const b = whenOnline();
    expect(a).toBe(b);
    expect(add.mock.calls.filter(([type]) => type === 'online')).toHaveLength(1);
    add.mockRestore();

    vi.useFakeTimers();
    const late = whenOnlineWithin(3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(late).resolves.toBe(false);
    const soon = whenOnlineWithin(3000);
    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await expect(soon).resolves.toBe(true);
    vi.useRealTimers();
    await a;
  });

  it('waits for the page load before speculative work, runs at once after it, and can be cancelled', () => {
    const readyState = vi.spyOn(document, 'readyState', 'get').mockReturnValue('interactive');
    const early = vi.fn();
    afterPageLoad(early);
    const cancelled = vi.fn();
    afterPageLoad(cancelled)();
    expect(early).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('load'));
    expect(early).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('load'));
    expect(early).toHaveBeenCalledTimes(1); // once only

    vi.useFakeTimers();
    const stuck = vi.fn();
    afterPageLoad(stuck, 10_000);
    vi.advanceTimersByTime(9_999);
    expect(stuck).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stuck).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('load'));
    expect(stuck).toHaveBeenCalledTimes(1);
    vi.useRealTimers();

    readyState.mockReturnValue('complete');
    const late = vi.fn();
    afterPageLoad(late);
    expect(late).toHaveBeenCalledTimes(1);
    readyState.mockRestore();
  });

  it('a second offline spell waits again instead of reusing the first, already-settled wait', async () => {
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    const first = whenOnline();
    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await first;

    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    let ran = false;
    const secondWait = whenOnline();
    expect(secondWait).not.toBe(first);
    const second = secondWait.then(() => {
      ran = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(ran).toBe(false);
    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await second;
    expect(ran).toBe(true);
  });

  it('allows tiny StyleStep preload on normal 3G while holding back heavy map/plan/drives chunks', () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      connection: { saveData: false, effectiveType: '3g', downlink: 1.0, rtt: 250 },
    });
    expect(shouldPrefetchStyleStep()).toBe(true);
    expect(shouldPrefetchScreens()).toBe(false);
  });

  it('skips all speculative prefetch on Save-Data, slow-2g, 2g, or extreme cellular lag/low downlink', () => {
    vi.stubGlobal('navigator', { ...navigator, connection: { saveData: true, effectiveType: '4g' } });
    expect(shouldPrefetchStyleStep()).toBe(false);
    expect(shouldPrefetchScreens()).toBe(false);

    vi.stubGlobal('navigator', { ...navigator, connection: { saveData: false, effectiveType: 'slow-2g' } });
    expect(shouldPrefetchStyleStep()).toBe(false);
    expect(shouldPrefetchScreens()).toBe(false);

    vi.stubGlobal('navigator', { ...navigator, connection: { saveData: false, effectiveType: '2g' } });
    expect(shouldPrefetchStyleStep()).toBe(false);
    expect(shouldPrefetchScreens()).toBe(false);

    // Chromium 2G emulation (50 kbps / 1200 ms RTT) can report effectiveType='3g' with tiny downlink & huge RTT.
    vi.stubGlobal('navigator', {
      ...navigator,
      connection: { saveData: false, effectiveType: '3g', downlink: 0.05, rtt: 1200 },
    });
    expect(shouldPrefetchStyleStep()).toBe(false);
    expect(shouldPrefetchScreens()).toBe(false);
  });

  it('retryableLazy fails once cleanly and retries the import only after reset()', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let calls = 0;
    const Screen = retryableLazy(async () => {
      calls++;
      if (calls === 1) throw new Error('chunk 404');
      return { default: () => createElement('div', null, 'loaded-ok') };
    });

    const first = render(createElement(Catch, null, createElement(Suspense, { fallback: 'loading' }, createElement(Screen))));
    expect(await screen.findByText('load-failed')).toBeTruthy();
    expect(calls).toBe(1);
    first.unmount();

    // Explicit reset replaces the rejected wrapper so remounting genuinely retries the import.
    Screen.reset();
    render(createElement(Catch, null, createElement(Suspense, { fallback: 'loading' }, createElement(Screen))));
    expect(await screen.findByText('loaded-ok')).toBeTruthy();
    expect(calls).toBe(2);
    errSpy.mockRestore();
  });

  it('a preloaded screen renders at once, with no Suspense fallback, from the same single import', async () => {
    let calls = 0;
    const Screen = retryableLazy(async () => {
      calls++;
      return { default: () => createElement('div', null, 'screen-ready') };
    });
    await Screen.preload();
    render(createElement(Suspense, { fallback: 'loading' }, createElement(Screen)));
    // Synchronously on the first render: a plain React.lazy would suspend (and React keeps a fallback up >= 300 ms).
    expect(screen.queryByText('loading')).toBeNull();
    expect(screen.getByText('screen-ready')).toBeTruthy();
    expect(calls).toBe(1);
  });

  it('a render during a preload joins it instead of importing twice', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const Screen = retryableLazy(async () => {
      calls++;
      await gate;
      return { default: () => createElement('div', null, 'joined') };
    });
    const preload = Screen.preload();
    render(createElement(Suspense, { fallback: 'loading' }, createElement(Screen)));
    expect(screen.getByText('loading')).toBeTruthy();
    release();
    await preload;
    expect(await screen.findByText('joined')).toBeTruthy();
    expect(calls).toBe(1);
  });

  it('a failed preload is forgotten, so the screen retries the import when it renders', async () => {
    let calls = 0;
    const Screen = retryableLazy(async () => {
      calls++;
      if (calls === 1) throw new Error('chunk 404');
      return { default: () => createElement('div', null, 'second-try') };
    });
    await expect(Screen.preload()).rejects.toThrow('chunk 404');
    render(createElement(Suspense, { fallback: 'loading' }, createElement(Screen)));
    expect(await screen.findByText('second-try')).toBeTruthy();
    expect(calls).toBe(2);
  });
});
