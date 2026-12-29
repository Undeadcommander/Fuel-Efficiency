/** Path length and iterative Douglas-Peucker simplification/downsampling (kept out of geo.ts so the start screen does not load it). */
import { haversineM } from './geo';
import type { LatLng } from './types';

const EARTH_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;

/** Computes total path length in meters as the sum of haversine segments (0 for fewer than 2 points). */
export function pathLengthM(points: readonly LatLng[]): number {
  if (points.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineM(points[i - 1], points[i]);
  }
  return total;
}

function projectToLocalPlane(points: readonly LatLng[]): { xs: Float64Array; ys: Float64Array } {
  const n = points.length;
  let sumLat = 0;
  for (let i = 0; i < n; i++) sumLat += points[i].lat;
  const meanLatRad = (sumLat / n) * DEG_TO_RAD;
  const scaleY = EARTH_RADIUS_M * DEG_TO_RAD;
  const scaleX = scaleY * Math.cos(meanLatRad);
  const lat0 = points[0].lat;
  const lng0 = points[0].lng;

  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = (points[i].lng - lng0) * scaleX;
    ys[i] = (points[i].lat - lat0) * scaleY;
  }
  return { xs, ys };
}

function simplifyProjectedIndices(
  xs: Float64Array,
  ys: Float64Array,
  n: number,
  toleranceM: number,
  maxKeep?: number,
): number[] | null {
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  let keptCount = 2;

  const tolSq = toleranceM * toleranceM;
  const stack: number[] = [0, n - 1];

  while (stack.length > 0) {
    const end = stack.pop()!;
    const start = stack.pop()!;
    if (end - start <= 1) continue;

    const ax = xs[start];
    const ay = ys[start];
    const bx = xs[end];
    const by = ys[end];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;

    let maxDistSq = -1;
    let maxIdx = -1;

    if (lenSq === 0) {
      for (let i = start + 1; i < end; i++) {
        const px = xs[i] - ax;
        const py = ys[i] - ay;
        const dSq = px * px + py * py;
        if (dSq > maxDistSq) {
          maxDistSq = dSq;
          maxIdx = i;
        }
      }
    } else {
      for (let i = start + 1; i < end; i++) {
        const px = xs[i];
        const py = ys[i];
        const t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
        let cx: number;
        let cy: number;
        if (t <= 0) {
          cx = ax;
          cy = ay;
        } else if (t >= 1) {
          cx = bx;
          cy = by;
        } else {
          cx = ax + t * dx;
          cy = ay + t * dy;
        }
        const ex = px - cx;
        const ey = py - cy;
        const dSq = ex * ex + ey * ey;
        if (dSq > maxDistSq) {
          maxDistSq = dSq;
          maxIdx = i;
        }
      }
    }

    if (maxIdx !== -1 && maxDistSq > tolSq) {
      keep[maxIdx] = 1;
      keptCount++;
      if (maxKeep !== undefined && keptCount > maxKeep) {
        return null;
      }
      // Push the larger sub-interval first so stack depth stays O(log n).
      if (maxIdx - start >= end - maxIdx) {
        if (maxIdx - start > 1) stack.push(start, maxIdx);
        if (end - maxIdx > 1) stack.push(maxIdx, end);
      } else {
        if (end - maxIdx > 1) stack.push(maxIdx, end);
        if (maxIdx - start > 1) stack.push(start, maxIdx);
      }
    }
  }

  const indices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i] === 1) indices.push(i);
  }
  return indices;
}

/**
 * Iterative Douglas-Peucker simplification with tolerance in meters, projected onto a local
 * equirectangular plane around the path's mean latitude. Always preserves first and last points.
 */
export function simplifyPath(points: readonly LatLng[], toleranceM: number): LatLng[] {
  const n = points.length;
  if (n === 0) return [];
  if (n <= 2 || toleranceM <= 0) {
    return points.map((p) => ({ lat: p.lat, lng: p.lng }));
  }

  const { xs, ys } = projectToLocalPlane(points);
  const kept = simplifyProjectedIndices(xs, ys, n, toleranceM)!;
  const out = new Array<LatLng>(kept.length);
  for (let i = 0; i < kept.length; i++) {
    const p = points[kept[i]];
    out[i] = { lat: p.lat, lng: p.lng };
  }
  return out;
}

/**
 * Downsamples a path to at most `maxPoints` points (maxPoints >= 2), preserving first, last, and shape.
 * Doubles tolerance from 1 m and binary-searches until the simplified path fits, falling back to
 * evenly spaced sampling if needed.
 */
export function downsamplePath(points: readonly LatLng[], maxPoints: number): LatLng[] {
  const limit = Number.isFinite(maxPoints) ? Math.max(2, Math.floor(maxPoints)) : 2;
  const n = points.length;
  if (n <= limit) {
    return points.map((p) => ({ lat: p.lat, lng: p.lng }));
  }

  const { xs, ys } = projectToLocalPlane(points);
  let loTol = 0;
  let hiTol = 1;
  let bestIndices = simplifyProjectedIndices(xs, ys, n, hiTol, limit);

  while (bestIndices === null && hiTol < 10_000_000) {
    loTol = hiTol;
    hiTol *= 2;
    bestIndices = simplifyProjectedIndices(xs, ys, n, hiTol, limit);
  }

  if (bestIndices !== null) {
    for (let iter = 0; iter < 12; iter++) {
      if (bestIndices.length === limit) break;
      const midTol = (loTol + hiTol) * 0.5;
      const candidate = simplifyProjectedIndices(xs, ys, n, midTol, limit);
      if (candidate !== null) {
        bestIndices = candidate;
        hiTol = midTol;
      } else {
        loTol = midTol;
      }
    }
    const out = new Array<LatLng>(bestIndices.length);
    for (let i = 0; i < bestIndices.length; i++) {
      const p = points[bestIndices[i]];
      out[i] = { lat: p.lat, lng: p.lng };
    }
    return out;
  }

  // Fallback: evenly spaced sampling from the remaining simplified points, preserving first & last.
  const remaining = simplifyProjectedIndices(xs, ys, n, hiTol)!;
  const out = new Array<LatLng>(limit);
  const lastIdx = remaining.length - 1;
  for (let i = 0; i < limit; i++) {
    const samplePos = Math.round((i * lastIdx) / (limit - 1));
    const p = points[remaining[samplePos]];
    out[i] = { lat: p.lat, lng: p.lng };
  }
  return out;
}
