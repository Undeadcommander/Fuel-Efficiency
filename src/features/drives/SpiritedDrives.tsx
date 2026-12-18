/**
 * "Spirited drives" section (WORKSTREAM D, UI): pick an area (center + radius), find fun driving loops there and see
 * how well each suits the user's specific car at their current style. Discovery state lives in drivesStore;
 * personalization is re-run locally (useMemo) whenever the car, style, prices or signal settings change.
 *
 * Layout: a sticky bar (searched area + Edit area, preset chips, Preferences button) stays on screen; preferences and
 * safety weights live in the Preferences drawer (a bottom sheet on phones). After a search the area form collapses
 * into the bar, so the drives come first. On phones the results switch between a list view and a full map view.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { filterByPreferences, type HiddenReason, type RankingPreferences } from '../../engine/drives/preferences';
import { personalizeDrives } from '../../engine/drives/personalize';
import { DRIVE_RADIUS_LIMITS_M, DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { haversineM } from '../../shared/geo';
import { levelById } from '../../shared/style';
import { milesToMeters } from '../../shared/units';
import { isInUnitedStates } from '../../shared/usBoundary';
import type { GeoBounds, LatLng, SpiritedDrive, Waypoint } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { RouteMap, type TouchClickConfirm } from '../map/RouteMap';
import { prefersReducedMotion } from '../map/mapEnv';
import { reverseGeocode } from '../route/geocodeApi';
import { useLocationGate } from '../route/useLocationGate';
import { AreaPicker, boundsSizeLabel, OUTSIDE_US_MESSAGE } from './AreaPicker';
import { DriveCard } from './DriveCard';
import { highlightCues, orderByFit, REMOTE_START_THRESHOLD_M } from './driveFormat';
import { findNearbyScenicStops, type NearbyScenicStop } from '../../engine/drives/roadTiles';
import { useAreaRoadTiles } from './roadTilesClient';
import { useDrivesStore, variantForAllowPopulated, type DriveAreaSnapshot, type DriveCenter } from './drivesStore';
import { DrivesToolbar, type AreaSummary } from './DrivesToolbar';
import { MyDrivesPanel } from './saved/MyDrivesPanel';
import { useMyDrives } from './saved/myDrivesStore';
import { driveKey } from '../../shared/myDrive';
import { useTasteModel } from './saved/useTaste';
import { buildDrivenRoadIndex, drivenOverlapPct, MOSTLY_DRIVEN_THRESHOLD_PCT } from '../../engine/drives/drivenOverlap';
import { MapIcon, MobileMapOverlay, type MapOverlayState } from './MobileMapView';
import { useDrivesUi } from './drivesUiStore';
import { PreferencesDrawer } from './PreferencesDrawer';
import { usePreferencesStore } from './preferencesStore';
import { useTransitionPrefs } from './useTransitionPrefs';
import { useFrozenWhile, useSameItems } from './renderStability';
import { useIsNarrow } from './useIsNarrow';
import { adaptTips } from '../../engine/drives/safety/conditionTips';
import { riskSegments } from '../../engine/drives/safety/segments';
import { ConditionsPanel } from './conditions/ConditionsPanel';
import { conditionsKey, useConditionsStore } from './conditions/conditionsStore';
import { useSafetyWeights } from './conditions/SafetyWeights';
import { useSafetyStore } from './conditions/safetyStore';
import { useDriveRisks } from './conditions/useDriveRisks';
import './drives.css';
import './conditions/conditions.css';

const sameBounds = (a?: GeoBounds, b?: GeoBounds) =>
  !a || !b
    ? !a === !b
    : Math.abs(a.south - b.south) < 1e-4 && Math.abs(a.north - b.north) < 1e-4 && Math.abs(a.west - b.west) < 1e-4 && Math.abs(a.east - b.east) < 1e-4;

const HIDDEN_LABEL: Record<HiddenReason, string> = {
  'too-short': 'shorter than your minimum',
  'too-long': 'longer than your maximum',
  'out-and-back': 'out-and-back',
};

/** Once there are results, a finger tap on the map asks before it moves the center (taps aimed at a drive miss easily). */
const TOUCH_MOVE_CONFIRM: TouchClickConfirm = { prompt: 'Move the search center here?', confirmLabel: 'Move center' };

const DATA_SOURCE_NOTE = {
  tomtom: 'Roads found with TomTom "thrilling" route planning.',
  osm: 'Roads found with OpenStreetMap routing (no live traffic).',
} as const;

/** How long a drive stays selected before its plan data is fetched ahead (skips drives the user only flicks past). */
const DRIVE_ENRICH_DWELL_MS = 1000;

export function SpiritedDrives() {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  const prices = useAppStore((s) => s.prices);
  const signals = useAppStore((s) => s.signals);
  const setStep = useAppStore((s) => s.setStep);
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
  // the drawer's controls responsive and works through that in the background, skipping values the slider has passed.
  const prefs = useTransitionPrefs();
  const desiredVariant = variantForAllowPopulated(prefs.allowPopulated);
  const hasCachedVariants = Object.keys(responsesByPopulated).length > 0;
  const activeResponse = responsesByPopulated[desiredVariant] ?? (!hasCachedVariants ? response : undefined);
  const baseResponse = response ?? activeResponse;
  const [showAll, setShowAll] = useState(false);
  // Hard filters apply to a result set; a new one starts filtered again.
  useEffect(() => setShowAll(false), [activeResponse]);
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
  const mapRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const prefsButtonRef = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const narrow = useIsNarrow();
  /** The area form opened again with Edit area (it is always open before the first search). */
  const [areaOpen, setAreaOpen] = useState(false);
  /** Phones only, once there are results: the drive list or the full-height map. */
  const [mobileView, setMobileView] = useState<'list' | 'map'>('list');
  /** A card to bring into view once the list is showing again (Details on the map view's mini card). */
  const pendingScrollId = useRef<string | undefined>(undefined);
  // The drawer doesn't stay open across a visit to another step.
  useEffect(() => () => useDrivesUi.getState().reset(), []);

  /**
   * The sticky bar's height, for the map's sticky offset and scroll margins (--sd-bar-h on the section). Written only
   * when it changes: a width-only resize doesn't restyle the whole section.
   */
  const measureBar = useCallback((el: HTMLDivElement | null) => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const section = el.closest<HTMLElement>('.sd');
    let last = -1;
    const write = (h: number) => {
      const px = Math.round(h);
      if (px === last) return;
      last = px;
      section?.style.setProperty('--sd-bar-h', `${px}px`);
    };
    write(el.offsetHeight); // before first paint, so the map doesn't start at the wrong height
    const ro = new ResizeObserver((entries) => write(entries[0]?.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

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

  // The driver's ratings ("Your taste", Spirited drives V2): a capped practical factor, never the fun/fuel weight.
  const taste = useTasteModel();
  // Only the ranking preferences re-personalize: a drive-time or out-and-back change keeps every fit (and so every
  // unchanged card) as it was and only re-filters.
  const { roadCharacter, hills, maxStopsPer10Mi, highways } = prefs;
  const rankingPrefs = useMemo<RankingPreferences>(
    () => ({ roadCharacter, hills, maxStopsPer10Mi, highways }),
    [roadCharacter, hills, maxStopsPer10Mi, highways],
  );
  const fits = useMemo(
    () => (vehicle && activeResponse ? personalizeDrives(activeResponse.drives, vehicle, style, prices, signals, rankingPrefs, taste) : []),
    [vehicle, activeResponse, style, prices, signals, rankingPrefs, taste],
  );
  const filtered = useMemo(
    () => (activeResponse ? filterByPreferences(activeResponse.drives, fits, prefs) : { shown: [], hidden: [] }),
    [activeResponse, fits, prefs],
  );
  const hiddenCount = showAll ? 0 : filtered.hidden.length;
  const visibleDrives = useMemo(() => (showAll && activeResponse ? activeResponse.drives : filtered.shown), [showAll, activeResponse, filtered]);
  const byFit = useMemo(() => orderByFit(visibleDrives, fits), [visibleDrives, fits]);

  // Conditions (weather, alerts, traffic) for every drive in the result set, and each drive's risk timeline.
  const safetyWeights = useSafetyWeights();
  const hideHighRisk = useSafetyStore((s) => s.hideHighRisk);
  const [showHighRisk, setShowHighRisk] = useState(false);
  const conditions = useConditionsStore();
  const allDrives = useMemo(() => activeResponse?.drives ?? [], [activeResponse]);
  const risks = useDriveRisks(allDrives, fits, vehicle, style, safetyWeights);
  // A layout effect: whatever is already at hand (the area's weather, discovery's incidents) is in the store before the
  // first paint, so the cards show their risk with the drives instead of a frame later.
  useLayoutEffect(() => {
    if (!activeResponse?.drives.length) return;
    const reload = () => {
      // load() is a no-op while the cached conditions are fresh (10 min), so this only refetches stale data. A tab in
      // the background doesn't refetch (each check costs TomTom calls); it catches up when it is shown again.
      if (document.visibilityState === 'hidden') return;
      useConditionsStore
        .getState()
        .load(conditionsKey(activeResponse.fetchedAt, activeResponse.drives), activeResponse.area, activeResponse.drives, false, activeResponse.conditions);
    };
    reload();
    const id = window.setInterval(reload, 60_000);
    document.addEventListener('visibilitychange', reload);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', reload);
    };
  }, [activeResponse]);
  useEffect(() => setShowHighRisk(false), [activeResponse]);
  // Driven-road overlap (Spirited drives V2, Phase 4): coarse ~40 m numeric grid of roads already driven.
  // Keyed on driven drive ids + route references so saving/unsaving an undriven drive does not rebuild the index.
  const myDrivesMap = useMyDrives((s) => s.drives);
  const hideMostlyDriven = useMyDrives((s) => s.hideMostlyDriven);
  const [showMostlyDriven, setShowMostlyDriven] = useState(false);
  useEffect(() => setShowMostlyDriven(false), [activeResponse]);
  const drivenDrives = useSameItems(
    useMemo(() => Object.values(myDrivesMap).filter((d) => d.drivenCount > 0), [myDrivesMap]),
  );
  const drivenIndex = useMemo(() => buildDrivenRoadIndex(drivenDrives), [drivenDrives]);
  const overlapById = useMemo(() => {
    const out = new Map<string, number>();
    if (!drivenIndex.drivenDrives) return out;
    for (const d of allDrives) {
      const pct = drivenOverlapPct(d.route.points, drivenIndex);
      if (pct > 0) out.set(d.id, pct);
    }
    return out;
  }, [allDrives, drivenIndex]);

  const highRiskIds = useMemo(
    () => new Set([...risks.byDrive.values()].filter((v) => v.timeline[0]?.band === 'high').map((v) => v.driveId)),
    [risks],
  );
  const hiddenHighRisk = hideHighRisk && !showHighRisk ? byFit.filter((o) => highRiskIds.has(o.drive.id)).length : 0;
  const afterRisk = useMemo(
    () => (hideHighRisk && !showHighRisk ? byFit.filter((o) => !highRiskIds.has(o.drive.id)) : byFit),
    [byFit, hideHighRisk, showHighRisk, highRiskIds],
  );
  const hiddenMostlyDriven =
    hideMostlyDriven && !showMostlyDriven
      ? afterRisk.filter((o) => (overlapById.get(o.drive.id) ?? 0) >= MOSTLY_DRIVEN_THRESHOLD_PCT).length
      : 0;
  const ordered = useMemo(
    () =>
      hideMostlyDriven && !showMostlyDriven
        ? afterRisk.filter((o) => (overlapById.get(o.drive.id) ?? 0) < MOSTLY_DRIVEN_THRESHOLD_PCT)
        : afterRisk,
    [afterRisk, hideMostlyDriven, showMostlyDriven, overlapById],
  );
  const hiddenSummary = useMemo(() => {
    const counts = new Map<HiddenReason, number>();
    for (const h of filtered.hidden) counts.set(h.reason, (counts.get(h.reason) ?? 0) + 1);
    return [...counts].map(([r, n]) => `${n} ${HIDDEN_LABEL[r]}`).join(', ');
  }, [filtered]);
  const elevationMissing = prefs.hills !== 'some' && ordered.some((o) => o.drive.character.elevationKnown === false);

  const selectedDrive: SpiritedDrive | undefined = useMemo(
    () => (ordered.find((o) => o.drive.id === selectedDriveId) ?? ordered[0])?.drive,
    [ordered, selectedDriveId],
  );
  const cues = useMemo(() => (selectedDrive ? highlightCues(selectedDrive) : []), [selectedDrive]);
  const roadTiles = useAreaRoadTiles(activeResponse?.area);
  const scenicById = useMemo(() => {
    const out = new Map<string, NearbyScenicStop[]>();
    if (!roadTiles.length) return out;
    // Every drive in the result, not just the shown ones: filtering then never re-scans the tiles or hands cards new
    // arrays.
    for (const drive of allDrives) {
      const stops = findNearbyScenicStops(drive.route.points, roadTiles);
      if (stops.length) out.set(drive.id, stops);
    }
    return out;
  }, [allDrives, roadTiles]);
  const selectedScenic = useMemo(
    () => (selectedDrive ? scenicById.get(selectedDrive.id) ?? [] : []),
    [selectedDrive, scenicById],
  );
  const selectedView = selectedDrive ? risks.byDrive.get(selectedDrive.id) : undefined;
  const hazards = useMemo(
    () =>
      selectedDrive && selectedView?.timeline[0] && risks.car
        ? riskSegments(selectedDrive, selectedView.timeline[0], risks.car, selectedView.timeS, conditions.weather.data, conditions.traffic.data, risks.now)
        : [],
    [selectedDrive, selectedView, risks, conditions.weather.data, conditions.traffic.data],
  );
  // A preference tick re-sorts `ordered` into a new array: the map only redraws when the routes themselves change.
  const routes = useSameItems(useMemo(() => ordered.map((o) => o.drive.route), [ordered]));

  // A new car or a new result set must not keep a card selected that no longer exists.
  useEffect(() => {
    if (selectedDriveId && !ordered.some((o) => o.drive.id === selectedDriveId)) select(undefined);
  }, [ordered, selectedDriveId, select]);

  const loading = status === 'loading';
  // The drive the user is looking at (the top one until they pick another): once it has stayed selected for a moment,
  // load its stop signs and lights so "Plan this drive" opens a complete plan.
  useEffect(() => {
    if (!selectedDrive || loading) return;
    // A tab in the background waits until it is shown again (the store skips hidden tabs).
    const onVisible = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', onVisible);
      prefetchDriveEnrichment(selectedDrive);
    };
    const timer = window.setTimeout(() => {
      if (document.hidden) document.addEventListener('visibilitychange', onVisible);
      else prefetchDriveEnrichment(selectedDrive);
    }, DRIVE_ENRICH_DWELL_MS);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [selectedDrive, loading, prefetchDriveEnrichment]);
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
  // A new result set folds the area form back into the bar.
  useEffect(() => setAreaOpen(false), [baseResponse]);

  // Details on the mini card: back to the list, then bring that drive's card into view.
  useEffect(() => {
    const id = pendingScrollId.current;
    if (!id || mobileView !== 'list') return;
    pendingScrollId.current = undefined;
    const card = sectionRef.current?.querySelector<HTMLElement>(`[data-drive-id="${CSS.escape(id)}"]`);
    card?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
  }, [mobileView]);

  // Stable handlers and per-drive props, so the memoized RouteMap and DriveCards skip renders caused by page chrome
  // (Edit area, the list/map switch) and by other cards.
  const hasResults = Boolean(baseResponse);
  const revealMap = useCallback(() => {
    const mapView = narrow && hasResults;
    if (mapView) setMobileView('map');
    requestAnimationFrame(() =>
      mapRef.current?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: mapView ? 'start' : 'nearest' }),
    );
  }, [narrow, hasResults]);
  const showOnMap = useCallback(
    (id: string) => {
      select(id);
      revealMap();
    },
    [select, revealMap],
  );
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
  const tipsById = useMemo(() => {
    const out = new Map<string, ReturnType<typeof adaptTips>>();
    if (!risks.car || !risks.tires) return out;
    // Every fit, not just the shown drives, so filtering keeps each card's tips (and its memoized render).
    for (const fit of fits) {
      out.set(fit.driveId, adaptTips(fit.tips, fit.driveId, stale ? undefined : risks.byDrive.get(fit.driveId)?.timeline[0], risks.car, risks.tires));
    }
    return out;
  }, [fits, risks, stale]);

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

  const selectedStart = selectedDrive?.route.points[0];
  const remoteStartDrive =
    !stale && selectedDrive && selectedStart && center && haversineM(center, selectedStart) > REMOTE_START_THRESHOLD_M
      ? selectedDrive
      : undefined;
  const waypoints: Waypoint[] = useMemo(
    () =>
      remoteStartDrive
        ? [
            {
              id: `drive-start-${remoteStartDrive.id}`,
              kind: 'start',
              label: remoteStartDrive.startRoad ? `${remoteStartDrive.name} (${remoteStartDrive.startRoad})` : `${remoteStartDrive.name} start`,
              lat: remoteStartDrive.route.points[0].lat,
              lng: remoteStartDrive.route.points[0].lng,
            },
          ]
        : center
          ? [{ id: 'drive-center', kind: 'start', label: center.label, lat: center.lat, lng: center.lng }]
          : [],
    [remoteStartDrive, center],
  );

  // Looks the drive up in the whole response (the map only shows listed drives), so the handler keeps its identity
  // through preference edits and the memoized map does not re-render for them.
  const onSelectRoute = useCallback(
    (routeId: string) => {
      const hit = allDrives.find((d) => d.route.id === routeId);
      if (hit) select(hit.id);
    },
    [allDrives, select],
  );

  // On phones the list view keeps the map mounted but hidden: it keeps the last data it showed (no redraws, re-fits or
  // tile loads behind the list) and catches up once, when the map view opens.
  const mapHidden = narrow && hasResults && mobileView === 'list';
  const selectedRouteId = selectedDrive?.route.id;
  const mapData = useFrozenWhile(
    mapHidden,
    useMemo(
      () => ({ waypoints, routes, selectedRouteId, cues, hazards, area, scenicStops: selectedScenic }),
      [waypoints, routes, selectedRouteId, cues, hazards, area, selectedScenic],
    ),
  );

  if (!vehicle) {
    return (
      <section className="card stack" aria-labelledby="sd-title">
        <h2 id="sd-title">Spirited drives</h2>
        <p className="muted">Pick your car first: spirited-drive suggestions are ranked for your specific car.</p>
        <div>
          <button type="button" className="btn primary" onClick={() => setStep('vehicle')}>
            Pick your car
          </button>
        </div>
      </section>
    );
  }

  const carName = `${vehicle.selection.year} ${vehicle.selection.make} ${vehicle.selection.model}`;
  const outside = center ? !isInUnitedStates(center) : false;
  const canFind = Boolean(center) && !outside;
  const driveOrigin: LatLng | undefined = bounds ? (location.position && isInUnitedStates(location.position) ? location.position : center) : center;

  const find = () => void search(vehicle, style);

  const view = narrow && hasResults ? mobileView : undefined;

  /** On phones the map sits below the form (or behind the list): bring it into view so the drag can happen. */
  const beginDrawing = () => {
    startDrawing();
    revealMap();
  };

  const showList = () => setMobileView('list');

  // The area form: always open before the first search, and while the area has unsearched changes.
  const formForced = !hasResults || stale || drawing || outside;
  const formOpen = formForced || areaOpen;
  const openArea = () => {
    setAreaOpen(true);
    setMobileView('list');
    requestAnimationFrame(() => formRef.current?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' }));
  };
  const areaSummary: AreaSummary | undefined =
    hasResults && center ? { place: center.label, detail: bounds ? boundsSizeLabel(bounds) : `${radiusMi} mi radius` } : undefined;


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

  const shownCount = activeResponse ? ordered.length : undefined;
  const selectedIndex = selectedDrive ? ordered.findIndex((o) => o.drive.id === selectedDrive.id) : -1;
  const step = (by: number) => {
    if (ordered.length === 0) return;
    const i = (Math.max(0, selectedIndex) + by + ordered.length) % ordered.length;
    select(ordered[i].drive.id);
  };
  const overlay: MapOverlayState = drawing
    ? { kind: 'drawing', onCancel: cancelDrawing }
    : loading
      ? { kind: 'loading', text: 'Scouting roads…', onCancel: cancel }
      : stale
        ? { kind: 'stale', canFind, onFind: find, onEditArea: openArea, onUndo: undoArea ? undoMove : undefined }
        : waitingForPrefetch
          ? { kind: 'loading', text: prefs.allowPopulated ? 'Loading drives including populated areas…' : 'Loading quieter roads…' }
          : selectedDrive && selectedIndex >= 0
            ? {
                kind: 'drive',
                drive: selectedDrive,
                fit: ordered[selectedIndex].fit,
                risk: risks.byDrive.get(selectedDrive.id),
                rank: selectedIndex + 1,
                total: ordered.length,
                planning: planningId === selectedDrive.id,
                planDisabled: planningId !== undefined,
                onPrev: () => step(-1),
                onNext: () => step(1),
                onDetails: () => {
                  pendingScrollId.current = selectedDrive.id;
                  setMobileView('list');
                },
                onPlan: () => void plan(selectedDrive),
              }
            : { kind: 'empty' };

  return (
    <section ref={sectionRef} className="card sd stack" aria-labelledby="sd-title" data-view={view}>
      <div className="stack gap-xs sd-head">
        <h2 id="sd-title">Spirited drives</h2>
        <p className="subtle sd-intro">
          Find fun roads near a place, ranked for your {carName} at your current style: <strong>{levelById(style.levelId).name}</strong>.{' '}
          <button type="button" className="btn sm ghost" onClick={() => setStep('style')}>
            Adjust style
          </button>
        </p>
      </div>

      <DrivesToolbar
        ref={measureBar}
        area={areaSummary}
        areaOpen={hasResults && !formForced ? areaOpen : undefined}
        areaFormId={formId}
        onToggleArea={() => (areaOpen ? setAreaOpen(false) : openArea())}
        prefsButtonRef={prefsButtonRef}
      />

      <div className="sd-layout">
        {formOpen && (
          <div className="sd-form-area" id={formId} ref={formRef}>
            <AreaPicker
              center={center}
              bounds={bounds}
              drawing={drawing}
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
              onStartDrawing={beginDrawing}
              onCancelDrawing={cancelDrawing}
              onClearBounds={clearBounds}
              onAvoidUnpaved={setAvoidUnpaved}
              onStartAtCenter={setStartAtCenter}
              onLocate={() => void onLocate()}
              onFind={find}
            />
          </div>
        )}

        <div className="sd-map" ref={mapRef}>
          <RouteMap
            waypoints={mapData.waypoints}
            routes={mapData.routes}
            selectedRouteId={mapData.selectedRouteId}
            onSelectRoute={onSelectRoute}
            cues={mapData.cues}
            hazards={mapData.hazards}
            scenicStops={mapData.scenicStops}
            area={mapData.area}
            onMapClick={loading || drawing ? undefined : onMapClick}
            touchClickConfirm={hasResults ? TOUCH_MOVE_CONFIRM : undefined}
            onAreaDraw={drawing && !loading ? drawArea : undefined}
            onAreaDrawCancel={cancelDrawing}
            initialCenter={initialCenter}
            height="var(--sd-map-h)"
            ariaLabel={
              drawing
                ? 'Spirited drives map. Drag to draw the search area, or press Escape to cancel.'
                : 'Spirited drives map. Click to set the center of the search area, or use Draw area on map.'
            }
          />
          {view === 'map' ? (
            <MobileMapOverlay state={overlay} onList={showList} />
          ) : undoArea ? (
            <div className="row gap-sm sd-map-hint sd-map-undo">
              <p className="subtle sd-mini-text">Search center moved.</p>
              <button type="button" className="btn sm" onClick={undoMove}>
                Undo
              </button>
            </div>
          ) : (
            <p className="subtle sd-map-hint">
              {drawing
                ? 'Drag on the map to draw the area.'
                : center
                  ? 'Click the map to move the center of the area, or draw a different area.'
                  : 'Click the map to set the center of the area, or draw an area.'}
            </p>
          )}
        </div>

        <div className="sd-results stack">
          <MyDrivesPanel taste={taste} onPlan={plan} planningId={planningId} />
          {/* Announce only the outcome of a search, not the whole card list. */}
          <p className="sr-only" role="status">
            {!loading && activeResponse
              ? activeResponse.drives.length
                ? `${activeResponse.drives.length} ${activeResponse.drives.length === 1 ? 'drive' : 'drives'} found.`
                : 'Search finished with no drives in this area.'
              : ''}
          </p>
          {loading && (
            <div className="alert info sd-loading" role="status">
              <span className="spinner" aria-hidden />
              <span className="sd-grow">Scouting roads… this can take up to a minute.</span>
              <button type="button" className="btn sm" onClick={cancel}>
                Cancel
              </button>
            </div>
          )}

          {status === 'error' && (
            <div className="alert danger sd-error" role="alert">
              <span className="sd-grow">{error}</span>
              <button type="button" className="btn sm" onClick={find} disabled={!canFind}>
                Retry
              </button>
            </div>
          )}

          {!loading && baseResponse && stale && (
            <p className="alert info" role="note">
              You changed the area. Press "Find spirited drives" to update these results.
            </p>
          )}

          {waitingForPrefetch && (
            <div className="alert info sd-loading" role="status">
              <span className="spinner" aria-hidden />
              <span className="sd-grow">
                {prefs.allowPopulated ? 'Loading drives including moderately populated areas…' : 'Loading quieter roads away from towns…'}
              </span>
            </div>
          )}

          {prefetchFailedForView && (
            <div className="alert danger sd-error" role="alert">
              <span className="sd-grow">{prefetchError ?? 'Could not load drives for this preference. Try again.'}</span>
              <button type="button" className="btn sm" onClick={() => void retryPrefetch(vehicle, style)}>
                Retry
              </button>
            </div>
          )}

          {/* Earlier results stay visible (dimmed) while a new search loads, instead of blanking to a spinner. */}
          {activeResponse && (
            <div className={loading ? 'stack sd-updating' : 'stack'} aria-busy={loading}>
              {activeResponse.warnings.length > 0 && (
                <div className="alert info" role="note">
                  <ul className="sd-list">
                    {activeResponse.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {activeResponse.drives.length === 0 ? (
                <div className="card stack sd-empty">
                  <strong>No spirited drives found in this area.</strong>
                  <p className="subtle">
                    {bounds
                      ? canGrow
                        ? 'Try drawing a bigger area, or draw it over hillier, more rural roads.'
                        : 'Try drawing the area over hillier, more rural roads.'
                      : canGrow
                        ? 'Try a bigger radius, or move the center toward hillier, more rural roads.'
                        : 'Try moving the center toward hillier, more rural roads.'}
                  </p>
                </div>
              ) : ordered.length === 0 && hiddenHighRisk > 0 ? (
                <div className="card stack sd-empty">
                  <strong>Every drive here is high risk right now</strong>
                  <p className="subtle">
                    {hiddenHighRisk} {hiddenHighRisk === 1 ? 'drive is' : 'drives are'} hidden by "Hide high-risk drives". Show them to see why and when it
                    gets safer.
                  </p>
                  <div className="row gap-sm">
                    <button type="button" className="btn sm" onClick={() => setShowHighRisk(true)}>
                      Show them
                    </button>
                  </div>
                </div>
              ) : ordered.length === 0 && hiddenMostlyDriven > 0 ? (
                <div className="card stack sd-empty">
                  <strong>You&apos;ve already driven most of these roads</strong>
                  <p className="subtle">
                    {hiddenMostlyDriven} {hiddenMostlyDriven === 1 ? 'drive is' : 'drives are'} hidden by &ldquo;Hide mostly-driven drives&rdquo;.
                  </p>
                  <div className="row gap-sm">
                    <button type="button" className="btn sm" onClick={() => setShowMostlyDriven(true)}>
                      Show them
                    </button>
                  </div>
                </div>
              ) : ordered.length === 0 ? (
                <div className="card stack sd-empty">
                  <strong>No drives match your preferences</strong>
                  <p className="subtle">{hiddenSummary ? `Hidden: ${hiddenSummary}.` : 'Every drive was filtered out.'}</p>
                  <div className="row gap-sm">
                    <button type="button" className="btn sm" onClick={() => setShowAll(true)}>
                      Show all
                    </button>
                    <button type="button" className="btn sm" onClick={() => usePreferencesStore.getState().resetToPreset()}>
                      Reset to preset
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {hiddenCount > 0 && (
                    <p className="subtle sd-filter-line">
                      <span>
                        Showing {ordered.length} of {activeResponse.drives.length} drives
                      </span>
                      <button type="button" className="btn sm ghost" onClick={() => setShowAll(true)}>
                        Show all
                      </button>
                    </p>
                  )}
                  {elevationMissing && <p className="subtle">Elevation unavailable for some drives, so hills can't be compared.</p>}
                  {hiddenHighRisk > 0 && (
                    <p className="subtle sd-filter-line">
                      <span>
                        {hiddenHighRisk} high-risk {hiddenHighRisk === 1 ? 'drive' : 'drives'} hidden
                      </span>
                      <button type="button" className="btn sm ghost" onClick={() => setShowHighRisk(true)}>
                        Show
                      </button>
                    </p>
                  )}
                  {hiddenMostlyDriven > 0 && (
                    <p className="subtle sd-filter-line">
                      <span>
                        {hiddenMostlyDriven} mostly-driven {hiddenMostlyDriven === 1 ? 'drive' : 'drives'} hidden
                      </span>
                      <button type="button" className="btn sm ghost" onClick={() => setShowMostlyDriven(true)}>
                        Show
                      </button>
                    </p>
                  )}
                  <p className="subtle sd-source">
                    {ordered.length} {ordered.length === 1 ? 'drive' : 'drives'}, best fit for your {vehicle.selection.model} first.{' '}
                    {DATA_SOURCE_NOTE[activeResponse.dataSource]}
                  </p>
                  <div className="stack sd-cards">
                    {ordered.map(({ drive, fit }, i) => (
                      <DriveCard
                        key={drive.id}
                        drive={drive}
                        fit={fit}
                        rank={i + 1 /* position among the drives shown, not among all found */}
                        vehicle={vehicle}
                        origin={driveOrigin}
                        selected={drive.id === selectedDrive?.id}
                        risk={stale ? undefined : risks.byDrive.get(drive.id)}
                        now={risks.now}
                        timeZone={risks.timeZone}
                        tips={tipsById.get(drive.id)}
                        planning={planningId === drive.id}
                        planDisabled={planningId !== undefined}
                        onShowOnMap={showOnMap}
                        onPlan={plan}
                        conditions={drive.id === selectedDrive?.id && !stale ? conditionsPanel : undefined}
                        scenicStops={stale ? undefined : scenicById.get(drive.id)}
                        drivenOverlapPct={overlapById.get(drive.id)}
                      />
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          {!loading && !baseResponse && status !== 'error' && (
            <p className="subtle sd-hint">Choose an area and press "Find spirited drives". We look for twisty, flowing, scenic roads you can enjoy legally and safely.</p>
          )}

          <p className="subtle sd-fineprint">Suggestions follow public roads; always drive within the posted limit and to the conditions.</p>
        </div>
      </div>

      {view === 'list' && (
        <button type="button" className="btn sd-view-toggle sd-view-fab" onClick={revealMap}>
          <MapIcon /> Map
        </button>
      )}

      <PreferencesDrawer
        sheet={narrow}
        shownCount={hasResults ? shownCount : undefined}
        returnFocusRef={prefsButtonRef}
      />
    </section>
  );
}
