/**
 * The browser's Back and Forward go between the screens. Each one is an entry of its own in the tab's history, at the same
 * address: `step` says which, `n` how far in. The browser keeps the entries across a reload.
 */
import { useAppStore, type Step } from '../state/store';
import { layers, onLayer } from './backCloses';
import { goTo, stay } from './goTo';

interface Entry {
  step: Step;
  n: number;
  /** A second entry for the first screen, so that Back has something to close there before it leaves the site. */
  spare?: boolean;
}
const entry = () => window.history.state as Partial<Entry> | null;
/** `vehicle` and `style` are two places on the same page. */
const page = <T extends Step | undefined>(step: T) => (step === 'style' ? 'vehicle' : step);
/** By then a `history.go` has arrived, or another Back has cancelled it. */
const SETTLED_MS = 150;

export function startScreenHistory(): () => void {
  const now = () => useAppStore.getState().step;
  let at = entry()?.n ?? 0;
  const here = () => window.history.replaceState({ step: page(now()), n: at } satisfies Entry, '');
  if (page(entry()?.step) !== page(now())) here();
  let onSpare = Boolean(entry()?.spare);
  /** Something was closed, and the browser is on its way back to `at`. */
  let returning = false;

  const off = useAppStore.subscribe(({ step }, was) => {
    const e = entry();
    // (After Back or Forward it is the entry's own screen that opens.)
    // Not on the way back to `at`, though: only a new entry stops the browser from still going there.
    const same = page(step) === page(e?.step);
    if (step === was.step || (same && !returning)) return;
    returning = false;
    onSpare = same && e?.n === 0;
    at = e?.spare ? e.n! : (e?.n ?? at) + 1;
    const next: Entry = { step: page(step), n: at, ...(onSpare && { spare: true }) };
    window.history[e?.spare ? 'replaceState' : 'pushState'](next, '');
  });
  const offLayer = onLayer(() => {
    const step = page(now());
    if (at !== 0 || entry()?.n !== 0 || entry()?.step !== step) return;
    at = 1;
    onSpare = true;
    window.history.pushState({ step, n: at, spare: true } satisfies Entry, '');
  });

  const onPop = (e: PopStateEvent) => {
    const { step, n, spare } = entry() ?? {};
    if (!step || n === undefined) return here(); // not one of ours
    if (n === at) return void (returning = false);
    if (returning && n < at - 1) {
      // Another Back before the way back was done: one screen back is meant, wherever the browser ends up.
      const to = at - 1;
      setTimeout(() => {
        const left = to - (entry()?.n ?? to);
        if (returning && left > 0) window.history.go(left);
      }, SETTLED_MS);
      return;
    }
    returning = false;
    const leaving = onSpare && n === 0;
    const close = n < at ? layers.pop() : undefined;
    if (close) {
      close();
      if (!leaving || layers.length) {
        returning = true;
        window.history.go(at - n);
        return;
      }
    }
    at = n;
    onSpare = Boolean(spare);
    // Nothing was open any more on the first screen: this Back is meant to leave it.
    if (leaving) return close ? undefined : window.history.back();
    if (!(e as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition) return goTo(step);
    stay(); // the browser has shown the way back itself (a swipe)
    useAppStore.getState().setStep(step);
  };
  window.addEventListener('popstate', onPop);
  return () => {
    off();
    offLayer();
    window.removeEventListener('popstate', onPop);
  };
}
