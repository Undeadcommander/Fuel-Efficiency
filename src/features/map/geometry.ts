/** Pure helpers for drawing routes on the map (WORKSTREAM B). */
import { indexAtDistance, pointAtDistance } from '../../shared/geo';
import type { LatLng, RouteCandidate, RoutePoint, TrafficControl } from '../../shared/types';

export const isFiniteLatLng = (p: Partial<LatLng> | undefined): p is LatLng =>
  Boolean(p && Number.isFinite(p.lat) && Number.isFinite(p.lng));

/** The part of a route between two distances, with interpolated end points. */
export function sliceRoute(points: readonly RoutePoint[], startM: number, endM: number): LatLng[] {
  if (points.length < 2 || !(endM > startM)) return [];
  const pts = points as RoutePoint[];
  const a = pointAtDistance(pts, startM);
  const b = pointAtDistance(pts, endM);
  const out: LatLng[] = [{ lat: a.lat, lng: a.lng }];
  const i0 = indexAtDistance(pts, startM) + 1;
  const i1 = indexAtDistance(pts, endM);
  for (let i = i0; i <= i1; i++) out.push({ lat: pts[i].lat, lng: pts[i].lng });
  out.push({ lat: b.lat, lng: b.lng });
  return out;
}

export interface Bounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

/** Bounding box of every route point (or, with no routes, every placed waypoint). */
export function boundsOf(routes: readonly RouteCandidate[], extra: readonly LatLng[] = []): Bounds | undefined {
  let south = Infinity;
  let west = Infinity;
  let north = -Infinity;
  let east = -Infinity;
  const add = (p: LatLng) => {
    if (!isFiniteLatLng(p)) return;
    south = Math.min(south, p.lat);
    north = Math.max(north, p.lat);
    west = Math.min(west, p.lng);
    east = Math.max(east, p.lng);
  };
  for (const r of routes) for (const p of r.points) add(p);
  for (const p of extra) add(p);
  return Number.isFinite(south) ? { south, west, north, east } : undefined;
}

/** Thins a polyline for drawing: keeps at most `max` points, always first/last. */
export function thinForDisplay<T extends LatLng>(points: readonly T[], max = 4000): T[] {
  if (points.length <= max) return points as T[];
  const step = points.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(points[Math.floor(i * step)]);
  out.push(points[points.length - 1]);
  return out;
}

const CONTROL_PRIORITY: Record<TrafficControl['kind'], number> = {
  signal: 3,
  'all-way-stop': 2,
  'stop-sign': 2,
  'pedestrian-signal': 1,
  yield: 0,
};

/**
 * Keeps traffic-control markers sane on long routes:
 * - Small routes (<= maxOverview): returns all finite controls.
 * - Zoomed in (zoom >= 13) with viewport bounds: keeps controls in view, capped at maxZoomed.
 * - Overview zoom: thins evenly along the route to at most maxOverview, preferring signals/stops.
 */
export function selectControlsForDisplay(
  controls: readonly TrafficControl[] | undefined,
  zoom: number,
  bounds?: Bounds,
  maxOverview = 40,
  maxZoomed = 80,
): TrafficControl[] {
  if (!controls || controls.length === 0) return [];
  const valid = controls.filter(isFiniteLatLng);
  if (valid.length <= maxOverview) return valid;

  if (zoom >= 13 && bounds) {
    const inView = valid.filter(
      (c) => c.lat >= bounds.south && c.lat <= bounds.north && c.lng >= bounds.west && c.lng <= bounds.east,
    );
    if (inView.length <= maxZoomed) return inView;
    return thinEvenly(inView, maxZoomed);
  }

  return thinBySpacing(valid, maxOverview);
}

function thinEvenly(items: readonly TrafficControl[], max: number): TrafficControl[] {
  if (items.length <= max) return items as TrafficControl[];
  const out: TrafficControl[] = [];
  const step = (items.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(items[Math.round(i * step)]);
  return out;
}

function thinBySpacing(items: readonly TrafficControl[], max: number): TrafficControl[] {
  if (items.length <= max) return items as TrafficControl[];
  const totalDist = Math.max(1, items[items.length - 1].distanceM - items[0].distanceM);
  const bucketSize = totalDist / max;
  const buckets = new Map<number, TrafficControl>();
  for (const c of items) {
    const idx = Math.min(max - 1, Math.floor((c.distanceM - items[0].distanceM) / bucketSize));
    const prev = buckets.get(idx);
    if (!prev || CONTROL_PRIORITY[c.kind] > CONTROL_PRIORITY[prev.kind]) {
      buckets.set(idx, c);
    }
  }
  return [...buckets.values()].sort((a, b) => a.distanceM - b.distanceM);
}
