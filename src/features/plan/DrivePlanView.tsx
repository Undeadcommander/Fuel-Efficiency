/**
 * WORKSTREAM C: the drive-plan screen. Route comparison, plan KPIs, map with
 * cue markers, speed/elevation profile, cue timeline, traffic status and a
 * printable cue sheet. Reads everything from the app store.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isLight } from '../../shared/signals';
import { levelById } from '../../shared/style';
import { useAppStore } from '../../state/store';
import { OpenInMaps } from '../map/OpenInMaps';
import { RouteMap } from '../map/RouteMap';
import { CueSheet } from './CueSheet';
import { CueTimeline } from './CueTimeline';
import { PlanKpis } from './PlanKpis';
import { PrintOnly } from './PrintOnly';
import { ProfileChart } from './ProfileChart';
import { RouteComparison } from './RouteComparison';
import { SignalSettingsPanel } from './SignalSettingsPanel';
import { TrafficStatusBar } from './TrafficStatusBar';
import { useControlsLoading } from './useControlsLoading';
import './plan.css';

export function DrivePlanView() {
  // One shallow-compared subscription per group: re-render only when a field actually changes.
  const { scored, status, error, refreshError, response, selectedRouteId, hasPlanData, streaming } = useAppStore(
    useShallow((s) => ({
      streaming: Boolean(s.routes.streaming),
      scored: s.routes.scored,
      status: s.routes.status,
      error: s.routes.error,
      refreshError: s.routes.refreshError,
      response: s.routes.response,
      selectedRouteId: s.routes.selectedRouteId,
      hasPlanData: Boolean(s.plan && s.routes.scored.length),
    })),
  );
  const { plan, vehicle, style, waypoints, departAt, departTimeZone, autoRefresh, signals } = useAppStore(
    useShallow((s) => ({
      plan: s.plan,
      vehicle: s.vehicle,
      style: s.style,
      waypoints: s.waypoints,
      departAt: s.departAt,
      departTimeZone: s.departTimeZone,
      autoRefresh: s.trafficAutoRefresh,
      signals: s.signals,
    })),
  );
  const { setSignalOverride, setSignalWaitOverride, selectRoute, planRoutes, setStep } = useAppStore(
    useShallow((s) => ({
      setSignalOverride: s.setSignalOverride,
      setSignalWaitOverride: s.setSignalWaitOverride,
      selectRoute: s.selectRoute,
      planRoutes: s.planRoutes,
      setStep: s.setStep,
    })),
  );
  // A new array every render would re-render the memoized map; derive it only when the scored routes change.
  const mapRoutes = useMemo(() => scored.map((s) => s.route), [scored]);

  const [activeCueId, setActiveCueId] = useState<string | undefined>();
  const [refreshCooldown, setRefreshCooldown] = useState(false);
  useEffect(() => {
    if (!refreshCooldown) return;
    const id = window.setTimeout(() => setRefreshCooldown(false), 30_000);
    return () => window.clearTimeout(id);
  }, [refreshCooldown]);
  const refresh = useCallback(() => {
    if (refreshCooldown) return;
    setRefreshCooldown(true);
    void planRoutes({ isRefresh: true, fresh: true });
  }, [planRoutes, refreshCooldown]);

  // A new plan (route switch, style change, traffic refresh) gets fresh cue ids.
  useEffect(() => {
    if (activeCueId && !plan?.cues.some((c) => c.id === activeCueId)) setActiveCueId(undefined);
  }, [plan, activeCueId]);

  const loading = status === 'loading';
  const selected = scored.find((s) => s.route.id === (plan?.routeId ?? selectedRouteId));
  const controlsLoading = useControlsLoading(selected?.route);
  const level = levelById(style.levelId);

  if (!plan || scored.length === 0) {
    if (loading)
      return (
        <section className="card plan-state" aria-busy="true">
          <div className="row gap-sm">
            <span className="spinner" aria-hidden />
            <strong>Planning routes with current traffic…</strong>
          </div>
          <p className="subtle">Scoring every option for your car and style, then building the drive plan.</p>
        </section>
      );
    if (status === 'error' && !hasPlanData)
      return (
        <section className="card plan-state">
          <div className="alert danger" role="alert">
            {error ?? 'Could not plan the route.'}
          </div>
          <div className="row wrap gap-sm">
            <button type="button" className="btn primary" onClick={() => void planRoutes()}>
              Try again
            </button>
            <button type="button" className="btn" onClick={() => setStep('route')}>
              Edit the route
            </button>
          </div>
        </section>
      );
    return (
      <section className="card plan-state">
        <h2>No drive plan yet</h2>
        <p className="muted">Pick a start and a destination and Throttle Coach will compare routes and build your plan.</p>
        <div>
          <button type="button" className="btn primary" onClick={() => setStep('route')}>
            Plan a route
          </button>
        </div>
      </section>
    );
  }

  return (
    <div className={`drive-plan stack-lg ${loading ? 'refreshing' : ''}`} aria-busy={loading}>
      <section className="card">
        <div className="row between wrap gap-sm">
          <div>
            <div className="eyebrow">Drive plan · {level.name}</div>
            <h2>{selected?.route.label ?? 'Your route'}</h2>
          </div>
          <button type="button" className="btn sm" onClick={() => window.print()}>
            Print cue sheet
          </button>
        </div>
        {selected && <OpenInMaps route={selected.route} name={selected.route.label} size="sm" autoCheck={false} />}
        <TrafficStatusBar
          source={response?.trafficSource}
          fetchedAt={response?.fetchedAt}
          departAt={departAt}
          timeZone={departTimeZone}
          autoRefresh={autoRefresh}
          refreshing={loading}
          refreshCooldown={refreshCooldown}
          warnings={response?.warnings ?? []}
          onRefresh={refresh}
        />
        {streaming && (
          <p className="muted" role="status" aria-live="polite">
            <span className="badge info">Live</span> Comparing more route options; your plan updates if a better one arrives.
          </p>
        )}
        {(refreshError || (status === 'error' && error)) && (
          <div className="alert danger" role="alert">
            Traffic refresh failed: {refreshError ?? error}. Showing your last plan; it will try again automatically.
          </div>
        )}
        <PlanKpis
          plan={plan}
          vehicle={vehicle}
          departureTime={departAt ?? response?.fetchedAt ?? selected?.route.departureTime}
          timeZone={departTimeZone}
          controlsLoading={controlsLoading}
          smartDefaults={signals.smartDefaults}
          hasEstimatedLights={Boolean(selected?.route.trafficControls?.some((c) => isLight(c.kind) && c.estimate !== undefined))}
        />
        <SignalSettingsPanel />
        <ul className="plan-summary">
          {plan.summary.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </section>

      <section className="card" aria-labelledby="routes-h">
        <div className="row between wrap gap-sm">
          <h3 id="routes-h">Compare routes</h3>
          <span className="subtle">Ranked for {level.name.toLowerCase()} driving in your car. Pick any route.</span>
        </div>
        <RouteComparison scored={scored} selectedRouteId={plan.routeId} vehicle={vehicle} onSelect={selectRoute} />
      </section>

      <section className="card flush plan-map-card" aria-label="Map of the routes and cues">
        <RouteMap
          routes={mapRoutes}
          selectedRouteId={plan.routeId}
          onSelectRoute={selectRoute}
          cues={plan.cues}
          activeCueId={activeCueId}
          onCueClick={setActiveCueId}
          waypoints={waypoints}
          showTraffic={response?.trafficSource !== 'simulated'}
          signalSettings={signals}
          onSignalOverride={setSignalOverride}
          onSignalWaitOverride={setSignalWaitOverride}
          height="clamp(260px, 46vh, 440px)"
        />
      </section>

      <section className="card" aria-labelledby="cues-h">
        <div className="row between wrap gap-sm">
          <h3 id="cues-h">Where and how to drive</h3>
          <span className="subtle">{plan.cues.length} cues · tap one to find it on the map and chart</span>
        </div>
        <CueTimeline
          cues={plan.cues}
          vehicle={vehicle}
          activeCueId={activeCueId}
          onSelect={setActiveCueId}
          signals={signals}
          onSignalOverride={setSignalOverride}
          onSignalWaitOverride={setSignalWaitOverride}
          route={selected?.route}
        />
      </section>

      <section className="card" aria-labelledby="profile-h">
        <div className="row between wrap gap-sm">
          <h3 id="profile-h">Speed &amp; elevation profile</h3>
          <span className="subtle">Planned speed never exceeds the posted limit.</span>
        </div>
        <ProfileChart profile={plan.profile} cues={plan.cues} activeCueId={activeCueId} onCueClick={setActiveCueId} />
      </section>

      <PrintOnly>
        <CueSheet plan={plan} route={selected} vehicle={vehicle} levelName={level.name} signals={signals} />
      </PrintOnly>
    </div>
  );
}
