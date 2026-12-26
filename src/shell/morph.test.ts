// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NARROW_QUERY } from '../features/drives/useIsNarrow';
import { morph, morphSoon } from './morph';

type Doc = { startViewTransition?: unknown };
const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  delete (document as unknown as Doc).startViewTransition;
  delete document.documentElement.dataset.morph;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('morph', () => {
  it('just applies the change where the browser cannot animate it, or the user asked for less motion', () => {
    const update = vi.fn();
    morph(update, 'screen');
    expect(update).toHaveBeenCalledTimes(1);
    const start = vi.fn();
    (document as unknown as Doc).startViewTransition = start;
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    morph(update, 'screen');
    expect(update).toHaveBeenCalledTimes(2);
    expect(start).not.toHaveBeenCalled();
  });

  it('captures nothing on a phone, but still waits a moment for the next screen', async () => {
    const start = vi.fn();
    (document as unknown as Doc).startViewTransition = start;
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === NARROW_QUERY }));
    const update = vi.fn();
    morph(update, 'screen');
    expect(update).toHaveBeenCalledTimes(1);
    let loaded = () => {};
    morphSoon(() => new Promise<void>((r) => (loaded = r)), update, 'screen');
    await settle();
    expect(update).toHaveBeenCalledTimes(1);
    loaded();
    await settle();
    expect(update).toHaveBeenCalledTimes(2);
    expect(start).not.toHaveBeenCalled();
  });

  it('says so when only one of the two screens shows its main card', () => {
    (document as unknown as Doc).startViewTransition = (cb: () => void) => {
      cb();
      return { ready: Promise.resolve(), finished: new Promise<void>(() => {}) };
    };
    const named = getComputedStyle;
    vi.stubGlobal('getComputedStyle', (el: Element) =>
      el.className === 'ws-panel' ? { getPropertyValue: () => (el.parentElement!.className === 'folded' ? 'none' : 'main-card') } : named(el),
    );
    const show = (html: string) => () => void (document.body.innerHTML = html);
    show('<div class="folded"><div class="ws-panel"></div></div>')();
    morph(show('<div><div class="ws-panel"></div></div>'), 'screen');
    expect(document.documentElement.dataset.morphSolo).toBe('');
    morph(show('<div><div class="ws-panel"></div></div>'), 'screen');
    expect(document.documentElement.dataset.morphSolo).toBeUndefined();
  });

  it('names what moves only while it runs, and a newer change keeps its own name', async () => {
    const ends: Array<() => void> = [];
    (document as unknown as Doc).startViewTransition = (cb: () => void) => {
      cb();
      return { ready: Promise.reject(new Error('skipped')), finished: new Promise<void>((r) => ends.push(r)) };
    };
    const update = vi.fn();
    morph(update, 'screen');
    morph(update, 'trip');
    expect(update).toHaveBeenCalledTimes(2);
    ends[0]();
    await settle();
    expect(document.documentElement.dataset.morph).toBe('trip');
    ends[1]();
    await settle();
    expect(document.documentElement.dataset.morph).toBeUndefined();
  });
});
