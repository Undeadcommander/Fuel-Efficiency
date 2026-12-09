/**
 * WORKSTREAM C: resamples a RouteCandidate onto a uniform ~20 m grid with
 * everything the speed planner needs per sample (position, elevation, grade,
 * curvature, posted limit, road kind, traffic).
 */
import type { RoadKind, RouteCandidate, TrafficSection } from '../../shared/types';
import { mphToMs } from '../../shared/units';

export const TARGET_SPACING_M = 20;

export const ROAD_KINDS: readonly RoadKind[] = ['motorway', 'urban', 'rural', 'tunnel', 'toll', 'unpaved'];

/** Default limits when the provider has none for a stretch, m/s. */
const DEFAULT_LIMIT_MS: Record<RoadKind, number> = {
  motorway: mphToMs(65),
  toll: mphToMs(65),
  rural: mphToMs(50),
  tunnel: mphToMs(50),
  urban: mphToMs(30),
  unpaved: mphToMs(25),
};

export interface RouteGrid {
  n: number;
  /** Spacing between samples, m. */
  step: number;
  lengthM: number;
  dist: Float64Array;
  lat: Float64Array;
  lng: Float64Array;
  /** NaN when unknown. */
  elev: Float64Array;
  hasElevation: boolean;
  /** Smoothed grade (rise/run). */
  grade: Float64Array;
  /** Smoothed curvature, 1/m (unsigned). */
  curvature: Float64Array;
  /** Posted limit, m/s. */
  limit: Float64Array;
  /** True when the limit came from the provider (not a default). */
  limitKnown: Uint8Array;
  /** Index into ROAD_KINDS: the base kind only (motorway / urban / rural). Overlays are the flags below. */
  kind: Uint8Array;
  /** 1 where a toll section overlays the base road. */
  toll: Uint8Array;
  /** 1 where a tunnel section overlays the base road. */
  tunnel: Uint8Array;
  /** 1 where an unpaved section overlays the base road. */
  unpaved: Uint8Array;
  /** Traffic flow speed, m/s, NaN when free-flowing. */
  trafficSpeed: Float64Array;
  /** Index into route.traffic, -1 when none. */
  trafficIdx: Int16Array;
}

export function severitySpeed(t: TrafficSection, limitMs: number): number {
  if (t.averageSpeedMs !== undefined && Number.isFinite(t.averageSpeedMs) && t.averageSpeedMs > 0) {
    return Math.max(1, Math.min(t.averageSpeedMs, limitMs));
  }
  switch (t.severity) {
    case 'slow':
      return limitMs * 0.65;
    case 'queuing':
      return limitMs * 0.4;
    case 'stationary':
      return 2.5;
    case 'closed':
      return 1;
    case 'roadwork':
      return limitMs * 0.6;
    default:
      return limitMs * 0.6;
  }
}

const DEG = Math.PI / 180;

export function buildGrid(route: RouteCandidate): RouteGrid {
  const pts = route.points;
  const lengthM = Math.max(route.lengthM || 0, pts.length ? pts[pts.length - 1].distanceM : 0, 1);
  const segs = Math.max(2, Math.ceil(lengthM / TARGET_SPACING_M));
  const n = segs + 1;
  const step = lengthM / segs;

  const dist = new Float64Array(n);
  const lat = new Float64Array(n);
  const lng = new Float64Array(n);
  const elev = new Float64Array(n);
  let hasElevation = false;
  for (const p of pts) {
    if (p.elevationM !== undefined && Number.isFinite(p.elevationM)) {
      hasElevation = true;
      break;
    }
  }

  // Interpolate positions & elevation with a moving pointer.
  let j = 0;
  let lastElev = NaN;
  for (let i = 0; i < n; i++) {
    const d = i === n - 1 ? lengthM : i * step;
    dist[i] = d;
    if (pts.length === 0) {
      lat[i] = lng[i] = 0;
      elev[i] = NaN;
      continue;
    }
    while (j < pts.length - 2 && pts[j + 1].distanceM <= d) j++;
    const a = pts[j];
    const b = pts[Math.min(j + 1, pts.length - 1)];
    const span = b.distanceM - a.distanceM;
    const t = span > 0 ? Math.min(1, Math.max(0, (d - a.distanceM) / span)) : 0;
    lat[i] = a.lat + (b.lat - a.lat) * t;
    lng[i] = a.lng + (b.lng - a.lng) * t;
    if (hasElevation) {
      const ea = a.elevationM;
      const eb = b.elevationM;
      let e: number;
      if (ea !== undefined && eb !== undefined) e = ea + (eb - ea) * t;
      else e = ea ?? eb ?? lastElev;
      elev[i] = e;
      if (Number.isFinite(e)) lastElev = e;
    } else elev[i] = NaN;
  }
  if (hasElevation) {
    // Back-fill any leading gaps.
    let first = NaN;
    for (let i = 0; i < n; i++)
      if (Number.isFinite(elev[i])) {
        first = elev[i];
        break;
      }
    for (let i = 0; i < n && !Number.isFinite(elev[i]); i++) elev[i] = first;
  }

  // Grade: smoothed central difference over ~±60 m.
  const grade = new Float64Array(n);
  if (hasElevation) {
    const w = Math.max(1, Math.round(60 / step));
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - w);
      const hi = Math.min(n - 1, i + w);
      const dd = dist[hi] - dist[lo];
      const g = dd > 0 ? (elev[hi] - elev[lo]) / dd : 0;
      grade[i] = Number.isFinite(g) ? Math.max(-0.15, Math.min(0.15, g)) : 0;
    }
  }

  // Road kind, limits & traffic per sample. roadSections = a contiguous base partition (motorway/urban/rural)
  // followed by OVERLAPPING overlays (tunnel/toll/unpaved): the base fills `kind`, each overlay its own flag.
  const isOverlay = (k: RoadKind) => k === 'tunnel' || k === 'toll' || k === 'unpaved';
  const kind = new Uint8Array(n).fill(ROAD_KINDS.indexOf('urban'));
  const base = route.roadSections.filter((s) => !isOverlay(s.kind)).sort((a, b) => a.startDistanceM - b.startDistanceM);
  if (base.length === 0) kind.fill(ROAD_KINDS.indexOf('rural'));
  fillSections(dist, base, (i, s) => {
    kind[i] = Math.max(0, ROAD_KINDS.indexOf(s.kind));
  });
  const toll = new Uint8Array(n);
  const tunnel = new Uint8Array(n);
  const unpaved = new Uint8Array(n);
  const flagFor = { toll, tunnel, unpaved } as const;
  for (const s of route.roadSections) {
    if (!isOverlay(s.kind)) continue;
    const flags = flagFor[s.kind as keyof typeof flagFor];
    // A sample covers [dist[i], dist[i+1]): mark it when it starts inside the overlay (the last sample at the route end).
    for (let i = Math.max(0, Math.floor(s.startDistanceM / step) - 1); i < n && dist[i] <= s.endDistanceM + 1e-6; i++) {
      if (dist[i] >= s.startDistanceM - 1e-6 && (dist[i] < s.endDistanceM - 1e-6 || s.endDistanceM >= lengthM - 1e-6)) flags[i] = 1;
    }
  }

  const limit = new Float64Array(n);
  const limitKnown = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const def = DEFAULT_LIMIT_MS[ROAD_KINDS[kind[i]]] ?? mphToMs(40);
    limit[i] = unpaved[i] ? Math.min(def, DEFAULT_LIMIT_MS.unpaved) : def;
  }
  // Ignore nonsense limits (0, negative, NaN, or above ~100 mph): planning must never exceed a real posted limit.
  const limits = [...route.speedLimits]
    .filter((s) => Number.isFinite(s.limitMs) && s.limitMs > 0 && s.limitMs <= 45)
    .sort((a, b) => a.startDistanceM - b.startDistanceM);
  fillSections(dist, limits, (i, s) => {
    limit[i] = s.limitMs;
    limitKnown[i] = 1;
  });

  // Curvature from heading change across a window that grows with the posted
  // limit (±40 m in town to ±100 m on highways): fast roads are built with
  // gentle curves, so a sparse polyline vertex there is not a hairpin.
  const curvature = new Float64Array(n);
  const heading = new Float64Array(n);
  for (let i = 0; i < n - 1; i++) {
    const cos = Math.cos(lat[i] * DEG);
    const dx = (lng[i + 1] - lng[i]) * cos * 111320;
    const dy = (lat[i + 1] - lat[i]) * 110540;
    heading[i] = Math.atan2(dx, dy);
  }
  heading[n - 1] = heading[n - 2] ?? 0;
  for (let i = 0; i < n; i++) {
    const halfM = Math.min(100, Math.max(40, limit[i] * 2.5));
    const wc = Math.max(1, Math.round(halfM / step));
    const lo = Math.max(0, i - wc);
    const hi = Math.min(n - 2, i + wc - 1);
    if (hi <= lo) continue;
    let dh = heading[hi] - heading[lo];
    while (dh > Math.PI) dh -= 2 * Math.PI;
    while (dh < -Math.PI) dh += 2 * Math.PI;
    const arc = dist[hi + 1] - dist[lo];
    const k = arc > 0 ? Math.abs(dh) / arc : 0;
    curvature[i] = k < 1 / 1500 ? 0 : k;
  }

  const trafficSpeed = new Float64Array(n).fill(NaN);
  const trafficIdx = new Int16Array(n).fill(-1);
  route.traffic.forEach((t, idx) => {
    if (!(t.endDistanceM > t.startDistanceM)) return;
    for (let i = Math.max(0, Math.floor(t.startDistanceM / step)); i < n && dist[i] <= t.endDistanceM; i++) {
      if (dist[i] < t.startDistanceM) continue;
      const sp = severitySpeed(t, limit[i]);
      if (!(trafficSpeed[i] <= sp)) {
        trafficSpeed[i] = sp;
        trafficIdx[i] = idx;
      }
    }
  });

  return { n, step, lengthM, dist, lat, lng, elev, hasElevation, grade, curvature, limit, limitKnown, kind, toll, tunnel, unpaved, trafficSpeed, trafficIdx };
}

function fillSections<T extends { startDistanceM: number; endDistanceM: number }>(
  dist: Float64Array,
  sections: T[],
  apply: (i: number, s: T) => void,
) {
  if (sections.length === 0) return;
  let k = 0;
  for (let i = 0; i < dist.length; i++) {
    const d = dist[i];
    // Move to the next section once d is past this one's end, or at its end when the next starts here (contiguous).
    // With a gap after the section, the boundary sample stays with it (inclusive end) instead of matching nothing.
    while (
      k < sections.length - 1 &&
      (d > sections[k].endDistanceM + 1e-6 || (d >= sections[k].endDistanceM && sections[k + 1].startDistanceM <= d + 1e-6))
    )
      k++;
    const s = sections[k];
    if (d >= s.startDistanceM - 1e-6 && d <= s.endDistanceM + 1e-6) apply(i, s);
    else if (k === sections.length - 1 && d > s.endDistanceM) apply(i, s); // past the last section: carry it
  }
}

/** Index of the grid sample nearest to distance d. */
export function gridIndex(grid: RouteGrid, d: number): number {
  return Math.max(0, Math.min(grid.n - 1, Math.round(d / grid.step)));
}

export const kindAt = (grid: RouteGrid, i: number): RoadKind => ROAD_KINDS[grid.kind[i]] ?? 'urban';
