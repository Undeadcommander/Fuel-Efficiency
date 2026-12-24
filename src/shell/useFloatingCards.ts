/**
 * Where the cards of a `ws-float` screen go on a desktop (MapToggle.css does the placing). The strip sits beside the panel
 * when the panel is as tall as the window. When it is not, there would be a hole under it: then the strip is `free`, in the
 * middle of the window, and the panel ends above it and scrolls.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';

const GAP = 16; // --space-4
/** Below these the strip needs the panel's side of the window less than the panel does. */
const MIN_WINDOW_W = 1000;
const MIN_PANEL_H = 480;

export interface CardSizes {
  windowW: number;
  /** From the panel's top to the window's bottom gap. */
  roomH: number;
  /** All of the panel's content, also what it scrolls. */
  contentH: number;
  stripH: number;
}

/**
 * `fresh`: another road or window size. Otherwise a free strip stays free, so that it does not go back and forth as the
 * panel's tabs and rows open and close.
 */
export function stripIsFree({ windowW, roomH, contentH, stripH }: CardSizes, was: boolean, fresh: boolean): boolean {
  if (!stripH || windowW < MIN_WINDOW_W || roomH - stripH - GAP < MIN_PANEL_H) return false;
  return contentH < roomH - 8 || (was && !fresh);
}

/** `key`: what the cards show; another one places the strip afresh. `on`: false on a phone. */
export function useFloatingCards(root: RefObject<HTMLElement | null>, panel: RefObject<HTMLElement | null>, key: string, on: boolean): void {
  /** The strip that was placed before: a new one appears in its place instead of sliding there. */
  const placed = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    const card = panel.current;
    if (!on || !el || !card || typeof ResizeObserver === 'undefined') return;
    const strip = el.querySelector<HTMLElement>(':scope > .ws-strip');
    let size = '';
    const place = (first?: boolean) => {
      const now = `${el.clientWidth} ${el.clientHeight}`;
      const fresh = first === true || now !== size;
      size = now;
      const stripH = strip?.offsetHeight ?? 0;
      const was = el.dataset.strip === 'free';
      const free = stripIsFree(
        { windowW: el.clientWidth, roomH: el.clientHeight - card.offsetTop - GAP, contentH: card.scrollHeight, stripH },
        was,
        fresh,
      );
      el.style.setProperty('--strip-h', `${stripH}px`);
      if (free !== was) {
        const still = strip && placed.current !== strip ? [strip, card] : [];
        for (const s of still) s.style.transition = 'none';
        if (free) el.dataset.strip = 'free';
        else delete el.dataset.strip;
        for (const s of still) {
          void s.offsetWidth;
          s.style.transition = '';
        }
      }
      placed.current = strip;
      // For the tab in the middle of the panel's side.
      el.style.setProperty('--panel-h', `${card.offsetHeight}px`);
    };
    place(true);
    const seen = new ResizeObserver(() => place());
    for (const e of [el, card, strip]) if (e) seen.observe(e);
    return () => seen.disconnect();
  }, [root, panel, key, on]);
  useLayoutEffect(() => {
    if (!on && root.current) delete root.current.dataset.strip;
  }, [root, on]);
}
