/** Pure helpers for drawing routes on the map (WORKSTREAM B). */
import { indexAtDistance, pointAtDistance } from '../../shared/geo';
import type { LatLng, RouteCandidate, RoutePoint } from '../../shared/types';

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
