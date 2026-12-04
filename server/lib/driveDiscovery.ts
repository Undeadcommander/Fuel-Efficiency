/**
 * Spirited-drive discovery (WORKSTREAM D, server): finds fun loops around a center point.
 *
 * 1. Lay out loop skeletons around the center (center -> A -> B -> center, A and B at a fraction of the radius,
 *    spread over every compass direction).
 * 2. Route each loop: TomTom "thrilling" (hilly + winding, motorways avoided) when a key is configured, otherwise
 *    OpenStreetMap routing (OSRM), which only knows fastest roads, so it gets more skeletons to choose from.
 * 3. Add elevation, describe each loop's roads (RoadCharacter + highlights), drop broken/duplicate/unpaved loops,
 *    and return the best few by funScore. Ranking stays vehicle-independent; the client personalizes it.
 */
import { DRIVE_RADIUS_LIMITS_M, MAX_DRIVES_PER_SEARCH } from '../../src/shared/api';
import { destination, haversineM } from '../../src/shared/geo';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import type { DriveArea, DriveDiscoveryResponse, DrivingStyle, LatLng, RouteCandidate, SpiritedDrive, VehicleProfile } from '../../src/shared/types';
import { addElevation } from './elevation';
import { fetchOsrmRoutes, normalizeOsrmRoute } from './osrm';
import { analyzeCharacter, findHighlights } from './roadCharacter';
import {
  breakerRemainingS,
  hashString,
  labelFromShares,
  MinInterval,
  overlapFraction,
  roadShares,
  SharedInflight,
  TtlLru,
  UpstreamError,
  type RoadStretch,
} from './routingShared';
import { buildRouteQuery, calculateRoute, normalizeTomTomRoute, tomtomConfigured, tomtomKey } from './tomtom';

export interface ValidDriveRequest {
  area: DriveArea;
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  avoidUnpaved: boolean;
}

/** One routed loop before scoring. */
export interface RoutedLoop {
  candidate: RouteCandidate;
  stretches: RoadStretch[];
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
  addElevation?: typeof addElevation;
  now?: () => Date;
}

/** TomTom loops per search (each is one routing call from the shared daily budget). */
export const TOMTOM_LOOPS = 6;
/** OSRM only returns fastest routes, so try more skeletons and keep the twistiest. */
export const OSRM_LOOPS = 8;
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
/** Loops scoring below this are town or motorway runs, not spirited drives, and are not offered. */
export const MIN_FUN_SCORE = 12;
/** Out-and-back: the return half retraces this much of the outbound half. */
const OUT_AND_BACK_OVERLAP = 0.6;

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
 * a search offers longer and shorter drives. Skeleton points outside the US are pulled in toward the center;
 * a skeleton that still leaves the US is skipped. Deterministic for a given center.
 */
export function loopSkeletons(area: DriveArea, count: number): LatLng[][] {
  const center = { lat: area.lat, lng: area.lng };
  const base = Number.parseInt(hashString(`${area.lat.toFixed(3)},${area.lng.toFixed(3)}`), 36) % Math.round(360 / count);
  const out: LatLng[][] = [];
  for (let k = 0; k < count; k++) {
    const heading = base + (k * 360) / count;
    let reach = (k % 2 === 0 ? 0.6 : 0.4) * area.radiusM;
    for (let attempt = 0; attempt < 3; attempt++, reach /= 2) {
      const a = destination(center, heading - 30, reach);
      const b = destination(center, heading + 30, reach);
      if (isInUnitedStates(a) && isInUnitedStates(b)) {
        out.push([center, a, b, center]);
        break;
      }
    }
  }
  return out;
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

const defaultRouteLoop: LoopRouter = async (skeleton, { id, provider, req, departure, signal }) => {
  if (provider === 'tomtom') {
    const query = buildRouteQuery({ flavor: 'thrilling', style: discoveryStyle(req), vehicle: req.vehicle, includeConsumption: false });
    if (req.avoidUnpaved) query.append('avoid', 'unpavedRoads');
    const resp = await calculateRoute(skeleton, query, { signal });
    const route = resp.routes?.[0];
    if (!route) return undefined;
    const n = normalizeTomTomRoute(route, { id, flavor: 'thrilling', departure });
    return { candidate: n.candidate, stretches: n.stretches };
  }
  await osrmPace.wait(signal);
  const routes = await fetchOsrmRoutes(skeleton, { signal });
  const route = routes[0];
  if (!route) return undefined;
  const n = normalizeOsrmRoute(route, { id, flavor: 'thrilling', departure });
  return { candidate: n.candidate, stretches: n.stretches };
};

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

async function routeAll(
  provider: LoopProvider,
  req: ValidDriveRequest,
  departure: Date,
  signal: AbortSignal,
  routeLoop: LoopRouter,
): Promise<{ loops: RoutedLoop[]; failed: number; firstError?: unknown }> {
  const skeletons = loopSkeletons(req.area, provider === 'tomtom' ? TOMTOM_LOOPS : OSRM_LOOPS);
  const settled = await Promise.allSettled(
    skeletons.map((s, k) => routeLoop(s, { id: `${provider === 'tomtom' ? 'tt' : 'osm'}-loop-${k}`, provider, req, departure, signal })),
  );
  const loops: RoutedLoop[] = [];
  let failed = 0;
  let firstError: unknown;
  for (const s of settled) {
    if (s.status === 'fulfilled') {
      if (s.value && s.value.candidate.points.length >= 2) loops.push(s.value);
    } else {
      failed++;
      firstError ??= s.reason;
    }
  }
  return { loops, failed, firstError };
}

export async function discoverDrives(req: ValidDriveRequest, signal: AbortSignal, deps: DiscoveryDeps = {}): Promise<DriveDiscoveryResponse> {
  const useTomTom = deps.useTomTom ?? Boolean(tomtomKey());
  if (useTomTom || deps.routeLoop) return discoverUncached(req, signal, deps, useTomTom);
  // OSRM-only searches are cacheable: same area, same answer for 30 min.
  const key = `${req.area.lat.toFixed(3)},${req.area.lng.toFixed(3)}|${Math.round(req.area.radiusM / 100)}|${req.avoidUnpaved}|${discoveryStyle(req).exhilaration}`;
  const hit = osrmCache.get(key);
  if (hit) return { ...structuredClone(hit), area: req.area };
  const result = await osrmInflight.run(key, signal, (s) => discoverUncached(req, s, deps, false));
  // Degraded answers (no elevation) are not kept: the next search may get the full picture.
  if (result.drives.length && result.drives.every((d) => d.character.elevationKnown)) osrmCache.set(key, result);
  return { ...structuredClone(result), area: req.area };
}

async function discoverUncached(req: ValidDriveRequest, signal: AbortSignal, deps: DiscoveryDeps, useTomTom: boolean): Promise<DriveDiscoveryResponse> {
  const routeLoop = deps.routeLoop ?? defaultRouteLoop;
  const departure = deps.now?.() ?? new Date();
  const warnings = new Set<string>();
  let provider: LoopProvider = useTomTom ? 'tomtom' : 'osm';
  let routed = await routeAll(provider, req, departure, signal, routeLoop);

  if (provider === 'tomtom' && !routed.loops.length) {
    if (signal.aborted) throw routed.firstError ?? new UpstreamError('request was cancelled', 'drives');
    warnings.add("TomTom's twisty-road routing is unavailable right now, so these drives come from OpenStreetMap routing and may be less winding.");
    provider = 'osm';
    routed = await routeAll(provider, req, departure, signal, routeLoop);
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
  if (routed.failed && routed.loops.length) warnings.add('Some directions could not be routed; showing the drives that were found.');

  const center = { lat: req.area.lat, lng: req.area.lng };
  const sane = routed.loops.filter((l) => {
    const c = l.candidate;
    const len = c.points.at(-1)?.distanceM ?? 0;
    return (
      len >= MIN_LENGTH_RADII * req.area.radiusM &&
      len <= MAX_LENGTH_RADII * req.area.radiusM &&
      maxDistanceFrom(center, c.points) >= 0.15 * req.area.radiusM &&
      !leavesUs(c)
    );
  });

  if (sane.length) {
    const warn = await (deps.addElevation ?? addElevation)(
      sane.map((l) => l.candidate),
      { signal, deadlineMs: ELEVATION_DEADLINE_MS },
    );
    if (warn) warnings.add(warn);
  }

  let droppedUnpaved = 0;
  let droppedDull = 0;
  const scored: Array<SpiritedDrive> = [];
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

  scored.sort((a, b) => b.character.funScore - a.character.funScore);
  const kept: SpiritedDrive[] = [];
  for (const d of scored) {
    if (kept.length >= MAX_DRIVES_PER_SEARCH) break;
    const dup = kept.some(
      (k) => Math.max(overlapFraction(d.route.points, k.route.points), overlapFraction(k.route.points, d.route.points)) >= DUPLICATE_OVERLAP,
    );
    if (!dup) kept.push(d);
  }
  uniquifyNames(kept);

  if (!kept.length) {
    if (droppedDull) warnings.add('The loops found here stay on town streets or highways.');
    warnings.add('No good driving loops were found around this point. Try a bigger radius or move the center toward open country.');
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

