/** App shell: header, stepper, step content, setup sidebar. PARENT-OWNED. */
import { Component, Fragment, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { getHealth } from './api/client';
import { ratingWord } from './engine/vehicleData/confidence';
import { AccountMenu } from './features/account/AccountMenu';
import { prewarmLocation } from './features/route/useLocationGate';
import { VehiclePicker } from './features/vehicle/VehiclePicker';
import { prefetchMenus } from './features/vehicle/vehicleApi';
import {
  DrivePlanView,
  RatePlannedDrive,
  RoutePlanner,
  SpiritedDrives,
  StyleStep,
  prefetchLikelyNext,
  prefetchScreens,
  prefetchStep,
  resetFailedLazyScreens,
} from './lazyScreens';
import type { HealthResponse } from './shared/api';
import { isPlugInGasElectric } from './shared/powertrain';
import { levelForExhilaration } from './shared/style';
import type { VehicleProfile } from './shared/types';
import { isChunkLoadError } from './lazyImport';
import { isPlanStale, reloadKeepingTrip, TRAFFIC_REFRESH_MS, useAppStore, type Step } from './state/store';

/** "EPA", "Rated" or "Est." in front of the car's MPG ratings. */
const ratingWordTitle = (v: VehicleProfile) => {
  const w = ratingWord(v);
  return w.charAt(0).toUpperCase() + w.slice(1);
};

const STEPS: Array<{ id: Step; label: string; hint: string }> = [
  { id: 'vehicle', label: 'Your car', hint: 'Any year, make & model' },
  { id: 'style', label: 'Driving style', hint: 'Efficiency ↔ exhilaration' },
  { id: 'route', label: 'Route', hint: 'US roads, live traffic' },
  { id: 'plan', label: 'Drive plan', hint: 'Where to accelerate & coast' },
];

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
  const setStep = useAppStore((s) => s.setStep);
  const vehicle = useAppStore((s) => s.vehicle);
  // A plan for an edited trip is not reachable until it is re-planned.
  const hasPlan = useAppStore((s) => Boolean(s.plan && s.routes.scored.length) && !isPlanStale(s));
  const notice = useAppStore((s) => s.trafficNotice);
  const dismissNotice = useAppStore((s) => s.dismissTrafficNotice);
  const health = useHealth();
  useTrafficAutoRefresh();
  useEffect(() => {
    prewarmLocation();
    prefetchMenus();
    prefetchScreens();
  }, []);
  // With a car chosen, the trip steps come next: their screens load now, so the click shows them at once.
  const hasVehicle = Boolean(vehicle);
  useEffect(() => prefetchLikelyNext(step, hasVehicle), [step, hasVehicle]);

  const canVisit = (id: Step) =>
    id === 'vehicle' ||
    ((id === 'style' || id === 'route' || id === 'drives') && Boolean(vehicle)) ||
    (id === 'plan' && hasPlan);
  const stepIndex = STEPS.findIndex((s) => s.id === step);
  // The Spirited drives finder sits beside the steps, not in the sequence: it has no "Continue" footer.
  const next = stepIndex >= 0 ? STEPS[stepIndex + 1] : undefined;

  // Move focus to the new step's heading so keyboard and screen-reader users land in the right place.
  const mainRef = useRef<HTMLElement>(null);
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    const heading = mainRef.current?.querySelector<HTMLElement>('h2');
    if (heading) {
      if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: false });
    }
  }, [step]);

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={32} height={32} />
          <div>
            <div className="brand-name">Throttle Coach</div>
            <div className="brand-tag">Drive your car smarter, as efficient or as fun as you like</div>
          </div>
        </div>
        <div className="app-header-end">
          <TrafficSourceChip health={health} />
          <AccountMenu />
        </div>
      </header>

      <nav className="stepper" aria-label="Steps">
        {STEPS.map((s, i) => (
          <button
            key={s.id}
            className={`step ${s.id === step ? 'active' : ''} ${i < stepIndex ? 'done' : ''}`}
            onClick={() => canVisit(s.id) && setStep(s.id)}
            onPointerEnter={() => canVisit(s.id) && prefetchStep(s.id)}
            onFocus={() => canVisit(s.id) && prefetchStep(s.id)}
            disabled={!canVisit(s.id)}
            aria-current={s.id === step ? 'step' : undefined}
          >
            <span className="step-num">{i + 1}</span>
            <span className="step-text">
              <span className="step-label">{s.label}</span>
              <span className="step-hint">{s.hint}</span>
            </span>
          </button>
        ))}
        <button
          className={`step step-drives ${step === 'drives' ? 'active' : ''}`}
          onClick={() => canVisit('drives') && setStep('drives')}
          onPointerEnter={() => canVisit('drives') && prefetchStep('drives')}
          onFocus={() => canVisit('drives') && prefetchStep('drives')}
          disabled={!canVisit('drives')}
          aria-current={step === 'drives' ? 'page' : undefined}
          title={vehicle ? undefined : 'Pick your car first'}
        >
          <span className="step-num" aria-hidden>
            ★
          </span>
          <span className="step-text">
            <span className="step-label">Spirited drives</span>
            <span className="step-hint">Fun roads near you, for your car</span>
          </span>
        </button>
      </nav>

      {/* Spirited drives uses the full width for its list + map; its own sticky bar holds its settings. */}
      <div className={`app-body ${step === 'drives' ? 'is-wide' : ''}`}>
        <main className="app-main stack-lg" ref={mainRef}>
          {notice && (
            <div className="alert info traffic-notice" role="status">
              <span className="grow">{notice.message}</span>
              <button className="btn ghost sm" onClick={dismissNotice}>
                Dismiss
              </button>
            </div>
          )}
          {step === 'vehicle' && <VehiclePicker />}
          {(step === 'style' || step === 'route' || step === 'plan' || step === 'drives') && (
            <StepErrorBoundary resetKey={step}>
              <Suspense fallback={<ScreenSkeleton />}>
                {step === 'style' && <StyleStep />}
                {step === 'route' && <RoutePlanner />}
                {step === 'plan' && (
                  <>
                    <StepErrorBoundary resetKey={step} optional>
                      <Suspense fallback={null}>
                        <RatePlannedDrive />
                      </Suspense>
                    </StepErrorBoundary>
                    <DrivePlanView />
                  </>
                )}
                {step === 'drives' && <SpiritedDrives />}
              </Suspense>
            </StepErrorBoundary>
          )}

          {next && step !== 'route' && (
            <div className="row step-footer">
              <button
                className="btn primary"
                disabled={!canVisit(next.id)}
                onClick={() => setStep(next.id)}
                onPointerEnter={() => canVisit(next.id) && prefetchStep(next.id)}
                onFocus={() => canVisit(next.id) && prefetchStep(next.id)}
              >
                Continue to {next.label.toLowerCase()} →
              </button>
              {!canVisit(next.id) && step === 'vehicle' && <span className="subtle">Pick your car to continue.</span>}
            </div>
          )}
        </main>
        {step !== 'drives' && <SetupSidebar />}
      </div>

      <footer className="app-footer subtle">
        Advice stays within posted speed limits and traffic law. Road and traffic conditions change, so always drive
        to the conditions in front of you. Vehicle data: fueleconomy.gov. Routing &amp; traffic: TomTom when configured.{' '}
        <a href={`${import.meta.env.BASE_URL}privacy.html`}>Privacy</a>
      </footer>
    </div>
  );
}

/** Shown only while a lazy screen's chunk is still downloading (a screen already loaded renders without Suspense). */
function ScreenSkeleton() {
  return (
    <section className="card" role="status" aria-busy="true">
      <h2 className="sr-only">Loading</h2>
      <div className="row gap-sm muted">
        <span className="spinner" aria-hidden /> Loading…
      </div>
    </section>
  );
}

/** Isolates a lazy step chunk failure so a flaky network or post-deploy hash mismatch never takes down the whole app. */
class StepErrorBoundary extends Component<
  { resetKey: string; optional?: boolean; children: ReactNode },
  { failed: boolean; chunkError: boolean; attempt: number; busy: boolean; unreachable: boolean }
> {
  state = { failed: false, chunkError: false, attempt: 0, busy: false, unreachable: false };

  constructor(props: { resetKey: string; optional?: boolean; children: ReactNode }) {
    super(props);
    // A boundary mounting fresh (e.g. the optional RatePlannedDrive one on re-entering the plan) retries chunks that
    // failed earlier; otherwise React.lazy's cached rejection would hide that screen until a full reload.
    resetFailedLazyScreens();
  }

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, chunkError: isChunkLoadError(error) };
  }

  /** Bumped when the step changes or the boundary goes away, so a retry still waiting on the network gives up. */
  private generation = 0;

  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey === this.props.resetKey) return;
    this.generation++;
    if (this.state.failed || this.state.busy) {
      resetFailedLazyScreens();
      this.setState({ failed: false, chunkError: false, busy: false, unreachable: false });
    }
  }

  componentWillUnmount() {
    this.generation++;
  }

  private retryInPage = () => {
    resetFailedLazyScreens();
    this.setState((s) => ({ failed: false, attempt: s.attempt + 1, busy: false }));
  };

  /** A failed chunk only loads again after a reload (Chromium keeps the failure), so reload, keeping the trip. */
  private retry = async () => {
    if (!this.state.chunkError) return this.retryInPage();
    const gen = this.generation;
    this.setState({ busy: true });
    if (await reloadKeepingTrip({ stillValid: () => gen === this.generation })) return;
    if (gen !== this.generation) return;
    // Still unreachable (or just reloaded): try in this page, which also works in browsers that don't keep failures.
    this.setState({ unreachable: true });
    this.retryInPage();
  };

  render() {
    if (this.state.failed) {
      if (this.props.optional) return null;
      return (
        <section className="card stack gap-sm" role="alert">
          <h2>Couldn’t load this screen</h2>
          <p className="muted">
            {this.state.unreachable
              ? 'Still can’t reach Throttle Coach. Try again once you’re back online; your trip is kept.'
              : 'Check your connection and try again, or reload the page if an update was just deployed.'}
          </p>
          <div className="row gap-sm">
            <button type="button" className="btn primary" disabled={this.state.busy} onClick={() => void this.retry()}>
              {this.state.busy ? 'Trying…' : 'Try again'}
            </button>
            <button
              type="button"
              className="btn ghost"
              onClick={() => void reloadKeepingTrip({ force: true })}
            >
              Reload page
            </button>
          </div>
        </section>
      );
    }
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
  }
}

function TrafficSourceChip({ health }: { health?: HealthResponse }) {
  if (!health) return <span className="chip">Checking data sources…</span>;
  return health.tomtomConfigured ? (
    <span className="badge ok" title="Routing and traffic from TomTom">
      ● Live traffic
    </span>
  ) : (
    <span className="badge warn" title="Add TOMTOM_API_KEY to .env for live traffic">
      ● Simulated traffic
    </span>
  );
}

const STYLE_COMMIT_DELAY_MS = 150;

/** Sidebar style readout + gradient bar whose knob can be dragged (or moved with the arrow keys). */
function StyleDragMeter({ disabled }: { disabled: boolean }) {
  const exhilaration = useAppStore((s) => s.style.exhilaration);
  const setExhilaration = useAppStore((s) => s.setExhilaration);
  // Moves locally at once; commits to the store shortly after (re-planning can be heavy).
  const [draft, setDraft] = useState(exhilaration);
  const timer = useRef<number | undefined>(undefined);
  const dragging = useRef(false);
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => setDraft(exhilaration), [exhilaration]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const commit = (x: number, immediate = false) => {
    const v = Math.min(100, Math.max(0, Math.round(x)));
    setDraft(v);
    window.clearTimeout(timer.current);
    if (immediate) setExhilaration(v);
    else timer.current = window.setTimeout(() => setExhilaration(v), STYLE_COMMIT_DELAY_MS);
  };
  const fromPointer = (clientX: number) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    commit(((clientX - rect.left) / rect.width) * 100);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    dragging.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    fromPointer(e.clientX);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragging.current) fromPointer(e.clientX);
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    commit(draft, true);
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = e.shiftKey ? 10 : 1;
    let next: number | undefined;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = draft + step;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = draft - step;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = 100;
    else if (e.key === 'PageUp') next = draft + 10;
    else if (e.key === 'PageDown') next = draft - 10;
    if (next === undefined) return;
    e.preventDefault();
    commit(next);
  };

  const level = levelForExhilaration(draft);
  return (
    <>
      <div className="row gap-sm">
        <strong>{level.name}</strong>
        <span className="subtle">{draft}/100 exhilaration</span>
      </div>
      <div
        className={`style-meter${disabled ? ' disabled' : ''}`}
        ref={barRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label="Efficiency to exhilaration"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={draft}
        aria-valuetext={`${level.name}, ${draft} of 100 exhilaration`}
        aria-disabled={disabled}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onKeyDown}
      >
        <span style={{ left: `${draft}%` }} />
      </div>
    </>
  );
}

const PRICE_COMMIT_DELAY_MS = 250;

/**
 * Number input that keeps the typed text locally. Every committed price triggers a full re-score, so the store is
 * updated 250 ms after the last keystroke, and at once on blur or Enter.
 */
function PriceInput({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  const timer = useRef<number | undefined>(undefined);
  const lastCommitted = useRef(value);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;

  // Follow outside changes (e.g. switching fuel type) but never fight what the user is typing.
  useEffect(() => {
    if (value !== lastCommitted.current) {
      lastCommitted.current = value;
      setText(String(value));
    }
  }, [value]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const commit = (raw: string) => {
    window.clearTimeout(timer.current);
    const v = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(v) || v < 0 || v === lastCommitted.current) return;
    lastCommitted.current = v;
    commitRef.current(v);
  };

  return (
    <input
      className="input"
      type="number"
      step="0.01"
      min="0"
      value={text}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => commit(raw), PRICE_COMMIT_DELAY_MS);
      }}
      onBlur={(e) => commit(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit(e.currentTarget.value);
      }}
    />
  );
}

function SetupSidebar() {
  const vehicle = useAppStore((s) => s.vehicle);
  const prices = useAppStore((s) => s.prices);
  const setPrices = useAppStore((s) => s.setPrices);
  const setStep = useAppStore((s) => s.setStep);
  const autoRefresh = useAppStore((s) => s.trafficAutoRefresh);
  const setAutoRefresh = useAppStore((s) => s.setTrafficAutoRefresh);
  const departAt = useAppStore((s) => s.departAt);
  const electric = vehicle?.powertrain === 'electric';
  const diesel = vehicle?.fuel.kind === 'diesel';

  return (
    <aside className="app-aside card" aria-label="Your setup">
      <div className="eyebrow">Your setup</div>

      <div className="stack gap-xs">
        <div className="row between">
          <span className="subtle">Car</span>
          <button className="btn ghost sm" onClick={() => setStep('vehicle')}>
            Change
          </button>
        </div>
        <strong>{vehicle ? vehicle.label : 'No car selected'}</strong>
        {vehicle && (
          <span className="subtle">
            {ratingWordTitle(vehicle)} {vehicle.ratedCityMpg}/{vehicle.ratedHighwayMpg}/{vehicle.ratedCombinedMpg} {electric ? 'MPGe' : 'MPG'}{' '}
            city/hwy/comb
          </span>
        )}
      </div>

      <hr className="divider" />

      <div className="stack gap-xs">
        <div className="row between">
          <span className="subtle">Style</span>
          {vehicle && (
            <button className="btn ghost sm" onClick={() => setStep('style')}>
              Adjust
            </button>
          )}
        </div>
        <StyleDragMeter disabled={!vehicle} />
      </div>

      <hr className="divider" />

      <div className="stack gap-sm">
        <span className="subtle">Energy prices</span>
        {!electric && (
          <label className="field">
            <span className="label">{diesel ? 'Diesel' : 'Gasoline'} ($/gal)</span>
            <PriceInput
              value={diesel ? prices.dieselUsdPerGal : prices.gasUsdPerGal}
              onCommit={(v) => setPrices(diesel ? { dieselUsdPerGal: v } : { gasUsdPerGal: v })}
            />
          </label>
        )}
        {(electric || (vehicle && isPlugInGasElectric(vehicle.powertrain))) && (
          <label className="field">
            <span className="label">Electricity ($/kWh)</span>
            <PriceInput value={prices.electricityUsdPerKwh} onCommit={(v) => setPrices({ electricityUsdPerKwh: v })} />
          </label>
        )}
      </div>

      <hr className="divider" />

      <label className="row gap-sm toggle">
        <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
        <span>
          {departAt ? 'Auto-refresh paused for future departure' : `Re-check traffic every ${Math.round(TRAFFIC_REFRESH_MS / 60_000)} min`}
          <span className="subtle block">
            {departAt
              ? 'Predicted traffic for a scheduled departure does not auto-refresh; live trips re-check every 15 min while open.'
              : 'Updates the route and the drive plan when traffic changes. Paused while this tab is in the background.'}
          </span>
        </span>
      </label>
    </aside>
  );
}
