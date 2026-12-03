/** Small geodesy helpers shared by routing and plan engines. PARENT-OWNED. */
import type { LatLng, RoutePoint } from './types';

const R = 6371008.8; // mean Earth radius, m
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing a -> b in degrees, 0 = north, clockwise. */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const y = Math.sin(toRad(b.lng - a.lng)) * Math.cos(toRad(b.lat));
  const x =
    Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) -
    Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lng - a.lng));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Point reached by travelling `distanceM` from `p` on `bearing` degrees. */
export function destination(p: LatLng, bearing: number, distanceM: number): LatLng {
  const d = distanceM / R;
  const b = toRad(bearing);
  const lat1 = toRad(p.lat);
  const lng1 = toRad(p.lng);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
  const lng2 = lng1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: toDeg(lat2), lng: ((toDeg(lng2) + 540) % 360) - 180 };
}

/** Adds cumulative `distanceM` to raw coordinates. */
export function withCumulativeDistance(coords: Array<LatLng & { elevationM?: number }>): RoutePoint[] {
  let total = 0;
  return coords.map((c, i) => {
    if (i > 0) total += haversineM(coords[i - 1], c);
    return { lat: c.lat, lng: c.lng, distanceM: total, ...(c.elevationM !== undefined ? { elevationM: c.elevationM } : {}) };
  });
}

/** Index of the last point whose distanceM <= d (binary search). */
export function indexAtDistance(points: RoutePoint[], d: number): number {
  let lo = 0;
  let hi = points.length - 1;
  if (d <= points[0].distanceM) return 0;
  if (d >= points[hi].distanceM) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].distanceM <= d) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Interpolated position (and elevation) at distance `d` along the route. */
export function pointAtDistance(points: RoutePoint[], d: number): RoutePoint {
  const i = indexAtDistance(points, d);
  const a = points[i];
  const b = points[Math.min(i + 1, points.length - 1)];
  const span = b.distanceM - a.distanceM;
  const t = span > 0 ? Math.min(1, Math.max(0, (d - a.distanceM) / span)) : 0;
  const elev =
    a.elevationM !== undefined && b.elevationM !== undefined ? a.elevationM + (b.elevationM - a.elevationM) * t : a.elevationM;
  return {
    lat: a.lat + (b.lat - a.lat) * t,
    lng: a.lng + (b.lng - a.lng) * t,
    distanceM: d,
    ...(elev !== undefined ? { elevationM: elev } : {}),
  };
}
