/** Opens another screen, with its cards turning into the new ones where the browser can animate that (morph.ts). */
import { loadCarPage, loadDrivePlanView, loadRoutePlanner, loadSpiritedDrives } from '../lazyScreens';
import { useAppStore, type Step } from '../state/store';
import { canMorph, morphSoon, type MorphKind } from './morph';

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
}

/**
 * `also`: what else changes at that moment. `afterMs`: not sooner than this, for something that is still moving.
 * Of several quick picks only the last one opens.
 */
export function goTo(step: Step, also?: () => void, { kind = 'screen', afterMs = 0 }: { kind?: MorphKind; afterMs?: number } = {}): void {
  const mine = ++latest;
  const open = () => {
    also?.();
    useAppStore.getState().setStep(step);
  };
  // `vehicle` and `style` are two places on the same page.
  if (!canMorph() || load[step] === load[useAppStore.getState().step]) return open();
  morphSoon(load[step], open, kind, { afterMs, dropped: () => mine !== latest });
}
