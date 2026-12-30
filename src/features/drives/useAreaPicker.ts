/**
 * Search-area picking, location gating, map-tap undo, staleness tracking, and variant prefetch retry for SpiritedDrives.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { milesToMeters } from '../../shared/units';
import { isInUnitedStates } from '../../shared/usBoundary';
import type {
  DriveDiscoveryResponse,
  DrivingStyle,
  GeoBounds,
  LatLng,
  VehicleProfile,
  Waypoint,
} from '../../shared/types';
import { unasked } from '../map/mapDrawn';
import { reverseGeocode } from '../route/geocodeApi';
import { useLocationGate } from '../route/useLocationGate';
import {
  useDrivesStore,
  type DriveAreaSnapshot,
  type DriveCenter,
  type DriveSearchStatus,
  type PrefetchStatus,
} from './drivesStore';

const sameBounds = (a?: GeoBounds, b?: GeoBounds) =>
  !a || !b
    ? !a === !b
    : Math.abs(a.south - b.south) < 1e-4 && Math.abs(a.north - b.north) < 1e-4 && Math.abs(a.west - b.west) < 1e-4 && Math.abs(a.east - b.east) < 1e-4;

interface UseAreaPickerOptions {
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  baseResponse?: DriveDiscoveryResponse;
  activeResponse?: DriveDiscoveryResponse;
  status: DriveSearchStatus;
  loading: boolean;
  center?: DriveCenter;
  bounds?: GeoBounds;
  drawnRadiusM?: number;
  drawing: boolean;
  radiusMi: number;
  avoidUnpaved: boolean;
  startAtCenter: boolean;
  searchedStartAtCenter?: boolean;
  searchedAvoidUnpaved?: boolean;
  prefetchStatus: PrefetchStatus;
  prefetchCancelled: boolean;
  setCenter: (center: DriveCenter | undefined) => void;
  setDrawnBounds: (bounds: GeoBounds) => void;
  restoreArea: (snapshot: DriveAreaSnapshot) => void;
  search: (vehicle: VehicleProfile, style: DrivingStyle) => Promise<void>;
  retryPrefetch: (vehicle: VehicleProfile, style: DrivingStyle) => Promise<void>;
}

export function useAreaPicker({
  vehicle,
  style,
  baseResponse,
  activeResponse,
  status,
  loading,
  center,
  bounds,
  drawnRadiusM,
  drawing,
  radiusMi,
  avoidUnpaved,
  startAtCenter,
  searchedStartAtCenter,
  searchedAvoidUnpaved,
  prefetchStatus,
  prefetchCancelled,
  setCenter,
  setDrawnBounds,
  restoreArea,
  search,
  retryPrefetch,
}: UseAreaPickerOptions) {
  const [locating, setLocating] = useState(false);

  const { location, locate } = useLocationGate({
    onAutoLocated: (p) => {
      if (!useDrivesStore.getState().center && isInUnitedStates(p)) unasked(() => setCenter({ ...p, label: 'Current location' }));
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

  const onLocate = useCallback(async () => {
    setLocating(true);
    const p = await locate();
    setLocating(false);
    if (p) placeCenter(p, 'Current location', false);
  }, [locate, placeCenter]);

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

  const hasResults = Boolean(baseResponse);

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

  const outside = center ? !isInUnitedStates(center) : false;
  const canFind = Boolean(center) && !outside;
  const driveOrigin: LatLng | undefined = bounds ? (location.position && isInUnitedStates(location.position) ? location.position : center) : center;

  return {
    locating,
    location,
    onLocate,
    radiusM,
    area,
    stale,
    hasResults,
    drawArea,
    undoArea,
    onMapClick,
    undoMove,
    initialCenter,
    waypoints,
    outside,
    canFind,
    driveOrigin,
  };
}
