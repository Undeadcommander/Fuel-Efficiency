/** Local (non-persisted) state of the Spirited drives finder (WORKSTREAM D). Survives leaving and returning to the step. */
import { create } from 'zustand';
import { api, ApiRequestError } from '../../api/client';
import { DRIVE_RADIUS_LIMITS_M, DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { boxAreaStart, driveAreaFromBounds } from '../../shared/geo';
import { usePreferencesStore } from './preferencesStore';
import { isInUnitedStates } from '../../shared/usBoundary';
import { milesToMeters } from '../../shared/units';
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
  setRadiusMi: (mi: number) => void;
  setAvoidUnpaved: (on: boolean) => void;
  setStartAtCenter: (on: boolean) => void;
  select: (driveId: string | undefined) => void;
  /** Runs one search for the current area; a search already in flight is aborted first. */
  search: (vehicle: VehicleProfile, style: DrivingStyle) => Promise<void>;
  /** Retries or fetches the missing complementary variant for the current settled search. */
  retryPrefetch: (vehicle: VehicleProfile, style: DrivingStyle) => Promise<void>;
  /** Aborts any in-flight background prefetch without touching the primary search. */
  abortPrefetch: () => void;
  cancel: () => void;
  reset: () => void;
}

let inflight: AbortController | undefined;
let bgInflight: AbortController | undefined;
let searchGen = 0;

function abortBg(): void {
  bgInflight?.abort();
  bgInflight = undefined;
}

const idlePrefetchIfLoading = (s: DrivesState) =>
  s.prefetchStatus === 'loading' ? { prefetchStatus: 'idle' as const, prefetchTarget: undefined } : {};

async function runPrefetch(
  targetVariant: PopulatedVariant,
  req: DriveDiscoveryRequest,
  gen: number,
  priority: 'foreground' | 'background',
  set: (partial: Partial<DrivesState> | ((s: DrivesState) => Partial<DrivesState>)) => void,
  get: () => DrivesState,
): Promise<void> {
  abortBg();
  const bgController = new AbortController();
  bgInflight = bgController;
  set({ prefetchStatus: 'loading', prefetchTarget: targetVariant, prefetchError: undefined, prefetchCancelled: false });
  try {
    const bgResponse =
      priority === 'background'
        ? await api.discoverDrives(req, bgController.signal, { priority: 'background' })
        : await api.discoverDrives(req, bgController.signal);
    if (bgInflight !== bgController || gen !== searchGen) return;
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
    if (areaChanged) abortBg();
    set((s) => ({
      center,
      bounds: undefined,
      drawnRadiusM: undefined,
      drawing: false,
      ...(areaChanged ? idlePrefetchIfLoading(s) : {}),
    }));
  },
  startDrawing: () => set({ drawing: true }),
  cancelDrawing: () => set({ drawing: false }),
  setDrawnBounds: (raw) => {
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
  },
  clearBounds: () => {
    abortBg();
    set((s) => ({ bounds: undefined, drawnRadiusM: undefined, ...idlePrefetchIfLoading(s) }));
  },
  setRadiusMi: (radiusMi) => {
    abortBg();
    set((s) => ({ radiusMi, ...idlePrefetchIfLoading(s) }));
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

  search: async (vehicle, style) => {
    const { center, bounds, drawnRadiusM, radiusMi, avoidUnpaved, startAtCenter } = get();
    if (!center) return;
    const primaryAvoidPopulated = !usePreferencesStore.getState().prefs.allowPopulated;
    const primaryVariant = variantForAllowPopulated(!primaryAvoidPopulated);
    const reqStartAtCenter = bounds ? false : startAtCenter;
    inflight?.abort();
    inflight = undefined;
    abortBg();
    const gen = ++searchGen;
    const controller = new AbortController();
    inflight = controller;
    set({
      status: 'loading',
      drawing: false,
      error: undefined,
      errorCode: undefined,
      prefetchStatus: 'idle',
      prefetchTarget: undefined,
      prefetchError: undefined,
      prefetchCancelled: false,
    });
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
    try {
      const response = await api.discoverDrives(primaryReq, controller.signal);
      if (inflight !== controller || gen !== searchGen) return;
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
      void runPrefetch(
        otherVariant,
        {
          area: settledArea,
          vehicle,
          style,
          avoidUnpaved,
          avoidPopulated: otherAvoidPopulated,
          startAtCenter: reqStartAtCenter,
        },
        gen,
        activeVariantNow === otherVariant ? 'foreground' : 'background',
        set,
        get,
      );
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
    await runPrefetch(
      targetVariant,
      {
        area: state.response.area,
        vehicle,
        style,
        avoidUnpaved,
        avoidPopulated,
        startAtCenter,
      },
      searchGen,
      'foreground',
      set,
      get,
    );
  },

  abortPrefetch: () => {
    abortBg();
    set((s) => idlePrefetchIfLoading(s));
  },

  cancel: () => {
    if (!inflight && !bgInflight) return;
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
    set({ ...initial });
  },
}));
