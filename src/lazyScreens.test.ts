// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { Component, createElement, Suspense, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { retryableLazy, shouldPrefetchScreens, shouldPrefetchStyleStep } from './lazyScreens';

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
});
