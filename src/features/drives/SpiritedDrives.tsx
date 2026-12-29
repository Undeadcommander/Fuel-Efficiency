/**
 * "Go for a drive": pick an area (center + radius, or a box drawn on the map), find fun drives there
 * and see how well each suits the user's specific car at their current style. Discovery state lives in drivesStore;
 * personalization is re-run locally (useMemo) whenever the car, style, prices or signal settings change.
 *
 * Layout: the map fills the window, with numbered starts matching the list. Over it the left panel holds the list (Nearby,
 * or Your drives), the area form, or the road preferences, and the strip shows the picked drive's shape. On phones the
 * panel is a sheet: a list of rows, and a picked drive (there or on the map) opens as a page of its own with its shape.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createDistanceCursor } from '../../shared/distanceCursor';
import { DRIVE_RADIUS_LIMITS_M, DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { shortPlace } from '../../shared/placeName';
import { milesToMeters } from '../../shared/units';
import { isInUnitedStates } from '../../shared/usBoundary';
import type { GeoBounds, LatLng, SpiritedDrive, Waypoint } from '../../shared/types';
import { AppFooter } from '../../shell/AppFooter';
import { EdgeTab } from '../../shell/MapToggle';
import { useFloatingCards } from '../../shell/useFloatingCards';
import { ScrollThumb } from '../../shell/ScrollThumb';
import { Seg } from '../../shell/Seg';
import { SelectMenu } from '../../shell/SelectMenu';
import { ChevronLeft } from '../../shell/icons';
import { SheetCard, useSheet } from '../../shell/Sheet';
import { Unfold } from '../../shell/Unfold';
import { useExit } from '../../shell/useExit';
import { DrawButton } from './DrawButton';
import { holdRow, turn } from './panelTurn';
import { useAppStore } from '../../state/store';
import { AreaDrawer } from '../map/AreaDrawer';
import { ScreenMap } from '../map/LazyRouteMap';
import type { TouchClickConfirm } from '../map/RouteMap';
import { reverseGeocode } from '../route/geocodeApi';
import { useLocationGate } from '../route/useLocationGate';
import { AreaPicker, OUTSIDE_US_MESSAGE } from './AreaPicker';
import { DriveCard } from './DriveCard';
import { drivesTitle } from './driveFormat';
import { DriveStrip } from './DriveStrip';
import { useDrivesStore, variantForAllowPopulated, type DriveAreaSnapshot, type DriveCenter } from './drivesStore';
import { DriveNotices, useYourDrives, YourDrives, yourDrivesSummary } from './saved/YourDrives';
import { useMyDrives } from './saved/myDrivesStore';
import { driveKey } from '../../shared/myDrive';
import { useDrivesUi } from './drivesUiStore';
import { PreferencesPane } from './PreferencesPane';
import { useMixes } from './presetState';
import { useDrivePages } from './useDrivePages';
import { useTransitionPrefs } from './useTransitionPrefs';
import { useVisibleDrives } from './useVisibleDrives';
import { useIsNarrow } from '../../shell/useIsNarrow';
import { ConditionsPanel } from './conditions/ConditionsPanel';
import { conditionsKey } from './conditions/conditionsStore';
import '../../styles/later.css';
import '../map/marks.css';
import './drives.css';
import { goTo } from '../../shell/goTo';
import './conditions/conditions.css';

const sameBounds = (a?: GeoBounds, b?: GeoBounds) =>
  !a || !b
    ? !a === !b
    : Math.abs(a.south - b.south) < 1e-4 && Math.abs(a.north - b.north) < 1e-4 && Math.abs(a.west - b.west) < 1e-4 && Math.abs(a.east - b.east) < 1e-4;

/** Once there are results, a finger tap on the map asks before it moves the center (taps aimed at a drive miss easily). */
const TOUCH_MOVE_CONFIRM: TouchClickConfirm = { prompt: 'Move the search center here?', confirmLabel: 'Move center' };

const DATA_SOURCE_NOTE = {
  tomtom: 'Roads found with TomTom.',
  osm: 'Roads found with OpenStreetMap (no live traffic).',
} as const;

/** The drives are ranked for a car: without one, the same card over the same map says so. */
function NeedsCar() {
  const narrow = useIsNarrow();
  const panelRef = useRef<HTMLDivElement>(null);
  const sheet = useSheet(panelRef, narrow);
  const covered = useMemo(() => sheet.covered ?? { left: 424, top: 156, bottom: 16 }, [sheet.covered]);
  return (
    <section className="ws ws-float sd" aria-labelledby="sd-title">
      <div className="ws-panel sheet" ref={panelRef}>
        <SheetCard sheet={sheet}>
          <div className="ws-pad stack">
            <h1 id="sd-title" className="ws-title" data-peek>
              Go for a drive
            </h1>
            <p className="muted">Pick your car first: drives are ranked for the car you’ll take.</p>
            <button type="button" className="btn primary" onClick={() => goTo('vehicle')}>
              Pick your car
            </button>
          </div>
          <AppFooter />
        </SheetCard>
      </div>
      <div className="ws-map sd-map">
        <ScreenMap waypoints={[]} routes={[]} covered={covered} zoomPosition="topright" showLegend={false} height="100%" ariaLabel="Map" />
      </div>
    </section>
  );
}

export function SpiritedDrives() {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  const prices = useAppStore((s) => s.prices);
  const signals = useAppStore((s) => s.signals);
  const planDrive = useAppStore((s) => s.planDrive);
  const prefetchDriveEnrichment = useAppStore((s) => s.prefetchDriveEnrichment);

  const {
    center,
    bounds,
    drawnRadiusM,
    drawing,
    radiusMi,
    avoidUnpaved,
    startAtCenter,
    status,
    response,
    responsesByPopulated,
    prefetchStatus,
    prefetchTarget,
    prefetchError,
    prefetchCancelled,
    error,
    selectedDriveId,
    searchedStartAtCenter,
    searchedAvoidUnpaved,
  } = useDrivesStore();
  // A transition: dragging a preference slider re-ranks, re-filters and re-renders the cards and the map. React keeps
  // the pane's controls responsive and works through that in the background, skipping values the slider has passed.
  const prefs = useTransitionPrefs();
  const desiredVariant = variantForAllowPopulated(prefs.allowPopulated);
  const hasCachedVariants = Object.keys(responsesByPopulated).length > 0;
  const activeResponse = responsesByPopulated[desiredVariant] ?? (!hasCachedVariants ? response : undefined);
  const baseResponse = response ?? activeResponse;
  const {
    setCenter,
    setRadiusMi,
    setAvoidUnpaved,
    setStartAtCenter,
    startDrawing,
    cancelDrawing,
    setDrawnBounds,
    clearBounds,
    restoreArea,
    select,
    search,
    cancel,
    retryPrefetch,
    abortPrefetch,
  } = useDrivesStore.getState();

  const [planningId, setPlanningId] = useState<string>();
  const [locating, setLocating] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const prefsButtonRef = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const narrow = useIsNarrow();
  const tab = useDrivesUi((s) => s.tab);
  const prefsOpen = useDrivesUi((s) => s.prefsOpen);
  /** On a phone: the area form opened again with Change area. Elsewhere that opens the top bar's Area. */
  const areaOpen = useDrivesUi((s) => s.areaOpen) && narrow;
  const shows = useDrivesUi((s) => s.shows);
  const { setTab, openPrefs, closePrefs, openArea, closeArea } = useDrivesUi.getState();
  const loading = status === 'loading';
  const [mineId, setMineId] = useState<string>();
  const {
    sheet,
    page,
    setPage,
    openPage,
    panelOpen,
    setPanelOpen,
    stripOpen,
    setStripOpen,
    pendingScrollId,
    tabHeight,
  } = useDrivePages({
    narrow,
    hasVehicle: Boolean(vehicle),
    status,
    baseResponse,
    loading,
    tab,
    prefsOpen,
    areaOpen,
    shows,
    selectedDriveId,
    mineId,
    rootRef,
    panelRef,
    prefsButtonRef,
  });
  const stripTab = useMemo(
    () => (narrow ? undefined : <EdgeTab side="bottom" open={stripOpen} what="the elevation" onToggle={() => setStripOpen((o) => !o)} />),
    [narrow, stripOpen, setStripOpen],
  );
  const [cursor] = useState(createDistanceCursor);

  const { location, locate } = useLocationGate({
    onAutoLocated: (p) => {
      if (!useDrivesStore.getState().center && isInUnitedStates(p)) setCenter({ ...p, label: 'Current location' });
    },
  });

  /** Sets the center now and swaps in a street-level label when the reverse geocode comes back. */
  const placeCenter = useCallback(
    (p: LatLng, label: string, refine: boolean) => {
      setCenter({ lat: p.lat, lng: p.lng, label });
      if (!refine) return;
      void reverseGeocode(p).then(
        (r) => {
          const now = useDrivesStore.getState().center;
          if (now && now.lat === p.lat && now.lng === p.lng && r.label) setCenter({ ...now, label: r.label });
        },
        () => undefined,
      );
    },
    [setCenter],
  );

  const onLocate = async () => {
    setLocating(true);
    const p = await locate();
    setLocating(false);
    if (p) placeCenter(p, 'Current location', false);
  };

  const radiusM = bounds && drawnRadiusM !== undefined ? drawnRadiusM : milesToMeters(radiusMi);
  const area = useMemo(
    () => (center ? { center: { lat: center.lat, lng: center.lng }, radiusM, ...(bounds ? { bounds } : {}) } : undefined),
    [center, radiusM, bounds],
  );
  const searched = baseResponse?.area;
  const stale =
    Boolean(baseResponse && searched && center) &&
    (Math.abs(searched!.lat - center!.lat) > 1e-6 ||
      Math.abs(searched!.lng - center!.lng) > 1e-6 ||
      Math.abs(searched!.radiusM - radiusM) > 100 ||
      !sameBounds(searched!.bounds, bounds) ||
      (searchedStartAtCenter !== undefined && searchedStartAtCenter !== Boolean(!bounds && startAtCenter)) ||
      (searchedAvoidUnpaved !== undefined && searchedAvoidUnpaved !== avoidUnpaved));

  const {
    taste,
    allDrives,
    conditions,
    risks,
    overlapById,
    ordered,
    hiddenCount,
    hiddenHighRisk,
    hiddenMostlyDriven,
    hiddenSummary,
    elevationMissing,
    selectedDrive,
    scenicById,
    selectedScenic,
    selectedView,
    hazards,
    routes,
    tipsById,
    setShowAll,
    setShowHighRisk,
    setShowMostlyDriven,
  } = useVisibleDrives({
    activeResponse,
    vehicle,
    style,
    prices,
    signals,
    prefs,
    stale,
    loading,
    selectedDriveId,
    select,
    prefetchDriveEnrichment,
  });

  // Stable handlers and per-drive props, so the memoized RouteMap and DriveCards skip renders caused by page chrome
  // (Change area, the tabs) and by other cards.
  const hasResults = Boolean(baseResponse);
  const plan = useCallback(
    async (drive: SpiritedDrive, myId?: string) => {
      abortPrefetch();
      setPlanningId(drive.id);
      // Lets the plan screen offer "I drove it" for this drive (myId: a stored copy's own id).
      useMyDrives.setState({ lastPlanned: { drive, id: myId ?? driveKey(drive) } });
      try {
        await planDrive(drive);
      } finally {
        setPlanningId(undefined);
      }
    },
    [abortPrefetch, planDrive],
  );
  /** A box was dragged on the map: store it and search it straight away (when it is inside the US). */
  const drawArea = useCallback(
    (raw: GeoBounds) => {
      setDrawnBounds(raw);
      const c = useDrivesStore.getState().center;
      if (vehicle && c && isInUnitedStates(c)) void search(vehicle, style);
    },
    [setDrawnBounds, search, vehicle, style],
  );
  /**
   * Map taps that moved the center away from searched results: `prev` is the area before the first of them (what Undo
   * puts back), `at` the point the latest one placed.
   */
  const [undoArea, setUndoArea] = useState<{ prev: DriveAreaSnapshot; at: LatLng }>();
  const onMapClick = useCallback(
    (p: LatLng) => {
      const s = useDrivesStore.getState();
      const hadResults = Boolean(s.response) || Object.keys(s.responsesByPopulated).length > 0;
      if (hadResults && s.center) {
        const prev: DriveAreaSnapshot = { center: s.center, bounds: s.bounds, drawnRadiusM: s.drawnRadiusM };
        setUndoArea((u) => ({ prev: u?.prev ?? prev, at: { lat: p.lat, lng: p.lng } }));
      }
      placeCenter(p, 'Dropped pin', true);
    },
    [placeCenter],
  );
  const undoMove = useCallback(() => {
    if (!undoArea) return;
    restoreArea(undoArea.prev);
    setUndoArea(undefined);
  }, [undoArea, restoreArea]);
  // Undo only puts back what map taps changed: any other change of center, a search, or drawing a box ends it.
  useEffect(() => {
    if (!undoArea) return;
    const moved = !center || Math.abs(center.lat - undoArea.at.lat) > 1e-9 || Math.abs(center.lng - undoArea.at.lng) > 1e-9;
    if (moved || !stale || loading || drawing) setUndoArea(undefined);
  }, [undoArea, center, stale, loading, drawing]);
  const initialCenter = useMemo(
    () => center ?? (location.position && isInUnitedStates(location.position) ? location.position : undefined),
    [center, location.position],
  );

  const waitingForPrefetch =
    !loading && !stale && !activeResponse && status === 'ready' && prefetchStatus === 'loading' && prefetchTarget === desiredVariant;
  const prefetchFailedForView =
    !loading && !stale && !activeResponse && status === 'ready' && prefetchStatus === 'error' && prefetchTarget === desiredVariant;

  // Auto-retry once on switch if background prefetch was aborted before completing (not on error or explicit Cancel).
  useEffect(() => {
    if (
      vehicle &&
      !loading &&
      !stale &&
      !prefetchCancelled &&
      status === 'ready' &&
      !activeResponse &&
      baseResponse &&
      prefetchStatus === 'idle'
    ) {
      void retryPrefetch(vehicle, style);
    }
  }, [vehicle, style, loading, stale, prefetchCancelled, status, activeResponse, baseResponse, prefetchStatus, retryPrefetch]);

  // Until there are results (and once the area moved away from them) the map marks the center being chosen.
  const waypoints: Waypoint[] = useMemo(
    () => (center && (!hasResults || stale) ? [{ id: 'drive-center', kind: 'start', label: center.label, lat: center.lat, lng: center.lng }] : []),
    [center, hasResults, stale],
  );

  // Your drives: their stored paths on the same map. A stored route's id is only unique within its own search, so the
  // drive's id stands in for it.
  const mine = useYourDrives();
  const minePicked = mine.find((d) => d.id === mineId) ?? mine[0];
  const mineRoutes = useMemo(() => mine.map((d) => ({ ...d.drive.route, id: d.id })), [mine]);

  // Looks the drive up in the whole response (the map only shows listed drives), so the handler keeps its identity
  // through preference edits and the memoized map does not re-render for them.
  const onSelectRoute = useCallback(
    (routeId: string) => {
      const hit = allDrives.find((d) => d.route.id === routeId);
      if (!hit) return;
      pendingScrollId.current = hit.id;
      select(hit.id);
      openPage();
    },
    [allDrives, select, openPage, pendingScrollId],
  );
  const onSelectMine = useCallback(
    (id: string) => {
      pendingScrollId.current = id;
      setMineId(id);
      openPage();
    },
    [openPage, pendingScrollId],
  );
  const pickRow = useCallback(
    (id: string) => {
      select(id);
      openPage();
    },
    [select, openPage],
  );
  const pickInPlace = useCallback(
    (id: string) => {
      pendingScrollId.current = undefined;
      holdRow(panelRef.current, id);
      select(id);
    },
    [select, pendingScrollId],
  );
  const pickMineInPlace = useCallback(
    (id: string) => {
      pendingScrollId.current = undefined;
      holdRow(panelRef.current, id);
      setMineId(id);
    },
    [pendingScrollId],
  );

  const showingMine = tab === 'mine';
  const note = useExit(drawing ? 'draw' : undoArea && !showingMine ? 'moved' : undefined, 200);
  const pins = useMemo(
    () =>
      (showingMine ? mine.map((d) => ({ id: d.id, drive: d.drive })) : ordered.map((o) => ({ id: o.drive.route.id, drive: o.drive }))).flatMap(({ id, drive }) => {
        const p0 = drive.route.points[0];
        return p0 ? [{ id, label: drive.name, lat: p0.lat, lng: p0.lng }] : [];
      }),
    [showingMine, mine, ordered],
  );

  const stripDrive = showingMine ? minePicked?.drive : selectedDrive;
  const stripShown = stripOpen && Boolean(stripDrive);
  /** The panel, the strip and the top row float over the map (MapToggle.css). */
  const covered = useMemo(
    () => sheet.covered ?? { left: panelOpen ? 424 : 0, top: 156, bottom: stripShown ? 220 : 16 },
    [sheet.covered, panelOpen, stripShown],
  );

  useFloatingCards(rootRef, panelRef, `${activeResponse?.fetchedAt} ${Boolean(stripDrive)}`, !narrow && Boolean(vehicle));

  if (!vehicle) return <NeedsCar />;

  const outside = center ? !isInUnitedStates(center) : false;
  const canFind = Boolean(center) && !outside;
  const driveOrigin: LatLng | undefined = bounds ? (location.position && isInUnitedStates(location.position) ? location.position : center) : center;

  const find = () => void search(vehicle, style);

  // The area form: always open before the first search, and while the area has unsearched changes.
  const formForced = !hasResults || (narrow && (stale || drawing || outside));
  const formOpen = formForced || areaOpen;

  const maxPreset = DRIVE_RADIUS_PRESETS_MI[DRIVE_RADIUS_PRESETS_MI.length - 1];
  const canGrow = bounds ? radiusM < DRIVE_RADIUS_LIMITS_M.max - 100 : radiusMi < maxPreset;

  const conditionsPanel = activeResponse ? (
    <ConditionsPanel
      drive={selectedDrive}
      view={selectedView}
      now={risks.now}
      timeZone={risks.timeZone}
      weather={conditions.weather}
      alerts={conditions.alerts}
      traffic={conditions.traffic}
      onRefresh={() =>
        conditions.load(conditionsKey(activeResponse.fetchedAt, activeResponse.drives), activeResponse.area, activeResponse.drives, true)
      }
    />
  ) : undefined;

  const title = hasResults && activeResponse ? drivesTitle(ordered.length, ordered[0]?.fit?.fitScore) : hasResults ? 'Drives nearby' : 'Go for a drive';
  const areaText = bounds ? 'in the area you drew' : `within ${radiusMi} mi of ${shortPlace(center?.label)}`;
  // Drawing an area on a phone takes the whole screen.
  const layout = narrow ? (drawing ? 'is-drawing' : '') : `${panelOpen ? '' : 'is-map-only'} ${stripOpen ? '' : 'is-strip-closed'}`;
  const strip = stripDrive && <DriveStrip drive={stripDrive} origin={showingMine ? undefined : driveOrigin} cursor={cursor} tab={stripTab} />;
  const onPage = narrow && page && !prefsOpen && Boolean(stripDrive);
  const listTitle = showingMine ? 'Your drives' : title;
  const card = ({ drive, fit }: (typeof ordered)[number], i: number, as?: 'row' | 'page') => (
    <DriveCard
      key={drive.id}
      drive={drive}
      fit={fit}
      rank={i + 1 /* position among the drives shown, not among all found */}
      vehicle={vehicle}
      origin={driveOrigin}
      as={as}
      strip={as === 'page' ? strip : undefined}
      selected={drive.id === selectedDrive?.id}
      risk={stale ? undefined : risks.byDrive.get(drive.id)}
      now={risks.now}
      timeZone={risks.timeZone}
      tips={tipsById.get(drive.id)}
      planning={planningId === drive.id}
      planDisabled={planningId !== undefined}
      onSelect={narrow ? pickRow : pickInPlace}
      onPlan={plan}
      conditions={drive.id === selectedDrive?.id && !stale && as !== 'row' ? conditionsPanel : undefined}
      scenicStops={stale ? undefined : scenicById.get(drive.id)}
      drivenOverlapPct={overlapById.get(drive.id)}
    />
  );

  return (
    <section className={`ws ws-float sd ${layout}`} aria-label="Go for a drive" ref={rootRef}>
      <div className="ws-panel sheet" ref={panelRef}>
        <ScrollThumb />
        <SheetCard sheet={sheet}>
          {prefsOpen ? (
            <PreferencesPane backLabel={title} shownCount={activeResponse ? ordered.length : undefined} onClose={() => turn(closePrefs, 'back')} />
          ) : onPage ? (
            <>
              <div className="dr-page-back">
                <button type="button" className="ws-back" onClick={() => turn(() => setPage(false), 'back')}>
                  <ChevronLeft size={18} /> {listTitle}
                </button>
              </div>
              {showingMine ? (
                <YourDrives as="page" strip={strip} list={mine} selectedId={minePicked?.id} onSelect={onSelectMine} onPlan={plan} planningId={planningId} />
              ) : (
                ordered.map((o, i) => (o.drive.id === selectedDrive?.id ? card(o, i, 'page') : null))
              )}
            </>
          ) : (
            <>
              <div className="ws-pad stack sd-head">
                <h1 className="ws-title" data-peek>
                  {listTitle}
                </h1>
                {showingMine ? (
                  mine.length > 0 && <p>{yourDrivesSummary(mine)}</p>
                ) : hasResults ? (
                  <p>
                    {activeResponse && !ordered.length ? `${areaText[0].toUpperCase()}${areaText.slice(1)}` : `Best fit for your ${vehicle.selection.model} first, ${areaText}`}.{' '}
                    {!formForced && (
                      <button type="button" className="text-link" aria-expanded={narrow ? areaOpen : undefined} aria-controls={narrow ? formId : undefined} onClick={!narrow ? () => useDrivesUi.setState({ askArea: true }) : areaOpen ? closeArea : openArea}>
                        {areaOpen ? 'Keep this area' : 'Change area'}
                      </button>
                    )}
                  </p>
                ) : (
                  <p>Loops on good roads near a place, ranked for your {vehicle.selection.model}.</p>
                )}
                <Seg
                  label="Show"
                  options={[
                    ['nearby', 'Nearby'],
                    ['mine', 'Your drives'],
                  ]}
                  value={showingMine ? 'mine' : 'nearby'}
                  onChange={(to) => {
                    tabHeight.current = panelRef.current?.offsetHeight ?? 0;
                    setTab(to);
                  }}
                />
                {!showingMine && narrow && (
                  <div className="sd-mixrow">
                    <MixSelect />
                    <button ref={prefsButtonRef} type="button" className="btn" onClick={() => turn(openPrefs, 'page')}>
                      Road preferences
                    </button>
                  </div>
                )}
                <DriveNotices taste={taste} />
                {!showingMine && (
                  <Unfold open={formOpen}>
                    <div id={formId} className="sd-formbox">
                      <AreaPicker
                        center={center}
                        bounds={bounds}
                        centerError={outside ? OUTSIDE_US_MESSAGE : undefined}
                        radiusMi={radiusMi}
                        avoidUnpaved={avoidUnpaved}
                        startAtCenter={startAtCenter}
                        loading={loading}
                        locating={locating || location.status === 'locating'}
                        locationOff={location.status === 'denied'}
                        canFind={canFind}
                        onCenter={(c: DriveCenter | undefined) => setCenter(c)}
                        onRadius={setRadiusMi}
                        onClearBounds={clearBounds}
                        onAvoidUnpaved={setAvoidUnpaved}
                        onStartAtCenter={setStartAtCenter}
                        onLocate={() => void onLocate()}
                        onFind={find}
                      />
                    </div>
                  </Unfold>
                )}
                {!showingMine && (
                  <>
                    {/* Announce only the outcome of a search, not the whole list. */}
                    <p className="sr-only" role="status">
                      {!loading && activeResponse
                        ? activeResponse.drives.length
                          ? `${activeResponse.drives.length} ${activeResponse.drives.length === 1 ? 'drive' : 'drives'} found.`
                          : 'Search finished with no drives in this area.'
                        : ''}
                    </p>
                    <Unfold open={loading}>
                      <div className="alert info sd-status" role="status">
                        <span className="spinner" aria-hidden />
                        <span className="grow">Scouting roads. This can take up to a minute.</span>
                        <button type="button" className="btn sm" onClick={cancel}>
                          Cancel
                        </button>
                      </div>
                    </Unfold>
                    {status === 'error' && (
                      <div className="alert danger sd-status" role="alert">
                        <span className="grow">{error}</span>
                        <button type="button" className="btn sm" onClick={find} disabled={!canFind}>
                          Retry
                        </button>
                      </div>
                    )}
                    <Unfold open={!loading && stale}>
                      <div className="alert info sd-status" role="note">
                        <span className="grow">{outside && !narrow ? OUTSIDE_US_MESSAGE : `You changed the area.${narrow ? ' Press “Find drives” to update the list.' : ''}`}</span>
                        {!narrow && (
                          <button type="button" className="btn sm primary" onClick={find} disabled={!canFind}>
                            Find drives
                          </button>
                        )}
                      </div>
                    </Unfold>
                    <Unfold open={waitingForPrefetch}>
                      <div className="alert info sd-status" role="status">
                        <span className="spinner" aria-hidden />
                        <span className="grow">{prefs.allowPopulated ? 'Adding drives through towns…' : 'Finding quieter roads away from towns…'}</span>
                      </div>
                    </Unfold>
                    {prefetchFailedForView && (
                      <div className="alert danger sd-status" role="alert">
                        <span className="grow">{prefetchError ?? 'Could not load drives for this preference. Try again.'}</span>
                        <button type="button" className="btn sm" onClick={() => void retryPrefetch(vehicle, style)}>
                          Retry
                        </button>
                      </div>
                    )}
                    {activeResponse && activeResponse.warnings.length > 0 && (
                      <div className="alert info" role="note">
                        {activeResponse.warnings.length === 1 ? (
                          <p>{activeResponse.warnings[0]}</p>
                        ) : (
                          <ul className="sd-list">
                            {activeResponse.warnings.map((w) => (
                              <li key={w}>{w}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>

              {showingMine ? (
                <YourDrives
                  as={narrow ? 'rows' : undefined}
                  list={mine}
                  selectedId={minePicked?.id}
                  onSelect={narrow ? onSelectMine : pickMineInPlace}
                  onPlan={plan}
                  planningId={planningId}
                />
              ) : (
                /* Earlier results stay visible (dimmed) while a new search loads, instead of blanking to a spinner. */
                activeResponse && (
                  <div className={loading ? 'sd-updating' : undefined} aria-busy={loading}>
                    {activeResponse.drives.length === 0 ? (
                      <Empty title="No good drives found in this area.">
                        {bounds
                          ? canGrow
                            ? 'Try drawing a bigger area, or draw it over hillier, more rural roads.'
                            : 'Try drawing the area over hillier, more rural roads.'
                          : canGrow
                            ? 'Try a bigger radius, or move the center toward hillier, more rural roads.'
                            : 'Try moving the center toward hillier, more rural roads.'}
                      </Empty>
                    ) : ordered.length === 0 && hiddenHighRisk > 0 ? (
                      <Empty title="Now is a bad time for every drive here" action="Show them" onAction={() => setShowHighRisk(true)}>
                        {hiddenHighRisk} {hiddenHighRisk === 1 ? 'drive is' : 'drives are'} hidden by “Hide risky drives”. Show them to see why, and when it gets
                        safer.
                      </Empty>
                    ) : ordered.length === 0 && hiddenMostlyDriven > 0 ? (
                      <Empty title="You’ve already driven most of these roads" action="Show them" onAction={() => setShowMostlyDriven(true)}>
                        {hiddenMostlyDriven} {hiddenMostlyDriven === 1 ? 'drive is' : 'drives are'} hidden by “Only new roads”.
                      </Empty>
                    ) : ordered.length === 0 ? (
                      <Empty title="No drives match your preferences" action="Show all" onAction={() => setShowAll(true)}>
                        {hiddenSummary ? `Hidden: ${hiddenSummary}.` : 'Every drive was filtered out.'}
                      </Empty>
                    ) : (
                      <>
                        {ordered.map((o, i) => card(o, i, narrow ? 'row' : undefined))}
                        <Hidden count={hiddenCount} why={hiddenSummary} onShow={() => setShowAll(true)} />
                        <Hidden count={hiddenHighRisk} why="risky right now" onShow={() => setShowHighRisk(true)} />
                        <Hidden count={hiddenMostlyDriven} why="on roads you’ve mostly driven" onShow={() => setShowMostlyDriven(true)} />
                      </>
                    )}
                  </div>
                )
              )}
              <div className="ws-pad sd-notes">
                {elevationMissing && <p>Heights are missing for some drives, so their hills can’t be compared.</p>}
                <p>
                  {activeResponse && !showingMine ? `${DATA_SOURCE_NOTE[activeResponse.dataSource]} ` : ''}Always drive within the posted limit and to the
                  conditions.
                </p>
              </div>
              <AppFooter />
            </>
          )}
        </SheetCard>
      </div>

      <div className="ws-map sd-map">
        <ScreenMap
          waypoints={showingMine ? undefined : waypoints}
          routes={showingMine ? mineRoutes : routes}
          selectedRouteId={showingMine ? minePicked?.id : selectedDrive?.route.id}
          onSelectRoute={showingMine ? onSelectMine : onSelectRoute}
          startPins={pins}
          hazards={showingMine ? undefined : hazards}
          scenicStops={showingMine ? undefined : selectedScenic}
          area={showingMine ? undefined : area}
          onMapClick={loading || drawing || showingMine ? undefined : onMapClick}
          touchClickConfirm={hasResults ? TOUCH_MOVE_CONFIRM : undefined}
          onAreaDraw={drawing && !loading ? drawArea : undefined}
          AreaDrawer={AreaDrawer}
          onAreaDrawCancel={cancelDrawing}
          initialCenter={initialCenter}
          covered={covered}
          zoomPosition="topright"
          height="100%"
          showLegend={false}
          cursor={cursor}
          ariaLabel={
            drawing
              ? 'Map. Drag to draw the search area, or press Escape to cancel.'
              : showingMine
                ? 'Map of your drives.'
                : 'Map of the drives. Click to set the center of the search area, or use Draw an area.'
          }
        />
        <div className="sd-map-tools">
          {!showingMine && (
            <DrawButton
              label={drawing ? 'Cancel drawing' : hasResults && !narrow ? 'Draw a different area' : 'Draw an area'}
              disabled={loading}
              onClick={drawing ? cancelDrawing : startDrawing}
            />
          )}
        </div>
        {note.shown === 'draw' ? (
          <p key="draw" className={`float-card sd-map-note ${note.leaving ? 'is-leaving' : ''}`} role="status">
            Drag on the map to draw the area to search.{!narrow && ' Press Escape to cancel.'}
          </p>
        ) : (
          note.shown && (
            <div key="moved" className={`float-card sd-map-note ${note.leaving ? 'is-leaving' : ''}`} inert={note.leaving}>
              <span>Search center moved.</span>
              <button type="button" className="btn sm primary" onClick={find} disabled={!canFind}>
                Find drives here
              </button>
              <button type="button" className="btn sm" onClick={undoMove}>
                Undo
              </button>
            </div>
          )
        )}
      </div>

      {!narrow && <EdgeTab side="left" open={panelOpen} what="the drives" onToggle={() => setPanelOpen((o) => !o)} />}
      {!narrow && strip}
    </section>
  );
}

/** On a phone: the mix of roads (a preset, or your own) as one short menu; Road preferences has the details. */
function MixSelect() {
  const { value, options, pick } = useMixes();
  return <SelectMenu label="Mix of roads" value={value} options={options} onChange={pick} />;
}

function Empty({ title, action, onAction, children }: { title: string; action?: string; onAction?: () => void; children: ReactNode }) {
  return (
    <div className="ws-pad stack sd-empty">
      <h2>{title}</h2>
      <p className="muted">{children}</p>
      {action && (
        <div className="row gap-sm wrap">
          <button type="button" className="btn primary" onClick={onAction}>
            {action}
          </button>
          <button type="button" className="btn" onClick={() => turn(useDrivesUi.getState().openPrefs, 'page')}>
            Change preferences
          </button>
        </div>
      )}
    </div>
  );
}

function Hidden({ count, why, onShow }: { count: number; why: string; onShow: () => void }) {
  if (count <= 0) return null;
  return (
    <p className="sd-hidden">
      {count} more hidden: {why}.{' '}
      <button type="button" className="text-link" onClick={onShow}>
        Show {count === 1 ? 'it' : 'them'}
      </button>
    </p>
  );
}
