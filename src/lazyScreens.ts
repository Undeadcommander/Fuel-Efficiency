/**
 * Dynamic-import factories for non-initial step screens (coaching, Leaflet, routing/plan engines, saved drives).
 * One place, so `React.lazy`, idle prefetch, and hover/focus prefetch share exactly the same chunks.
 */
import { createElement, lazy, type ComponentType } from 'react';
import { isOffline } from './lazyImport';
import { loadPlanEngine, type Step } from './state/store';

const failedResetters: Array<() => void> = [];

/**
 * Like `React.lazy`, but lets an error boundary reset a failed wrapper on explicit retry or step navigation
 * without mutating during React's render/error recovery cycle (avoids retry loops when offline).
 */
export function retryableLazy<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> & { reset: () => void } {
  let failed = false;
  const make = () =>
    lazy(() =>
      loader().catch((err) => {
        failed = true;
        throw err;
      }),
    );
  let inner = make();
  const reset = () => {
    if (!failed) return;
    failed = false;
    inner = make();
  };
  failedResetters.push(reset);
  const LazyScreen = (props: P) => createElement(inner, props);
  return Object.assign(LazyScreen, { reset });
}

/** Resets any lazy screen wrappers whose last chunk import failed so the next render retries cleanly. */
export function resetFailedLazyScreens(): void {
  for (const reset of failedResetters) reset();
}

export const loadStyleStep = () => import('./features/coach/StyleStep').then((m) => ({ default: m.StyleStep }));
export const loadSpiritedDrives = () => import('./features/drives/SpiritedDrives').then((m) => ({ default: m.SpiritedDrives }));
export const loadDrivePlanView = () => import('./features/plan/DrivePlanView').then((m) => ({ default: m.DrivePlanView }));
export const loadRatePlannedDrive = () =>
  import('./features/drives/saved/RatePlannedDrive').then((m) => ({ default: m.RatePlannedDrive }));
export const loadRoutePlanner = () => import('./features/route/RoutePlanner').then((m) => ({ default: m.RoutePlanner }));

export const StyleStep = retryableLazy(loadStyleStep);
export const SpiritedDrives = retryableLazy(loadSpiritedDrives);
export const DrivePlanView = retryableLazy(loadDrivePlanView);
export const RatePlannedDrive = retryableLazy(loadRatePlannedDrive);
export const RoutePlanner = retryableLazy(loadRoutePlanner);

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
  rtt?: number;
}

/**
 * Whether to prefetch the tiny next-step chunk (`StyleStep`, ~5 KB gzip) after paint settles.
 * Allows real 3G/4G/broadband/unknown links while still skipping Save-Data, slow-2g, 2g, and
 * very slow/high-RTT links (downlink < 0.4 Mbps or RTT > 600 ms).
 */
export function shouldPrefetchStyleStep(): boolean {
  if (typeof navigator === 'undefined' || isOffline()) return false;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!conn) return true;
  if (conn.saveData) return false;
  if (conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g') return false;
  if (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 0.4) return false;
  if (typeof conn.rtt === 'number' && conn.rtt > 600) return false;
  return true;
}

/**
 * Whether to speculatively prefetch heavier map/plan/drives chunks after paint settles.
 * Skips metered or constrained links (Save-Data, slow-2g, 2g, 3g, downlink < 1.5 Mbps, or RTT > 350 ms)
 * while keeping full idle prefetching on 4G/broadband and browsers without `navigator.connection`.
 */
export function shouldPrefetchScreens(): boolean {
  if (!shouldPrefetchStyleStep()) return false;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!conn) return true;
  if (conn.effectiveType && conn.effectiveType !== '4g') return false;
  if (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 1.5) return false;
  if (typeof conn.rtt === 'number' && conn.rtt > 350) return false;
  return true;
}

/** Warm a single step's chunk on hover/focus (intent-driven, safe even before idle prefetch runs). */
export function prefetchStep(step: Step): void {
  if (typeof window === 'undefined') return;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  // Offline, a failed import would stick until a reload (see lazyImport.ts): the click itself loads it later.
  if (conn?.saveData || isOffline()) return;
  const fire = (fn: () => Promise<unknown>) => void fn().catch(() => undefined);
  if (step === 'style') fire(loadStyleStep);
  else if (step === 'route') {
    fire(loadRoutePlanner);
    fire(loadPlanEngine);
  } else if (step === 'plan') {
    fire(loadDrivePlanView);
    fire(loadRatePlannedDrive);
    fire(loadPlanEngine);
  } else if (step === 'drives') {
    fire(loadSpiritedDrives);
    fire(loadRatePlannedDrive);
    fire(loadPlanEngine);
  }
}

let prefetched = false;

/**
 * Fetches lazy chunks once the page has settled after first paint on capable networks, so step switches stay
 * instant without competing with initial hydration/paint or starving slow cellular links.
 */
export function prefetchScreens(): void {
  if (prefetched || typeof window === 'undefined' || !shouldPrefetchStyleStep()) return;
  prefetched = true;
  const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
  const idle = (cb: () => void, timeout: number) =>
    typeof w.requestIdleCallback === 'function' ? w.requestIdleCallback(cb, { timeout }) : window.setTimeout(cb, 250);
  const fire = (fn: () => Promise<unknown>) => void fn().catch(() => undefined);

  // Stage 1: warm the immediate next step (StyleStep, ~5 KB gzip) on 3G/4G/broadband once paint settles.
  window.setTimeout(() => {
    if (!shouldPrefetchStyleStep()) return;
    idle(() => {
      if (!shouldPrefetchStyleStep()) return;
      fire(loadStyleStep);
      // Stage 2: warm heavier map/plan/drives chunks only on fast links so 3G/2G pipes stay clear.
      if (!shouldPrefetchScreens()) return;
      idle(() => {
        if (!shouldPrefetchScreens()) return;
        for (const load of [loadPlanEngine, loadRoutePlanner, loadDrivePlanView, loadRatePlannedDrive, loadSpiritedDrives]) {
          fire(load);
        }
      }, 3000);
    }, 2000);
  }, 1200);
}
