/** App shell: header, stepper, step content, setup sidebar. PARENT-OWNED. */
import { useEffect, useRef, useState } from 'react';
import { api } from './api/client';
import { CoachPanel } from './features/coach/CoachPanel';
import { StyleSelector } from './features/coach/StyleSelector';
import { DrivePlanView } from './features/plan/DrivePlanView';
import { RoutePlanner } from './features/route/RoutePlanner';
import { VehiclePicker } from './features/vehicle/VehiclePicker';
import type { HealthResponse } from './shared/api';
import { levelById } from './shared/style';
import { isPlanStale, TRAFFIC_REFRESH_MS, useAppStore, type Step } from './state/store';

const STEPS: Array<{ id: Step; label: string; hint: string }> = [
  { id: 'vehicle', label: 'Your car', hint: 'Any year, make & model' },
  { id: 'style', label: 'Driving style', hint: 'Efficiency ↔ exhilaration' },
  { id: 'route', label: 'Route', hint: 'US roads, live traffic' },
  { id: 'plan', label: 'Drive plan', hint: 'Where to accelerate & coast' },
];

function useHealth() {
  const [health, setHealth] = useState<HealthResponse | undefined>();
  useEffect(() => {
    const c = new AbortController();
    api.health(c.signal).then(setHealth, () => undefined);
    return () => c.abort();
  }, []);
  return health;
}

/** Re-plans with fresh traffic every few minutes while a plan is on screen. */
function useTrafficAutoRefresh() {
  const enabled = useAppStore((s) => s.trafficAutoRefresh);
  const step = useAppStore((s) => s.step);
  // Gate on having a plan, not on status: a failed refresh must not stop future refreshes.
  const hasPlan = useAppStore((s) => Boolean(s.plan && s.routes.response) && !isPlanStale(s));
  const departAt = useAppStore((s) => s.departAt);
  const planRoutes = useAppStore((s) => s.planRoutes);
  useEffect(() => {
    // Predicted (future departure) traffic doesn't change minute to minute.
    if (!enabled || step !== 'plan' || !hasPlan || departAt) return;
    const refreshIfIdle = () => {
      if (document.visibilityState === 'visible' && useAppStore.getState().routes.status !== 'loading') void planRoutes({ isRefresh: true });
    };
    const id = window.setInterval(refreshIfIdle, TRAFFIC_REFRESH_MS);
    // Coming back to a tab that was hidden past the interval: refresh right away instead of showing stale traffic.
    const onVisible = () => {
      const last = useAppStore.getState().routes.lastFetchedAt;
      if (document.visibilityState === 'visible' && (!last || Date.now() - new Date(last).getTime() >= TRAFFIC_REFRESH_MS)) refreshIfIdle();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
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

  const canVisit = (id: Step) =>
    id === 'vehicle' || ((id === 'style' || id === 'route') && Boolean(vehicle)) || (id === 'plan' && hasPlan);
  const stepIndex = STEPS.findIndex((s) => s.id === step);
  const next = STEPS[stepIndex + 1];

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
        <TrafficSourceChip health={health} />
      </header>

      <nav className="stepper" aria-label="Steps">
        {STEPS.map((s, i) => (
          <button
            key={s.id}
            className={`step ${s.id === step ? 'active' : ''} ${i < stepIndex ? 'done' : ''}`}
            onClick={() => canVisit(s.id) && setStep(s.id)}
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
      </nav>

      <div className="app-body">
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
          {step === 'style' && (
            <>
              <StyleSelector />
              <CoachPanel />
            </>
          )}
          {step === 'route' && <RoutePlanner />}
          {step === 'plan' && <DrivePlanView />}

          {next && step !== 'route' && (
            <div className="row step-footer">
              <button className="btn primary" disabled={!canVisit(next.id)} onClick={() => setStep(next.id)}>
                Continue to {next.label.toLowerCase()} →
              </button>
              {!canVisit(next.id) && step === 'vehicle' && <span className="subtle">Pick your car to continue.</span>}
            </div>
          )}
        </main>
        <SetupSidebar />
      </div>

      <footer className="app-footer subtle">
        Advice stays within posted speed limits and traffic law. Road and traffic conditions change, so always drive
        to the conditions in front of you. Vehicle data: fueleconomy.gov. Routing &amp; traffic: TomTom when configured.
      </footer>
    </div>
  );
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

function SetupSidebar() {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  const prices = useAppStore((s) => s.prices);
  const setPrices = useAppStore((s) => s.setPrices);
  const setStep = useAppStore((s) => s.setStep);
  const autoRefresh = useAppStore((s) => s.trafficAutoRefresh);
  const setAutoRefresh = useAppStore((s) => s.setTrafficAutoRefresh);
  const level = levelById(style.levelId);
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
            EPA {vehicle.ratedCityMpg}/{vehicle.ratedHighwayMpg}/{vehicle.ratedCombinedMpg} {electric ? 'MPGe' : 'MPG'}{' '}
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
        <div className="row gap-sm">
          <strong>{level.name}</strong>
          <span className="subtle">{style.exhilaration}/100 exhilaration</span>
        </div>
        <div className="style-meter" aria-hidden>
          <span style={{ left: `${style.exhilaration}%` }} />
        </div>
      </div>

      <hr className="divider" />

      <div className="stack gap-sm">
        <span className="subtle">Energy prices</span>
        {!electric && (
          <label className="field">
            <span className="label">{diesel ? 'Diesel' : 'Gasoline'} ($/gal)</span>
            <input
              className="input"
              type="number"
              step="0.01"
              min="0"
              value={diesel ? prices.dieselUsdPerGal : prices.gasUsdPerGal}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 0) setPrices(diesel ? { dieselUsdPerGal: v } : { gasUsdPerGal: v });
              }}
            />
          </label>
        )}
        {(electric || vehicle?.powertrain === 'plugin-hybrid') && (
          <label className="field">
            <span className="label">Electricity ($/kWh)</span>
            <input
              className="input"
              type="number"
              step="0.01"
              min="0"
              value={prices.electricityUsdPerKwh}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 0) setPrices({ electricityUsdPerKwh: v });
              }}
            />
          </label>
        )}
      </div>

      <hr className="divider" />

      <label className="row gap-sm toggle">
        <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
        <span>
          Re-check traffic every 5 min
          <span className="subtle block">Updates the route and the drive plan when traffic changes.</span>
        </span>
      </label>
    </aside>
  );
}
