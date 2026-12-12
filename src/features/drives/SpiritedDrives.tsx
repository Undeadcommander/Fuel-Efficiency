/**
 * "Spirited drives" section (WORKSTREAM D, UI): pick an area (center + radius), find fun driving loops there and see
 * how well each suits the user's specific car at their current style. Discovery state lives in drivesStore;
 * personalization is re-run locally (useMemo) whenever the car, style, prices or signal settings change.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { filterByPreferences, type HiddenReason } from '../../engine/drives/preferences';
import { personalizeDrives } from '../../engine/drives/personalize';
import { DRIVE_RADIUS_LIMITS_M, DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { haversineM } from '../../shared/geo';
import { levelById } from '../../shared/style';
import { milesToMeters } from '../../shared/units';
import { isInUnitedStates } from '../../shared/usBoundary';
import type { GeoBounds, LatLng, SpiritedDrive, Waypoint } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { RouteMap } from '../map/RouteMap';
import { prefersReducedMotion } from '../map/mapEnv';
import { reverseGeocode } from '../route/geocodeApi';
import { useLocationGate } from '../route/useLocationGate';
import { AreaPicker, OUTSIDE_US_MESSAGE } from './AreaPicker';
import { DriveCard } from './DriveCard';
import { highlightCues, orderByFit, REMOTE_START_THRESHOLD_M } from './driveFormat';
import { useDrivesStore, variantForAllowPopulated, type DriveCenter } from './drivesStore';
import { PreferencesPanel } from './PreferencesPanel';
import { usePreferencesStore } from './preferencesStore';
import { adaptTips } from '../../engine/drives/safety/conditionTips';
import { riskSegments } from '../../engine/drives/safety/segments';
import { ConditionsPanel } from './conditions/ConditionsPanel';
import { conditionsKey, useConditionsStore } from './conditions/conditionsStore';
import { SafetyWeights, useSafetyWeights } from './conditions/SafetyWeights';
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

const DATA_SOURCE_NOTE = {
  tomtom: 'Roads found with TomTom "thrilling" route planning.',
  osm: 'Roads found with OpenStreetMap routing (no live traffic).',
} as const;

export function SpiritedDrives() {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  const prices = useAppStore((s) => s.prices);
  const signals = useAppStore((s) => s.signals);
  const setStep = useAppStore((s) => s.setStep);
  const planDrive = useAppStore((s) => s.planDrive);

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
  const prefs = usePreferencesStore((s) => s.prefs);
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
    select,
    search,
    cancel,
    retryPrefetch,
    abortPrefetch,
  } = useDrivesStore.getState();

  const [planningId, setPlanningId] = useState<string>();
  const [locating, setLocating] = useState(false);
  const mapRef = useRef<HTMLDivElement>(null);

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

  const fits = useMemo(
    () => (vehicle && activeResponse ? personalizeDrives(activeResponse.drives, vehicle, style, prices, signals, prefs) : []),
    [vehicle, activeResponse, style, prices, signals, prefs],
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
  const highRiskIds = useMemo(
    () => new Set([...risks.byDrive.values()].filter((v) => v.timeline[0]?.band === 'high').map((v) => v.driveId)),
    [risks],
  );
  const hiddenHighRisk = hideHighRisk && !showHighRisk ? byFit.filter((o) => highRiskIds.has(o.drive.id)).length : 0;
  const ordered = useMemo(
    () => (hideHighRisk && !showHighRisk ? byFit.filter((o) => !highRiskIds.has(o.drive.id)) : byFit),
    [byFit, hideHighRisk, showHighRisk, highRiskIds],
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
  const selectedView = selectedDrive ? risks.byDrive.get(selectedDrive.id) : undefined;
  const hazards = useMemo(
    () =>
      selectedDrive && selectedView?.timeline[0] && risks.car
        ? riskSegments(selectedDrive, selectedView.timeline[0], risks.car, selectedView.timeS, conditions.weather.data, conditions.traffic.data, risks.now)
        : [],
    [selectedDrive, selectedView, risks, conditions.weather.data, conditions.traffic.data],
  );
  const routes = useMemo(() => ordered.map((o) => o.drive.route), [ordered]);

  // A new car or a new result set must not keep a card selected that no longer exists.
  useEffect(() => {
    if (selectedDriveId && !ordered.some((o) => o.drive.id === selectedDriveId)) select(undefined);
  }, [ordered, selectedDriveId, select]);

  const loading = status === 'loading';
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

  const onSelectRoute = useCallback(
    (routeId: string) => {
      const hit = ordered.find((o) => o.drive.route.id === routeId);
      if (hit) select(hit.drive.id);
    },
    [ordered, select],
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

  /** A box was dragged on the map: store it and search it straight away (when it is inside the US). */
  const drawArea = (raw: GeoBounds) => {
    setDrawnBounds(raw);
    const c = useDrivesStore.getState().center;
    if (c && isInUnitedStates(c)) void search(vehicle, style);
  };

  /** On phones the map sits below the form: bring it into view so the drag has somewhere to happen. */
  const beginDrawing = () => {
    startDrawing();
    mapRef.current?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
  };

  const showOnMap = (id: string) => {
    select(id);
    mapRef.current?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
  };

  const plan = async (drive: SpiritedDrive) => {
    abortPrefetch();
    setPlanningId(drive.id);
    try {
      await planDrive(drive);
    } finally {
      setPlanningId(undefined);
    }
  };

  const maxPreset = DRIVE_RADIUS_PRESETS_MI[DRIVE_RADIUS_PRESETS_MI.length - 1];
  const canGrow = bounds ? radiusM < DRIVE_RADIUS_LIMITS_M.max - 100 : radiusMi < maxPreset;

  return (
    <section className="card sd stack" aria-labelledby="sd-title">
      <div className="stack gap-xs">
        <h2 id="sd-title">Spirited drives</h2>
        <p className="subtle sd-intro">
          Find fun roads near a place, ranked for your {carName} at your current style: <strong>{levelById(style.levelId).name}</strong>.{' '}
          <button type="button" className="btn sm ghost" onClick={() => setStep('style')}>
            Adjust style
          </button>
        </p>
      </div>

      <div className="sd-layout">
        <div className="sd-form-area">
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
          <PreferencesPanel />
          <SafetyWeights />
        </div>

        <div className="sd-map" ref={mapRef}>
          <RouteMap
            waypoints={waypoints}
            routes={routes}
            selectedRouteId={selectedDrive?.route.id}
            onSelectRoute={onSelectRoute}
            cues={cues}
            hazards={hazards}
            area={area}
            onMapClick={loading || drawing ? undefined : (p) => placeCenter(p, 'Dropped pin', true)}
            onAreaDraw={drawing && !loading ? drawArea : undefined}
            onAreaDrawCancel={cancelDrawing}
            initialCenter={center ?? (location.position && isInUnitedStates(location.position) ? location.position : undefined)}
            height="var(--sd-map-h)"
            ariaLabel={
              drawing
                ? 'Spirited drives map. Drag to draw the search area, or press Escape to cancel.'
                : 'Spirited drives map. Click to set the center of the search area, or use Draw area on map.'
            }
          />
          <p className="subtle sd-map-hint">
            {drawing
              ? 'Drag on the map to draw the area.'
              : center
                ? 'Click the map to move the center of the area, or draw a different area.'
                : 'Click the map to set the center of the area, or draw an area.'}
          </p>
        </div>

        <div className="sd-results stack">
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
                  {!stale && (
                    <ConditionsPanel
                      drive={selectedDrive}
                      view={selectedView}
                      now={risks.now}
                      timeZone={risks.timeZone}
                      weather={conditions.weather}
                      alerts={conditions.alerts}
                      traffic={conditions.traffic}
                      onRefresh={() =>
                        activeResponse &&
                        conditions.load(conditionsKey(activeResponse.fetchedAt, activeResponse.drives), activeResponse.area, activeResponse.drives, true)
                      }
                    />
                  )}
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
                        tips={
                          fit && risks.car && risks.tires
                            ? adaptTips(fit.tips, drive.id, stale ? undefined : risks.byDrive.get(drive.id)?.timeline[0], risks.car, risks.tires)
                            : undefined
                        }
                        planning={planningId === drive.id}
                        planDisabled={planningId !== undefined}
                        onShowOnMap={() => showOnMap(drive.id)}
                        onPlan={() => void plan(drive)}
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
    </section>
  );
}
