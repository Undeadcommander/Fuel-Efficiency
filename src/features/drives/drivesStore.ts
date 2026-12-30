/** Local (non-persisted) state of the Spirited drives finder. Survives leaving and returning to the step. */
import { create } from 'zustand';
import { api, ApiRequestError } from '../../api/client';
import { DRIVE_RADIUS_LIMITS_M, DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { boxAreaStart, driveAreaFromBounds } from '../../shared/geo';
import {
  adaptCachedResponse,
  clearDiscoveryCache,
  discoveryCacheKey,
  getCachedDiscovery,
  isCacheableDiscovery,
  putCachedDiscovery,
} from './discoveryCache';
import { askMap, unasked } from '../map/mapDrawn';
import { usePreferencesStore } from './preferencesStore';
import { prefetchAreaWeather } from './conditions/areaWeather';
import { pickSeedsFromTiles } from '../../engine/drives/roadTiles';
import { peekAreaRoadTiles, prefetchAreaRoadTiles } from './roadTilesClient';
import { isInUnitedStates } from '../../shared/usBoundary';
import { metersToMiles, milesToMeters } from '../../shared/units';
import { primeDriveEnergies } from '../../engine/drives/energyWorker/client';
import { bringingBack, onLeave, useAppStore } from '../../state/store';
import { useDrivesUi, type DrivesTab } from './drivesUiStore';
import type { DriveDiscoveryRequest, DriveDiscoveryResponse, DrivingStyle, GeoBounds, LatLng, VehicleProfile } from '../../shared/types';

export interface DriveCenter extends LatLng {
  label: string;
}

export type DriveSearchStatus = 'idle' | 'loading' | 'ready' | 'error';
export type PopulatedVariant = 'all' | 'quiet';
export type PrefetchStatus = 'idle' | 'loading' | 'ready' | 'error';

export const variantForAllowPopulated = (allowPopulated: boolean): PopulatedVariant => (allowPopulated ? 'all' : 'quiet');

export const DRAWN_AREA_LABEL = 'Drawn area';

export const DEFAULT_RADIUS_MI: number = DRIVE_RADIUS_PRESETS_MI[1];

/** The search area as the user set it: what Undo puts back after a map tap moved the center. */
export interface DriveAreaSnapshot {
  center?: DriveCenter;
  bounds?: GeoBounds;
  drawnRadiusM?: number;
}

interface DrivesState {
  center?: DriveCenter;
  /** A box drawn on the map (already resized to the radius limits). When set it replaces center + radius preset. */
  bounds?: GeoBounds;
  /** Half-diagonal of `bounds`, meters (from driveAreaFromBounds); only meaningful while `bounds` is set. */
  drawnRadiusM?: number;
  /** True while the map waits for the user to drag out a box. */
  drawing: boolean;
  radiusMi: number;
  avoidUnpaved: boolean;
  startAtCenter: boolean;
  status: DriveSearchStatus;
  response?: DriveDiscoveryResponse;
  responsesByPopulated: Partial<Record<PopulatedVariant, DriveDiscoveryResponse>>;
  prefetchStatus: PrefetchStatus;
  prefetchTarget?: PopulatedVariant;
  prefetchError?: string;
  /** Suppresses automatic prefetch retry right after an explicit user Cancel until the next search or Retry. */
  prefetchCancelled: boolean;
  error?: string;
  errorCode?: string;
  /** The avoidPopulated value the current `response` was searched with. */
  searchedAvoidPopulated?: boolean;
  /** The startAtCenter value the current `response` was searched with. */
  searchedStartAtCenter?: boolean;
  /** The avoidUnpaved value the current `response` was searched with. */
  searchedAvoidUnpaved?: boolean;
  selectedDriveId?: string;
  /** Sets the center (address, my location, map click). Clears any drawn box and leaves draw mode. */
  setCenter: (center: DriveCenter | undefined) => void;
  startDrawing: () => void;
  cancelDrawing: () => void;
  /** Takes the raw dragged box, stores the adjusted box + its center, and leaves draw mode. */
  setDrawnBounds: (raw: GeoBounds) => void;
  /** Drops the drawn box and returns to center + radius (the center stays). */
  clearBounds: () => void;
  /** Puts back an area read earlier (Undo after a map tap moved the center): center, drawn box and its radius. */
  restoreArea: (area: DriveAreaSnapshot) => void;
  setRadiusMi: (mi: number) => void;
  setAvoidUnpaved: (on: boolean) => void;
  setStartAtCenter: (on: boolean) => void;
  select: (driveId: string | undefined) => void;
  /** Runs one search for the current area; a search already in flight is aborted first. */
  /** `cachedOnly`: does nothing when the answer is not in this tab's cache. */
  search: (vehicle: VehicleProfile, style: DrivingStyle, cachedOnly?: boolean) => Promise<void>;
  /** Retries or fetches the missing complementary variant for the current settled search. */
  retryPrefetch: (vehicle: VehicleProfile, style: DrivingStyle) => Promise<void>;
  /** Aborts any in-flight background prefetch without touching the primary search. */
  abortPrefetch: () => void;
  cancel: () => void;
  reset: () => void;
}

let inflight: AbortController | undefined;
let bgInflight: AbortController | undefined;
let bgTimer: ReturnType<typeof setTimeout> | undefined;
let searchGen = 0;

/** The other variant is prefetched this long after the foreground result rendered, so it never competes with it. */
export const BACKGROUND_PREFETCH_DELAY_MS = 1_500;
let prefetchDelayMs = BACKGROUND_PREFETCH_DELAY_MS;
/** Test hook: shorten (or restore, with no argument) the delay before the background prefetch starts. */
export function setBackgroundPrefetchDelayMs(ms?: number): void {
  prefetchDelayMs = ms ?? BACKGROUND_PREFETCH_DELAY_MS;
}

/** Cancels a scheduled-but-not-started prefetch and aborts a running one. */
function abortBg(): void {
  if (bgTimer !== undefined) clearTimeout(bgTimer);
  bgTimer = undefined;
  bgInflight?.abort();
  bgInflight = undefined;
}

const idlePrefetchIfLoading = (s: DrivesState) =>
  s.prefetchStatus === 'loading' ? { prefetchStatus: 'idle' as const, prefetchTarget: undefined } : {};

/** Cache lookups try each request (settled area first, then the area as the user asked for it). */
const cacheGet = (reqs: readonly DriveDiscoveryRequest[]): DriveDiscoveryResponse | undefined => {
  for (const r of reqs) {
    // After a reload the drives that were on screen come back, however long they had been there.
    const hit = getCachedDiscovery(r, bringingBack.has('drives') ? Infinity : undefined);
    if (hit) return adaptCachedResponse(hit, r);
  }
  return undefined;
};
const cachePut = (reqs: readonly DriveDiscoveryRequest[], response: DriveDiscoveryResponse): void => {
  if (!isCacheableDiscovery(response)) return;
  const seen = new Set<string>();
  for (const r of reqs) {
    const k = discoveryCacheKey(r);
    if (seen.has(k)) continue;
    seen.add(k);
    putCachedDiscovery(r, response);
  }
};

/**
 * Fuel and time for the drives, computed in a Web Worker before they are shown: the first render then finds them
 * cached instead of running the route engine on the main thread (a long freeze on older phones). Never fails;
 * undefined when there is nothing to wait for, so a cached repeat search still renders synchronously.
 */
function primeEnergy(
  response: DriveDiscoveryResponse,
  vehicle: VehicleProfile | undefined,
  style: DrivingStyle | undefined,
): Promise<void> | undefined {
  if (!vehicle || !style || !response.drives.length) return undefined;
  const { prices, signals } = useAppStore.getState();
  return primeDriveEnergies(
    response.drives.map((d) => d.route),
    vehicle,
    style,
    prices,
    signals,
  );
}

async function runPrefetch(
  targetVariant: PopulatedVariant,
  req: DriveDiscoveryRequest,
  gen: number,
  priority: 'foreground' | 'background',
  set: (partial: Partial<DrivesState> | ((s: DrivesState) => Partial<DrivesState>)) => void,
  get: () => DrivesState,
  cacheReqs: readonly DriveDiscoveryRequest[] = [req],
): Promise<void> {
  abortBg();
  const cached = cacheGet(cacheReqs);
  if (cached) {
    const priming = primeEnergy(cached, req.vehicle, req.style);
    if (priming) {
      // Loading while the worker computes, tracked like a fetch: Cancel and a newer prefetch or search supersede it.
      const primeController = new AbortController();
      bgInflight = primeController;
      set({ prefetchStatus: 'loading', prefetchTarget: targetVariant, prefetchError: undefined, prefetchCancelled: false });
      await priming;
      if (bgInflight !== primeController || gen !== searchGen) return;
      bgInflight = undefined;
    }
    set({
      responsesByPopulated: { ...get().responsesByPopulated, [targetVariant]: cached },
      prefetchStatus: 'ready',
      prefetchTarget: undefined,
      prefetchError: undefined,
      prefetchCancelled: false,
    });
    return;
  }
  const bgController = new AbortController();
  bgInflight = bgController;
  set({ prefetchStatus: 'loading', prefetchTarget: targetVariant, prefetchError: undefined, prefetchCancelled: false });
  try {
    const bgResponse =
      priority === 'background'
        ? await api.discoverDrives(req, bgController.signal, { priority: 'background' })
        : await api.discoverDrives(req, bgController.signal);
    if (bgInflight !== bgController || gen !== searchGen) return;
    cachePut(cacheReqs, bgResponse);
    const priming = primeEnergy(bgResponse, req.vehicle, req.style);
    if (priming) {
      await priming;
      if (bgInflight !== bgController || gen !== searchGen) return;
    }
    bgInflight = undefined;
    set({
      responsesByPopulated: { ...get().responsesByPopulated, [targetVariant]: bgResponse },
      prefetchStatus: 'ready',
      prefetchTarget: undefined,
      prefetchError: undefined,
    });
  } catch (err) {
    if (bgInflight !== bgController || gen !== searchGen || bgController.signal.aborted) return;
    bgInflight = undefined;
    const known = err instanceof ApiRequestError;
    set({
      prefetchStatus: 'error',
      prefetchTarget: targetVariant,
      prefetchError: known ? err.message : 'Could not load drives for this preference. Try again.',
    });
  }
}

const initial = {
  center: undefined,
  bounds: undefined,
  drawnRadiusM: undefined,
  drawing: false,
  radiusMi: DEFAULT_RADIUS_MI,
  avoidUnpaved: true,
  startAtCenter: false,
  status: 'idle' as DriveSearchStatus,
  response: undefined,
  responsesByPopulated: {} as Partial<Record<PopulatedVariant, DriveDiscoveryResponse>>,
  prefetchStatus: 'idle' as PrefetchStatus,
  prefetchTarget: undefined,
  prefetchError: undefined,
  prefetchCancelled: false,
  error: undefined,
  errorCode: undefined,
  searchedAvoidPopulated: undefined,
  searchedStartAtCenter: undefined,
  searchedAvoidUnpaved: undefined,
  selectedDriveId: undefined,
};

export const useDrivesStore = create<DrivesState>()((set, get) => ({
  ...initial,
  setCenter: (center) => {
    const prev = get();
    // Label-only updates (from reverse-geocoding the current pin) keep the same search area.
    const areaChanged = prev.bounds !== undefined || prev.center?.lat !== center?.lat || prev.center?.lng !== center?.lng;
    if (areaChanged) {
      askMap();
      abortBg();
    }
    set((s) => ({
      center,
      bounds: undefined,
      drawnRadiusM: undefined,
      drawing: false,
      ...(areaChanged ? idlePrefetchIfLoading(s) : {}),
    }));
    if (areaChanged && center && isInUnitedStates(center)) {
      prefetchAreaRoadTiles({ lat: center.lat, lng: center.lng, radiusM: milesToMeters(get().radiusMi), label: center.label });
    }
  },
  startDrawing: () => set({ drawing: true }),
  cancelDrawing: () => set({ drawing: false }),
  setDrawnBounds: (raw) => {
    askMap();
    abortBg();
    const box = driveAreaFromBounds(raw, DRIVE_RADIUS_LIMITS_M, DRAWN_AREA_LABEL);
    // Loops start where the server will start them (on land for a box over the coast); a box with no US land at all
    // keeps its center, which the UI then flags as outside the US.
    const drawn = boxAreaStart(box, isInUnitedStates) ?? box;
    set((s) => ({
      center: { lat: drawn.lat, lng: drawn.lng, label: DRAWN_AREA_LABEL },
      bounds: drawn.bounds,
      drawnRadiusM: drawn.radiusM,
      drawing: false,
      ...idlePrefetchIfLoading(s),
    }));
    if (isInUnitedStates(drawn)) prefetchAreaRoadTiles(drawn);
  },
  clearBounds: () => {
    askMap();
    abortBg();
    set((s) => ({ bounds: undefined, drawnRadiusM: undefined, ...idlePrefetchIfLoading(s) }));
  },
  restoreArea: ({ center, bounds, drawnRadiusM }) => {
    askMap();
    abortBg();
    set((s) => ({ center, bounds, drawnRadiusM: bounds ? drawnRadiusM : undefined, drawing: false, ...idlePrefetchIfLoading(s) }));
  },
  setRadiusMi: (radiusMi) => {
    askMap();
    abortBg();
    set((s) => ({ radiusMi, ...idlePrefetchIfLoading(s) }));
    const c = get().center;
    if (c && !get().bounds && isInUnitedStates(c)) {
      prefetchAreaRoadTiles({ lat: c.lat, lng: c.lng, radiusM: milesToMeters(radiusMi), label: c.label });
    }
  },
  setAvoidUnpaved: (avoidUnpaved) => {
    abortBg();
    set((s) => ({ avoidUnpaved, ...idlePrefetchIfLoading(s) }));
  },
  setStartAtCenter: (startAtCenter) => {
    abortBg();
    set((s) => ({ startAtCenter, ...idlePrefetchIfLoading(s) }));
  },
  select: (selectedDriveId) => set({ selectedDriveId }),

  search: async (vehicle, style, cachedOnly) => {
    const { center, bounds, drawnRadiusM, radiusMi, avoidUnpaved, startAtCenter } = get();
    if (!center) return;
    askMap();
    const primaryAvoidPopulated = !usePreferencesStore.getState().prefs.allowPopulated;
    const primaryVariant = variantForAllowPopulated(!primaryAvoidPopulated);
    const reqStartAtCenter = bounds ? false : startAtCenter;
    inflight?.abort();
    inflight = undefined;
    abortBg();
    const gen = ++searchGen;
    const controller = new AbortController();
    inflight = controller;
    const primaryReq: DriveDiscoveryRequest = {
      area:
        bounds && drawnRadiusM !== undefined
          ? { lat: center.lat, lng: center.lng, radiusM: drawnRadiusM, label: center.label, bounds }
          : { lat: center.lat, lng: center.lng, radiusM: milesToMeters(radiusMi), label: center.label },
      vehicle,
      style,
      avoidUnpaved,
      avoidPopulated: primaryAvoidPopulated,
      startAtCenter: reqStartAtCenter,
    };
    if (cachedOnly && !cacheGet([primaryReq])) return void (inflight = undefined);
    // The area's weather, alerts and road tiles load alongside the search (they don't depend on the drives), so the
    // risk score and scenic stops can show with the results.
    prefetchAreaWeather(primaryReq.area);
    prefetchAreaRoadTiles(primaryReq.area);
    // A repeat of an earlier search renders at once: no loading state, no network call. (Earlier results stay on
    // screen while a new search loads, so a miss never blanks the list either; the view dims them.)
    const cachedPrimary = cacheGet([primaryReq]);
    // A cached answer can still need its fuel estimates (after a reload, or a new style or prices): loading till then.
    const cachedPriming = cachedPrimary ? primeEnergy(cachedPrimary, vehicle, style) : undefined;
    set({
      status: cachedPrimary && !cachedPriming ? 'ready' : 'loading',
      drawing: false,
      error: undefined,
      errorCode: undefined,
      prefetchStatus: 'idle',
      prefetchTarget: undefined,
      prefetchError: undefined,
      prefetchCancelled: false,
    });
    try {
      let reqWithSeeds = primaryReq;
      if (!cachedPrimary) {
        const seeds = pickSeedsFromTiles(peekAreaRoadTiles(primaryReq.area), primaryReq.area, { avoidUnpaved });
        if (seeds.length) reqWithSeeds = { ...primaryReq, seeds };
      }
      const response = cachedPrimary ?? (await api.discoverDrives(reqWithSeeds, controller.signal));
      if (inflight !== controller || gen !== searchGen) return;
      if (!cachedPrimary) cachePut([{ ...primaryReq, area: response.area ?? primaryReq.area }, primaryReq], response);
      const priming = cachedPrimary ? cachedPriming : primeEnergy(response, vehicle, style);
      if (priming) {
        await priming;
        if (inflight !== controller || gen !== searchGen) return;
      }
      inflight = undefined;
      // A drawn box is the server's to settle: it may move the start onto land (box over the coast) or resize the box.
      // Adopt what was searched so the results are not immediately flagged as stale.
      const searched = response.area;
      const adopt =
        bounds && searched?.bounds && get().bounds === bounds
          ? { center: { lat: searched.lat, lng: searched.lng, label: center.label }, bounds: searched.bounds, drawnRadiusM: searched.radiusM }
          : {};
      set({
        status: 'ready',
        response,
        responsesByPopulated: { [primaryVariant]: response },
        searchedAvoidPopulated: primaryAvoidPopulated,
        searchedStartAtCenter: reqStartAtCenter,
        searchedAvoidUnpaved: avoidUnpaved,
        error: undefined,
        errorCode: undefined,
        selectedDriveId: undefined,
        ...adopt,
      });

      const otherAvoidPopulated = !primaryAvoidPopulated;
      const otherVariant = variantForAllowPopulated(!otherAvoidPopulated);
      const settledArea = response.area ?? primaryReq.area;
      const activeVariantNow = variantForAllowPopulated(usePreferencesStore.getState().prefs.allowPopulated);
      const bgSeeds = pickSeedsFromTiles(peekAreaRoadTiles(settledArea), settledArea, { avoidUnpaved });
      const otherReq = (area: DriveDiscoveryRequest['area']): DriveDiscoveryRequest => ({
        area,
        vehicle,
        style,
        avoidUnpaved,
        avoidPopulated: otherAvoidPopulated,
        startAtCenter: reqStartAtCenter,
        ...(bgSeeds.length ? { seeds: bgSeeds } : {}),
      });
      const otherReqs = [otherReq(settledArea), otherReq(primaryReq.area)];
      if (activeVariantNow === otherVariant) {
        // The user is already looking at the other variant: fetch it now, at foreground priority.
        void runPrefetch(otherVariant, otherReqs[0], gen, 'foreground', set, get, otherReqs);
      } else if (cacheGet(otherReqs)) {
        void runPrefetch(otherVariant, otherReqs[0], gen, 'background', set, get, otherReqs); // cache hit: no network
      } else {
        // Foreground first: the background prefetch starts only after the foreground result has rendered and had a
        // moment to itself, and never while another foreground search is in flight.
        bgTimer = setTimeout(() => {
          bgTimer = undefined;
          const s = get();
          if (gen !== searchGen || inflight || bgInflight || s.responsesByPopulated[otherVariant]) return;
          void runPrefetch(otherVariant, otherReqs[0], gen, 'background', set, get, otherReqs);
        }, prefetchDelayMs);
      }
    } catch (err) {
      if (inflight !== controller || gen !== searchGen) return; // cancelled or superseded
      inflight = undefined;
      const known = err instanceof ApiRequestError;
      set({
        status: 'error',
        error: known ? err.message : 'Could not search for drives. Check your connection and try again.',
        errorCode: known ? err.code : undefined,
      });
    }
  },

  retryPrefetch: async (vehicle, style) => {
    const state = get();
    if (state.status !== 'ready' || !state.response) return;
    const targetVariant = variantForAllowPopulated(usePreferencesStore.getState().prefs.allowPopulated);
    if (state.responsesByPopulated[targetVariant]) return;
    const avoidPopulated = targetVariant === 'quiet';
    const avoidUnpaved = state.searchedAvoidUnpaved ?? state.avoidUnpaved;
    const startAtCenter = state.searchedStartAtCenter ?? (state.bounds ? false : state.startAtCenter);
    const seeds = pickSeedsFromTiles(peekAreaRoadTiles(state.response.area), state.response.area, { avoidUnpaved });
    const req: DriveDiscoveryRequest = {
      area: state.response.area,
      vehicle,
      style,
      avoidUnpaved,
      avoidPopulated,
      startAtCenter,
      ...(seeds.length ? { seeds } : {}),
    };
    await runPrefetch(targetVariant, req, searchGen, 'foreground', set, get);
  },

  abortPrefetch: () => {
    abortBg();
    set((s) => idlePrefetchIfLoading(s));
  },

  cancel: () => {
    if (!inflight && !bgInflight && bgTimer === undefined) return;
    inflight?.abort();
    inflight = undefined;
    abortBg();
    set({
      status: get().response ? 'ready' : 'idle',
      error: undefined,
      errorCode: undefined,
      prefetchStatus: 'idle',
      prefetchTarget: undefined,
      prefetchCancelled: true,
    });
  },

  reset: () => {
    searchGen++;
    inflight?.abort();
    inflight = undefined;
    abortBg();
    clearDiscoveryCache();
    set({ ...initial });
  },
}));

// ---------------------------------------------------------------------------
// Across a reload: the area and what the panel shows. The drives are found again, from this tab's cache.
// ---------------------------------------------------------------------------

const RELOAD_DRIVES_KEY = 'throttle-coach.reload-drives.v1';
const RELOAD_DRIVES_MAX_AGE_MS = 3_600_000;

type AreaForm = Pick<DrivesState, 'center' | 'bounds' | 'drawnRadiusM' | 'radiusMi' | 'avoidUnpaved' | 'startAtCenter'>;

interface ReloadDrives {
  at: number;
  area: AreaForm;
  /** What the drives on screen were searched with, or those on their way. The form may have been changed since. */
  searched?: AreaForm;
  /** The form as it is: may be searched again if the cache has no answer. */
  same: boolean;
  selectedDriveId?: string;
  tab: DrivesTab;
  prefsOpen: boolean;
  areaOpen: boolean;
  pageOpen: boolean;
}

/** Whether both ask for the same drives. */
function sameSearch(a: AreaForm, b: AreaForm): boolean {
  const asked = (f: AreaForm) => [
    ...(f.bounds ? [f.bounds.south, f.bounds.west, f.bounds.north, f.bounds.east] : [f.center?.lat ?? 0, f.center?.lng ?? 0, f.radiusMi]).map((x) => x.toFixed(3)),
    f.avoidUnpaved,
    !f.bounds && f.startAtCenter,
  ].join();
  return asked(a) === asked(b);
}

export function keepDrivesOnLeave(): void {
  const s = useDrivesStore.getState();
  const { center, bounds, drawnRadiusM, radiusMi, avoidUnpaved, startAtCenter } = s;
  const { tab, prefsOpen, areaOpen, pageOpen } = useDrivesUi.getState();
  const area: AreaForm = { center, bounds, drawnRadiusM, radiusMi, avoidUnpaved, startAtCenter };
  const was = s.response?.area;
  const searched: AreaForm | undefined =
    s.status === 'loading'
      ? area
      : was && {
          center: { lat: was.lat, lng: was.lng, label: was.label ?? center?.label ?? '' },
          bounds: was.bounds,
          drawnRadiusM: was.bounds && was.radiusM,
          radiusMi: was.bounds ? radiusMi : metersToMiles(was.radiusM),
          avoidUnpaved: s.searchedAvoidUnpaved ?? avoidUnpaved,
          startAtCenter: s.searchedStartAtCenter ?? startAtCenter,
        };
  const kept: ReloadDrives = {
    at: Date.now(),
    area,
    searched,
    same: Boolean(searched) && sameSearch(searched!, area),
    selectedDriveId: s.selectedDriveId,
    tab,
    prefsOpen,
    areaOpen,
    pageOpen,
  };
  try {
    window.sessionStorage.setItem(RELOAD_DRIVES_KEY, JSON.stringify(kept));
  } catch {
    // Storage blocked or full: "Go for a drive" starts afresh.
  }
}

export function restoreDrivesAfterReload(): void {
  let kept: ReloadDrives | null;
  try {
    kept = JSON.parse(window.sessionStorage.getItem(RELOAD_DRIVES_KEY) ?? 'null') as ReloadDrives | null;
    window.sessionStorage.removeItem(RELOAD_DRIVES_KEY);
  } catch {
    return;
  }
  const age = Date.now() - Number(kept?.at);
  if (!kept?.area || !(age >= 0 && age < RELOAD_DRIVES_MAX_AGE_MS)) return;
  const sound = ({ center, radiusMi }: AreaForm) => !center || [center.lat, center.lng, radiusMi].every(Number.isFinite);
  if (!sound(kept.area)) return;
  useDrivesStore.setState(kept.area);
  useDrivesUi.setState({ tab: kept.tab === 'mine' ? 'mine' : 'nearby', prefsOpen: kept.prefsOpen === true, areaOpen: kept.areaOpen === true, pageOpen: kept.pageOpen === true });
  const { vehicle, style, step } = useAppStore.getState();
  // Only where they are on screen, and from the server only what was asked for: no search the user didn't start.
  if (!kept.searched?.center || !sound(kept.searched) || !vehicle || step !== 'drives') return;
  bringingBack.add('drives');
  useDrivesStore.setState(kept.searched);
  const found = unasked(() => useDrivesStore.getState().search(vehicle, style, !kept.same));
  useDrivesStore.setState(kept.area); // (the search has read what it needs)
  void found
    .then(() => {
      const { response, selectedDriveId } = useDrivesStore.getState();
      if (!selectedDriveId && response?.drives.some((d) => d.id === kept.selectedDriveId)) useDrivesStore.setState({ selectedDriveId: kept.selectedDriveId });
    })
    // Once the screen has them: it takes other new drives for a new search (SpiritedDrives.tsx).
    .finally(() => setTimeout(() => bringingBack.delete('drives')));
}

if (typeof window !== 'undefined') {
  restoreDrivesAfterReload();
  onLeave(keepDrivesOnLeave);
}
