/** Small UI store local to the route planner (WORKSTREAM B). Survives step changes, not reloads. */
import { create } from 'zustand';
import type { LatLng } from '../../shared/types';

export interface GpxMeta {
  name?: string;
  /** Points in the file before simplification. */
  rawPointCount: number;
  /** Points kept after simplification (what the server receives). */
  keptPointCount: number;
  source: 'track' | 'route' | 'waypoints';
  fileName: string;
  /** The exact points handed to the store as fixedPath; the details only apply while the store still holds this path. */
  path?: LatLng[];
}

interface PlannerUiState {
  gpx?: GpxMeta;
  /** "Depart at" mode is on even before a valid time is entered. */
  departMode: 'now' | 'at';
  setGpx: (gpx: GpxMeta | undefined) => void;
  setDepartMode: (mode: 'now' | 'at') => void;
}

export const usePlannerUi = create<PlannerUiState>()((set) => ({
  departMode: 'now',
  setGpx: (gpx) => set({ gpx }),
  setDepartMode: (departMode) => set({ departMode }),
}));
