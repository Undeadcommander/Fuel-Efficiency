/**
 * Route geometry resampling, overlap measurement, and route deduplication.
 */
import { haversineM, pointAtDistance } from '../../../src/shared/geo';
import type { LatLng, RouteCandidate, RoutePoint } from '../../../src/shared/types';

export function resample(points: readonly RoutePoint[], stepM: number): LatLng[] {
  const total = points.at(-1)?.distanceM ?? 0;
  if (points.length < 2 || !(total > 0)) return points.length ? [{ lat: points[0].lat, lng: points[0].lng }] : [];
  const out: LatLng[] = [];
  let j = 0;
  const lastIdx = points.length - 1;
  for (let d = 0; d <= total; d += stepM) {
    while (j < lastIdx - 1 && points[j + 1].distanceM < d) j++;
    const a = points[j];
    const b = points[Math.min(j + 1, lastIdx)];
    const span = b.distanceM - a.distanceM;
    const t = span > 0 ? Math.min(1, Math.max(0, (d - a.distanceM) / span)) : 0;
    out.push({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t });
  }
  out.push({ lat: points[lastIdx].lat, lng: points[lastIdx].lng });
  return out;
}

const CELL = 0.001; // ~100 m
const cellKey = (ci: number, cj: number) => ci * 400_000 + cj; // |cj| < 180_000 keeps keys unique

/**
 * Resampled geometry reused while comparing several routes. Scoped to one
 * comparison pass (never module-level): the grids are about twice the size of
 * the route itself, and a module-level WeakMap kept them alive for as long as
 * a cached response held the points array.
 */
export interface OverlapScratch {
  grids: Map<readonly RoutePoint[], Map<number, LatLng[]>>;
  samples: Map<readonly RoutePoint[], LatLng[]>;
}

const newScratch = (): OverlapScratch => ({ grids: new Map(), samples: new Map() });

function gridOf(points: readonly RoutePoint[], scratch: OverlapScratch): Map<number, LatLng[]> {
  let grid = scratch.grids.get(points);
  if (grid) return grid;
  grid = new Map();
  for (const p of resample(points, 20)) {
    const k = cellKey(Math.floor(p.lat / CELL), Math.floor(p.lng / CELL));
    const list = grid.get(k);
    if (list) list.push(p);
    else grid.set(k, [p]);
  }
  scratch.grids.set(points, grid);
  return grid;
}

function samplesOf(points: readonly RoutePoint[], scratch: OverlapScratch): LatLng[] {
  let s = scratch.samples.get(points);
  if (!s) scratch.samples.set(points, (s = resample(points, 100)));
  return s;
}

/** Fraction of `a` (sampled every 100 m) lying within `toleranceM` of `b`. */
export function overlapFraction(
  a: readonly RoutePoint[],
  b: readonly RoutePoint[],
  toleranceM = 40,
  scratch: OverlapScratch = newScratch(),
): number {
  if (a.length < 2 || b.length < 2) return 0;
  const grid = gridOf(b, scratch);
  const samples = samplesOf(a, scratch);
  let hits = 0;
  for (const p of samples) {
    const ci = Math.floor(p.lat / CELL);
    const cj = Math.floor(p.lng / CELL);
    let found = false;
    for (let di = -1; di <= 1 && !found; di++) {
      for (let dj = -1; dj <= 1 && !found; dj++) {
        for (const q of grid.get(cellKey(ci + di, cj + dj)) ?? []) {
          if (haversineM(p, q) <= toleranceM) {
            found = true;
            break;
          }
        }
      }
    }
    if (found) hits++;
  }
  return hits / samples.length;
}

/** Near-identical geometry: similar length and >= 95% mutual overlap. */
export function sameRoute(a: RouteCandidate, b: RouteCandidate, scratch: OverlapScratch = newScratch()): boolean {
  const ratio = a.lengthM / Math.max(1, b.lengthM);
  if (ratio < 0.97 || ratio > 1.03) return false;
  // Cheap reject across quartiles before allocating 20 m spatial grids: two >=95% overlapping routes
  // stay close at almost every fractional distance along their length.
  const threshold = Math.max(2_000, 0.1 * a.lengthM);
  let far = 0;
  for (const frac of [0.5, 0.2, 0.4, 0.6, 0.8]) {
    const pa = pointAtDistance(a.points, a.lengthM * frac);
    const pb = pointAtDistance(b.points, b.lengthM * frac);
    const gap = haversineM(pa, pb);
    if (frac === 0.5 && gap > threshold) return false;
    if (gap > Math.max(300, 0.03 * a.lengthM)) far++;
    if (far >= 2) return false;
  }
  return overlapFraction(a.points, b.points, 40, scratch) >= 0.95 && overlapFraction(b.points, a.points, 40, scratch) >= 0.95;
}

/** Drops near-duplicates, keeping the earliest candidate (callers order by flavor priority). */
export function dedupeRoutes(routes: readonly RouteCandidate[]): RouteCandidate[] {
  const kept: RouteCandidate[] = [];
  const scratch = newScratch();
  for (const r of routes) if (!kept.some((k) => sameRoute(k, r, scratch))) kept.push(r);
  return kept;
}
