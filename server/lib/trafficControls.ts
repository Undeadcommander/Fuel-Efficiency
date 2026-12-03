/**
 * WORKSTREAM B: OpenStreetMap traffic controls (stop signs, traffic lights, yields).
 *
 * Queries the public Overpass API around non-motorway stretches of each route
 * candidate, matches nodes to the route polyline by proximity + parent-way
 * bearing + direction tags, clusters dual-carriageway signals per intersection,
 * and enriches `RouteCandidate.trafficControls`.
 *
 * Designed to run in both Node and Cloudflare Workers (plain fetch only).
 * Failures never throw: affected candidates keep `trafficControls = undefined`
 * and the caller gets a single warning instead.
 */
import { bearingDeg, haversineM, pointAtDistance } from '../../src/shared/geo';
import type {
  LatLng,
  ManeuverType,
  RouteCandidate,
  RoutePoint,
  TrafficControl,
  TrafficControlKind,
} from '../../src/shared/types';
import { fetchJson, hashString, MinInterval, normalizeRef, roadKindAt, shortRoadName, TtlLru, UpstreamError } from './routingShared';

const PRIMARY_OVERPASS = 'https://overpass-api.de/api/interpreter';
const MIRROR_OVERPASS = 'https://overpass.private.coffee/api/interpreter';
const ENDPOINTS = [PRIMARY_OVERPASS, MIRROR_OVERPASS] as const;

const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const CACHE_MAX_ENTRIES = 5_000;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
const BREAKER_COOLDOWN_MS = 60_000;
const DEADLINE_MS = 8_000;
const REQUEST_TIMEOUT_MS = 7_500;
const PACE_MS = 1_000;

const MAX_NON_MOTORWAY_M = 250_000;
const MAX_OVERPASS_CALLS = 6;
const CHUNK_MAX_M = 20_000;
const CHUNK_MAX_POINTS = 100;
const SIMPLIFY_TOLERANCE_M = 8;
const AROUND_RADIUS_M = 20;

const MAX_MATCH_DIST_M = 12;
const MAX_BEARING_DIFF_DEG = 35;
const MAX_DIR_BEARING_DIFF_DEG = 45;
const START_EXCLUSION_M = 15;
const CLUSTER_RADIUS_M = 35;
const PASS_SEPARATION_M = 40;
const TURN_STOP_RADIUS_M = 30;

export const TRAFFIC_CONTROLS_WARNING =
  'Stop signs and traffic lights could not be loaded for this route; stop estimates use turn data only.';

// ---------------------------------------------------------------------------
// Overpass types
// ---------------------------------------------------------------------------

export interface OverpassNode {
  type: 'node';
  id: number;
  lat: number;
  lon: number;
  tags?: Record<string, string>;
}

export interface OverpassWay {
  type: 'way';
  id: number;
  nodes?: number[];
  geometry?: Array<{ lat: number; lon: number }>;
  tags?: Record<string, string>;
}

export type OverpassElement = OverpassNode | OverpassWay;

export interface OverpassResponse {
  elements?: OverpassElement[];
}

export type OverpassFetcher = (query: string, signal?: AbortSignal) => Promise<OverpassResponse>;

interface ParsedChunk {
  nodes: OverpassNode[];
  ways: OverpassWay[];
}

// ---------------------------------------------------------------------------
// Cache, pacing & circuit breaker
// ---------------------------------------------------------------------------

const approxChunkBytes = (c: ParsedChunk) =>
  256 + c.nodes.length * 160 + c.ways.reduce((s, w) => s + 128 + (w.geometry?.length ?? 0) * 24 + (w.nodes?.length ?? 0) * 8, 0);

const chunkCache = new TtlLru<ParsedChunk>(CACHE_MAX_ENTRIES, CACHE_TTL_MS, CACHE_MAX_BYTES, approxChunkBytes);
const endpointBlockedUntil = new Map<string, number>();
const endpointPace = new Map<string, MinInterval>(ENDPOINTS.map((u) => [u, new MinInterval(PACE_MS)]));
const inflightChunks = new Map<string, Promise<ParsedChunk | undefined>>();

let currentPaceMs = PACE_MS;

/** Test hook: clears cached chunks, circuit breakers, and resets pacer queues. */
export function resetTrafficControlsState(opts: { paceMs?: number } = {}): void {
  chunkCache.clear();
  endpointBlockedUntil.clear();
  inflightChunks.clear();
  currentPaceMs = opts.paceMs ?? PACE_MS;
  for (const u of ENDPOINTS) endpointPace.set(u, new MinInterval(currentPaceMs));
}

export const defaultOverpassFetcher: OverpassFetcher = async (query, signal) => {
  let lastErr: unknown;
  const now = Date.now();
  let triedAny = false;

  for (const endpoint of ENDPOINTS) {
    if (signal?.aborted) throw new UpstreamError('Overpass request was cancelled', 'Overpass');
    if ((endpointBlockedUntil.get(endpoint) ?? 0) > now) continue;
    triedAny = true;
    try {
      await endpointPace.get(endpoint)!.wait(signal);
      const body = await fetchJson<OverpassResponse>(endpoint, {
        provider: 'Overpass',
        timeoutMs: REQUEST_TIMEOUT_MS,
        signal,
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ data: query }).toString(),
        },
      });
      if (!body || !Array.isArray(body.elements)) {
        throw new UpstreamError('Overpass returned an unexpected response', 'Overpass');
      }
      return body;
    } catch (err) {
      if (
        err instanceof UpstreamError &&
        (err.status === 429 ||
          err.status === 502 ||
          err.status === 503 ||
          err.status === 504 ||
          (err.status === undefined && /unreachable/i.test(err.message)))
      ) {
        endpointBlockedUntil.set(endpoint, Date.now() + BREAKER_COOLDOWN_MS);
      }
      lastErr = err;
    }
  }

  if (!triedAny) {
    throw new UpstreamError('Overpass API rate limit cool-down', 'Overpass', 429);
  }
  throw lastErr instanceof Error ? lastErr : new UpstreamError('Overpass request failed', 'Overpass');
};

// ---------------------------------------------------------------------------
// Polyline extraction, simplification & chunking
// ---------------------------------------------------------------------------

interface Span {
  start: number;
  end: number;
}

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

function extractSpanPoints(points: RoutePoint[], startM: number, endM: number): LatLng[] {
  if (points.length < 2 || endM <= startM) return [];
  const out: LatLng[] = [pointAtDistance(points, startM)];
  for (const p of points) {
    if (p.distanceM > startM && p.distanceM < endM) out.push(p);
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

  const M_PER_DEG = 111_195.08;
  const stack: Array<[number, number]> = [[0, n - 1]];

  while (stack.length > 0) {
    const [lo, hi] = stack.pop()!;
    if (hi - lo <= 1) continue;
    const a = points[lo];
    const b = points[hi];
    const cosLat = Math.cos((((a.lat + b.lat) * 0.5) * Math.PI) / 180);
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

function splitPolylineChunks(points: readonly LatLng[]): LatLng[][] {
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

/** Snaps polyline pieces to ~11 m (1e-4 deg) and hashes them so shared geometry hits the same cache entry. */
function chunkCacheKey(pieces: readonly LatLng[][]): string {
  const snapped = pieces
    .map((pts) => pts.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(';'))
    .join('|');
  return `tc:${hashString(snapped)}`;
}

export function buildOverpassQuery(piecesOrPoints: readonly LatLng[] | readonly (readonly LatLng[])[]): string {
  const pieces: readonly (readonly LatLng[])[] =
    piecesOrPoints.length > 0 && Array.isArray(piecesOrPoints[0])
      ? (piecesOrPoints as readonly (readonly LatLng[])[])
      : [piecesOrPoints as readonly LatLng[]];
  const aroundLines = pieces.map(
    (pts) => `  node(around:${AROUND_RADIUS_M},${pts.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(',')});`,
  );
  return [
    '[out:json][timeout:10];',
    '(',
    ...aroundLines,
    ')->.n;',
    '(',
    '  node.n["highway"~"^(traffic_signals|stop|give_way)$"];',
    '  node.n["highway"="crossing"]["crossing"="traffic_signals"];',
    '  node.n["highway"="crossing"]["crossing:signals"="yes"];',
    ')->.c;',
    '.c out body;',
    'way(bn.c)["highway"]["highway"!~"^(footway|cycleway|path|pedestrian|steps|bridleway|corridor|construction|proposed)$"];',
    'out geom;',
  ].join('\n');
}

function parseOverpassResponse(resp: OverpassResponse): ParsedChunk {
  const nodes: OverpassNode[] = [];
  const ways: OverpassWay[] = [];
  for (const el of resp.elements ?? []) {
    if (el.type === 'node' && Number.isFinite(el.lat) && Number.isFinite(el.lon)) nodes.push(el);
    else if (el.type === 'way') ways.push(el);
  }
  return { nodes, ways };
}

// ---------------------------------------------------------------------------
// Matching & classification
// ---------------------------------------------------------------------------

const NON_VEHICULAR_HIGHWAY = new Set([
  'footway',
  'cycleway',
  'path',
  'pedestrian',
  'steps',
  'bridleway',
  'corridor',
  'construction',
  'proposed',
  'platform',
  'elevator',
]);

const CARDINAL_DEG: Record<string, number> = {
  n: 0,
  nne: 22.5,
  ne: 45,
  ene: 67.5,
  e: 90,
  ese: 112.5,
  se: 135,
  sse: 157.5,
  s: 180,
  ssw: 202.5,
  sw: 225,
  wsw: 247.5,
  w: 270,
  wnw: 292.5,
  nw: 315,
  nnw: 337.5,
};

const CONTROL_PRIORITY: Record<TrafficControlKind, number> = {
  signal: 5,
  'all-way-stop': 4,
  'stop-sign': 3,
  yield: 2,
  'pedestrian-signal': 1,
};

const M_PER_DEG = 111_195.08;

/** Smallest unsigned angular difference in degrees [0, 180]. */
export function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

interface ParentWayRef {
  way: OverpassWay;
  index: number;
}

function indexParentWays(nodes: readonly OverpassNode[], ways: readonly OverpassWay[]): Map<number, ParentWayRef[]> {
  const byNode = new Map<number, ParentWayRef[]>();
  const vehicular = ways.filter((w) => {
    const hw = w.tags?.highway;
    return Boolean(hw && !NON_VEHICULAR_HIGHWAY.has(hw) && w.geometry && w.geometry.length >= 2);
  });

  const waysWithoutNodeIds: OverpassWay[] = [];
  for (const way of vehicular) {
    if (Array.isArray(way.nodes) && way.nodes.length === way.geometry!.length) {
      for (let i = 0; i < way.nodes.length; i++) {
        const nid = way.nodes[i];
        let list = byNode.get(nid);
        if (!list) byNode.set(nid, (list = []));
        list.push({ way, index: i });
      }
    } else {
      waysWithoutNodeIds.push(way);
    }
  }

  // Fallback for fixtures or responses that omit `way.nodes`: match by exact vertex proximity.
  if (waysWithoutNodeIds.length > 0) {
    for (const node of nodes) {
      const p: LatLng = { lat: node.lat, lng: node.lon };
      for (const way of waysWithoutNodeIds) {
        const geom = way.geometry!;
        for (let i = 0; i < geom.length; i++) {
          const g = geom[i];
          if (Math.abs(g.lat - p.lat) > 0.00003 || Math.abs(g.lon - p.lng) > 0.00004) continue;
          if (haversineM(p, { lat: g.lat, lng: g.lon }) <= 1.5) {
            let list = byNode.get(node.id);
            if (!list) byNode.set(node.id, (list = []));
            list.push({ way, index: i });
          }
        }
      }
    }
  }

  return byNode;
}

/** Local forward bearing(s) of `way` at vertex `index` (following node order). */
function wayBearingsAt(way: OverpassWay, index: number): number[] {
  const geom = way.geometry!;
  const toLatLng = (g: { lat: number; lon: number }): LatLng => ({ lat: g.lat, lng: g.lon });
  const here = toLatLng(geom[index]);

  let prevIdx = index;
  while (prevIdx > 0 && haversineM(toLatLng(geom[prevIdx]), here) < 10) prevIdx--;

  let nextIdx = index;
  while (nextIdx < geom.length - 1 && haversineM(here, toLatLng(geom[nextIdx])) < 10) nextIdx++;

  if (prevIdx === index && nextIdx === index) return [];
  if (prevIdx === index) return [bearingDeg(here, toLatLng(geom[nextIdx]))];
  if (nextIdx === index) return [bearingDeg(toLatLng(geom[prevIdx]), here)];

  const inBrg = bearingDeg(toLatLng(geom[prevIdx]), here);
  const outBrg = bearingDeg(here, toLatLng(geom[nextIdx]));
  const tangent = bearingDeg(toLatLng(geom[prevIdx]), toLatLng(geom[nextIdx]));
  return angleDiffDeg(inBrg, outBrg) > 45 ? [tangent, inBrg, outBrg] : [tangent];
}

interface RouteProjection {
  distanceM: number;
  perpDistM: number;
  /** Route segment bearing(s) near this pass (includes adjacent segment when within 0.5 m of a corner vertex). */
  bearings: number[];
}

/** Finds each distinct pass of `routePoints` within `MAX_MATCH_DIST_M` of `p`. */
function projectOntoRoute(p: LatLng, routePoints: readonly RoutePoint[]): RouteProjection[] {
  if (routePoints.length < 2) return [];
  const cosLat = Math.cos((p.lat * Math.PI) / 180);
  const kx = M_PER_DEG * cosLat;
  const padLat = 0.00025; // ~28 m quick bbox reject
  const padLng = 0.00025 / Math.max(0.2, cosLat);

  const hits: Array<{ distanceM: number; perpDistM: number; bearing: number }> = [];

  for (let i = 0; i < routePoints.length - 1; i++) {
    const a = routePoints[i];
    const b = routePoints[i + 1];
    if (
      p.lat < Math.min(a.lat, b.lat) - padLat ||
      p.lat > Math.max(a.lat, b.lat) + padLat ||
      p.lng < Math.min(a.lng, b.lng) - padLng ||
      p.lng > Math.max(a.lng, b.lng) + padLng
    ) {
      continue;
    }

    const ax = (a.lng - p.lng) * kx;
    const ay = (a.lat - p.lat) * M_PER_DEG;
    const bx = (b.lng - p.lng) * kx;
    const by = (b.lat - p.lat) * M_PER_DEG;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const perpDistM = Math.hypot(ax + t * dx, ay + t * dy);
    if (perpDistM > MAX_MATCH_DIST_M) continue;

    const distanceM = a.distanceM + t * (b.distanceM - a.distanceM);
    const bearing = len2 > 0 ? ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 : 0;
    hits.push({ distanceM, perpDistM, bearing });
  }

  if (!hits.length) return [];

  // Group hits into distinct passes along the route so out-and-back routes match each pass separately.
  hits.sort((u, v) => u.distanceM - v.distanceM);
  const passes: Array<typeof hits> = [];
  for (const h of hits) {
    const cur = passes.at(-1);
    if (cur && h.distanceM - cur.at(-1)!.distanceM <= PASS_SEPARATION_M) cur.push(h);
    else passes.push([h]);
  }

  return passes.map((group) => {
    let best = group[0];
    for (const h of group) if (h.perpDistM < best.perpDistM) best = h;
    // If at a corner vertex (multiple segments nearly tied for closest), allow all nearly-tied bearings.
    const bearings = [best.bearing];
    for (const h of group) {
      if (Math.abs(h.perpDistM - best.perpDistM) <= 0.5 && Math.abs(h.distanceM - best.distanceM) <= 1) {
        if (!bearings.some((brg) => angleDiffDeg(brg, h.bearing) < 5)) bearings.push(h.bearing);
      }
    }
    return { distanceM: best.distanceM, perpDistM: best.perpDistM, bearings };
  });
}

function parseBearingValue(token: string): number | undefined {
  if (/^-?\d+(?:\.\d+)?$/.test(token)) {
    const n = Number(token);
    if (Number.isFinite(n)) return ((n % 360) + 360) % 360;
  }
  return CARDINAL_DEG[token];
}

function directionMatches(
  rawTag: string | undefined,
  travelAlongWay: 'forward' | 'backward',
  routeBearing: number,
): boolean {
  if (!rawTag) return true;
  const tokens = rawTag
    .toLowerCase()
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!tokens.length) return true;

  for (const t of tokens) {
    if (t === 'both' || t === 'all') return true;
    if (t === 'forward' && travelAlongWay === 'forward') return true;
    if (t === 'backward' && travelAlongWay === 'backward') return true;
    const deg = parseBearingValue(t);
    if (deg !== undefined && angleDiffDeg(deg, routeBearing) <= MAX_DIR_BEARING_DIFF_DEG) return true;
  }
  return false;
}

function onewayAllows(way: OverpassWay, travelAlongWay: 'forward' | 'backward'): boolean {
  const ow = way.tags?.oneway?.trim().toLowerCase();
  if (ow === 'yes' || ow === 'true' || ow === '1') return travelAlongWay === 'forward';
  if (ow === '-1' || ow === 'reverse') return travelAlongWay === 'backward';
  return true;
}

function wayDisplayName(way: OverpassWay): string | undefined {
  const name = way.tags?.name?.trim();
  if (name) return shortRoadName(name);
  const ref = way.tags?.ref?.trim();
  if (ref) return normalizeRef(ref);
  return undefined;
}

function isSignalControlNode(tags: Record<string, string>): boolean {
  if (tags.highway === 'traffic_signals') return true;
  if (tags.highway === 'crossing' && (tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes')) return true;
  return false;
}

function isControlNode(tags: Record<string, string> | undefined): boolean {
  if (!tags) return false;
  const hw = tags.highway;
  if (hw === 'traffic_signals' || hw === 'stop' || hw === 'give_way') return true;
  return hw === 'crossing' && (tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes');
}

function classifyControl(tags: Record<string, string>, hasCrossingWay: boolean): TrafficControlKind | undefined {
  if (tags.highway === 'stop') return tags.stop === 'all' ? 'all-way-stop' : 'stop-sign';
  if (tags.highway === 'give_way') return 'yield';
  if (isSignalControlNode(tags)) {
    const pedTagged =
      tags.highway === 'crossing' ||
      tags.crossing === 'traffic_signals' ||
      tags['crossing:signals'] === 'yes' ||
      tags.traffic_signals === 'pedestrian_crossing';
    if (pedTagged && !hasCrossingWay) return 'pedestrian-signal';
    return 'signal';
  }
  return undefined;
}

/**
 * Matches raw Overpass nodes and parent ways to a route candidate.
 * Pure function exported for unit tests.
 */
export function matchControls(
  route: Pick<RouteCandidate, 'points' | 'roadSections'>,
  nodes: readonly OverpassNode[],
  ways: readonly OverpassWay[],
): TrafficControl[] {
  if (route.points.length < 2 || !nodes.length) return [];

  const waysByNode = indexParentWays(nodes, ways);
  const rawMatches: TrafficControl[] = [];

  for (const node of nodes) {
    const tags = node.tags;
    if (!isControlNode(tags)) continue;
    const parentRefs = waysByNode.get(node.id);
    if (!parentRefs?.length) continue;

    const passes = projectOntoRoute({ lat: node.lat, lng: node.lon }, route.points);
    if (!passes.length) continue;

    for (const pass of passes) {
      if (pass.distanceM < START_EXCLUSION_M) continue;
      if (roadKindAt(route.roadSections, pass.distanceM) === 'motorway') continue;

      let bestAlign:
        | {
            way: OverpassWay;
            routeBrg: number;
            travelAlongWay: 'forward' | 'backward';
            diff: number;
            onewayOk: boolean;
          }
        | undefined;

      const parentBearings = parentRefs.map((ref) => ({
        way: ref.way,
        bearings: wayBearingsAt(ref.way, ref.index),
      }));

      for (const routeBrg of pass.bearings) {
        for (const pb of parentBearings) {
          for (const wBrg of pb.bearings) {
            const diffFwd = angleDiffDeg(wBrg, routeBrg);
            const diffBwd = angleDiffDeg((wBrg + 180) % 360, routeBrg);
            const diff = Math.min(diffFwd, diffBwd);
            if (diff > MAX_BEARING_DIFF_DEG) continue;
            const travelAlongWay = diffFwd <= diffBwd ? 'forward' : 'backward';
            const onewayOk = onewayAllows(pb.way, travelAlongWay);
            if (
              !bestAlign ||
              (onewayOk && !bestAlign.onewayOk) ||
              (onewayOk === bestAlign.onewayOk && diff < bestAlign.diff)
            ) {
              bestAlign = { way: pb.way, routeBrg, travelAlongWay, diff, onewayOk };
            }
          }
        }
      }

      if (!bestAlign || !bestAlign.onewayOk) continue;

      const isSig = isSignalControlNode(tags!);
      const dirTag = isSig
        ? tags!['traffic_signals:direction'] ?? tags!.direction
        : tags!.direction ?? tags!['stop:direction'] ?? tags!['traffic_signals:direction'];
      if (!directionMatches(dirTag, bestAlign.travelAlongWay, bestAlign.routeBrg)) continue;

      // Any vehicular parent way whose bearing is NOT along the matched route bearing is a crossing street.
      const crossingWays = parentBearings.filter((pb) => {
        if (pb.way.id === bestAlign!.way.id || !pb.bearings.length) return false;
        return pb.bearings.every((wBrg) => {
          const d = Math.min(angleDiffDeg(wBrg, bestAlign!.routeBrg), angleDiffDeg((wBrg + 180) % 360, bestAlign!.routeBrg));
          return d > MAX_BEARING_DIFF_DEG;
        });
      });

      const kind = classifyControl(tags!, crossingWays.length > 0);
      if (!kind) continue;

      const crossStreet = crossingWays.map((cw) => wayDisplayName(cw.way)).find(Boolean);
      rawMatches.push({
        lat: node.lat,
        lng: node.lon,
        distanceM: pass.distanceM,
        kind,
        ...(crossStreet ? { crossStreet } : {}),
      });
    }
  }

  if (!rawMatches.length) return [];
  rawMatches.sort((a, b) => a.distanceM - b.distanceM);

  // Cluster controls within ~35 m along the route (dual-carriageway signals -> 1 intersection control).
  const clustered: TrafficControl[] = [];
  let clusterStart = rawMatches[0].distanceM;
  let best = rawMatches[0];
  let crossStreet = rawMatches[0].crossStreet;

  for (let i = 1; i < rawMatches.length; i++) {
    const c = rawMatches[i];
    if (c.distanceM - clusterStart <= CLUSTER_RADIUS_M) {
      if (CONTROL_PRIORITY[c.kind] > CONTROL_PRIORITY[best.kind]) {
        best = c;
        if (c.crossStreet) crossStreet = c.crossStreet;
      } else if (!crossStreet && c.crossStreet) {
        crossStreet = c.crossStreet;
      }
    } else {
      clustered.push({
        lat: best.lat,
        lng: best.lng,
        distanceM: clusterStart,
        kind: best.kind,
        ...(crossStreet ? { crossStreet } : {}),
      });
      clusterStart = c.distanceM;
      best = c;
      crossStreet = c.crossStreet;
    }
  }
  clustered.push({
    lat: best.lat,
    lng: best.lng,
    distanceM: clusterStart,
    kind: best.kind,
    ...(crossStreet ? { crossStreet } : {}),
  });

  return clustered;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Sets `likelyStop = true` on turn maneuvers within ~30 m of a stop sign or
 * all-way stop. Never flips `true -> false` because OSM coverage is incomplete.
 */
export function applyControlStopsToManeuvers(route: RouteCandidate): void {
  const controls = route.trafficControls;
  if (!controls?.length) return;
  const stops = controls.filter((c) => c.kind === 'stop-sign' || c.kind === 'all-way-stop');
  if (!stops.length) return;
  const TURN_MANEUVERS = new Set<ManeuverType>([
    'turn-left',
    'turn-right',
    'sharp-left',
    'sharp-right',
    'keep-left',
    'keep-right',
  ]);
  for (const m of route.maneuvers) {
    if (m.likelyStop || !TURN_MANEUVERS.has(m.type)) continue;
    if (stops.some((s) => Math.abs(s.distanceM - m.distanceM) <= TURN_STOP_RADIUS_M)) {
      m.likelyStop = true;
    }
  }
}

interface ChunkSpec {
  key: string;
  query: string;
}

/**
 * Populates `route.trafficControls` on each candidate (mutates the routes).
 * Returns a single warning string if any candidate failed or exceeded caps.
 */
export async function addTrafficControls(
  routes: RouteCandidate[],
  opts: { fetcher?: OverpassFetcher; signal?: AbortSignal; deadlineMs?: number } = {},
): Promise<string | undefined> {
  if (!routes.length) return undefined;

  const fetcher = opts.fetcher ?? defaultOverpassFetcher;
  const deadline = AbortSignal.timeout(opts.deadlineMs ?? DEADLINE_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;

  const plans = routes.map((route) => {
    const spans = nonMotorwaySpans(route);
    const nonMotorwayM = spans.reduce((s, x) => s + (x.end - x.start), 0);
    const pieces: Array<{ pts: LatLng[]; lenM: number }> = [];
    for (const span of spans) {
      const raw = extractSpanPoints(route.points, span.start, span.end);
      if (raw.length < 2) continue;
      const simple = simplifyPolyline(raw, SIMPLIFY_TOLERANCE_M);
      for (const pts of splitPolylineChunks(simple)) {
        let lenM = 0;
        for (let i = 1; i < pts.length; i++) lenM += haversineM(pts[i - 1], pts[i]);
        pieces.push({ pts, lenM });
      }
    }
    // Pack a route's non-motorway pieces (e.g. urban start + urban end around a motorway) into shared Overpass calls.
    const chunks: ChunkSpec[] = [];
    let group: LatLng[][] = [];
    let groupPts = 0;
    let groupLenM = 0;
    const flush = () => {
      if (!group.length) return;
      chunks.push({ key: chunkCacheKey(group), query: buildOverpassQuery(group) });
      group = [];
      groupPts = 0;
      groupLenM = 0;
    };
    for (const piece of pieces) {
      if (group.length > 0 && (groupPts + piece.pts.length > CHUNK_MAX_POINTS || groupLenM + piece.lenM > CHUNK_MAX_M)) {
        flush();
      }
      group.push(piece.pts);
      groupPts += piece.pts.length;
      groupLenM += piece.lenM;
    }
    flush();
    return { route, nonMotorwayM, chunks, skipped: false };
  });

  // Enforce per-request caps (~250 km non-motorway, <= 6 Overpass calls) while sharing chunks across candidates.
  let totalNonMotorwayM = 0;
  let plannedCalls = 0;
  const queuedKeys = new Set<string>();
  const toFetch: ChunkSpec[] = [];

  for (const p of plans) {
    if (!p.chunks.length) continue;
    const missingForPlan = p.chunks.filter((c) => chunkCache.get(c.key) === undefined && !queuedKeys.has(c.key));
    if (
      totalNonMotorwayM + p.nonMotorwayM > MAX_NON_MOTORWAY_M ||
      plannedCalls + missingForPlan.length > MAX_OVERPASS_CALLS
    ) {
      p.skipped = true;
      continue;
    }
    totalNonMotorwayM += p.nonMotorwayM;
    plannedCalls += missingForPlan.length;
    for (const c of missingForPlan) {
      queuedKeys.add(c.key);
      toFetch.push(c);
    }
  }

  // Fetch missing chunks sequentially (polite pacing + early stop on deadline or open circuit breakers).
  const fetched = new Map<string, ParsedChunk>();
  for (const chunk of toFetch) {
    if (signal.aborted) break;
    const cached = chunkCache.get(chunk.key);
    if (cached) {
      fetched.set(chunk.key, cached);
      continue;
    }
    try {
      let pending = inflightChunks.get(chunk.key);
      if (!pending) {
        pending = fetcher(chunk.query, signal)
          .then((resp) => {
            const parsed = parseOverpassResponse(resp);
            chunkCache.set(chunk.key, parsed);
            return parsed;
          })
          .finally(() => {
            inflightChunks.delete(chunk.key);
          });
        inflightChunks.set(chunk.key, pending);
      }
      const res = await pending;
      if (res) fetched.set(chunk.key, res);
    } catch {
      // Never throw; if all Overpass endpoints are in cool-down, stop trying remaining chunks.
      const now = Date.now();
      if (!opts.fetcher && ENDPOINTS.every((e) => (endpointBlockedUntil.get(e) ?? 0) > now)) break;
    }
  }

  let degraded = false;
  for (const p of plans) {
    if (p.skipped) {
      delete p.route.trafficControls;
      degraded = true;
      continue;
    }
    if (!p.chunks.length) {
      p.route.trafficControls = [];
      continue;
    }
    const resolved: ParsedChunk[] = [];
    let complete = true;
    for (const c of p.chunks) {
      const data = chunkCache.get(c.key) ?? fetched.get(c.key);
      if (!data) {
        complete = false;
        break;
      }
      resolved.push(data);
    }
    if (!complete) {
      delete p.route.trafficControls;
      degraded = true;
      continue;
    }

    const nodeMap = new Map<number, OverpassNode>();
    const wayMap = new Map<number, OverpassWay>();
    for (const chunk of resolved) {
      for (const n of chunk.nodes) nodeMap.set(n.id, n);
      for (const w of chunk.ways) wayMap.set(w.id, w);
    }
    p.route.trafficControls = matchControls(p.route, [...nodeMap.values()], [...wayMap.values()]);
    applyControlStopsToManeuvers(p.route);
  }

  return degraded ? TRAFFIC_CONTROLS_WARNING : undefined;
}
