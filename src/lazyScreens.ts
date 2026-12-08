/**
 * Dynamic-import factories for the heavy step screens (Leaflet, engines). One place, so `React.lazy` and the
 * idle-time prefetch share exactly the same import() calls (and therefore the same chunks).
 */
import { lazy } from 'react';

export const loadSpiritedDrives = () => import('./features/drives/SpiritedDrives').then((m) => ({ default: m.SpiritedDrives }));
export const loadDrivePlanView = () => import('./features/plan/DrivePlanView').then((m) => ({ default: m.DrivePlanView }));
export const loadRoutePlanner = () => import('./features/route/RoutePlanner').then((m) => ({ default: m.RoutePlanner }));

export const SpiritedDrives = lazy(loadSpiritedDrives);
export const DrivePlanView = lazy(loadDrivePlanView);
export const RoutePlanner = lazy(loadRoutePlanner);

let prefetched = false;

/** Fetches every lazy chunk once the browser is idle after first paint, so switching steps never shows the fallback. */
export function prefetchScreens(): void {
  if (prefetched || typeof window === 'undefined') return;
  prefetched = true;
  const run = () => {
    // Failures are fine: lazy() retries the import when the screen is actually opened.
    for (const load of [loadRoutePlanner, loadDrivePlanView, loadSpiritedDrives]) void load().catch(() => undefined);
  };
  const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
  if (typeof w.requestIdleCallback === 'function') w.requestIdleCallback(run, { timeout: 2000 });
  else window.setTimeout(run, 200);
}
