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
 *  - A route sample can be COVER_TOL_M (9 m) from the simplified polyline,
 *    plus half the sample spacing (4 m). Add that margin to the match radius
 *    so a shared corridor includes the same evidence as a separate request.
 *
 * Caps (decided for long trips)
 *  - At most MAX_OVERPASS_CALLS (8) new calls per request, each <= CHUNK_MAX_M
 *    (15 km) and <= CHUNK_MAX_POINTS (80) polyline points: up to ~120 km of new
 *    non-motorway corridor per request (less on winding roads). This is the only
 *    budget; cached corridor is free.
 *  - Candidates are planned in rank order (the caller sorts fixed/eco/fastest
 *    first), their pieces in route order. Pieces that don't fit the budget are
 *    left out: only those stretches are unknown (TRAFFIC_CONTROLS_SKIPPED_WARNING),
 *    and retries converge (each retry only pays for corridor still missing).
 *  - Destination tail: when a candidate's new corridor would be one heavy call
 *    (>= TAIL_ISOLATE_MIN_POINTS), its last TAIL_ISOLATE_M get their own call.
 *    Every alternative shares that stretch and odd end points live there, so a
 *    failure there costs only the tail.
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
 *    HTTP 429/5xx, unreachable (DNS) and non-JSON bodies (HTML served with 200)
 *    open that endpoint for BREAKER_BASE_COOLDOWN_MS, doubling per consecutive
 *    event up to BREAKER_MAX_COOLDOWN_MS (429: at least BREAKER_RATE_LIMIT_COOLDOWN_MS).
 *    A time-out or a timed-out/out-of-memory `remark` may only mean one heavy
 *    query: it is a strike, and SLOW_STRIKES_TO_TRIP in a row open the breaker.
 *    After the cool-down the endpoint is half-open: one probe at a time; a success
 *    closes it, a failure re-opens it for longer. When every endpoint is open, one
 *    opened by a single strike at least STALE_STRIKE_PROBE_MS ago (not a 429) gets
 *    an early probe, so a stale strike never blanks the next request.
 *  - A chunk that times out (or runs out of memory) is split in two and retried,
 *    within MAX_SPLIT_CALLS: awaited while MIN_SPLIT_WINDOW_MS of budget is left,
 *    otherwise in the background so a refresh finds the halves cached.
 *  - Early split: an awaited chunk silent for earlySplitDelayMs() (3-3.5 s, adapted to
 *    the best mirror's typical latency) also gets its halves
 *    fetched (once per chunk, same split budget, worker limit and pacing; never
 *    for background chunks or while every endpoint is cooling down). The original
 *    keeps running: whichever covers the stretch first is used, and the rest
 *    only fill the cache. A cold-area query can hang ~7 s on every mirror while
 *    its halves answer in ~2 s.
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
 * Partial results: each candidate is matched against every chunk that arrived
 * (plus the cache). Stretches no arrived corridor covers go to
 * `trafficControlsUnknownSpans` (no false "no light" there); `trafficControls`
 * stays undefined only when nothing along the candidate is known. Failures
 * never throw, and controls matched before a later failure are kept; the caller
 * gets a single warning instead.
 */
import { TRAFFIC_CONTROLS_PARTIAL_WARNING, TRAFFIC_CONTROLS_SKIPPED_WARNING, TRAFFIC_CONTROLS_WARNING } from '../../src/shared/trafficWarnings';
import { bearingDeg, haversineM, indexAtDistance, pointAtDistance } from '../../src/shared/geo';
import { CONTROL_CLUSTER_RADIUS_M } from '../../src/shared/signals';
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
import { edgeCacheGetJson, edgeCachePutJson, getEdgeCacheStore } from './edgeCache';
import {
  evictControlsTiles,
  getControlsTileReader,
  NearRoutes,
  readControlsTiles,
  resetR2ControlsCache,
  tilesForSpans,
  type DecodedControlsTile,
} from './controlTiles';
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
/** A probe's longest wait for its turn and its answer, amply. */
const PROBE_MS = 30_000;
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
/**
 * When every endpoint is cooling down, one whose breaker was opened by a single strike at least this long ago
 * (not a 429) may take one early probe, so a stale strike never blanks the next request.
 */
const STALE_STRIKE_PROBE_MS = 3_000;
/** Strikes further apart than this are not "in a row": an hour-old slow query says nothing about the endpoint now. */
const STRIKE_DECAY_MS = 60_000;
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
const CHUNK_MAX_M = 15_000;
const CHUNK_MAX_POINTS = 80;
const MAX_CANDIDATE_QUERY_M = 600_000;
const MIN_INTERIOR_SPAN_M = 150;
const SIMPLIFY_TOLERANCE_M = 8;
const COVER_SAMPLE_M = 8;
const COVER_TOL_M = 9;
const COVER_PAD_M = 40;
const UNCOVERED_MERGE_GAP_M = 250;
/** The last stretch before the destination (shared by every alternative, where odd geometry lives) gets its own call. */
const TAIL_ISOLATE_M = 1_500;
/** ...only when the rest is big enough that one call for everything would be heavy (simplified query points). */
const TAIL_ISOLATE_MIN_POINTS = 30;
/** Extra calls per request for splitting a chunk that timed out (each split costs two). */
const MAX_SPLIT_CALLS = 4;
/** Split halves are awaited only when at least this much of the wait budget is left; otherwise they warm the cache. */
const MIN_SPLIT_WINDOW_MS = 1_500;
/**
 * Floor of the early-split trigger (see earlySplitDelayMs): an awaited chunk with no answer after this long (or a bit
 * longer when the mirrors are typically slow) also gets its two halves fetched (the original keeps running;
 * whichever covers the stretch first counts). A cold-area query can hang ~7 s on every mirror while its halves
 * answer in ~2 s. Fast chunks never reach it, so normal routes make no extra calls.
 */
const EARLY_SPLIT_MS = 3_000;
/** Adaptive ceiling: a mirror that normally answers in ~3 s waits this long (halves keep ~2.5 s of the 6 s soft budget). */
const EARLY_SPLIT_MAX_MS = 3_500;
/** "Silent" means this many times slower than the best usable mirror's typical answer. */
const EARLY_SPLIT_LATENCY_FACTOR = 1.5;
/** Unknown stretches closer than this are reported as one. */
const UNKNOWN_MERGE_GAP_M = 30;

// Cache (memory budget for a 128 MB Worker isolate; see approxChunkBytes)
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const CACHE_MAX_ENTRIES = 2_000;
const CACHE_MAX_BYTES = 12 * 1024 * 1024;

// Matching
const MAX_MATCH_DIST_M = 12;
/** Allow about one lane of disagreement between the provider's path and a shared OSM junction. */
const MAX_JUNCTION_OFFSET_M = 6;
/** Geometry retained on each side of a control. Also bounds the search for corroborating signals. */
const WAY_TRIM_MARGIN_M = 30;
/** Maximum spacing along a road between two parts of an inferred junction. */
const MAX_JUNCTION_SPAN_M = 25;
/** A short connecting road across the median may be missing from the trimmed signal ways. */
const MAX_MEDIAN_GAP_M = 15;
const CORRIDOR_MARGIN_M = COVER_TOL_M + COVER_SAMPLE_M / 2;
const AROUND_RADIUS_M = MAX_MATCH_DIST_M + CORRIDOR_MARGIN_M;
const SIGNAL_RADIUS_M = WAY_TRIM_MARGIN_M + CORRIDOR_MARGIN_M;
/** Service roads (driveways, parking aisles, frontage lanes) must be this close to count as the route's road. */
const SERVICE_MAX_MATCH_DIST_M = 4;
const MAX_BEARING_DIFF_DEG = 35;
const MAX_DIR_BEARING_DIFF_DEG = 45;
const START_EXCLUSION_M = 15;
const CLUSTER_RADIUS_M = 35;
const PASS_SEPARATION_M = 40;
const TURN_STOP_RADIUS_M = 30;
const APPROACH_LOOKBACK_M = 30;

export { TRAFFIC_CONTROLS_PARTIAL_WARNING, TRAFFIC_CONTROLS_SKIPPED_WARNING, TRAFFIC_CONTROLS_WARNING };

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
  /** Called once, when the first attempt actually leaves (after pacing): until then a cancellation costs the mirror nothing. */
  onSent?: () => void;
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
function segDistM(lat: number, lng: number, a: ArrayLike<number>, seg: number): number {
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
  /** Until when a probe is waited for (0: none). One that never reports back went with its request (Workers). */
  probeUntil: number;
  /** Increments per probe; only the latest probe may clear `probeUntil`. */
  probeSeq: number;
  /** EWMA of recent latencies, ms (successes, plus lower bounds from slow cancellations and time-outs). */
  ewmaMs?: number;
  /** Consecutive cancellations after SLOW_CANCEL_MS, time-outs and timed-out/out-of-memory remarks. */
  slowStrikes: number;
  /** When the last strike was recorded (strikes older than STRIKE_DECAY_MS are forgotten). */
  lastStrikeAt: number;
  /** When the breaker last opened, and whether a 429 opened it (rate limits are always respected). */
  openedAt: number;
  rateLimited: boolean;
}

const makeEndpoints = (paceMs: number): EndpointState[] =>
  OVERPASS_ENDPOINTS.map((url, rank) => ({
    url,
    rank,
    pace: new MinInterval(paceMs),
    active: 0,
    blockedUntil: 0,
    failures: 0,
    probeUntil: 0,
    probeSeq: 0,
    slowStrikes: 0,
    lastStrikeAt: 0,
    openedAt: 0,
    rateLimited: false,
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
  resetR2ControlsCache();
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

const isProbing = (e: EndpointState, now = Date.now()) => now < e.probeUntil;

/** Closed, or half-open with no probe running. */
function isUsable(e: EndpointState, now = Date.now()): boolean {
  const state = breakerState(e, now);
  return state === 'closed' || (state === 'half-open' && !isProbing(e, now));
}

const expectedLatencyMs = (e: EndpointState) => e.ewmaMs ?? UNKNOWN_LATENCY_MS;

/**
 * How long an awaited chunk may stay silent before its halves start: EARLY_SPLIT_MS, stretched up to
 * EARLY_SPLIT_MAX_MS when the best usable mirror is typically slow (so a normal 3.8 s answer doesn't cost two extra
 * calls on the public mirrors), never later than that (a real hang still gets its halves inside the budget).
 */
export function earlySplitDelayMs(now = Date.now()): number {
  // Only mirrors we have measured: an unmeasured one says nothing about how slow "normal" is.
  const measured = endpoints.filter((e) => isUsable(e, now) && e.ewmaMs !== undefined);
  if (!measured.length) return EARLY_SPLIT_MS;
  const typical = Math.min(...measured.map((e) => e.ewmaMs!));
  return Math.min(EARLY_SPLIT_MAX_MS, Math.max(EARLY_SPLIT_MS, typical * EARLY_SPLIT_LATENCY_FACTOR));
}

/** Usable endpoints, best first: closed before half-open, then expected latency + load, then preference. */
function rankedEndpoints(now = Date.now()): EndpointState[] {
  const score = (e: EndpointState) => expectedLatencyMs(e) + e.active * ACTIVE_PENALTY_MS;
  return endpoints
    .filter((e) => isUsable(e, now))
    .sort((a, b) => Number(a.failures > 0) - Number(b.failures > 0) || score(a) - score(b) || a.rank - b.rank);
}

/**
 * Every endpoint is cooling down: one opened by a single, not-recent strike that was not a rate limit may take one
 * early probe (the oldest strike first). Repeated failures and 429s keep their full cool-down.
 */
function earlyProbeEndpoint(now = Date.now()): EndpointState | undefined {
  // One early probe at a time across all endpoints: the rest wait out their cool-down.
  if (endpoints.some((e) => isProbing(e, now) && breakerState(e, now) === 'open')) return undefined;
  return endpoints
    .filter((e) => e.failures === 1 && !e.rateLimited && !isProbing(e, now) && breakerState(e, now) === 'open' && now - e.openedAt >= STALE_STRIKE_PROBE_MS)
    .sort((a, b) => a.openedAt - b.openedAt || a.rank - b.rank)[0];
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

/**
 * Failures that may say more about the query than the endpoint: no answer in time, or a timed-out / out-of-memory
 * remark. One of them is a strike (two in a row open the breaker), and the chunk may be split and retried.
 */
export function isQuerySpecificOverpassFailure(err: unknown): boolean {
  if (!(err instanceof UpstreamError) || err.provider !== 'Overpass') return false;
  return err.providerCode === 'TIMEOUT' || err.providerCode === 'REMARK' || err.status === 504;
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
  const rateLimited = err instanceof UpstreamError && err.status === 429;
  if (rateLimited) cooldown = Math.max(cooldown, BREAKER_RATE_LIMIT_COOLDOWN_MS);
  e.rateLimited = rateLimited;
  e.openedAt = Date.now();
  e.blockedUntil = Math.max(e.blockedUntil, e.openedAt + cooldown);
}

/** A slow cancellation, time-out or timed-out remark: SLOW_STRIKES_TO_TRIP of them in a row open the breaker. */
function recordStrike(e: EndpointState, err?: unknown): void {
  const now = Date.now();
  if (now - e.lastStrikeAt > STRIKE_DECAY_MS) e.slowStrikes = 0;
  e.lastStrikeAt = now;
  if (++e.slowStrikes >= SLOW_STRIKES_TO_TRIP) openBreaker(e, err);
}

/** Our own cancellation of a sent call: not a failure, but a slow one is a health signal. */
function recordCancellation(e: EndpointState, elapsedMs: number): void {
  if (elapsedMs < SLOW_CANCEL_MS) return;
  blendLatency(e, elapsedMs * 1.25, true); // it would have taken longer than this
  recordStrike(e);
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
  // A token, so a stale probe settling late never clears the flag of a newer one.
  const probeToken = probe ? ++ep.probeSeq : 0;
  if (probe) ep.probeUntil = Date.now() + PROBE_MS;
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
      // A probe that fails re-opens at once; otherwise one heavy query's time-out is a strike, not an outage.
      if (isQuerySpecificOverpassFailure(err) && (err as UpstreamError).status !== 504 && !probe) recordStrike(ep, err);
      else openBreaker(ep, err);
    } else if (sentAt !== undefined && isCancellation(err)) {
      recordCancellation(ep, Date.now() - sentAt);
    }
    throw err;
  } finally {
    ep.active--;
    if (probe && ep.probeSeq === probeToken) ep.probeUntil = 0;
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
  /** Set when every endpoint is cooling down and a stale single strike gets one early probe. */
  let earlyProbe: EndpointState | undefined;
  if (!order.length) {
    earlyProbe = earlyProbeEndpoint();
    if (!earlyProbe) return Promise.reject(allBlockedError());
    order.push(earlyProbe);
  }
  if (signal?.aborted) return Promise.reject(new UpstreamError('Overpass request was cancelled', 'Overpass', undefined, 'CANCELLED'));

  return new Promise<OverpassResponse>((resolve, reject) => {
    let next = 0;
    let running = 0;
    let settled = false;
    let lastErr: unknown;
    let sentReported = false;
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
        if (isUsable(candidate) || (candidate === earlyProbe && !isProbing(candidate))) ep = candidate;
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
        if (!settled && !sentReported) {
          sentReported = true;
          hints?.onSent?.();
        }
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
          // A time-out (the query may be too heavy) is reported over a later unrelated failure: it decides whether the chunk is split.
          if (!isQuerySpecificOverpassFailure(lastErr) || isQuerySpecificOverpassFailure(err)) lastErr = err;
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
  'bridge',
  'tunnel',
  'layer',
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

// Shared (cross-isolate) persistence of parsed Overpass chunks. OSM data only; the corridor is rebuilt from the
// requesting chunk's own pieces, so only the sanitized nodes and ways are stored (plain JSON, no Maps/typed arrays).
const EDGE_KEY_PREFIX = 'ovp:v2:'; // v1 did not include the wider signal corridor
const EDGE_TTL_S = CACHE_TTL_MS / 1000;
/** A slow edge-cache read must never delay the Overpass call it tries to save. */
const EDGE_LOOKUP_BUDGET_MS = 600;
/** Cap on how long R2 tile reads may hold up the stage; the stage hard cap is extended by the time actually spent (up to this). */
const R2_READ_CAP_MS = 3_000;

interface EdgeChunkPayload {
  v: 1;
  nodes: OverpassNode[];
  ways: OverpassWay[];
}

function writeChunkToEdge(key: string, chunk: ParsedChunk): void {
  const payload: EdgeChunkPayload = { v: 1, nodes: chunk.nodes, ways: chunk.ways };
  edgeCachePutJson(EDGE_KEY_PREFIX + key, payload, EDGE_TTL_S);
}

/** Rebuilds a ParsedChunk from an edge-cache payload (re-validated: nothing unchecked reaches the cache). */
function chunkFromEdge(payload: unknown, corridor: Float64Array[]): ParsedChunk | undefined {
  const p = payload as Partial<EdgeChunkPayload> | null;
  if (!p || typeof p !== 'object' || p.v !== 1 || !Array.isArray(p.nodes) || !Array.isArray(p.ways)) return undefined;
  // The entry was written from an already sanitized chunk; only guard against a corrupt or foreign shape.
  for (const n of p.nodes) {
    if (!n || n.type !== 'node' || !isFiniteNumber(n.id) || !validLat(n.lat) || !validLon(n.lon)) return undefined;
  }
  for (const w of p.ways) {
    if (!w || w.type !== 'way' || !isFiniteNumber(w.id) || !Array.isArray(w.geometry) || w.geometry.length < 2) return undefined;
    if (w.nodes !== undefined && (!Array.isArray(w.nodes) || w.nodes.length !== w.geometry.length)) return undefined;
  }
  const chunk: ParsedChunk = { nodes: p.nodes, ways: p.ways, corridor, bytes: 0 };
  chunk.bytes = chunkDataBytes(chunk);
  return chunk;
}

/**
 * Looks up `specs` in the shared edge cache in parallel and returns what arrived within `budgetMs`
 * (late answers are ignored). Resolves immediately when no edge store is bound.
 */
async function lookupEdgeChunks(specs: readonly ChunkSpec[], budgetMs: number, signal?: AbortSignal): Promise<Map<string, ParsedChunk>> {
  const found = new Map<string, ParsedChunk>();
  if (!specs.length || !getEdgeCacheStore()) return found;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const all = Promise.all(
    specs.map(async (spec) => {
      const payload = await edgeCacheGetJson<unknown>(EDGE_KEY_PREFIX + spec.key);
      if (closed || payload === null) return;
      const chunk = chunkFromEdge(payload, spec.corridor);
      if (chunk) found.set(spec.key, chunk);
    }),
  );
  try {
    await Promise.race([
      all,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs);
        signal?.addEventListener('abort', () => resolve(), { once: true });
      }),
    ]);
  } finally {
    closed = true;
    clearTimeout(timer);
  }
  return found;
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
  /** Route segment bearings at this pass, including the incoming segment at a turn. */
  bearings: number[];
  /** A nearby turn just before this point, useful only at a node shared by both roads. */
  turnIn?: number;
}

interface RouteHit {
  distanceM: number;
  perpDistM: number;
  bearing: number;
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

/** Finds each distinct pass of `routePoints` within `radiusM` of `p`. */
function projectOntoRoute(p: LatLng, routePoints: readonly RoutePoint[], grid: RouteGrid, radiusM: number): RouteProjection[] {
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

  const hits: RouteHit[] = [];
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
    // A zero-length segment (duplicated vertex) has no direction: its point is covered by the neighbouring segments,
    // and a made-up bearing of 0 could wrongly accept or reject a control there.
    if (!(len2 > 1e-4)) continue;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const perpDistM = Math.hypot(ax + t * dx, ay + t * dy);
    if (!(perpDistM <= radiusM)) continue;

    const distanceM = a.distanceM + t * (b.distanceM - a.distanceM);
    if (!Number.isFinite(distanceM)) continue;
    const bearing = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
    hits.push({ distanceM, perpDistM, bearing });
  }

  if (!hits.length) return [];

  hits.sort((u, v) => u.distanceM - v.distanceM);
  if (radiusM === MAX_MATCH_DIST_M || hits.length === 1) return groupRouteHits(hits);
  // The wider search for cross streets must never join two direct passes into one. Keep a wider
  // pass only when the route never comes within ordinary matching distance on that pass.
  const direct = hits.filter((h) => h.perpDistM <= MAX_MATCH_DIST_M);
  if (direct.length === hits.length || !direct.length) return groupRouteHits(hits);
  return [...groupRouteHits(direct), ...groupRouteHits(hits).filter((p) => p.perpDistM > MAX_MATCH_DIST_M)];
}

/** Group hits into distinct passes along the route so out-and-back routes match each pass separately. */
function groupRouteHits(hits: RouteHit[]): RouteProjection[] {
  const passes: RouteHit[][] = [];
  for (const h of hits) {
    const cur = passes.at(-1);
    // A tight turnaround can put two opposing passes inside the search circle at once.
    if (cur && h.distanceM - cur.at(-1)!.distanceM <= PASS_SEPARATION_M &&
      !(h.distanceM - cur[0].distanceM > 1 && angleDiffDeg(h.bearing, cur[0].bearing) > 135)) cur.push(h);
    else passes.push([h]);
  }

  return passes.map((group) => {
    let best = group[0];
    for (const h of group) if (h.perpDistM < best.perpDistM) best = h;
    // At a corner, keep both nearly tied bearings. A slightly offset turn is weaker evidence:
    // it must never displace the bearings of a corner the route actually passes through.
    const bearings = [best.bearing];
    let turnIn: number | undefined;
    for (const h of group) {
      const aheadM = best.distanceM - h.distanceM;
      if (Math.abs(h.perpDistM - best.perpDistM) <= 0.5 && Math.abs(aheadM) <= 1) {
        if (!bearings.some((brg) => angleDiffDeg(brg, h.bearing) < 5)) bearings.push(h.bearing);
      } else if (aheadM > 0 && aheadM <= MAX_JUNCTION_OFFSET_M && h.perpDistM <= MAX_JUNCTION_OFFSET_M && axisDiffDeg(h.bearing, best.bearing) >= 45) {
        turnIn = h.bearing;
      }
    }
    return { distanceM: best.distanceM, perpDistM: best.perpDistM, bearings, turnIn };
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

interface Alignment {
  way: OverpassWay;
  nodeIndex: number;
  hasNext: boolean;
  routeBrg: number;
  travelAlongWay: 'forward' | 'backward';
  diff: number;
}

interface ControlMatch {
  control: TrafficControl;
  features?: LightOsmFeatures;
  /** Crossing road at a vehicle light connected to this walk along the driver's approach. */
  junction?: OverpassWay;
}

interface CrossSignal {
  way: OverpassWay;
  distanceM: number;
  bearing: number;
  side: number;
  /** A vertex on the route, where this arm either ends, connects to the route, or continues. */
  junction?: 'end' | 'shared' | 'through';
  /** Signed distance from an approach endpoint to the route. Positive when it stops short. */
  endGapM?: number;
}

const vertex = (way: OverpassWay, i: number): LatLng => {
  const p = way.geometry![i];
  return { lat: p.lat, lng: p.lon };
};

/** Just before a merge a ramp and the through road can share a bearing. Check the approach farther back. */
function followsRamp(
  points: RoutePoint[],
  distanceM: number,
  { way, nodeIndex, travelAlongWay }: Alignment,
): boolean {
  const step = travelAlongWay === 'forward' ? -1 : 1;
  const back = Math.min(distanceM, APPROACH_LOOKBACK_M);
  let p = vertex(way, nodeIndex);
  let d = 0;
  for (let i = nodeIndex + step; i >= 0 && i < way.geometry!.length && d < back; i += step) {
    const q = vertex(way, i);
    const length = haversineM(p, q);
    if (length < 0.01) continue;
    const t = Math.min(1, (back - d) / length);
    p = { lat: p.lat + t * (q.lat - p.lat), lng: p.lng + t * (q.lng - p.lng) };
    d += t * length;
  }
  return haversineM(p, pointAtDistance(points, distanceM - d)) <= MAX_MATCH_DIST_M;
}

function isGradeSeparated(way: OverpassWay): boolean {
  const { bridge, tunnel, layer } = way.tags ?? {};
  return (!!bridge && bridge !== 'no') || (!!tunnel && tunnel !== 'no') || (!!layer && layer !== '0');
}

function isJunctionRoad(way: OverpassWay): boolean {
  return /^(trunk|primary|secondary|tertiary|unclassified|residential)$/.test(way.tags?.highway ?? '') &&
    !way.tags?.junction && !isGradeSeparated(way);
}

/** A vehicle signal can also mark a crossing. A pedestrian-only light cannot confirm another approach. */
function isVehicleSignal(tags: OverpassNode['tags']): tags is Record<string, string> {
  return tags?.highway === 'traffic_signals' && tags.traffic_signals !== 'pedestrian_crossing' && isSignalControlNode(tags);
}

/** A divided road can change names at the junction (Library Ave becomes Capitol Trl on DE 72). */
function sameRoad(a: OverpassWay, b: OverpassWay): boolean {
  if (a.id === b.id || (a.tags?.name && a.tags.name === b.tags?.name)) return true;
  const refs = b.tags?.ref?.split(';').map((s) => s.trim());
  return !!a.tags?.ref?.split(';').some((s) => s.trim() && refs?.includes(s.trim()));
}

/** Only an inward-facing signal can be half of a pair across a through route. */
function crossSignal(
  { way, index }: ParentWayRef,
  pass: RouteProjection,
  points: RoutePoint[],
  dirTag: string | undefined,
  waysByNode: Map<number, ParentWayRef[]>,
): CrossSignal | undefined {
  const { distanceM, perpDistM } = pass;
  if (perpDistM < 2 || !isJunctionRoad(way) || (!isOnewayWay(way) && !dirTag)) return;
  const at = pointAtDistance(points, distanceM);
  const before = pointAtDistance(points, distanceM - MAX_JUNCTION_SPAN_M);
  const after = pointAtDistance(points, distanceM + MAX_JUNCTION_SPAN_M);
  // A route that only comes up to the corner or takes a slip lane need not go through the lights.
  if (haversineM(at, after) < MAX_MATCH_DIST_M || angleDiffDeg(bearingDeg(before, at), bearingDeg(at, after)) > 30) return;
  const p = vertex(way, index);
  const towardRoute = bearingDeg(p, at);
  const routeBearing = bearingDeg(before, after);
  const side = Math.sign(Math.sin((towardRoute - routeBearing) * DEG));
  for (const step of [1, -1] as const) {
    const travel = step === 1 ? 'forward' : 'backward';
    if (!onewayAllows(way, travel)) continue;
    const bearing = wayOutBearing(way, index, step, NaN);
    if (!(angleDiffDeg(bearing, towardRoute) <= MAX_BEARING_DIFF_DEG) || !directionMatches(dirTag, travel, bearing)) continue;
    if (!isOnewayWay(way) && directionMatches(dirTag, step === 1 ? 'backward' : 'forward', (bearing + 180) % 360)) continue;
    let reaches = false;
    let endGapM: number | undefined;
    let junction: CrossSignal['junction'];
    for (let i = index + step; i >= 0 && i < way.geometry!.length; i += step) {
      const q = vertex(way, i);
      const prev = vertex(way, i - step);
      const gap = segDistM(at.lat, at.lng, [prev.lat, prev.lng, q.lat, q.lng], 0);
      if (gap <= MAX_MEDIAN_GAP_M && gap < perpDistM) reaches = true;
      // Trimming keeps the first vertex beyond the margin. Its segment is useful, its apparent
      // endpoint is not evidence of a junction. A continuous way can have a shared vertex instead.
      const trimmed = haversineM(p, q) >= WAY_TRIM_MARGIN_M;
      const end = !trimmed && isWayEnd({ way, index: i });
      const peers = way.nodes && waysByNode.get(way.nodes[i]);
      if (end) {
        // The section between the abutments, rather than its approaches, carries the bridge tag.
        if (peers?.some((r) => isGradeSeparated(r.way) && wayBearingsAt(r.way, r.index).some((b) =>
          axisDiffDeg(b, bearing) <= MAX_BEARING_DIFF_DEG))) return;
        const toward = Math.sin((bearingDeg(q, at) - routeBearing) * DEG) * side;
        endGapM = toward * haversineM(q, at);
      }
      if (haversineM(q, at) <= MAX_JUNCTION_OFFSET_M) {
        reaches = true;
        if (peers?.some((r) => r.way.id !== way.id && isJunctionRoad(r.way) &&
          wayBearingsAt(r.way, r.index).some((b) => axisDiffDeg(b, routeBearing) <= MAX_BEARING_DIFF_DEG))) {
          junction = 'shared';
          break;
        }
        junction = end ? 'end' : 'through';
      }
      if (trimmed) break;
    }
    if (reaches) return { way, distanceM, bearing, side, junction, endGapM };
  }
}

function opposingJunctionArms(a: CrossSignal, b: CrossSignal): boolean {
  if (a.side === b.side || angleDiffDeg(a.bearing, b.bearing) < 150 || !sameRoad(a.way, b.way)) return false;
  if (a.junction === 'shared' || b.junction === 'shared') return true;
  if (a.way.id === b.way.id) return false;
  // Use the total gap so a lane offset cannot hide a missing bridge span. A numbered road
  // changing names across a median gives independent evidence of a junction.
  if (a.endGapM !== undefined && b.endGapM !== undefined && a.endGapM + b.endGapM > MAX_JUNCTION_OFFSET_M) {
    if (!a.way.tags?.name || !b.way.tags?.name || a.way.tags.name === b.way.tags.name) return false;
  }
  if (a.junction === 'end' || b.junction === 'end') return true;
  return !!a.junction && !!b.junction && isOnewayWay(a.way) && isOnewayWay(b.way);
}

/** Look along an actual crossing road, including any shape vertices in the median of a divided road. */
function signalAcrossJunction(
  { way: approach, routeBrg }: Alignment, at: LatLng, cross: ParentWayRef,
  nodes: Map<number, OverpassNode>, waysByNode: Map<number, ParentWayRef[]>,
): boolean {
  const { way, index } = cross;
  if (!way.nodes) return false;
  const junction = vertex(way, index);
  for (const step of [1, -1] as const) {
    let span = 0;
    for (let i = index + step; i >= 0 && i < way.nodes.length; i += step) {
      const p = vertex(way, i);
      span += haversineM(vertex(way, i - step), p);
      if (span > MAX_JUNCTION_SPAN_M) break;
      const tags = nodes.get(way.nodes[i])?.tags;
      if (!isVehicleSignal(tags) || haversineM(p, at) > WAY_TRIM_MARGIN_M) continue;
      const dir = tags['traffic_signals:direction'] ?? tags.direction;
      const travel = step === 1 ? 'backward' : 'forward';
      if (span <= MAX_MATCH_DIST_M && onewayAllows(way, travel) && directionMatches(dir, travel, bearingDeg(p, junction))) return true;
      // A junction light on the opposite carriageway can govern both directions. The median
      // road itself may be one-way in either direction. An explicit facing must still be obeyed.
      if (dir || !isOnewayWay(approach)) continue;
      if (waysByNode.get(way.nodes[i])?.some((r) => isJunctionRoad(r.way) && isOnewayWay(r.way) && sameRoad(approach, r.way) &&
        wayBearingsAt(r.way, r.index).some((b) => axisDiffDeg(b, routeBrg) <= MAX_BEARING_DIFF_DEG &&
          !onewayAllows(r.way, angleDiffDeg(b, routeBrg) < 90 ? 'forward' : 'backward')))) return true;
    }
  }
  return false;
}

/** A sharp turn inside wide lanes can cut diagonally across the corner of the mapped centerlines. */
function turnsAtJunction(points: RoutePoint[], fromM: number, toM: number, junction: LatLng): boolean {
  const start = Math.max(1, indexAtDistance(points, Math.min(fromM, toM)));
  const end = Math.min(points.length - 2, indexAtDistance(points, Math.max(fromM, toM)));
  for (let i = start; i <= end; i++) {
    const p = points[i];
    if (p.distanceM < Math.min(fromM, toM) || haversineM(junction, p) > Math.SQRT2 * MAX_MATCH_DIST_M) continue;
    if (axisDiffDeg(bearingDeg(points[i - 1], p), bearingDeg(p, points[i + 1])) >= 45) return true;
  }
  return false;
}

/**
 * Follow the driver's road from a signalized crosswalk to a shared junction. This also works on a
 * turn. A separate slip lane can get close to both crosswalks while missing the junction entirely.
 */
function crosswalkJunction(
  alignment: Alignment, pass: RouteProjection, points: RoutePoint[],
  nodes: Map<number, OverpassNode>, waysByNode: Map<number, ParentWayRef[]>,
): OverpassWay | 'bypass' | undefined {
  const { way, nodeIndex, travelAlongWay, routeBrg } = alignment;
  if (!way.nodes || way.nodes.length !== way.geometry!.length || !isJunctionRoad(way)) return;
  for (const sign of [1, -1]) {
    const step = travelAlongWay === 'forward' ? sign : -sign;
    let d = 0;
    for (let i = nodeIndex + step; i >= 0 && i < way.nodes.length; i += step) {
      const junction = vertex(way, i);
      d += haversineM(vertex(way, i - step), junction);
      const routeM = pass.distanceM + sign * d;
      if (d > MAX_JUNCTION_SPAN_M || routeM < 0 || routeM > points.at(-1)!.distanceM) break;
      const tags = nodes.get(way.nodes[i])?.tags;
      const at = pointAtDistance(points, routeM);
      const onRoute = haversineM(junction, at) <= MAX_MATCH_DIST_M || turnsAtJunction(points, pass.distanceM, routeM, junction);
      if (!onRoute && isVehicleSignal(tags) && pass.perpDistM > MAX_JUNCTION_OFFSET_M) return 'bypass';
      if (!onRoute) continue;
      const roads = waysByNode.get(way.nodes[i])?.filter((r) => r.way.id !== way.id && isJunctionRoad(r.way) &&
        wayBearingsAt(r.way, r.index).some((b) => axisDiffDeg(b, routeBrg) >= 50));
      if (!roads?.length) continue;
      // Never follow the old road past a junction the driver has already turned at.
      if (sign < 0) break;
      for (const cross of roads) {
        if (isVehicleSignal(tags) && directionMatches(tags['traffic_signals:direction'] ?? tags.direction, travelAlongWay, routeBrg)) return cross.way;
        if (signalAcrossJunction(alignment, at, cross, nodes, waysByNode)) return cross.way;
      }
      break;
    }
  }
}

function crossFeatures(way: OverpassWay): LightOsmFeatures {
  return { crossHighway: way.tags?.highway, crossLanes: parseCrossApproachLanes(way) };
}

/** Direct vehicle controls take precedence. A yield at a different junction need not hide the light. */
function hasDirectControl(matches: ControlMatch[], first: number, d: number): boolean {
  for (let j = first; j < matches.length && matches[j].control.distanceM <= d + CONTROL_CLUSTER_RADIUS_M; j++) {
    const c = matches[j].control;
    if (c.kind === 'pedestrian-signal') continue;
    if (c.kind !== 'yield' || Math.abs(c.distanceM - d) <= CLUSTER_RADIUS_M) return true;
  }
  return false;
}

function recoverJunctionSignals(points: RoutePoint[], matches: ControlMatch[], signals: CrossSignal[], startLightM: number): void {
  if (!signals.length && !matches.some((m) => m.junction)) return;
  matches.sort((a, b) => a.control.distanceM - b.control.distanceM);
  let first = 0;
  for (const walk of matches) {
    const d = walk.control.distanceM;
    if (!walk.junction || d - startLightM <= CONTROL_CLUSTER_RADIUS_M) continue;
    while (matches[first].control.distanceM < d - CONTROL_CLUSTER_RADIUS_M) first++;
    if (hasDirectControl(matches, first, d)) continue;
    // Keep the driver's actual stop line, settings key and approach attributes.
    walk.control.kind = 'signal';
    walk.control.crossStreet = wayDisplayName(walk.junction);
    walk.features = mergeLightFeatures(walk.features, crossFeatures(walk.junction));
  }

  // Pair only opposing inward-facing arms on the same road. A single continuous way needs a
  // shared junction vertex. Two separate carriageways can also confirm each other's geometry.
  signals.sort((a, b) => a.distanceM - b.distanceM || a.way.id - b.way.id);
  const recovered: ControlMatch[] = [];
  first = 0;
  for (let i = 0; i < signals.length; i++) {
    const a = signals[i];
    const d = a.distanceM;
    if (d - (recovered.at(-1)?.control.distanceM ?? startLightM) <= CONTROL_CLUSTER_RADIUS_M) continue;
    while (first < matches.length && matches[first].control.distanceM < d - CONTROL_CLUSTER_RADIUS_M) first++;
    if (hasDirectControl(matches, first, d)) continue;
    for (let j = i + 1; j < signals.length && signals[j].distanceM - d <= MAX_JUNCTION_SPAN_M; j++) {
      const b = signals[j];
      if (!opposingJunctionArms(a, b)) continue;
      const { lat, lng } = pointAtDistance(points, d);
      const crossStreet = wayDisplayName(a.way.tags?.name || !b.way.tags?.name ? a.way : b.way);
      const [major, minor] = highwayRank(a.way) <= highwayRank(b.way) ? [a.way, b.way] : [b.way, a.way];
      const features = mergeLightFeatures(crossFeatures(major), crossFeatures(minor))!;
      if (highwayRank(major) === highwayRank(minor)) {
        features.crossLanes = Math.max(parseCrossApproachLanes(major) ?? 0, parseCrossApproachLanes(minor) ?? 0) || undefined;
      }
      recovered.push({ control: { lat, lng, distanceM: d, kind: 'signal', ...(crossStreet && { crossStreet }) }, features });
      break;
    }
  }
  for (const m of recovered) matches.push(m);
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
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const rawMatches: ControlMatch[] = [];
  const crossSignals: CrossSignal[] = [];
  let startLightM = -Infinity;
  // One malformed control (or a corner case in the geometry code) skips only that control. When most of them fail,
  // the problem is systematic: rethrow so the caller reports "unknown" instead of a misleading "no controls".
  let attempted = 0;
  let errors = 0;
  let firstError: unknown;

  for (const node of nodes) {
    attempted++;
    try {
      matchNode(node);
    } catch (err) {
      errors++;
      firstError ??= err;
    }
  }
  if (errors > 0 && errors * 2 >= attempted) throw firstError;

  function matchNode(node: OverpassNode): void {
    const tags = node.tags;
    if (!isControlNode(tags)) return;
    const parentRefs = waysByNode.get(node.id);
    if (!parentRefs?.length) return;

    const vehicleSignal = isVehicleSignal(tags);
    const passes = projectOntoRoute({ lat: node.lat, lng: node.lon }, route.points, grid, vehicleSignal ? WAY_TRIM_MARGIN_M : MAX_MATCH_DIST_M);
    if (!passes.length) return;

    const parentBearings = parentRefs.map((ref) => ({
      ref,
      way: ref.way,
      bearings: wayBearingsAt(ref.way, ref.index),
    }));

    for (const pass of passes) {
      const atStart = pass.distanceM < START_EXCLUSION_M;
      if (atStart && !vehicleSignal) continue;
      if (roadKindAt(route.roadSections, pass.distanceM) === 'motorway') continue;

      const inTunnel = () => route.roadSections.some((s) => s.kind === 'tunnel' && s.startDistanceM <= pass.distanceM && pass.distanceM <= s.endDistanceM);
      if (vehicleSignal && !atStart && parentBearings.every((pb) =>
        pb.bearings.length && pb.bearings.every((b) => pass.bearings.every((r) => axisDiffDeg(b, r) >= 50)))) {
        if (inTunnel()) continue;
        for (const pb of parentBearings) {
          const arm = crossSignal(pb.ref, pass, route.points, tags['traffic_signals:direction'] ?? tags.direction, waysByNode);
          if (arm) crossSignals.push(arm);
        }
        continue;
      }
      if (pass.perpDistM > MAX_MATCH_DIST_M) continue;

      // A driveway / parking aisle / frontage lane next to the route is not the route's road unless the node is right on it.
      const eligible = pass.perpDistM > SERVICE_MAX_MATCH_DIST_M ? parentBearings.filter((pb) => !isServiceWay(pb.way)) : parentBearings;

      let bestAlign: Alignment | undefined;
      let wrongWay = false;

      const alignWith = (bearings: readonly number[]): void => {
        for (const routeBrg of bearings) {
          for (const pb of eligible) {
            for (const wBrg of pb.bearings) {
              const diffFwd = angleDiffDeg(wBrg, routeBrg);
              const diffBwd = angleDiffDeg((wBrg + 180) % 360, routeBrg);
              const diff = Math.min(diffFwd, diffBwd);
              if (diff > MAX_BEARING_DIFF_DEG) continue;
              const travelAlongWay = diffFwd <= diffBwd ? 'forward' : 'backward';
              if (!onewayAllows(pb.way, travelAlongWay)) {
                wrongWay = true;
                continue;
              }
              const hasNext =
                travelAlongWay === 'forward' ? pb.ref.index < pb.way.geometry!.length - 1 : pb.ref.index > 0;
              if (
                !bestAlign ||
                (Math.abs(diff - bestAlign.diff) < 1
                  ? (hasNext && !bestAlign.hasNext) || (hasNext === bestAlign.hasNext && diff < bestAlign.diff)
                  : diff < bestAlign.diff)
              ) {
                bestAlign = { way: pb.way, nodeIndex: pb.ref.index, hasNext, routeBrg, travelAlongWay, diff };
              }
            }
          }
        }
      };

      // At a corner vertex the pass carries both the incoming and the outgoing route bearing. The road the driver
      // is ON when reaching the control is the approach road, so align with the incoming bearing first; the
      // departure bearing is only a fallback (e.g. no parent way lines up with the approach).
      if (pass.bearings.length > 1) {
        const incoming = approachBearing(route.points, pass.distanceM, pass.bearings[0]);
        const preferred = pass.bearings.reduce((a, b) => (angleDiffDeg(b, incoming) < angleDiffDeg(a, incoming) ? b : a));
        alignWith([preferred]);
        // A light on a parallel one-way road behind this turn is not a departure light.
        if (!bestAlign && wrongWay && pass.perpDistM > MAX_JUNCTION_OFFSET_M) continue;
      } else if (pass.turnIn !== undefined && eligible.length > 1 &&
        eligible.some((pb) => pb.bearings.some((b) => axisDiffDeg(b, pass.bearings[0]) <= MAX_BEARING_DIFF_DEG))) {
        // Only use a shifted turn at a shared node. A slip lane can pass close to the
        // straight road's stop line without ever reaching that light.
        alignWith([pass.turnIn]);
        // A passing two-way street a few metres past the corner need not be the approach.
        if (bestAlign?.hasNext && !isOnewayWay(bestAlign.way)) bestAlign = undefined;
      }
      if (!bestAlign) alignWith(pass.bearings);

      if (!bestAlign) continue;

      const isSig = isSignalControlNode(tags!);
      const dirTag = isSig
        ? tags!['traffic_signals:direction'] ?? tags!.direction
        : tags!.direction ?? tags!['stop:direction'] ?? tags!['traffic_signals:direction'];
      if (!directionMatches(dirTag, bestAlign.travelAlongWay, bestAlign.routeBrg)) continue;
      if (atStart) {
        // An actual stop line at departure also rules out inferring the same light farther ahead.
        startLightM = Math.max(startLightM, pass.distanceM);
        continue;
      }

      // Any vehicular parent way whose bearing is NOT along the matched route bearing is a crossing street.
      const crossingWays = parentBearings.filter((pb) => {
        if (pb.way.id === bestAlign!.way.id || !pb.bearings.length) return false;
        return pb.bearings.every((wBrg) => axisDiffDeg(wBrg, bestAlign!.routeBrg) > MAX_BEARING_DIFF_DEG);
      });

      const kind = classifyControl(tags!, crossingWays.length > 0);
      if (!kind) continue;
      const junction = kind === 'pedestrian-signal' && !inTunnel()
        ? crosswalkJunction(bestAlign, pass, route.points, nodesById, waysByNode)
        : undefined;
      if (junction === 'bypass') continue;

      if (isPriorityControlKind(kind) && pass.perpDistM > SERVICE_MAX_MATCH_DIST_M &&
        bestAlign.way.tags?.highway?.endsWith('_link') && !followsRamp(route.points, pass.distanceM, bestAlign)) continue;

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
        junction,
      });
    }
  }

  recoverJunctionSignals(route.points, rawMatches, crossSignals, startLightM);
  if (!rawMatches.length) return [];
  rawMatches.sort((a, b) => a.control.distanceM - b.control.distanceM);

  // Cluster controls within ~35 m along the route (dual-carriageway signals -> 1 intersection control).
  // The chosen control can absorb weaker markers on the far side. Bound every upgrade from
  // the first member so a chain of successively stronger controls cannot move the group forward.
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
    const stronger = CONTROL_PRIORITY[c.kind] > CONTROL_PRIORITY[best.kind];
    if (c.distanceM - (stronger ? clusterStart : best.distanceM) <= CLUSTER_RADIUS_M) {
      if (stronger) {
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

/**
 * 'ok' = every queryable stretch is known; 'partial' = some stretches are unknown (their chunk failed, timed out,
 * was cut by the deadline or did not fit the budget); 'unknown' = no stretch is known; 'failed' = matching threw.
 */
type MatchOutcome = 'ok' | 'partial' | 'unknown' | 'failed';

interface CandidatePlan {
  route: RouteCandidate;
  status: 'empty' | 'planned' | 'skipped' | 'failed';
  /** Queryable (non-motorway) stretches. */
  spans: Span[];
  /** Planned chunk ids (this request) this candidate needs. */
  chunkIds: Set<number>;
  /** Cache keys of earlier chunks that already cover part of it. */
  cachedKeys: Set<string>;
  /** R2 tile keys covering any R2-matched spans of this candidate. */
  r2TileKeys: Set<string>;
  /** Some of its uncovered stretches did not fit the per-request call budget. */
  budgetCut: boolean;
  /** Set once matched (early for the best candidate, so its right-on-red lookups can start sooner). */
  outcome?: MatchOutcome;
}

interface QueryPiece {
  pts: LatLng[];
  lenM: number;
  /** Within TAIL_ISOLATE_M of the destination: packed into the tail's own call. */
  tail?: boolean;
}

/** Everything fetched or cached for this request: one corridor index and one deduplicated node/way set. */
interface DataSnapshot {
  keys: string[];
  index: CorridorIndex;
  nodes: OverpassNode[];
  ways: OverpassWay[];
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
 * Monotonic cursor along `points`: returns a reusable `{ lat, lng }` object for
 * non-decreasing `d` without binary searching or per-step allocations.
 */
function createPointCursor(points: readonly RoutePoint[]): (d: number) => LatLng {
  let idx = 0;
  const n = points.length;
  const out: LatLng = { lat: points[0]?.lat ?? 0, lng: points[0]?.lng ?? 0 };
  return (d: number): LatLng => {
    if (n === 0) return out;
    if (d <= points[0].distanceM) {
      idx = 0;
      out.lat = points[0].lat;
      out.lng = points[0].lng;
      return out;
    }
    if (d >= points[n - 1].distanceM) {
      idx = n - 1;
      out.lat = points[n - 1].lat;
      out.lng = points[n - 1].lng;
      return out;
    }
    if (d < points[idx].distanceM) idx = 0;
    while (idx + 1 < n && points[idx + 1].distanceM <= d) idx++;
    const a = points[idx];
    const b = points[idx + 1];
    const span = b.distanceM - a.distanceM;
    const t = span > 0 ? Math.min(1, Math.max(0, (d - a.distanceM) / span)) : 0;
    out.lat = a.lat + (b.lat - a.lat) * t;
    out.lng = a.lng + (b.lng - a.lng) * t;
    return out;
  };
}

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
  const pointAt = createPointCursor(route.points);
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
      const p = pointAt(d);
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

function mergeSpans(list: Span[], gapM = UNCOVERED_MERGE_GAP_M): Span[] {
  const sorted = list.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last && s.start <= last.end + gapM) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/**
 * Stretches of `spans` that no corridor in `index` covers: what this request knows nothing about. Same sampling
 * and tolerance as planning (coverRoute), so a sample counts as known exactly when every node the matcher could
 * use there is in the data. Each unknown run is padded by half the sample spacing.
 */
function unknownStretches(route: RouteCandidate, spans: Span[], index: CorridorIndex): Span[] {
  const raw: Span[] = [];
  const always = () => true;
  const pointAt = createPointCursor(route.points);
  let hint: CorridorHit | undefined;
  for (const span of spans) {
    let runStart: number | undefined;
    let runEnd = 0;
    const closeRun = () => {
      if (runStart === undefined) return;
      raw.push({ start: Math.max(span.start, runStart - COVER_SAMPLE_M / 2), end: Math.min(span.end, runEnd + COVER_SAMPLE_M / 2) });
      runStart = undefined;
    };
    const steps = Math.max(1, Math.ceil((span.end - span.start) / COVER_SAMPLE_M));
    for (let s = 0; s <= steps; s++) {
      const d = span.start + ((span.end - span.start) * s) / steps;
      const p = pointAt(d);
      const hit = index.find(p.lat, p.lng, COVER_TOL_M, always, hint);
      if (hit) {
        hint = hit;
        closeRun();
        continue;
      }
      runStart ??= d;
      runEnd = d;
    }
    closeRun();
  }
  return mergeSpans(raw, UNKNOWN_MERGE_GAP_M);
}

/** Drops consecutive points that print the same in the query (`around:25,A,A,...` adds nothing). */
function dedupeAtQueryPrecision(pts: readonly LatLng[]): LatLng[] {
  const out: LatLng[] = [];
  let prev = '';
  for (const p of pts) {
    const k = `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
    if (k !== prev) out.push(p);
    prev = k;
  }
  return out;
}

/** Simplified, deduplicated, length/point-capped query pieces for the given stretches of a route. */
function piecesFor(route: RouteCandidate, stretches: Span[], tail = false): QueryPiece[] {
  const pieces: QueryPiece[] = [];
  for (const st of stretches) {
    const raw = extractSpanPoints(route.points, st.start, st.end);
    if (raw.length < 2) continue;
    for (const pts of splitPolylineChunks(dedupeAtQueryPrecision(simplifyPolyline(raw, SIMPLIFY_TOLERANCE_M)))) {
      const lenM = polylineLengthM(pts);
      if (!(lenM >= 1)) continue; // nothing to query around
      pieces.push(tail ? { pts, lenM, tail } : { pts, lenM });
    }
  }
  return pieces;
}

/**
 * Query pieces for a candidate's uncovered stretches. When they would all go into one call that is heavy enough
 * (TAIL_ISOLATE_MIN_POINTS), the last TAIL_ISOLATE_M before the destination is marked for its own call: every
 * alternative shares it, odd end points (parks, lakes, lots) live there, and a failure there then costs only that
 * stretch instead of the whole route. Longer candidates already span several calls, so they are left as they are.
 */
function planPieces(route: RouteCandidate, uncovered: Span[]): QueryPiece[] {
  const pieces = piecesFor(route, uncovered);
  const tailFrom = route.lengthM - TAIL_ISOLATE_M;
  const pts = pieces.reduce((s, p) => s + p.pts.length, 0);
  const lenM = pieces.reduce((s, p) => s + p.lenM, 0);
  if (pts < TAIL_ISOLATE_MIN_POINTS || pts > CHUNK_MAX_POINTS || lenM > CHUNK_MAX_M || tailFrom < TAIL_ISOLATE_M) return pieces;
  const head: Span[] = [];
  const tail: Span[] = [];
  for (const st of uncovered) {
    if (st.end <= tailFrom) head.push(st);
    else if (st.start >= tailFrom) tail.push(st);
    else {
      head.push({ start: st.start, end: tailFrom });
      tail.push({ start: tailFrom, end: st.end });
    }
  }
  if (!tail.length) return pieces;
  return [...piecesFor(route, head), ...piecesFor(route, tail, true)];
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
  /** Right-on-red lookup budget once controls are matched (default MAPILLARY_BUDGET_MS, 1500 ms). */
  mapillaryBudgetMs?: number;
}

/** A two-point piece shorter than twice this is not worth splitting further. */
const MIN_SPLIT_PIECE_M = 200;

const clearControls = (route: RouteCandidate) => {
  delete route.trafficControls;
  delete route.trafficControlsUnknownSpans;
};

/**
 * Two halves of a chunk whose query was too heavy (timed out / out of memory): its pieces in two groups of about
 * the same size, or its single piece cut in half (sharing the middle vertex, so the corridor stays continuous).
 */
function splitChunk(spec: ChunkSpec, firstId: number): ChunkSpec[] | undefined {
  let groups: LatLng[][][];
  if (spec.pieces.length >= 2) {
    let acc = 0;
    let cut = 1;
    for (let i = 0; i < spec.pieces.length - 1; i++) {
      acc += spec.pieces[i].length;
      cut = i + 1;
      if (acc >= spec.pts / 2) break;
    }
    groups = [spec.pieces.slice(0, cut), spec.pieces.slice(cut)];
  } else {
    const pts = spec.pieces[0];
    if (!pts) return undefined;
    if (pts.length >= 3) {
      const mid = Math.floor(pts.length / 2);
      groups = [[pts.slice(0, mid + 1)], [pts.slice(mid)]];
    } else if (pts.length === 2 && polylineLengthM(pts) >= 2 * MIN_SPLIT_PIECE_M) {
      const m = { lat: (pts[0].lat + pts[1].lat) / 2, lng: (pts[0].lng + pts[1].lng) / 2 };
      groups = [[[pts[0], m]], [[m, pts[1]]]];
    } else {
      return undefined;
    }
  }
  return groups.map((pieces, i) => ({
    id: firstId + i,
    pieces,
    pts: pieces.reduce((s, p) => s + p.length, 0),
    lenM: pieces.reduce((s, p) => s + polylineLengthM(p), 0),
    key: chunkCacheKey(pieces),
    query: buildOverpassQuery(pieces),
    corridor: pieces.map(toFlat),
  }));
}

/**
 * Populates `route.trafficControls` on each candidate (mutates the routes).
 * Routes are expected in rank order (most important first).
 *
 * Partial results: a chunk that fails, times out, is cut by the deadline or does not fit the call budget loses
 * only its own stretch. Each candidate is matched against all data that arrived (plus the cache); the stretches
 * none of it covers go to `trafficControlsUnknownSpans`, so nothing claims "no light" where we never looked.
 * `trafficControls` stays undefined only when nothing along the candidate is known.
 *
 * Returns one warning: TRAFFIC_CONTROLS_WARNING when nothing could be loaded at all,
 * TRAFFIC_CONTROLS_PARTIAL_WARNING when some stretches failed, TRAFFIC_CONTROLS_SKIPPED_WARNING when stretches
 * were only left out by the per-request budget. Never throws: whatever was matched before a failure stays.
 */
export async function addTrafficControls(routes: RouteCandidate[], opts: TrafficControlsOptions = {}): Promise<string | undefined> {
  if (!routes.length) return undefined;
  const fetcher = opts.fetcher ?? defaultOverpassFetcher;
  const hardMs = opts.deadlineMs ?? DEADLINE_MS;
  const softMs = Math.min(hardMs, opts.softDeadlineMs ?? SOFT_DEADLINE_MS);
  const stageStart = Date.now();
  /**
   * Absolute hard cap of the stage. DEADLINE_MS is measured from when Overpass work starts; time spent before that
   * (R2 tile reads, edge-cache lookups) extends the cap by at most R2_READ_CAP_MS + EDGE_LOOKUP_BUDGET_MS.
   */
  let hardEndAt = stageStart + hardMs;
  let overpassStartAt = stageStart;
  let deadline: ReturnType<typeof createDeadline> | undefined;
  /** Stops the early right-on-red lookup's waiting at the hard cap or when the stage ends; its calls finish in the background. */
  const earlyAc = new AbortController();

  try {
    // Incremental snapshot state: newly loaded R2 tiles and Overpass chunks append directly
    // into one CorridorIndex + node/way map instead of rebuilding on each snapshot() call.
    const snapIndex = new CorridorIndex();
    const snapKeys: string[] = [];
    const snapAddedKeys = new Set<string>();
    const snapNodeMap = new Map<number, OverpassNode>();
    const snapWayMap = new Map<string, OverpassWay>();
    let cachedSnap: DataSnapshot | undefined;

    const addElementsToSnapshot = (k: string, nodes: readonly OverpassNode[], ways: readonly OverpassWay[], corridor?: readonly Float64Array[]) => {
      if (snapAddedKeys.has(k)) return;
      snapAddedKeys.add(k);
      snapKeys.push(k);
      if (corridor?.length) snapIndex.add(k, undefined, corridor);
      for (const n of nodes) snapNodeMap.set(n.id, n);
      for (const w of ways) snapWayMap.set(`${w.id}/${w.nodes?.[0] ?? w.geometry?.[0]?.lat}/${w.geometry?.length}`, w);
      cachedSnap = undefined;
    };
    const addCorridorToSnapshot = (k: string, corridor: readonly Float64Array[]) => {
      if (snapAddedKeys.has(k)) return;
      snapAddedKeys.add(k);
      snapKeys.push(k);
      snapIndex.add(k, undefined, corridor);
      cachedSnap = undefined;
    };

    // ---- 0. Try static R2 US controls tiles when configured and no custom fetcher is injected ----
    const tileReader = opts.fetcher ? undefined : getControlsTileReader();
    let loadedTiles = new Map<string, DecodedControlsTile>();
    const precomputedSpans: Array<Span[] | undefined> = new Array(routes.length);

    if (tileReader && !opts.signal?.aborted) {
      const uniqueTiles: Array<{ key: string; latIdx: number; lngIdx: number }> = [];
      const seenTileKeys = new Set<string>();
      const near = new NearRoutes();
      for (let ri = 0; ri < routes.length; ri++) {
        const route = routes[ri];
        try {
          const spans = queryableSpans(route);
          precomputedSpans[ri] = spans;
          if (!spans.length || route.points.length < 2) continue;
          if (spans.reduce((s, x) => s + (x.end - x.start), 0) > MAX_CANDIDATE_QUERY_M) continue;
          near.add(route.points);
          for (const t of tilesForSpans(route.points, spans)) {
            if (!seenTileKeys.has(t.key)) {
              seenTileKeys.add(t.key);
              uniqueTiles.push(t);
            }
          }
        } catch {
          // Bad route geometry is handled per-candidate in step 1 below.
        }
      }
      if (uniqueTiles.length) {
        const r2Ac = new AbortController();
        const onClientAbort = () => r2Ac.abort();
        opts.signal?.addEventListener('abort', onClientAbort, { once: true });
        const r2Timer = setTimeout(() => r2Ac.abort(), Math.max(1, Math.min(hardMs, R2_READ_CAP_MS) - (Date.now() - stageStart)));
        try {
          loadedTiles = await readControlsTiles(uniqueTiles, r2Ac.signal, near);
        } catch {
          loadedTiles = new Map();
        } finally {
          clearTimeout(r2Timer);
          opts.signal?.removeEventListener('abort', onClientAbort);
        }
      }
    }

    // ---- 1. Plan one deduplicated corridor, candidates in rank order -------------------------------
    const local = new CorridorIndex();
    const chunks: ChunkSpec[] = [];
    const plans: CandidatePlan[] = [];
    /** Cached chunks looked up while planning (captured now, so eviction during the request can't lose them). */
    const cachedSeen = new Map<string, ParsedChunk | undefined>();
    const acceptCached = (key: string) => {
      if (!cachedSeen.has(key)) {
        const hit = chunkCache.get(key);
        cachedSeen.set(key, hit);
        if (hit) addElementsToSnapshot(key, hit.nodes, hit.ways, hit.corridor);
      }
      return cachedSeen.get(key) !== undefined;
    };
    let open: ChunkSpec | undefined;
    let openTail: ChunkSpec | undefined;
    const newChunk = (): ChunkSpec => {
      const c: ChunkSpec = { id: chunks.length, pieces: [], pts: 0, lenM: 0, key: '', query: '', corridor: [] };
      chunks.push(c);
      return c;
    };
    /**
     * Packs pieces (in route order) into the open chunks / new chunks while the call budget lasts. A piece that
     * doesn't fit is left out (its stretch stays unknown) instead of dropping the whole candidate.
     */
    const pack = (pieces: QueryPiece[]): { ids: Set<number>; complete: boolean } => {
      const ids = new Set<number>();
      let complete = true;
      for (const piece of pieces) {
        let target = piece.tail ? openTail : open;
        if (!target || target.pts + piece.pts.length > CHUNK_MAX_POINTS || target.lenM + piece.lenM > CHUNK_MAX_M) {
          if (chunks.length >= MAX_OVERPASS_CALLS) {
            complete = false;
            continue;
          }
          target = newChunk();
          if (piece.tail) openTail = target;
          else open = target;
        }
        target.pieces.push(piece.pts);
        target.pts += piece.pts.length;
        target.lenM += piece.lenM;
        ids.add(target.id);
      }
      return { ids, complete };
    };

    for (let ri = 0; ri < routes.length; ri++) {
      const route = routes[ri];
      const plan: CandidatePlan = {
        route,
        status: 'empty',
        spans: [],
        chunkIds: new Set(),
        cachedKeys: new Set(),
        r2TileKeys: new Set(),
        budgetCut: false,
      };
      plans.push(plan);
      try {
        const spans = precomputedSpans[ri] ?? queryableSpans(route);
        if (!spans.length || route.points.length < 2) continue;
        plan.spans = spans;
        if (spans.reduce((s, x) => s + (x.end - x.start), 0) > MAX_CANDIDATE_QUERY_M) {
          plan.status = 'skipped';
          continue;
        }
        let spansForOverpass = spans;
        if (loadedTiles.size > 0) {
          spansForOverpass = [];
          for (let si = 0; si < spans.length; si++) {
            const s = spans[si];
            // Request 65 tiles (> DEFAULT_MAX_TILES=64) to detect truncation: a truncated span must fall back to Overpass
            // rather than marking its uncovered tail past tile 64 as "known with 0 controls".
            const sTiles = tilesForSpans(route.points, [s], 65);
            if (sTiles.length > 0 && sTiles.length <= 64 && sTiles.every((t) => loadedTiles.has(t.key))) {
              const spanPts = extractSpanPoints(route.points, s.start, s.end);
              if (spanPts.length >= 2) {
                for (const t of sTiles) {
                  plan.r2TileKeys.add(t.key);
                  const tile = loadedTiles.get(t.key)!;
                  addElementsToSnapshot(t.key, tile.nodes, tile.ways);
                }
                addCorridorToSnapshot(`r2s:${ri}:${si}`, [toFlat(spanPts)]);
                continue;
              }
            }
            spansForOverpass.push(s);
          }
        }
        const cover = coverRoute(route, spansForOverpass, local, acceptCached);
        const { ids, complete } = pack(planPieces(route, cover.uncovered));
        plan.status = 'planned';
        plan.budgetCut = !complete;
        for (const id of ids) plan.chunkIds.add(id);
        for (const k of cover.localKeys) plan.chunkIds.add(Number(k));
        for (const k of cover.cachedKeys) plan.cachedKeys.add(k);
        for (const id of ids) local.add(String(id), undefined, chunks[id].pieces.map(toFlat));
      } catch {
        // Bad geometry on one candidate must not cost the others their lights.
        plan.status = 'failed';
      }
    }

    for (const c of chunks) {
      c.key = chunkCacheKey(c.pieces);
      c.query = buildOverpassQuery(c.pieces);
      c.corridor = c.pieces.map(toFlat);
    }

    // ---- 2. Fetch new chunks (rank order, concurrent, bounded) -------------------------------------
    const results = new Map<string, ParsedChunk>();
    const memoryMisses = chunks.filter((c) => {
      const hit = chunkCache.get(c.key);
      if (hit) {
        results.set(c.key, hit);
        addElementsToSnapshot(c.key, hit.nodes, hit.ways, hit.corridor);
      }
      return !hit;
    });
    // Chunks another isolate already fetched (shared edge cache, all lookups in parallel, short budget): no Overpass call.
    const planGen = generation;
    const edgeHits = opts.signal?.aborted ? new Map<string, ParsedChunk>() : await lookupEdgeChunks(memoryMisses, EDGE_LOOKUP_BUDGET_MS, opts.signal);
    const queue = memoryMisses.filter((c) => {
      const hit = edgeHits.get(c.key);
      if (!hit) return true;
      if (planGen === generation) storeChunk(c.key, hit);
      results.set(c.key, hit);
      addElementsToSnapshot(c.key, hit.nodes, hit.ways, hit.corridor);
      return false;
    });
    // Only Overpass work waits on this deadline; right on red gets its own budget below. The budgets count from
    // here (R2 / edge-cache time is not charged to Overpass), and the stage cap grows by that time, bounded.
    overpassStartAt = Date.now();
    const preOverpassMs = overpassStartAt - stageStart;
    // An explicit caller deadline is a hard cap; the default one may stretch by at most 1 s of pre-Overpass time.
    hardEndAt = stageStart + hardMs + (opts.deadlineMs !== undefined ? 0 : Math.min(preOverpassMs, 1_000));
    const overpassHardMs = Math.max(1, Math.min(hardMs, hardEndAt - overpassStartAt));
    deadline = queue.length
      ? createDeadline(overpassHardMs, Math.max(1, Math.min(softMs, overpassHardMs)), opts.extendWhile, opts.signal)
      : undefined;
    let extending = Boolean(opts.extendWhile);
    const extendSettled = () => {
      extending = false;
    };
    opts.extendWhile?.then(extendSettled, extendSettled);

    const clientSignal = opts.signal ?? new AbortController().signal;
    const parallelLimit = () => (opts.fetcher ? MAX_PARALLEL_CUSTOM : Math.max(1, availableEndpoints().length * MAX_ACTIVE_PER_ENDPOINT));
    const gen = generation;
    /** Chunk fetches of this stage running or still queued (a fan-out hint for the default fetcher). */
    let inFlight = 0;

    const runChunk =
      (spec: ChunkSpec, pendingAfter: () => number, onSent?: () => void) =>
      async (shared: AbortSignal): Promise<ParsedChunk> => {
        // Bounded even if the fetcher ignores its signal: background work never runs past CHUNK_TASK_MAX_MS.
        const ac = new AbortController();
        const onAbort = () => ac.abort();
        const life = lifetime.signal;
        if (shared.aborted || life.aborted) ac.abort();
        shared.addEventListener('abort', onAbort, { once: true });
        life.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => ac.abort(), CHUNK_TASK_MAX_MS);
        try {
          // A custom fetcher has no pacing queue: its call is out as soon as it is made.
          if (opts.fetcher) onSent?.();
          const resp = await raceAbort(fetcher(spec.query, ac.signal, { concurrent: inFlight + pendingAfter(), onSent }), ac.signal);
          const parsed = parseOverpassResponse(resp, spec.corridor);
          if (gen === generation) {
            storeChunk(spec.key, parsed);
            writeChunkToEdge(spec.key, parsed);
          }
          return parsed;
        } finally {
          clearTimeout(timer);
          shared.removeEventListener('abort', onAbort);
          life.removeEventListener('abort', onAbort);
        }
      };

    /** True while the response still waits on Overpass. */
    let awaiting = true;
    let stop = false;
    /** Planned chunks not answered yet: an early right-on-red start only helps while some are still loading. */
    let awaitedLeft = queue.length;
    const splitBudget = { remaining: MAX_SPLIT_CALLS };
    /** Chunks already split (after a failure or early): at most one split per chunk. */
    const splitDone = new Set<string>();
    /** Early splits: parent key -> halves, and half key -> its parent split. */
    const earlyByParent = new Map<string, { parent: ChunkSpec; kids: ChunkSpec[] }>();
    /** Any split (early or after a failure): half key -> its parent split. Coverage propagates up through these. */
    const splitByKid = new Map<string, { parent: ChunkSpec; kids: ChunkSpec[] }>();
    /** Parents whose halves both arrived: their stretch is covered even if the original never answers. */
    const coveredByHalves = new Set<string>();
    /** Awaited chunks nobody needs to wait for any more (the original or its halves already covered them). */
    const released = new Set<string>();
    const releaseWaiters = new Map<string, Array<() => void>>();
    const earlyTimers = new Set<ReturnType<typeof setTimeout>>();
    /** Early halves: dropped when their original wins before they were sent (a pacer cancellation, never a breaker event). */
    const earlyHalves = new Map<string, { ac: AbortController; sent: boolean; detach: () => void }>();
    const parallel = parallelLimit();
    const workers: Array<Promise<void>> = [];
    let activeWorkers = 0;
    let spawnWorkers = () => {};

    const startFetch = (spec: ChunkSpec, pendingAfter: () => number): Promise<ParsedChunk> => {
      inFlight++;
      // An early half gets its own signal, so it can be dropped while it still waits for its pacing slot.
      const half = earlyHalves.get(spec.key);
      const pending = sharedChunks.run(
        spec.key,
        half?.ac.signal ?? clientSignal,
        runChunk(spec, pendingAfter, half ? () => (half.sent = true) : undefined),
      );
      // Registered before anyone awaits `pending`, so split halves are queued before the worker looks for more work.
      pending.catch((err: unknown) => onChunkFailed(spec, err));
      if (half) pending.then(half.detach, half.detach);
      // We may stop waiting before it settles; it still fills the cache after the response (kept alive on Workers).
      keepAlive(pending.finally(() => inFlight--));
      return pending;
    };

    /** Split halves the response no longer waits for: they warm the cache so a refresh converges. */
    const fetchInBackground = (spec: ChunkSpec) => {
      if (chunkCache.get(spec.key)) return;
      void startFetch(spec, () => 0);
    };

    /** A chunk that was too heavy for Overpass is split in two and retried (awaited while there is time, else in the background). */
    function onChunkFailed(spec: ChunkSpec, err: unknown): void {
      try {
        if (!isQuerySpecificOverpassFailure(err) || splitBudget.remaining < 2 || splitDone.has(spec.key)) return;
        // Its stretch is already covered (an early half whose original won, or an original whose halves won).
        if (released.has(spec.key) || isCovered(spec.key)) return;
        if (gen !== generation || lifetime.signal.aborted || clientSignal.aborted) return;
        const kids = splitChunk(spec, chunks.length);
        if (!kids) return;
        splitDone.add(spec.key);
        splitBudget.remaining -= kids.length;
        chunks.push(...kids);
        const group = { parent: spec, kids };
        for (const k of kids) splitByKid.set(k.key, group);
        if (awaiting && !stop && deadline && !deadline.fired && windowLeftMs() >= MIN_SPLIT_WINDOW_MS) {
          queue.unshift(...kids);
          awaitedLeft += kids.length;
          spawnWorkers();
        } else {
          for (const k of kids) fetchInBackground(k);
        }
      } catch {
        // Splitting is best effort.
      }
    }

    const windowLeftMs = () => (extending ? hardMs : softMs) - (Date.now() - overpassStartAt);

    const release = (key: string) => {
      released.add(key);
      const half = earlyHalves.get(key);
      if (half && !half.sent) {
        half.ac.abort(); // not sent yet: no call needed any more
        half.detach();
      }
      for (const wake of releaseWaiters.get(key) ?? []) wake();
      releaseWaiters.delete(key);
    };
    const RELEASED = Symbol('released');
    const whenReleased = (key: string) =>
      new Promise<typeof RELEASED>((resolve) => {
        if (released.has(key)) return resolve(RELEASED);
        const list = releaseWaiters.get(key) ?? [];
        list.push(() => resolve(RELEASED));
        releaseWaiters.set(key, list);
      });

    /** Bookkeeping once a chunk's data is in `results`: whichever of an original and its early halves wins, the rest stop being awaited. */
    const onArrived = (spec: ChunkSpec) => {
      const asParent = earlyByParent.get(spec.key);
      if (asParent) for (const k of asParent.kids) release(k.key); // the original won: its halves only fill the cache
      // Coverage propagates up: halves (or quarters of a half that failed and was split again) cover their parent.
      for (let g = splitByKid.get(spec.key); g && !coveredByHalves.has(g.parent.key) && g.kids.every((k) => isCovered(k.key)); ) {
        coveredByHalves.add(g.parent.key);
        release(g.parent.key); // the halves won: an original still running only fills the cache
        g = splitByKid.get(g.parent.key);
      }
    };
    /** Data for this chunk's stretch is in (itself, or all of its split halves, recursively). */
    const isCovered = (key: string) => results.has(key) || coveredByHalves.has(key);

    /**
     * An awaited chunk silent for EARLY_SPLIT_MS: fetch its halves next to it (at most once per chunk, within the
     * split budget, the worker limit and the endpoint pacing, and only while there is time to wait for them).
     */
    const maybeEarlySplit = (spec: ChunkSpec) => {
      try {
        if (!awaiting || stop || !deadline || deadline.fired || isCovered(spec.key) || released.has(spec.key)) return;
        // It may have answered in the same tick the timer fired (cached before the worker resumed): no split needed.
        if (chunkCache.get(spec.key)) return;
        if (splitDone.has(spec.key) || splitBudget.remaining < 2 || windowLeftMs() < MIN_SPLIT_WINDOW_MS) return;
        if (gen !== generation || lifetime.signal.aborted || clientSignal.aborted) return;
        if (!opts.fetcher) {
          const usable = availableEndpoints();
          if (usable.length === 0) return; // every mirror cooling down: don't pile on
          // Every usable mirror already runs its share of calls: more would only queue behind them.
          if (!usable.some((e) => e.active < MAX_ACTIVE_PER_ENDPOINT)) return;
        }
        const kids = splitChunk(spec, chunks.length);
        if (!kids) return;
        splitDone.add(spec.key);
        splitBudget.remaining -= kids.length;
        chunks.push(...kids);
        const group = { parent: spec, kids };
        earlyByParent.set(spec.key, group);
        for (const k of kids) {
          splitByKid.set(k.key, group);
          const ac = new AbortController();
          const onClientAbort = () => ac.abort();
          clientSignal.addEventListener('abort', onClientAbort, { once: true });
          // Detached once the half settles, is dropped, or the stage ends, so nothing piles up on the client signal.
          earlyHalves.set(k.key, { ac, sent: false, detach: () => clientSignal.removeEventListener('abort', onClientAbort) });
        }
        queue.unshift(...kids);
        awaitedLeft += kids.length;
        spawnWorkers();
      } catch {
        // Best effort: the original is still running.
      }
    };

    /** Returns the incrementally-maintained snapshot of everything loaded/cached so far. */
    const snapshot = (): DataSnapshot =>
      (cachedSnap ??= {
        keys: snapKeys,
        index: snapIndex,
        nodes: [...snapNodeMap.values()],
        ways: [...snapWayMap.values()],
      });

    /** Matches one candidate against the data that arrived; unknown stretches are recorded, never guessed. */
    const matchPlan = (plan: CandidatePlan, snap: DataSnapshot): MatchOutcome => {
      const route = plan.route;
      let unknown: Span[];
      try {
        unknown = unknownStretches(route, plan.spans, snap.index);
      } catch {
        clearControls(route);
        return 'failed';
      }
      const totalM = plan.spans.reduce((s, x) => s + (x.end - x.start), 0);
      const unknownM = unknown.reduce((s, x) => s + (x.end - x.start), 0);
      if (totalM - unknownM < 1) {
        clearControls(route);
        return 'unknown';
      }
      try {
        route.trafficControls = matchControls(route, snap.nodes, snap.ways);
      } catch {
        // Systematically bad data must never fail the route request: this candidate becomes "unknown" and its data is refetched next time.
        clearControls(route);
        // Only this candidate's chunks: the others' healthy data (which cost API calls) stays cached.
        for (const k of plan.cachedKeys) chunkCache.delete(k);
        for (const id of plan.chunkIds) chunkCache.delete(chunks[id].key);
        evictControlsTiles(plan.r2TileKeys);
        return 'failed';
      }
      try {
        applyControlStopsToManeuvers(route);
      } catch {
        // likelyStop hints are an extra: keep the matched controls.
      }
      if (unknown.length) route.trafficControlsUnknownSpans = unknown.map((s) => ({ startM: s.start, endM: s.end }));
      else delete route.trafficControlsUnknownSpans;
      return unknown.length ? 'partial' : 'ok';
    };

    // Right on red shares one call budget across the early lookup (best candidate) and the final one (all candidates).
    const mapillaryBudget = { remaining: MAX_MAPILLARY_CALLS };
    const best = plans.find((p) => p.status === 'planned');
    let earlyStarted = false;
    /**
     * Once the best candidate's own chunks are in, match it and start its right-on-red lookups while the
     * alternatives' chunks are still loading. The final lookup joins these calls (shared in-flight / cache).
     */
    const maybeStartEarly = () => {
      if (earlyStarted || !best || opts.signal?.aborted) return;
      for (const id of best.chunkIds) if (!isCovered(chunks[id].key)) return;
      earlyStarted = true;
      try {
        best.outcome = matchPlan(best, snapshot());
        if (best.outcome !== 'ok' && best.outcome !== 'partial') return;
        const earlyTimer = setTimeout(() => earlyAc.abort(), Math.max(0, hardEndAt - Date.now()));
        keepAlive(
          populateRightOnRed([best.route], {
            signal: earlyAc.signal,
            fetcher: opts.mapillaryFetcher,
            turnOnRedSourceByControl: controlTurnOnRedSources,
            callBudget: mapillaryBudget,
          }).finally(() => clearTimeout(earlyTimer)),
        );
      } catch {
        best.outcome = undefined; // matched again in the final pass
      }
    };

    if (queue.length && deadline) {
      const dl = deadline;
      maybeStartEarly(); // the best candidate may already be fully cached while alternatives still load

      const worker = async () => {
        while (!stop && !dl.fired && queue.length) {
          const spec = queue.shift()!;
          if (released.has(spec.key) || isCovered(spec.key)) {
            // An early half whose original already answered: no call needed.
            awaitedLeft--;
            continue;
          }
          const hit = chunkCache.get(spec.key);
          if (hit) {
            results.set(spec.key, hit);
            addElementsToSnapshot(spec.key, hit.nodes, hit.ways, hit.corridor);
            onArrived(spec);
            awaitedLeft--;
            continue;
          }
          const pending = startFetch(spec, () => queue.length);
          const earlyTimer = setTimeout(() => maybeEarlySplit(spec), opts.fetcher ? EARLY_SPLIT_MS : earlySplitDelayMs());
          earlyTimers.add(earlyTimer);
          const out = await Promise.race([
            pending.then(
              (v) => ({ ok: true as const, v }),
              (e: unknown) => ({ ok: false as const, e }),
            ),
            dl.promise,
            whenReleased(spec.key),
          ]);
          clearTimeout(earlyTimer);
          earlyTimers.delete(earlyTimer);
          if (out === DEADLINE) {
            stop = true;
            break;
          }
          awaitedLeft--;
          if (out === RELEASED) {
            // Covered by its early halves (or its original): the call keeps running and fills the cache.
            if (awaitedLeft > 0) maybeStartEarly();
            continue;
          }
          if (out.ok) {
            results.set(spec.key, out.v);
            addElementsToSnapshot(spec.key, out.v.nodes, out.v.ways, out.v.corridor);
            onArrived(spec);
            // Only worth it while other chunks are still loading (otherwise the final lookup starts right away).
            if (awaitedLeft > 0) maybeStartEarly();
          } else if (isAllBlocked(out.e)) {
            stop = true;
          }
        }
      };
      spawnWorkers = () => {
        for (let n = Math.min(parallel - activeWorkers, queue.length); n > 0; n--) {
          activeWorkers++;
          // A worker bug must not become an unhandled rejection (workers are awaited in order) or wipe the stage:
          // its unfinished chunks just stay unknown stretches.
          workers.push(
            worker()
              .catch(() => {})
              .finally(() => activeWorkers--),
          );
        }
      };
      spawnWorkers();
      // Split halves may add workers while we wait.
      for (let i = 0; i < workers.length; i++) await workers[i];
    }
    awaiting = false;
    for (const t of earlyTimers) clearTimeout(t);
    earlyTimers.clear();
    for (const h of earlyHalves.values()) h.detach();

    // ---- 3. Match per candidate (a failure only affects that candidate's unknown stretches) ----------
    let snap: DataSnapshot | undefined;
    let failedAny = false;
    let skippedAny = false;
    for (const plan of plans) {
      if (plan.status === 'empty') {
        plan.route.trafficControls = [];
        delete plan.route.trafficControlsUnknownSpans;
        continue;
      }
      if (plan.status === 'skipped' || plan.status === 'failed') {
        clearControls(plan.route);
        if (plan.status === 'skipped') skippedAny = true;
        else failedAny = true;
        continue;
      }
      const outcome = (plan.outcome ??= matchPlan(plan, (snap ??= snapshot())));
      if (outcome === 'ok') continue;
      // Stretches left out only by the call budget are "skipped"; anything that was asked for and didn't arrive is a failure.
      const missing = [...plan.chunkIds].some((id) => !isCovered(chunks[id].key));
      if (outcome === 'failed' || missing || !plan.budgetCut) failedAny = true;
      else skippedAny = true;
    }

    // ---- 4. Right-on-red (NYC city rule + Mapillary NTOR signs) with its own short budget -------
    // MAPILLARY_BUDGET_MS from now, stretched while elevation (extendWhile) is still running, so it
    // overlaps that wait instead of adding to it. Both wait timers are clamped to what is left of hardMs.
    if (!opts.signal?.aborted) {
      const remainingMs = Math.max(0, hardEndAt - Date.now());
      const mapillaryBudgetMs = Math.max(0, opts.mapillaryBudgetMs ?? MAPILLARY_BUDGET_MS);
      const mapillaryAc = new AbortController();
      let budget: ReturnType<typeof createDeadline> | undefined;
      if (remainingMs < MIN_MAPILLARY_WINDOW_MS || mapillaryBudgetMs < MIN_MAPILLARY_WINDOW_MS) {
        // No time for a round trip: an aborted signal lets populateRightOnRed apply only cached
        // Mapillary signs and the offline NYC rule without starting any network fetch.
        mapillaryAc.abort();
      } else {
        budget = createDeadline(remainingMs, Math.min(mapillaryBudgetMs, remainingMs), opts.extendWhile, opts.signal);
        void budget.promise.then(() => mapillaryAc.abort());
      }
      try {
        await populateRightOnRed(routes, {
          signal: mapillaryAc.signal,
          fetcher: opts.mapillaryFetcher,
          turnOnRedSourceByControl: controlTurnOnRedSources,
          callBudget: mapillaryBudget,
        });
      } catch {
        // Right on red is an extra: the matched controls stay.
      } finally {
        budget?.cancel();
      }
    }

    if (failedAny) return routes.some((r) => r.trafficControls !== undefined) ? TRAFFIC_CONTROLS_PARTIAL_WARNING : TRAFFIC_CONTROLS_WARNING;
    if (skippedAny) return TRAFFIC_CONTROLS_SKIPPED_WARNING;
    return undefined;
  } catch {
    // Never throws: controls matched before the failure stay; the rest are unknown.
    for (const r of routes) if (r.trafficControls === undefined) delete r.trafficControlsUnknownSpans;
    return routes.some((r) => r.trafficControls !== undefined) ? TRAFFIC_CONTROLS_PARTIAL_WARNING : TRAFFIC_CONTROLS_WARNING;
  } finally {
    deadline?.cancel();
    earlyAc.abort();
  }
}
