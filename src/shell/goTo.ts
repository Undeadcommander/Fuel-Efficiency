/** Opens another screen, with its cards turning into the new ones where the browser can animate that (morph.ts). */
import { loadCarPage, loadDrivePlanView, loadRoutePlanner, loadSpiritedDrives } from '../lazyScreens';
import { pickedScreen, useAppStore, type Step } from '../state/store';
import { canAnimate, morphSoon, type MorphKind } from './morph';

const load: Record<Step, () => Promise<unknown>> = {
  vehicle: loadCarPage,
  style: loadCarPage,
  route: loadRoutePlanner,
  plan: loadDrivePlanView,
  drives: loadSpiritedDrives,
};
let latest = 0;

/** Stays here after all: a `goTo` that has not opened its screen yet no longer will. */
export function stay(): void {
  latest += 1;
  pickedScreen.waiting = false;
}

/**
 * `also`: what else changes at that moment.
 * Of several quick picks only the last one opens.
 */
export function goTo(step: Step, also?: () => void, { kind = 'screen' }: { kind?: MorphKind } = {}): void {
  const mine = ++latest;
  const open = () => {
    if (mine !== latest) return; // another pick, or back again, while the browser was getting the animation ready
    pickedScreen.waiting = false;
    also?.();
    useAppStore.getState().setStep(step);
  };
  // `vehicle` and `style` are two places on the same page.
  if (!canAnimate() || load[step] === load[useAppStore.getState().step]) return open();
  pickedScreen.waiting = true;
  morphSoon(load[step], open, kind, { dropped: () => mine !== latest });
}
