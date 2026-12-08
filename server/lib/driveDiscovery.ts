/**
 * Spirited-drive discovery (WORKSTREAM D, server): finds fun loops around a center point.
 *
 * 1. Lay out loop skeletons around the center (center -> A -> B -> center, A and B at a fraction of the radius,
 *    spread over every compass direction).
 * 2. Route each loop: TomTom "thrilling" (hilly + winding, motorways avoided) when a key is configured, otherwise
 *    OpenStreetMap routing (OSRM), which only knows fastest roads, so it gets more skeletons to choose from.
 * 2b. Repair neighborhood detours: a waypoint that routing snapped onto residential streets or a dead end is moved onto
 *    the through road the route left, and the loop is re-routed (a few extra calls per search; see loopDetours.ts).
 *    Loops that still detour are dropped. With a drawn box, a start on residential streets moves to the first through road.
 *    A start that snapped onto a driveway moves to the road at its end, once per search (later loops reuse it).
 * 2c. Scan the whole loop for neighborhood stretches the router chose itself (loopDetours.scanLoopForEnclaves). On
 *    TomTom searches, probe the fastest way around the longest one and add a waypoint on it; loops with a lot of
 *    neighborhood left are dropped, the rest rank lower for what remains.
 * 3. Add elevation, describe each loop's roads (RoadCharacter + highlights), drop broken/duplicate/unpaved loops,
 *    and return the best few by funScore. Ranking stays vehicle-independent; the client personalizes it.
 */
import { DRIVE_RADIUS_LIMITS_M, MAX_DRIVES_PER_SEARCH } from '../../src/shared/api';
import { destination, haversineM, inBounds, pointAtDistance } from '../../src/shared/geo';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import type { DriveArea, DriveDiscoveryResponse, DrivingStyle, GeoBounds, LatLng, RouteCandidate, SpiritedDrive, VehicleProfile } from '../../src/shared/types';
import { addElevation } from './elevation';
import { edgeCacheGetJson, edgeCachePutJson } from './edgeCache';
import { fetchOsrmRoutes, normalizeOsrmRoute, pickThroughRoad, type NearestRoad } from './osrm';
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
import { isPopulatedAt, populatedShareAround, populatedShareOfPath, populatedShareOfRoute, type PopulatedTest } from './populationGrid';
import { analyzeCharacter, findHighlights } from './roadCharacter';
import {
  breakerRemainingS,
  hashString,
  labelFromShares,
  MinInterval,
  overlapFraction,
  roadShares,
  SharedInflight,
  mapLimit,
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

export interface ValidDriveRequest {
  area: DriveArea;
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  avoidUnpaved: boolean;
  /** Keep loops out of towns and suburbs (default false: moderately populated areas are allowed). */
  avoidPopulated: boolean;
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
  ctx: { id: string; provider: LoopProvider; req: ValidDriveRequest; departure: Date; signal: AbortSignal },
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
/** TomTom loops routed at once: the free tier allows ~5 calls/s and repairs share it, so bursts stay small. */
const TOMTOM_CONCURRENCY = 3;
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
/** Out-and-back: the return half retraces this much of the outbound half. */
const OUT_AND_BACK_OVERLAP = 0.6;
/** Waypoints closer than this to the start make no loop. */
const MIN_WAYPOINT_REACH_M = 1_500;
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
/** A drawn-box drive may poke this far (share of the box size) outside it ... */
const BOX_PAD = 0.1;
/** ... for at most this share of its length. */
const MAX_OUTSIDE_BOX_SHARE = 0.15;

let osrmPace = new MinInterval(OSRM_INTERVAL_MS, 16);
/** OSRM results are free to cache; TomTom results are never cached (TomTom terms). */
const osrmCache = new TtlLru<DriveDiscoveryResponse>(64, 30 * 60_000);
const osrmInflight = new SharedInflight<DriveDiscoveryResponse>();

/** Test hook: forget cached searches and reset OSRM pacing. */
export function resetDriveDiscoveryState(opts: { osrmIntervalMs?: number } = {}): void {
  osrmPace = new MinInterval(opts.osrmIntervalMs ?? OSRM_INTERVAL_MS, 16);
  osrmCache.clear();
}

export const clampRadiusM = (r: number) => Math.min(DRIVE_RADIUS_LIMITS_M.max, Math.max(DRIVE_RADIUS_LIMITS_M.min, r));

/**
 * Closed loop skeletons around the center: loop k heads out on bearing base + k * 360/count, visiting A and B
 * (30 deg either side of that bearing) before returning. Reach alternates between 60% and 40% of the radius so
 * a search offers longer and shorter drives; inside a drawn box it is 80% / 55% of the way to the box edge on each
 * waypoint's bearing, so loops fill the box without leaving it. Skeleton points outside the US are pulled in toward
 * the center; a skeleton that still leaves the US is skipped. Deterministic for a given area.
 */
export function loopSkeletons(
  area: DriveArea,
  count: number,
  opts: { avoidPopulated?: boolean; isPopulated?: PopulatedTest } = {},
): LatLng[][] {
  if (opts.avoidPopulated) return quietSkeletons(area, count, opts.isPopulated ?? isPopulatedAt);
  const center = { lat: area.lat, lng: area.lng };
  const base = Number.parseInt(hashString(`${area.lat.toFixed(3)},${area.lng.toFixed(3)}`), 36) % Math.round(360 / count);
  const out: LatLng[][] = [];
  for (let k = 0; k < count; k++) {
    const heading = base + (k * 360) / count;
    const long = k % 2 === 0;
    const reachTo = (bearing: number) =>
      area.bounds ? (long ? 0.8 : 0.55) * distanceToBoxEdge(center, bearing, area.bounds) : (long ? 0.6 : 0.4) * area.radiusM;
    let ra = reachTo(heading - 30);
    let rb = reachTo(heading + 30);
    // A start on the box edge has no room on that side: skip loops that would go nowhere.
    if (Math.min(ra, rb) < MIN_WAYPOINT_REACH_M) continue;
    for (let attempt = 0; attempt < 3; attempt++, ra /= 2, rb /= 2) {
      const a = destination(center, heading - 30, ra);
      const b = destination(center, heading + 30, rb);
      if (isInUnitedStates(a) && isInUnitedStates(b)) {
        out.push([center, a, b, center]);
        break;
      }
    }
  }
  return out;
}

const QUIET_HEADINGS = 24;
const QUIET_SPACING = 0.7;

/**
 * Skeletons aimed away from towns: 24 headings x {long, short} reach are scored by how built-up their waypoints and
 * the A-B leg are, populated waypoints slide a little to find quieter ground, and `count` are picked greedily with
 * their headings spread apart. The legs to and from the center are not scored (the start may be in town).
 */
function quietSkeletons(area: DriveArea, count: number, test: PopulatedTest): LatLng[][] {
  const center = { lat: area.lat, lng: area.lng };
  const base = Number.parseInt(hashString(`${area.lat.toFixed(3)},${area.lng.toFixed(3)}`), 36) % Math.round(360 / count);
  const maxReach = (bearing: number) => (area.bounds ? 0.9 * distanceToBoxEdge(center, bearing, area.bounds) : 0.75 * area.radiusM);
  const reachTo = (bearing: number, long: boolean) =>
    area.bounds ? (long ? 0.8 : 0.55) * distanceToBoxEdge(center, bearing, area.bounds) : (long ? 0.6 : 0.4) * area.radiusM;
  const score = (a: LatLng, b: LatLng) =>
    0.35 * populatedShareAround(a, 1500, test) + 0.35 * populatedShareAround(b, 1500, test) + 0.3 * populatedShareOfPath([a, b], test);
  interface Cand { index: number; heading: number; a: LatLng; b: LatLng; score: number }
  const cands: Cand[] = [];
  for (let i = 0; i < QUIET_HEADINGS; i++) {
    const heading = base + i * 15;
    for (const long of [true, false]) {
      let bearA = heading - 30;
      let bearB = heading + 30;
      let ra = reachTo(bearA, long);
      let rb = reachTo(bearB, long);
      if (Math.min(ra, rb) < MIN_WAYPOINT_REACH_M) continue;
      for (let attempt = 0; attempt < 3; attempt++, ra /= 2, rb /= 2) {
        let a = destination(center, bearA, ra);
        let b = destination(center, bearB, rb);
        if (!isInUnitedStates(a) || !isInUnitedStates(b)) continue;
        let best = score(a, b);
        const variants = (bear: number, r: number) =>
          [[bear - 10, r], [bear + 10, r], [bear - 20, r], [bear + 20, r], [bear, r * 0.8], [bear, r * 1.2]] as const;
        const slide = (which: 'a' | 'b') => {
          const cur = which === 'a' ? a : b;
          if (!test(cur)) return;
          for (const [bear, r] of variants(which === 'a' ? bearA : bearB, which === 'a' ? ra : rb)) {
            if (r > maxReach(bear) || r < MIN_WAYPOINT_REACH_M) continue;
            const p = destination(center, bear, r);
            if (!isInUnitedStates(p)) continue;
            const sc = which === 'a' ? score(p, b) : score(a, p);
            if (sc < best) {
              best = sc;
              if (which === 'a') a = p;
              else b = p;
            }
          }
        };
        slide('a');
        slide('b');
        cands.push({ index: i, heading, a, b, score: best });
        break;
      }
    }
  }
  const order = cands.map((c, n) => ({ c, n })).sort((x, y) => x.c.score - y.c.score || x.c.index - y.c.index || x.n - y.n).map((x) => x.c);
  const minGap = QUIET_SPACING * (360 / count);
  const gap = (x: number, y: number) => {
    const d = Math.abs(x - y) % 360;
    return Math.min(d, 360 - d);
  };
  const picked: Cand[] = [];
  for (const c of order) {
    if (picked.length >= count) break;
    if (picked.every((p) => gap(p.heading, c.heading) >= minGap)) picked.push(c);
  }
  for (const c of order) {
    if (picked.length >= count) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked.map((c) => [center, c.a, c.b, center]);
}

/** Meters from `p` (inside the box) to the box edge along `bearing` (flat-earth; boxes are at most ~120 km across). */
export function distanceToBoxEdge(p: LatLng, bearing: number, b: GeoBounds): number {
  const mLat = 111_320;
  const mLng = 111_320 * Math.cos((p.lat * Math.PI) / 180);
  const dx = Math.sin((bearing * Math.PI) / 180);
  const dy = Math.cos((bearing * Math.PI) / 180);
  const toX = dx > 1e-9 ? ((b.east - p.lng) * mLng) / dx : dx < -1e-9 ? ((b.west - p.lng) * mLng) / dx : Infinity;
  const toY = dy > 1e-9 ? ((b.north - p.lat) * mLat) / dy : dy < -1e-9 ? ((b.south - p.lat) * mLat) / dy : Infinity;
  return Math.max(0, Math.min(toX, toY));
}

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
  query.delete('computeTravelTimeFor');
  query.delete('extendedRouteRepresentation');
  query.delete('sectionType');
  for (const s of sectionTypes) query.append('sectionType', s);
  return query;
}

const defaultRouteLoop: LoopRouter = async (skeleton, { id, provider, req, departure, signal }) => {
  if (provider === 'tomtom') {
    const query = slimTomTomDiscoveryQuery(
      buildRouteQuery({ flavor: 'thrilling', style: discoveryStyle(req), vehicle: req.vehicle, includeConsumption: false }),
      ['speedLimit', 'motorway', 'urban', 'unpaved'],
    );
    if (req.avoidUnpaved) query.append('avoid', 'unpavedRoads');
    const resp = await calculateRoute(skeleton, query, { signal });
    const route = resp.routes?.[0];
    if (!route) return undefined;
    const n = normalizeTomTomRoute(route, { id, flavor: 'thrilling', departure });
    return { candidate: n.candidate, stretches: n.stretches };
  }
  if (valhallaConfigured()) {
    try {
      const trips = await fetchValhallaRoutes(skeleton, {
        avoidHighways: true,
        avoidTolls: req.style.preferences.avoidTolls,
        avoidUnpaved: req.avoidUnpaved,
        signal,
      });
      const trip = trips[0];
      if (!trip) return undefined;
      const n = normalizeValhallaRoute(trip, { id, flavor: 'thrilling', departure });
      return { candidate: n.candidate, stretches: n.stretches };
    } catch (err) {
      if (signal.aborted) throw err;
      // Fall back to public OSRM below when Valhalla is unreachable.
    }
  }
  await osrmPace.wait(signal);
  const routes = await fetchOsrmRoutes(skeleton, { signal });
  const route = routes[0];
  if (!route) return undefined;
  const n = normalizeOsrmRoute(route, { id, flavor: 'thrilling', departure });
  return { candidate: n.candidate, stretches: n.stretches };
};

const defaultRoutePath: LoopRouter = async (points, { id, req, departure, signal }) => {
  const query = slimTomTomDiscoveryQuery(
    buildRouteQuery({ flavor: 'fastest', style: discoveryStyle(req), vehicle: req.vehicle, includeConsumption: false }),
    ['speedLimit', 'urban'],
  );
  const resp = await calculateRoute(points, query, { signal });
  const route = resp.routes?.[0];
  if (!route) return undefined;
  const n = normalizeTomTomRoute(route, { id, flavor: 'fastest', departure });
  return { candidate: n.candidate, stretches: n.stretches };
};

/** Moves each waypoint onto the most through-road-like road near it (OSRM searches). Keeps the point when none. */
async function snapWaypoints(skeleton: LatLng[], nearest: NonNullable<DiscoveryDeps['nearestRoads']>, signal: AbortSignal): Promise<LatLng[]> {
  const out = [...skeleton];
  for (let i = 1; i < skeleton.length - 1; i++) {
    const pick = pickThroughRoad(await nearest(skeleton[i], signal));
    if (pick) out[i] = { lat: pick.lat, lng: pick.lng };
  }
  return out;
}

/** "Via Skyline Blvd & CA-84" -> "Skyline Blvd & CA-84 loop". */
function driveName(loop: RoutedLoop, shape: SpiritedDrive['shape'], heading: string): string {
  const via = labelFromShares(roadShares(loop.stretches, loop.candidate.points), loop.candidate.lengthM, '').replace(/^Via /, '');
  const suffix = shape === 'loop' ? 'loop' : 'out-and-back';
  return via ? `${via} ${suffix}` : `${heading} ${suffix}`;
}

const COMPASS = ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest'];
const compassName = (deg: number) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];

function farthestBearing(center: LatLng, points: readonly LatLng[]): number {
  let best = points[0];
  let bestD = -1;
  for (let i = 0; i < points.length; i += 10) {
    const d = haversineM(center, points[i]);
    if (d > bestD) {
      bestD = d;
      best = points[i];
    }
  }
  const dLat = best.lat - center.lat;
  const dLng = (best.lng - center.lng) * Math.cos((center.lat * Math.PI) / 180);
  return ((Math.atan2(dLng, dLat) * 180) / Math.PI + 360) % 360;
}

function shapeOf(c: RouteCandidate): SpiritedDrive['shape'] {
  const half = c.lengthM / 2;
  const out = c.points.filter((p) => p.distanceM <= half);
  const back = c.points.filter((p) => p.distanceM >= half);
  if (out.length < 2 || back.length < 2) return 'loop';
  return overlapFraction(out, back, 60) >= OUT_AND_BACK_OVERLAP ? 'out-and-back' : 'loop';
}

function maxDistanceFrom(center: LatLng, points: readonly LatLng[]): number {
  let m = 0;
  for (let i = 0; i < points.length; i += 10) m = Math.max(m, haversineM(center, points[i]));
  return m;
}

/** Leaves the US for more than ~2 km anywhere (OSRM can't be told to avoid border crossings). */
function leavesUs(c: RouteCandidate): boolean {
  let next = 0;
  let outsideSince: number | undefined;
  for (const p of c.points) {
    if (p.distanceM < next) continue;
    next = p.distanceM + 500;
    if (isInUnitedStates(p)) outsideSince = undefined;
    else {
      outsideSince ??= p.distanceM;
      if (p.distanceM - outsideSince >= 2_000) return true;
    }
  }
  return false;
}

/** Shared progress across a routeAll search for soft-deadline gating. */
interface SearchProgress {
  startedAt: number;
  cleanCount: number;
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
 * Routes one skeleton, then re-routes it (up to MAX_REPAIRS_PER_LOOP times, budget permitting) with detoured
 * waypoints moved onto the through road. A repair is kept only when it detours less. Undefined when the loop
 * cannot be routed or still detours into neighborhoods.
 */
async function routeWithRepair(
  skeleton: LatLng[],
  ctx: Parameters<LoopRouter>[1],
  routeLoop: LoopRouter,
  budget: RepairBudget,
  routePath?: LoopRouter,
): Promise<RoutedLoop | undefined> {
  const relocateStart = Boolean(ctx.req.area.bounds);
  if (budget.start) skeleton = [budget.start, ...skeleton.slice(1, -1), budget.start];
  let best = await routeLoop(skeleton, ctx);
  if (!best || best.candidate.points.length < 2) return best;
  let bestSkeleton = skeleton;
  let report: DetourReport = findLoopDetours(best.candidate, bestSkeleton, { relocateStart, stretches: best.stretches });
  const fixingStart = Boolean(report.startOnSpur);
  for (let round = 0; round < MAX_REPAIRS_PER_LOOP && (report.detours.length || report.betterStart); round++) {
    if (round >= 1 && softDeadlineHit(budget.progress)) break;
    if (budget.calls <= 0 || ctx.signal.aborted) break;
    budget.calls--;
    const next = repairSkeleton(bestSkeleton, report);
    let routed: RoutedLoop | undefined;
    try {
      routed = await routeLoop(next, ctx);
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
  // Share the moved start only once a loop has routed from it without the driveway (a start that broke off partway
  // up a curving driveway would otherwise send every later loop up it).
  if (fixingStart && !report.startOnSpur && bestSkeleton[0] !== skeleton[0]) budget.start ??= bestSkeleton[0];
  if (report.detours.length) {
    budget.dropped++;
    return undefined;
  }
  budget.progress.cleanCount++;
  best.enclaves = scanLoopForEnclaves(best.candidate, best.stretches);
  if (routePath && best.enclaves.enclaves.length && !softDeadlineHit(budget.progress) && shouldBypassEnclave(best.enclaves)) {
    return bypassEnclave(best, bestSkeleton, ctx, routeLoop, routePath, budget);
  }
  return best;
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
    probe = await routePath([entry, exit], { ...ctx, id: `${ctx.id}-probe` });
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
    routed = await routeLoop(next, ctx);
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
  const center = { lat: area.lat, lng: area.lng };
  const bounds = area.bounds;
  return (
    len >= MIN_LENGTH_RADII * area.radiusM &&
    len <= MAX_LENGTH_RADII * area.radiusM &&
    maxDistanceFrom(center, c.points) >= 0.15 * area.radiusM &&
    !leavesUs(c) &&
    (!bounds || outsideBoxShare(c, bounds) <= MAX_OUTSIDE_BOX_SHARE)
  );
}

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
  });
  const progress: SearchProgress = { startedAt: Date.now(), cleanCount: 0 };
  const budget: RepairBudget = { calls: provider === 'tomtom' ? MAX_REPAIR_CALLS : OSRM_REPAIR_CALLS, dropped: 0, progress };
  const osmBudget: RepairBudget = { calls: OSRM_REPAIR_CALLS, dropped: 0, progress };
  const ctxFor = (p: LoopProvider, k: number) => ({ id: `${p === 'tomtom' ? 'tt' : 'osm'}-loop-${k}`, provider: p, req, departure, signal });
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

  const routeOsm = async (s: LatLng[], k: number, b: RepairBudget) => {
    const snapped = nearest ? await snapWaypoints(s, nearest, signal) : s;
    return routeWithRepair(snapped, ctxFor('osm', k), routeLoop, b);
  };

  let fellBack = 0;
  type Outcome = { loop?: RoutedLoop; error?: unknown };
  const one = async (s: LatLng[], k: number): Promise<Outcome> => {
    try {
      const loop =
        provider === 'osm'
          ? await routeOsm(s, k, budget)
          : await routeWithRepair(s, ctxFor('tomtom', k), routeLoop, budget, routePath);
      maybeKickElevation(loop);
      return { loop };
    } catch (err) {
      if (signal.aborted) return { error: err };
      if (provider === 'tomtom' && isNoRouteError(err)) return {}; // nothing to drive there: skipped, not failed
      console.warn(`[drives] ${ctxFor(provider, k).id} failed: ${describeRoutingError(err)}`);
      if (provider === 'tomtom' && isTomTomUnavailable(err)) {
        // Rate-limited or paused partway through: finish this loop on OpenStreetMap instead of losing it.
        try {
          const loop = await routeOsm(s, k, osmBudget);
          if (loop) fellBack++;
          maybeKickElevation(loop);
          return { loop };
        } catch (err2) {
          return { error: err2 };
        }
      }
      return { error: err };
    }
  };
  const outcomes = await mapLimit(skeletons, provider === 'tomtom' ? TOMTOM_CONCURRENCY : skeletons.length, one);

  const loops: RoutedLoop[] = [];
  let failed = 0;
  let firstError: unknown;
  for (const o of outcomes) {
    if (o.error !== undefined) {
      failed++;
      firstError ??= o.error;
    } else if (o.loop && o.loop.candidate.points.length >= 2) loops.push(o.loop);
  }
  return { loops, failed, detoured: budget.dropped + osmBudget.dropped, fellBack, firstError, elevationPromises };
}

/** Share of the route (by sampled length) more than BOX_PAD outside the drawn box. */
function outsideBoxShare(c: RouteCandidate, b: GeoBounds): number {
  const len = c.points.at(-1)?.distanceM ?? 0;
  if (len <= 0) return 0;
  let outside = 0;
  for (let i = 1; i < c.points.length; i++) {
    if (!inBounds(c.points[i], b, BOX_PAD)) outside += c.points[i].distanceM - c.points[i - 1].distanceM;
  }
  return outside / len;
}

export async function discoverDrives(req: ValidDriveRequest, signal: AbortSignal, deps: DiscoveryDeps = {}): Promise<DriveDiscoveryResponse> {
  const useTomTom = deps.useTomTom ?? Boolean(tomtomKey());
  if (useTomTom || deps.routeLoop) return discoverUncached(req, signal, deps, useTomTom);
  // OSRM-only searches are cacheable: same area, same answer for 30 min.
  const b = req.area.bounds;
  const box = b ? `|${[b.south, b.west, b.north, b.east].map((x) => x.toFixed(3)).join(',')}` : '';
  const key = `${req.area.lat.toFixed(3)},${req.area.lng.toFixed(3)}|${Math.round(req.area.radiusM / 100)}|${req.avoidUnpaved}|${req.avoidPopulated}|${discoveryStyle(req).exhilaration}${box}`;
  const edgeKey = `drives:v1:${hashString(key)}`;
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
    routed = await routeAll(provider, req, departure, signal, deps);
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
    await Promise.all(routed.elevationPromises);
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
    const share = l.enclaves?.share ?? 0;
    let ranked = analysis.character.funScore * (1 - Math.min(MAX_ENCLAVE_RANK_PENALTY, ENCLAVE_RANK_WEIGHT * share));
    analysis.character.populatedShare =
      Math.round(populatedShareOfRoute(l.candidate.points, { isPopulated }) * 1000) / 1000;
    if (req.avoidPopulated) {
      const lengthM = l.candidate.points.at(-1)?.distanceM ?? 0;
      const q = populatedShareOfRoute(l.candidate.points, { skipEndsM: Math.min(3000, 0.1 * lengthM), isPopulated });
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

/** Two loops on the same roads in a different order get "(2)" etc. so the cards are distinguishable. */
function uniquifyNames(drives: SpiritedDrive[]): void {
  const used = new Set<string>();
  for (const d of drives) {
    let name = d.name;
    for (let n = 2; used.has(name); n++) name = `${d.name} (${n})`;
    used.add(name);
    if (name !== d.name) {
      d.name = name;
      d.route.label = name;
    }
  }
}

