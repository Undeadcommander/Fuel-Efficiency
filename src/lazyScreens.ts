/**
 * Dynamic-import factories for non-initial step screens (coaching, Leaflet, routing/plan engines, saved drives).
 * One place, so `React.lazy`, idle prefetch, and hover/focus prefetch share exactly the same chunks.
 */
import { createElement, lazy, type ComponentType } from 'react';
import { mapDrawn } from './features/map/mapDrawn';
import { afterPageLoad, connection, prefetchDisallowed, whenOnline } from './lazyImport';
import { morphSoon } from './shell/morph';
import type { Popover } from './shell/TopBar';
import { loadPlanEngine, registerPlanViewOpener, type Step } from './state/store';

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
const importCarPage = () => import('./features/vehicle/CarPage').then((m) => ({ default: m.CarPage }));
const importCarPane = () => import('./features/vehicle/CarPane').then((m) => ({ default: m.CarPane }));
const importCarPanel = () => import('./features/vehicle/CarPanel').then((m) => ({ default: m.CarPanel }));
const importDrivesSummary = () => import('./features/drives/DrivesSummary').then((m) => ({ default: m.DrivesSummary }));
const importDrivesPanel = () => import('./features/drives/DrivesPanel').then((m) => ({ default: m.DrivesPanel }));
const importSpiritedDrives = () => import('./features/drives/SpiritedDrives').then((m) => ({ default: m.SpiritedDrives }));
const importDrivePlanView = () => import('./features/plan/DrivePlanView').then((m) => ({ default: m.DrivePlanView }));
const importRatePlannedDrive = () =>
  import('./features/drives/saved/RatePlannedDrive').then((m) => ({ default: m.RatePlannedDrive }));
const importTripPanel = () => import('./features/route/TripPanel').then((m) => ({ default: m.TripPanel }));
const importBarDropdown = () => import('./shell/BarDropdown').then((m) => ({ default: m.BarDropdown<Popover> }));
const importStyleSettings = () => import('./shell/StyleSettings').then((m) => ({ default: m.StyleSettings }));
const importGpx = () => import('./features/route/GpxImport').then((m) => ({ default: m.GpxImport }));
const importRoutePlanner = () => import('./features/route/RoutePlanner').then((m) => ({ default: m.RoutePlanner }));

export const CarPage = retryableLazy(importCarPage);
/** Choosing a car, inside the start card. */
export const CarPane = retryableLazy(importCarPane);
/** The top bar's car dropdown. */
export const CarPanel = retryableLazy(importCarPanel);
export const DrivesSummary = retryableLazy(importDrivesSummary);
/** The top bar's area and mix dropdowns. */
export const DrivesPanel = retryableLazy(importDrivesPanel);
export const SpiritedDrives = retryableLazy(importSpiritedDrives);
export const DrivePlanView = retryableLazy(importDrivePlanView);
export const RatePlannedDrive = retryableLazy(importRatePlannedDrive);
export const RoutePlanner = retryableLazy(importRoutePlanner);
/** Reading a GPX file: only for people who follow a recorded route. */
export const GpxImport = retryableLazy(importGpx);
export const TripPanel = retryableLazy(importTripPanel);
/** What the top bar's dropdowns open in, on wide screens. */
export const BarDropdown = retryableLazy(importBarDropdown);
/** The top bar's style dropdown. */
export const StyleSettings = retryableLazy(importStyleSettings);

// Warm-up entry points: the same import the screens render from.
export const loadCarPage = () => CarPage.preload();
export const loadCarPane = () => CarPane.preload();
export const loadSpiritedDrives = () => Promise.all([SpiritedDrives.preload(), DrivesSummary.preload(), DrivesPanel.preload()]);
export const loadDrivePlanView = () => DrivePlanView.preload();
export const loadRatePlannedDrive = () => RatePlannedDrive.preload();
export const loadRoutePlanner = () => RoutePlanner.preload();
export const loadTripPanel = () => TripPanel.preload();

/**
 * Whether to speculatively prefetch heavier map/plan/drives chunks after paint settles.
 * Skips metered or constrained links (Save-Data, slow-2g, 2g, 3g, or RTT > 350 ms) while keeping full idle
 * prefetching on 4G/broadband and browsers without `navigator.connection`. There is no downlink threshold: a fresh
 * browser has little transfer history, so Chromium's downlink estimate starts low (about 1.6 Mbps) even on fast links,
 * and `effectiveType` already reflects the link speed.
 */
export function shouldPrefetchScreens(): boolean {
  if (prefetchDisallowed()) return false;
  const conn = connection();
  if (!conn) return true;
  if (conn.effectiveType && conn.effectiveType !== '4g') return false;
  if (typeof conn.rtt === 'number' && conn.rtt > 350) return false;
  return true;
}

/**
 * Whether to warm the screens the user is about to open (their car is chosen, so the trip steps come next).
 * Only Save-Data and links of about 2G skip it: on 3G the download would otherwise happen on the click itself.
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
  if (connection()?.saveData) return;
  if (step === 'vehicle' || step === 'style') warm(loadCarPage);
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

/** Warms the car dropdown (on hover or focus of its button). */
export function prefetchCar(): void {
  if (!prefetchDisallowed()) warm(() => CarPanel.preload());
}

/** Warms the style dropdown (on hover or focus of its button). */
export function prefetchStyle(): void {
  if (!prefetchDisallowed()) warm(() => StyleSettings.preload());
}

/** Warms the trip dropdown and the screen it expands to (on hover or focus of its button). */
export function prefetchTrip(): void {
  if (prefetchDisallowed()) return;
  warm(loadTripPanel);
  prefetchStep('route');
}

/** The next screens' code waits this long for a map that doesn't come. */
const MAP_WAIT_MS = 6_000;

/**
 * Warms the screens that follow where the user is now: with a car chosen, the trip form from the car page; from the
 * trip form and Go for a drive, the plan. Waits for the page's own load and its map first (a returning user's saved car would
 * otherwise start ~150 KB of speculative code ahead of them). Repeat calls are free (every screen has one
 * shared import). Returns a cancel function for an effect cleanup.
 */
export function prefetchLikelyNext(step: Step, hasVehicle: boolean): () => void {
  if (typeof window === 'undefined' || !hasVehicle || !shouldPrefetchLikelyNext()) return () => undefined;
  let off = false;
  const start = () => {
    if (off) return;
    warm(BarDropdown.preload); // every screen but the start has the whole bar
    if (step === 'vehicle' || step === 'style') {
      warm(loadRoutePlanner);
      warm(loadPlanEngine);
    } else if (step === 'route' || step === 'drives') {
      warm(loadDrivePlanView);
      warm(loadRatePlannedDrive);
      warm(loadPlanEngine);
    }
  };
  const cancel = afterPageLoad(() => void Promise.race([mapDrawn, new Promise((go) => setTimeout(go, MAP_WAIT_MS))]).then(start));
  return () => {
    off = true;
    cancel();
  };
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
  if (prefetched || typeof window === 'undefined' || prefetchDisallowed()) return;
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
        for (const load of [loadPlanEngine, loadRoutePlanner, BarDropdown.preload, loadTripPanel, CarPanel.preload, StyleSettings.preload, loadDrivePlanView, loadRatePlannedDrive, loadSpiritedDrives]) {
          warm(load);
        }
      }, 3000);
    } else if (attempt < HEAVY_PREFETCH_RETRIES && !prefetchDisallowed()) {
      window.setTimeout(() => heavy(attempt + 1), HEAVY_PREFETCH_RETRY_MS);
    }
  };

  // Stage 1: warm the immediate next step (choosing a car) on 3G/4G/broadband once paint settles.
  window.setTimeout(() => {
    if (prefetchDisallowed()) return;
    idle(() => {
      if (prefetchDisallowed()) return;
      warm(loadCarPane);
      warm(loadCarPage);
      heavy(0);
    }, 2000);
  }, 1200);
}

registerPlanViewOpener((open, dropped) => morphSoon(loadDrivePlanView, open, 'screen', { dropped }));
