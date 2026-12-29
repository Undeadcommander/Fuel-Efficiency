/**
 * Routing (contract: src/shared/api.ts). Geocoding and map tiles live in
 * server/routes/geocode.ts and server/routes/tiles.ts and are mounted here.
 *
 *   POST /api/routes                      RouteRequest -> RouteResponse
 *   GET  /api/geocode/search?q=&lat=&lng= -> GeocodeResult[] (US only, geocode.ts)
 *   GET  /api/geocode/reverse?lat=&lng=   -> ReverseGeocodeResult (geocode.ts)
 *   GET  /api/tiles/:layer/:z/:x/:y.png   -> image/png (tiles.ts)
 *
 * Provider chain for routes: TomTom (live/predicted traffic, eco/fastest/
 * thrilling) -> public OSRM + simulated traffic -> synthetic straight-line
 * estimates. Every fallback adds a plain-English warning; the endpoint never
 * crashes. Every provider gets its elevation from server/lib/elevation.ts.
 */
import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { compactRouteCandidate, compactRouteResponse, expandRouteCandidate, type WireRouteCandidate } from '../../src/shared/compactRoute';
import { downsamplePath, pathLengthM } from '../../src/shared/path';
import type { ExportStopsResponseBody } from '../../src/shared/api';
import { makeSyntheticRoute } from '../../src/shared/fixtures/routes';
import { haversineM, withCumulativeDistance } from '../../src/shared/geo';
import { refineExportStops } from '../../src/shared/mapLinks';
import { DEFAULT_STYLE } from '../../src/shared/style';
import type {
  DrivingStyle,
  LatLng,
  RouteCandidate,
  RouteFlavor,
  RouteRequest,
  RouteResponse,
  TrafficSource,
  VehicleProfile,
} from '../../src/shared/types';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import { addElevation } from '../lib/elevation';
import { edgeCacheGetJson, edgeCachePutJson } from '../lib/edgeCache';
import { exportRouteFromBody, osrmStopsRouter } from '../lib/exportCheck';
import { applySignalEstimates } from '../lib/signalEstimates';
import {
  addTrafficControls,
  controlOsmFeatures,
  controlTurnOnRedSources,
  TRAFFIC_CONTROLS_PARTIAL_WARNING,
  TRAFFIC_CONTROLS_WARNING,
} from '../lib/trafficControls';
import { fetchOsrmRoutes, followPathWithOsrm, isOsrmNoRoute, normalizeOsrmRoute, snapToNearestRoad, type NormalizedOsrm } from '../lib/osrm';
import { fetchValhallaRoutes, normalizeValhallaRoute, valhallaConfigured } from '../lib/valhalla';
import {
  curviness,
  dedupeRoutes,
  breakerRemainingS,
  labelFromShares,
  roadShares,
  roughFuelUse,
  SharedInflight,
  TtlLru,
  uniquifyLabels,
  UpstreamError,
  type RoadStretch,
} from '../lib/routingShared';
import { simulateTraffic } from '../lib/simulatedTraffic';
import {
  buildRouteQuery,
  calculateRoute,
  normalizeTomTomRoute,
  thrillLevel,
  tomtomConfigured,
  tomtomDateTime,
  tomtomKey,
  type TomTomRouteResponse,
} from '../lib/tomtom';
import { currentUsageUser } from '../lib/tomtomUsage';
import { geocodeRouter } from './geocode';
import { clientAbort, fmt, parseLatLng, sendError } from './http';
import { tilesRouter } from './tiles';

export { parseLatLng };

export const routingRouter = Router();

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface ValidRouteRequest {
  waypoints: LatLng[];
  departAt?: string;
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  fixedPath?: LatLng[];
  /** Optional subset of flavors to fetch (e.g. ['thrilling'] on a style upgrade). */
  flavors?: RouteFlavor[];
  /** Notes produced while validating (e.g. a past departure time). */
  notes: string[];
}

type Validation = { ok: true; value: ValidRouteRequest } | { ok: false; status: number; code: string; error: string };

const MAX_WAYPOINTS = 25;
const MAX_FIXED_POINTS = 20_000;
/**
 * Phase-2 enrichment takes provider routes back as routed (never thinned): a coast-to-coast trip has well over
 * MAX_FIXED_POINTS points. The 4 MB JSON body limit (~500k compact points) is the real bound; this only stops abuse.
 */
const MAX_ENRICH_POINTS = 250_000;
/** Imported paths are simplified once, here, so later steps (and the cache key) work on a small array. */
const FIXED_PATH_WORKING_POINTS = 5_000;

export function validateRouteRequest(body: unknown, now = new Date()): Validation {
  if (!body || typeof body !== 'object') return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Send a JSON route request.' };
  const b = body as Partial<RouteRequest>;
  if (!Array.isArray(b.waypoints) || b.waypoints.length < 2) {
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Add a start and a destination (at least two points).' };
  }
  if (b.waypoints.length > MAX_WAYPOINTS) {
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: `Use at most ${MAX_WAYPOINTS} stops.` };
  }
  const waypoints: LatLng[] = [];
  for (const [i, w] of b.waypoints.entries()) {
    const p = parseLatLng(w);
    if (!p) return { ok: false, status: 400, code: 'BAD_REQUEST', error: `Point ${i + 1} needs numeric latitude and longitude.` };
    waypoints.push(p);
  }
  if (!b.fixedPath && waypoints.every((p) => haversineM(p, waypoints[0]) < 30)) {
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'The start and destination are the same place. Pick a different destination.' };
  }
  const outsideIdx = waypoints.findIndex((p) => !isInUnitedStates(p));
  if (outsideIdx >= 0) {
    const which = outsideIdx === 0 ? 'The start' : outsideIdx === waypoints.length - 1 ? 'The destination' : `Stop ${outsideIdx}`;
    return {
      ok: false,
      status: 400,
      code: 'OUTSIDE_US',
      error: `${which} (${fmt(waypoints[outsideIdx])}) is outside the United States. Route planning works only inside the US.`,
    };
  }

  let fixedPath: LatLng[] | undefined;
  if (b.fixedPath !== undefined && b.fixedPath !== null) {
    if (!Array.isArray(b.fixedPath) || b.fixedPath.length < 2) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'An imported route needs at least two points.' };
    }
    if (b.fixedPath.length > MAX_FIXED_POINTS) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'The imported route has too many points. Simplify it and try again.' };
    }
    fixedPath = [];
    for (const w of b.fixedPath) {
      const p = parseLatLng(w);
      if (p) fixedPath.push(p);
    }
    if (fixedPath.length < 2) return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'The imported route has no valid points.' };
    if (fixedPath.length > FIXED_PATH_WORKING_POINTS) fixedPath = downsamplePath(fixedPath, FIXED_PATH_WORKING_POINTS);
    const bad = fixedPath.find((p) => !isInUnitedStates(p));
    if (bad) {
      return {
        ok: false,
        status: 400,
        code: 'OUTSIDE_US',
        error: `Part of the imported route (${fmt(bad)}) is outside the United States. Route planning works only inside the US.`,
      };
    }
  }

  const notes: string[] = [];
  let departAt: string | undefined;
  if (b.departAt) {
    const t = new Date(b.departAt);
    if (Number.isNaN(t.getTime())) return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'The departure time is not a valid date.' };
    if (t.getTime() < now.getTime() - 5 * 60_000) {
      notes.push('The departure time is in the past, so the plan uses current traffic instead.');
    } else if (t.getTime() > now.getTime() + 2 * 60_000) {
      if (t.getTime() > now.getTime() + 365 * 24 * 3600_000) {
        return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Pick a departure time within the next year.' };
      }
      departAt = t.toISOString();
    }
  }

  const style = isStyle(b.style) ? b.style : DEFAULT_STYLE;
  let vehicle: VehicleProfile | undefined;
  if (b.vehicle !== undefined && b.vehicle !== null) {
    const problem = vehicleProblem(b.vehicle);
    if (problem) return { ok: false, status: 400, code: 'BAD_REQUEST', error: `Vehicle data is invalid (${problem}). Pick your car again.` };
    vehicle = b.vehicle as VehicleProfile;
  }
  let flavors: RouteFlavor[] | undefined;
  if (Array.isArray(b.flavors) && b.flavors.length > 0) {
    const allowed = new Set<RouteFlavor>(['eco', 'fastest', 'thrilling', 'shortest', 'fixed']);
    const valid = [...new Set(b.flavors.filter((f): f is RouteFlavor => typeof f === 'string' && allowed.has(f as RouteFlavor)))];
    if (valid.length > 0) flavors = valid;
  }
  return { ok: true, value: { waypoints, departAt, vehicle, style, fixedPath, ...(flavors ? { flavors } : {}), notes } };
}

const inRange = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;

/** Checks the fields the server forwards to TomTom's consumption model. Returns a short reason or undefined. */
export function vehicleProblem(v: unknown): string | undefined {
  if (!v || typeof v !== 'object') return 'not an object';
  const o = v as Partial<VehicleProfile>;
  if (typeof o.id !== 'string' || o.id.length > 200) return 'id';
  if (!inRange(o.massKg, 300, 12_000)) return 'mass';
  if (!inRange(o.drivetrainEfficiency, 0.05, 1)) return 'drivetrain efficiency';
  if (!o.fuel || typeof o.fuel !== 'object' || !['L', 'kWh', 'kg'].includes(o.fuel.unit) || !inRange(o.fuel.energyMjPerUnit, 0.1, 200)) return 'fuel';
  const curve = o.constantSpeedConsumption;
  if (!Array.isArray(curve) || curve.length < 2 || curve.length > 40) return 'consumption curve';
  for (const p of curve) {
    if (!p || typeof p !== 'object' || !inRange(p.speedKmh, 1, 300) || !inRange(p.per100km, 0.01, 500)) return 'consumption curve';
  }
  return undefined;
}

function isStyle(s: unknown): s is DrivingStyle {
  const o = s as DrivingStyle | undefined;
  return Boolean(o && typeof o.exhilaration === 'number' && o.preferences && typeof o.preferences === 'object');
}

// ---------------------------------------------------------------------------
// Route planning
// ---------------------------------------------------------------------------

class NoRouteError extends Error {}

/**
 * In-memory size of a cached response, calibrated with Node 24 heap snapshots
 * (--expose-gc, heapUsed): a RoutePoint with elevation costs ~128 B including
 * its array slot, section/maneuver/control objects ~200-250 B. The old
 * estimate (96 B per point) was low, and the dedupe grids that a module-level
 * WeakMap used to keep alive with each cached response (~250 B per point) are
 * now scoped to one request (routingShared.dedupeRoutes).
 */
export const approxResponseBytes = (r: RouteResponse) =>
  4_096 +
  r.warnings.reduce((s, w) => s + 64 + w.length * 2, 0) +
  r.candidates.reduce(
    (s, c) =>
      s +
      1_024 +
      c.points.length * 150 +
      (c.maneuvers.length + c.traffic.length + c.speedLimits.length + c.roadSections.length) * 240 +
      (c.trafficControls?.length ?? 0) * 360,
    0,
  );
/**
 * Memory budget for one 128 MB Worker isolate: route responses 16 MB (OpenStreetMap-only answers; TomTom results
 * are never cached), Overpass chunks 12 MB (trafficControls/corridor.ts), elevation samples (elevation.ts).
 */
const ROUTE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const routeCache = new TtlLru<RouteResponse>(100, 60_000, ROUTE_CACHE_MAX_BYTES, approxResponseBytes);
const routeInflight = new SharedInflight<RouteResponse>();
/** Same-user in-flight deduplication for TomTom requests (keyed by anonymous user id, never shared across users). */
const tomtomUserInflight = new SharedInflight<RouteResponse>();
/** Vehicle consumption-model hashes TomTom rejected with HTTP 400: avoids repeated serial 400 retries across calls. */
const rejectedConsumption = new TtlLru<true>(128, 30 * 60_000);
/** Responses with partial/missing elevation or traffic controls: cached only briefly so a retry can fill them in. */
const partialResponse = new WeakSet<RouteResponse>();

/** Test hook: clears in-memory route, export-stops, and consumption-rejection caches. */
export function resetRoutingCaches(): void {
  routeCache.clear();
  exportStopsCache.clear();
  rejectedConsumption.clear();
}
const sha1 = (s: string) => createHash('sha1').update(s).digest('base64url');

const wantsCompact = (req: Request): boolean => req.query.compact === '1' || req.header('x-compact-points') === '1';

function vehicleHash(v: VehicleProfile | undefined): string | undefined {
  if (!v) return undefined;
  return sha1(
    JSON.stringify([
      v.id,
      v.fuel.kind,
      v.fuel.unit,
      v.fuel.energyMjPerUnit,
      v.massKg,
      v.drivetrainEfficiency,
      v.regenCapable,
      v.constantSpeedConsumption,
    ]),
  );
}

function routeCacheKey(r: ValidRouteRequest, skipEnrich = false): string {
  return JSON.stringify({
    w: r.waypoints.map((p) => [p.lat.toFixed(5), p.lng.toFixed(5)]),
    f: r.fixedPath ? sha1(r.fixedPath.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(';')) : undefined,
    d: r.departAt ?? 'now',
    v: vehicleHash(r.vehicle),
    h: r.style.preferences.avoidHighways,
    t: r.style.preferences.avoidTolls,
    x: thrillLevel(r.style),
    fl: r.flavors,
    e: skipEnrich ? 0 : 1,
    k: Boolean(tomtomKey()),
  });
}

/**
 * True when a route spends a long continuous stretch (default 50 km) outside the bundled US boundary.
 * The boundary is simplified and land-only, so bridges and causeways over bays and lakes (up to ~38 km,
 * e.g. Lake Pontchartrain) and roads hugging the border read as "outside" for short stretches; a real
 * detour through Canada or Mexico is far longer. TomTom is also asked to avoid border crossings.
 */
export function leavesUnitedStates(c: RouteCandidate, minOutsideM = 50_000): boolean {
  let next = 0;
  let outsideSince: number | undefined;
  for (const p of c.points) {
    if (p.distanceM < next) continue;
    next = p.distanceM + 1_000;
    if (isInUnitedStates(p)) outsideSince = undefined;
    else {
      outsideSince ??= p.distanceM;
      if (p.distanceM - outsideSince >= minOutsideM) return true;
    }
  }
  return false;
}

const FLAVOR_PRIORITY: Record<RouteFlavor, number> = { fixed: 0, eco: 1, fastest: 2, thrilling: 3, shortest: 4 };

interface Built {
  candidate: RouteCandidate;
  stretches: RoadStretch[];
  estimatedLimitM: number;
  synthetic?: boolean;
}

function straightLineM(points: LatLng[]): number {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += haversineM(points[i - 1], points[i]);
  return d;
}

function isNoRoute(err: unknown): boolean {
  return (
    err instanceof UpstreamError &&
    err.status === 400 &&
    /MAP_MATCHING_FAILURE|NO_ROUTE_FOUND|CANNOT_RESTORE_BASEROUTE/i.test(`${err.providerCode} ${err.providerMessage}`)
  );
}

/** One TomTom calculateRoute call; retries without the consumption model if TomTom rejects it. */
async function tomtomCall(
  locations: LatLng[],
  base: Omit<Parameters<typeof buildRouteQuery>[0], 'includeConsumption'>,
  opts: { supportingPoints?: LatLng[]; signal?: AbortSignal },
  warnings: Set<string>,
): Promise<TomTomRouteResponse> {
  const vHash = vehicleHash(base.vehicle);
  const alreadyRejected = Boolean(vHash && rejectedConsumption.get(vHash));
  const withModel = Boolean(base.vehicle) && !alreadyRejected;
  if (alreadyRejected) {
    warnings.add("TomTom didn't accept this car's consumption model, so its own fuel estimate is omitted.");
  }
  try {
    return await calculateRoute(locations, buildRouteQuery({ ...base, includeConsumption: withModel }), opts);
  } catch (err) {
    if (isNoRoute(err)) throw err;
    if (withModel && err instanceof UpstreamError && err.status === 400) {
      if (vHash) rejectedConsumption.set(vHash, true);
      warnings.add("TomTom didn't accept this car's consumption model, so its own fuel estimate is omitted.");
      return calculateRoute(locations, buildRouteQuery({ ...base, includeConsumption: false }), opts);
    }
    throw err;
  }
}

async function planWithTomTom(
  r: ValidRouteRequest,
  departure: Date,
  signal: AbortSignal,
  warnings: Set<string>,
  onCandidate?: (c: RouteCandidate) => void,
): Promise<Built[]> {
  const departAt = r.departAt ? tomtomDateTime(r.departAt) : undefined;
  const common = { style: r.style, vehicle: r.vehicle, departAt };

  if (r.fixedPath) {
    const supporting = downsamplePath(r.fixedPath, 1500);
    const locations = [supporting[0], supporting[supporting.length - 1]];
    const resp = await tomtomCall(locations, { ...common, flavor: 'fixed' }, { supportingPoints: supporting, signal }, warnings);
    const route = resp.routes?.[0];
    if (!route) throw new NoRouteError('TomTom could not follow the imported route.');
    const n = normalizeTomTomRoute(route, { id: 'tt-fixed', flavor: 'fixed', departure });
    n.candidate.label = fixedLabel(n);
    onCandidate?.(n.candidate);
    return [n];
  }

  // Each job is one TomTom call (the free tier is a per-day budget of calls, not plans). The thrilling call is made
  // only for styles that can pick it (thrillLevel 'off' = Hypermiler/Eco without "prefer twisty roads"), and only
  // when the trip fits TomTom's 900 km thrilling limit: 2 calls per plan for most users, 3 for fun-leaning styles.
  // `fastest` (with alternatives on 2-point trips) is dispatched first; the pacer sends the rest right behind it.
  const wantFlavor = (f: RouteFlavor) => !r.flavors || r.flavors.includes(f);
  const jobs: Array<{ flavor: RouteFlavor; maxAlternatives?: number }> = [];
  if (wantFlavor('fastest')) jobs.push({ flavor: 'fastest', maxAlternatives: r.waypoints.length === 2 ? 2 : undefined });
  if (wantFlavor('eco')) jobs.push({ flavor: 'eco' });
  if (wantFlavor('thrilling') && thrillLevel(r.style) !== 'off' && straightLineM(r.waypoints) < 650_000) {
    jobs.push({ flavor: 'thrilling' });
  }
  if (!jobs.length) jobs.push({ flavor: 'fastest', maxAlternatives: r.waypoints.length === 2 ? 2 : undefined });

  const builtByJob: Array<Built[] | undefined> = new Array(jobs.length);
  const settled = await Promise.allSettled(
    jobs.map(async (j, idx) => {
      const resp = await tomtomCall(r.waypoints, { ...common, flavor: j.flavor, maxAlternatives: j.maxAlternatives }, { signal }, warnings);
      const items = (resp.routes ?? []).map((route, k) =>
        normalizeTomTomRoute(route, { id: k ? `tt-${j.flavor}-alt${k}` : `tt-${j.flavor}`, flavor: j.flavor, departure }),
      );
      builtByJob[idx] = items;
      // Pipeline enrichment: notify caller as soon as each TomTom call settles rather than waiting for the slowest call.
      if (onCandidate && !signal.aborted) {
        for (const item of items) onCandidate(item.candidate);
      }
      return resp;
    }),
  );
  const built: Built[] = [];
  for (const items of builtByJob) if (items) built.push(...items);
  if (!built.length) {
    const first = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected')?.reason;
    if (isNoRoute(first)) throw new NoRouteError(noRouteMessage(first));
    throw first instanceof Error ? first : new Error('TomTom returned no routes');
  }
  const failed = settled.filter((s) => s.status === 'rejected').length;
  if (failed) warnings.add(`${failed === 1 ? 'One route option' : 'Some route options'} could not be loaded from TomTom; showing the rest.`);
  // Primary routes first so de-duplication keeps eco/fastest/thrilling over alternatives.
  built.sort((a, b) => {
    const alt = Number(a.candidate.id.includes('-alt')) - Number(b.candidate.id.includes('-alt'));
    return alt || FLAVOR_PRIORITY[a.candidate.flavor] - FLAVOR_PRIORITY[b.candidate.flavor];
  });
  return built;
}

function noRouteMessage(err: unknown): string {
  const msg = err instanceof UpstreamError ? err.providerMessage : undefined;
  if (msg && /origin/i.test(msg)) return 'The start is not near a drivable road. Move it onto a street and try again.';
  if (msg && /destination/i.test(msg)) return 'The destination is not near a drivable road. Move it onto a street and try again.';
  if (msg && /waypoint/i.test(msg)) return 'One of the stops is not near a drivable road. Move it onto a street and try again.';
  return 'No drivable route connects these points inside the United States (routes never cross into Canada or Mexico). Check that each point is on or near a road.';
}

function fixedLabel(n: { candidate: RouteCandidate; stretches: RoadStretch[] }): string {
  const via = labelFromShares(roadShares(n.stretches, n.candidate.points), n.candidate.lengthM, '');
  return via ? `Your route (${via.replace(/^Via /, 'via ')})` : 'Your imported route';
}

function applySimulated(b: Built, departure: Date): void {
  const c = b.candidate;
  const roadNameAt = (d: number) => {
    const s = b.stretches.find((x) => d >= x.startDistanceM && d < x.endDistanceM);
    return s?.ref?.split(/[;,]/)[0]?.trim() || s?.name || undefined;
  };
  const sim = simulateTraffic(c, departure, roadNameAt);
  c.traffic = sim.sections;
  c.trafficDelayS = sim.delayS;
  c.travelTimeS = c.noTrafficTravelTimeS + sim.delayS;
  c.departureTime = departure.toISOString();
  c.arrivalTime = new Date(departure.getTime() + c.travelTimeS * 1000).toISOString();
}

async function planWithOsrm(r: ValidRouteRequest, departure: Date, signal: AbortSignal, warnings: Set<string>): Promise<Built[]> {
  if (r.fixedPath) {
    const route = await followPathWithOsrm(downsamplePath(r.fixedPath, 4000), signal);
    if (!route) {
      warnings.add("Couldn't match your imported route to OpenStreetMap roads, so the plan uses the path as drawn with estimated speed limits.");
      const b = syntheticFromPath(r.fixedPath, 'fixed', 'Your imported route', departure);
      applySimulated(b, departure);
      return [b];
    }
    const n = normalizeOsrmRoute(route, { id: 'osm-fixed', flavor: 'fixed', departure });
    n.candidate.label = fixedLabel(n);
    applySimulated(n, departure);
    return [n];
  }

  const alternatives = r.waypoints.length === 2 ? 2 : undefined;
  if (valhallaConfigured()) {
    try {
      const trips = await fetchValhallaRoutes(r.waypoints, {
        avoidHighways: r.style.preferences.avoidHighways,
        avoidTolls: r.style.preferences.avoidTolls,
        alternatives,
        signal,
      });
      const builtValhalla: Built[] = trips.map((trip, i) => normalizeValhallaRoute(trip, { id: `valhalla-${i}`, flavor: 'fastest', departure }));
      for (const b of builtValhalla) applySimulated(b, departure);
      assignFallbackFlavors(
        builtValhalla.map((b) => b.candidate),
        r,
      );
      if (
        (r.style.preferences.avoidHighways && trips.some((t) => t.summary?.has_highway)) ||
        (r.style.preferences.avoidTolls && trips.some((t) => t.summary?.has_toll))
      ) {
        const used = [
          r.style.preferences.avoidHighways && trips.some((t) => t.summary?.has_highway) && 'highways',
          r.style.preferences.avoidTolls && trips.some((t) => t.summary?.has_toll) && 'tolls',
        ].filter(Boolean);
        warnings.add(`No full alternative was found without ${used.join(' or ')}; some routes may still use them.`);
      }
      builtValhalla.sort((a, b) => FLAVOR_PRIORITY[a.candidate.flavor] - FLAVOR_PRIORITY[b.candidate.flavor]);
      return builtValhalla;
    } catch (err) {
      if (signal.aborted) throw err;
      // Valhalla unavailable: fall back transparently to public OSRM below.
    }
  }
  let routes: Awaited<ReturnType<typeof fetchOsrmRoutes>>;
  try {
    routes = await fetchOsrmRoutes(r.waypoints, { alternatives, signal });
  } catch (err) {
    if (signal.aborted || !isOsrmNoRoute(err)) throw err;
    // A start or end away from drivable roads (an island in a park, a lake): route between the nearest roads instead
    // of falling back to a straight line, so the real roads still get speed limits, stop signs and lights.
    const ends = [0, r.waypoints.length - 1];
    const snapped = [...r.waypoints];
    for (const [i, p] of await Promise.all(ends.map(async (i) => [i, await snapToNearestRoad(r.waypoints[i], { signal })] as const))) {
      // Too far, or across a border (the original point passed the US check): keep that end as it was.
      if (p && isInUnitedStates(p)) snapped[i] = p;
    }
    // Nothing moved: retrying the same request can't help, so keep the honest straight-line fallback.
    if (ends.every((i) => snapped[i] === r.waypoints[i])) throw err;
    routes = await fetchOsrmRoutes(snapped, { alternatives, signal });
    warnings.add('Your start or destination is away from drivable roads, so the route begins or ends at the nearest road.');
  }
  const built: NormalizedOsrm[] = routes.map((route, i) => normalizeOsrmRoute(route, { id: `osm-${i}`, flavor: 'fastest', departure }));
  for (const b of built) applySimulated(b, departure);
  assignFallbackFlavors(
    built.map((b) => b.candidate),
    r,
  );
  if (r.style.preferences.avoidHighways || r.style.preferences.avoidTolls) {
    warnings.add(
      `Avoiding ${[r.style.preferences.avoidHighways && 'highways', r.style.preferences.avoidTolls && 'tolls'].filter(Boolean).join(' and ')} needs live TomTom routing; these OpenStreetMap routes may still use them.`,
    );
  }
  built.sort((a, b) => FLAVOR_PRIORITY[a.candidate.flavor] - FLAVOR_PRIORITY[b.candidate.flavor]);
  return built;
}

/** Names fallback candidates: quickest = fastest, lowest rough fuel use = eco, curviest (for fun styles) = thrilling. */
export function assignFallbackFlavors(cands: RouteCandidate[], r: Pick<ValidRouteRequest, 'vehicle' | 'style'>): void {
  if (!cands.length) return;
  const fastest = cands.reduce((a, b) => (b.travelTimeS < a.travelTimeS ? b : a));
  for (const c of cands) c.flavor = c === fastest ? 'fastest' : 'shortest';
  const rest = cands.filter((c) => c !== fastest);
  if (!rest.length) return;
  const fuel = new Map(cands.map((c) => [c, roughFuelUse(c, r.vehicle)]));
  const eco = rest.reduce((a, b) => (fuel.get(b)! < fuel.get(a)! ? b : a));
  if (fuel.get(eco)! < fuel.get(fastest)! * 0.995) eco.flavor = 'eco';
  const others = rest.filter((c) => c.flavor !== 'eco');
  if (others.length) {
    const curvy = others.reduce((a, b) => (curviness(b.points) > curviness(a.points) ? b : a));
    if (curviness(curvy.points) > curviness(fastest.points) * 1.15) curvy.flavor = 'thrilling';
  }
  for (const c of cands) {
    if (c.flavor === 'shortest' && c.lengthM >= fastest.lengthM) c.flavor = curviness(c.points) > curviness(fastest.points) ? 'thrilling' : 'eco';
  }
}

/** Straight-ish synthetic route through anchors (last-resort fallback, or a GPX path with no road match). */
function syntheticFromPath(anchors: LatLng[], flavor: RouteFlavor, label: string, departure: Date, stopAt: number[] = []): Built {
  const thin = anchors.length > 400 ? downsamplePath(anchors, 400) : anchors;
  const total = pathLengthM(thin);
  const edge = Math.min(1500, total * 0.15);
  const urbanOnly = total < 5000;
  const spec = {
    id: `syn-${flavor}`,
    flavor,
    label,
    anchors: thin,
    hills: [],
    baseElevationM: 0,
    speedLimitsMph: urbanOnly
      ? [{ untilM: Infinity, mph: 35 }]
      : [
          { untilM: edge, mph: 35 },
          { untilM: total - edge, mph: 65 },
          { untilM: Infinity, mph: 35 },
        ],
    roads: urbanOnly
      ? [{ untilM: Infinity, kind: 'urban' as const }]
      : [
          { untilM: edge, kind: 'urban' as const },
          { untilM: total - edge, kind: 'motorway' as const },
          { untilM: Infinity, kind: 'urban' as const },
        ],
    traffic: [],
    maneuvers: [
      { distanceM: 0, type: 'depart' as const, likelyStop: false, instruction: 'Depart' },
      ...(urbanOnly ? [] : [{ distanceM: edge, type: 'merge' as const, likelyStop: false, instruction: 'Merge onto the highway' }]),
      ...stopAt.map((d, i) => ({ distanceM: d, type: 'waypoint' as const, likelyStop: true, instruction: `Arrive at stop ${i + 1}` })),
      ...(urbanOnly ? [] : [{ distanceM: total - edge, type: 'exit' as const, likelyStop: false, instruction: 'Take the exit' }]),
      { distanceM: Infinity, type: 'arrive' as const, likelyStop: true, instruction: 'Arrive at your destination' },
    ].sort((a, b) => a.distanceM - b.distanceM),
    spacingM: 250,
  };
  const candidate = makeSyntheticRoute(spec, departure);
  // makeSyntheticRoute stamps a flat elevation; drop it so real elevation (or none) is used.
  for (const p of candidate.points) delete p.elevationM;
  candidate.lengthM = candidate.points.at(-1)?.distanceM ?? candidate.lengthM;
  return { candidate, stretches: [], estimatedLimitM: candidate.lengthM, synthetic: true };
}

export async function planRoutes(
  r: ValidRouteRequest,
  signal: AbortSignal,
  opts: {
    skipEnrich?: boolean;
    /** Streams each TomTom candidate the moment its call settles (before dedupe/labels/enrichment); provisional. */
    onCandidate?: (c: RouteCandidate) => void;
  } = {},
): Promise<RouteResponse> {
  const warnings = new Set<string>(r.notes);
  const departure = r.departAt ? new Date(r.departAt) : new Date();
  let built: Built[] | undefined;
  let trafficSource: TrafficSource = 'simulated';
  // Pipeline: pre-warm elevation as early TomTom candidates settle so the slowest TomTom call overlaps elevation I/O.
  const prewarmElev: Array<Promise<unknown>> = [];
  const onTomTomCandidate =
    opts.skipEnrich && !opts.onCandidate
      ? undefined
      : (c: RouteCandidate) => {
          if (!opts.skipEnrich && c.points.length >= 2) {
            prewarmElev.push(addElevation([c], { signal }).catch(() => undefined));
          }
          // A route that leaves the US may be dropped later; never show it early.
          if (opts.onCandidate && c.points.length >= 2 && !leavesUnitedStates(c)) {
            try {
              opts.onCandidate(c);
            } catch {
              // Streaming is an enhancement; never fail planning because a write failed.
            }
          }
        };

  if (tomtomKey()) {
    try {
      built = await planWithTomTom(r, departure, signal, warnings, onTomTomCandidate);
      trafficSource = r.departAt ? 'tomtom-predicted' : 'tomtom-live';
    } catch (err) {
      if (err instanceof NoRouteError) throw err;
      if (isNoRoute(err)) throw new NoRouteError(noRouteMessage(err));
      if (signal.aborted) throw err;
      const why =
        err instanceof UpstreamError && err.status === 403
          ? 'the API key was rejected'
          : err instanceof UpstreamError && err.status === 429
            ? 'its rate limit or daily quota was reached'
            : 'it did not respond';
      warnings.add(`Live traffic from TomTom is unavailable right now (${why}). Showing OpenStreetMap routes with simulated traffic.`);
    }
  } else if (tomtomConfigured()) {
    const mins = Math.max(1, Math.round(breakerRemainingS('tomtom') / 60));
    warnings.add(
      `Live traffic is paused for about ${mins} min because TomTom refused recent requests (quota or key). Showing OpenStreetMap routes with simulated traffic.`,
    );
  } else {
    warnings.add(
      'Live traffic is off because no TomTom API key is configured. Routes come from OpenStreetMap (OSRM) and traffic is simulated from the time of day.',
    );
  }

  if (!built) {
    try {
      built = await planWithOsrm(r, departure, signal, warnings);
    } catch (err) {
      if (signal.aborted) throw err;
      warnings.add('Road routing services are unreachable, so this is a rough straight-line estimate, not real roads. Try again in a minute.');
      const anchors = r.fixedPath ?? r.waypoints;
      const stopAt: number[] = [];
      if (!r.fixedPath) {
        const pts = withCumulativeDistance(r.waypoints);
        for (let i = 1; i < pts.length - 1; i++) stopAt.push(pts[i].distanceM);
      }
      const b = syntheticFromPath(anchors, r.fixedPath ? 'fixed' : 'fastest', r.fixedPath ? 'Your imported route (estimate)' : 'Direct estimate', departure, stopAt);
      applySimulated(b, departure);
      built = [b];
    }
    trafficSource = 'simulated';
  }

  // De-duplicate near-identical geometries, then make labels unique.
  // US-only safety net: TomTom is asked to avoid border crossings, fallbacks (OSRM) can't be.
  // TomTom treats avoid=borderCrossings as a preference: when no US-only road exists (e.g. Seattle -> Anchorage) it still crosses.
  const crossing = new Set(built.filter((b) => leavesUnitedStates(b.candidate)).map((b) => b.candidate));
  if (crossing.size && crossing.size < built.length) {
    built = built.filter((b) => !crossing.has(b.candidate));
    warnings.add(`Skipped ${crossing.size === 1 ? 'a route option that leaves' : `${crossing.size} route options that leave`} the United States.`);
  } else if (crossing.size) {
    warnings.add('The only road route found leaves the United States (for example through Canada). Traffic and coaching outside the US may be less accurate.');
  }
  const kept = dedupeRoutes(built.map((b) => b.candidate));
  const keptBuilt = built.filter((b) => kept.includes(b.candidate));
  const labels = uniquifyLabels(
    keptBuilt.map((b) => ({ label: b.candidate.label, shares: roadShares(b.stretches, b.candidate.points) })),
  );
  keptBuilt.forEach((b, i) => (b.candidate.label = labels[i]));

  const estimated = keptBuilt.reduce((s, b) => s + b.estimatedLimitM, 0);
  const total = keptBuilt.reduce((s, b) => s + b.candidate.lengthM, 0);
  if (total > 0 && estimated / total > 0.15) {
    warnings.add(
      trafficSource === 'simulated'
        ? 'Speed limits are estimated from OpenStreetMap road data; always follow the posted signs.'
        : 'Some speed limits are unknown and were set conservatively; always follow the posted signs.',
    );
  }

  const realRoutes = keptBuilt.filter((b) => !b.synthetic).map((b) => b.candidate);
  let elevationWarning: string | undefined;
  let controlsWarning: string | undefined;
  if (!opts.skipEnrich) {
    if (prewarmElev.length) await Promise.allSettled(prewarmElev);
    // Traffic controls get a ~6 s soft budget, stretched to elevation's (up to 8 s) only while elevation is still running.
    const elevationDone = addElevation(kept, { signal });
    [elevationWarning, controlsWarning] = await Promise.all([
      elevationDone,
      realRoutes.length ? addTrafficControlsSafely(realRoutes, signal, elevationDone, 400) : Promise.resolve(undefined),
    ]);
    if (signal.aborted) throw new UpstreamError('route planning was cancelled', 'routes');
    if (elevationWarning) warnings.add(elevationWarning);
    if (controlsWarning) warnings.add(controlsWarning);

    for (const c of realRoutes) {
      try {
        applySignalEstimates(c, {
          departAt: r.departAt,
          now: departure,
          featuresByControl: controlOsmFeatures,
          turnOnRedSourceByControl: controlTurnOnRedSources,
        });
      } catch {
        // Signal estimates are an enhancement: never let estimation fail a route request.
      }
    }
  }

  const response: RouteResponse = { candidates: kept, fetchedAt: new Date().toISOString(), trafficSource, warnings: [...warnings] };
  if (elevationWarning || controlsWarning) partialResponse.add(response);
  return response;
}

/** Stop signs/lights are an enhancement: whatever goes wrong, the route request still succeeds. */
async function addTrafficControlsSafely(
  routes: RouteCandidate[],
  signal: AbortSignal,
  extendWhile: Promise<unknown>,
  mapillaryBudgetMs?: number,
): Promise<string | undefined> {
  try {
    return await addTrafficControls(routes, { signal, extendWhile, ...(mapillaryBudgetMs !== undefined ? { mapillaryBudgetMs } : {}) });
  } catch (err) {
    console.error('[routes] traffic controls failed:', err instanceof Error ? err.message : 'unknown error');
    // Controls only ever come from matching in this stage: whatever was matched before the throw is real data.
    for (const r of routes) {
      if (!Array.isArray(r.trafficControls)) {
        delete r.trafficControls;
        delete r.trafficControlsUnknownSpans;
      }
    }
    return routes.some((r) => r.trafficControls !== undefined) ? TRAFFIC_CONTROLS_PARTIAL_WARNING : TRAFFIC_CONTROLS_WARNING;
  }
}

/** NDJSON writer for `POST /api/routes?stream=1`; headers go out with the first candidate. */
class CandidateStream {
  started = false;
  private closed = false;
  constructor(
    private readonly res: Response,
    private readonly compact: boolean,
  ) {
    // A client that went away (another caller may still share the planning work) gets no more writes.
    res.once('close', () => (this.closed = true));
  }

  private write(line: unknown): void {
    if (this.closed || this.res.writableEnded || this.res.destroyed) return;
    if (!this.started) {
      this.started = true;
      this.res.status(200);
      this.res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      this.res.setHeader('Cache-Control', 'no-store');
      this.res.setHeader('X-Accel-Buffering', 'no');
    }
    this.res.write(`${JSON.stringify(line)}\n`);
    // compression() buffers inside zlib until flushed; push each line out now.
    (this.res as Response & { flush?: () => void }).flush?.();
  }

  candidate(c: RouteCandidate): void {
    this.write({ type: 'candidate', candidate: this.compact ? compactRouteCandidate(c) : c });
  }

  done(response: RouteResponse): void {
    this.write({ type: 'done', response: this.compact ? compactRouteResponse(response) : response });
    this.end();
  }

  fail(signal: AbortSignal, err: unknown): void {
    if (signal.aborted) return this.end();
    const body =
      err instanceof NoRouteError
        ? { status: 422, code: 'NO_ROUTE', error: err.message }
        : { status: 502, code: 'UPSTREAM_FAILED', error: 'Route planning failed. Please try again.' };
    if (!(err instanceof NoRouteError)) console.error('[routes] failed:', err instanceof Error ? err.message : 'unknown error');
    this.write({ type: 'error', ...body });
    this.end();
  }

  private end(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.res.writableEnded) this.res.end();
  }
}

routingRouter.post('/routes', async (req: Request, res: Response) => {
  const v = validateRouteRequest(req.body);
  if (!v.ok) return sendError(res, v.status, v.code, v.error);
  const signal = clientAbort(res);
  const skipEnrich = req.query.enrich === 'none';
  const compact = wantsCompact(req);
  // `?stream=1`: NDJSON lines {type:'candidate'} as each TomTom call settles, then {type:'done', response}. The stream
  // only starts with the first candidate, so errors before it (and the OSM path) still answer with plain JSON + status.
  const stream = req.query.stream === '1' ? new CandidateStream(res, compact) : undefined;
  const send = (response: RouteResponse) => {
    if (stream?.started) return stream.done(response);
    res.json(compact ? compactRouteResponse(response) : response);
  };
  const onCandidate = stream ? (c: RouteCandidate) => stream.candidate(c) : undefined;

  // TomTom's terms (§11.4) don't allow caching its results to serve other users, so while TomTom is in use there is
  // never a shared cache or cross-user in-flight work. Same-user simultaneous requests coalesce via anonymous client id.
  if (tomtomKey()) {
    try {
      const user = currentUsageUser();
      const response =
        user && user !== 'unknown'
          ? await tomtomUserInflight.run(`u:${user}|${stream ? 's|' : ''}${routeCacheKey(v.value, skipEnrich)}`, signal, (s) =>
              planRoutes(v.value, s, { skipEnrich, onCandidate }),
            )
          : await planRoutes(v.value, signal, { skipEnrich, onCandidate });
      if (signal.aborted || (res.headersSent && !stream?.started)) return;
      return send(response);
    } catch (err) {
      if (stream?.started) return stream.fail(signal, err);
      return routeFailure(res, signal, err);
    }
  }
  const key = routeCacheKey(v.value, skipEnrich);
  const edgeKey = `route:v1:${sha1(key)}`;
  // "Refresh traffic now" asks for fresh data (?fresh=1); everything else may use the short-lived cache.
  const cached = req.query.fresh === '1' ? undefined : routeCache.get(key);
  if (cached) return send(cached);
  const ttl = v.value.departAt ? 10 * 60_000 : 60_000;
  if (req.query.fresh !== '1') {
    const edgeHit = await edgeCacheGetJson<RouteResponse>(edgeKey);
    if (signal.aborted || res.headersSent) return;
    if (edgeHit && edgeHit.trafficSource === 'simulated') {
      routeCache.set(key, edgeHit, ttl);
      return send(edgeHit);
    }
  }
  try {
    const response = await routeInflight.run(key, signal, async (shared) => {
      const out = await planRoutes(v.value, shared, { skipEnrich });
      // Only completed, un-aborted work is cached; partial elevation/controls only briefly.
      // Degraded answers (fallback routing while TomTom is configured, partial elevation/controls) are kept only briefly.
      const degraded = partialResponse.has(out) || (out.trafficSource === 'simulated' && tomtomConfigured());
      // Never share an answer that contains TomTom data (it can arrive here if the key appeared mid-request).
      if (!shared.aborted && out.trafficSource === 'simulated') {
        routeCache.set(key, out, degraded ? 10_000 : ttl);
        if (!degraded) edgeCachePutJson(edgeKey, out, Math.round(ttl / 1000));
      }
      return out;
    });
    if (signal.aborted || res.headersSent) return;
    send(response);
  } catch (err) {
    routeFailure(res, signal, err);
  }
});

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Shape checks on a wire candidate before it is decoded (returns an error message, or undefined when it is fine). */
function validateWireCandidate(c: Record<string, unknown>): string | undefined {
  if (typeof c.id !== 'string' || c.id.length === 0) return 'Each candidate needs a non-empty id.';
  if (!isFiniteNum(c.lengthM) || c.lengthM < 0) return 'Each candidate needs a finite, non-negative lengthM.';
  if (!isFiniteNum(c.travelTimeS) || c.travelTimeS < 0) return 'Each candidate needs a finite, non-negative travelTimeS.';
  const cp = c.compactPoints;
  if (c.points !== undefined && c.points !== null) {
    if (!Array.isArray(c.points)) return 'Candidate points must be an array.';
    if (c.points.length > MAX_ENRICH_POINTS) return `A candidate can have at most ${MAX_ENRICH_POINTS} route points.`;
  } else if (cp !== undefined && cp !== null) {
    if (typeof cp !== 'object') return 'compactPoints must be an object.';
    const g = cp as Record<string, unknown>;
    if (typeof g.p6 !== 'string') return 'compactPoints.p6 must be a string.';
    if (g.e10 !== undefined && g.e10 !== null && typeof g.e10 !== 'string') return 'compactPoints.e10 must be a string.';
  }
  if (c.roadSections !== undefined && !Array.isArray(c.roadSections)) return 'roadSections must be an array.';
  if (c.maneuvers !== undefined && !Array.isArray(c.maneuvers)) return 'maneuvers must be an array.';
  return undefined;
}

function validateExpandedPoints(points: RouteCandidate['points']): string | undefined {
  if (points.length > MAX_ENRICH_POINTS) return `A candidate can have at most ${MAX_ENRICH_POINTS} route points.`;
  for (const p of points) {
    if (!p || typeof p !== 'object' || !isFiniteNum(p.lat) || !isFiniteNum(p.lng) || !isFiniteNum(p.distanceM)) {
      return 'Every route point needs finite lat, lng and distanceM.';
    }
    if (p.elevationM !== undefined && !isFiniteNum(p.elevationM)) return 'Route point elevationM must be finite when present.';
  }
  return undefined;
}

/**
 * Phase 2 enrichment endpoint: adds elevation, OSM traffic controls, and per-light signal estimates to already-routed
 * candidates (supports compactPoints on input and output). Lets the UI render routes in ~1-1.8 s while enrichment finishes.
 */
routingRouter.post('/routes/enrich', async (req: Request, res: Response) => {
  const body = req.body as { candidates?: unknown; departAt?: unknown; skipElevation?: unknown } | null;
  if (!body || typeof body !== 'object' || !Array.isArray(body.candidates) || body.candidates.length === 0 || body.candidates.length > 10) {
    return sendError(res, 400, 'BAD_REQUEST', 'Send 1 to 10 route candidates to enrich.');
  }
  const candidates: RouteCandidate[] = [];
  for (const raw of body.candidates) {
    if (!raw || typeof raw !== 'object') return sendError(res, 400, 'BAD_REQUEST', 'Each candidate must be an object.');
    const shapeError = validateWireCandidate(raw as Record<string, unknown>);
    if (shapeError) return sendError(res, 400, 'BAD_REQUEST', shapeError);
    let expanded: RouteCandidate;
    try {
      expanded = expandRouteCandidate(raw as WireRouteCandidate);
    } catch {
      return sendError(res, 400, 'BAD_REQUEST', 'A route candidate could not be decoded.');
    }
    if (!Array.isArray(expanded.points) || expanded.points.length < 2) {
      return sendError(res, 400, 'BAD_REQUEST', 'Each candidate must have at least two route points.');
    }
    const pointsError = validateExpandedPoints(expanded.points);
    if (pointsError) return sendError(res, 400, 'BAD_REQUEST', pointsError);
    if (!isInUnitedStates(expanded.points[0])) {
      return sendError(res, 400, 'OUTSIDE_US', 'Route enrichment works only inside the United States.');
    }
    candidates.push(expanded);
  }
  const departAt = typeof body.departAt === 'string' && !Number.isNaN(new Date(body.departAt).getTime()) ? body.departAt : undefined;
  const departure = departAt ? new Date(departAt) : new Date();
  const skipElevation = body.skipElevation === true || candidates.every((c) => c.points.some((p) => p.elevationM !== undefined));
  const signal = clientAbort(res);
  const warnings = new Set<string>();
  try {
    const realCandidates = candidates.filter((c) => !c.id.startsWith('syn-'));
    const elevationDone = skipElevation ? Promise.resolve(undefined) : addElevation(candidates, { signal });
    const [elevationWarning, controlsWarning] = await Promise.all([
      elevationDone,
      realCandidates.length ? addTrafficControlsSafely(realCandidates, signal, elevationDone) : Promise.resolve(undefined),
    ]);
    if (signal.aborted || res.headersSent) return;
    if (elevationWarning) warnings.add(elevationWarning);
    if (controlsWarning) warnings.add(controlsWarning);
    for (const c of realCandidates) {
      try {
        applySignalEstimates(c, {
          departAt,
          now: departure,
          featuresByControl: controlOsmFeatures,
          turnOnRedSourceByControl: controlTurnOnRedSources,
        });
      } catch {
        // Signal estimates are best-effort.
      }
    }
    const payload: RouteResponse = {
      candidates,
      fetchedAt: new Date().toISOString(),
      trafficSource: candidates[0]?.dataSource === 'tomtom' ? (departAt ? 'tomtom-predicted' : 'tomtom-live') : 'simulated',
      warnings: [...warnings],
    };
    res.set('Cache-Control', 'no-store').json(wantsCompact(req) ? compactRouteResponse(payload) : payload);
  } catch (err) {
    routeFailure(res, signal, err);
  }
});

function routeFailure(res: Response, signal: AbortSignal, err: unknown): void {
  if (res.headersSent || signal.aborted) return;
  if (err instanceof NoRouteError) return sendError(res, 422, 'NO_ROUTE', err.message);
  console.error('[routes] failed:', err instanceof Error ? err.message : 'unknown error');
  sendError(res, 502, 'UPSTREAM_FAILED', 'Route planning failed. Please try again.');
}

// ---------------------------------------------------------------------------
// Maps export check
// ---------------------------------------------------------------------------

const EXPORT_CHECK_TIMEOUT_MS = 25_000;
const exportStopsCache = new TtlLru<ExportStopsResponseBody>(128, 15 * 60_000);
const exportStopsInflight = new SharedInflight<ExportStopsResponseBody | undefined>();

/** Stops for Google/Apple Maps links, checked against what a fastest-route router does through them (OSRM). */
routingRouter.post('/export-stops', async (req: Request, res: Response) => {
  const parsed = exportRouteFromBody(req.body);
  if ('error' in parsed) return sendError(res, 400, 'BAD_REQUEST', parsed.error);
  const { route } = parsed;
  const start = route.points[0];
  if (!isInUnitedStates(start)) {
    return sendError(res, 400, 'OUTSIDE_US', `The route starts outside the United States (${fmt(start)}). Map links are available only for US routes.`);
  }
  const exportKey = sha1(
    `${route.points.length}:${route.points.filter((_, i) => i % Math.max(1, Math.floor(route.points.length / 64)) === 0 || i === route.points.length - 1).map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(';')}|${route.maneuvers.length}:${route.maneuvers.slice(0, 64).map((m) => Math.round(m.distanceM)).join(',')}`,
  );
  const cached = exportStopsCache.get(exportKey);
  if (cached) return res.set('Cache-Control', 'no-store').json(cached);

  // Abort when the client goes away or the check takes too long (timer created per request, never at module scope).
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  const timer = setTimeout(() => ac.abort(), EXPORT_CHECK_TIMEOUT_MS);
  try {
    const body = await exportStopsInflight.run(exportKey, ac.signal, async (shared) => {
      const refined = await refineExportStops(route, osrmStopsRouter, { signal: shared });
      if (!refined) return undefined;
      const out: ExportStopsResponseBody = {
        origin: refined.origin,
        destination: refined.destination,
        waypoints: refined.waypoints,
        verified: refined.verified,
        offRouteM: refined.offRouteM,
        checks: refined.checks,
      };
      // Only cache verified or router-checked results so transient OSRM outages aren't sticky.
      if (!shared.aborted && refined.checks > 0 && refined.verified) exportStopsCache.set(exportKey, out);
      return out;
    });
    if (res.headersSent || res.destroyed) return;
    if (!body) return sendError(res, 400, 'BAD_REQUEST', 'This route is too short to export as map links.');
    res.set('Cache-Control', 'no-store').json(body);
  } catch (err) {
    if (res.headersSent || res.destroyed) return;
    console.error('[export-stops] failed:', err instanceof Error ? err.message : 'unknown error');
    sendError(res, 502, 'UPSTREAM_FAILED', 'Checking the map links failed. Please try again.');
  } finally {
    clearTimeout(timer);
  }
});

routingRouter.use(geocodeRouter);
routingRouter.use(tilesRouter);
