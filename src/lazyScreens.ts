/**
 * Dynamic-import factories for non-initial step screens (coaching, Leaflet, routing/plan engines, saved drives).
 * One place, so `React.lazy`, idle prefetch, and hover/focus prefetch share exactly the same chunks.
 */
import { createElement, lazy, type ComponentType } from 'react';
import { afterPageLoad, prefetchDisallowed, whenOnline } from './lazyImport';
import { loadPlanEngine, type Step } from './state/store';

const failedResetters: Array<() => void> = [];

export type LazyScreen<P extends object> = ComponentType<P> & {
  /** Replaces a wrapper whose import failed, so the next render retries it (no-op unless it failed). */
  reset: () => void;
  /** Starts (or joins) the one shared import of this screen. Rejects on failure; callers that only warm swallow it. */
  preload: () => Promise<unknown>;
};

/**
 * Like `React.lazy`, but:
 * - prefetch and render share one memoized import, and once it has resolved the screen renders directly instead of
 *   through `React.lazy`. A plain lazy object starts uninitialized, so its first render suspends even when the chunk
 *   is already loaded, and React 19 then keeps the Suspense fallback up for at least 300 ms ("Loading…" on every
 *   first step switch, whatever the network).
 * - an error boundary can reset a failed wrapper on explicit retry or step navigation without mutating during React's
 *   render/error recovery cycle (avoids retry loops when offline).
 */
export function retryableLazy<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
): LazyScreen<P> {
  let resolved: ComponentType<P> | undefined;
  let pending: Promise<{ default: ComponentType<P> }> | undefined;
  const load = (): Promise<{ default: ComponentType<P> }> => {
    if (resolved) return Promise.resolve({ default: resolved });
    return (pending ??= loader().then(
      (m) => {
        resolved = m.default;
        return m;
      },
      (err: unknown) => {
        // Forget the failure: a reset wrapper (or a later preload) starts a fresh import.
        pending = undefined;
        throw err;
      },
    ));
  };
  let failed = false;
  const make = () =>
    lazy(() =>
      load().catch((err) => {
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
  // `resolved` is set before React.lazy's own promise settles, so the lazy branch almost only renders while it is still
  // suspended. (A concurrent render that read `resolved` just before it was set can commit the lazy wrapper; the next
  // render then remounts the screen once, which is harmless.)
  const Screen = (props: P) => createElement(resolved ?? inner, props);
  return Object.assign(Screen, { reset, preload: load });
}

/** Resets any lazy screen wrappers whose last chunk import failed so the next render retries cleanly. */
export function resetFailedLazyScreens(): void {
  for (const reset of failedResetters) reset();
}

// Standalone factories (inline arrows would be contextually typed by retryableLazy and lose each screen's props type).
const importStyleStep = () => import('./features/coach/StyleStep').then((m) => ({ default: m.StyleStep }));
const importSpiritedDrives = () => import('./features/drives/SpiritedDrives').then((m) => ({ default: m.SpiritedDrives }));
const importDrivePlanView = () => import('./features/plan/DrivePlanView').then((m) => ({ default: m.DrivePlanView }));
const importRatePlannedDrive = () =>
  import('./features/drives/saved/RatePlannedDrive').then((m) => ({ default: m.RatePlannedDrive }));
const importRoutePlanner = () => import('./features/route/RoutePlanner').then((m) => ({ default: m.RoutePlanner }));

export const StyleStep = retryableLazy(importStyleStep);
export const SpiritedDrives = retryableLazy(importSpiritedDrives);
export const DrivePlanView = retryableLazy(importDrivePlanView);
export const RatePlannedDrive = retryableLazy(importRatePlannedDrive);
export const RoutePlanner = retryableLazy(importRoutePlanner);

// Warm-up entry points: the same import the screens render from.
export const loadStyleStep = () => StyleStep.preload();
export const loadSpiritedDrives = () => SpiritedDrives.preload();
export const loadDrivePlanView = () => DrivePlanView.preload();
export const loadRatePlannedDrive = () => RatePlannedDrive.preload();
export const loadRoutePlanner = () => RoutePlanner.preload();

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
  if (typeof navigator === 'undefined') return false;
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
 * Skips metered or constrained links (Save-Data, slow-2g, 2g, 3g, or RTT > 350 ms) while keeping full idle
 * prefetching on 4G/broadband and browsers without `navigator.connection`. There is no downlink threshold: a fresh
 * browser has little transfer history, so Chromium's downlink estimate starts low (about 1.6 Mbps) even on fast links,
 * and `effectiveType` already reflects the link speed.
 */
export function shouldPrefetchScreens(): boolean {
  if (!shouldPrefetchStyleStep()) return false;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!conn) return true;
  if (conn.effectiveType && conn.effectiveType !== '4g') return false;
  if (typeof conn.rtt === 'number' && conn.rtt > 350) return false;
  return true;
}

/**
 * Whether to warm the screens the user is about to open (their car is chosen, so the trip steps come next).
 * Only Save-Data, slow-2g and 2g skip it: on 3G the download would otherwise happen on the click itself.
 */
export function shouldPrefetchLikelyNext(): boolean {
  return !prefetchDisallowed();
}

/** Starts a speculative chunk import (once the browser has a connection: see whenOnline). Never throws. */
const warm = (fn: () => Promise<unknown>) =>
  void whenOnline()
    .then(fn)
    .catch(() => undefined);

/** Warm a single step's chunk on hover/focus (intent-driven, safe even before idle prefetch runs). */
export function prefetchStep(step: Step): void {
  if (typeof window === 'undefined') return;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (conn?.saveData) return;
  if (step === 'style') warm(loadStyleStep);
  else if (step === 'route') {
    warm(loadRoutePlanner);
    warm(loadPlanEngine);
  } else if (step === 'plan') {
    warm(loadDrivePlanView);
    warm(loadRatePlannedDrive);
    warm(loadPlanEngine);
  } else if (step === 'drives') {
    warm(loadSpiritedDrives);
    warm(loadRatePlannedDrive);
    warm(loadPlanEngine);
  }
}

/**
 * Warms the steps that follow where the user is now: with a car chosen, Driving style and Route; on the Route and
 * Spirited drives steps, the plan. Waits for the page's own load first (a returning user's saved car would otherwise
 * start ~150 KB of speculative code while the first screen still loads). Repeat calls are free (every screen has one
 * shared import). Returns a cancel function for an effect cleanup.
 */
export function prefetchLikelyNext(step: Step, hasVehicle: boolean): () => void {
  if (typeof window === 'undefined' || !hasVehicle || !shouldPrefetchLikelyNext()) return () => undefined;
  return afterPageLoad(() => {
    if (step === 'vehicle' || step === 'style') {
      warm(loadStyleStep);
      warm(loadRoutePlanner);
      warm(loadPlanEngine);
    } else if (step === 'route' || step === 'drives') {
      warm(loadDrivePlanView);
      warm(loadRatePlannedDrive);
      warm(loadPlanEngine);
    }
  });
}

/** Stage 2 re-checks the link this many times, this far apart, before giving up (estimates improve with traffic). */
const HEAVY_PREFETCH_RETRIES = 3;
const HEAVY_PREFETCH_RETRY_MS = 10_000;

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

  // Stage 2: warm heavier map/plan/drives chunks only on fast links so 3G/2G pipes stay clear. A link that does not
  // qualify yet is checked again a few times: a fresh browser's first estimate is often too pessimistic.
  const heavy = (attempt: number) => {
    if (shouldPrefetchScreens()) {
      idle(() => {
        if (!shouldPrefetchScreens()) return;
        for (const load of [loadPlanEngine, loadRoutePlanner, loadDrivePlanView, loadRatePlannedDrive, loadSpiritedDrives]) {
          warm(load);
        }
      }, 3000);
    } else if (attempt < HEAVY_PREFETCH_RETRIES && shouldPrefetchStyleStep()) {
      window.setTimeout(() => heavy(attempt + 1), HEAVY_PREFETCH_RETRY_MS);
    }
  };

  // Stage 1: warm the immediate next step (StyleStep, ~5 KB gzip) on 3G/4G/broadband once paint settles.
  window.setTimeout(() => {
    if (!shouldPrefetchStyleStep()) return;
    idle(() => {
      if (!shouldPrefetchStyleStep()) return;
      warm(loadStyleStep);
      heavy(0);
    }, 2000);
  }, 1200);
}
