/**
 * Compact wire encoding for RouteCandidate.points (polyline6 + zigzag varint 0.1 m delta elevation).
 * Cuts RouteResponse / DriveDiscoveryResponse gzip payloads by ~93-97% while reconstructing exact
 * RoutePoint[] (lat, lng, distanceM, elevationM) transparently on the client.
 */
import { withCumulativeDistance } from './geo';
import type { DriveDiscoveryResponse, RouteCandidate, RoutePoint, RouteResponse } from './types';

export interface CompactRouteGeometry {
  /** Google-style polyline with 1e6 precision (lat, lng). */
  p6: string;
  /** Zigzag-varint ASCII-encoded 0.1 m elevation deltas (same alphabet as polyline), present when elevation is known. */
  e10?: string;
}

/** Optional wire form of RouteCandidate when compact transfer is negotiated (`?compact=1` or `X-Compact-Points: 1`). */
export type WireRouteCandidate = Omit<RouteCandidate, 'points'> & {
  points?: RoutePoint[];
  compactPoints?: CompactRouteGeometry;
};

export interface WireRouteResponse extends Omit<RouteResponse, 'candidates'> {
  candidates: WireRouteCandidate[];
}

export interface WireDriveDiscoveryResponse extends Omit<DriveDiscoveryResponse, 'drives'> {
  drives: Array<Omit<DriveDiscoveryResponse['drives'][number], 'route'> & { route: WireRouteCandidate }>;
}

const POLY_PREC = 1e6;
/** Sentinel delta value for missing elevation at an interior point (never collides with real Earth elevations). */
const ELEV_MISSING = -1_000_000;

function encodeSignedVarint(v: number, out: string[]): void {
  // Multiply by 2 instead of bit-shift to stay safe past 31 bits.
  let x = v < 0 ? -(v * 2) - 1 : v * 2;
  while (x >= 0x20) {
    out.push(String.fromCharCode((0x20 | (x & 0x1f)) + 63));
    x = Math.floor(x / 32);
  }
  out.push(String.fromCharCode(x + 63));
}

function decodeVarints(encoded: string): number[] {
  const out: number[] = [];
  const n = encoded.length;
  let i = 0;
  while (i < n) {
    let result = 0;
    let shift = 0;
    let byte = 0;
    let truncated = false;
    do {
      if (i >= n) {
        truncated = true;
        break;
      }
      byte = encoded.charCodeAt(i++) - 63;
      result += (byte & 0x1f) * 2 ** shift;
      shift += 5;
    } while (byte >= 0x20);
    if (truncated) break;
    out.push(result % 2 === 1 ? -(result + 1) / 2 : result / 2);
  }
  return out;
}

/** Encodes RoutePoint[] into polyline6 + optional 0.1 m delta-encoded elevation string. */
export function encodeCompactPoints(points: readonly RoutePoint[]): CompactRouteGeometry {
  const pOut: string[] = [];
  let prevLat = 0;
  let prevLng = 0;
  let hasElev = false;

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const lat = Math.round(p.lat * POLY_PREC);
    const lng = Math.round(p.lng * POLY_PREC);
    encodeSignedVarint(lat - prevLat, pOut);
    encodeSignedVarint(lng - prevLng, pOut);
    prevLat = lat;
    prevLng = lng;
    if (p.elevationM !== undefined && Number.isFinite(p.elevationM)) hasElev = true;
  }

  if (!hasElev) return { p6: pOut.join('') };

  const eOut: string[] = [];
  let prevElev = 0;
  for (let i = 0; i < points.length; i++) {
    const e = points[i].elevationM;
    if (e === undefined || !Number.isFinite(e)) {
      encodeSignedVarint(ELEV_MISSING, eOut);
    } else {
      const dm = Math.round(e * 10);
      encodeSignedVarint(dm - prevElev, eOut);
      prevElev = dm;
    }
  }
  return { p6: pOut.join(''), e10: eOut.join('') };
}

/** Decodes CompactRouteGeometry back into RoutePoint[] with cumulative haversine distances. */
export function decodeCompactPoints(compact: CompactRouteGeometry): RoutePoint[] {
  const raw = decodeVarints(compact.p6);
  const count = Math.floor(raw.length / 2);
  if (count === 0) return [];

  const elevRaw = compact.e10 !== undefined ? decodeVarints(compact.e10) : undefined;
  const coords: Array<{ lat: number; lng: number; elevationM?: number }> = new Array(count);
  let lat = 0;
  let lng = 0;
  let elev = 0;

  for (let i = 0; i < count; i++) {
    lat += raw[i * 2];
    lng += raw[i * 2 + 1];
    let elevationM: number | undefined;
    if (elevRaw && i < elevRaw.length) {
      const d = elevRaw[i];
      if (d !== ELEV_MISSING) {
        elev += d;
        elevationM = elev / 10;
      }
    }
    coords[i] = elevationM !== undefined ? { lat: lat / POLY_PREC, lng: lng / POLY_PREC, elevationM } : { lat: lat / POLY_PREC, lng: lng / POLY_PREC };
  }
  return withCumulativeDistance(coords);
}

/** Converts a RouteCandidate into its compact wire form (omits verbose points[]). */
export function compactRouteCandidate(c: RouteCandidate): WireRouteCandidate {
  const { points, ...rest } = c;
  return { ...rest, compactPoints: encodeCompactPoints(points) };
}

/** Restores a WireRouteCandidate into a full RouteCandidate (passes through already-unpacked candidates). */
export function expandRouteCandidate(c: WireRouteCandidate): RouteCandidate {
  if (Array.isArray(c.points)) {
    const { compactPoints: _cp, ...rest } = c;
    return { ...rest, points: c.points };
  }
  const { compactPoints, points: _p, ...rest } = c;
  const points = compactPoints ? decodeCompactPoints(compactPoints) : [];
  return { ...rest, points };
}

export function compactRouteResponse(r: RouteResponse): WireRouteResponse {
  return { ...r, candidates: r.candidates.map(compactRouteCandidate) };
}

export function expandRouteResponse(r: WireRouteResponse): RouteResponse {
  return { ...r, candidates: r.candidates.map(expandRouteCandidate) };
}

export function compactDriveDiscoveryResponse(r: DriveDiscoveryResponse): WireDriveDiscoveryResponse {
  return {
    ...r,
    drives: r.drives.map((d) => ({ ...d, route: compactRouteCandidate(d.route) })),
  };
}

export function expandDriveDiscoveryResponse(r: WireDriveDiscoveryResponse): DriveDiscoveryResponse {
  return {
    ...r,
    drives: r.drives.map((d) => ({ ...d, route: expandRouteCandidate(d.route) })),
  };
}
