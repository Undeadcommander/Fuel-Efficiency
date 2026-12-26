/**
 * The movement of the top bar's dropdowns, which are one shape with the button they belong to: opening, the button
 * stretches down and widens into the card; another button, and the same card slides over and takes the new size; closing,
 * it folds back into its button. At rest none of this is there: the card and the neck above it are plain CSS (BarDropdown.css).
 * While it moves (`data-moving` on the wrap) a stand-in shape and neck are drawn instead, and the card's content is
 * uncovered in step with them.
 */
import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

/** As long as closing takes: the popover stays in the page until then. */
export const LEAVE_MS = 290;
const EDGE = 16;
/** Past the button on a side: the neck's curve (8px) and the card's corner (14px) fit in it. */
const ROOM = 22;
const RADIUS = 14;
const SETTLE = 'cubic-bezier(0.2, 0.85, 0.25, 1)';

interface Box {
  l: number;
  w: number;
  h: number;
}

const css = (b: Box) => ({ left: `${b.l}px`, width: `${b.w}px`, height: `${b.h}px` });
/** What of a card at `at` the moving shape `s` covers. */
const uncover = (s: Box, at: Box) => `inset(0 ${at.l + at.w - s.l - s.w}px ${at.h - s.h}px ${s.l - at.l}px round ${RADIUS}px)`;
const between = (a: Box, b: Box, t: number): Box => ({ l: a.l + (b.l - a.l) * t, w: a.w + (b.w - a.w) * t, h: a.h + (b.h - a.h) * t });

const canMove = () =>
  typeof Element.prototype.animate === 'function' &&
  !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches &&
  // A screen change animates the cards itself (morph.ts).
  !['screen', 'trip'].includes(document.documentElement.dataset.morph ?? '');

export interface TabMotion {
  card: RefObject<HTMLDivElement | null>;
  shape: RefObject<HTMLElement | null>;
  neck: RefObject<HTMLElement | null>;
  /** Call before showing another dropdown in place of the open one: remembers where it is, and leaves its text to fade. */
  beforeSwitch: () => void;
}

/** `shown`: which dropdown is in the page; `leaving`: it is on its way out; `wrap`: holds the bar and the card;
 * `trigger`: the button it belongs to. */
export function useTabMotion(shown: string | undefined, leaving: boolean, wrap: RefObject<HTMLDivElement | null>, trigger: RefObject<HTMLElement | null>): TabMotion {
  const card = useRef<HTMLDivElement>(null);
  const shape = useRef<HTMLElement>(null);
  const neck = useRef<HTMLElement>(null);
  const running = useRef<Animation[]>([]);
  const before = useRef<{ shown?: string; leaving: boolean }>({ leaving: false });
  const from = useRef<{ shape: Box; neck: Box } | undefined>(undefined);
  const ghost = useRef<HTMLElement | undefined>(undefined);
  /** Where the card is moving to. */
  const goal = useRef<Box | undefined>(undefined);

  const boxOf = (el: HTMLElement): Box => {
    const r = el.getBoundingClientRect();
    return { l: r.left - wrap.current!.getBoundingClientRect().left, w: r.width, h: r.height };
  };
  const now = () => {
    const moving = wrap.current?.dataset.moving !== undefined;
    return { shape: boxOf(moving ? shape.current! : card.current!), neck: boxOf(moving ? neck.current! : trigger.current!) };
  };
  const halt = () => {
    for (const a of running.current) a.cancel();
    running.current = [];
    ghost.current?.remove();
    ghost.current = undefined;
    if (wrap.current) delete wrap.current.dataset.moving;
  };

  const play = (el: Element, frames: Keyframe[], ms: number, delay = 0, easing = SETTLE, fill: FillMode = 'backwards') => {
    running.current.push(el.animate(frames, { duration: ms, delay, easing, fill }));
  };
  /** Back to plain CSS once everything has arrived. */
  const rest = () => {
    const mine = running.current;
    void Promise.all(mine.map((a) => a.finished)).then(
      () => running.current === mine && halt(),
      () => undefined, // cancelled by the next move
    );
  };

  /** Under its button, inside the window. */
  const place = useCallback(() => {
    const c = card.current;
    const t = trigger.current;
    if (!c || !t || !wrap.current) return;
    const first = t.offsetLeft === 0;
    c.classList.toggle('is-first', first);
    neck.current?.classList.toggle('is-first', first);
    shape.current?.classList.toggle('is-first', first);
    c.style.minWidth = `${t.offsetWidth + (first ? ROOM : 2 * ROOM)}px`;
    const room = window.innerWidth - EDGE - wrap.current.getBoundingClientRect().left - c.offsetWidth;
    c.style.left = `${first ? 0 : Math.max(0, Math.min(t.offsetLeft - ROOM, room))}px`;
  }, [wrap, trigger]);

  useLayoutEffect(() => {
    const was = before.current;
    before.current = { shown, leaving };
    if (!shown) return halt();
    if (was.shown === shown && was.leaving === leaving) return;
    const c = card.current;
    const t = trigger.current;
    if (!c || !t || !wrap.current || !shape.current || !neck.current) return;
    const start = from.current ?? (was.shown ? now() : undefined);
    from.current = undefined;
    const old = ghost.current;
    ghost.current = undefined;
    halt();
    ghost.current = old;
    if (!leaving) place();
    if (!canMove()) return;

    const tab: Box = { l: t.offsetLeft, w: t.offsetWidth, h: 0 };
    const full = boxOf(c);
    wrap.current.dataset.moving = '';

    if (leaving) {
      const back = 'cubic-bezier(0.4, 0, 0.2, 1)';
      const s = start!.shape;
      const n = start!.neck;
      play(shape.current, [css(s), css(tab)], 260, 0, back, 'both');
      play(neck.current, [{ left: `${n.l}px`, width: `${n.w}px`, transform: 'none' }, { left: `${tab.l}px`, width: `${tab.w}px`, transform: 'scaleY(0)' }], 60, 220, 'ease-in', 'both');
      play(c, [{ clipPath: uncover(s, full) }, { clipPath: uncover(tab, full) }], 260, 0, back, 'both');
      play(c, [{ opacity: 1 }, { opacity: 0 }], 180, 0, 'ease-out', 'both');
      return;
    }

    goal.current = full;
    Object.assign(shape.current.style, css(full));
    Object.assign(neck.current.style, { left: `${tab.l}px`, width: `${tab.w}px` });
    const sideways = start ? Math.sign(full.l - start.shape.l) * 18 : 0;
    if (start) {
      const { shape: s, neck: n } = start;
      play(shape.current, [css(s), css(full)], 360);
      play(neck.current, [{ left: `${n.l}px`, width: `${n.w}px` }, { left: `${tab.l}px`, width: `${tab.w}px` }], 360);
      play(c, [{ clipPath: uncover(s, full) }, { clipPath: uncover(full, full) }], 360);
      if (old) {
        const at = boxOf(old);
        play(old, [{ clipPath: uncover(s, at) }, { clipPath: uncover(full, at) }], 360);
        play(old, [{ opacity: 1 }, { opacity: 0 }], 90, 0, 'linear', 'both');
      }
    } else {
      const ease = 'cubic-bezier(0.3, 0.7, 0.2, 1)';
      const half = { ...between(tab, full, 0.35), h: full.h * 0.5 };
      play(neck.current, [{ transform: 'scaleY(0)' }, { transform: 'none' }], 110, 0, 'ease-out');
      play(shape.current, [css(tab), { ...css(half), offset: 0.3 }, css(full)], 400, 80, ease);
      play(c, [{ clipPath: uncover(tab, full) }, { clipPath: uncover(half, full), offset: 0.3 }, { clipPath: uncover(full, full) }], 400, 80, ease);
    }
    // The rows come up one after the other.
    [...(c.querySelector(':scope > :not(.scroll-rail)')?.children ?? [])].forEach((row, i) => {
      const first = { opacity: 0, transform: sideways ? `translateX(${sideways}px)` : 'translateY(10px)' };
      play(row, [first, { opacity: 1, transform: 'none' }], 260, (start ? 70 : 150) + Math.min(i, 7) * 28);
    });
    rest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, leaving]);

  // The button's text, the bar or the window can change while a card is open.
  useLayoutEffect(() => {
    if (!shown || leaving) return;
    const again = () => {
      const c = card.current;
      if (!c || !shape.current || !neck.current) return;
      const moving = wrap.current?.dataset.moving !== undefined;
      if (moving && goal.current && Math.abs(c.offsetHeight - goal.current.h) < 1) return;
      const at = moving ? now() : undefined;
      if (at) halt();
      place();
      if (!at) return;
      // Its content arrived on the way: on to the new size from where the shape is.
      const full = boxOf(c);
      goal.current = full;
      wrap.current!.dataset.moving = '';
      Object.assign(shape.current.style, css(full));
      play(shape.current, [css(at.shape), css(full)], 260);
      play(neck.current, [{ left: `${at.neck.l}px`, width: `${at.neck.w}px`, transform: 'none' }, { transform: 'none' }], 260);
      play(c, [{ clipPath: uncover(at.shape, full) }, { clipPath: uncover(full, full) }], 260);
      rest();
    };
    window.addEventListener('resize', again);
    const seen = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(again);
    if (trigger.current) seen?.observe(trigger.current);
    if (wrap.current) seen?.observe(wrap.current);
    if (card.current) seen?.observe(card.current);
    return () => {
      window.removeEventListener('resize', again);
      seen?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, leaving, place, wrap, trigger]);

  const beforeSwitch = useCallback(() => {
    const c = card.current;
    if (!c || !wrap.current || !shape.current || !neck.current || !trigger.current || !canMove()) return;
    from.current = now();
    // A lifeless copy of the old text, so that only one form is ever live.
    const copy = c.cloneNode(true) as HTMLElement;
    for (const el of [copy, ...copy.querySelectorAll('*')]) for (const a of ['id', 'name', 'for']) el.removeAttribute(a);
    copy.classList.add('tb-ghost');
    copy.setAttribute('aria-hidden', 'true');
    copy.inert = true;
    copy.style.width = `${c.offsetWidth}px`;
    ghost.current?.remove();
    ghost.current = copy;
    wrap.current.append(copy);
    copy.scrollTop = c.scrollTop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wrap, trigger]);

  return { card, shape, neck, beforeSwitch };
}
