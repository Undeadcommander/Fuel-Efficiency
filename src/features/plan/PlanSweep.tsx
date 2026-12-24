/**
 * Another road in the panel: the new plan is uncovered from the top down, mile 0 first, as the map draws the new line. A
 * picture of the old panel lies over the new one and its top edge moves down, under a soft band in the card's color, so the
 * two texts never lie on top of each other and nothing the reader looks at moves. The buttons and tabs stay as they are:
 * the picture has two parts, above and below them. What makes it look smooth: an even pace, and a band several times as
 * wide as it moves in a frame, so every line softens over a few frames instead of being swapped in one. Other numbers for the same road (style, car, traffic) are simply there: someone may be
 * reading. Either way the card eases to its new height.
 */
import { Component, type RefObject } from 'react';
import { prefersReducedMotion } from '../map/mapEnv';

const EASING = 'cubic-bezier(0.4, 0, 0.2, 1)';
const GROW_MS = 320;
/** Nearly even: a stronger curve races through the middle of the panel. */
const SWEEP_EASING = 'cubic-bezier(0.3, 0.22, 0.7, 0.78)';
/** How the band crosses the title and summary, and what is below the tabs: its height, px, and time, ms. */
const HEAD = { band: 48, pace: 0.9, min: 140, max: 200 };
const BODY = { band: 120, pace: 1.6, min: 260, max: 520 };
/** The part below the tabs starts as the band reaches the buttons, so it never seems to stop behind them. */
const BODY_DELAY_MS = 90;
/** Room for a focus ring around the buttons and tabs. */
const RING = 4;

interface Props {
  root: RefObject<HTMLElement | null>;
  panel: RefObject<HTMLElement | null>;
  /** The plan on screen; another object is another plan. */
  plan: unknown;
  /** Its road (`roadKey`). */
  road: string | undefined;
  /** What is below the tabs is the same for every road. */
  headOnly: boolean;
  /** The panel is not folded away. */
  open: boolean;
}

interface Picture {
  card: HTMLElement;
  scrollTop: number;
  /** Where the part on screen begins, and its size. */
  top: number;
  left: number;
  width: number;
  height: number;
  radius: string;
}

/** On a phone the panel is the see-through scroller around the card (Sheet.tsx). */
const cardOf = (panel: HTMLElement) => (panel.querySelector('.sheet-grab') ? (panel.querySelector<HTMLElement>('.sheet-card') ?? panel) : panel);

/**
 * A long plan has hundreds of rows nobody sees, all to be laid out and drawn: what is below `bottom` leaves the copy, and
 * rows above `top` are emptied but stay as high as they are now, so the ones on screen stay exactly where they are.
 */
function prune(real: Element, copy: Element, top: number, bottom: number) {
  for (let i = real.children.length - 1; i >= 0; i--) {
    const r = real.children[i].getBoundingClientRect();
    if (r.height > 0 && r.top > bottom) copy.children[i].remove();
    else if (r.height > 0 && r.bottom < top && real.children[i].matches('li')) {
      const row = copy.children[i] as HTMLElement;
      row.replaceChildren();
      Object.assign(row.style, { boxSizing: 'border-box', height: `${r.height}px`, minHeight: '0' });
    } else if (r.bottom > bottom || r.top < top) prune(real.children[i], copy.children[i], top, bottom);
  }
}

/** A copy of the panel as it is, with the part of it that is on screen. */
function picture(panel: HTMLElement): Picture | undefined {
  if (document.documentElement.dataset.morph) return undefined; // the whole panel is changing places
  // Typing or dragging in the panel (a light's chance of red): its own field must not vanish under the finger.
  if (document.activeElement?.matches('input, select, textarea') && panel.contains(document.activeElement)) return undefined;
  const from = cardOf(panel);
  const at = from.getBoundingClientRect();
  const top = Math.max(0, at.top, from === panel ? 0 : (from.querySelector('.sheet-grab')?.getBoundingClientRect().bottom ?? 0));
  const height = Math.min(window.innerHeight, at.bottom) - top;
  const style = getComputedStyle(from);
  if (height <= 0 || at.width <= 0 || at.left >= window.innerWidth || at.left + at.width <= 0 || style.visibility === 'hidden') return undefined;
  const card = from.cloneNode(true) as HTMLElement;
  prune(from, card, top - 40, top + height + 40);
  // A phone's sheet at its lowest shows only the title (Sheet.css).
  if (panel.hasAttribute('data-low')) for (const el of card.querySelectorAll<HTMLElement>('[data-peek] ~ *')) el.style.opacity = '0';
  card.querySelector('.scroll-rail')?.remove();
  // Same-named radio buttons would take the check mark from the real ones; ids and live regions must not be there twice.
  for (const el of card.querySelectorAll('[name], [id], [role], [aria-live]')) for (const a of ['name', 'id', 'role', 'aria-live']) el.removeAttribute(a);
  Object.assign(card.style, { top: `${at.top - top}px`, width: `${at.width}px`, height: `${at.height}px`, paddingBottom: '100vh' }); // the padding: still long enough to scroll as far
  return { card, scrollTop: from.scrollTop, top, left: at.left, width: at.width, height, radius: from === panel ? style.borderRadius : '0' };
}

const div = (className: string) => Object.assign(document.createElement('div'), { className });

/** A class for getSnapshotBeforeUpdate: the only moment with the new plan known and the old one still on screen. */
export class PlanSweep extends Component<Props> {
  private end?: () => void;
  private grow?: Animation;

  getSnapshotBeforeUpdate(before: Props): { height: number; old?: Picture } | null {
    const { plan, road } = this.props;
    const panel = this.props.panel.current;
    if (!before.open || !this.props.open || !before.plan || !plan || before.plan === plan || !panel || typeof panel.animate !== 'function') return null;
    if (document.hidden || prefersReducedMotion()) return null;
    const height = panel.offsetHeight;
    // The same road again (its lights just arrived, say): one that is still being uncovered goes on.
    if (before.road === road) return { height };
    this.end?.();
    return { height, old: picture(panel) };
  }

  componentDidUpdate(before: Props, _state: unknown, was: { height: number; old?: Picture } | null) {
    if (before.open !== this.props.open) this.end?.();
    const panel = this.props.panel.current;
    if (!was || !panel) return;
    if (cardOf(panel) === panel) {
      this.grow?.cancel();
      const height = panel.offsetHeight;
      if (Math.abs(height - was.height) > 1)
        this.grow = panel.animate([{ height: `${was.height}px` }, { height: `${height}px` }], { duration: GROW_MS, easing: EASING });
    }
    if (was.old) this.sweep(was.old, panel);
  }

  componentWillUnmount() {
    this.end?.();
  }

  private sweep(old: Picture, panel: HTMLElement) {
    const { root, headOnly } = this.props;
    if (!root.current) return;
    const box = div('plan-sweep');
    box.inert = true;
    box.setAttribute('aria-hidden', 'true');
    Object.assign(box.style, { top: `${old.top}px`, left: `${old.left}px`, width: `${old.width}px`, height: `${old.height}px`, borderRadius: old.radius });
    const moves: Animation[] = [];
    /** The old panel between two heights, with an edge that moves down over it. */
    const part = (from: number, to: number, how: typeof BODY, delay: number) => {
      const height = Math.min(to, old.height) - from;
      if (height <= 0) return;
      const soft = Math.min(how.band, Math.round(height * 0.45));
      const frame = div('plan-sweep-part');
      const edge = div('plan-sweep-edge');
      const clip = div('plan-sweep-clip');
      const still = div('plan-sweep-still');
      const band = div('plan-sweep-band');
      const card = old.card.cloneNode(true) as HTMLElement;
      Object.assign(frame.style, { top: `${from}px`, height: `${height}px` });
      Object.assign(clip.style, { height: `${height + soft / 2}px` });
      Object.assign(band.style, { top: `${-soft / 2}px`, height: `${soft}px` });
      card.style.top = `${parseFloat(old.card.style.top) - from}px`;
      still.append(card);
      clip.append(still);
      edge.append(clip, band);
      frame.append(edge);
      box.append(frame);
      // Only transforms, which run in step whatever else the page is doing: the edge moves down and the picture inside it up
      // by as much, so it stands still. The band starts above the part and ends below it.
      const duration = Math.min(how.max, Math.max(how.min, Math.round(height / how.pace)));
      const move = (el: HTMLElement, way: 1 | -1) => {
        const at = (y: number) => ({ transform: `translateY(${way * y}px)` });
        moves.push(el.animate([at(-soft / 2), at(height + soft / 2)], { duration, delay, easing: SWEEP_EASING, fill: 'both' }));
      };
      move(still, -1);
      move(edge, 1);
    };
    const controls = panel.querySelector('.plan-same');
    if (controls) {
      const same = controls.getBoundingClientRect();
      // Leave the whole gap clear. If the new summary wraps onto fewer lines, the old
      // last line would otherwise peek out just above the buttons.
      const gap = parseFloat(getComputedStyle(controls.parentElement!).rowGap) || 0;
      const above = Math.max(0, same.top - old.top - Math.max(RING, gap));
      part(0, above, HEAD, 0);
      if (!headOnly) part(Math.max(0, same.bottom - old.top + RING), old.height, BODY, above > 0 ? BODY_DELAY_MS : 0);
    } else part(0, old.height, BODY, 0);
    if (!moves.length) return;
    root.current.append(box);
    for (const card of box.querySelectorAll('.plan-sweep-still > *')) card.scrollTop = old.scrollTop;

    // Showing the new plan, map and graph takes a moment, which must not eat the start: the old panel stays until that is
    // on screen, then everything moves by one clock.
    for (const m of moves) m.pause();
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const now = document.timeline.currentTime;
        if (now === null) return end();
        for (const m of moves) m.startTime = now;
      });
    });
    // A finger on the panel, or scrolling it: the picture would stay behind.
    const at = panel.scrollTop;
    const onScroll = () => Math.abs(panel.scrollTop - at) > 2 && end();
    // Frames stop in a hidden tab, which would keep the old plan there until someone comes back.
    const onHide = () => document.hidden && end();
    const end = () => {
      cancelAnimationFrame(frame);
      for (const m of moves) m.cancel();
      box.remove();
      panel.removeEventListener('scroll', onScroll);
      panel.removeEventListener('pointerdown', end);
      window.removeEventListener('resize', end);
      document.removeEventListener('visibilitychange', onHide);
      if (this.end === end) this.end = undefined;
    };
    this.end = end;
    panel.addEventListener('scroll', onScroll, { passive: true });
    panel.addEventListener('pointerdown', end, { passive: true });
    window.addEventListener('resize', end);
    document.addEventListener('visibilitychange', onHide);
    Promise.all(moves.map((m) => m.finished)).then(end, end);
  }

  render() {
    return null;
  }
}
