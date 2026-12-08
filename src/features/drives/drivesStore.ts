/** Local (non-persisted) state of the Spirited drives finder (WORKSTREAM D). Survives leaving and returning to the step. */
import { create } from 'zustand';
import { api, ApiRequestError } from '../../api/client';
import { DRIVE_RADIUS_LIMITS_M, DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { boxAreaStart, driveAreaFromBounds } from '../../shared/geo';
import { usePreferencesStore } from './preferencesStore';
import { isInUnitedStates } from '../../shared/usBoundary';
import { milesToMeters } from '../../shared/units';
import type { DriveDiscoveryResponse, DrivingStyle, GeoBounds, LatLng, VehicleProfile } from '../../shared/types';

export interface DriveCenter extends LatLng {
  label: string;
}

export type DriveSearchStatus = 'idle' | 'loading' | 'ready' | 'error';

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
  error?: string;
  errorCode?: string;
  /** The avoidPopulated value the current `response` was searched with. */
  searchedAvoidPopulated?: boolean;
  /** The startAtCenter value the current `response` was searched with. */
  searchedStartAtCenter?: boolean;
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
  cancel: () => void;
  reset: () => void;
}

let inflight: AbortController | undefined;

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
  error: undefined,
  errorCode: undefined,
  searchedAvoidPopulated: undefined,
  searchedStartAtCenter: undefined,
  selectedDriveId: undefined,
};

export const useDrivesStore = create<DrivesState>()((set, get) => ({
  ...initial,
  setCenter: (center) => set({ center, bounds: undefined, drawnRadiusM: undefined, drawing: false }),
  startDrawing: () => set({ drawing: true }),
  cancelDrawing: () => set({ drawing: false }),
  setDrawnBounds: (raw) => {
    const box = driveAreaFromBounds(raw, DRIVE_RADIUS_LIMITS_M, DRAWN_AREA_LABEL);
    // Loops start where the server will start them (on land for a box over the coast); a box with no US land at all
    // keeps its center, which the UI then flags as outside the US.
    const drawn = boxAreaStart(box, isInUnitedStates) ?? box;
    set({
      center: { lat: drawn.lat, lng: drawn.lng, label: DRAWN_AREA_LABEL },
      bounds: drawn.bounds,
      drawnRadiusM: drawn.radiusM,
      drawing: false,
    });
  },
  clearBounds: () => set({ bounds: undefined, drawnRadiusM: undefined }),
  setRadiusMi: (radiusMi) => set({ radiusMi }),
  setAvoidUnpaved: (avoidUnpaved) => set({ avoidUnpaved }),
  setStartAtCenter: (startAtCenter) => set({ startAtCenter }),
  select: (selectedDriveId) => set({ selectedDriveId }),

  search: async (vehicle, style) => {
    const { center, bounds, drawnRadiusM, radiusMi, avoidUnpaved, startAtCenter } = get();
    if (!center) return;
    const avoidPopulated = !usePreferencesStore.getState().prefs.allowPopulated;
    const reqStartAtCenter = bounds ? false : startAtCenter;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    set({ status: 'loading', drawing: false, error: undefined, errorCode: undefined });
    try {
      const response = await api.discoverDrives(
        {
          area:
            bounds && drawnRadiusM !== undefined
              ? { lat: center.lat, lng: center.lng, radiusM: drawnRadiusM, label: center.label, bounds }
              : { lat: center.lat, lng: center.lng, radiusM: milesToMeters(radiusMi), label: center.label },
          vehicle,
          style,
          avoidUnpaved,
          avoidPopulated,
          startAtCenter: reqStartAtCenter,
        },
        controller.signal,
      );
      if (inflight !== controller) return;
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
        searchedAvoidPopulated: avoidPopulated,
        searchedStartAtCenter: reqStartAtCenter,
        error: undefined,
        errorCode: undefined,
        selectedDriveId: undefined,
        ...adopt,
      });
    } catch (err) {
      if (inflight !== controller) return; // cancelled or superseded
      inflight = undefined;
      const known = err instanceof ApiRequestError;
      set({
        status: 'error',
        error: known ? err.message : 'Could not search for drives. Check your connection and try again.',
        errorCode: known ? err.code : undefined,
      });
    }
  },

  cancel: () => {
    if (!inflight) return;
    inflight.abort();
    inflight = undefined;
    set({ status: get().response ? 'ready' : 'idle', error: undefined, errorCode: undefined });
  },

  reset: () => {
    inflight?.abort();
    inflight = undefined;
    set({ ...initial });
  },
}));
