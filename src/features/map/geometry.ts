/** Pure helpers for drawing routes on the map (WORKSTREAM B). */
import { indexAtDistance, pointAtDistance } from '../../shared/geo';
import type { CueKind, DrivingCue, LatLng, RouteCandidate, RoutePoint, TrafficControl } from '../../shared/types';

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

/**
 * Snaps view bounds outward to a grid proportional to the view size (a power-of-two number of degrees, about a
 * quarter of the view), so small pans give the SAME bounds. That lets the cue/control subset (and everything
 * memoized on it) survive a pan instead of changing on every `moveend`. The result always contains the input.
 */
export function quantizeBounds(b: Bounds): Bounds {
  const step = (span: number) => {
    const s = span / 4;
    return Number.isFinite(s) && s > 0 ? 2 ** Math.round(Math.log2(s)) : 0;
  };
  const latStep = step(b.north - b.south);
  const lngStep = step(b.east - b.west);
  if (!latStep || !lngStep) return b;
  return {
    south: Math.floor(b.south / latStep) * latStep,
    north: Math.ceil(b.north / latStep) * latStep,
    west: Math.floor(b.west / lngStep) * lngStep,
    east: Math.ceil(b.east / lngStep) * lngStep,
  };
}

export const sameBounds = (a?: Bounds, b?: Bounds): boolean =>
  a === b || (Boolean(a && b) && a!.south === b!.south && a!.north === b!.north && a!.west === b!.west && a!.east === b!.east);

/** Thins a polyline for drawing: keeps at most `max` points, always first/last. */
export function thinForDisplay<T extends LatLng>(points: readonly T[], max = 4000): T[] {
  if (points.length <= max) return points as T[];
  const step = points.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(points[Math.floor(i * step)]);
  out.push(points[points.length - 1]);
  return out;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

/** Distance in pixels from `p` to the segment `a`–`b`. */
export function segmentDistancePx(p: ScreenPoint, a: ScreenPoint, b: ScreenPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * The line nearest a screen point, if one passes within `maxPx` of it (a tap that just missed a thin route line).
 * `project` maps a lat/lng to screen pixels. `near`, a lat/lng box around the point at least `maxPx` wide on every side,
 * skips segments that cannot come close without projecting them.
 */
export function nearestLineAt<K>(
  p: ScreenPoint,
  lines: readonly { key: K; points: readonly LatLng[] }[],
  maxPx: number,
  project: (q: LatLng) => ScreenPoint,
  near?: Bounds,
): { key: K; distancePx: number } | undefined {
  let best: { key: K; distancePx: number } | undefined;
  for (const { key, points } of lines) {
    let prev: ScreenPoint | undefined;
    let prevLL: LatLng | undefined;
    for (const q of points) {
      if (!isFiniteLatLng(q)) {
        prev = prevLL = undefined;
        continue;
      }
      const skip =
        near &&
        prevLL &&
        ((q.lat < near.south && prevLL.lat < near.south) ||
          (q.lat > near.north && prevLL.lat > near.north) ||
          (q.lng < near.west && prevLL.lng < near.west) ||
          (q.lng > near.east && prevLL.lng > near.east));
      // A skipped segment still needs its end projected for the next one, unless that one is skipped too.
      const cur = skip ? undefined : project(q);
      if (cur) {
        const from = prev ?? (prevLL ? project(prevLL) : undefined);
        const d = from ? segmentDistancePx(p, from, cur) : Math.hypot(p.x - cur.x, p.y - cur.y);
        if (d <= maxPx && (!best || d < best.distancePx)) best = { key, distancePx: d };
      }
      prev = cur;
      prevLL = q;
    }
  }
  return best;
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
  /** Always shown when present (e.g. the control whose popup is open), so a pan never drops it. */
  keep?: (c: TrafficControl) => boolean,
): TrafficControl[] {
  return selectAlongRoute(controls, zoom, bounds, maxOverview, maxZoomed, (c) => c.distanceM, (c) => CONTROL_PRIORITY[c.kind], keep);
}

const CUE_PRIORITY: Record<CueKind, number> = {
  stop: 3,
  traffic: 3,
  fun: 2,
  brake: 2,
  coast: 2,
  'hill-climb': 1,
  'hill-descent': 1,
  accelerate: 1,
  info: 1,
  cruise: 0,
};

/**
 * Same thinning for cue markers (a long route can have thousands of cues; each marker is
 * a DOM subtree). The active cue is always kept.
 */
export function selectCuesForDisplay(
  cues: readonly DrivingCue[] | undefined,
  zoom: number,
  bounds?: Bounds,
  activeCueId?: string,
  maxOverview = 60,
  maxZoomed = 120,
): DrivingCue[] {
  return selectAlongRoute(
    cues,
    zoom,
    bounds,
    maxOverview,
    maxZoomed,
    (c) => c.atDistanceM,
    (c) => CUE_PRIORITY[c.kind] ?? 0,
    activeCueId ? (c) => c.id === activeCueId : undefined,
  );
}

function selectAlongRoute<T extends LatLng>(
  items: readonly T[] | undefined,
  zoom: number,
  bounds: Bounds | undefined,
  maxOverview: number,
  maxZoomed: number,
  dist: (t: T) => number,
  priority: (t: T) => number,
  keep?: (t: T) => boolean,
): T[] {
  if (!items || items.length === 0) return [];
  // A marker needs a place on the map and on the route: one null distance must not collapse the thinning buckets.
  const valid = items.filter((t) => isFiniteLatLng(t) && Number.isFinite(dist(t)));
  if (valid.length <= maxOverview) return valid;

  let out: T[];
  if (zoom >= 13 && bounds) {
    const inView = valid.filter((c) => c.lat >= bounds.south && c.lat <= bounds.north && c.lng >= bounds.west && c.lng <= bounds.east);
    out = inView.length <= maxZoomed ? inView : thinEvenly(inView, maxZoomed);
  } else {
    out = thinBySpacing(valid, maxOverview, dist, priority);
  }
  if (keep) {
    const kept = valid.filter((c) => keep(c) && !out.includes(c));
    if (kept.length) out = [...out, ...kept].sort((a, b) => dist(a) - dist(b));
  }
  return out;
}

function thinEvenly<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return items as T[];
  const out: T[] = [];
  const step = (items.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(items[Math.round(i * step)]);
  return out;
}

function thinBySpacing<T>(items: readonly T[], max: number, dist: (t: T) => number, priority: (t: T) => number): T[] {
  const finite = items.filter((t) => Number.isFinite(dist(t)));
  if (finite.length <= max) return finite;
  // Range from min/max, not first/last: the list may be unsorted, and a non-finite end would make every bucket NaN.
  let d0 = Infinity;
  let d1 = -Infinity;
  for (const t of finite) {
    const d = dist(t);
    if (d < d0) d0 = d;
    if (d > d1) d1 = d;
  }
  const totalDist = Math.max(1, d1 - d0);
  const bucketSize = totalDist / max;
  const buckets = new Map<number, T>();
  for (const c of finite) {
    const idx = Math.min(max - 1, Math.floor((dist(c) - d0) / bucketSize));
    const prev = buckets.get(idx);
    if (!prev || priority(c) > priority(prev)) {
      buckets.set(idx, c);
    }
  }
  return [...buckets.values()].sort((a, b) => dist(a) - dist(b));
}

/**
 * React key for a control marker that does not depend on which subset is on screen
 * (an index-based key remounts every marker, and closes its popup, on each pan/zoom).
 */
export function controlMarkerKey(routeId: string, c: Pick<TrafficControl, 'kind' | 'lat' | 'lng' | 'distanceM'>): string {
  return `${routeId}|${c.kind}|${c.lat.toFixed(6)},${c.lng.toFixed(6)}|${Math.round(c.distanceM)}`;
}

/**
 * Keys for cues that survive a re-plan. Cue ids carry a running sequence number, so one
 * added or removed cue renumbers every later one; kind + position does not.
 */
export function stableCueKeys(cues: readonly Pick<DrivingCue, 'kind' | 'atDistanceM'>[]): string[] {
  const seen = new Map<string, number>();
  return cues.map((c) => {
    const base = `${c.kind}@${Math.round(c.atDistanceM)}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
}

/** Names the road a route takes: the same after a traffic refresh or a light edit, another one for another trip. */
export function roadKey(route: Pick<RouteCandidate, 'lengthM' | 'points'>): string {
  const at = (p?: LatLng) => (p ? `${p.lat.toFixed(4)},${p.lng.toFixed(4)}` : '');
  const { points } = route;
  // Not the id: providers hand out a new one for the same road on every request.
  return `${Math.round(route.lengthM)}|${at(points[0])}|${at(points[points.length >> 1])}|${at(points[points.length - 1])}`;
}
