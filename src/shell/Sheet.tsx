/**
 * The card of a map screen on a phone: it lies over the bottom of the map and is dragged between three heights (a peek at
 * its title, half the screen, all of it below the top row). On a desktop the same element is an ordinary floating card.
 *
 * The card is as high as what is seen of it and scrolls its own content, like any card; a finger on it moves it by touch
 * events. It used to be a see-through scroller as big as the screen (`pointer-events: none`) that the browser's own
 * scrolling moved: iPhones do not scroll such an element, so there the sheet was stuck. Don't go back to that; Chrome's
 * phone emulation does not show the difference.
 *
 * Which way a touch goes is decided at its first move, the only one Safari lets a page take over:
 * - on the handle, or while the card is not all the way up: it moves the card (up past the top it goes on into the content)
 * - all the way up: the browser scrolls the content, and a pull down from the content's beginning lowers the card
 * - sideways, or in a list with a scrollbar of its own: not ours, unless that list is at its end and lets go of it (`overscroll-behavior`)
 *
 * Markup: the card (`className="sheet"`, the ref) holds one <SheetCard>. The part that stays in view at the lowest height ends
 * at the element marked `data-peek` (else the `.ws-title`). `data-sheet` on the card says which height it is at.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import './Sheet.css';
import { TYPED, typing } from './typing';

export type SheetAt = 'peek' | 'half' | 'full';

/** The three heights, px. */
export type SheetSizes = Record<SheetAt, number>;

/** Where the card was and what it showed. */
export interface SheetPlace {
  at: SheetAt;
  top: number;
}

/** A finger faster than this when it lets go throws the card to the next height, px/ms. */
const FLICK = 0.35;

/** Where the card goes when it is let go at height `h`, moving up at `v`. */
export function sheetStop(h: number, v: number, s: SheetSizes, stops: readonly SheetAt[]): SheetAt {
  if (v > FLICK) return stops.find((at) => s[at] > h) ?? 'full';
  if (v < -FLICK) return stops.filter((at) => s[at] < h).pop() ?? 'peek';
  return stops.reduce((best, at) => (Math.abs(s[at] - h) < Math.abs(s[best] - h) ? at : best));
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
/** How fast it glides to its height: the spring's frequency, 1/ms. */
const PULL = 0.016;
const FRAME_MS = 24;
/** A touch is a tap until it has moved this far, px; the first says which way it goes. */
const MOVED = 3;
const DRAGGED = 8;
/** Pulled this far past the content's beginning by the browser itself (Safari): meant to lower the card. */
const OVERPULL = 40;
/** The handle and a label, which stay above a field that is typed in; and where there is no room for those (TIGHT_H). */
const FIELD_TOP = 64;
const TIGHT_FIELD_TOP = 8;
/** The tallest foot that sticks to the card's lower edge, with its band: with less room it would lie over the title. */
const FOOT_H = 100;
/** Less than this between the top row and the keyboard (a phone on its side): the card takes the row's place too, so that
 *  the field and some suggestions fit. `data-tight` on the page, see Sheet.css and TopBar.css. */
const TIGHT_H = 220;
/** iPhones may still move the page for the field this long after the keyboard came, ms. */
const KEYBOARD_MS = 600;

const calm = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

/** What the on-screen keyboard takes from the bottom of the window (which stays as high as it was). */
function keyboardHeight(): number {
  const v = window.visualViewport;
  if (!v || Math.abs(v.scale - 1) > 0.01) return 0;
  const h = window.innerHeight - v.height - v.offsetTop;
  return h > 80 ? Math.round(h) : 0; // less is a browser's bar coming or going
}

/** The scroller of its own that a touch began in (suggestions under an address, a long list), if any. */
function ownScroller(target: EventTarget | null, card: HTMLElement): Element | undefined {
  for (let el = target instanceof Element ? target : null; el && el !== card; el = el.parentElement)
    if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  return undefined;
}

/** Whether a finger moving up (or down) has nothing left to scroll in it, and it lets the card go on from there. */
function atItsEnd(list: Element, up: boolean): boolean {
  if (getComputedStyle(list).overscrollBehaviorY !== 'auto') return false;
  return up ? list.scrollTop + list.clientHeight >= list.scrollHeight - 1 : list.scrollTop < 1;
}

export interface Sheet {
  /** False on a desktop, where the card does not move. */
  on: boolean;
  at: SheetAt;
  /** `now`: without gliding there, when an animation of the whole card (morph.ts) already shows the way. */
  go: (at: SheetAt, now?: boolean) => void;
  /** Other content in the card: shows its beginning, without moving the card itself. */
  toTop: () => void;
  /** Where it is, for `backTo`. */
  place: () => SheetPlace;
  /** Back to where it was before. */
  backTo: (place: SheetPlace) => void;
  /** What it hides of the map (RouteMap's `covered`). The same at full height as at half, so the map stays put. */
  covered: { left: number; top: number; bottom: number } | undefined;
}

/** The middle height, as a share of the room below the top row. The same on every screen, so that the card stands still
 *  while its content changes from one to the next. */
const HALF = 0.54;
/** How high the last screen's card was as it went, and when: the next one starts there. */
let left = { h: 0, at: -Infinity };
const NEXT_MS = 1000;

/** After a reload: the height it was at, from the picture of the last screen while that is up (lastScreen.ts). */
const beforeReload = () => document.querySelector<HTMLElement>('#last-screen .sheet')?.dataset.sheet as SheetAt | undefined;

export function useSheet(cardRef: RefObject<HTMLElement | null>, on: boolean): Sheet {
  const [at, setAt] = useState<SheetAt>(() => (on && low() ? 'full' : (on && beforeReload()) || 'half'));
  const atRef = useRef(at);
  // Before it is measured: what it will come to, so the map starts out right.
  const [cover, setCover] = useState(() => ({ peek: 80, half: Math.round((window.innerHeight - ROW_H) * HALF), ...across() }));
  /** Moves the card to the height it is at; set while it is on. */
  const glide = useRef<((v?: number, now?: boolean) => void) | undefined>(undefined);

  const settle = useCallback(
    (next: SheetAt) => {
      atRef.current = next;
      const el = cardRef.current;
      if (el) {
        el.dataset.sheet = next;
        // Lowered away from a field: its keyboard goes too. At the lowest height the title shows, whatever was read before.
        const field = document.activeElement;
        if (next !== 'full' && field instanceof HTMLElement && field.matches(TYPED) && el.contains(field)) field.blur();
        if (next === 'peek') el.scrollTop = 0;
      }
      setAt(next);
    },
    [cardRef],
  );

  useLayoutEffect(() => {
    const el = cardRef.current;
    const room = el?.parentElement;
    if (!on || !el || !room) return;
    const body = el.querySelector<HTMLElement>(':scope > .sheet-card');
    if (!body) return;
    const root = document.documentElement;
    const sizes: SheetSizes = { peek: 0, half: 0, full: 0 };
    /** Its height now. */
    let h = 0;
    /** What the keyboard covers of it, below that. */
    let under = 0;
    let frame = 0;
    /** The map's credits ride on the sheet's edge, up to half the screen. */
    let credits: HTMLElement | null = null;
    const follow = () => {
      el.toggleAttribute('data-low', h < sizes.peek + 56);
      el.toggleAttribute('data-footless', h < sizes.peek + FOOT_H);
      if (!credits?.isConnected) credits = room.querySelector<HTMLElement>('.leaflet-control-attribution');
      if (credits) credits.style.transform = window.innerWidth >= SIDE_W ? '' : `translateY(${-Math.min(h, sizes.half)}px)`;
    };
    const put = (next: number) => {
      const was = h;
      h = Math.min(sizes.full, Math.max(sizes.peek, next));
      if (h !== was) window.dispatchEvent(new Event('sheetmove')); // what floats over a button in it closes
      el.style.height = `${h + under}px`;
      follow();
    };
    const hold = () => {
      cancelAnimationFrame(frame);
      frame = 0;
    };
    /** A spring that starts at the finger's speed `v` (px/ms, up) and stops when it is there. */
    glide.current = (v = 0, now = false) => {
      hold();
      if (now || calm() || Math.abs(sizes[atRef.current] - h) < 1) return put(sizes[atRef.current]);
      const from = h - sizes[atRef.current];
      // Its own clock: a frame that takes long (a new screen being built) holds it up instead of making it jump.
      let ms = 0;
      let last = 0;
      const step = (t: number) => {
        ms += last ? Math.min(FRAME_MS, t - last) : 0;
        last = t;
        const off = (from + (v + PULL * from) * ms) * Math.exp(-PULL * ms);
        if (Math.abs(off) < 0.5 || off * from < 0) {
          frame = 0;
          return put(sizes[atRef.current]);
        }
        frame = requestAnimationFrame(step);
        put(sizes[atRef.current] + off);
      };
      frame = requestAnimationFrame(step);
    };

    interface Drag {
      x: number;
      y: number;
      /** The card's height and how far its content was scrolled when the finger came down. */
      h: number;
      top: number;
      grab: boolean;
      /** The list with a scrollbar of its own that it began in. */
      list?: Element;
      /** Ours, the browser's, or not known yet. */
      ours?: boolean;
      moved: number;
      lastY: number;
      lastT: number;
      v: number;
    }
    let drag: Drag | undefined;

    const measure = () => {
      const keyboard = keyboardHeight();
      const all = room.clientHeight - ROW_H;
      if (all <= 0) return;
      const tight = keyboard > 0 && all - keyboard < TIGHT_H;
      const full = Math.max(1, (tight ? room.clientHeight : all) - keyboard);
      root.toggleAttribute('data-tight', tight);
      root.style.setProperty('--keyboard', `${keyboard}px`);
      const mark = body.querySelector('[data-peek], .ws-title');
      const title = Math.round(mark ? mark.getBoundingClientRect().bottom - body.getBoundingClientRect().top + 14 : 96);
      const peek = Math.min(title, Math.round(full / 2));
      const mid = Math.max(Math.round(all * HALF), Math.min(title, all));
      // It goes on behind the keyboard, which takes a moment to slide in: ending above it, the map would show in between.
      under = keyboard;
      el.style.paddingBottom = keyboard ? `${keyboard}px` : '';
      const first = sizes.full === 0;
      if (first || sizes.full !== full || sizes.peek !== peek || sizes.half !== Math.min(mid, full)) {
        Object.assign(sizes, { peek, half: Math.min(mid, full), full });
        if (low() && atRef.current === 'half') settle('full'); // turned on its side
        const before = first && !calm() && performance.now() - left.at < NEXT_MS ? left.h : 0;
        if (before) {
          put(before);
          glide.current?.();
        } else if (first || (!frame && !drag?.ours)) put(sizes[atRef.current]);
      }
      const { side, top } = across();
      // iPhones resize the page too while the keyboard is there: the map stays as it was.
      if (first || !typing()) setCover((c) => (c.peek === peek && c.half === mid && c.side === side && c.top === top ? c : { peek, half: mid, side, top }));
      follow();
    };

    const start = (x: number, y: number, target: EventTarget | null, t: number) => {
      const grab = target instanceof Element && Boolean(target.closest('.sheet-grab'));
      if (!grab && target instanceof Element && target.closest('[popover]')) return; // floats over the card
      const list = grab ? undefined : ownScroller(target, el);
      const moving = frame !== 0 || Math.abs(h - sizes[atRef.current]) > 1;
      hold(); // caught on its way
      drag = { x, y, h, top: Math.max(0, el.scrollTop), grab, list, ours: moving || undefined, moved: 0, lastY: y, lastT: t, v: 0 };
    };
    /** Whether the card took the move. */
    const move = (x: number, y: number, t: number, cancelable: boolean): boolean => {
      if (!drag || drag.ours === false) return false;
      const up = drag.y - y;
      drag.moved = Math.max(drag.moved, Math.abs(up), Math.abs(x - drag.x));
      if (drag.ours === undefined) {
        if (drag.moved < MOVED) return false;
        const sideways = Math.abs(x - drag.x) > Math.abs(up);
        const content = !drag.grab && atRef.current === 'full' && (up > 0 || drag.top > 0);
        const inList = drag.list && !atItsEnd(drag.list, up > 0);
        drag.ours = !sideways && !content && !inList && cancelable;
        if (!drag.ours) return false;
      }
      if (t > drag.lastT) drag.v = 0.6 * ((drag.lastY - y) / (t - drag.lastT)) + 0.4 * drag.v;
      drag.lastY = y;
      drag.lastT = t;
      // Up: the card first, then its content. Down: the other way round, unless it is held by its handle.
      const down = drag.grab ? up : Math.min(0, drag.top + up);
      put(drag.h + (up > 0 ? up : down));
      if (up > 0) el.scrollTop = drag.top + Math.max(0, drag.h + up - sizes.full);
      else if (!drag.grab) el.scrollTop = Math.max(0, drag.top + up);
      return true;
    };
    /** Over a keyboard, or on a phone on its side, there is no room for a middle height. */
    const stops = (): SheetAt[] => (low() || sizes.full - sizes.half < 80 ? ['peek', 'full'] : ['peek', 'half', 'full']);
    /** Whether it was a drag, and so not a tap. */
    const end = (t: number): boolean => {
      const d = drag;
      drag = undefined;
      if (!d) return false;
      if (!d.ours) {
        if (atRef.current === 'full' && el.scrollTop < -OVERPULL) goRef.current('half');
        return false;
      }
      const v = t - d.lastT > 80 ? 0 : d.v;
      if (d.moved >= DRAGGED) settle(sheetStop(h, v, sizes, stops()));
      glide.current?.(v);
      return d.moved >= DRAGGED;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length > 1) return void end(e.timeStamp);
      start(e.touches[0].clientX, e.touches[0].clientY, e.target, e.timeStamp);
      followTouch(e.target);
    };
    const onTouchMove = (e: TouchEvent) => {
      const took = move(e.touches[0].clientX, e.touches[0].clientY, e.timeStamp, e.cancelable);
      // Below its top the browser has nothing to scroll (Sheet.css): a tap that trembles there stays a tap.
      // A list of its own would go on scrolling by itself.
      if (took && e.cancelable && (atRef.current === 'full' || drag?.list || (drag?.moved ?? 0) >= DRAGGED)) e.preventDefault();
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (end(e.timeStamp) && e.cancelable) e.preventDefault(); // no click on what was under the finger
    };
    // A row that is replaced under the finger still gets the rest of the touch, but no longer passes it on to the card.
    let lost: AbortController | undefined;
    const followTouch = (target: EventTarget | null) => {
      lost?.abort();
      if (!(target instanceof Element)) return;
      lost = new AbortController();
      const only = (then: (e: TouchEvent) => void) => (e: Event) => {
        if (!el.contains(target)) then(e as TouchEvent);
      };
      target.addEventListener('touchmove', only(onTouchMove), { passive: false, signal: lost.signal });
      target.addEventListener('touchend', only(onTouchEnd), { signal: lost.signal });
      target.addEventListener('touchcancel', only(onTouchEnd), { signal: lost.signal });
    };
    // A mouse in a narrow window: by the handle.
    let clicks = true;
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      const grab = e.target instanceof Element ? e.target.closest('.sheet-grab') : null;
      if (!grab) return;
      clicks = true;
      grab.setPointerCapture(e.pointerId);
      start(e.clientX, e.clientY, grab, e.timeStamp);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') move(e.clientX, e.clientY, e.timeStamp, true);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') clicks = !end(e.timeStamp);
    };
    const onClick = (e: globalThis.MouseEvent) => {
      if (!clicks) e.stopPropagation();
      clicks = true;
    };

    const onFocus = (e: FocusEvent) => {
      if (!(e.target instanceof Element) || !body.contains(e.target)) return;
      // The keyboard takes half the screen: a field that is typed in gets the whole sheet.
      if (e.target.matches(TYPED)) {
        if (atRef.current !== 'full') goRef.current('full');
      } else if (atRef.current === 'peek' && !e.target.matches('.sheet-grab, h1, h2') && e.target.matches(':focus-visible')) goRef.current('half');
    };
    // Something in the content was brought into view while only the title shows (find in page, a screen reader).
    const onScroll = () => {
      if (atRef.current === 'peek' && !drag && el.scrollTop > 8) goRef.current('half');
    };
    let visible = window.visualViewport?.height ?? 0;
    let cameAt = -Infinity;
    /** The keyboard came or went: the card ends above it, with the field and room for its suggestions in view. */
    const onKeyboard = () => {
      const before = visible;
      visible = window.visualViewport?.height ?? 0;
      measure();
      if (visible < before - 80) cameAt = performance.now();
      const field = document.activeElement;
      if (performance.now() - cameAt > KEYBOARD_MS || !keyboardHeight() || !field?.matches(TYPED)) return;
      // Also a field in the top row's own card.
      const card = field.closest<HTMLElement>('.sheet, .tb-sheet');
      if (!card) return;
      if (card === el) glide.current?.(0, true); // still on its way up, it would not scroll as far as it has to
      const top = Math.max(card.getBoundingClientRect().top, window.visualViewport?.offsetTop ?? 0);
      card.scrollTop += field.getBoundingClientRect().top - top - (root.hasAttribute('data-tight') ? TIGHT_FIELD_TOP : FIELD_TOP);
    };

    el.dataset.sheet = atRef.current;
    measure();
    const seen = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    seen?.observe(room);
    seen?.observe(body);
    // Another page in the card may have its title elsewhere without being any taller.
    const swapped = new MutationObserver(measure);
    swapped.observe(body, { childList: true, subtree: true });
    // The map may arrive later than the sheet.
    const map = new MutationObserver(() => {
      follow();
      if (credits) map.disconnect();
    });
    const beside = room.querySelector(':scope > :is(.ws-map, .start-map)');
    if (beside) map.observe(beside, { childList: true, subtree: true });
    const off = new AbortController();
    const { signal } = off;
    el.addEventListener('touchstart', onTouchStart, { passive: true, signal });
    el.addEventListener('touchmove', onTouchMove, { passive: false, signal });
    el.addEventListener('touchend', onTouchEnd, { signal });
    el.addEventListener('touchcancel', onTouchEnd, { signal });
    el.addEventListener('pointerdown', onPointerDown, { signal });
    el.addEventListener('pointermove', onPointerMove, { signal });
    el.addEventListener('pointerup', onPointerUp, { signal });
    el.addEventListener('pointercancel', onPointerUp, { signal });
    el.addEventListener('click', onClick, { capture: true, signal });
    el.addEventListener('focusin', onFocus, { signal });
    el.addEventListener('scroll', onScroll, { passive: true, signal });
    el.addEventListener('focusout', () => window.setTimeout(() => signal.aborted || measure(), KEYBOARD_MS), { signal });
    window.visualViewport?.addEventListener('resize', onKeyboard, { signal });
    window.visualViewport?.addEventListener('scroll', onKeyboard, { signal });
    return () => {
      left = { h, at: performance.now() };
      hold();
      off.abort();
      lost?.abort();
      seen?.disconnect();
      swapped.disconnect();
      map.disconnect();
      glide.current = undefined;
      if (credits) credits.style.transform = '';
      el.style.height = '';
      el.style.paddingBottom = '';
      el.removeAttribute('data-low');
      el.removeAttribute('data-footless');
      root.removeAttribute('data-tight');
      root.style.removeProperty('--keyboard');
      delete el.dataset.sheet;
    };
  }, [cardRef, on, settle]);

  const go = useCallback(
    (next: SheetAt, now = false) => {
      if (!on || !cardRef.current) return;
      settle(next === 'half' && low() ? 'full' : next);
      glide.current?.(0, now);
    },
    [cardRef, on, settle],
  );
  const goRef = useRef(go);
  goRef.current = go;
  const toTop = useCallback(() => {
    if (cardRef.current) cardRef.current.scrollTop = 0;
  }, [cardRef]);
  const place = useCallback((): SheetPlace => ({ at: atRef.current, top: cardRef.current?.scrollTop ?? 0 }), [cardRef]);
  const backTo = useCallback(
    (to: SheetPlace) => {
      go(to.at);
      if (cardRef.current) cardRef.current.scrollTop = to.top;
    },
    [cardRef, go],
  );

  const bottom = at === 'peek' ? cover.peek : cover.half;
  const covered = useMemo(
    () => (!on ? undefined : cover.side ? { left: at === 'peek' ? 0 : SIDE_COVER, top: cover.top, bottom: at === 'peek' ? cover.peek : 0 } : { left: 0, top: cover.top, bottom }),
    [on, cover, at, bottom],
  );
  return useMemo(() => ({ on, at, go, toTop, place, backTo, covered }), [on, at, go, toTop, place, backTo, covered]);
}

export function SheetCard({ sheet, children }: { sheet: Sheet; children: ReactNode }) {
  const { on, at, go } = sheet;
  // Low down, a tap anywhere on the title brings the card back. A dialog opened from the card reports its taps here too: not those.
  const onClick = (e: MouseEvent) => {
    if (on && at === 'peek' && e.currentTarget.contains(e.target as Node) && !(e.target as Element).closest('a, button, input, select, textarea, summary, label')) go('half');
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const up = e.key === 'ArrowUp';
    go(at === 'half' ? (up ? 'full' : 'peek') : at === 'full' && low() && !up ? 'peek' : at === (up ? 'full' : 'peek') ? at : 'half');
  };
  return (
    <div className="sheet-card" onClick={onClick}>
      {on && (
        <button
          type="button"
          className="sheet-grab"
          aria-expanded={at !== 'peek'}
          aria-label={at === 'peek' ? 'Show details' : 'Show more map'}
          onKeyDown={onKey}
          onClick={() => go(at === 'half' || (at === 'full' && low()) ? 'peek' : 'half')}
        />
      )}
      {children}
    </div>
  );
}
