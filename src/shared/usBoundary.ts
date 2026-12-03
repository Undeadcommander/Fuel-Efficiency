/**
 * WORKSTREAM B (map, routing & traffic) owns this file.
 *
 * "Is this point inside the United States (50 states + DC)?" Used by the
 * planner's location gate, per-waypoint validation, the store, and the server.
 *
 * The boundary lives in ./usBoundaryData.ts as Google-encoded polyline rings
 * (simplified, public-domain source; see that file's header). A point is inside
 * when a ray from it crosses the rings an odd number of times (even-odd rule
 * across every ring, so holes and multi-part islands both work). Each ring has
 * a bounding box so most rings are skipped with four comparisons.
 */
import type { LatLng } from './types';
import { US_BOUNDARY_PRECISION, US_BOUNDARY_RINGS } from './usBoundaryData';

interface Ring {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  lats: Float64Array;
  lngs: Float64Array;
}

/** Decodes a Google encoded polyline into [lat, lng] pairs. */
export function decodePolyline(encoded: string, precision = 5): Array<[number, number]> {
  const factor = 10 ** precision;
  const out: Array<[number, number]> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      if (index >= encoded.length) throw new Error('Malformed polyline');
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    lat += next();
    lng += next();
    out.push([lat / factor, lng / factor]);
  }
  return out;
}

/** Encodes [lat, lng] pairs as a Google encoded polyline (used by tests and data tooling). */
export function encodePolyline(coords: ReadonlyArray<readonly [number, number]>, precision = 5): string {
  const factor = 10 ** precision;
  let out = '';
  let prevLat = 0;
  let prevLng = 0;
  const put = (v: number) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    while (x >= 0x20) {
      out += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
      x >>= 5;
    }
    out += String.fromCharCode(x + 63);
  };
  for (const [la, ln] of coords) {
    const lat = Math.round(la * factor);
    const lng = Math.round(ln * factor);
    put(lat - prevLat);
    put(lng - prevLng);
    prevLat = lat;
    prevLng = lng;
  }
  return out;
}

let rings: Ring[] | undefined;

function loadRings(): Ring[] {
  if (rings) return rings;
  rings = US_BOUNDARY_RINGS.map((encoded) => {
    const pts = decodePolyline(encoded, US_BOUNDARY_PRECISION);
    const lats = new Float64Array(pts.length);
    const lngs = new Float64Array(pts.length);
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    pts.forEach(([la, ln], i) => {
      lats[i] = la;
      lngs[i] = ln;
      if (la < minLat) minLat = la;
      if (la > maxLat) maxLat = la;
      if (ln < minLng) minLng = ln;
      if (ln > maxLng) maxLng = ln;
    });
    return { minLat, maxLat, minLng, maxLng, lats, lngs };
  });
  return rings;
}

/** Even-odd ray cast (ray towards +lng). */
function crossings(ring: Ring, lat: number, lng: number): number {
  const { lats, lngs } = ring;
  const n = lats.length;
  let count = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const yi = lats[i];
    const yj = lats[j];
    if (yi > lat !== yj > lat) {
      const xCross = lngs[i] + ((lat - yi) * (lngs[j] - lngs[i])) / (yj - yi);
      if (lng < xCross) count++;
    }
  }
  return count;
}

export function isInUnitedStates(p: LatLng): boolean {
  // Only real numbers count (null, "", false must not silently become 0).
  const lat = p?.lat;
  const lng = p?.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number') return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;
  let total = 0;
  for (const ring of loadRings()) {
    if (lat < ring.minLat || lat > ring.maxLat || lng < ring.minLng || lng > ring.maxLng) continue;
    total += crossings(ring, lat, lng);
  }
  return total % 2 === 1;
}

/** True when every point is inside the US. */
export const allInUnitedStates = (points: readonly LatLng[]) => points.every(isInUnitedStates);
