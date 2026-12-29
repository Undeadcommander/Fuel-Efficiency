/**
 * Personalizes, filters (preferences -> fit -> risk -> roads already driven), loads conditions,
 * and computes scenic stops, hazards, tips, and dwell-time enrichment for the active SpiritedDrives response.
 * Keeps `activeResponse` separate from `baseResponse`.
 */
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { buildDrivenRoadIndex, drivenOverlapPct, MOSTLY_DRIVEN_THRESHOLD_PCT } from '../../engine/drives/drivenOverlap';
import { personalizeDrives } from '../../engine/drives/personalize';
import { filterByPreferences, type DrivePreferences, type HiddenReason, type RankingPreferences } from '../../engine/drives/preferences';
import { findNearbyScenicStops, type NearbyScenicStop } from '../../engine/drives/roadTiles';
import { adaptTips } from '../../engine/drives/safety/conditionTips';
import { riskSegments } from '../../engine/drives/safety/segments';
import type {
  DriveDiscoveryResponse,
  DrivingStyle,
  Prices,
  SignalSettings,
  SpiritedDrive,
  VehicleProfile,
} from '../../shared/types';
import { conditionsKey, useConditionsStore } from './conditions/conditionsStore';
import { useSafetyStore } from './conditions/safetyStore';
import { useDriveRisks } from './conditions/useDriveRisks';
import { useSafetyWeights } from './conditions/useSafetyWeights';
import { orderByFit } from './driveFormat';
import { useSameItems } from './renderStability';
import { useAreaRoadTiles } from './roadTilesClient';
import { useMyDrives } from './saved/myDrivesStore';
import { useTasteModel } from './saved/useTaste';

const HIDDEN_LABEL: Record<HiddenReason, string> = {
  'too-short': 'shorter than your minimum',
  'too-long': 'longer than your maximum',
  'out-and-back': 'out-and-back',
};

/** How long a drive stays selected before its plan data is fetched ahead (skips drives the user only flicks past). */
const DRIVE_ENRICH_DWELL_MS = 1000;

interface UseVisibleDrivesOptions {
  activeResponse?: DriveDiscoveryResponse;
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  prices: Prices;
  signals: SignalSettings;
  prefs: DrivePreferences;
  stale: boolean;
  loading: boolean;
  selectedDriveId?: string;
  select: (id: string | undefined) => void;
  prefetchDriveEnrichment: (drive: SpiritedDrive) => void;
}

export function useVisibleDrives({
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
}: UseVisibleDrivesOptions) {
  const [showAll, setShowAll] = useState(false);
  // Hard filters apply to a result set; a new one starts filtered again.
  useEffect(() => setShowAll(false), [activeResponse]);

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

  const tipsById = useMemo(() => {
    const out = new Map<string, ReturnType<typeof adaptTips>>();
    if (!risks.car || !risks.tires) return out;
    // Every fit, not just the shown drives, so filtering keeps each card's tips (and its memoized render).
    for (const fit of fits) {
      out.set(fit.driveId, adaptTips(fit.tips, fit.driveId, stale ? undefined : risks.byDrive.get(fit.driveId)?.timeline[0], risks.car, risks.tires));
    }
    return out;
  }, [fits, risks, stale]);

  return {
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
  };
}
