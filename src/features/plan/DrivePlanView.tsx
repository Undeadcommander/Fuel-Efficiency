/**
 * The drive-plan screen. The drive (or the car's tips for it) in a panel on the left, the map with the
 * route colored by what to do, and the speed/elevation strip. The map fills the window and the others are cards over it;
 * on phones one sheet that holds both. Reads everything from the app store.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { buildCoachReport } from '../../engine/coach';
import { createDistanceCursor } from '../../shared/distanceCursor';
import { shortPlace } from '../../shared/placeName';
import { isLight } from '../../shared/signals';
import { levelById } from '../../shared/style';
import { CONTROLS_WARNINGS } from '../../shared/trafficWarnings';
import type { LatLng, SpeedMode, SpeedProfilePoint } from '../../shared/types';
import { formatDuration, formatMiles } from '../../shared/units';
import { AppFooter } from '../../shell/AppFooter';
import { useBackCloses } from '../../shell/backCloses';
import { Dialog } from '../../shell/Dialog';
import { ChevronDown, ChevronRight } from '../../shell/icons';
import { PrintIcon } from '../../shell/menuIcons';
import { EdgeTab } from '../../shell/MapToggle';
import { ScrollThumb } from '../../shell/ScrollThumb';
import { Seg } from '../../shell/Seg';
import { SheetCard, useSheet } from '../../shell/Sheet';
import { scrollToRow } from './scrollToRow';
import { useFloatingCards } from '../../shell/useFloatingCards';
import { controlsMissing, isPlanStale, useAppStore } from '../../state/store';
import { useIsNarrow } from '../../shell/useIsNarrow';
import { OpenInMaps } from '../map/OpenInMaps';
import { roadKey } from '../map/geometry';
import { ScreenMap } from '../map/LazyRouteMap';
import { dragSlotPoint, placePoint, TripUndoNote } from '../route/TripFields';
import { isFilled } from '../route/waypoints';
import { BetterRoute, betterRouteText } from './BetterRoute';
import { CueSheet } from './CueSheet';
import { CueTimeline } from './CueTimeline';
import { buildLegs, type Leg } from './legs';
import { expectedReds, LightsView } from './LightsView';
import { PlanSweep } from './PlanSweep';
import { PlanKpis } from './PlanKpis';
import { mpgBandText } from './planFormat';
import { PrintOnly } from './PrintOnly';
import { ProfileChart } from './ProfileChart';
import { RouteComparison } from './RouteComparison';
import { requestCarTips } from '../vehicle/openTips';
import { clearRequestedTip, requestedTip } from './openTip';
import { placeTips, tipsForLegs } from './tipSpots';
import { savingText, TipsView } from './TipsView';
import { TrafficStatusBar } from './TrafficStatusBar';
import { useControlsLoading } from './useControlsLoading';
import { useSettleRoute } from './useSettleRoute';
import { goTo } from '../../shell/goTo';
import '../../styles/later.css';
import '../map/marks.css';
import './plan.css';

type PanelView = 'drive' | 'tips' | 'lights';

/** Width the open routes card takes from the map's right side. */
const ROUTES_CARD_INSET = 336;
/** In a smaller window that leaves no room for the route: the card starts folded, and the map ignores it when open. */
const roomForRoutes = () => window.innerWidth >= 1000;

const placeOnMap = (p: LatLng) => void placePoint(p);

const COUNT_WORD = ['', 'One way', 'Two ways', 'Three ways', 'Four ways', 'Five ways', 'Six ways'];

export function DrivePlanView({ rating }: { rating?: ReactNode }) {
  // One shallow-compared subscription per group: re-render only when a field actually changes.
  const { scored, status, error, refreshError, response, selectedRouteId, streaming, userSelected } = useAppStore(
    useShallow((s) => ({
      streaming: Boolean(s.routes.streaming),
      scored: s.routes.scored,
      status: s.routes.status,
      error: s.routes.error,
      refreshError: s.routes.refreshError,
      response: s.routes.response,
      selectedRouteId: s.routes.selectedRouteId,
      userSelected: s.routes.userSelected,
    })),
  );
  const { plan, vehicle, style, waypoints, departAt, departTimeZone, autoRefresh, signals, prices } = useAppStore(
    useShallow((s) => ({
      plan: s.plan,
      vehicle: s.vehicle,
      style: s.style,
      waypoints: s.waypoints,
      departAt: s.departAt,
      departTimeZone: s.departTimeZone,
      autoRefresh: s.trafficAutoRefresh,
      signals: s.signals,
      prices: s.prices,
    })),
  );
  const { setSignalOverride, setSignalWaitOverride, selectRoute, preparePick, planRoutes } = useAppStore(
    useShallow((s) => ({
      setSignalOverride: s.setSignalOverride,
      setSignalWaitOverride: s.setSignalWaitOverride,
      selectRoute: s.selectRoute,
      preparePick: s.preparePick,
      planRoutes: s.planRoutes,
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
  // The plan stays on its route when a better one turns up; that one is offered instead, unless the user picked theirs.
  // (Just opened and untouched, the plan moves to it by itself: useSettleRoute.)
  // Without their stop signs and lights the two can't be compared yet.
  const best = scored[0];
  const other = !userSelected && selected && best && best !== selected ? best : undefined;
  const otherLoading = useControlsLoading(other?.route);
  const comparing = streaming || Boolean(other && (controlsLoading || otherLoading));
  const level = levelById(style.levelId);

  const retryControls = useAppStore((s) => s.retryControls);
  const stale = useAppStore(isPlanStale);

  const [view, setView] = useState<PanelView>(() => (requestedTip() ? 'tips' : 'drive'));
  const [tipId, setTipId] = useState<string | undefined>(requestedTip);
  useEffect(clearRequestedTip, []);
  const narrow = useIsNarrow();
  /** Folded away for more map (on a desktop). */
  const [panelOpen, setPanelOpen] = useState(true);
  const [stripOpen, setStripOpen] = useState(true);
  // On a phone or in a small window the route card would cover the map: it opens from a button there.
  const [routesOpen, setRoutesOpen] = useState(!narrow && roomForRoutes());
  // The details open in the card, or on a phone on a screen of their own.
  const [details, setDetails] = useState(false);
  useEffect(() => {
    setRoutesOpen(!narrow && roomForRoutes());
    setDetails(false);
  }, [narrow]);
  const [focusRoute, setFocusRoute] = useState<{ id: string }>();
  // On a phone the panel moves with the finger, so there only its rows change.
  /** The latest pick; one still being planned gives way to it, and to leaving the plan. */
  const lastPick = useRef(0);
  useEffect(() => () => void lastPick.current++, []);
  const swapRoute = useCallback(
    (picked: string, after?: (id: string) => void, stillWanted?: () => boolean) => {
      const pick = ++lastPick.current;
      const swap = (id: string | undefined) => {
        if (id === undefined || pick !== lastPick.current || stillWanted?.() === false) return;
        selectRoute(id);
        after?.(id);
      };
      // Planned before anything moves, so that all of it changes at once.
      const ready = preparePick(picked);
      if (ready) void ready.then(swap);
      else swap(picked);
    },
    [preparePick, selectRoute],
  );
  const pickRoute = useCallback(
    (picked: string) =>
      swapRoute(picked, (id) => {
        // The map goes to the picked route; on a phone the card would hide it.
        setFocusRoute({ id });
        if (narrow) setRoutesOpen(false);
      }),
    [swapRoute, narrow],
  );
  /** Picked on the map itself: the user is looking at it, so the map stays where it is. */
  const pickOnMap = useCallback((picked: string) => swapRoute(picked), [swapRoute]);
  const worthIt = selected && other && !comparing && !stale && !loading && betterRouteText(selected, other);
  const { unsettled, movedTo } = useSettleRoute(worthIt ? other.route : undefined, swapRoute);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  /** The button goes away when pressed: the keyboard goes to what came back. */
  const afterUndo = () =>
    requestAnimationFrame(() => {
      const title = titleRef.current ?? panelRef.current?.querySelector('h1');
      if (title) title.tabIndex = -1;
      (title ?? panelRef.current?.querySelector('button'))?.focus({ preventScroll: true });
    });
  const cursor = useMemo(createDistanceCursor, []);

  const route = selected?.route;
  const road = route && roadKey(route);
  const rootRef = useRef<HTMLDivElement>(null);
  const sheet = useSheet(panelRef, narrow);
  // All the way up, the sheet takes the place of the open list, which would lie over it.
  const sheetFull = sheet.on && sheet.at === 'full';
  useEffect(() => {
    if (sheetFull) setRoutesOpen(false);
  }, [sheetFull]);
  /** The panel, the strip and the top row float over the map (MapToggle.css). */
  const covered = useMemo(
    () => sheet.covered ?? { left: panelOpen ? 424 : 0, top: 156, bottom: stripOpen ? 290 : 16 },
    [sheet.covered, panelOpen, stripOpen],
  );
  const unplannedCover = useMemo(() => sheet.covered ?? { left: 424, top: 156, bottom: 16 }, [sheet.covered]);
  useFloatingCards(rootRef, panelRef, `${road} ${controlsLoading}`, !narrow);
  const from = shortPlace(waypoints.find((w) => w.kind === 'start')?.label);
  const to = shortPlace(waypoints.find((w) => w.kind === 'end')?.label);
  const legs = useMemo(() => (plan ? buildLegs(plan.profile, route?.maneuvers, { from, to }) : []), [plan, route, from, to]);
  const modeBands = useMemo(() => (plan ? modeRuns(plan.profile) : undefined), [plan]);
  // The plan's own style, not the slider's: the tips change together with the plan, not a moment before it.
  const planStyle = plan?.style ?? style;
  const report = useMemo(() => (vehicle ? buildCoachReport(vehicle, planStyle, prices) : undefined), [vehicle, planStyle, prices]);
  const placed = useMemo(() => (plan && report ? placeTips(report.tips, plan, route) : []), [plan, report, route]);
  const legTips = useMemo(() => tipsForLegs(placed, legs), [placed, legs]);
  const pickedTip = view === 'tips' ? placed.find((p) => p.tip.id === tipId) : undefined;
  const carName = vehicle?.selection.model ?? 'car';

  const show = (next: PanelView) => setView(next);
  useBackCloses(view === 'lights' && Boolean(plan && scored.length), () => show('drive'));
  useBackCloses(narrow && routesOpen && Boolean(plan && scored.length), () => setRoutesOpen(false));
  // Back to a plan that a reload on another screen has not kept: it is made again.
  useEffect(() => {
    const s = useAppStore.getState();
    const [from, to] = [s.waypoints[0], s.waypoints.at(-1)]; // (an empty stop in between is left out of the plan)
    if (s.routes.status === 'idle' && !s.plan && s.vehicle && s.waypoints.length > 1 && from && to && isFilled(from) && isFilled(to)) void s.planRoutes();
  }, []);
  // The lights replace the whole panel: start them at the top, and come back to the row that opened them.
  const lightsRow = useRef<HTMLButtonElement>(null);
  const lastView = useRef(view);
  useEffect(() => {
    const last = lastView.current;
    lastView.current = view;
    if (last === view) return;
    if (view === 'lights') {
      sheet.toTop();
    } else if (last === 'lights') {
      lightsRow.current?.focus({ preventScroll: true });
      if (panelRef.current && lightsRow.current) scrollToRow(panelRef.current, lightsRow.current);
    }
  }, [view, sheet]);
  const legNote = (leg: Leg) => {
    const p = legTips.get(leg.id);
    if (!p) return null;
    const saves = savingText(p.tip.estSavingsPct);
    return (
      <button
        type="button"
        className="leg-tip"
        onClick={() => {
          setTipId(p.tip.id);
          show('tips');
        }}
      >
        <span className="leg-tip-tag">{carName} tip</span>
        <span className="leg-tip-title">{p.tip.title}</span>
        {saves && <span className="leg-tip-save">saves {saves}</span>}
      </button>
    );
  };

  // The keys keep the panel and its card the same elements when the plan arrives: the sheet goes on measuring them.
  if (!plan || scored.length === 0) {
    const missing = waypoints.length < 2 || !isFilled(waypoints[0]) ? 'start' : !isFilled(waypoints[waypoints.length - 1]) ? 'destination' : undefined;
    return (
      <div className="ws ws-float drive-plan is-unplanned" aria-busy={loading} ref={rootRef}>
        <div className="ws-panel sheet" ref={panelRef} key="panel">
          <SheetCard sheet={sheet} key="card">
            <section className="ws-pad stack plan-state">
              {loading ? (
                <>
                  <h1 data-peek>Planning routes with current traffic…</h1>
                  <span className="spinner" aria-hidden />
                  <p className="subtle">Scoring every option for your car and style, then building the drive plan.</p>
                </>
              ) : status === 'error' ? (
                <>
                  <div className="alert danger" role="alert" data-peek>
                    {error ?? 'Could not plan the route.'}
                  </div>
                  <div className="row wrap gap-sm">
                    <button type="button" className="btn primary" onClick={() => void planRoutes()}>
                      Try again
                    </button>
                    <button type="button" className="btn" onClick={() => goTo('route')}>
                      Edit the route
                    </button>
                  </div>
                  <TripUndoNote onUndone={afterUndo} />
                </>
              ) : !waypoints.some(isFilled) ? (
                <>
                  <h1 data-peek>No drive plan yet</h1>
                  <p className="muted">Pick a start and a destination and Throttle Coach will compare routes and build your plan.</p>
                  <div>
                    <button type="button" className="btn primary" onClick={() => goTo('route')}>
                      Plan a route
                    </button>
                  </div>
                  <TripUndoNote onUndone={afterUndo} />
                </>
              ) : missing ? (
                <>
                  <h1 data-peek>Pick your {missing}</h1>
                  <p className="muted">{narrow ? 'Tap' : 'Click'} the map, or type an address under Trip at the top.</p>
                  <TripUndoNote onUndone={afterUndo} />
                </>
              ) : (
                <>
                  <h1 data-peek>{from && to && from !== to ? `${from} to ${to}` : 'Your trip'}</h1>
                  <p className="muted">You changed the trip. Plan it again to see the routes.</p>
                  <div>
                    <button type="button" className="btn primary" onClick={() => void planRoutes()}>
                      Plan my drive
                    </button>
                  </div>
                  <TripUndoNote onUndone={afterUndo} />
                </>
              )}
            </section>
          </SheetCard>
        </div>
        <section className="ws-map" aria-label="Map of your trip" key="map">
          <ScreenMap
            waypoints={waypoints}
            onMapClick={loading ? undefined : placeOnMap}
            onWaypointMove={loading ? undefined : dragSlotPoint}
            height="100%"
            showLegend={false}
            covered={unplannedCover}
            zoomPosition="topright"
            ariaLabel="Map of your trip. Click to place points."
          />
        </section>
      </div>
    );
  }

  const minutes = formatDuration(plan.travelTimeS);
  const title = to && to !== from ? `${minutes} to ${to}` : `${minutes} drive`;
  const delayMin = Math.round((route?.trafficDelayS ?? 0) / 60);
  const unit = vehicle?.fuel.unit === 'kWh' ? 'MPGe' : 'MPG';
  const lightCount = (plan.controls?.signals ?? 0) + (plan.controls?.pedestrianSignals ?? 0);
  const ways = COUNT_WORD[scored.length] ?? `${scored.length} ways`;

  const strip = (
    <section className="ws-strip plan-strip" aria-labelledby="profile-h">
      {!narrow && <EdgeTab side="bottom" open={stripOpen} what="the speed chart" onToggle={() => setStripOpen((o) => !o)} />}
      <h2 id="profile-h" className="sr-only">
        Speed &amp; elevation profile
      </h2>
      <ProfileChart
        profile={plan.profile}
        cues={plan.cues}
        activeCueId={activeCueId}
        onCueClick={setActiveCueId}
        cursor={cursor}
        highlight={pickedTip?.spans}
        roadKey={road}
      />
    </section>
  );
  const alerts = (
    <>
      <p className="sr-only" role="status">
        {movedTo && movedTo.id === plan?.routeId && `Now on a better route: ${movedTo.label}.`}
      </p>
      {comparing ? (
        <p className="muted plan-streaming" role="status" aria-live="polite">
          <span className="spinner" aria-hidden /> Comparing more routes.{!unsettled && ' Yours stays unless you switch.'}
        </p>
      ) : (
        other && selected && !unsettled && !stale && !loading && (
          <BetterRoute
            shown={selected}
            better={other}
            onSwitch={(id) => {
              pickRoute(id);
              titleRef.current?.focus({ preventScroll: true }); // the button goes away
            }}
          />
        )
      )}
      {stale && !loading && (
        <div className="alert info plan-nocontrols">
          <span role="status">You changed the trip. This is still the plan for the old one.</span>
          <button type="button" className="btn sm" onClick={() => void planRoutes()}>
            Update it
          </button>
          <TripUndoNote onUndone={afterUndo} />
        </div>
      )}
      {(refreshError || (status === 'error' && error)) && (
        <div className="alert danger" role="alert">
          Traffic refresh failed: {(refreshError ?? error)?.replace(/\.$/, '')}. Showing your last plan; it will try again automatically.
        </div>
      )}
    </>
  );

  return (
    <div className={`ws ws-float drive-plan ${loading ? 'refreshing' : ''} ${panelOpen || narrow ? '' : 'is-map-only'} ${stripOpen || narrow ? '' : 'is-strip-closed'}`} aria-busy={loading} ref={rootRef}>
      <PlanSweep root={rootRef} panel={panelRef} plan={plan} road={road} headOnly={view === 'tips'} open={panelOpen || narrow} />
      <div className="ws-panel sheet" ref={panelRef} key="panel">
        <ScrollThumb />
        <SheetCard sheet={sheet} key="card">
          {view === 'lights' ? (
            <LightsView plan={plan} route={route} loading={controlsLoading} onBack={() => show('drive')} />
          ) : (
            <>
              <div className="ws-pad stack plan-head">
                {!narrow && rating}
                <h1 className="ws-title" data-peek tabIndex={-1} ref={titleRef}>
                  {title}
                </h1>
                <p className="plan-lede">
                  {route ? `${formatMiles(route.lengthM)}, ${route.label.replace(/^Via /, 'via ')}` : ''}
                  {delayMin >= 1 ? `, with ${delayMin} min of traffic` : ', no delays'}. About {mpgBandText(vehicle, plan.estimate.mpg)} driven this
                  way; most drivers get {Math.round(plan.baselineEstimate.mpg)}
                  {unit === 'MPGe' ? ' MPGe' : ''}.
                </p>
                {alerts}
                {/* Stays as it is while another road is swept in (PlanSweep.tsx). */}
                <div className="stack plan-same">
                  {route &&
                    (narrow ? (
                      <OpenInMaps route={route} name={route.label} autoCheck={false} layout="bar" />
                    ) : (
                      <OpenInMaps route={route} name={route.label} autoCheck={false} layout="menu">
                        <button type="button" className="btn icon" onClick={() => window.print()} aria-label="Print cue sheet" title="Print cue sheet">
                          <PrintIcon />
                        </button>
                      </OpenInMaps>
                    ))}
                  {narrow && strip}
                  {vehicle && (
                    <Seg
                      label="Show"
                      options={[
                        ['drive', 'The drive'],
                        ['tips', `Tips for your ${carName.length > 8 ? 'car' : carName}`],
                      ]}
                      value={view === 'tips' ? 'tips' : 'drive'}
                      onChange={show}
                    />
                  )}
                </div>
                {/* On a phone the title goes first: it is what shows while the sheet is down. */}
                {narrow && rating}
              </div>
              {route && controlsMissing(route) && !controlsLoading && (
                <div className="ws-pad">
                  <div className="alert warn plan-nocontrols" role="status">
                    <span>
                      {route.trafficControls
                        ? 'Stop signs and lights are missing on part of this route, so the MPG and cost there are rougher.'
                        : 'Stop signs and lights did not load. They are not on the map, and the MPG and cost only guess at stops from the turns.'}
                    </span>
                    <button type="button" className="btn sm" onClick={retryControls}>
                      Try again
                    </button>
                  </div>
                </div>
              )}
              {view === 'tips' && report ? (
                <TipsView
                  placed={placed}
                  total={report.tips.length}
                  carName={carName}
                  selectedId={tipId}
                  onSelect={setTipId}
                  onAll={() => {
                    requestCarTips();
                    goTo('vehicle');
                  }}
                />
              ) : (
                <>
                  <section aria-labelledby="cues-h" className="plan-cues">
                    <h2 id="cues-h" className="sr-only">
                      Where and how to drive
                    </h2>
                    <CueTimeline
                      cues={plan.cues}
                      vehicle={vehicle}
                      activeCueId={activeCueId}
                      onSelect={setActiveCueId}
                      signals={signals}
                      onSignalOverride={setSignalOverride}
                      onSignalWaitOverride={setSignalWaitOverride}
                      route={route}
                      legs={legs}
                      legNote={legNote}
                    />
                  </section>
                  <button type="button" className="link-row" ref={lightsRow} onClick={() => show('lights')}>
                    <span className="link-row-text">
                      <strong>
                        {plan.controls
                          ? `${lightCount} traffic ${lightCount === 1 ? 'light' : 'lights'}, about ${expectedReds(plan).replace(/ lights?$/, '')}`
                          : 'Traffic lights'}
                      </strong>
                      <span className="muted">{controlsLoading ? 'Checking stop signs and lights…' : 'Tell us about the ones you know'}</span>
                    </span>
                    <ChevronRight />
                  </button>
                  <section className="ws-pad stack plan-numbers" aria-labelledby="numbers-h">
                    <h2 id="numbers-h">The numbers</h2>
                    <PlanKpis
                      plan={plan}
                      vehicle={vehicle}
                      departureTime={departAt ?? response?.fetchedAt ?? route?.departureTime}
                      timeZone={departTimeZone}
                      controlsLoading={controlsLoading}
                      smartDefaults={signals.smartDefaults}
                      hasEstimatedLights={Boolean(route?.trafficControls?.some((c) => isLight(c.kind) && c.estimate !== undefined))}
                    />
                    <ul className="plan-summary">
                      {plan.summary.map((s) => (
                        <li key={s}>{s}</li>
                      ))}
                    </ul>
                    <TrafficStatusBar
                      source={response?.trafficSource}
                      fetchedAt={response?.fetchedAt}
                      departAt={departAt}
                      timeZone={departTimeZone}
                      autoRefresh={autoRefresh}
                      refreshing={loading}
                      refreshCooldown={refreshCooldown}
                      warnings={(response?.warnings ?? []).filter((w) => !CONTROLS_WARNINGS.has(w))}
                      onRefresh={refresh}
                    />
                  </section>
                </>
              )}
              <AppFooter />
            </>
          )}
        </SheetCard>
      </div>

      <section className="ws-map" aria-label="Map of the routes and cues" key="map">
        <ScreenMap
          routes={mapRoutes}
          selectedRouteId={plan.routeId}
          onSelectRoute={pickOnMap}
          cues={plan.cues}
          activeCueId={activeCueId}
          onCueClick={setActiveCueId}
          waypoints={waypoints}
          showTraffic={response?.trafficSource !== 'simulated'}
          signalSettings={signals}
          onSignalOverride={setSignalOverride}
          onSignalWaitOverride={setSignalWaitOverride}
          height="100%"
          showLegend={false}
          modeBands={modeBands}
          highlight={pickedTip?.spans}
          cursor={cursor}
          focusRoute={focusRoute}
          insetRight={routesOpen && !narrow && roomForRoutes() ? ROUTES_CARD_INSET : 0}
          covered={covered}
          zoomPosition="topright"
        />
        {scored.length > 0 && (
          <section
            className={`float-card plan-routes ${routesOpen ? 'is-open' : ''} ${details && !narrow ? 'show-details' : ''}`}
            aria-labelledby="routes-h"
            onKeyDown={(e) => {
              if (!narrow || !routesOpen || e.key !== 'Escape') return;
              setRoutesOpen(false);
              e.currentTarget.querySelector('button')?.focus(); // the picked road's own button goes
            }}
          >
            <ScrollThumb />
            <h2 id="routes-h" className="plan-routes-title">
              <button type="button" aria-expanded={routesOpen} onClick={() => setRoutesOpen((o) => !o)}>
                <span>
                  {ways} <span className="plan-routes-there">there</span>
                </span>
                <ChevronDown size={18} />
              </button>
            </h2>
            {routesOpen && (
              <>
                <RouteComparison scored={scored} selectedRouteId={plan.routeId} vehicle={vehicle} onSelect={pickRoute} />
                <button type="button" className="plan-routes-more" aria-expanded={narrow ? undefined : details} aria-haspopup={narrow ? 'dialog' : undefined} onClick={() => setDetails((d) => !d)}>
                  {details && !narrow ? 'Hide details' : 'Compare in detail'}
                </button>
              </>
            )}
          </section>
        )}
      </section>

      {!narrow && <EdgeTab side="left" open={panelOpen} what="the plan" onToggle={() => setPanelOpen((o) => !o)} />}

      {!narrow && strip}

      {narrow && details && (
        <Dialog title={`${ways} there`} intro={scored.length > 1 ? 'Tap one to use it for your plan.' : undefined} full onClose={() => setDetails(false)}>
          <div className="show-details routes-full">
            <RouteComparison
              scored={scored}
              selectedRouteId={plan.routeId}
              vehicle={vehicle}
              onSelect={(id) => {
                setDetails(false);
                pickRoute(id);
              }}
            />
          </div>
        </Dialog>
      )}

      <PrintOnly>
        <CueSheet plan={plan} route={selected} vehicle={vehicle} levelName={level.name} signals={signals} />
      </PrintOnly>
    </div>
  );
}

/** Runs of one driving mode, with ones too short to see on a map joined to the run before. */
function modeRuns(profile: readonly SpeedProfilePoint[]) {
  const total = profile[profile.length - 1]?.distanceM ?? 0;
  const min = Math.max(40, total / 400);
  const out: Array<{ mode: SpeedMode; startM: number; endM: number }> = [];
  for (let i = 0; i < profile.length - 1; i++) {
    const last = out[out.length - 1];
    if (last && last.mode === profile[i].mode) last.endM = profile[i + 1].distanceM;
    else out.push({ mode: profile[i].mode, startM: profile[i].distanceM, endM: profile[i + 1].distanceM });
  }
  const merged: typeof out = [];
  for (const run of out) {
    const last = merged[merged.length - 1];
    if (last && (run.endM - run.startM < min || last.mode === run.mode)) last.endM = run.endM;
    else merged.push({ ...run });
  }
  return merged;
}
