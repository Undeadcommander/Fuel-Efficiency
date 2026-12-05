/** Small geodesy helpers shared by routing and plan engines. PARENT-OWNED. */
import type { DriveArea, GeoBounds, LatLng, RoutePoint } from './types';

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

// ---------------------------------------------------------------------------
// Lat/lng boxes (drag-to-draw drive areas)
// ---------------------------------------------------------------------------

/** The box spanned by two corners, in any order. */
export function boundsFromCorners(a: LatLng, b: LatLng): GeoBounds {
  return { south: Math.min(a.lat, b.lat), north: Math.max(a.lat, b.lat), west: Math.min(a.lng, b.lng), east: Math.max(a.lng, b.lng) };
}

export function isValidBounds(b: unknown): b is GeoBounds {
  if (!b || typeof b !== 'object') return false;
  const { south, west, north, east } = b as Record<string, unknown>;
  const nums = [south, west, north, east];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return false;
  const g = b as GeoBounds;
  return g.south >= -90 && g.north <= 90 && g.west >= -180 && g.east <= 180 && g.south < g.north && g.west < g.east;
}

export function boundsCenter(b: GeoBounds): LatLng {
  return { lat: (b.south + b.north) / 2, lng: (b.west + b.east) / 2 };
}

/** Half the box diagonal, meters (the radius of the circle through its corners). */
export function boundsHalfDiagonalM(b: GeoBounds): number {
  return haversineM({ lat: b.south, lng: b.west }, { lat: b.north, lng: b.east }) / 2;
}

/** Inside the box, optionally grown on every side by `padFraction` of its height/width. */
export function inBounds(p: LatLng, b: GeoBounds, padFraction = 0): boolean {
  const padLat = (b.north - b.south) * padFraction;
  const padLng = (b.east - b.west) * padFraction;
  return p.lat >= b.south - padLat && p.lat <= b.north + padLat && p.lng >= b.west - padLng && p.lng <= b.east + padLng;
}

/** Box of half-diagonal `radiusM` around a center with the given width:height aspect (meters). */
function boxAround(center: LatLng, widthM: number, heightM: number): GeoBounds {
  const dLat = toDeg(heightM / 2 / R);
  const dLng = toDeg(widthM / 2 / (R * Math.max(0.01, Math.cos(toRad(center.lat)))));
  const clamp = (x: number, lim: number) => Math.min(lim, Math.max(-lim, x));
  return { south: clamp(center.lat - dLat, 90), north: clamp(center.lat + dLat, 90), west: clamp(center.lng - dLng, 180), east: clamp(center.lng + dLng, 180) };
}

/** Boxes thinner than this (short side : long side) are widened so loops have room to turn around. */
const MIN_BOX_ASPECT = 0.25;

/**
 * The drive area for a drawn box: scaled about its center so its half-diagonal fits `limits` (meters), a sliver
 * widened to at least MIN_BOX_ASPECT, then center = box center and radiusM = half-diagonal. Shared by the client
 * (to show the box that will really be searched) and the server (which never trusts the client's numbers).
 */
export function driveAreaFromBounds(raw: GeoBounds, limits: { min: number; max: number }, label?: string): DriveArea {
  const center = boundsCenter(raw);
  const cosLat = Math.max(0.01, Math.cos(toRad(center.lat)));
  let w = toRad(raw.east - raw.west) * R * cosLat;
  let h = toRad(raw.north - raw.south) * R;
  if (w < h * MIN_BOX_ASPECT) w = h * MIN_BOX_ASPECT;
  if (h < w * MIN_BOX_ASPECT) h = w * MIN_BOX_ASPECT;
  const half = Math.hypot(w, h) / 2;
  const target = Math.min(limits.max, Math.max(limits.min, half));
  const k = half > 0 ? target / half : 1;
  const bounds = boxAround(center, w * k, h * k);
  return { ...center, radiusM: target, ...(label ? { label } : {}), bounds };
}

/**
 * Where loops in a drawn-box area start: the box center when `inside(center)` (inside the US), else the point of a
 * 5 x 5 grid over the box nearest the center that is (a box over the coast or a border). Undefined when none is.
 * Shared so the client shows the same start the server searches from.
 */
export function boxAreaStart(area: DriveArea, inside: (p: LatLng) => boolean): DriveArea | undefined {
  if (inside(area)) return area;
  const b = area.bounds;
  if (!b) return undefined;
  // Interior points first (loops need room on every side), the box edge only as a last resort.
  const interior: LatLng[] = [];
  const edge: LatLng[] = [];
  for (let i = 0; i <= 4; i++) {
    for (let j = 0; j <= 4; j++) {
      const p = { lat: b.south + ((b.north - b.south) * i) / 4, lng: b.west + ((b.east - b.west) * j) / 4 };
      (i === 0 || i === 4 || j === 0 || j === 4 ? edge : interior).push(p);
    }
  }
  const nearest = (ps: LatLng[]) => ps.filter(inside).sort((p, q) => haversineM(area, p) - haversineM(area, q))[0];
  const start = nearest(interior) ?? nearest(edge);
  return start ? { ...area, lat: start.lat, lng: start.lng } : undefined;
}
