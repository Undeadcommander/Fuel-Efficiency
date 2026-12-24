/** Runs a screen change as one short animation, where the browser can (View Transitions); elsewhere it just happens. */
import { flushSync } from 'react-dom';

/**
 * What moves is up to the CSS of each kind (`html[data-morph='…']` in TopBar.css):
 * - screen: the main card turns into the next screen's, its other cards come and go
 * - trip: the same, but the trip dropdown is what grows into the start card ("Full screen")
 * - page / back: another page in the same card, and the way back from it (Your car's sections, changing the car)
 * - car: another car on Your car: the texts of both cards change
 * Only cards are captured: the map (one for all screens, features/map/mapHost.ts) and the top row stay live under them.
 */
export type MorphKind = 'screen' | 'trip' | 'page' | 'back' | 'car';

let running: object | undefined;
/** A screen still downloading opens without the animation after this long, and says that it is loading. */
const WAIT_MS = 400;

export const canMorph = () =>
  typeof document !== 'undefined' && 'startViewTransition' in document && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function morph(update: () => void, kind: MorphKind): void {
  const doc = (typeof document === 'undefined' ? undefined : document) as
    | (Document & { startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> } })
    | undefined;
  if (!doc?.startViewTransition || !canMorph()) return update();
  const root = doc.documentElement;
  root.dataset.morph = kind;
  delete root.dataset.morphSolo;
  const before = hasMainCard();
  const t = doc.startViewTransition(() => {
    flushSync(update);
    if (before !== hasMainCard()) root.dataset.morphSolo = '';
  });
  running = t;
  const done = () => {
    if (running !== t) return;
    delete root.dataset.morph;
    delete root.dataset.morphSolo;
  };
  // Rejected when the browser skips the animation (a hidden tab, another change): the update itself still ran.
  t.ready.catch(() => undefined);
  t.finished.then(done, done);
}

/** Folded away on one of the two screens, the main card has nothing to turn into: it comes or goes like the others. */
const hasMainCard = () =>
  [...document.querySelectorAll('.start-card, .ws-panel, .sheet-card, .tb-popover')].some(
    (el) => getComputedStyle(el).getPropertyValue('view-transition-name') === 'main-card',
  );

/** `morph` once `load` (the next screen's code) is there, so that it ends on the real thing. */
export function morphSoon(
  load: () => Promise<unknown>,
  update: () => void,
  kind: MorphKind,
  { afterMs = 0, dropped = () => false }: { afterMs?: number; dropped?: () => boolean } = {},
): void {
  if (!canMorph()) return update();
  const after = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const loaded = Promise.race([load().then(() => true, () => false), after(WAIT_MS).then(() => false)]);
  void Promise.all([loaded, afterMs ? after(afterMs) : undefined]).then(([ready]) => {
    if (dropped()) return;
    if (ready) morph(update, kind);
    else update();
  });
}
