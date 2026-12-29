/**
 * Spirited-drive discovery: finds fun loops in an area (center + radius, or a drawn box).
 *
 * 1. Lay out closed loop skeletons across the area: by default a mix of center-anchored loops and offset (remote) loops
 *    placed in outer sectors of the area so good driving roads do not have to start at the user's doorstep (or all
 *    center-anchored when `startAtCenter` is true). With `avoidPopulated`, skeletons are scored against the 2020 Census
 *    density grid so loops can start and stay in quieter country when the center is in town.
 * 2. Route each loop: TomTom "thrilling" (hilly + winding, motorways avoided) when a key is configured, otherwise
 *    OpenStreetMap routing (OSRM), which only knows fastest roads, so it gets more skeletons to choose from.
 * 2b. Repair neighborhood detours: a waypoint that routing snapped onto residential streets or a dead end is moved onto
 *    the through road the route left, and the loop is re-routed (a few extra calls per search; see loopDetours.ts).
 *    Loops that still detour are dropped. With a drawn box or a remote loop start, a start on residential streets moves
 *    to the first through road. A center start that snapped onto a driveway moves to the road at its end, once per
 *    search (later center-starting loops reuse it without affecting remote loops).
 * 2c. Scan the whole loop for neighborhood stretches the router chose itself (loopDetours.scanLoopForEnclaves). On
 *    TomTom searches, probe the fastest way around the longest one and add a waypoint on it; loops with a lot of
 *    neighborhood left are dropped, the rest rank lower for what remains.
 * 3. Add elevation, describe each loop's roads (RoadCharacter + highlights), drop broken/duplicate/unpaved loops,
 *    and return the best few by funScore. Ranking stays vehicle-independent; the client personalizes it.
 */
import { DRIVE_RADIUS_LIMITS_M, MAX_DRIVES_PER_SEARCH } from '../../src/shared/api';
import { REMOTE_START_THRESHOLD_M } from '../../src/shared/driveConstants';
import { haversineM, pointAtDistance } from '../../src/shared/geo';
import type { DriveArea, DriveDiscoveryResponse, DriveSeed, DrivingStyle, LatLng, RouteCandidate, SpiritedDrive, VehicleProfile } from '../../src/shared/types';
import {
  compassName,
  driveName,
  farthestBearing,
  leavesUs,
  maxDistanceFrom,
  outsideBoxShare,
  shapeOf,
  startRoadOf,
  uniquifyNames,
} from './driveHelpers';
import { distanceToBoxEdge, loopSkeletons, seededLoop } from './driveLoops';
import { addElevation } from './elevation';
import { edgeCacheGetJson, edgeCachePutJson } from './edgeCache';
import { fetchOsrmRoutes, isOsrmNoRoute, normalizeOsrmRoute, pickThroughRoad, type NearestRoad } from './osrm';
import { fetchValhallaRoutes, normalizeValhallaRoute, valhallaConfigured } from './valhalla';
import {
  enclaveGates,
  findLoopDetours,
  insertionIndex,
  localStreetM,
  repairSkeleton,
  scanLoopForEnclaves,
  type DetourReport,
  type EnclaveScan,
} from './loopDetours';
import { isPopulatedAt, populatedShareOfRoute, type PopulatedTest } from './populationGrid';
import { analyzeCharacter, findHighlights } from './roadCharacter';
import {
  breakerRemainingS,
  hashString,
  MinInterval,
  overlapFraction,
  SharedInflight,
  mapLimit,
  type PacerPriority,
  TtlLru,
  UpstreamError,
  type RoadStretch,
} from './routingShared';
import {
  buildRouteQuery,
  calculateRoute,
  describeRoutingError,
  isNoRouteError,
  isTomTomUnavailable,
  normalizeTomTomRoute,
  tomtomConfigured,
  tomtomKey,
} from './tomtom';

export { distanceToBoxEdge, loopSkeletons, seededLoop };

export interface ValidDriveRequest {
  area: DriveArea;
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  avoidUnpaved: boolean;
  /** Keep loops out of towns and suburbs (default false: moderately populated areas are allowed). */
  avoidPopulated: boolean;
  /** Require every loop to start and end at `area` (default false: loops may also start elsewhere inside the area). */
  startAtCenter?: boolean;
  /** Curvy road stretches from the browser's road tiles to build loops along; remaining loops are found the usual way. */
  seeds?: DriveSeed[];
  /** Scheduling priority for upstream routing calls (foreground cuts ahead of background prefetch). */
  priority?: PacerPriority;
}

/** One routed loop before scoring. */
export interface RoutedLoop {
  candidate: RouteCandidate;
  stretches: RoadStretch[];
  /** Neighborhood stretches anywhere on the loop (set by discovery after repair). */
  enclaves?: EnclaveScan;
}

export type LoopProvider = 'tomtom' | 'osm';

/** Routes one loop skeleton (closed: first point = last point). Resolves undefined when no route exists. */
export type LoopRouter = (
  skeleton: LatLng[],
  ctx: { id: string; provider: LoopProvider; req: ValidDriveRequest; departure: Date; signal: AbortSignal; noRetry?: boolean },
) => Promise<RoutedLoop | undefined>;

export interface DiscoveryDeps {
  /** Overrides whether TomTom is used (default: a TomTom key is configured and its breaker is closed). */
  useTomTom?: boolean;
  routeLoop?: LoopRouter;
  /**
   * Fastest route through the given points (no twisty preference), for bypass probes around a neighborhood.
   * Default: TomTom fastest on TomTom searches; none when `routeLoop` is injected (tests opt in explicitly).
   */
  routePath?: LoopRouter;
  /**
   * Candidate roads near a point, for moving OSRM waypoints onto through roads before routing.
   * Optional: omitted on the default OSRM path (which lets repair fix any detours); tests opt in explicitly.
   */
  nearestRoads?: (p: LatLng, signal: AbortSignal) => Promise<NearestRoad[]>;
  addElevation?: typeof addElevation;
  /** Whether a point is in a town or suburb (default: the Census density grid). Tests inject their own. */
  isPopulated?: PopulatedTest;
  now?: () => Date;
}

/** TomTom loops per search (each is one routing call from the shared daily budget). */
export const TOMTOM_LOOPS = 6;
/**
 * OSRM only returns fastest routes, so it tries as many skeletons as TomTom and keeps the twistiest.
 */
export const OSRM_LOOPS = 6;
/** TomTom loops routed at once: matches ROUTE_QPS_LIMIT (4) on foreground, gentle (2) on background prefetch. */
const TOMTOM_CONCURRENCY = 4;
const TOMTOM_BG_CONCURRENCY = 2;
/** Discovery-scoped upstream timeouts so a single hung socket never stalls the whole search for 30 s. */
const DISCOVERY_TOMTOM_TIMEOUT_MS = 5_000;
const DISCOVERY_VALHALLA_TIMEOUT_MS = 6_000;
/** Past this elapsed time, skip transient retries on late routing calls so tails stay bounded. */
const NO_RETRY_AFTER_MS = 4_500;
/** Skip optional enclave bypass probes once this many clean, enclave-free loops are already ready. */
const SKIP_BYPASS_ENCLAVE_FREE = 4;
/**
 * Post-routing grace period for trailing elevation promises. Once it has elapsed the response goes out as soon as at
 * least 3 loops (or all of them, if fewer) have elevation; loops still missing it rank with a neutral terrain score.
 */
export const ELEVATION_TAIL_GRACE_MS = 1_500;
/** The public OSRM demo server asks for at most one request per second. */
const OSRM_INTERVAL_MS = 1_050;
const ELEVATION_DEADLINE_MS = 10_000;
/** A loop shorter than this fraction of the radius never really left town; longer than the max went somewhere odd. */
const MIN_LENGTH_RADII = 0.4;
const MAX_LENGTH_RADII = 7;
/** Loops whose roads mostly repeat a better loop are dropped. */
const DUPLICATE_OVERLAP = 0.6;
/** "Avoid unpaved" drops loops with more dirt than this. */
const MAX_UNPAVED_SHARE = 0.03;
/** "Avoid populated areas" sets aside loops with more than this share of town or suburb (ends excluded). */
export const MAX_POPULATED_SHARE = 0.3;
/** Loops scoring below this are town or motorway runs, not spirited drives, and are not offered. */
export const MIN_FUN_SCORE = 12;
/** Extra routing calls per search spent re-routing loops around neighborhood detours (TomTom; probes cost 2). */
const MAX_REPAIR_CALLS = 10;
/** OSRM repairs are paced at ~1 s each, so they get a smaller budget. */
export const OSRM_REPAIR_CALLS = 4;
/** A loop with one neighborhood stretch longer than this, or more than this share of neighborhood, is dropped. */
const MAX_ENCLAVE_M = 600;
const MAX_ENCLAVE_SHARE = 0.12;
/** Ranking: each 1% of neighborhood streets costs 3% of the score, at most 60%. */
const ENCLAVE_RANK_WEIGHT = 3;
const MAX_ENCLAVE_RANK_PENALTY = 0.6;
/** A bypass probe with more local street than this did not find a way around. */
const MAX_PROBE_LOCAL_M = 150;
/** Re-route a loop at most this many times. */
const MAX_REPAIRS_PER_LOOP = 2;
/** Soft deadline for trailing repairs and enclave bypass probes once at least 3 clean loops are ready. */
const SOFT_DISCOVERY_DEADLINE_MS = 8_000;
/** Only probe an enclave bypass when it threatens disqualification or meaningful rank loss. */
const MIN_BYPASS_ENCLAVE_M = 350;
const MIN_BYPASS_ENCLAVE_SHARE = 0.05;
/** A drawn-box drive may poke outside the box for at most this share of its length. */
const MAX_OUTSIDE_BOX_SHARE = 0.15;
/** A loop whose start is farther than this from the search center counts as starting remotely. */
export { REMOTE_START_THRESHOLD_M };
/** In circular searches, a loop's start must stay within this multiple of the search radius. */
const MAX_START_DISTANCE_RADII = 1.15;

let osrmPace = new MinInterval(OSRM_INTERVAL_MS, 16);
/** OSRM results are free to cache; TomTom results are never cached (TomTom terms). */
const osrmCache = new TtlLru<DriveDiscoveryResponse>(64, 30 * 60_000);
/** Per-skeleton OSRM/Valhalla loop cache so complementary preference searches reuse coincident loops. */
const osrmLoopCache = new TtlLru<RoutedLoop>(64, 30 * 60_000);
const osrmInflight = new SharedInflight<DriveDiscoveryResponse>();

/** Test hook: forget cached searches and reset OSRM pacing. */
export function resetDriveDiscoveryState(opts: { osrmIntervalMs?: number } = {}): void {
  osrmPace = new MinInterval(opts.osrmIntervalMs ?? OSRM_INTERVAL_MS, 16);
  osrmCache.clear();
  osrmLoopCache.clear();
}

export const clampRadiusM = (r: number) => Math.min(DRIVE_RADIUS_LIMITS_M.max, Math.max(DRIVE_RADIUS_LIMITS_M.min, r));

/** The style the routing provider is asked for: always twisty, a bit less so for big, heavy vehicles. */
export function discoveryStyle(req: Pick<ValidDriveRequest, 'style' | 'vehicle'>): DrivingStyle {
  const v = req.vehicle;
  const bulky = Boolean(v && (['pickup', 'van', 'minivan', 'suv-large'].includes(v.vehicleClass) || v.massKg > 2_600));
  return {
    exhilaration: bulky ? 60 : 100,
    levelId: bulky ? 'balanced' : 'exhilarating',
    preferences: {
      preferTwistyRoads: !bulky,
      // Motorways are never the fun part; TomTom still uses one when nothing else connects.
      avoidHighways: true,
      avoidTolls: req.style.preferences.avoidTolls,
      maxExtraTimePct: req.style.preferences.maxExtraTimePct,
    },
  };
}

function slimTomTomDiscoveryQuery(query: URLSearchParams, sectionTypes: readonly string[]): URLSearchParams {
  query.set('traffic', 'false');
  query.set('instructionsType', 'coded');
  query.delete('language');
  query.delete('computeTravelTimeFor');
  query.delete('extendedRouteRepresentation');
  query.delete('sectionType');
  for (const s of sectionTypes) query.append('sectionType', s);
  return query;
}

function osrmSkeletonKey(skeleton: readonly LatLng[], req: ValidDriveRequest): string {
  const pts = skeleton.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(';');
  return `${req.avoidUnpaved}|${req.style.preferences.avoidTolls}|${pts}`;
}

/** The provider has no route between these points (an island, a lake): skip the skeleton rather than count a failure. */
function isSkippableNoRoute(provider: LoopProvider, err: unknown): boolean {
  return provider === 'tomtom' ? isNoRouteError(err) : isOsrmNoRoute(err);
}

const defaultRouteLoop: LoopRouter = async (skeleton, { id, provider, req, departure, signal, noRetry }) => {
  const priority: PacerPriority = req.priority ?? 'foreground';
  if (provider === 'tomtom') {
    const query = slimTomTomDiscoveryQuery(
      buildRouteQuery({ flavor: 'thrilling', style: discoveryStyle(req), vehicle: req.vehicle, includeConsumption: false }),
      ['speedLimit', 'motorway', 'urban', 'unpaved'],
    );
    if (req.avoidUnpaved) query.append('avoid', 'unpavedRoads');
    const resp = await calculateRoute(skeleton, query, {
      signal,
      timeoutMs: DISCOVERY_TOMTOM_TIMEOUT_MS,
      maxRetries: noRetry || priority === 'background' ? 0 : 1,
      priority,
    });
    const route = resp.routes?.[0];
    if (!route) return undefined;
    const n = normalizeTomTomRoute(route, { id, flavor: 'thrilling', departure });
    return { candidate: n.candidate, stretches: n.stretches };
  }
  const loopKey = osrmSkeletonKey(skeleton, req);
  const cachedLoop = osrmLoopCache.get(loopKey);
  if (cachedLoop) {
    const cloned = structuredClone(cachedLoop);
    cloned.candidate.id = id;
    return cloned;
  }
  if (valhallaConfigured()) {
    try {
      const trips = await fetchValhallaRoutes(skeleton, {
        avoidHighways: true,
        avoidTolls: req.style.preferences.avoidTolls,
        avoidUnpaved: req.avoidUnpaved,
        timeoutMs: DISCOVERY_VALHALLA_TIMEOUT_MS,
        signal,
      });
      const trip = trips[0];
      if (!trip) return undefined;
      const n = normalizeValhallaRoute(trip, { id, flavor: 'thrilling', departure });
      const res: RoutedLoop = { candidate: n.candidate, stretches: n.stretches };
      osrmLoopCache.set(loopKey, structuredClone(res));
      return res;
    } catch (err) {
      if (signal.aborted) throw err;
      // Fall back to public OSRM below when Valhalla is unreachable.
    }
  }
  await osrmPace.wait(signal, priority);
  const routes = await fetchOsrmRoutes(skeleton, { signal });
  const route = routes[0];
  if (!route) return undefined;
  const n = normalizeOsrmRoute(route, { id, flavor: 'thrilling', departure });
  const res: RoutedLoop = { candidate: n.candidate, stretches: n.stretches };
  osrmLoopCache.set(loopKey, structuredClone(res));
  return res;
};

const defaultRoutePath: LoopRouter = async (points, { id, req, departure, signal }) => {
  const priority: PacerPriority = req.priority ?? 'foreground';
  const query = slimTomTomDiscoveryQuery(
    buildRouteQuery({ flavor: 'fastest', style: discoveryStyle(req), vehicle: req.vehicle, includeConsumption: false }),
    ['speedLimit', 'urban'],
  );
  const resp = await calculateRoute(points, query, {
    signal,
    timeoutMs: DISCOVERY_TOMTOM_TIMEOUT_MS,
    maxRetries: 0,
    priority,
  });
  const route = resp.routes?.[0];
  if (!route) return undefined;
  const n = normalizeTomTomRoute(route, { id, flavor: 'fastest', departure });
  return { candidate: n.candidate, stretches: n.stretches };
};

/** Moves each waypoint onto the most through-road-like road near it (OSRM searches). Keeps the point when none. */
async function snapWaypoints(skeleton: LatLng[], nearest: NonNullable<DiscoveryDeps['nearestRoads']>, signal: AbortSignal): Promise<LatLng[]> {
  if (skeleton.length <= 2) return [...skeleton];
  const interior = skeleton.slice(1, -1);
  const picks = await Promise.all(
    interior.map(async (pt) => {
      const pick = pickThroughRoad(await nearest(pt, signal));
      return pick ? { lat: pick.lat, lng: pick.lng } : pt;
    }),
  );
  return [skeleton[0], ...picks, skeleton[skeleton.length - 1]];
}

/** Shared progress across a routeAll search for soft-deadline gating. */
interface SearchProgress {
  startedAt: number;
  cleanCount: number;
  /** Clean loops with zero qualifying enclaves; once >= SKIP_BYPASS_ENCLAVE_FREE, skip optional bypass probes. */
  enclaveFreeCount: number;
}

/** Shared across one search: how many extra routing calls repairs may still make. */
interface RepairBudget {
  calls: number;
  /** Loops dropped because they still detour into neighborhoods after repair. */
  dropped: number;
  /**
   * The search's start sits up a driveway: the road at its end, found by an earlier loop. Every loop shares the
   * start, so later loops begin there and skip the extra routing call.
   */
  start?: LatLng;
  progress: SearchProgress;
}

const softDeadlineHit = (progress: SearchProgress): boolean =>
  Date.now() - progress.startedAt >= SOFT_DISCOVERY_DEADLINE_MS && progress.cleanCount >= 3;

function shouldBypassEnclave(scan: EnclaveScan): boolean {
  if (scan.share > MAX_ENCLAVE_SHARE || scan.share >= MIN_BYPASS_ENCLAVE_SHARE) return true;
  return scan.enclaves.some((e) => e.endM - e.startM > MAX_ENCLAVE_M || e.endM - e.startM >= MIN_BYPASS_ENCLAVE_M);
}

/**
 * Re-routes an already initially-routed loop (up to MAX_REPAIRS_PER_LOOP times, budget permitting) with detoured
 * waypoints moved onto the through road. A repair is kept only when it detours less. Undefined when the loop
 * still detours into neighborhoods.
 */
async function finishLoopRepairs(
  initialLoop: RoutedLoop,
  initialSkeleton: LatLng[],
  initialReport: DetourReport,
  startsAtCenter: boolean,
  ctx: Parameters<LoopRouter>[1],
  routeLoop: LoopRouter,
  budget: RepairBudget,
): Promise<{ loop: RoutedLoop; skeleton: LatLng[] } | undefined> {
  let best = initialLoop;
  let bestSkeleton = initialSkeleton;
  let report = initialReport;
  const fixingStart = Boolean(report.startOnSpur);
  for (let round = 0; round < MAX_REPAIRS_PER_LOOP && (report.detours.length || report.betterStart); round++) {
    if (round >= 1 && softDeadlineHit(budget.progress)) break;
    if (budget.calls <= 0 || ctx.signal.aborted) break;
    const effectiveReport =
      startsAtCenter && budget.start && report.startOnSpur && haversineM(bestSkeleton[0], budget.start) >= 1
        ? { ...report, betterStart: budget.start }
        : report;
    const next = repairSkeleton(bestSkeleton, effectiveReport);
    // Every waypoint merged away: nothing left to route, so spend no budget on a degenerate loop.
    if (next.length < 3) break;
    budget.calls--;
    let routed: RoutedLoop | undefined;
    try {
      routed = await routeLoop(next, { ...ctx, noRetry: true });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      break; // keep what we have; the original loop is still a valid answer if it passes below
    }
    if (!routed || routed.candidate.points.length < 2) break;
    const nextReport = findLoopDetours(routed.candidate, next, { relocateStart: false, stretches: routed.stretches });
    // Waypoint repairs must make progress; a start move may cost nothing extra.
    const progress = report.detours.length ? nextReport.detourM < report.detourM : nextReport.detourM <= report.detourM;
    if (!progress) break;
    best = routed;
    bestSkeleton = next;
    report = nextReport;
  }
  // Share the moved start only among center-anchored loops, once a loop has routed from it without the driveway.
  if (startsAtCenter && fixingStart && !report.startOnSpur && bestSkeleton[0] !== initialSkeleton[0]) {
    budget.start ??= bestSkeleton[0];
  }
  if (report.detours.length) {
    budget.dropped++;
    return undefined;
  }
  budget.progress.cleanCount++;
  best.enclaves = scanLoopForEnclaves(best.candidate, best.stretches);
  return { loop: best, skeleton: bestSkeleton };
}

/**
 * The router took the loop through a neighborhood away from any waypoint, so there is no waypoint to move. Ask
 * for the fastest way between the through roads either side of the longest such stretch; if that stays on through
 * roads, add its midpoint as a waypoint and re-route. Kept only when the loop then has less neighborhood and no
 * waypoint detours. Two calls.
 */
async function bypassEnclave(
  loop: RoutedLoop,
  skeleton: LatLng[],
  ctx: Parameters<LoopRouter>[1],
  routeLoop: LoopRouter,
  routePath: LoopRouter,
  budget: RepairBudget,
): Promise<RoutedLoop> {
  const scan = loop.enclaves!;
  if (budget.calls < 2 || ctx.signal.aborted) return loop;
  budget.calls -= 2;
  const worst = scan.enclaves.reduce((a, b) => (b.endM - b.startM > a.endM - a.startM ? b : a));
  const { entry, exit } = enclaveGates(loop.candidate, worst);
  let probe: RoutedLoop | undefined;
  try {
    probe = await routePath([entry, exit], { ...ctx, id: `${ctx.id}-probe`, noRetry: true });
  } catch (err) {
    if (ctx.signal.aborted) throw err;
  }
  const probeLen = probe?.candidate.points.at(-1)?.distanceM ?? 0;
  if (!probe || probeLen <= 0 || localStreetM(probe.candidate, probe.stretches) > MAX_PROBE_LOCAL_M) {
    budget.calls++; // the re-route was never made
    return loop;
  }
  const mid = pointAtDistance(probe.candidate.points, probeLen / 2);
  const at = insertionIndex(loop.candidate, skeleton, (worst.startM + worst.endM) / 2);
  const next = [...skeleton.slice(0, at), { lat: mid.lat, lng: mid.lng }, ...skeleton.slice(at)];
  let routed: RoutedLoop | undefined;
  try {
    routed = await routeLoop(next, { ...ctx, noRetry: true });
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    return loop;
  }
  if (!routed || routed.candidate.points.length < 2) return loop;
  if (findLoopDetours(routed.candidate, next, { stretches: routed.stretches }).detours.length) return loop;
  routed.enclaves = scanLoopForEnclaves(routed.candidate, routed.stretches);
  return routed.enclaves.enclaveM < scan.enclaveM ? routed : loop;
}

interface RouteAllResult {
  loops: RoutedLoop[];
  failed: number;
  /** Loops dropped for waypoint detours into neighborhoods. */
  detoured: number;
  /** TomTom loops re-routed with OpenStreetMap because TomTom became unavailable mid-search. */
  fellBack: number;
  /** TomTom loops whose per-loop OpenStreetMap fallback was already attempted and failed (OSRM itself looks down). */
  osmFallbackFailed: number;
  firstError?: unknown;
  elevationPromises: Array<Promise<string | undefined>>;
}

function isCleanLoop(l: RoutedLoop): boolean {
  const e = l.enclaves;
  return !(e && (e.share > MAX_ENCLAVE_SHARE || e.enclaves.some((x) => x.endM - x.startM > MAX_ENCLAVE_M)));
}

function isSaneLoop(l: RoutedLoop, area: DriveArea): boolean {
  const c = l.candidate;
  const len = c.points.at(-1)?.distanceM ?? 0;
  const start = c.points[0];
  if (!start) return false;
  const center = { lat: area.lat, lng: area.lng };
  const bounds = area.bounds;
  return (
    len >= MIN_LENGTH_RADII * area.radiusM &&
    len <= MAX_LENGTH_RADII * area.radiusM &&
    maxDistanceFrom(start, c.points) >= 0.15 * area.radiusM &&
    !leavesUs(c) &&
    (bounds
      ? outsideBoxShare(c, bounds) <= MAX_OUTSIDE_BOX_SHARE
      : haversineM(center, start) <= MAX_START_DISTANCE_RADII * area.radiusM)
  );
}

/**
 * Two-phase breadth-first loop routing:
 *  - Phase 1 routes all initial skeletons first (saturating QPS with no head-of-line blocking behind repairs/bypasses),
 *    immediately kicking elevation for loops that are already clean and sane.
 *  - Phase 2a runs waypoint/start repairs on loops that detoured, then Phase 2b runs enclave bypass probes only on
 *    sane TomTom loops that still need them (skipping once enough clean, enclave-free loops exist or past soft deadline).
 */
async function routeAll(
  provider: LoopProvider,
  req: ValidDriveRequest,
  departure: Date,
  signal: AbortSignal,
  deps: DiscoveryDeps,
): Promise<RouteAllResult> {
  const injected = Boolean(deps.routeLoop);
  const routeLoop = deps.routeLoop ?? defaultRouteLoop;
  const routePath = deps.routePath ?? (injected ? undefined : defaultRoutePath);
  const nearest = deps.nearestRoads;
  const skeletons = loopSkeletons(req.area, provider === 'tomtom' ? TOMTOM_LOOPS : OSRM_LOOPS, {
    avoidPopulated: req.avoidPopulated,
    isPopulated: deps.isPopulated,
    startAtCenter: req.startAtCenter,
    seeds: req.seeds,
  });
  const concurrency =
    provider === 'tomtom'
      ? req.priority === 'background'
        ? TOMTOM_BG_CONCURRENCY
        : TOMTOM_CONCURRENCY
      : skeletons.length;
  const progress: SearchProgress = { startedAt: Date.now(), cleanCount: 0, enclaveFreeCount: 0 };
  const budget: RepairBudget = { calls: provider === 'tomtom' ? MAX_REPAIR_CALLS : OSRM_REPAIR_CALLS, dropped: 0, progress };
  const osmBudget: RepairBudget = { calls: OSRM_REPAIR_CALLS, dropped: 0, progress };
  const ctxFor = (p: LoopProvider, k: number, noRetry = false) => ({
    id: `${p === 'tomtom' ? 'tt' : 'osm'}-loop-${k}`,
    provider: p,
    req,
    departure,
    signal,
    ...(noRetry ? { noRetry: true } : {}),
  });
  const pipelineElevation = !deps.addElevation;
  const elevationPromises: Array<Promise<string | undefined>> = [];
  const perLoopMaxSamples = Math.max(80, Math.ceil(500 / Math.max(1, skeletons.length)));
  const maybeKickElevation = (loop: RoutedLoop | undefined): void => {
    if (!pipelineElevation || !loop || loop.candidate.points.length < 2) return;
    if (!isCleanLoop(loop) || !isSaneLoop(loop, req.area)) return;
    elevationPromises.push(
      addElevation([loop.candidate], { signal, deadlineMs: ELEVATION_DEADLINE_MS, maxSamples: perLoopMaxSamples }).catch(() => undefined),
    );
  };

  type Outcome = { loop?: RoutedLoop; error?: unknown; fellBack?: boolean };
  interface RepairJob {
    index: number;
    loop: RoutedLoop;
    skeleton: LatLng[];
    report: DetourReport;
    startsAtCenter: boolean;
    effectiveProvider: LoopProvider;
    fellBack: boolean;
    ctx: Parameters<LoopRouter>[1];
    budget: RepairBudget;
  }
  interface BypassJob {
    index: number;
    loop: RoutedLoop;
    skeleton: LatLng[];
    fellBack: boolean;
    ctx: Parameters<LoopRouter>[1];
    budget: RepairBudget;
  }

  let osmFallbackFailed = 0;
  const outcomes: Outcome[] = new Array(skeletons.length);
  const repairJobs: RepairJob[] = [];
  const bypassJobs: BypassJob[] = [];

  const needsEnclaveBypass = (loop: RoutedLoop, effProvider: LoopProvider): boolean =>
    effProvider === 'tomtom' &&
    Boolean(routePath) &&
    Boolean(loop.enclaves?.enclaves.length) &&
    shouldBypassEnclave(loop.enclaves!) &&
    isSaneLoop(loop, req.area);

  // First TomTom wave (one batch of `concurrency` calls) with no usable loop at all: stop spending TomTom calls on the
  // remaining skeletons so the caller can start the OSM pass right away.
  let initialSettled = 0;
  let initialUsable = 0;
  let waveDead = false;
  const noteInitial = (usable: boolean): void => {
    initialSettled++;
    if (usable) initialUsable++;
    if (provider === 'tomtom' && !waveDead && initialUsable === 0 && initialSettled >= concurrency) waveDead = true;
  };

  const routeInitial = async (s: LatLng[], k: number): Promise<void> => {
    if (waveDead && !signal.aborted) {
      outcomes[k] = {};
      return;
    }
    try {
      await routeInitialInner(s, k);
    } finally {
      const o = outcomes[k];
      noteInitial(Boolean(o?.loop) || repairJobs.some((j) => j.index === k) || bypassJobs.some((j) => j.index === k));
    }
  };

  const routeInitialInner = async (s: LatLng[], k: number): Promise<void> => {
    const startsAtCenter = haversineM(s[0], req.area) < 1;
    const relocateStart = Boolean(req.area.bounds) || !startsAtCenter;
    let effProvider: LoopProvider = provider;
    let usedBudget = budget;
    let usedSkeleton = s;
    let loopFellBack = false;

    const runInitialFor = async (p: LoopProvider, sk: LatLng[], b: RepairBudget): Promise<{ loop?: RoutedLoop; skeleton: LatLng[]; ctx: Parameters<LoopRouter>[1] }> => {
      let prepared = p === 'osm' && nearest ? await snapWaypoints(sk, nearest, signal) : sk;
      if (startsAtCenter && b.start) prepared = [b.start, ...prepared.slice(1, -1), b.start];
      const noRetry = Date.now() - progress.startedAt >= NO_RETRY_AFTER_MS;
      const ctx = ctxFor(p, k, noRetry);
      const loop = await routeLoop(prepared, ctx);
      return { loop, skeleton: prepared, ctx };
    };

    let initial: { loop?: RoutedLoop; skeleton: LatLng[]; ctx: Parameters<LoopRouter>[1] };
    try {
      initial = await runInitialFor(effProvider, usedSkeleton, usedBudget);
    } catch (err) {
      if (signal.aborted) {
        outcomes[k] = { error: err };
        return;
      }
      if (isSkippableNoRoute(effProvider, err)) {
        outcomes[k] = {};
        return;
      }
      console.warn(`[drives] ${ctxFor(effProvider, k).id} failed: ${describeRoutingError(err)}`);
      if (effProvider === 'tomtom' && isTomTomUnavailable(err)) {
        effProvider = 'osm';
        usedBudget = osmBudget;
        try {
          initial = await runInitialFor('osm', usedSkeleton, osmBudget);
          if (initial.loop) loopFellBack = true;
        } catch (err2) {
          if (isSkippableNoRoute('osm', err2) && !signal.aborted) outcomes[k] = {};
          else {
            osmFallbackFailed++;
            outcomes[k] = { error: err2 };
          }
          return;
        }
      } else {
        outcomes[k] = { error: err };
        return;
      }
    }

    const { loop, skeleton: prepared, ctx } = initial;
    if (!loop || loop.candidate.points.length < 2) {
      outcomes[k] = { loop };
      return;
    }
    const report = findLoopDetours(loop.candidate, prepared, { relocateStart, stretches: loop.stretches });
    if (!report.detours.length && !report.betterStart) {
      progress.cleanCount++;
      loop.enclaves = scanLoopForEnclaves(loop.candidate, loop.stretches);
      if (needsEnclaveBypass(loop, effProvider)) {
        bypassJobs.push({ index: k, loop, skeleton: prepared, fellBack: loopFellBack, ctx, budget: usedBudget });
      } else {
        if (!loop.enclaves.enclaves.length || !shouldBypassEnclave(loop.enclaves)) progress.enclaveFreeCount++;
        maybeKickElevation(loop);
        outcomes[k] = { loop, fellBack: loopFellBack };
      }
      return;
    }
    if (startsAtCenter && report.startOnSpur && report.betterStart) {
      usedBudget.start ??= report.betterStart;
    }
    repairJobs.push({
      index: k,
      loop,
      skeleton: prepared,
      report,
      startsAtCenter,
      effectiveProvider: effProvider,
      fellBack: loopFellBack,
      ctx,
      budget: usedBudget,
    });
  };

  // Phase 1: route every initial skeleton before spending calls on repairs or enclave bypasses.
  await mapLimit(skeletons, concurrency, routeInitial);

  // Phase 2a: repair loops that had waypoint detours or driveway starts.
  if (repairJobs.length && !signal.aborted) {
    await mapLimit(repairJobs, concurrency, async (job) => {
      try {
        const repaired = await finishLoopRepairs(job.loop, job.skeleton, job.report, job.startsAtCenter, job.ctx, routeLoop, job.budget);
        if (!repaired) {
          outcomes[job.index] = {};
          return;
        }
        if (needsEnclaveBypass(repaired.loop, job.effectiveProvider)) {
          bypassJobs.push({
            index: job.index,
            loop: repaired.loop,
            skeleton: repaired.skeleton,
            fellBack: job.fellBack,
            ctx: job.ctx,
            budget: job.budget,
          });
        } else {
          if (!repaired.loop.enclaves?.enclaves.length || !shouldBypassEnclave(repaired.loop.enclaves)) {
            progress.enclaveFreeCount++;
          }
          maybeKickElevation(repaired.loop);
          outcomes[job.index] = { loop: repaired.loop, fellBack: job.fellBack };
        }
      } catch (err) {
        outcomes[job.index] = { error: err };
      }
    });
  }

  // Phase 2b: probe bypasses for sane TomTom loops with qualifying neighborhood enclaves.
  if (bypassJobs.length && routePath) {
    await mapLimit(bypassJobs, concurrency, async (job) => {
      try {
        const skip =
          signal.aborted ||
          softDeadlineHit(progress) ||
          progress.enclaveFreeCount >= SKIP_BYPASS_ENCLAVE_FREE ||
          !isSaneLoop(job.loop, req.area);
        const finalLoop = skip ? job.loop : await bypassEnclave(job.loop, job.skeleton, job.ctx, routeLoop, routePath, job.budget);
        if (!finalLoop.enclaves?.enclaves.length || !shouldBypassEnclave(finalLoop.enclaves)) {
          progress.enclaveFreeCount++;
        }
        maybeKickElevation(finalLoop);
        outcomes[job.index] = { loop: finalLoop, fellBack: job.fellBack };
      } catch (err) {
        outcomes[job.index] = { error: err };
      }
    });
  }

  const loops: RoutedLoop[] = [];
  let failed = 0;
  let fellBack = 0;
  let firstError: unknown;
  for (const o of outcomes) {
    if (!o) continue;
    if (o.error !== undefined) {
      failed++;
      firstError ??= o.error;
    } else if (o.loop && o.loop.candidate.points.length >= 2) {
      loops.push(o.loop);
      if (o.fellBack) fellBack++;
    }
  }
  return { loops, failed, detoured: budget.dropped + osmBudget.dropped, fellBack, osmFallbackFailed, firstError, elevationPromises };
}

export async function discoverDrives(req: ValidDriveRequest, signal: AbortSignal, deps: DiscoveryDeps = {}): Promise<DriveDiscoveryResponse> {
  const useTomTom = deps.useTomTom ?? Boolean(tomtomKey());
  if (useTomTom || deps.routeLoop) return discoverUncached(req, signal, deps, useTomTom);
  // OSRM-only searches are cacheable: same area, same answer for 30 min.
  const b = req.area.bounds;
  const box = b ? `|${[b.south, b.west, b.north, b.east].map((x) => x.toFixed(3)).join(',')}` : '';
  const seedHash = req.seeds?.length
    ? `|s:${hashString(req.seeds.map((s) => s.points.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(';')).join('|'))}`
    : '';
  const key = `${req.area.lat.toFixed(3)},${req.area.lng.toFixed(3)}|${Math.round(req.area.radiusM / 100)}|${req.avoidUnpaved}|${req.avoidPopulated}|${Boolean(req.startAtCenter)}|${discoveryStyle(req).exhilaration}|${req.style.preferences.avoidTolls}${box}${seedHash}`;
  const edgeKey = `drives:v3:${hashString(key)}`;
  const hit = osrmCache.get(key);
  if (hit) return { ...structuredClone(hit), area: req.area };
  const edgeHit = await edgeCacheGetJson<DriveDiscoveryResponse>(edgeKey);
  if (edgeHit && edgeHit.dataSource === 'osm') {
    osrmCache.set(key, edgeHit);
    return { ...structuredClone(edgeHit), area: req.area };
  }
  const result = await osrmInflight.run(key, signal, (s) => discoverUncached(req, s, deps, false));
  // Degraded answers (no elevation) are not kept: the next search may get the full picture.
  if (result.drives.length && result.drives.every((d) => d.character.elevationKnown)) {
    osrmCache.set(key, result);
    edgeCachePutJson(edgeKey, result, 1800);
  }
  return { ...structuredClone(result), area: req.area };
}

async function discoverUncached(req: ValidDriveRequest, signal: AbortSignal, deps: DiscoveryDeps, useTomTom: boolean): Promise<DriveDiscoveryResponse> {
  const departure = deps.now?.() ?? new Date();
  const warnings = new Set<string>();
  let provider: LoopProvider = useTomTom ? 'tomtom' : 'osm';
  let routed = await routeAll(provider, req, departure, signal, deps);

  const busyWarning =
    "TomTom's twisty-road routing was busy partway through, so some of these drives come from OpenStreetMap routing and may be less winding.";
  if (provider === 'tomtom' && routed.fellBack && routed.loops.length) {
    if (routed.fellBack >= routed.loops.length) {
      provider = 'osm';
      warnings.add("TomTom's twisty-road routing is unavailable right now, so these drives come from OpenStreetMap routing and may be less winding.");
    } else warnings.add(busyWarning);
  } else if (provider === 'tomtom' && !routed.loops.length) {
    if (signal.aborted) throw routed.firstError ?? new UpstreamError('request was cancelled', 'drives');
    warnings.add("TomTom's twisty-road routing is unavailable right now, so these drives come from OpenStreetMap routing and may be less winding.");
    provider = 'osm';
    // When the per-loop fallbacks already tried OpenStreetMap and all failed, a second full pass only re-hits a down server.
    if (!routed.osmFallbackFailed) routed = await routeAll(provider, req, departure, signal, deps);
  } else if (provider === 'osm') {
    if (tomtomConfigured() && !deps.routeLoop) {
      const mins = Math.max(1, Math.round(breakerRemainingS('tomtom') / 60));
      warnings.add(`TomTom's twisty-road routing is paused for about ${mins} min, so these drives come from OpenStreetMap routing and may be less winding.`);
    } else if (!deps.routeLoop) {
      warnings.add('Without a TomTom key, drives come from OpenStreetMap routing, which picks quick roads rather than twisty ones; the twistiest loops are shown.');
    }
  }
  if (!routed.loops.length) {
    if (signal.aborted) throw routed.firstError ?? new UpstreamError('request was cancelled', 'drives');
    if (routed.failed) {
      const err = routed.firstError;
      throw err instanceof UpstreamError ? err : new UpstreamError('No routing service answered', 'drives', 502);
    }
  }
  // A cancelled search must never be cached or answered with whatever finished before the cancel.
  if (signal.aborted) throw routed.firstError ?? new UpstreamError('request was cancelled', 'drives');
  if (routed.failed && routed.loops.length) warnings.add('Some directions could not be routed; showing the drives that were found.');
  const bounds = req.area.bounds;

  const center = { lat: req.area.lat, lng: req.area.lng };
  // Neighborhood stretches the repairs could not remove: a long one, or a lot of them, disqualifies the loop.
  let droppedNeighborhood = 0;
  const clean = routed.loops.filter((l) => {
    const ok = isCleanLoop(l);
    if (!ok) droppedNeighborhood++;
    return ok;
  });
  const sane = clean.filter((l) => isSaneLoop(l, req.area));

  if (deps.addElevation) {
    if (sane.length) {
      const warn = await deps.addElevation(
        sane.map((l) => l.candidate),
        { signal, deadlineMs: ELEVATION_DEADLINE_MS },
      );
      if (warn) warnings.add(warn);
    }
  } else if (routed.elevationPromises.length) {
    const allElev = Promise.all(routed.elevationPromises);
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        allElev,
        new Promise<void>((resolve) => {
          const needed = Math.min(3, sane.length);
          const ready = () => sane.filter((l) => l.candidate.points.some((p) => p.elevationM !== undefined)).length;
          let graceOver = false;
          const check = () => {
            if (graceOver && ready() >= needed) resolve();
          };
          graceTimer = setTimeout(() => {
            graceOver = true;
            check();
          }, ELEVATION_TAIL_GRACE_MS);
          // After the grace period, release as soon as enough loops have elevation (not only when all of them do).
          for (const p of routed.elevationPromises) void p.then(check);
        }),
      ]);
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    }
    const withElev = sane.filter((l) => l.candidate.points.some((p) => p.elevationM !== undefined)).length;
    if (sane.length && withElev === 0) {
      warnings.add('Elevation data is unavailable right now, so hill grades are treated as flat.');
    } else if (withElev < sane.length) {
      warnings.add('Elevation data was only partially available; some hills may be smoothed out.');
    }
  }

  let droppedUnpaved = 0;
  let droppedDull = 0;
  const scored: Array<SpiritedDrive> = [];
  /** Ranking key: funScore, lowered for the neighborhood streets a loop still has. */
  const rank = new Map<string, number>();
  const isPopulated = deps.isPopulated ?? isPopulatedAt;
  /** Town share per loop (ends excluded), only measured when avoiding populated areas. */
  const quiet = new Map<string, number>();
  for (const l of sane) {
    const analysis = analyzeCharacter(l.candidate);
    if (req.avoidUnpaved && analysis.character.unpavedShare > MAX_UNPAVED_SHARE) {
      droppedUnpaved++;
      continue;
    }
    if (analysis.character.funScore < MIN_FUN_SCORE) {
      droppedDull++;
      continue;
    }
    const shape = shapeOf(l.candidate);
    const name = driveName(l, shape, compassName(farthestBearing(center, l.candidate.points)));
    l.candidate.label = name;
    const startPt = l.candidate.points[0];
    const startDistanceM = startPt ? Math.round(haversineM(center, startPt)) : 0;
    const startRoad = startRoadOf(l.stretches);
    const share = l.enclaves?.share ?? 0;
    let ranked = analysis.character.funScore * (1 - Math.min(MAX_ENCLAVE_RANK_PENALTY, ENCLAVE_RANK_WEIGHT * share));
    analysis.character.populatedShare =
      Math.round(populatedShareOfRoute(l.candidate.points, { isPopulated }) * 1000) / 1000;
    if (req.avoidPopulated) {
      const lengthM = l.candidate.points.at(-1)?.distanceM ?? 0;
      // Only loops anchored at the search center get a town-exit allowance; remote loops can start outside town.
      const skipEndsM = startDistanceM > REMOTE_START_THRESHOLD_M ? 0 : Math.min(3000, 0.1 * lengthM);
      const q = populatedShareOfRoute(l.candidate.points, { skipEndsM, isPopulated });
      quiet.set(l.candidate.id, q);
      ranked *= 1 - Math.min(0.5, q);
    }
    rank.set(l.candidate.id, ranked);
    scored.push({
      id: l.candidate.id,
      name,
      shape,
      route: l.candidate,
      character: analysis.character,
      highlights: findHighlights(l.candidate, analysis, l.stretches),
      startDistanceM,
      ...(startRoad ? { startRoad } : {}),
    });
  }
  if (droppedUnpaved) warnings.add(`${droppedUnpaved === 1 ? 'One loop was' : `${droppedUnpaved} loops were`} skipped for unpaved roads.`);

  let pool = scored;
  if (req.avoidPopulated) {
    const quietOnes = scored.filter((d) => (quiet.get(d.id) ?? 0) <= MAX_POPULATED_SHARE);
    const townish = scored.filter((d) => (quiet.get(d.id) ?? 0) > MAX_POPULATED_SHARE);
    if (quietOnes.length) {
      pool = quietOnes;
      if (townish.length) warnings.add(`${townish.length === 1 ? 'One loop was' : `${townish.length} loops were`} skipped for running through towns.`);
    } else if (townish.length) {
      pool = townish;
      pool.sort((a, b) => (quiet.get(a.id) ?? 0) - (quiet.get(b.id) ?? 0) || (rank.get(b.id) ?? 0) - (rank.get(a.id) ?? 0));
      warnings.add(
        'This area is mostly towns and suburbs, so these are the quietest loops we could find. Try a larger area or move the center for quieter roads.',
      );
    }
  }
  const fallback = req.avoidPopulated && pool.length > 0 && pool.every((d) => (quiet.get(d.id) ?? 0) > MAX_POPULATED_SHARE);
  if (!fallback) pool.sort((a, b) => (rank.get(b.id) ?? 0) - (rank.get(a.id) ?? 0));
  const kept: SpiritedDrive[] = [];
  for (const d of pool) {
    if (kept.length >= MAX_DRIVES_PER_SEARCH) break;
    const dup = kept.some(
      (k) => Math.max(overlapFraction(d.route.points, k.route.points), overlapFraction(k.route.points, d.route.points)) >= DUPLICATE_OVERLAP,
    );
    if (!dup) kept.push(d);
  }
  uniquifyNames(kept);
  if (signal.aborted) throw new UpstreamError('request was cancelled', 'drives');

  if (!kept.length) {
    if (droppedDull) warnings.add('The loops found here stay on town streets or highways.');
    if (routed.detoured || droppedNeighborhood) warnings.add('Some loops were skipped because they cut through residential neighborhoods.');
    warnings.add(
      bounds
        ? 'No good driving loops were found in this area. Try drawing a bigger area, or one over more open country.'
        : 'No good driving loops were found around this point. Try a bigger radius or move the center toward open country.',
    );
  }

  return {
    drives: kept,
    area: req.area,
    dataSource: provider === 'tomtom' ? 'tomtom' : 'osm',
    fetchedAt: departure.toISOString(),
    warnings: [...warnings],
  };
}

