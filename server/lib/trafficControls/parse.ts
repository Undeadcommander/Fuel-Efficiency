/**
 * Non-motorway span extraction, polyline simplification, chunk splitting,
 * Overpass query construction, and strict response sanitization.
 */
import { haversineM, pointAtDistance } from '../../../src/shared/geo';
import type { LatLng, RouteCandidate, RoutePoint } from '../../../src/shared/types';
import {
  addNearbyJunctionIds,
  isControlNode,
  isFiniteNumber,
  NODE_TAG_KEYS,
  NON_INTERSECTION_SIGNALS,
  NON_VEHICULAR_HIGHWAY,
  pickTags,
  trimWay,
  validLat,
  validLon,
  WAY_TAG_KEYS,
  WAY_TRIM_MARGIN_M,
} from '../osmControlRules';
import { UpstreamError } from '../routingShared';
import { chunkDataBytes } from './corridor';
import {
  CHUNK_MAX_M,
  CHUNK_MAX_POINTS,
  CORRIDOR_MARGIN_M,
  DEG,
  M_PER_DEG,
  MAX_MATCH_DIST_M,
  OVERPASS_FAILURE_REMARK,
  SIMPLIFY_TOLERANCE_M,
  type OverpassNode,
  type OverpassResponse,
  type OverpassWay,
  type ParsedChunk,
  type Span,
} from './types';

const OVERPASS_QUERY_TIMEOUT_S = 7;
const MIN_INTERIOR_SPAN_M = 150;
const AROUND_RADIUS_M = MAX_MATCH_DIST_M + CORRIDOR_MARGIN_M;
const SIGNAL_RADIUS_M = WAY_TRIM_MARGIN_M + CORRIDOR_MARGIN_M;

// ---------------------------------------------------------------------------
// Polyline extraction, simplification & chunking
// ---------------------------------------------------------------------------

/** Returns non-motorway [start, end] distance intervals along the route. */
export function nonMotorwaySpans(route: Pick<RouteCandidate, 'roadSections' | 'lengthM'>): Span[] {
  const len = route.lengthM;
  if (!(len > 0)) return [];
  const motorways = route.roadSections
    .filter((s) => s.kind === 'motorway' && s.endDistanceM > s.startDistanceM)
    .map((s) => ({ start: Math.max(0, s.startDistanceM), end: Math.min(len, s.endDistanceM) }))
    .sort((a, b) => a.start - b.start);

  const out: Span[] = [];
  let cursor = 0;
  for (const m of motorways) {
    if (m.start > cursor + 0.5) out.push({ start: cursor, end: m.start });
    cursor = Math.max(cursor, m.end);
  }
  if (len > cursor + 0.5) out.push({ start: cursor, end: len });
  return out;
}

/** Non-motorway spans worth querying: drops short connectors sandwiched between two motorway sections. */
export function queryableSpans(route: Pick<RouteCandidate, 'roadSections' | 'lengthM'>): Span[] {
  const len = route.lengthM;
  return nonMotorwaySpans(route).filter((s) => {
    const interior = s.start > 0.5 && s.end < len - 0.5;
    return !interior || s.end - s.start >= MIN_INTERIOR_SPAN_M;
  });
}

export function extractSpanPoints(points: RoutePoint[], startM: number, endM: number): LatLng[] {
  if (points.length < 2 || endM <= startM) return [];
  const out: LatLng[] = [pointAtDistance(points, startM)];
  for (const p of points) {
    // Duplicate / coincident vertices (common where a route ends off-road) add nothing but zero-length segments.
    if (p.distanceM > startM && p.distanceM < endM && Number.isFinite(p.lat) && Number.isFinite(p.lng) && haversineM(out[out.length - 1], p) > 0.2) {
      out.push(p);
    }
  }
  const endPt = pointAtDistance(points, endM);
  const last = out[out.length - 1];
  if (haversineM(last, endPt) > 0.2) out.push(endPt);
  return out.length >= 2 ? out : [];
}

/** Iterative Douglas-Peucker simplification in local tangent-plane meters. */
export function simplifyPolyline(points: readonly LatLng[], toleranceM = SIMPLIFY_TOLERANCE_M): LatLng[] {
  const n = points.length;
  if (n <= 2) return points.map((p) => ({ lat: p.lat, lng: p.lng }));

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack: Array<[number, number]> = [[0, n - 1]];

  while (stack.length > 0) {
    const [lo, hi] = stack.pop()!;
    if (hi - lo <= 1) continue;
    const a = points[lo];
    const b = points[hi];
    const cosLat = Math.cos((a.lat + b.lat) * 0.5 * DEG);
    const kx = M_PER_DEG * cosLat;
    const dx = (b.lng - a.lng) * kx;
    const dy = (b.lat - a.lat) * M_PER_DEG;
    const len2 = dx * dx + dy * dy;

    let maxDist = -1;
    let maxIdx = -1;
    for (let i = lo + 1; i < hi; i++) {
      const p = points[i];
      const px = (p.lng - a.lng) * kx;
      const py = (p.lat - a.lat) * M_PER_DEG;
      let dist: number;
      if (len2 === 0) {
        dist = Math.hypot(px, py);
      } else {
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
        dist = Math.hypot(px - t * dx, py - t * dy);
      }
      if (dist > maxDist) {
        maxDist = dist;
        maxIdx = i;
      }
    }
    if (maxDist > toleranceM && maxIdx > lo && maxIdx < hi) {
      keep[maxIdx] = 1;
      stack.push([lo, maxIdx], [maxIdx, hi]);
    }
  }

  const out: LatLng[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push({ lat: points[i].lat, lng: points[i].lng });
  }
  return out;
}

export function splitPolylineChunks(points: readonly LatLng[]): LatLng[][] {
  if (points.length < 2) return [];
  const chunks: LatLng[][] = [];
  let current: LatLng[] = [points[0]];
  let distM = 0;

  for (let i = 1; i < points.length; i++) {
    const segM = haversineM(points[i - 1], points[i]);
    if (current.length >= 2 && (current.length >= CHUNK_MAX_POINTS || distM + segM > CHUNK_MAX_M)) {
      chunks.push(current);
      current = [points[i - 1]];
      distM = 0;
    }
    current.push(points[i]);
    distM += segM;
  }
  if (current.length >= 2) chunks.push(current);
  return chunks;
}

/** FNV-1a with a caller-chosen basis (two bases give a 64-bit key). */
function fnv1a(s: string, basis: number): string {
  let h = basis >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** Snaps polyline pieces to ~11 m (1e-4 deg) and hashes them so identical geometry hits the same cache entry. */
export function chunkCacheKey(pieces: readonly LatLng[][]): string {
  const snapped = pieces.map((pts) => pts.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(';')).join('|');
  return `tc:${fnv1a(snapped, 2166136261)}${fnv1a(snapped, 0x811c9dc5 ^ 0x5bd1e995)}:${snapped.length}`;
}

export function buildOverpassQuery(piecesOrPoints: readonly LatLng[] | readonly (readonly LatLng[])[]): string {
  const pieces: readonly (readonly LatLng[])[] =
    piecesOrPoints.length > 0 && Array.isArray(piecesOrPoints[0])
      ? (piecesOrPoints as readonly (readonly LatLng[])[])
      : [piecesOrPoints as readonly LatLng[]];
  // Tag filter first: Overpass then scans only highway control nodes near the route instead of every node
  // (building outlines, sidewalks), and pre-filters crossings so unmarked crosswalks never enter `.n`.
  const aroundLines = pieces.flatMap((pts) => {
    const coords = pts.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(',');
    return [
      `  node["highway"="traffic_signals"](around:${SIGNAL_RADIUS_M},${coords});`,
      `  node["highway"~"^(stop|give_way)$"](around:${AROUND_RADIUS_M},${coords});`,
      `  node["highway"="crossing"]["crossing"="traffic_signals"](around:${AROUND_RADIUS_M},${coords});`,
      `  node["highway"="crossing"]["crossing:signals"="yes"](around:${AROUND_RADIUS_M},${coords});`,
    ];
  });
  const notOtherSignals = `["traffic_signals"!~"^(${[...NON_INTERSECTION_SIGNALS].join('|')})$"]`;
  return [
    `[out:json][timeout:${OVERPASS_QUERY_TIMEOUT_S}];`,
    '(',
    ...aroundLines,
    ')->.n;',
    '(',
    `  node.n["highway"="traffic_signals"]${notOtherSignals};`,
    '  node.n["highway"~"^(stop|give_way)$"];',
    '  node.n["highway"="crossing"]["crossing"="traffic_signals"];',
    '  node.n["highway"="crossing"]["crossing:signals"="yes"];',
    ')->.c;',
    '.c out body;',
    'node.c["highway"~"^(stop|give_way)$"]->.p;',
    '(',
    '  way(bn.c)["highway"]["highway"!~"^(footway|cycleway|path|pedestrian|steps|bridleway|corridor|construction|proposed)$"];',
    // Nearby ways only help name a cross street, so skip unnamed ones (keeps the response small).
    `  way(around.p:${CROSS_WAY_AROUND_M})["highway"]["highway"!~"^(footway|cycleway|path|pedestrian|steps|bridleway|corridor|construction|proposed)$"](if: is_tag("name") || is_tag("ref"));`,
    ');',
    'out geom;',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Parsing & sanitizing (nothing reaches the cache unvalidated)
// ---------------------------------------------------------------------------

/** Overpass `around` radius around stop/yield nodes so crossing ways at nearby junctions are returned. */
const CROSS_WAY_AROUND_M = 35;

/**
 * Validates and compacts an Overpass response: drops elements with bad ids,
 * coordinates, geometry entries or tags; keeps only the tags matching uses;
 * drops non-control nodes and non-vehicular ways; trims long ways to the
 * stretches around control nodes. Throws only if the top-level shape is wrong.
 */
export function parseOverpassResponse(resp: unknown, corridor: Float64Array[] = []): ParsedChunk {
  const elements = (resp as OverpassResponse | undefined)?.elements;
  if (!Array.isArray(elements)) throw new UpstreamError('Overpass returned an unexpected response', 'Overpass', undefined, 'BAD_BODY');
  const remark = (resp as OverpassResponse).remark;
  if (typeof remark === 'string' && OVERPASS_FAILURE_REMARK.test(remark)) {
    // Partial result of a timed-out / out-of-memory query: never cache it as complete.
    throw new UpstreamError('Overpass could not finish the query', 'Overpass', 200, 'REMARK', remark.slice(0, 200));
  }

  const nodes: OverpassNode[] = [];
  const rawWays: Array<{ id: number; nodes?: number[]; geometry: Array<{ lat: number; lon: number }>; tags: Record<string, string> }> = [];

  for (const el of elements as unknown[]) {
    if (!el || typeof el !== 'object') continue;
    const e = el as Record<string, unknown>;
    if (!isFiniteNumber(e.id)) continue;
    if (e.type === 'node') {
      if (!validLat(e.lat) || !validLon(e.lon)) continue;
      const tags = pickTags(e.tags, NODE_TAG_KEYS);
      if (!isControlNode(tags)) continue;
      nodes.push({ type: 'node', id: e.id, lat: e.lat, lon: e.lon, tags });
    } else if (e.type === 'way') {
      const tags = pickTags(e.tags, WAY_TAG_KEYS);
      if (!tags?.highway || NON_VEHICULAR_HIGHWAY.has(tags.highway)) continue;
      if (!Array.isArray(e.geometry)) continue;
      const rawGeom = e.geometry as unknown[];
      const rawNodes = Array.isArray(e.nodes) && e.nodes.length === rawGeom.length ? (e.nodes as unknown[]) : undefined;
      const geometry: Array<{ lat: number; lon: number }> = [];
      const ids: number[] = [];
      let idsOk = Boolean(rawNodes);
      for (let i = 0; i < rawGeom.length; i++) {
        const g = rawGeom[i] as { lat?: unknown; lon?: unknown } | null;
        if (!g || typeof g !== 'object' || !validLat(g.lat) || !validLon(g.lon)) continue; // drop the pair together
        geometry.push({ lat: g.lat, lon: g.lon });
        if (rawNodes) {
          const nid = rawNodes[i];
          if (isFiniteNumber(nid)) ids.push(nid);
          else idsOk = false;
        }
      }
      if (geometry.length < 2) continue;
      rawWays.push({ id: e.id, geometry, tags, ...(idsOk ? { nodes: ids } : {}) });
    }
  }

  const controlIds = new Set(nodes.map((n) => n.id));
  const keepIds = new Set(controlIds);
  const priorityIds = new Set(
    nodes.filter((n) => n.tags?.highway === 'stop' || n.tags?.highway === 'give_way').map((n) => n.id),
  );
  if (priorityIds.size > 0) {
    addNearbyJunctionIds(rawWays, priorityIds, keepIds);
  }
  const ways: OverpassWay[] = [];
  for (const w of rawWays) {
    if (w.nodes) {
      const trimmed = trimWay(w.nodes, w.geometry, keepIds);
      if (!trimmed) continue; // way touches no kept control or nearby junction node
      ways.push({ type: 'way', id: w.id, nodes: trimmed.nodes, geometry: trimmed.geometry, tags: w.tags });
    } else {
      ways.push({ type: 'way', id: w.id, geometry: w.geometry, tags: w.tags });
    }
  }

  const chunk: ParsedChunk = { nodes, ways, corridor, bytes: 0 };
  chunk.bytes = chunkDataBytes(chunk);
  return chunk;
}
