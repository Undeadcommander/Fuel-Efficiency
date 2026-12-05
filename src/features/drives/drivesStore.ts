/** Local (non-persisted) state of the Spirited drives finder (WORKSTREAM D). Survives leaving and returning to the step. */
import { create } from 'zustand';
import { api, ApiRequestError } from '../../api/client';
import { DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { milesToMeters } from '../../shared/units';
import type { DriveDiscoveryResponse, DrivingStyle, LatLng, VehicleProfile } from '../../shared/types';

export interface DriveCenter extends LatLng {
  label: string;
}

export type DriveSearchStatus = 'idle' | 'loading' | 'ready' | 'error';

export const DEFAULT_RADIUS_MI: number = DRIVE_RADIUS_PRESETS_MI[1];

interface DrivesState {
  center?: DriveCenter;
  radiusMi: number;
  avoidUnpaved: boolean;
  status: DriveSearchStatus;
  response?: DriveDiscoveryResponse;
  error?: string;
  errorCode?: string;
  selectedDriveId?: string;
  setCenter: (center: DriveCenter | undefined) => void;
  setRadiusMi: (mi: number) => void;
  setAvoidUnpaved: (on: boolean) => void;
  select: (driveId: string | undefined) => void;
  /** Runs one search for the current area; a search already in flight is aborted first. */
  search: (vehicle: VehicleProfile, style: DrivingStyle) => Promise<void>;
  cancel: () => void;
  reset: () => void;
}

let inflight: AbortController | undefined;

const initial = {
  center: undefined,
  radiusMi: DEFAULT_RADIUS_MI,
  avoidUnpaved: true,
  status: 'idle' as DriveSearchStatus,
  response: undefined,
  error: undefined,
  errorCode: undefined,
  selectedDriveId: undefined,
};

export const useDrivesStore = create<DrivesState>()((set, get) => ({
  ...initial,
  setCenter: (center) => set({ center }),
  setRadiusMi: (radiusMi) => set({ radiusMi }),
  setAvoidUnpaved: (avoidUnpaved) => set({ avoidUnpaved }),
  select: (selectedDriveId) => set({ selectedDriveId }),

  search: async (vehicle, style) => {
    const { center, radiusMi, avoidUnpaved } = get();
    if (!center) return;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    set({ status: 'loading', error: undefined, errorCode: undefined });
    try {
      const response = await api.discoverDrives(
        {
          area: { lat: center.lat, lng: center.lng, radiusM: milesToMeters(radiusMi), label: center.label },
          vehicle,
          style,
          avoidUnpaved,
        },
        controller.signal,
      );
      if (inflight !== controller) return;
      inflight = undefined;
      set({ status: 'ready', response, error: undefined, errorCode: undefined, selectedDriveId: undefined });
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
