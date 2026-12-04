/**
 * WORKSTREAM B: OpenStreetMap traffic controls (stop signs, traffic lights, yields).
 *
 * Queries the public Overpass API around the non-motorway stretches of the
 * route candidates, matches nodes to each route polyline by proximity +
 * parent-way bearing + direction tags, clusters dual-carriageway signals per
 * intersection, and fills `RouteCandidate.trafficControls`.
 *
 * Designed to run in both Node and Cloudflare Workers: plain fetch only, all
 * module state is per isolate and bounded (see "Memory" below).
 *
 * Corridor planning (one deduplicated corridor for all candidates)
 *  - Alternatives share most of their roads. Each candidate's non-motorway
 *    geometry is sampled every COVER_SAMPLE_M and checked against (a) the
 *    corridors of cached chunks (global spatial index) and (b) the corridors
 *    already planned for higher-ranked candidates in this request. Only the
 *    uncovered stretches become new Overpass "pieces", and pieces of several
 *    candidates are packed into shared calls. Five similar candidates cost
 *    about as many calls as one or two, and a later request reuses any cached
 *    corridor even when candidate order or chunk boundaries change.
 *  - Coverage guarantee: a chunk asks for nodes within AROUND_RADIUS_M (25 m)
 *    of its simplified polyline. A route sample within COVER_TOL_M (9 m) of it,
 *    plus half the sample spacing (4 m), plus the match radius (12 m) is 25 m,
 *    so every node the matcher could use for that route is in the chunk.
 *
 * Caps (decided for long trips)
 *  - At most MAX_OVERPASS_CALLS (8) new calls per request, each <= CHUNK_MAX_M
 *    (30 km) and <= CHUNK_MAX_POINTS (150) polyline points: up to ~240 km of new
 *    non-motorway corridor per request (less on winding roads). This is the only
 *    budget; cached corridor is free.
 *  - Candidates are planned whole, in rank order (the caller sorts fixed/eco/
 *    fastest first). A candidate that doesn't fit is skipped by design and gets
 *    `undefined` with TRAFFIC_CONTROLS_SKIPPED_WARNING; leftover budget warms the
 *    cache for the first skipped one, so retries converge (each retry only pays
 *    for corridor that is still missing). Warm-up chunks run in the background
 *    once the planned chunks are in: the response never waits for them.
 *  - Long trips are mostly motorway with short town stretches: chunking works on
 *    contiguous non-motorway spans, and spans shorter than MIN_INTERIOR_SPAN_M
 *    between two motorway sections (interchange connectors) are skipped.
 *  - CPU guard: a candidate with more than MAX_CANDIDATE_QUERY_M (600 km) of
 *    non-motorway road is skipped without planning.
 *
 * Fetching
 *  - Endpoint order: a latency EWMA of recent successes per endpoint (unknown
 *    endpoints use UNKNOWN_LATENCY_MS, ties by preference), plus a penalty per
 *    call already running there. Calls start at most once per PACE_MS per endpoint.
 *  - The best endpoint starts immediately. When its latency is unknown or above
 *    RACE_FROM_START_ABOVE_MS, the second-best starts at t=0 too (a race), unless
 *    the stage has more chunks in flight than usable endpoints (they then fan out
 *    one per endpoint); otherwise a hedge starts after 2x its EWMA (HEDGE_MIN_MS..HEDGE_MAX_MS).
 *    Pacers are FIFO queues: a cancelled hedge that was still waiting for its slot
 *    leaves the queue without using one.
 *    An error fails over to the next endpoint at once. The first answer wins
 *    and the other attempts are cancelled.
 *  - Circuit breaker, per endpoint (one endpoint never blocks another):
 *    breaker events are HTTP 429/5xx, time-outs, unreachable (DNS), non-JSON
 *    bodies (HTML served with 200) and `remark` runtime errors. Each opens that
 *    endpoint for BREAKER_BASE_COOLDOWN_MS, doubling per consecutive event up to
 *    BREAKER_MAX_COOLDOWN_MS (429: at least BREAKER_RATE_LIMIT_COOLDOWN_MS). After
 *    the cool-down the endpoint is half-open: one probe at a time; a success
 *    closes it, a failure re-opens it for longer.
 *  - Our own cancellations (lost race, deadline, client gone) and local pacer
 *    rejections are not breaker events. A cancellation after SLOW_CANCEL_MS
 *    raises that endpoint's EWMA, and SLOW_STRIKES_TO_TRIP such slow
 *    cancellations in a row count as one breaker event (an endpoint that hangs
 *    on every request is found even though we always cancel it).
 *  - Budget: the stage returns as soon as every chunk has answered. It waits at
 *    most SOFT_DEADLINE_MS (6 s), extended up to DEADLINE_MS (8 s) only while the
 *    caller's other work (elevation) is still running. At the deadline we stop
 *    waiting, but calls already in flight keep going (bounded by
 *    CHUNK_TASK_MAX_MS) and warm the cache. Shared in-flight calls are aborted
 *    only when every waiting request has gone away.
 *  - Right on red (Mapillary) runs after matching with its own MAPILLARY_BUDGET_MS,
 *    stretched while elevation is still running (it overlaps that wait). Its
 *    window is clamped to what is left of DEADLINE_MS, so the whole stage never
 *    runs past the hard cap; with less than MIN_MAPILLARY_WINDOW_MS left no
 *    Mapillary call is started (the NYC city rule still applies, it is offline).
 *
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
import {
  MinInterval,
  normalizeRef,
  roadKindAt,
  SharedInflight,
  shortRoadName,
  TtlLru,
  UpstreamError,
  USER_AGENT,
} from './routingShared';
import { keepAlive } from './keepAlive';
import {
  MAX_MAPILLARY_CALLS,
  populateRightOnRed,
  resetMapillaryCache,
  type LightOsmFeatures,
  type MapillaryFetcher,
  type TurnOnRedSource,
} from './signalEstimates';

/**
 * Overpass endpoints in order of preference (ties in expected latency go to the earlier one). Each has its own
 * pacing and breaker. openstreetmap.fr is the most reliable mirror in practice; private.coffee often fails DNS,
 * so it is tried last.
 */
export const OVERPASS_ENDPOINTS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
] as const;

// Timing
const PACE_MS = 1_000;
const MAX_ACTIVE_PER_ENDPOINT = 2;
const REQUEST_TIMEOUT_MS = 7_000;
const OVERPASS_QUERY_TIMEOUT_S = 7;
const CHUNK_TASK_MAX_MS = 15_000;
/** Overpass wait once elevation is done; suburb corridors often answer in 5-6 s. */
const SOFT_DEADLINE_MS = 6_000;
/** Hard cap for the stage's upstream waits (Overpass + right on red). */
const DEADLINE_MS = 8_000;
/** Right-on-red lookups (Mapillary) once controls are matched; stretched while elevation still runs. */
const MAPILLARY_BUDGET_MS = 1_500;
/** Below this much time left before DEADLINE_MS a Mapillary round trip can't finish, so none is started. */
const MIN_MAPILLARY_WINDOW_MS = 250;

// Endpoint health & selection
const BREAKER_BASE_COOLDOWN_MS = 10_000;
const BREAKER_MAX_COOLDOWN_MS = 120_000;
const BREAKER_RATE_LIMIT_COOLDOWN_MS = 30_000;
const SLOW_CANCEL_MS = 3_000;
const SLOW_STRIKES_TO_TRIP = 2;
const LATENCY_EWMA_ALPHA = 0.3;
const UNKNOWN_LATENCY_MS = 2_500;
/** Expected latency added per call already running on an endpoint (spreads concurrent chunks). */
const ACTIVE_PENALTY_MS = 400;
const RACE_FROM_START_ABOVE_MS = 2_000;
const HEDGE_MIN_MS = 1_000;
const HEDGE_MAX_MS = 2_500;
/** Parallel chunk fetches when a custom fetcher is injected (tests). */
const MAX_PARALLEL_CUSTOM = 6;

// Corridor & caps
const MAX_OVERPASS_CALLS = 8;
const CHUNK_MAX_M = 30_000;
const CHUNK_MAX_POINTS = 150;
const MAX_CANDIDATE_QUERY_M = 600_000;
const MIN_INTERIOR_SPAN_M = 150;
const SIMPLIFY_TOLERANCE_M = 8;
const AROUND_RADIUS_M = 25;
const COVER_SAMPLE_M = 8;
const COVER_TOL_M = 9;
const COVER_PAD_M = 40;
const UNCOVERED_MERGE_GAP_M = 250;

// Cache (memory budget for a 128 MB Worker isolate; see approxChunkBytes)
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const CACHE_MAX_ENTRIES = 2_000;
const CACHE_MAX_BYTES = 12 * 1024 * 1024;

// Matching
const MAX_MATCH_DIST_M = 12;
/** Service roads (driveways, parking aisles, frontage lanes) must be this close to count as the route's road. */
const SERVICE_MAX_MATCH_DIST_M = 4;
const MAX_BEARING_DIFF_DEG = 35;
const MAX_DIR_BEARING_DIFF_DEG = 45;
const START_EXCLUSION_M = 15;
const CLUSTER_RADIUS_M = 35;
const PASS_SEPARATION_M = 40;
const TURN_STOP_RADIUS_M = 30;
const APPROACH_LOOKBACK_M = 30;

export const TRAFFIC_CONTROLS_WARNING =
  'Stop signs and traffic lights could not be loaded for this route; stop estimates use turn data only.';
/** Some candidates have their stop signs and lights, others don't: don't make it sound like the shown route failed. */
export const TRAFFIC_CONTROLS_PARTIAL_WARNING =
  'Stop signs and traffic lights could not be loaded for some route options; their stop estimates are approximate. Refresh to try again.';
export const TRAFFIC_CONTROLS_SKIPPED_WARNING =
  'Stop signs and traffic lights were skipped on some long stretches to keep planning fast; stop estimates there use turn data only. Refresh to load more.';

/** `traffic_signals=*` values that are not a stop-and-wait intersection light. */
const NON_INTERSECTION_SIGNALS = new Set(['level_crossing', 'emergency', 'ramp_meter', 'blinker']);
const OVERPASS_FAILURE_REMARK = /runtime error|timed out|out of memory/i;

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
  remark?: string;
}

export interface OverpassFetchHints {
  /**
   * Chunk fetches this stage has running or queued, this one included. When there are more of them than usable
   * endpoints, every endpoint already gets its own chunk, so a second endpoint is not raced from t=0 (the hedge
   * timer still covers a slow leader).
   */
  concurrent?: number;
}

export type OverpassFetcher = (query: string, signal?: AbortSignal, hints?: OverpassFetchHints) => Promise<OverpassResponse>;

export interface ParsedChunk {
  nodes: OverpassNode[];
  ways: OverpassWay[];
  /** Query polyline pieces as flat [lat, lng, lat, lng, ...] (indexed for corridor coverage). */
  corridor: Float64Array[];
  /** Estimated heap bytes, including this chunk's share of the corridor index. */
  bytes: number;
}

// ---------------------------------------------------------------------------
// Corridor index: which cached/planned query polylines cover a point
// ---------------------------------------------------------------------------

const M_PER_DEG = 111_195.08;
const DEG = Math.PI / 180;
const CELL_DEG = 0.004; // ~445 m north-south
const cellKeyOf = (lat: number, lng: number) => Math.floor(lat / CELL_DEG) * 100_000 + Math.floor(lng / CELL_DEG);

/** Distance in meters from (lat, lng) to segment `seg` of a flat [lat, lng, ...] polyline. */
function segDistM(lat: number, lng: number, a: Float64Array, seg: number): number {
  const kx = M_PER_DEG * Math.cos(lat * DEG);
  const i = seg * 2;
  const ax = (a[i + 1] - lng) * kx;
  const ay = (a[i] - lat) * M_PER_DEG;
  const dx = (a[i + 3] - a[i + 1]) * kx;
  const dy = (a[i + 2] - a[i]) * M_PER_DEG;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

interface CorridorSlot {
  key: string;
  token: unknown;
  pieces: readonly Float64Array[];
  cells: number[];
  registrations: number;
}

interface CorridorHit {
  key: string;
  slot: number;
  ref: number;
}

/** Grid of polyline segments (cell ~450 m) answering "is this point within X m of a corridor?". */
class CorridorIndex {
  private readonly cells = new Map<number, number[]>();
  private readonly slots: Array<CorridorSlot | undefined> = [];
  private readonly slotByKey = new Map<string, number>();
  private readonly freeSlots: number[] = [];
  registrations = 0;

  get size(): number {
    return this.slotByKey.size;
  }

  /** Registers `pieces` under `key`; returns the number of cell registrations. */
  add(key: string, token: unknown, pieces: readonly Float64Array[]): number {
    this.remove(key);
    const slot = this.freeSlots.pop() ?? this.slots.length;
    const used = new Set<number>();
    let registrations = 0;
    for (let pi = 0; pi < pieces.length; pi++) {
      const a = pieces[pi];
      for (let i = 0; i + 3 < a.length; i += 2) {
        const ref = pi * 65_536 + i / 2;
        const lat1 = a[i];
        const lng1 = a[i + 1];
        const dLat = a[i + 2] - lat1;
        const dLng = a[i + 3] - lng1;
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dLat), Math.abs(dLng)) / (CELL_DEG / 2)));
        let prev = NaN;
        for (let s = 0; s <= steps; s++) {
          const c = cellKeyOf(lat1 + (dLat * s) / steps, lng1 + (dLng * s) / steps);
          if (c === prev) continue;
          prev = c;
          let list = this.cells.get(c);
          if (!list) this.cells.set(c, (list = []));
          list.push(slot, ref);
          used.add(c);
          registrations++;
        }
      }
    }
    this.slots[slot] = { key, token, pieces, cells: [...used], registrations };
    this.slotByKey.set(key, slot);
    this.registrations += registrations;
    return registrations;
  }

  /** Removes `key` (only when it still holds `token`, if one is given). */
  remove(key: string, token?: unknown): void {
    const slot = this.slotByKey.get(key);
    if (slot === undefined) return;
    const s = this.slots[slot]!;
    if (token !== undefined && s.token !== token) return;
    for (const c of s.cells) {
      const list = this.cells.get(c);
      if (!list) continue;
      const kept: number[] = [];
      for (let i = 0; i < list.length; i += 2) if (list[i] !== slot) kept.push(list[i], list[i + 1]);
      if (kept.length) this.cells.set(c, kept);
      else this.cells.delete(c);
    }
    this.registrations -= s.registrations;
    this.slots[slot] = undefined;
    this.freeSlots.push(slot);
    this.slotByKey.delete(key);
  }

  clear(): void {
    this.cells.clear();
    this.slots.length = 0;
    this.slotByKey.clear();
    this.freeSlots.length = 0;
    this.registrations = 0;
  }

  /** A corridor within `tolM` of the point, preferring `hint` (the previous sample's hit). */
  find(lat: number, lng: number, tolM: number, accept: (key: string) => boolean, hint?: CorridorHit): CorridorHit | undefined {
    if (hint) {
      const s = this.slots[hint.slot];
      if (s && s.key === hint.key) {
        const pi = Math.floor(hint.ref / 65_536);
        const seg = hint.ref % 65_536;
        const a = s.pieces[pi];
        const nSeg = a.length / 2 - 1;
        for (let k = Math.max(0, seg - 1); k <= Math.min(nSeg - 1, seg + 2); k++) {
          if (segDistM(lat, lng, a, k) <= tolM) return { key: s.key, slot: hint.slot, ref: pi * 65_536 + k };
        }
      }
    }
    const ci = Math.floor(lat / CELL_DEG);
    const cj = Math.floor(lng / CELL_DEG);
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        const list = this.cells.get((ci + di) * 100_000 + (cj + dj));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          const s = this.slots[list[i]];
          if (!s || !accept(s.key)) continue;
          const ref = list[i + 1];
          if (segDistM(lat, lng, s.pieces[Math.floor(ref / 65_536)], ref % 65_536) <= tolM) {
            return { key: s.key, slot: list[i], ref };
          }
        }
      }
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Cache, endpoints, pacing & circuit breaker
// ---------------------------------------------------------------------------

/*
 * Heap cost, measured with Node 24 (--expose-gc, heapUsed + arrayBuffers) on
 * parsed, sanitized chunks: ~150 B per control node (with its few kept tags),
 * ~330 B per way + ~90 B per kept geometry vertex (vertex object + node id),
 * corridor polylines at 16 B per point + ~100 B per piece, and ~40 B per index
 * cell registration. The old estimate (24 B per vertex) was ~2.5-3x low.
 */
const NODE_BYTES = 160;
const WAY_BYTES = 340;
const WAY_VERTEX_BYTES = 96;
const CORRIDOR_PIECE_BYTES = 120;
const CORRIDOR_POINT_BYTES = 16;
const INDEX_REGISTRATION_BYTES = 40;
const CHUNK_BASE_BYTES = 400;

function chunkDataBytes(c: Pick<ParsedChunk, 'nodes' | 'ways' | 'corridor'>): number {
  let b = CHUNK_BASE_BYTES + c.nodes.length * NODE_BYTES;
  for (const w of c.ways) b += WAY_BYTES + (w.geometry?.length ?? 0) * WAY_VERTEX_BYTES;
  for (const p of c.corridor) b += CORRIDOR_PIECE_BYTES + (p.length / 2) * CORRIDOR_POINT_BYTES;
  return b;
}

const corridorIndex = new CorridorIndex();
const chunkCache = new TtlLru<ParsedChunk>(CACHE_MAX_ENTRIES, CACHE_TTL_MS, CACHE_MAX_BYTES, (c) => c.bytes, (key, value) =>
  corridorIndex.remove(key, value),
);
let sharedChunks = new SharedInflight<ParsedChunk>();
/** Bumped by reset so background fetches from an earlier generation never write into the cache. */
let generation = 0;
/** Aborted by reset: stops background warming and hedges of an earlier generation. */
let lifetime = new AbortController();

interface EndpointState {
  url: string;
  rank: number;
  pace: MinInterval;
  active: number;
  /** Breaker: open until this time once `failures` > 0; half-open after it (one probe at a time). */
  blockedUntil: number;
  /** Consecutive breaker events (0 = closed); drives the escalating cool-down. */
  failures: number;
  probing: boolean;
  /** EWMA of recent latencies, ms (successes, plus lower bounds from slow cancellations and time-outs). */
  ewmaMs?: number;
  /** Consecutive cancellations after SLOW_CANCEL_MS. */
  slowStrikes: number;
}

const makeEndpoints = (paceMs: number): EndpointState[] =>
  OVERPASS_ENDPOINTS.map((url, rank) => ({
    url,
    rank,
    pace: new MinInterval(paceMs),
    active: 0,
    blockedUntil: 0,
    failures: 0,
    probing: false,
    slowStrikes: 0,
  }));

let endpoints = makeEndpoints(PACE_MS);

/** Per-control OSM metadata and right-on-red provenance kept out of the wire contract. */
export const controlOsmFeatures = new WeakMap<TrafficControl, LightOsmFeatures>();
export const controlTurnOnRedSources = new WeakMap<TrafficControl, TurnOnRedSource>();

/** Test hook: clears cached chunks, the corridor index, circuit breakers, latency stats, in-flight work and pacer queues. */
export function resetTrafficControlsState(opts: { paceMs?: number } = {}): void {
  generation++;
  lifetime.abort();
  lifetime = new AbortController();
  chunkCache.clear();
  corridorIndex.clear();
  resetMapillaryCache();
  sharedChunks = new SharedInflight<ParsedChunk>();
  endpoints = makeEndpoints(opts.paceMs ?? PACE_MS);
}

/** Diagnostics (tests, memory checks). */
export function trafficControlsCacheStats(): { entries: number; bytes: number; indexed: number; registrations: number } {
  return { entries: chunkCache.size, bytes: chunkCache.byteSize, indexed: corridorIndex.size, registrations: corridorIndex.registrations };
}

export type EndpointBreakerState = 'closed' | 'open' | 'half-open';

const breakerState = (e: EndpointState, now = Date.now()): EndpointBreakerState =>
  e.failures === 0 ? 'closed' : e.blockedUntil > now ? 'open' : 'half-open';

/** Endpoint health (tests, diagnostics). `blocked` = no new call may start there right now. */
export function overpassEndpointStatus(now = Date.now()): Array<{
  url: string;
  blocked: boolean;
  state: EndpointBreakerState;
  active: number;
  failures: number;
  slowStrikes: number;
  ewmaMs?: number;
}> {
  return endpoints.map((e) => ({
    url: e.url,
    blocked: !isUsable(e, now),
    state: breakerState(e, now),
    active: e.active,
    failures: e.failures,
    slowStrikes: e.slowStrikes,
    ewmaMs: e.ewmaMs,
  }));
}

/** Closed, or half-open with no probe running. */
function isUsable(e: EndpointState, now = Date.now()): boolean {
  const state = breakerState(e, now);
  return state === 'closed' || (state === 'half-open' && !e.probing);
}

const expectedLatencyMs = (e: EndpointState) => e.ewmaMs ?? UNKNOWN_LATENCY_MS;

/** Usable endpoints, best first: closed before half-open, then expected latency + load, then preference. */
function rankedEndpoints(now = Date.now()): EndpointState[] {
  const score = (e: EndpointState) => expectedLatencyMs(e) + e.active * ACTIVE_PENALTY_MS;
  return endpoints
    .filter((e) => isUsable(e, now))
    .sort((a, b) => Number(a.failures > 0) - Number(b.failures > 0) || score(a) - score(b) || a.rank - b.rank);
}

const availableEndpoints = (now = Date.now()) => endpoints.filter((e) => isUsable(e, now));

function allBlockedError(): UpstreamError {
  return new UpstreamError('Overpass API rate limit cool-down', 'Overpass', 429, 'ALL_BLOCKED');
}

const isAllBlocked = (err: unknown) => err instanceof UpstreamError && err.providerCode === 'ALL_BLOCKED';

/** True for failures that say "this endpoint is unhealthy right now" (never for local pacing or our own cancellation). */
export function isOverpassBreakerEvent(err: unknown): boolean {
  if (!(err instanceof UpstreamError) || err.provider !== 'Overpass') return false;
  if (err.providerCode === 'CANCELLED' || err.providerCode === 'ALL_BLOCKED') return false;
  if (err.status === 429 || (err.status !== undefined && err.status >= 500)) return true;
  return err.providerCode === 'TIMEOUT' || err.providerCode === 'UNREACHABLE' || err.providerCode === 'BAD_BODY' || err.providerCode === 'REMARK';
}

const isCancellation = (err: unknown) => err instanceof UpstreamError && err.provider === 'Overpass' && err.providerCode === 'CANCELLED';

function blendLatency(e: EndpointState, sampleMs: number, lowerBound: boolean): void {
  if (e.ewmaMs === undefined) e.ewmaMs = sampleMs;
  else {
    const blended = LATENCY_EWMA_ALPHA * sampleMs + (1 - LATENCY_EWMA_ALPHA) * e.ewmaMs;
    // A lower bound (we never saw the answer) may only make the estimate worse.
    e.ewmaMs = lowerBound ? Math.max(e.ewmaMs, blended) : blended;
  }
}

function recordSuccess(e: EndpointState, latencyMs: number): void {
  e.failures = 0;
  e.blockedUntil = 0;
  e.slowStrikes = 0;
  blendLatency(e, latencyMs, false);
}

function openBreaker(e: EndpointState, err?: unknown): void {
  e.failures++;
  e.slowStrikes = 0;
  let cooldown = Math.min(BREAKER_MAX_COOLDOWN_MS, BREAKER_BASE_COOLDOWN_MS * 2 ** (e.failures - 1));
  if (err instanceof UpstreamError && err.status === 429) cooldown = Math.max(cooldown, BREAKER_RATE_LIMIT_COOLDOWN_MS);
  e.blockedUntil = Math.max(e.blockedUntil, Date.now() + cooldown);
}

/** Our own cancellation of a sent call: not a failure, but a slow one is a health signal. */
function recordCancellation(e: EndpointState, elapsedMs: number): void {
  if (elapsedMs < SLOW_CANCEL_MS) return;
  blendLatency(e, elapsedMs * 1.25, true); // it would have taken longer than this
  if (++e.slowStrikes >= SLOW_STRIKES_TO_TRIP) openBreaker(e);
}

/** Rejects as soon as `signal` aborts, even when `p` ignores the signal. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(new Error('aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** One POST to one endpoint, with its own time-out. Validates the body before anyone can cache it. */
async function fetchOverpassOnce(url: string, query: string, signal: AbortSignal): Promise<OverpassResponse> {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, REQUEST_TIMEOUT_MS);
  const onAbort = () => ac.abort();
  if (signal.aborted) ac.abort();
  else signal.addEventListener('abort', onAbort, { once: true });

  let status = 0;
  let text = '';
  try {
    const res = await raceAbort(
      fetch(url, {
        method: 'POST',
        signal: ac.signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ data: query }).toString(),
      }),
      ac.signal,
    );
    status = res.status;
    text = await raceAbort(res.text(), ac.signal);
  } catch (err) {
    if (timedOut) {
      throw new UpstreamError(`Overpass did not answer within ${Math.round(REQUEST_TIMEOUT_MS / 1000)} s`, 'Overpass', undefined, 'TIMEOUT');
    }
    if (signal.aborted) throw new UpstreamError('Overpass request was cancelled', 'Overpass', undefined, 'CANCELLED');
    const reason = err instanceof Error ? err.message : String(err);
    throw new UpstreamError(`Overpass is unreachable (${reason.replace(/https?:\/\/\S+/g, '[url]')})`, 'Overpass', undefined, 'UNREACHABLE');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }

  if (status < 200 || status >= 300) {
    throw new UpstreamError(`Overpass returned HTTP ${status}`, 'Overpass', status, undefined, text.slice(0, 200));
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Overpass serves some overload/error pages as HTML with status 200.
    throw new UpstreamError('Overpass returned a page that is not JSON', 'Overpass', status, 'BAD_BODY');
  }
  if (!body || typeof body !== 'object' || !Array.isArray((body as OverpassResponse).elements)) {
    throw new UpstreamError('Overpass returned an unexpected response', 'Overpass', status, 'BAD_BODY');
  }
  const remark = (body as { remark?: unknown }).remark;
  if (typeof remark === 'string' && OVERPASS_FAILURE_REMARK.test(remark)) {
    // Time-outs and out-of-memory come back as 200 with partial elements and a remark: treat as a failure.
    throw new UpstreamError('Overpass could not finish the query', 'Overpass', status, 'REMARK', remark.slice(0, 200));
  }
  return body as OverpassResponse;
}

async function attemptEndpoint(ep: EndpointState, query: string, signal: AbortSignal, onSent: () => void): Promise<OverpassResponse> {
  ep.active++;
  const probe = ep.failures > 0; // half-open: this call is the probe
  if (probe) ep.probing = true;
  let sentAt: number | undefined;
  try {
    await ep.pace.wait(signal); // pacer rejections have provider 'pacer' and never trip the breaker
    sentAt = Date.now();
    onSent();
    const body = await fetchOverpassOnce(ep.url, query, signal);
    recordSuccess(ep, Date.now() - sentAt);
    return body;
  } catch (err) {
    if (isOverpassBreakerEvent(err)) {
      if (err instanceof UpstreamError && err.providerCode === 'TIMEOUT') blendLatency(ep, REQUEST_TIMEOUT_MS, true);
      openBreaker(ep, err);
    } else if (sentAt !== undefined && isCancellation(err)) {
      recordCancellation(ep, Date.now() - sentAt);
    }
    throw err;
  } finally {
    ep.active--;
    if (probe) ep.probing = false;
  }
}

/** Delay before hedging to the next endpoint, from the leading endpoint's latency. */
const hedgeDelayMs = (e: EndpointState) => Math.min(HEDGE_MAX_MS, Math.max(HEDGE_MIN_MS, 2 * expectedLatencyMs(e)));

/** Race a second endpoint from t=0 when the leader's latency is unknown, slow or it is only being probed. */
const raceFromStart = (e: EndpointState) => e.ewmaMs === undefined || e.ewmaMs > RACE_FROM_START_ABOVE_MS || e.failures > 0;

/** More chunks in flight than usable endpoints: they fan out 1:1 instead of each doubling up on a second endpoint. */
const saturated = (hints: OverpassFetchHints | undefined) => (hints?.concurrent ?? 1) > availableEndpoints().length;

/**
 * Default fetcher: best endpoint first (latency EWMA + load), a second one raced
 * from t=0 when the first is unknown or slow, otherwise hedged after ~2x its
 * latency; failover on error. The first answer wins; the others are cancelled.
 */
export const defaultOverpassFetcher: OverpassFetcher = (query, signal, hints) => {
  const order = rankedEndpoints();
  if (!order.length) return Promise.reject(allBlockedError());
  if (signal?.aborted) return Promise.reject(new UpstreamError('Overpass request was cancelled', 'Overpass', undefined, 'CANCELLED'));

  return new Promise<OverpassResponse>((resolve, reject) => {
    let next = 0;
    let running = 0;
    let settled = false;
    let lastErr: unknown;
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    const attempts: AbortController[] = [];

    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      signal?.removeEventListener('abort', onAbort);
      for (const a of attempts) a.abort(); // losers (sent or still pacing) are cancelled
      done();
    };
    const onAbort = () => finish(() => reject(new UpstreamError('Overpass request was cancelled', 'Overpass', undefined, 'CANCELLED')));
    signal?.addEventListener('abort', onAbort, { once: true });

    /** Starts the next usable endpoint; returns false when none is left. */
    const launch = (): boolean => {
      if (settled) return true;
      clearTimeout(hedgeTimer);
      hedgeTimer = undefined;
      let ep: EndpointState | undefined;
      while (next < order.length && !ep) {
        const candidate = order[next++];
        if (isUsable(candidate)) ep = candidate;
      }
      if (!ep) {
        if (running === 0) finish(() => reject(lastErr instanceof Error ? lastErr : allBlockedError()));
        return false;
      }
      const leader = ep;
      const ac = new AbortController();
      attempts.push(ac);
      running++;
      // The hedge clock starts when the request is actually sent, not while it waits for its pacing slot.
      const onSent = () => {
        if (!settled && next < order.length && attempts[attempts.length - 1] === ac) hedgeTimer = setTimeout(launch, hedgeDelayMs(leader));
      };
      attemptEndpoint(ep, query, ac.signal, onSent).then(
        (body) => {
          running--;
          finish(() => resolve(body));
        },
        (err) => {
          running--;
          if (settled) return;
          lastErr = err;
          launch();
        },
      );
      return true;
    };

    const first = order[0];
    launch();
    if (raceFromStart(first) && !saturated(hints)) launch();
  });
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

/** Non-motorway spans worth querying: drops short connectors sandwiched between two motorway sections. */
export function queryableSpans(route: Pick<RouteCandidate, 'roadSections' | 'lengthM'>): Span[] {
  const len = route.lengthM;
  return nonMotorwaySpans(route).filter((s) => {
    const interior = s.start > 0.5 && s.end < len - 0.5;
    return !interior || s.end - s.start >= MIN_INTERIOR_SPAN_M;
  });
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
function chunkCacheKey(pieces: readonly LatLng[][]): string {
  const snapped = pieces.map((pts) => pts.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(';')).join('|');
  return `tc:${fnv1a(snapped, 2166136261)}${fnv1a(snapped, 0x811c9dc5 ^ 0x5bd1e995)}:${snapped.length}`;
}

export function buildOverpassQuery(piecesOrPoints: readonly LatLng[] | readonly (readonly LatLng[])[]): string {
  const pieces: readonly (readonly LatLng[])[] =
    piecesOrPoints.length > 0 && Array.isArray(piecesOrPoints[0])
      ? (piecesOrPoints as readonly (readonly LatLng[])[])
      : [piecesOrPoints as readonly LatLng[]];
  const aroundLines = pieces.map(
    (pts) => `  node(around:${AROUND_RADIUS_M},${pts.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(',')});`,
  );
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
    `  way(around.p:${CROSS_WAY_AROUND_M})["highway"]["name"]["highway"!~"^(footway|cycleway|path|pedestrian|steps|bridleway|corridor|construction|proposed)$"];`,
    `  way(around.p:${CROSS_WAY_AROUND_M})["highway"]["ref"]["highway"!~"^(footway|cycleway|path|pedestrian|steps|bridleway|corridor|construction|proposed)$"];`,
    ');',
    'out geom;',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Parsing & sanitizing (nothing reaches the cache unvalidated)
// ---------------------------------------------------------------------------

const NODE_TAG_KEYS = [
  'highway',
  'stop',
  'direction',
  'stop:direction',
  'traffic_signals',
  'traffic_signals:direction',
  'crossing',
  'crossing:signals',
] as const;
const WAY_TAG_KEYS = [
  'highway',
  'oneway',
  'junction',
  'name',
  'ref',
  'service',
  'lanes',
  'lanes:forward',
  'lanes:backward',
  'turn:lanes',
  'turn:lanes:forward',
  'turn:lanes:backward',
  'maxspeed',
] as const;
/** Geometry kept on each side of a control node: enough for the >= 10 m bearing walk in wayBearingsAt. */
const WAY_TRIM_MARGIN_M = 30;
/** Max walk distance forward from an approach-mounted stop/yield node to find its cross-street junction. */
const CROSS_WALK_MAX_M = 30;
/** Overpass `around` radius around stop/yield nodes so crossing ways at nearby junctions are returned. */
const CROSS_WAY_AROUND_M = 35;

const isFiniteNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const validLat = (x: unknown): x is number => isFiniteNumber(x) && Math.abs(x) <= 90;
const validLon = (x: unknown): x is number => isFiniteNumber(x) && Math.abs(x) <= 180;

function pickTags(raw: unknown, keys: readonly string[]): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  let out: Record<string, string> | undefined;
  for (const k of keys) {
    const v = src[k];
    if (typeof v === 'string' && v.length > 0 && v.length <= 200) (out ??= {})[k] = v;
  }
  return out;
}

/** Keeps only the part of a way that matchControls can use: >= 30 m of geometry around each control node. */
function trimWay(nodes: number[], geometry: Array<{ lat: number; lon: number }>, controlIds: ReadonlySet<number>) {
  let lo = -1;
  let hi = -1;
  for (let i = 0; i < nodes.length; i++) {
    if (!controlIds.has(nodes[i])) continue;
    if (lo < 0) lo = i;
    hi = i;
  }
  if (lo < 0) return undefined;
  const ll = (g: { lat: number; lon: number }): LatLng => ({ lat: g.lat, lng: g.lon });
  let a = lo;
  while (a > 0 && haversineM(ll(geometry[a - 1]), ll(geometry[lo])) < WAY_TRIM_MARGIN_M) a--;
  if (a > 0) a--; // include the first vertex at/after the margin
  let b = hi;
  while (b < geometry.length - 1 && haversineM(ll(geometry[hi]), ll(geometry[b + 1])) < WAY_TRIM_MARGIN_M) b++;
  if (b < geometry.length - 1) b++;
  if (a === 0 && b === geometry.length - 1) return { nodes, geometry };
  return { nodes: nodes.slice(a, b + 1), geometry: geometry.slice(a, b + 1) };
}

type RawParsedWay = { id: number; nodes?: number[]; geometry: Array<{ lat: number; lon: number }>; tags: Record<string, string> };

/**
 * Adds junction node IDs within CROSS_WALK_MAX_M along a way from any stop/yield node
 * so `trimWay` retains both the junction on the route way and the crossing street around it.
 */
function addNearbyJunctionIds(rawWays: readonly RawParsedWay[], priorityIds: ReadonlySet<number>, keepIds: Set<number>): void {
  const ll = (g: { lat: number; lon: number }): LatLng => ({ lat: g.lat, lng: g.lon });
  const waysByNode = new Map<number, RawParsedWay[]>();
  for (const w of rawWays) {
    if (!w.nodes) continue;
    for (const nid of new Set(w.nodes)) {
      let list = waysByNode.get(nid);
      if (!list) waysByNode.set(nid, (list = []));
      list.push(w);
    }
  }

  // Each (way, vertex, direction) is walked at most once per start node. Copying the visited set per branch
  // made duplicated/overlapping ways exponential (k=3 parallel copies took ~20 s and blocked the event loop).
  let seen = new Set<string>();
  const walk = (w: RawParsedWay, startIdx: number, step: 1 | -1, startDistM: number, visitedWays: Set<number>) => {
    const visitKey = `${w.id}:${startIdx}:${step}`;
    if (seen.has(visitKey) || seen.size > 2_000) return;
    seen.add(visitKey);
    const nodes = w.nodes!;
    const geom = w.geometry;
    let distM = startDistM;
    let idx = startIdx;
    while (true) {
      const nextIdx = idx + step;
      if (nextIdx < 0 || nextIdx >= nodes.length) {
        if (distM < CROSS_WALK_MAX_M && geom.length >= 2) {
          const prevIdx = idx - step;
          const inBrg = prevIdx >= 0 && prevIdx < geom.length ? bearingDeg(ll(geom[prevIdx]), ll(geom[idx])) : undefined;
          for (const nw of waysByNode.get(nodes[idx]) ?? []) {
            if (visitedWays.has(nw.id) || !nw.nodes) continue;
            for (let ni = 0; ni < nw.nodes.length; ni++) {
              if (nw.nodes[ni] !== nodes[idx]) continue;
              for (const nStep of [1, -1] as const) {
                const nNext = ni + nStep;
                if (nNext < 0 || nNext >= nw.nodes.length) continue;
                if (inBrg !== undefined) {
                  const outBrg = bearingDeg(ll(nw.geometry[ni]), ll(nw.geometry[nNext]));
                  if (angleDiffDeg(outBrg, inBrg) > MAX_BEARING_DIFF_DEG) continue;
                }
                visitedWays.add(nw.id);
                walk(nw, ni, nStep, distM, visitedWays);
              }
            }
          }
        }
        break;
      }
      distM += haversineM(ll(geom[idx]), ll(geom[nextIdx]));
      if (distM > CROSS_WALK_MAX_M) break;
      idx = nextIdx;
      const nid = nodes[idx];
      if ((waysByNode.get(nid)?.length ?? 0) >= 2) keepIds.add(nid);
    }
  };

  for (const w of rawWays) {
    if (!w.nodes) continue;
    for (let i = 0; i < w.nodes.length; i++) {
      if (!priorityIds.has(w.nodes[i])) continue;
      seen = new Set<string>();
      walk(w, i, 1, 0, new Set([w.id]));
      seen = new Set<string>();
      walk(w, i, -1, 0, new Set([w.id]));
    }
  }
}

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

function storeChunk(key: string, chunk: ParsedChunk): void {
  // Index first: if the cache rejects/evicts the entry right away, onEvict removes it again.
  const registrations = corridorIndex.add(key, chunk, chunk.corridor);
  chunk.bytes = chunkDataBytes(chunk) + registrations * INDEX_REGISTRATION_BYTES;
  chunkCache.set(key, chunk);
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

/** Road class rank, lower = more important (used for stop=minor). */
const HIGHWAY_RANK: Record<string, number> = {
  motorway: 1,
  trunk: 2,
  primary: 3,
  secondary: 4,
  tertiary: 5,
  unclassified: 6,
  residential: 7,
  living_street: 8,
  service: 9,
  track: 10,
};
const highwayRank = (way: OverpassWay) => HIGHWAY_RANK[(way.tags?.highway ?? '').replace(/_link$/, '')] ?? 7;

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
const WORD_DIRECTION: Record<string, string> = { north: 'n', south: 's', east: 'e', west: 'w' };

const CONTROL_PRIORITY: Record<TrafficControlKind, number> = {
  signal: 5,
  'all-way-stop': 4,
  'stop-sign': 3,
  yield: 2,
  'pedestrian-signal': 1,
};

/** Smallest unsigned angular difference in degrees [0, 180]. */
export function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Difference between a road axis (either travel direction) and a bearing, [0, 90]. */
const axisDiffDeg = (wayBrg: number, brg: number) => Math.min(angleDiffDeg(wayBrg, brg), angleDiffDeg((wayBrg + 180) % 360, brg));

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

  // A coincident vertex (duplicated node) has no direction: treat that side as missing.
  if (prevIdx !== index && haversineM(toLatLng(geom[prevIdx]), here) < 0.5) prevIdx = index;
  if (nextIdx !== index && haversineM(here, toLatLng(geom[nextIdx])) < 0.5) nextIdx = index;
  if (prevIdx === index && nextIdx === index) return [];
  if (prevIdx === index) return [bearingDeg(here, toLatLng(geom[nextIdx]))];
  if (nextIdx === index) return [bearingDeg(toLatLng(geom[prevIdx]), here)];

  const inBrg = bearingDeg(toLatLng(geom[prevIdx]), here);
  const outBrg = bearingDeg(here, toLatLng(geom[nextIdx]));
  const tangent = bearingDeg(toLatLng(geom[prevIdx]), toLatLng(geom[nextIdx]));
  return angleDiffDeg(inBrg, outBrg) > 45 ? [tangent, inBrg, outBrg] : [tangent];
}

/** True when vertex `index` is an end of the (non-closed) way. */
function isWayEnd(ref: ParentWayRef): boolean {
  const n = ref.way.geometry!.length;
  const ids = ref.way.nodes;
  if (ids && ids.length > 2 && ids[0] === ids[ids.length - 1]) return false; // closed loop
  return ref.index === 0 || ref.index === n - 1;
}

interface RouteProjection {
  distanceM: number;
  perpDistM: number;
  /** Route segment bearing(s) near this pass (includes adjacent segment when within 0.5 m of a corner vertex). */
  bearings: number[];
}

/** Segment index of a route, bucketed by ~110 m cells (built once per matchControls call). */
type RouteGrid = Map<number, number[]>;
const ROUTE_CELL_DEG = 0.001;
const ROUTE_STEP_DEG = 0.0002;
const routeCell = (lat: number, lng: number) => Math.floor(lat / ROUTE_CELL_DEG) * 400_000 + Math.floor(lng / ROUTE_CELL_DEG);

function buildRouteGrid(points: readonly RoutePoint[]): RouteGrid {
  const grid: RouteGrid = new Map();
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dLat = b.lat - a.lat;
    const dLng = b.lng - a.lng;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dLat), Math.abs(dLng)) / ROUTE_STEP_DEG));
    let prev = NaN;
    for (let s = 0; s <= steps; s++) {
      const c = routeCell(a.lat + (dLat * s) / steps, a.lng + (dLng * s) / steps);
      if (c === prev) continue;
      prev = c;
      const list = grid.get(c);
      if (!list) grid.set(c, [i]);
      else if (list[list.length - 1] !== i) list.push(i);
    }
  }
  return grid;
}

/** Finds each distinct pass of `routePoints` within `MAX_MATCH_DIST_M` of `p`. */
function projectOntoRoute(p: LatLng, routePoints: readonly RoutePoint[], grid: RouteGrid): RouteProjection[] {
  if (routePoints.length < 2) return [];
  const cosLat = Math.cos(p.lat * DEG);
  const kx = M_PER_DEG * cosLat;

  const segs = new Set<number>();
  const ci = Math.floor(p.lat / ROUTE_CELL_DEG);
  const cj = Math.floor(p.lng / ROUTE_CELL_DEG);
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      for (const i of grid.get((ci + di) * 400_000 + (cj + dj)) ?? []) segs.add(i);
    }
  }
  if (!segs.size) return [];

  const hits: Array<{ distanceM: number; perpDistM: number; bearing: number }> = [];
  for (const i of [...segs].sort((x, y) => x - y)) {
    const a = routePoints[i];
    const b = routePoints[i + 1];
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

/** Numeric degrees, cardinal abbreviations (N, SSW) and words (south, north-east, northbound). */
function parseBearingValue(token: string): number | undefined {
  if (/^-?\d+(?:\.\d+)?$/.test(token)) {
    const n = Number(token);
    if (Number.isFinite(n)) return ((n % 360) + 360) % 360;
  }
  let t = token.replace(/[\s_-]/g, '').replace(/bound$/, '');
  for (const [word, abbr] of Object.entries(WORD_DIRECTION)) t = t.split(word).join(abbr);
  return CARDINAL_DEG[t];
}

const directionTokens = (rawTag: string | undefined) =>
  (rawTag ?? '')
    .toLowerCase()
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

function directionMatches(rawTag: string | undefined, travelAlongWay: 'forward' | 'backward', routeBearing: number): boolean {
  const tokens = directionTokens(rawTag);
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

/** A compass/degree direction token that points along `routeBearing` (ties a control to the route's approach). */
function bearingTagMatches(rawTag: string | undefined, routeBearing: number): boolean {
  return directionTokens(rawTag).some((t) => {
    const deg = parseBearingValue(t);
    return deg !== undefined && angleDiffDeg(deg, routeBearing) <= MAX_DIR_BEARING_DIFF_DEG;
  });
}

function onewayAllows(way: OverpassWay, travelAlongWay: 'forward' | 'backward'): boolean {
  const ow = way.tags?.oneway?.trim().toLowerCase();
  if (ow === 'yes' || ow === 'true' || ow === '1') return travelAlongWay === 'forward';
  if (ow === '-1' || ow === 'reverse') return travelAlongWay === 'backward';
  const junction = way.tags?.junction;
  if (ow !== 'no' && (junction === 'roundabout' || junction === 'circular')) return travelAlongWay === 'forward';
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
  if (tags.highway === 'traffic_signals') return !NON_INTERSECTION_SIGNALS.has(tags.traffic_signals ?? '');
  if (tags.highway === 'crossing' && (tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes')) return true;
  return false;
}

function isControlNode(tags: Record<string, string> | undefined): boolean {
  if (!tags) return false;
  const hw = tags.highway;
  if (hw === 'stop' || hw === 'give_way') return true;
  return isSignalControlNode(tags);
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

const isServiceWay = (way: OverpassWay) => way.tags?.highway === 'service';

/** Route bearing over the last ~30 m before `distanceM` (the approach direction). */
function approachBearing(points: RoutePoint[], distanceM: number, fallback: number): number {
  if (distanceM < 10) return fallback;
  const a = pointAtDistance(points, Math.max(0, distanceM - APPROACH_LOOKBACK_M));
  const b = pointAtDistance(points, distanceM);
  return haversineM(a, b) >= 5 ? bearingDeg(a, b) : fallback;
}

/**
 * A two-way stop or yield on an intersection node (shared with a crossing road)
 * says nothing about WHICH approach must stop. Attribute it to the route only
 * when (1) a compass/degree direction tag points along the route's approach,
 * (2) `stop=minor` and the route's road is the lower class, or (3) the route's
 * road ends at the node (T-junction stem) while a crossing road runs through.
 * A route that runs straight through, including past a crossing street that
 * terminates there, is not stopped by it.
 */
function priorityControlAppliesToRoute(
  tags: Record<string, string>,
  dirTag: string | undefined,
  approachBrg: number,
  parents: ReadonlyArray<{ ref: ParentWayRef; bearings: number[] }>,
): boolean {
  let approach: { ref: ParentWayRef; bearings: number[] } | undefined;
  let bestDiff = Infinity;
  for (const pb of parents) {
    for (const b of pb.bearings) {
      const d = axisDiffDeg(b, approachBrg);
      if (d <= MAX_BEARING_DIFF_DEG && d < bestDiff) {
        bestDiff = d;
        approach = pb;
      }
    }
  }
  if (!approach) return false;
  const approachWay = approach.ref.way;
  const crossing = parents.filter(
    (pb) => pb.ref.way.id !== approachWay.id && pb.bearings.length > 0 && pb.bearings.every((b) => axisDiffDeg(b, approachBrg) > MAX_BEARING_DIFF_DEG),
  );
  if (!crossing.length) return true; // not an intersection along our approach
  if (bearingTagMatches(dirTag, approachBrg)) return true;
  if (tags.stop === 'minor') return highwayRank(approachWay) > Math.max(...crossing.map((c) => highwayRank(c.ref.way)));
  const continues = parents.some(
    (pb) => pb.ref.way.id !== approachWay.id && pb.bearings.length > 0 && !crossing.includes(pb),
  );
  const approachEnds = isWayEnd(approach.ref) && !continues;
  // The crossing road runs through: one way with the node mid-way, or two pieces meeting here.
  const crossThrough = crossing.length >= 2 || crossing.some((c) => !isWayEnd(c.ref));
  return approachEnds && crossThrough;
}

const isPriorityControlKind = (kind: TrafficControlKind) =>
  kind === 'stop-sign' || kind === 'all-way-stop' || kind === 'yield';

function wayOutBearing(way: OverpassWay, index: number, step: 1 | -1, fallback: number): number {
  const geom = way.geometry!;
  const here = { lat: geom[index].lat, lng: geom[index].lon };
  let ahead = index;
  while (true) {
    const next = ahead + step;
    if (next < 0 || next >= geom.length) break;
    ahead = next;
    if (haversineM(here, { lat: geom[ahead].lat, lng: geom[ahead].lon }) >= 10) break;
  }
  const end = { lat: geom[ahead].lat, lng: geom[ahead].lon };
  return haversineM(here, end) >= 1 ? bearingDeg(here, end) : fallback;
}

function wayApproachBearing(way: OverpassWay, index: number, step: 1 | -1, fallback: number): number {
  const geom = way.geometry!;
  const here = { lat: geom[index].lat, lng: geom[index].lon };
  let back = index;
  while (true) {
    const prev = back - step;
    if (prev < 0 || prev >= geom.length) break;
    back = prev;
    if (haversineM({ lat: geom[back].lat, lng: geom[back].lon }, here) >= 10) break;
  }
  const start = { lat: geom[back].lat, lng: geom[back].lon };
  return haversineM(start, here) >= 1 ? bearingDeg(start, here) : fallback;
}

/**
 * Walks forward along the route's own way up to CROSS_WALK_MAX_M in the direction
 * of travel to find the first junction shared with a crossing vehicular way (> 35°),
 * returning its shortened name or normalized ref.
 */
function findForwardCrossStreet(
  startWay: OverpassWay,
  startIndex: number,
  travelAlongWay: 'forward' | 'backward',
  initialBrg: number,
  waysByNode: Map<number, ParentWayRef[]>,
): string | undefined {
  let way = startWay;
  let idx = startIndex;
  let step: 1 | -1 = travelAlongWay === 'forward' ? 1 : -1;
  let walkedM = 0;
  let brg = initialBrg;
  const visitedWays = new Set<number>([way.id]);
  const ownName = wayDisplayName(startWay);
  let serviceFallback: string | undefined;

  while (walkedM <= CROSS_WALK_MAX_M) {
    const nodes = way.nodes;
    const geom = way.geometry;
    if (!nodes || !geom || nodes.length !== geom.length) break;

    const nextIdx = idx + step;
    if (nextIdx < 0 || nextIdx >= nodes.length) {
      const refs = waysByNode.get(nodes[idx]) ?? [];
      let continued = false;
      for (const ref of refs) {
        if (visitedWays.has(ref.way.id)) continue;
        const nNodes = ref.way.nodes;
        const nGeom = ref.way.geometry;
        if (!nNodes || !nGeom || nNodes.length !== nGeom.length) continue;
        for (const candStep of [1, -1] as const) {
          if (candStep === 1 && ref.index >= nNodes.length - 1) continue;
          if (candStep === -1 && ref.index <= 0) continue;
          const travel = candStep === 1 ? 'forward' : 'backward';
          if (!onewayAllows(ref.way, travel)) continue;
          const outBrg = wayOutBearing(ref.way, ref.index, candStep, brg);
          if (angleDiffDeg(outBrg, brg) <= MAX_BEARING_DIFF_DEG) {
            way = ref.way;
            idx = ref.index;
            step = candStep;
            visitedWays.add(way.id);
            continued = true;
            break;
          }
        }
        if (continued) break;
      }
      if (!continued) break;
      continue;
    }

    const segM = haversineM({ lat: geom[idx].lat, lng: geom[idx].lon }, { lat: geom[nextIdx].lat, lng: geom[nextIdx].lon });
    walkedM += segM;
    if (walkedM > CROSS_WALK_MAX_M) break;
    idx = nextIdx;
    brg = wayApproachBearing(way, idx, step, brg);

    const refs = waysByNode.get(nodes[idx]) ?? [];
    const crossing: Array<{ way: OverpassWay; name: string }> = [];
    for (const ref of refs) {
      if (ref.way.id === way.id || visitedWays.has(ref.way.id)) continue;
      const wBrgs = wayBearingsAt(ref.way, ref.index);
      if (!wBrgs.length || !wBrgs.every((wBrg) => axisDiffDeg(wBrg, brg) > MAX_BEARING_DIFF_DEG)) continue;
      const name = wayDisplayName(ref.way);
      // A bend or split of the street we're on is not a cross street.
      if (name && name !== ownName && name !== wayDisplayName(way)) crossing.push({ way: ref.way, name });
    }
    const nonService = crossing.find((c) => !isServiceWay(c.way));
    if (nonService) return nonService.name;
    // A driveway or parking aisle: keep walking for a real street, remember it in case there is none.
    serviceFallback ??= crossing[0]?.name;

    if (way.id === startWay.id && idx === startIndex) break;
  }

  return serviceFallback;
}

const isPositiveNumber = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const isOnewayWay = (way: OverpassWay): boolean => {
  const ow = way.tags?.oneway?.trim().toLowerCase();
  if (ow === 'yes' || ow === 'true' || ow === '1' || ow === '-1' || ow === 'reverse') return true;
  const junction = way.tags?.junction;
  return ow !== 'no' && (junction === 'roundabout' || junction === 'circular');
};

function parseApproachLanes(way: OverpassWay, travelAlongWay: 'forward' | 'backward'): number | undefined {
  const tags = way.tags;
  if (!tags) return undefined;
  const dirKey = travelAlongWay === 'forward' ? 'lanes:forward' : 'lanes:backward';
  const dir = isPositiveNumber(tags[dirKey]);
  if (dir !== undefined) return dir;
  const total = isPositiveNumber(tags.lanes);
  if (total === undefined) return undefined;
  return isOnewayWay(way) ? total : Math.max(1, total / 2);
}

function parseCrossApproachLanes(way: OverpassWay): number | undefined {
  const tags = way.tags;
  if (!tags) return undefined;
  const fwd = isPositiveNumber(tags['lanes:forward']);
  const bwd = isPositiveNumber(tags['lanes:backward']);
  if (fwd !== undefined || bwd !== undefined) return Math.max(fwd ?? 0, bwd ?? 0);
  const total = isPositiveNumber(tags.lanes);
  if (total === undefined) return undefined;
  return isOnewayWay(way) ? total : Math.max(1, total / 2);
}

function parseTurnLanes(way: OverpassWay, travelAlongWay: 'forward' | 'backward'): string | undefined {
  const tags = way.tags;
  if (!tags) return undefined;
  return (travelAlongWay === 'forward' ? tags['turn:lanes:forward'] : tags['turn:lanes:backward']) ?? tags['turn:lanes'];
}

function parseMaxspeedMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph)?$/i);
  if (!m) return undefined;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v <= 0) return undefined;
  const unit = (m[2] ?? '').toLowerCase();
  return unit === 'mph' ? v * 0.44704 : v / 3.6;
}

function computeLegCount(parentBearings: ReadonlyArray<{ ref: ParentWayRef }>): number | undefined {
  const reps: number[] = [];
  const pushBearing = (b: number) => {
    if (!reps.some((r) => angleDiffDeg(r, b) <= 25)) reps.push(b);
  };
  for (const { ref } of parentBearings) {
    const geom = ref.way.geometry;
    if (!geom || geom.length < 2) continue;
    const here: LatLng = { lat: geom[ref.index].lat, lng: geom[ref.index].lon };
    if (ref.index > 0) {
      let back = ref.index - 1;
      while (back > 0 && haversineM(here, { lat: geom[back].lat, lng: geom[back].lon }) < 5) back--;
      const prev: LatLng = { lat: geom[back].lat, lng: geom[back].lon };
      if (haversineM(here, prev) >= 1) pushBearing(bearingDeg(here, prev));
    }
    if (ref.index < geom.length - 1) {
      let ahead = ref.index + 1;
      while (ahead < geom.length - 1 && haversineM(here, { lat: geom[ahead].lat, lng: geom[ahead].lon }) < 5) ahead++;
      const next: LatLng = { lat: geom[ahead].lat, lng: geom[ahead].lon };
      if (haversineM(here, next) >= 1) pushBearing(bearingDeg(here, next));
    }
  }
  return reps.length >= 2 ? reps.length : undefined;
}

function mergeLightFeatures(primary: LightOsmFeatures | undefined, secondary: LightOsmFeatures | undefined): LightOsmFeatures | undefined {
  if (!primary) return secondary;
  if (!secondary) return primary;
  const rankOf = (hw: string | undefined) => (hw ? (HIGHWAY_RANK[hw.replace(/_link$/, '')] ?? 7) : 99);
  const pickSecondaryCross = rankOf(secondary.crossHighway) < rankOf(primary.crossHighway);
  const legCount = Math.max(primary.legCount ?? 0, secondary.legCount ?? 0);
  return {
    routeHighway: primary.routeHighway ?? secondary.routeHighway,
    routeLanes: primary.routeLanes ?? secondary.routeLanes,
    routeTurnLanes: primary.routeTurnLanes ?? secondary.routeTurnLanes,
    routeMaxspeedMs: primary.routeMaxspeedMs ?? secondary.routeMaxspeedMs,
    crossHighway: pickSecondaryCross ? secondary.crossHighway : primary.crossHighway,
    crossLanes: pickSecondaryCross ? secondary.crossLanes : (primary.crossLanes ?? secondary.crossLanes),
    ...(legCount >= 2 ? { legCount } : {}),
  };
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

  const grid = buildRouteGrid(route.points);
  const waysByNode = indexParentWays(nodes, ways);
  const rawMatches: Array<{ control: TrafficControl; features?: LightOsmFeatures }> = [];

  for (const node of nodes) {
    const tags = node.tags;
    if (!isControlNode(tags)) continue;
    const parentRefs = waysByNode.get(node.id);
    if (!parentRefs?.length) continue;

    const passes = projectOntoRoute({ lat: node.lat, lng: node.lon }, route.points, grid);
    if (!passes.length) continue;

    const parentBearings = parentRefs.map((ref) => ({
      ref,
      way: ref.way,
      bearings: wayBearingsAt(ref.way, ref.index),
    }));

    for (const pass of passes) {
      if (pass.distanceM < START_EXCLUSION_M) continue;
      if (roadKindAt(route.roadSections, pass.distanceM) === 'motorway') continue;

      // A driveway / parking aisle / frontage lane next to the route is not the route's road unless the node is right on it.
      const eligible = pass.perpDistM > SERVICE_MAX_MATCH_DIST_M ? parentBearings.filter((pb) => !isServiceWay(pb.way)) : parentBearings;

      let bestAlign:
        | {
            way: OverpassWay;
            nodeIndex: number;
            hasNext: boolean;
            routeBrg: number;
            travelAlongWay: 'forward' | 'backward';
            diff: number;
            onewayOk: boolean;
          }
        | undefined;

      for (const routeBrg of pass.bearings) {
        for (const pb of eligible) {
          for (const wBrg of pb.bearings) {
            const diffFwd = angleDiffDeg(wBrg, routeBrg);
            const diffBwd = angleDiffDeg((wBrg + 180) % 360, routeBrg);
            const diff = Math.min(diffFwd, diffBwd);
            if (diff > MAX_BEARING_DIFF_DEG) continue;
            const travelAlongWay = diffFwd <= diffBwd ? 'forward' : 'backward';
            const onewayOk = onewayAllows(pb.way, travelAlongWay);
            const hasNext =
              travelAlongWay === 'forward' ? pb.ref.index < pb.way.geometry!.length - 1 : pb.ref.index > 0;
            if (
              !bestAlign ||
              (onewayOk && !bestAlign.onewayOk) ||
              (onewayOk === bestAlign.onewayOk &&
                (Math.abs(diff - bestAlign.diff) < 1
                  ? (hasNext && !bestAlign.hasNext) || (hasNext === bestAlign.hasNext && diff < bestAlign.diff)
                  : diff < bestAlign.diff))
            ) {
              bestAlign = { way: pb.way, nodeIndex: pb.ref.index, hasNext, routeBrg, travelAlongWay, diff, onewayOk };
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
        return pb.bearings.every((wBrg) => axisDiffDeg(wBrg, bestAlign!.routeBrg) > MAX_BEARING_DIFF_DEG);
      });

      const kind = classifyControl(tags!, crossingWays.length > 0);
      if (!kind) continue;

      if ((kind === 'stop-sign' || kind === 'yield') && crossingWays.length > 0) {
        const appr = approachBearing(route.points, pass.distanceM, bestAlign.routeBrg);
        if (!priorityControlAppliesToRoute(tags!, dirTag, appr, parentBearings)) continue;
      }

      let crossStreet = crossingWays.map((cw) => wayDisplayName(cw.way)).find(Boolean);
      if (!crossStreet && isPriorityControlKind(kind)) {
        crossStreet = findForwardCrossStreet(
          bestAlign.way,
          bestAlign.nodeIndex,
          bestAlign.travelAlongWay,
          bestAlign.routeBrg,
          waysByNode,
        );
      }

      let features: LightOsmFeatures | undefined;
      if (kind === 'signal' || kind === 'pedestrian-signal') {
        const majorCross = crossingWays.length
          ? crossingWays.reduce((acc, cur) => (highwayRank(cur.way) < highwayRank(acc.way) ? cur : acc))
          : undefined;
        features = {
          routeHighway: bestAlign.way.tags?.highway,
          routeLanes: parseApproachLanes(bestAlign.way, bestAlign.travelAlongWay),
          routeTurnLanes: parseTurnLanes(bestAlign.way, bestAlign.travelAlongWay),
          routeMaxspeedMs: parseMaxspeedMs(bestAlign.way.tags?.maxspeed),
          crossHighway: majorCross?.way.tags?.highway,
          crossLanes: majorCross ? parseCrossApproachLanes(majorCross.way) : undefined,
          legCount: computeLegCount(parentBearings),
        };
      }

      rawMatches.push({
        control: {
          lat: node.lat,
          lng: node.lon,
          distanceM: pass.distanceM,
          kind,
          ...(crossStreet ? { crossStreet } : {}),
        },
        features,
      });
    }
  }

  if (!rawMatches.length) return [];
  rawMatches.sort((a, b) => a.control.distanceM - b.control.distanceM);

  // Cluster controls within ~35 m along the route (dual-carriageway signals -> 1 intersection control).
  // The cluster reports the chosen (strongest) node's own position and distance, so pin and distance agree.
  const clustered: TrafficControl[] = [];
  let clusterStart = rawMatches[0].control.distanceM;
  let best = rawMatches[0].control;
  let bestFeatures = rawMatches[0].features;
  let crossStreet = rawMatches[0].control.crossStreet;
  const flush = () => {
    const ctrl: TrafficControl = {
      lat: best.lat,
      lng: best.lng,
      distanceM: best.distanceM,
      kind: best.kind,
      ...(crossStreet ? { crossStreet } : {}),
    };
    if (bestFeatures && (ctrl.kind === 'signal' || ctrl.kind === 'pedestrian-signal')) {
      controlOsmFeatures.set(ctrl, bestFeatures);
    }
    clustered.push(ctrl);
  };

  for (let i = 1; i < rawMatches.length; i++) {
    const m = rawMatches[i];
    const c = m.control;
    if (c.distanceM - clusterStart <= CLUSTER_RADIUS_M) {
      if (CONTROL_PRIORITY[c.kind] > CONTROL_PRIORITY[best.kind]) {
        best = c;
        bestFeatures = mergeLightFeatures(m.features, bestFeatures);
        if (c.crossStreet) crossStreet = c.crossStreet;
      } else {
        bestFeatures = mergeLightFeatures(bestFeatures, m.features);
        if (!crossStreet && c.crossStreet) crossStreet = c.crossStreet;
      }
    } else {
      flush();
      clusterStart = c.distanceM;
      best = c;
      bestFeatures = m.features;
      crossStreet = c.crossStreet;
    }
  }
  flush();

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
  id: number;
  pieces: LatLng[][];
  pts: number;
  lenM: number;
  key: string;
  query: string;
  corridor: Float64Array[];
}

interface CandidatePlan {
  route: RouteCandidate;
  status: 'empty' | 'planned' | 'skipped';
  /** Planned chunk ids (this request) this candidate needs. */
  chunkIds: Set<number>;
  /** Cached chunks (captured now, so eviction during the request can't lose them). */
  cached: Map<string, ParsedChunk>;
  /** Set once matched (early for the best candidate, so its right-on-red lookups can start sooner). */
  outcome?: 'ok' | 'incomplete' | 'failed';
}

const toFlat = (pts: readonly LatLng[]) => {
  const a = new Float64Array(pts.length * 2);
  pts.forEach((p, i) => {
    a[i * 2] = p.lat;
    a[i * 2 + 1] = p.lng;
  });
  return a;
};

const polylineLengthM = (pts: readonly LatLng[]) => {
  let m = 0;
  for (let i = 1; i < pts.length; i++) m += haversineM(pts[i - 1], pts[i]);
  return m;
};

/**
 * Samples the route's spans and returns the stretches not yet covered by a
 * cached or planned corridor, plus what covered the rest.
 */
function coverRoute(
  route: RouteCandidate,
  spans: Span[],
  local: CorridorIndex,
  acceptCached: (key: string) => boolean,
): { uncovered: Span[]; localKeys: Set<string>; cachedKeys: Set<string> } {
  const localKeys = new Set<string>();
  const cachedKeys = new Set<string>();
  const raw: Span[] = [];
  const always = () => true;
  let hintLocal: CorridorHit | undefined;
  let hintCached: CorridorHit | undefined;

  for (const span of spans) {
    let runStart: number | undefined;
    let runEnd = 0;
    const closeRun = () => {
      if (runStart === undefined) return;
      raw.push({ start: Math.max(span.start, runStart - COVER_PAD_M), end: Math.min(span.end, runEnd + COVER_PAD_M) });
      runStart = undefined;
    };
    const steps = Math.max(1, Math.ceil((span.end - span.start) / COVER_SAMPLE_M));
    for (let s = 0; s <= steps; s++) {
      const d = span.start + ((span.end - span.start) * s) / steps;
      const p = pointAtDistance(route.points, d);
      let hit = local.find(p.lat, p.lng, COVER_TOL_M, always, hintLocal);
      if (hit) {
        hintLocal = hit;
        localKeys.add(hit.key);
      } else {
        hit = corridorIndex.find(p.lat, p.lng, COVER_TOL_M, acceptCached, hintCached);
        if (hit) {
          hintCached = hit;
          cachedKeys.add(hit.key);
        }
      }
      if (hit) {
        closeRun();
        continue;
      }
      runStart ??= d;
      runEnd = d;
    }
    closeRun();
  }

  return { uncovered: mergeSpans(raw), localKeys, cachedKeys };
}

function mergeSpans(list: Span[]): Span[] {
  const sorted = list.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last && s.start <= last.end + UNCOVERED_MERGE_GAP_M) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** Simplified, length/point-capped query pieces for the given stretches of a route. */
function piecesFor(route: RouteCandidate, stretches: Span[]): Array<{ pts: LatLng[]; lenM: number }> {
  const pieces: Array<{ pts: LatLng[]; lenM: number }> = [];
  for (const st of stretches) {
    const raw = extractSpanPoints(route.points, st.start, st.end);
    if (raw.length < 2) continue;
    for (const pts of splitPolylineChunks(simplifyPolyline(raw, SIMPLIFY_TOLERANCE_M))) {
      pieces.push({ pts, lenM: polylineLengthM(pts) });
    }
  }
  return pieces;
}

const DEADLINE = Symbol('deadline');

/** Stage deadline: soft budget, extended (up to the hard budget) while `extendWhile` is pending. */
function createDeadline(hardMs: number, softMs: number, extendWhile: Promise<unknown> | undefined, signal: AbortSignal | undefined) {
  let fired = false;
  let resolveFn!: (v: typeof DEADLINE) => void;
  const promise = new Promise<typeof DEADLINE>((r) => (resolveFn = r));
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const fire = () => {
    if (fired) return;
    fired = true;
    timers.forEach(clearTimeout);
    signal?.removeEventListener('abort', fire);
    resolveFn(DEADLINE);
  };
  const start = Date.now();
  timers.push(setTimeout(fire, hardMs));
  if (softMs < hardMs) {
    let extending = Boolean(extendWhile);
    timers.push(
      setTimeout(() => {
        if (!extending) fire();
      }, softMs),
    );
    const settle = () => {
      extending = false;
      if (Date.now() - start >= softMs) fire();
    };
    extendWhile?.then(settle, settle);
  }
  if (signal?.aborted) fire();
  else signal?.addEventListener('abort', fire, { once: true });
  return {
    promise,
    get fired() {
      return fired;
    },
    cancel: () => {
      timers.forEach(clearTimeout);
      signal?.removeEventListener('abort', fire);
    },
  };
}

export interface TrafficControlsOptions {
  fetcher?: OverpassFetcher;
  /** Optional Mapillary fetcher override (tests). */
  mapillaryFetcher?: MapillaryFetcher;
  /** Caller's cancellation (aborts shared fetches only when every waiting request is gone). */
  signal?: AbortSignal;
  /** Hard budget for the whole stage, right on red included (default 8 s). */
  deadlineMs?: number;
  /** Overpass budget once `extendWhile` has settled (default 6 s, never above deadlineMs). */
  softDeadlineMs?: number;
  /** Other work the caller is waiting for anyway (elevation): the soft budget is waived while it runs. */
  extendWhile?: Promise<unknown>;
}

/**
 * Populates `route.trafficControls` on each candidate (mutates the routes).
 * Routes are expected in rank order (most important first). Returns one
 * warning when any candidate failed (TRAFFIC_CONTROLS_WARNING) or was skipped
 * by the per-request budget (TRAFFIC_CONTROLS_SKIPPED_WARNING). Never throws.
 */
export async function addTrafficControls(routes: RouteCandidate[], opts: TrafficControlsOptions = {}): Promise<string | undefined> {
  if (!routes.length) return undefined;
  const fetcher = opts.fetcher ?? defaultOverpassFetcher;
  const hardMs = opts.deadlineMs ?? DEADLINE_MS;
  const softMs = Math.min(hardMs, opts.softDeadlineMs ?? SOFT_DEADLINE_MS);

  // ---- 1. Plan one deduplicated corridor, candidates in rank order -------------------------------
  const local = new CorridorIndex();
  const chunks: ChunkSpec[] = [];
  const plans: CandidatePlan[] = [];
  const cachedSeen = new Map<string, ParsedChunk | undefined>();
  const acceptCached = (key: string) => {
    if (!cachedSeen.has(key)) cachedSeen.set(key, chunkCache.get(key));
    return cachedSeen.get(key) !== undefined;
  };
  let open: ChunkSpec | undefined;
  let firstSkipped: RouteCandidate | undefined;
  /** Chunks with an id at or above this only warm the cache for a skipped candidate; nobody waits on them. */
  let warmFrom = Infinity;

  const callsUsed = () => chunks.length;
  /** Packs pieces into the open chunk / new chunks; returns the chunk ids used. */
  const pack = (pieces: Array<{ pts: LatLng[]; lenM: number }>, maxCalls: number): Set<number> | undefined => {
    const before = { len: chunks.length, openPieces: open?.pieces.length ?? 0, openPts: open?.pts ?? 0, openLen: open?.lenM ?? 0, open };
    const ids = new Set<number>();
    for (const piece of pieces) {
      if (!open || open.pieces.length === 0 || open.pts + piece.pts.length > CHUNK_MAX_POINTS || open.lenM + piece.lenM > CHUNK_MAX_M) {
        if (!open || open.pieces.length > 0) {
          open = { id: chunks.length, pieces: [], pts: 0, lenM: 0, key: '', query: '', corridor: [] };
          chunks.push(open);
        }
      }
      open.pieces.push(piece.pts);
      open.pts += piece.pts.length;
      open.lenM += piece.lenM;
      ids.add(open.id);
    }
    if (callsUsed() > maxCalls) {
      // Roll back: the candidate doesn't fit as a whole.
      chunks.length = before.len;
      open = before.open;
      if (open) {
        open.pieces.length = before.openPieces;
        open.pts = before.openPts;
        open.lenM = before.openLen;
      }
      return undefined;
    }
    return ids;
  };

  for (const route of routes) {
    const plan: CandidatePlan = { route, status: 'empty', chunkIds: new Set(), cached: new Map() };
    plans.push(plan);
    const spans = queryableSpans(route);
    const totalM = spans.reduce((s, x) => s + (x.end - x.start), 0);
    if (!spans.length || route.points.length < 2) continue;
    if (totalM > MAX_CANDIDATE_QUERY_M) {
      plan.status = 'skipped';
      continue;
    }
    const cover = coverRoute(route, spans, local, acceptCached);
    const pieces = piecesFor(route, cover.uncovered);
    const ids = pack(pieces, MAX_OVERPASS_CALLS);
    if (!ids) {
      plan.status = 'skipped';
      firstSkipped ??= route;
      continue;
    }
    plan.status = 'planned';
    for (const id of ids) plan.chunkIds.add(id);
    for (const k of cover.localKeys) plan.chunkIds.add(Number(k));
    for (const k of cover.cachedKeys) plan.cached.set(k, cachedSeen.get(k)!);
    for (const id of ids) local.add(String(id), undefined, chunks[id].pieces.map(toFlat));
  }

  // Leftover budget warms the cache for the first candidate that didn't fit, so a retry can complete it.
  if (firstSkipped && callsUsed() < MAX_OVERPASS_CALLS) {
    const spans = queryableSpans(firstSkipped);
    const cover = coverRoute(firstSkipped, spans, local, acceptCached);
    open = undefined; // warm-up pieces get their own chunks (fetched in the background)
    warmFrom = chunks.length;
    for (const piece of piecesFor(firstSkipped, cover.uncovered)) {
      if (!pack([piece], MAX_OVERPASS_CALLS)) break;
    }
  }

  for (const c of chunks) {
    c.key = chunkCacheKey(c.pieces);
    c.query = buildOverpassQuery(c.pieces);
    c.corridor = c.pieces.map(toFlat);
  }

  // ---- 2. Fetch new chunks (rank order, concurrent, bounded) -------------------------------------
  const results = new Map<string, ParsedChunk>();
  const uncached = chunks.filter((c) => {
    const hit = chunkCache.get(c.key);
    if (hit) results.set(c.key, hit);
    return !hit;
  });
  // Planned candidates wait on `queue`; warm-up chunks never delay the response (they start once it is fetched).
  const queue = uncached.filter((c) => c.id < warmFrom);
  const warmQueue = uncached.filter((c) => c.id >= warmFrom);

  const stageStart = Date.now();
  // Only Overpass work waits on this deadline; right on red gets its own budget below.
  const deadline = queue.length ? createDeadline(hardMs, softMs, opts.extendWhile, opts.signal) : undefined;

  const clientSignal = opts.signal ?? new AbortController().signal;
  const parallelLimit = () => (opts.fetcher ? MAX_PARALLEL_CUSTOM : Math.max(1, availableEndpoints().length * MAX_ACTIVE_PER_ENDPOINT));
  const gen = generation;
  /** Chunk fetches of this stage running or still queued (a fan-out hint for the default fetcher). */
  let inFlight = 0;

  const runChunk =
    (spec: ChunkSpec, pendingAfter: () => number) =>
    async (shared: AbortSignal): Promise<ParsedChunk> => {
      // Bounded even if the fetcher ignores its signal: background warming never runs past CHUNK_TASK_MAX_MS.
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      const life = lifetime.signal;
      if (shared.aborted || life.aborted) ac.abort();
      shared.addEventListener('abort', onAbort, { once: true });
      life.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => ac.abort(), CHUNK_TASK_MAX_MS);
      try {
        const resp = await raceAbort(fetcher(spec.query, ac.signal, { concurrent: inFlight + pendingAfter() }), ac.signal);
        const parsed = parseOverpassResponse(resp, spec.corridor);
        if (gen === generation) storeChunk(spec.key, parsed);
        return parsed;
      } finally {
        clearTimeout(timer);
        shared.removeEventListener('abort', onAbort);
        life.removeEventListener('abort', onAbort);
      }
    };

  /** Background cache warming for the first skipped candidate: bounded, never awaited by this request. */
  const startWarmUp = () => {
    if (!warmQueue.length || clientSignal.aborted || lifetime.signal.aborted) return;
    const warmWorker = async () => {
      while (warmQueue.length && !clientSignal.aborted && gen === generation) {
        const spec = warmQueue.shift()!;
        if (chunkCache.get(spec.key)) continue;
        inFlight++;
        try {
          await sharedChunks.run(spec.key, clientSignal, runChunk(spec, () => warmQueue.length));
        } catch (err) {
          if (isAllBlocked(err)) return; // every endpoint cooling down: stop warming
        } finally {
          inFlight--;
        }
      }
    };
    for (let i = 0; i < Math.min(parallelLimit(), warmQueue.length); i++) keepAlive(warmWorker());
  };

  /** Matches one planned candidate from its chunks; a failure only affects that candidate. */
  const matchPlan = (plan: CandidatePlan): 'ok' | 'incomplete' | 'failed' => {
    const route = plan.route;
    const data: ParsedChunk[] = [...plan.cached.values()];
    const usedKeys = [...plan.cached.keys()];
    for (const id of plan.chunkIds) {
      const key = chunks[id].key;
      const d = results.get(key);
      if (!d) {
        delete route.trafficControls;
        return 'incomplete';
      }
      data.push(d);
      usedKeys.push(key);
    }
    try {
      const nodeMap = new Map<number, OverpassNode>();
      const wayMap = new Map<string, OverpassWay>();
      for (const chunk of data) {
        for (const n of chunk.nodes) nodeMap.set(n.id, n);
        for (const w of chunk.ways) wayMap.set(`${w.id}/${w.nodes?.[0] ?? w.geometry?.[0]?.lat}/${w.geometry?.length}`, w);
      }
      route.trafficControls = matchControls(route, [...nodeMap.values()], [...wayMap.values()]);
      applyControlStopsToManeuvers(route);
      return 'ok';
    } catch {
      // Bad data must never fail the route request: this candidate becomes "unknown" and its chunks are refetched next time.
      delete route.trafficControls;
      for (const k of usedKeys) chunkCache.delete(k);
      return 'failed';
    }
  };

  // Right on red shares one call budget across the early lookup (best candidate) and the final one (all candidates).
  const mapillaryBudget = { remaining: MAX_MAPILLARY_CALLS };
  /** Stops the early lookup's waiting at the hard cap or when the stage ends; its calls finish in the background. */
  const earlyAc = new AbortController();
  const best = plans.find((p) => p.status === 'planned');
  let earlyStarted = false;
  /**
   * Once the best candidate's own chunks are in, match it and start its right-on-red lookups while the
   * alternatives' chunks are still loading. The final lookup joins these calls (shared in-flight / cache).
   */
  const maybeStartEarly = () => {
    if (earlyStarted || !best || opts.signal?.aborted) return;
    for (const id of best.chunkIds) if (!results.has(chunks[id].key)) return;
    earlyStarted = true;
    if ((best.outcome = matchPlan(best)) !== 'ok') return;
    const earlyTimer = setTimeout(() => earlyAc.abort(), Math.max(0, hardMs - (Date.now() - stageStart)));
    keepAlive(
      populateRightOnRed([best.route], {
        signal: earlyAc.signal,
        fetcher: opts.mapillaryFetcher,
        turnOnRedSourceByControl: controlTurnOnRedSources,
        callBudget: mapillaryBudget,
      }).finally(() => clearTimeout(earlyTimer)),
    );
  };

  try {
    if (queue.length && deadline) {
      const parallel = parallelLimit();
      let stop = false;
      /** Planned chunks not answered yet: an early right-on-red start only helps while some are still loading. */
      let awaitedLeft = queue.length;
      maybeStartEarly(); // the best candidate may already be fully cached while alternatives still load

      const worker = async () => {
        while (!stop && !deadline.fired && queue.length) {
          const spec = queue.shift()!;
          const hit = chunkCache.get(spec.key);
          if (hit) {
            results.set(spec.key, hit);
            awaitedLeft--;
            continue;
          }
          inFlight++;
          const pending = sharedChunks.run(spec.key, clientSignal, runChunk(spec, () => queue.length));
          // We may stop waiting before it settles; it still fills the cache after the response (kept alive on Workers).
          keepAlive(pending.finally(() => inFlight--));
          const out = await Promise.race([
            pending.then(
              (v) => ({ ok: true as const, v }),
              (e: unknown) => ({ ok: false as const, e }),
            ),
            deadline.promise,
          ]);
          if (out === DEADLINE) {
            stop = true;
            break;
          }
          awaitedLeft--;
          if (out.ok) {
            results.set(spec.key, out.v);
            // Only worth it while other chunks are still loading (otherwise the final lookup starts right away).
            if (awaitedLeft > 0) maybeStartEarly();
          } else if (isAllBlocked(out.e)) {
            stop = true;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, worker));
      // Warm-up only uses budget the planned candidates didn't need, so it is skipped after a deadline or all-blocked stop.
      if (!stop && !deadline.fired) startWarmUp();
    } else {
      startWarmUp();
    }

    // ---- 3. Match per candidate (a failure only affects that candidate) -----------------------------
    let failed = 0;
    let skipped = 0;
    // Warnings follow candidate outcomes (a failed warm-up chunk alone is not worth one).
    for (const plan of plans) {
      if (plan.status === 'empty') {
        plan.route.trafficControls = [];
        continue;
      }
      if (plan.status === 'skipped') {
        delete plan.route.trafficControls;
        skipped++;
        continue;
      }
      if ((plan.outcome ??= matchPlan(plan)) !== 'ok') failed++;
    }

    // ---- 4. Right-on-red (NYC city rule + Mapillary NTOR signs) with its own short budget -------
    // MAPILLARY_BUDGET_MS from now, stretched while elevation (extendWhile) is still running, so it
    // overlaps that wait instead of adding to it. Both wait timers are clamped to what is left of hardMs.
    if (!opts.signal?.aborted) {
      const remainingMs = Math.max(0, hardMs - (Date.now() - stageStart));
      const mapillaryAc = new AbortController();
      let budget: ReturnType<typeof createDeadline> | undefined;
      if (remainingMs < MIN_MAPILLARY_WINDOW_MS) {
        // No time for a round trip: an aborted signal lets populateRightOnRed apply only cached
        // Mapillary signs and the offline NYC rule without starting any network fetch.
        mapillaryAc.abort();
      } else {
        budget = createDeadline(remainingMs, Math.min(MAPILLARY_BUDGET_MS, remainingMs), opts.extendWhile, opts.signal);
        void budget.promise.then(() => mapillaryAc.abort());
      }
      try {
        await populateRightOnRed(routes, {
          signal: mapillaryAc.signal,
          fetcher: opts.mapillaryFetcher,
          turnOnRedSourceByControl: controlTurnOnRedSources,
          callBudget: mapillaryBudget,
        });
      } finally {
        budget?.cancel();
      }
    }

    if (failed) return routes.some((r) => r.trafficControls !== undefined) ? TRAFFIC_CONTROLS_PARTIAL_WARNING : TRAFFIC_CONTROLS_WARNING;
    if (skipped) return TRAFFIC_CONTROLS_SKIPPED_WARNING;
    return undefined;
  } finally {
    deadline?.cancel();
    earlyAc.abort();
  }
}
