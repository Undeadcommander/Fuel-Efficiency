/**
 * The browser's Back and Forward go between the screens. Each one is an entry of its own in the tab's history, at the same
 * address: `step` says which, `n` how far in. The browser keeps the entries across a reload.
 */
import { useAppStore, type Step } from '../state/store';
import { layers } from './backCloses';
import { goTo, stay } from './goTo';

interface Entry {
  step: Step;
  n: number;
}
const entry = () => window.history.state as Partial<Entry> | null;
/** `vehicle` and `style` are two places on the same page. */
const page = <T extends Step | undefined>(step: T) => (step === 'style' ? 'vehicle' : step);

export function startScreenHistory(): () => void {
  const now = () => useAppStore.getState().step;
  let at = entry()?.n ?? 0;
  const here = () => window.history.replaceState({ step: page(now()), n: at }, '');
  if (page(entry()?.step) !== page(now())) here();
  const off = useAppStore.subscribe(({ step }, was) => {
    // (After Back or Forward it is the entry's own screen that opens.)
    if (step === was.step || page(step) === page(entry()?.step)) return;
    at = (entry()?.n ?? at) + 1;
    window.history.pushState({ step: page(step), n: at }, '');
  });
  const onPop = (e: PopStateEvent) => {
    const { step, n } = entry() ?? {};
    if (!step || n === undefined) return here(); // not one of ours
    if (n === at) return; // returned to below
    const close = layers.at(-1);
    if (close && n < at) {
      close();
      window.history.go(at - n);
      return;
    }
    at = n;
    if (!(e as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition) return goTo(step);
    stay(); // the browser has shown the way back itself (a swipe)
    useAppStore.getState().setStep(step);
  };
  window.addEventListener('popstate', onPop);
  return () => {
    off();
    window.removeEventListener('popstate', onPop);
  };
}
