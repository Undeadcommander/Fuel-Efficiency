/**
 * The card of a map screen on a phone: it lies over the bottom of the map and is dragged between three heights (a peek at
 * its title, half the screen, all of it below the top row). On a desktop the same element is an ordinary floating card.
 *
 * The drag is the browser's own scrolling, so it follows the finger and glides like any page: the card sits in a
 * see-through scroller as big as the screen, below an empty room, and scroll snapping stops it at the three heights. Past
 * the last one the same gesture scrolls the card's content. Touches beside the card go through to the map.
 *
 * Markup: the scroller (`className="sheet"`, the ref) holds one <SheetCard>. The part that stays in view at the lowest height ends
 * at the element marked `data-peek` (else the `.ws-title`). `data-sheet` on the scroller says which height it is at.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import './Sheet.css';

export type SheetAt = 'peek' | 'half' | 'full';

export interface SheetSizes {
  /** The scroller's height: the sheet at its highest. */
  port: number;
  peek: number;
  half: number;
}

/** How far the scroller is scrolled at each height. */
export const sheetTop = (at: SheetAt, { port, peek, half }: SheetSizes): number => (at === 'peek' ? 0 : at === 'half' ? half - peek : port - peek);

/** The height it is at, or nearest to while it moves. */
export function sheetAt(top: number, s: SheetSizes): SheetAt {
  const up = s.peek + top;
  if (up >= (s.half + s.port) / 2) return 'full';
  return up >= (s.peek + s.half) / 2 ? 'half' : 'peek';
}

/** From this width the sheet is a column at the left (a phone on its side, a small tablet): Sheet.css. */
const SIDE_W = 600;
const SIDE_COVER = 424;
/** Narrower than this there is a third row beside that column (Sheet.css). */
const SIDE_ROOM_W = 780;
/** The top row; and that with the map's own controls below it (--chip-h and --edge on a phone) and half a marker. */
const ROW_H = 72;
const TOP_COVER = 146;
const THIRD_ROW_H = 60;
/** Whether it is a column, and what lies over the map's top then. */
const across = () => ({ side: window.innerWidth >= SIDE_W, top: window.innerWidth >= SIDE_W && window.innerWidth < SIDE_ROOM_W ? TOP_COVER + THIRD_ROW_H : TOP_COVER });
/** Too low to show anything useful at half height. */
const LOW_WINDOW_H = 500;
const low = () => window.innerHeight <= LOW_WINDOW_H;
/** No scroll event for this long: it has come to rest. */
const REST_MS = 120;

const TYPED = 'input:not([type=checkbox], [type=radio], [type=range], [type=button], [type=submit], [type=file]), textarea';

const calm = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

export interface Sheet {
  /** False on a desktop, where the card does not move. */
  on: boolean;
  at: SheetAt;
  /** `now`: without gliding there, when an animation of the whole card (morph.ts) already shows the way. */
  go: (at: SheetAt, now?: boolean) => void;
  /** Other content in the card: shows its beginning, without moving the card itself. */
  toTop: () => void;
  /** Back to where the scroller was before, at once. */
  backTo: (top: number) => void;
  /** What it hides of the map (RouteMap's `covered`). The same at full height as at half, so the map stays put. */
  covered: { left: number; top: number; bottom: number } | undefined;
}

/** `half`: the middle height, as a share of the room below the top row. */
export function useSheet(scroller: RefObject<HTMLElement | null>, on: boolean, half = 0.52): Sheet {
  const [at, setAt] = useState<SheetAt>(() => (on && low() ? 'full' : 'half'));
  const atRef = useRef(at);
  // Before it is measured: what it will come to, so the map starts out right.
  const [cover, setCover] = useState(() => ({ peek: 80, half: Math.round((window.innerHeight - ROW_H) * half), ...across() }));
  const sizes = useRef<SheetSizes>({ port: 0, peek: 0, half: 0 });

  /** On its way up for a field: the browser scrolling that field into view may stop it halfway. */
  const rising = useRef(false);

  const settle = useCallback(
    (next: SheetAt) => {
      atRef.current = next;
      if (scroller.current) scroller.current.dataset.sheet = next;
      setAt(next);
    },
    [scroller],
  );

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!on || !el || typeof ResizeObserver === 'undefined') return;
    const card = el.querySelector<HTMLElement>(':scope > .sheet-card');
    if (!card) return;
    /** The map's credits ride on the sheet's edge, up to half the screen. */
    let credits: HTMLElement | null = null;
    const follow = () => {
      const s = sizes.current;
      const up = s.peek + el.scrollTop;
      el.toggleAttribute('data-low', up < s.peek + 56);
      if (!credits?.isConnected) credits = el.parentElement?.querySelector<HTMLElement>('.leaflet-control-attribution') ?? null;
      if (credits) credits.style.transform = window.innerWidth >= SIDE_W ? '' : `translateY(${-Math.min(up, s.half)}px)`;
    };
    const measure = () => {
      const old = sizes.current;
      const port = el.clientHeight;
      const mark = card.querySelector('[data-peek], .ws-title');
      const peek = Math.round(mark ? mark.getBoundingClientRect().bottom - card.getBoundingClientRect().top + 14 : 96);
      const now = { port, peek: Math.min(peek, Math.round(port / 2)), half: Math.max(Math.round(port * half), Math.min(peek, port)) };
      if (port <= 0) return;
      const first = old.port === 0;
      if (first || now.port !== old.port || now.peek !== old.peek || now.half !== old.half) {
        const inContent = el.scrollTop - sheetTop('full', old);
        sizes.current = now;
        el.style.setProperty('--sheet-peek', `${now.peek}px`);
        el.style.setProperty('--sheet-half', `${now.half}px`);
        // Stay where it was: at the same height, and at the same place in the content.
        el.scrollTop = sheetTop(atRef.current, now) + (!first && atRef.current === 'full' ? Math.max(0, inContent) : 0);
        const { side, top } = across();
        setCover((c) => (c.peek === now.peek && c.half === now.half && c.side === side && c.top === top ? c : { peek: now.peek, half: now.half, side, top }));
      }
      follow();
    };
    let rest = 0;
    const onScroll = () => {
      follow();
      window.clearTimeout(rest);
      rest = window.setTimeout(() => {
        const now = sheetAt(el.scrollTop, sizes.current);
        const again = rising.current && now !== 'full' && card.contains(document.activeElement);
        rising.current = false;
        if (again) goRef.current('full');
        else settle(now);
      }, REST_MS);
    };
    // The keyboard takes half the screen: a field that is typed in gets the whole sheet.
    const onFocus = (e: FocusEvent) => {
      if (!(e.target instanceof Element) || !e.target.matches(TYPED)) return;
      if (atRef.current !== 'full') goRef.current('full');
      rising.current = true;
    };
    const onHand = () => {
      rising.current = false; // moved by the user from here on
    };
    const seen = new ResizeObserver(measure);
    el.dataset.sheet = atRef.current;
    measure();
    seen.observe(el);
    seen.observe(card);
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('touchmove', onHand, { passive: true });
    el.addEventListener('wheel', onHand, { passive: true });
    card.addEventListener('focusin', onFocus);
    // Another page in the card may have its title elsewhere without being any taller.
    const swapped = new MutationObserver(measure);
    swapped.observe(card, { childList: true, subtree: true });
    // The map may arrive later than the sheet.
    const map = new MutationObserver(() => {
      follow();
      if (credits) map.disconnect();
    });
    const beside = el.parentElement?.querySelector(':scope > :is(.ws-map, .start-map)');
    if (beside) map.observe(beside, { childList: true, subtree: true });
    return () => {
      seen.disconnect();
      swapped.disconnect();
      map.disconnect();
      window.clearTimeout(rest);
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('touchmove', onHand);
      el.removeEventListener('wheel', onHand);
      card.removeEventListener('focusin', onFocus);
      if (credits) credits.style.transform = '';
      delete el.dataset.sheet;
      sizes.current = { port: 0, peek: 0, half: 0 };
    };
  }, [scroller, on, half, settle]);

  const go = useCallback(
    (next: SheetAt, now = false) => {
      const el = scroller.current;
      if (!on || !el) return;
      rising.current = false; // asked for: not to be taken back for a field that still has the focus
      const to = next === 'half' && low() ? 'full' : next;
      settle(to);
      el.scrollTo?.({ top: sheetTop(to, sizes.current), behavior: now || calm() ? 'auto' : 'smooth' });
    },
    [scroller, on, settle],
  );
  const goRef = useRef(go);
  goRef.current = go;
  const toTop = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const top = on ? sheetTop('full', sizes.current) : 0;
    if (el.scrollTop > top) el.scrollTop = top;
  }, [scroller, on]);

  const backTo = useCallback(
    (top: number) => {
      const el = scroller.current;
      if (!el) return;
      rising.current = false; // the field is gone
      if (on) settle(sheetAt(top, sizes.current));
      el.scrollTop = top;
    },
    [scroller, on, settle],
  );

  const bottom = at === 'peek' ? cover.peek : cover.half;
  const covered = useMemo(
    () => (!on ? undefined : cover.side ? { left: at === 'peek' ? 0 : SIDE_COVER, top: cover.top, bottom: at === 'peek' ? cover.peek : 0 } : { left: 0, top: cover.top, bottom }),
    [on, cover, at, bottom],
  );
  return useMemo(() => ({ on, at, go, toTop, backTo, covered }), [on, at, go, toTop, backTo, covered]);
}

export function SheetCard({ sheet, children }: { sheet: Sheet; children: ReactNode }) {
  const { on, at, go } = sheet;
  // Low down, a tap anywhere on the title brings the card back. A dialog opened from the card reports its taps here too: not those.
  const onClick = (e: MouseEvent) => {
    if (on && at === 'peek' && e.currentTarget.contains(e.target as Node) && !(e.target as Element).closest('a, button, input, select, textarea, summary, label')) go('half');
  };
  return (
    <>
      {on && (
        <>
          <i className="sheet-stop" aria-hidden />
          <div className="sheet-room" aria-hidden />
        </>
      )}
      <div className="sheet-card" onClick={onClick}>
        {on && (
          <button
            type="button"
            className="sheet-grab"
            aria-expanded={at !== 'peek'}
            aria-label={at === 'peek' ? 'Show details' : 'Show more map'}
            onClick={() => go(at === 'half' || (at === 'full' && low()) ? 'peek' : 'half')}
          />
        )}
        {children}
      </div>
    </>
  );
}
