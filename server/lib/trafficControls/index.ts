/**
 * OpenStreetMap traffic controls (stop signs, traffic lights, yields).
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
import { resetR2ControlsCache } from '../controlTiles';
import { resetMapillaryCache } from '../signalEstimates';
import { resetCorridorState } from './corridor';
import { resetOverpassEndpoints } from './overpass';

export {
  TRAFFIC_CONTROLS_PARTIAL_WARNING,
  TRAFFIC_CONTROLS_SKIPPED_WARNING,
  TRAFFIC_CONTROLS_WARNING,
} from '../../../src/shared/trafficWarnings';
export { angleDiffDeg } from '../osmControlRules';
export {
  controlOsmFeatures,
  controlTurnOnRedSources,
  type OverpassElement,
  type OverpassFetcher,
  type OverpassFetchHints,
  type OverpassNode,
  type OverpassResponse,
  type OverpassWay,
  type ParsedChunk,
} from './types';
export { trafficControlsCacheStats } from './corridor';
export {
  defaultOverpassFetcher,
  earlySplitDelayMs,
  isOverpassBreakerEvent,
  isQuerySpecificOverpassFailure,
  OVERPASS_ENDPOINTS,
  overpassEndpointStatus,
  type EndpointBreakerState,
} from './overpass';
export {
  buildOverpassQuery,
  nonMotorwaySpans,
  parseOverpassResponse,
  queryableSpans,
  simplifyPolyline,
} from './parse';
export { matchControls } from './match';
export {
  addTrafficControls,
  applyControlStopsToManeuvers,
  type TrafficControlsOptions,
} from './orchestrate';

/** Test hook: clears cached chunks, the corridor index, circuit breakers, latency stats, in-flight work and pacer queues. */
export function resetTrafficControlsState(opts: { paceMs?: number } = {}): void {
  resetCorridorState();
  resetMapillaryCache();
  resetR2ControlsCache();
  resetOverpassEndpoints(opts.paceMs);
}
