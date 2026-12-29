/**
 * End-to-end traffic-control enrichment orchestration: static tile reads,
 * deduplicated corridor planning, concurrent Overpass fetching with early/failure
 * splitting, per-candidate matching, and right-on-red lookups.
 */
import { haversineM } from '../../../src/shared/geo';
import { TRAFFIC_CONTROLS_PARTIAL_WARNING, TRAFFIC_CONTROLS_SKIPPED_WARNING, TRAFFIC_CONTROLS_WARNING } from '../../../src/shared/trafficWarnings';
import type { LatLng, ManeuverType, RouteCandidate, RoutePoint } from '../../../src/shared/types';
import {
  evictControlsTiles,
  getControlsTileReader,
  NearRoutes,
  readControlsTiles,
  tilesForSpans,
  type DecodedControlsTile,
} from '../controlTiles';
import { keepAlive } from '../keepAlive';
import { MAX_MAPILLARY_CALLS, populateRightOnRed, type MapillaryFetcher } from '../signalEstimates';
import {
  chunkCache,
  CorridorIndex,
  corridorIndex,
  EDGE_LOOKUP_BUDGET_MS,
  generation,
  lifetime,
  lookupEdgeChunks,
  sharedChunks,
  storeChunk,
  writeChunkToEdge,
  type CorridorHit,
} from './corridor';
import { matchControls } from './match';
import {
  availableEndpoints,
  defaultOverpassFetcher,
  EARLY_SPLIT_MS,
  earlySplitDelayMs,
  isAllBlocked,
  isQuerySpecificOverpassFailure,
  MAX_ACTIVE_PER_ENDPOINT,
  raceAbort,
} from './overpass';
import {
  buildOverpassQuery,
  chunkCacheKey,
  extractSpanPoints,
  parseOverpassResponse,
  queryableSpans,
  simplifyPolyline,
  splitPolylineChunks,
} from './parse';
import {
  CHUNK_MAX_M,
  CHUNK_MAX_POINTS,
  controlTurnOnRedSources,
  COVER_SAMPLE_M,
  COVER_TOL_M,
  SIMPLIFY_TOLERANCE_M,
  type ChunkSpec,
  type OverpassFetcher,
  type OverpassNode,
  type OverpassWay,
  type ParsedChunk,
  type Span,
} from './types';

// Timing
const CHUNK_TASK_MAX_MS = 15_000;
/** Overpass wait once elevation is done; suburb corridors often answer in 5-6 s. */
const SOFT_DEADLINE_MS = 6_000;
/** Hard cap for the stage's upstream waits (Overpass + right on red). */
const DEADLINE_MS = 8_000;
/** Right-on-red lookups (Mapillary) once controls are matched; stretched while elevation still runs. */
const MAPILLARY_BUDGET_MS = 1_500;
/** Below this much time left before DEADLINE_MS a Mapillary round trip can't finish, so none is started. */
const MIN_MAPILLARY_WINDOW_MS = 250;
/** Parallel chunk fetches when a custom fetcher is injected (tests). */
const MAX_PARALLEL_CUSTOM = 6;
/** Cap on how long R2 tile reads may hold up the stage; the stage hard cap is extended by the time actually spent (up to this). */
const R2_READ_CAP_MS = 3_000;

// Corridor & caps
const MAX_OVERPASS_CALLS = 8;
const MAX_CANDIDATE_QUERY_M = 600_000;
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
/** Unknown stretches closer than this are reported as one. */
const UNKNOWN_MERGE_GAP_M = 30;
const TURN_STOP_RADIUS_M = 30;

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

