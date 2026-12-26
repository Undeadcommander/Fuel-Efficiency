/** App shell: top bar, the current screen, notices and the sign-in dialog. PARENT-OWNED. */
import { Suspense, useEffect, useRef, useState } from 'react';
import { getHealth } from './api/client';
import { AccountDialogs } from './features/account/AccountMenu';
import { HeldMap, MapHost } from './features/map/mapHost';
import { prewarmLocation } from './features/route/useLocationGate';
import { prefetchMenus } from './features/vehicle/vehicleApi';
import {
  CarPage,
  DrivePlanView,
  RatePlannedDrive,
  RoutePlanner,
  SpiritedDrives,
  prefetchLikelyNext,
  prefetchScreens,
} from './lazyScreens';
import type { HealthResponse } from './shared/api';
import { afterPageLoad, prefetchDisallowed } from './lazyImport';
import { StepErrorBoundary } from './shell/StepErrorBoundary';
import { TopBar } from './shell/TopBar';
import { isPlanStale, TRAFFIC_REFRESH_MS, useAppStore } from './state/store';
import './App.css';

function useHealth() {
  const [health, setHealth] = useState<HealthResponse | undefined>();
  useEffect(() => {
    let alive = true;
    getHealth().then((h) => alive && setHealth(h), () => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return health;
}

/** Age of the current plan's traffic in ms (Infinity when unknown); a server clock ahead of ours reads as fresh. */
function planAgeMs(): number {
  const last = useAppStore.getState().routes.lastFetchedAt;
  const t = last ? new Date(last).getTime() : NaN;
  return Number.isFinite(t) ? Math.max(0, Date.now() - t) : Infinity;
}

/**
 * Re-plans with fresh traffic every TRAFFIC_REFRESH_MS while a plan is on screen AND the tab is visible.
 * Each re-plan spends 2-3 TomTom calls from a shared daily budget, so a hidden tab runs no timer at all; when it
 * becomes visible again it re-plans at once if the traffic is stale, otherwise when the plan turns
 * TRAFFIC_REFRESH_MS old. Any re-plan in between (manual refresh, settings change) pushes the next one back.
 */
export function useTrafficAutoRefresh() {
  const enabled = useAppStore((s) => s.trafficAutoRefresh);
  const step = useAppStore((s) => s.step);
  // Gate on having a plan, not on status: a failed refresh must not stop future refreshes.
  const hasPlan = useAppStore((s) => Boolean(s.plan && s.routes.response) && !isPlanStale(s));
  const departAt = useAppStore((s) => s.departAt);
  const planRoutes = useAppStore((s) => s.planRoutes);
  useEffect(() => {
    // Predicted (future departure) traffic doesn't change minute to minute.
    if (!enabled || step !== 'plan' || !hasPlan || departAt) return;
    let timer: number | undefined;
    const stop = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
    };
    // Re-plan if the traffic is stale (and no plan is already loading), then wait for the plan to age again.
    const run = () => {
      stop();
      if (document.visibilityState === 'hidden') return;
      const dueIn = TRAFFIC_REFRESH_MS - planAgeMs();
      if (dueIn > 0) {
        timer = window.setTimeout(run, dueIn);
        return;
      }
      if (useAppStore.getState().routes.status !== 'loading') void planRoutes({ isRefresh: true });
      // A failed refresh keeps the old fetch time: wait a full interval rather than retrying in a tight loop.
      timer = window.setTimeout(run, TRAFFIC_REFRESH_MS);
    };
    const onVisibility = () => (document.visibilityState === 'hidden' ? stop() : run());
    run();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, step, hasPlan, departAt, planRoutes]);
}

export function App() {
  const step = useAppStore((s) => s.step);
  const hasVehicle = useAppStore((s) => Boolean(s.vehicle));
  const notice = useAppStore((s) => s.trafficNotice);
  const dismissNotice = useAppStore((s) => s.dismissTrafficNotice);
  const health = useHealth();
  useTrafficAutoRefresh();
  useEffect(() => {
    prewarmLocation();
    prefetchScreens();
  }, []);
  // Without a car, picking one comes next: its menus load now (a saved car only needs them if it is changed).
  useEffect(() => (hasVehicle || prefetchDisallowed() ? undefined : afterPageLoad(prefetchMenus)), [hasVehicle]);
  // With a car chosen, the trip screens come next: they load now, so the click shows them at once.
  useEffect(() => prefetchLikelyNext(step, hasVehicle), [step, hasVehicle]);

  // Move focus to the new screen's heading so keyboard and screen-reader users land in the right place.
  const mainRef = useRef<HTMLElement>(null);
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    const heading = mainRef.current?.querySelector<HTMLElement>('h1, h2');
    if (heading) {
      if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    }
    // Below the desktop layout the page itself scrolls: start each screen at its top.
    if (typeof window.scrollTo === 'function' && window.scrollY > 0) window.scrollTo(0, 0);
  }, [step]);

  return (
    <div className="app">
      <TopBar health={health} />
      <main className="app-main" ref={mainRef}>
        <StepErrorBoundary resetKey={step}>
          <MapHost>
          <Suspense fallback={<ScreenSkeleton />}>
            {(step === 'vehicle' || step === 'style') && <CarPage />}
            {step === 'route' && <RoutePlanner />}
            {step === 'plan' && (
              <DrivePlanView
                rating={
                  <StepErrorBoundary resetKey={step} optional>
                    <Suspense fallback={null}>
                      <RatePlannedDrive />
                    </Suspense>
                  </StepErrorBoundary>
                }
              />
            )}
            {step === 'drives' && <SpiritedDrives />}
          </Suspense>
          </MapHost>
        </StepErrorBoundary>
      </main>
      {notice && (
        <div className="app-notice float-card" role="status">
          <span className="grow">{notice.message}</span>
          <button type="button" className="btn ghost sm" onClick={dismissNotice}>
            Dismiss
          </button>
        </div>
      )}
      <AccountDialogs />
    </div>
  );
}

/** Shown only while a lazy screen's chunk is still downloading (a screen already loaded renders without Suspense). */
function ScreenSkeleton() {
  return (
    <>
      <HeldMap />
      <section className="app-message" role="status" aria-busy="true">
        <h2 className="sr-only">Loading</h2>
        <div className="row gap-sm muted">
          <span className="spinner" aria-hidden /> Loading…
        </div>
      </section>
    </>
  );
}
