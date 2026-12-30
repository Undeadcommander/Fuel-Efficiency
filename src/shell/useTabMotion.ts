/**
 * The movement of the top bar's dropdowns, which are one shape with the button they belong to: opening, the button
 * stretches down and widens into the card; another button, and the same card slides over and takes the new size; closing,
 * it folds back into its button. At rest none of this is there: the card and the neck above it are plain CSS (BarDropdown.css).
 * While it moves (`data-moving` on the wrap) a stand-in shape and neck are drawn instead, and the card's content is
 * uncovered in step with them. Between the button and the card, opening and closing, the button's own round bottom
 * stretches across the gap (`--reach`, drawn by the button marked `data-tab`), and the card takes over from there.
 */
import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

/** As long as closing takes: the popover stays in the page until then. */
export const LEAVE_MS = 290;
const EDGE = 16;
/** Past the button on a side: the neck's curve (8px) and the card's corner (14px) fit in it. */
const ROOM = 22;
const RADIUS = 14;
/** How long the button's bottom takes to stretch across the gap, and back. */
const REACH_MS = 90;
const BACK_MS = 80;
/** The card's outline and shadow, not there yet: the button's stretched bottom has none. */
const noEdge = (shape: Element) => getComputedStyle(shape).boxShadow.replace(/[a-z-]+\([^)]*\)/g, 'transparent');
const EDGE_MS = 60;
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

/** The room beside the neck, to the ends of the bar and of the card. */
type Gaps = Record<'--bar-l' | '--bar-r' | '--card-l' | '--card-r', number>;
const gapsOf = (neck: Box, card: Box, barWidth: number): Gaps => ({
  '--bar-l': neck.l,
  '--bar-r': barWidth - neck.l - neck.w,
  '--card-l': neck.l - card.l,
  '--card-r': card.l + card.w - neck.l - neck.w,
});
/** How round a corner is with that much room: the corner and the neck's curve share what there is. */
const roundness = (gap: number) => (gap < 1 ? 0 : Math.min(1, gap / ROOM));
/** The same while the room changes evenly from stop to stop: also a frame where it starts or stops being enough. */
const roundnessFrames = (name: string, stops: { gap: number; offset: number }[]): Keyframe[] =>
  stops.flatMap(({ gap, offset }, i) => {
    const frame = { [name]: String(roundness(gap)), offset };
    const next = stops[i + 1];
    if (!next || gap < ROOM === next.gap < ROOM || gap === ROOM || next.gap === ROOM) return [frame];
    return [frame, { [name]: '1', offset: offset + ((ROOM - gap) / (next.gap - gap)) * (next.offset - offset) }];
  });

const canMove = () =>
  typeof Element.prototype.animate === 'function' &&
  !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches &&
  // A screen change animates the cards itself (morph.ts).
  !['screen', 'trip'].includes(document.documentElement.dataset.morph ?? '');

export interface TabMotion {
  card: RefObject<HTMLDivElement | null>;
  shape: RefObject<HTMLElement | null>;
  neck: RefObject<HTMLElement | null>;
  /** Call before showing another dropdown in place of the open one: remembers where it is. */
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
  const from = useRef<ReturnType<typeof now> | undefined>(undefined);
  /** Where the card is moving to, and its button's place then. */
  const goal = useRef<{ card: Box; tab: Box } | undefined>(undefined);
  /** The button marked as the one the card belongs to, until it has folded away. */
  const tabbed = useRef<HTMLElement | undefined>(undefined);
  /** The one before it, whose stretched bottom is still going back up. */
  const retreating = useRef<HTMLElement | undefined>(undefined);
  const markTab = (el?: HTMLElement | null, retreats = false) => {
    const old = tabbed.current;
    if (old && old !== el) {
      if (retreats) retreating.current = old;
      else delete old.dataset.tab;
    }
    tabbed.current = el ?? undefined;
    if (!el) return;
    el.dataset.tab = '';
    const ends = barGaps(boxOf(el));
    el.style.setProperty('--end-l', String(roundness(ends['--bar-l']!)));
    el.style.setProperty('--end-r', String(roundness(ends['--bar-r']!)));
  };

  const boxOf = (el: HTMLElement): Box => {
    const r = el.getBoundingClientRect();
    return { l: r.left - wrap.current!.getBoundingClientRect().left, w: r.width, h: r.height };
  };
  /** Nothing if its button is gone: the bar leaves one out where it is short, and has others on another screen. */
  const now = () => {
    const moving = wrap.current?.dataset.moving !== undefined;
    if (!trigger.current?.offsetWidth && !moving) return undefined;
    return {
      shape: boxOf(moving ? shape.current! : card.current!),
      neck: boxOf(moving ? neck.current! : trigger.current!),
      /** There is no card yet, or no more: how far the button's bottom reaches. */
      reach: moving && getComputedStyle(neck.current!).opacity === '0' ? Number(getComputedStyle(tabbed.current!).getPropertyValue('--reach')) || 0 : undefined,
      /** The card's outline and shadow, and how much its content has faded. */
      edge: getComputedStyle(shape.current!).boxShadow,
      opacity: Number(getComputedStyle(card.current!).opacity),
    };
  };
  /** `keepRows`: the card's rows stay as far in as they are, and go on coming in. */
  const halt = (keepRows = false) => {
    const ours = [wrap.current, card.current, shape.current, neck.current, tabbed.current];
    const stays = (a: Animation) => keepRows && !ours.includes((a.effect as KeyframeEffect).target as HTMLElement);
    for (const a of running.current) if (!stays(a)) a.cancel();
    running.current = running.current.filter(stays);
    if (!keepRows && retreating.current) {
      if (retreating.current !== tabbed.current) delete retreating.current.dataset.tab;
      retreating.current = undefined;
    }
    if (wrap.current) delete wrap.current.dataset.moving;
  };

  const play = (el: Element, frames: Keyframe[], ms: number, delay = 0, easing = SETTLE, fill: FillMode = 'backwards') => {
    running.current.push(el.animate(frames, { duration: ms, delay, easing, fill }));
  };
  /** Back to plain CSS once everything has arrived. */
  const rest = () => {
    const mine = running.current;
    void Promise.all(mine.map((a) => a.finished)).then(
      () => {
        if (running.current !== mine) return;
        halt();
        place(); // the window can have changed on the way
      },
      () => undefined, // cancelled by the next move
    );
  };

  const barWidth = () => boxOf(wrap.current!.querySelector<HTMLElement>('.tb-summary')!).w;
  /** The corners beside the neck, along with it. */
  const playCorners = (stops: { gaps: Partial<Gaps>; offset: number }[], ms: number, delay?: number, easing?: string, fill?: FillMode) => {
    for (const name of Object.keys(stops[0]!.gaps) as (keyof Gaps)[]) {
      play(wrap.current!, roundnessFrames(name, stops.map((s) => ({ gap: s.gaps[name]!, offset: s.offset }))), ms, delay, easing, fill);
    }
  };
  const setCorners = (gaps?: Gaps) => {
    for (const name of ['--bar-l', '--bar-r', '--card-l', '--card-r'] as const) {
      if (gaps) wrap.current?.style.setProperty(name, String(roundness(gaps[name])));
      else wrap.current?.style.removeProperty(name);
    }
  };

  const cardGaps = (n: Box, b: Box): Partial<Gaps> => {
    const { '--card-l': l, '--card-r': r } = gapsOf(n, b, 0);
    return { '--card-l': l, '--card-r': r };
  };
  const barGaps = (n: Box): Partial<Gaps> => {
    const { '--bar-l': l, '--bar-r': r } = gapsOf(n, n, barWidth());
    return { '--bar-l': l, '--bar-r': r };
  };
  const ROUND: Partial<Gaps> = { '--bar-l': ROOM, '--bar-r': ROOM };
  /** The button's bottom stretches across the gap, from as far as it is; there it is the card, which grows. */
  const grow = (tab: Box, full: Box, reach: number) => {
    const c = card.current!;
    const ms = REACH_MS * (1 - reach);
    const ease = 'cubic-bezier(0.3, 0.7, 0.2, 1)';
    const half = { ...between(tab, full, 0.35), h: full.h * 0.5 };
    play(tabbed.current!, [{ '--reach': String(reach) }, { '--reach': '1' }], ms, 0, 'cubic-bezier(0.5, 0, 0.9, 0.7)');
    playCorners([{ gaps: ROUND, offset: 0 }, { gaps: barGaps(tab), offset: 1 }], ms, 0, 'linear');
    // Solid from its first frame, or the map shows through under the neck: only its edge eases in.
    for (const el of [neck.current!, shape.current!]) play(el, [{ opacity: 0 }, { opacity: 0 }], ms);
    play(shape.current!, [{ boxShadow: noEdge(shape.current!), offset: 0 }], EDGE_MS, ms, 'linear');
    play(shape.current!, [css(tab), { ...css(half), offset: 0.3 }, css(full)], 400, ms, ease);
    playCorners([{ gaps: cardGaps(tab, tab), offset: 0 }, { gaps: cardGaps(tab, half), offset: 0.3 }, { gaps: cardGaps(tab, full), offset: 1 }], 400, ms, ease);
    play(c, [{ clipPath: uncover(tab, full) }, { clipPath: uncover(half, full), offset: 0.3 }, { clipPath: uncover(full, full) }], 400, ms, ease);
  };

  /** Under its button, inside the window. */
  const place = useCallback(() => {
    const c = card.current;
    const t = trigger.current;
    if (!c || !t || !wrap.current) return;
    // The bar can leave its button out where it is short: the card stays where it hung, and nothing hangs from it.
    const gone = !t.offsetWidth;
    const first = !gone && t.offsetLeft === 0;
    if (!gone) c.style.minWidth = `${t.offsetWidth + (first ? ROOM : 2 * ROOM)}px`;
    const room = window.innerWidth - EDGE - wrap.current.getBoundingClientRect().left - c.offsetWidth;
    const left = gone ? parseFloat(c.style.left) || 0 : t.offsetLeft - ROOM;
    c.style.left = `${first ? 0 : Math.max(0, Math.min(left, room))}px`;
    setCorners(gone ? undefined : gapsOf(boxOf(t), boxOf(c), barWidth()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wrap, trigger]);

  useLayoutEffect(() => {
    const was = before.current;
    before.current = { shown, leaving };
    if (!shown) {
      setCorners();
      markTab();
      return halt();
    }
    if (was.shown === shown && was.leaving === leaving) return;
    const c = card.current;
    const t = trigger.current;
    if (!c || !t || !wrap.current || !shape.current || !neck.current) return;
    const start = from.current ?? (was.shown === shown ? now() : undefined);
    const sameTab = tabbed.current === t;
    const slides = !leaving && start && start.reach === undefined;
    /** Open again before it had folded away: the same card, with its rows in it. */
    const reopens = slides && sameTab && was.shown === shown;
    from.current = undefined;
    // Its button is gone, and there is nothing to fold back into: the card fades where it is.
    if (leaving && (!start || !t.offsetWidth)) {
      halt();
      setCorners();
      markTab();
      if (canMove()) play(c, [{ opacity: start?.opacity ?? 1 }, { opacity: 0 }], EDGE_MS * 2, 0, 'ease-out', 'both');
      return;
    }
    halt(leaving || reopens);
    // Rows still on their way in wait while their card fades, and go on if it comes back.
    for (const a of running.current) {
      if (!(a.effect as KeyframeEffect).target || !c.contains((a.effect as KeyframeEffect).target)) continue;
      if (leaving && a.playState === 'running') a.pause();
      else if (reopens && a.playState === 'paused') a.play();
    }
    const retreats = !leaving && !sameTab && Boolean(start?.reach) && canMove();
    const old = tabbed.current;
    markTab(t, retreats);
    if (leaving) setCorners();
    else place();
    if (!canMove()) {
      if (leaving) markTab();
      return;
    }

    // As tall as its round corners: just as the button's bottom looks when it gets there.
    const tab: Box = { ...boxOf(t), h: RADIUS };
    const full = boxOf(c);
    const bar = barWidth();
    wrap.current.dataset.moving = '';
    if (retreats) play(old!, [{ '--reach': String(start!.reach) }, { '--reach': '0' }], BACK_MS, 0, 'ease-out', 'both');

    if (leaving) {
      const n = start!.neck;
      const s = start!.shape;
      // A card that has barely grown is back sooner.
      const ms = start!.reach === undefined ? (LEAVE_MS - BACK_MS - 10) * Math.min(1, Math.max(0.2, s.h / (full.h * 0.6))) : 0;
      const back = 'cubic-bezier(0.5, 0, 0.8, 0.6)';
      if (ms) {
        play(neck.current, [{ left: `${n.l}px`, width: `${n.w}px` }, { left: `${tab.l}px`, width: `${tab.w}px` }], ms, 0, back, 'both');
        play(shape.current, [css(s), css(tab)], ms, 0, back, 'both');
        playCorners([{ gaps: gapsOf(n, s, bar), offset: 0 }, { gaps: gapsOf(tab, tab, bar), offset: 1 }], ms, 0, back, 'both');
        play(c, [{ clipPath: uncover(s, full) }, { clipPath: uncover(tab, full) }], ms, 0, back, 'both');
        play(c, [{ opacity: start!.opacity }, { opacity: 0 }], ms * 0.7, 0, 'ease-out', 'both');
        if (ms > 2 * EDGE_MS) play(shape.current, [{ boxShadow: start!.edge, offset: 0 }], EDGE_MS, 0, 'linear');
        const none = { boxShadow: noEdge(shape.current), offset: 1 };
        if (ms > 2 * EDGE_MS) play(shape.current, [none], EDGE_MS, ms - EDGE_MS, 'linear', 'forwards');
        else play(shape.current, [{ boxShadow: start!.edge, offset: 0 }, none], ms, 0, 'linear', 'both');
      } else play(c, [{ opacity: 0 }, { opacity: 0 }], 1, 0, 'linear', 'both');
      // The card is as small as the button's stretched bottom: that takes over, and goes back up.
      for (const el of [neck.current, shape.current]) play(el, [{ opacity: 0 }, { opacity: 0 }], 1, ms, 'linear', 'forwards');
      play(t, [{ '--reach': String(start!.reach ?? 1) }, { '--reach': '0' }], BACK_MS, ms, 'ease-out', 'forwards');
      playCorners([{ gaps: barGaps(tab), offset: 0 }, { gaps: ROUND, offset: 1 }], BACK_MS, ms, 'ease-out', 'forwards');
      return;
    }

    goal.current = { card: full, tab };
    Object.assign(shape.current.style, css(full));
    Object.assign(neck.current.style, { left: `${tab.l}px`, width: `${tab.w}px` });
    const sideways = slides ? Math.sign(full.l - start.shape.l) * 18 : 0;
    if (slides) {
      const { shape: s, neck: n } = start;
      play(shape.current, [css(s), css(full)], 360);
      play(shape.current, [{ boxShadow: start.edge, offset: 0 }], EDGE_MS, 0, 'linear');
      play(neck.current, [{ left: `${n.l}px`, width: `${n.w}px` }, { left: `${tab.l}px`, width: `${tab.w}px` }], 360);
      playCorners([{ gaps: gapsOf(n, s, bar), offset: 0 }, { gaps: gapsOf(tab, full, bar), offset: 1 }], 360);
      play(c, [{ clipPath: uncover(s, full) }, { clipPath: uncover(full, full) }], 360);
      if (reopens) {
        play(c, [{ opacity: start.opacity }, { opacity: 1 }], 160, 0, 'ease-out');
        return rest();
      }
    } else {
      grow(tab, full, sameTab ? (start?.reach ?? 0) : 0);
    }
    // The rows come up one after the other.
    [...(c.querySelector(':scope > :not(.scroll-rail)')?.children ?? [])].forEach((row, i) => {
      const first = { opacity: 0, transform: sideways ? `translateX(${sideways}px)` : 'translateY(10px)' };
      play(row, [first, { opacity: 1, transform: 'none' }], 260, (slides ? 20 : 150) + Math.min(i, 7) * 28);
    });
    rest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, leaving]);

  // The bar outlives this if it goes away while open: leave nothing on it.
  useLayoutEffect(
    () => () => {
      before.current = { leaving: false };
      markTab();
      setCorners();
      halt();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // The button's text, the bar or the window can change while a card is open.
  useLayoutEffect(() => {
    if (!shown || leaving) return;
    const again = () => {
      const c = card.current;
      if (!c || !shape.current || !neck.current) return;
      const moving = wrap.current?.dataset.moving !== undefined;
      const t = trigger.current;
      if (moving && !t?.offsetWidth) {
        halt();
        return place();
      }
      if (moving && goal.current && t) {
        const { card: to, tab } = goal.current;
        const b = boxOf(t);
        if ([c.offsetHeight - to.h, b.l - tab.l, b.w - tab.w].every((d) => Math.abs(d) < 1)) return;
      }
      const at = moving && tabbed.current ? now() : undefined;
      if (at) halt(true);
      place();
      if (!at) return;
      // Its content arrived on the way: on to the new size from where the shape is.
      const full = boxOf(c);
      const n = { ...boxOf(trigger.current!), h: RADIUS };
      goal.current = { card: full, tab: n };
      wrap.current!.dataset.moving = '';
      Object.assign(shape.current.style, css(full));
      Object.assign(neck.current.style, { left: `${n.l}px`, width: `${n.w}px` });
      if (at.reach !== undefined) {
        grow(n, full, at.reach);
        return rest();
      }
      play(shape.current, [css(at.shape), css(full)], 260);
      play(neck.current, [{ left: `${at.neck.l}px`, width: `${at.neck.w}px` }, { left: `${n.l}px`, width: `${n.w}px` }], 260);
      play(shape.current, [{ boxShadow: at.edge, offset: 0 }], EDGE_MS, 0, 'linear');
      if (at.opacity < 1) play(c, [{ opacity: at.opacity }, { opacity: 1 }], 160, 0, 'ease-out');
      const bar = barWidth();
      playCorners([{ gaps: gapsOf(at.neck, at.shape, bar), offset: 0 }, { gaps: gapsOf(n, full, bar), offset: 1 }], 260);
      play(c, [{ clipPath: uncover(at.shape, full) }, { clipPath: uncover(full, full) }], 260);
      rest();
    };
    window.addEventListener('resize', again);
    const seen = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(again);
    if (trigger.current) seen?.observe(trigger.current);
    if (wrap.current) seen?.observe(wrap.current);
    // A button before it that changes its width moves it along.
    const bar = wrap.current?.querySelector('.tb-summary');
    if (bar) seen?.observe(bar);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wrap, trigger]);

  return { card, shape, neck, beforeSwitch };
}
