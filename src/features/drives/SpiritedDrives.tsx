/**
 * "Go for a drive" (WORKSTREAM D, UI): pick an area (center + radius, or a box drawn on the map), find fun drives there
 * and see how well each suits the user's specific car at their current style. Discovery state lives in drivesStore;
 * personalization is re-run locally (useMemo) whenever the car, style, prices or signal settings change.
 *
 * Layout: the map fills the window, with numbered starts matching the list. Over it the left panel holds the list (Nearby,
 * or Your drives), the area form, or the road preferences, and the strip shows the picked drive's shape. On phones the
 * panel is a sheet: a list of rows, and a picked drive (there or on the map) opens as a page of its own with its shape.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { filterByPreferences, type HiddenReason, type RankingPreferences } from '../../engine/drives/preferences';
import { personalizeDrives } from '../../engine/drives/personalize';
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
import { SheetCard, useSheet, type SheetPlace } from '../../shell/Sheet';
import { enter } from '../../shell/enter';
import { canMorph } from '../../shell/morph';
import { Unfold } from '../../shell/Unfold';
import { useExit } from '../../shell/useExit';
import { DrawButton } from './DrawButton';
import { growFrom, holdRow, turn } from './panelTurn';
import { bringingBack, useAppStore } from '../../state/store';
import { AreaDrawer } from '../map/AreaDrawer';
import { ScreenMap } from '../map/LazyRouteMap';
import type { TouchClickConfirm } from '../map/RouteMap';
import { prefersReducedMotion } from '../map/mapEnv';
import { reverseGeocode } from '../route/geocodeApi';
import { useLocationGate } from '../route/useLocationGate';
import { AreaPicker, OUTSIDE_US_MESSAGE } from './AreaPicker';
import { DriveCard } from './DriveCard';
import { drivesTitle, orderByFit } from './driveFormat';
import { DriveStrip } from './DriveStrip';
import { findNearbyScenicStops, type NearbyScenicStop } from '../../engine/drives/roadTiles';
import { useAreaRoadTiles } from './roadTilesClient';
import { useDrivesStore, variantForAllowPopulated, type DriveAreaSnapshot, type DriveCenter } from './drivesStore';
import { DriveNotices, useYourDrives, YourDrives, yourDrivesSummary } from './saved/YourDrives';
import { useMyDrives } from './saved/myDrivesStore';
import { driveKey } from '../../shared/myDrive';
import { useTasteModel } from './saved/useTaste';
import { buildDrivenRoadIndex, drivenOverlapPct, MOSTLY_DRIVEN_THRESHOLD_PCT } from '../../engine/drives/drivenOverlap';
import { useDrivesUi } from './drivesUiStore';
import { PreferencesPane } from './PreferencesPane';
import { useMixes } from './presetState';
import { useTransitionPrefs } from './useTransitionPrefs';
import { useSameItems } from './renderStability';
import { useIsNarrow } from './useIsNarrow';
import { adaptTips } from '../../engine/drives/safety/conditionTips';
import { riskSegments } from '../../engine/drives/safety/segments';
import { ConditionsPanel } from './conditions/ConditionsPanel';
import { conditionsKey, useConditionsStore } from './conditions/conditionsStore';
import { useSafetyWeights } from './conditions/useSafetyWeights';
import { useSafetyStore } from './conditions/safetyStore';
import { useDriveRisks } from './conditions/useDriveRisks';
import '../../styles/later.css';
import '../map/marks.css';
import './drives.css';
import { goTo } from '../../shell/goTo';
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
  tomtom: 'Roads found with TomTom.',
  osm: 'Roads found with OpenStreetMap (no live traffic).',
} as const;

/** How long a drive stays selected before its plan data is fetched ahead (skips drives the user only flicks past). */
const DRIVE_ENRICH_DWELL_MS = 1000;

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
  const sheet = useSheet(panelRef, narrow && Boolean(vehicle));
  const { go: moveSheet, toTop: panelToTop, place: placeOfPanel, backTo: panelBackTo } = sheet;
  /** On a phone: the picked drive is open in place of the list. */
  const [page, setPage] = useState(() => narrow && useDrivesUi.getState().pageOpen);
  useEffect(() => useDrivesUi.setState({ pageOpen: page }), [page]);
  /** Folded away for more map (on a desktop). */
  const [panelOpen, setPanelOpen] = useState(true);
  const [stripOpen, setStripOpen] = useState(true);
  const stripTab = useMemo(
    () => (narrow ? undefined : <EdgeTab side="bottom" open={stripOpen} what="the elevation" onToggle={() => setStripOpen((o) => !o)} />),
    [narrow, stripOpen],
  );
  /** Where the list was when a drive was opened from it. */
  const listPlace = useRef<SheetPlace | undefined>(undefined);
  /** For something else than the list as it was: that place is not gone back to. */
  const leavePage = useCallback(() => {
    listPlace.current = undefined;
    setPage(false);
  }, []);
  // Never hide why a search did not work.
  useEffect(() => {
    if (status !== 'error') return;
    setPanelOpen(true);
    leavePage();
    moveSheet('half');
  }, [status, moveSheet, leavePage]);
  const [cursor] = useState(createDistanceCursor);
  /** Picked on the map: its row is brought into view in the panel. */
  const pendingScrollId = useRef<string | undefined>(undefined);
  // Nothing in the panel stays open across a visit to another step.
  useEffect(() => () => useDrivesUi.getState().reset(), []);
  // The panel's parts replace each other: start each at its top, and give focus back to what opened the preferences.
  const shownPart = `${tab}-${prefsOpen}-${areaOpen}-${shows}`;
  const lastPart = useRef({ part: shownPart, prefsOpen });
  useEffect(() => {
    const last = lastPart.current;
    if (last.part === shownPart) return;
    lastPart.current = { part: shownPart, prefsOpen };
    setPanelOpen(true); // opened from the top bar
    leavePage();
    if (last.prefsOpen && !prefsOpen) {
      // The bar's Mix, or Area where there is no room for it.
      const from = prefsButtonRef.current ? [prefsButtonRef.current] : document.querySelectorAll<HTMLElement>('.tb-item:is([data-part=area], [data-part=mix])');
      from.forEach((el) => el.focus({ preventScroll: true }));
    }
    panelToTop();
    // Forms need the room; a list is read beside the map.
    moveSheet(prefsOpen || areaOpen ? 'full' : 'half');
  }, [shownPart, prefsOpen, areaOpen, panelToTop, moveSheet, leavePage]);
  const openPage = useCallback(() => {
    if (!narrow) return;
    const place = placeOfPanel();
    listPlace.current ??= place;
    // Another drive picked on the map while one is open.
    panelToTop();
    if (place.at === 'peek') moveSheet('half');
    turn(() => setPage(true), 'page');
  }, [narrow, placeOfPanel, panelToTop, moveSheet]);
  const pageOpened = useRef(page);
  useLayoutEffect(() => {
    if (page === pageOpened.current) return;
    pageOpened.current = page;
    const panel = panelRef.current;
    if (page) {
      panelToTop();
      moveSheet('half');
      panel?.querySelector('h1')?.focus({ preventScroll: true });
    } else {
      const place = listPlace.current;
      listPlace.current = undefined;
      panel?.querySelector<HTMLElement>('.dr[aria-current] .dr-row')?.focus({ preventScroll: true });
      if (place) panelBackTo(place);
    }
  }, [page, panelToTop, panelBackTo, moveSheet]);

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
  // A new result set folds the area form away; on a phone it also uncovers the map, to show where they are. Not the ones a
  // reload brings back: everything stays as it was.
  const shownResponse = useRef(baseResponse);
  useEffect(() => {
    if (shownResponse.current === baseResponse) return;
    shownResponse.current = baseResponse;
    if (bringingBack.has('drives')) return;
    useDrivesUi.getState().closeArea();
    leavePage();
    if (!baseResponse) return;
    panelToTop();
    moveSheet('half');
  }, [baseResponse, panelToTop, moveSheet, leavePage]);

  // A search that began on the map (an area was drawn), or below the form: show on a phone that it is running.
  useEffect(() => {
    if (!loading || !narrow || bringingBack.has('drives')) return;
    if (placeOfPanel().at === 'peek') moveSheet('half', true);
    panelRef.current?.querySelector('.sd-status')?.scrollIntoView?.({ block: 'center' });
  }, [loading, narrow, placeOfPanel, moveSheet]);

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

  // Until there are results (and once the area moved away from them) the map marks the center being chosen.
  const waypoints: Waypoint[] = useMemo(
    () => (center && (!hasResults || stale) ? [{ id: 'drive-center', kind: 'start', label: center.label, lat: center.lat, lng: center.lng }] : []),
    [center, hasResults, stale],
  );

  // Your drives: their stored paths on the same map. A stored route's id is only unique within its own search, so the
  // drive's id stands in for it.
  const mine = useYourDrives();
  const [mineId, setMineId] = useState<string>();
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
    [allDrives, select, openPage],
  );
  const onSelectMine = useCallback(
    (id: string) => {
      pendingScrollId.current = id;
      setMineId(id);
      openPage();
    },
    [openPage],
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
    [select],
  );
  const pickMineInPlace = useCallback((id: string) => {
    pendingScrollId.current = undefined;
    holdRow(panelRef.current, id);
    setMineId(id);
  }, []);
  // Beside the map (on a phone the drive has opened instead).
  useEffect(() => {
    const id = pendingScrollId.current;
    if (!id) return;
    pendingScrollId.current = undefined;
    if (narrow) return;
    const reveal = () =>
      panelRef.current
        ?.querySelector<HTMLElement>(`[data-drive-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
    if (!canMorph()) return reveal();
    // Once it has unfolded, and the one before it has folded away.
    const t = window.setTimeout(reveal, 400);
    return () => window.clearTimeout(t);
  }, [selectedDriveId, mineId, narrow]);

  const showingMine = tab === 'mine';
  const note = useExit(drawing ? 'draw' : undoArea && !showingMine ? 'moved' : undefined, 200);
  // The other tab's list comes from its side; new drives come up.
  const shownList = useRef({ tab, baseResponse });
  const tabHeight = useRef(0);
  useLayoutEffect(() => {
    const last = shownList.current;
    shownList.current = { tab, baseResponse };
    const root = rootRef.current;
    if (last.tab !== tab) {
      if (!narrow) growFrom(panelRef.current, tabHeight.current);
      tabHeight.current = 0;
      enter(root?.querySelectorAll('.sd-head > :is(p:not(.sr-only), .seg ~ *), .sd-head ~ *'), showingMine ? 18 : -18, 0);
    } else if (baseResponse && last.baseResponse !== baseResponse) enter(root?.querySelectorAll('.sd-head > :is(h1, p:not(.sr-only)), .sd-head ~ * > .dr, .ws-strip'));
  }, [tab, showingMine, baseResponse, narrow]);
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
