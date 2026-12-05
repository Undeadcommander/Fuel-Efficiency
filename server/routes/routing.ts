/**
 * WORKSTREAM B: routing, geocoding and map tiles (contract: src/shared/api.ts).
 *
 *   POST /api/routes                      RouteRequest -> RouteResponse
 *   GET  /api/geocode/search?q=&lat=&lng= -> GeocodeResult[] (US only)
 *   GET  /api/geocode/reverse?lat=&lng=   -> ReverseGeocodeResult
 *   GET  /api/tiles/:layer/:z/:x/:y.png   -> image/png (TomTom; 404 without a key)
 *
 * Provider chain for routes: TomTom (live/predicted traffic, eco/fastest/
 * thrilling) -> public OSRM + simulated traffic -> synthetic straight-line
 * estimates. Every fallback adds a plain-English warning; the endpoint never
 * crashes. Elevation comes from Open-Meteo for every provider.
 */
import tzlookup from '@photostructure/tz-lookup';
import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { downsamplePath, pathLengthM } from '../../src/features/route/gpx';
import type { ApiError, ExportStopsResponseBody, GeocodeResult, ReverseGeocodeResult, TileLayer, TimeZoneResult } from '../../src/shared/api';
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
import {
  curviness,
  dedupeRoutes,
  fetchJson,
  breakerRemainingS,
  labelFromShares,
  MinInterval,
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
  fetchTomTomTile,
  normalizeTomTomRoute,
  thrillLevel,
  tomtomConfigured,
  tomtomDateTime,
  tomtomKey,
  tomtomReverse,
  tomtomSearch,
  type TomTomRouteResponse,
} from '../lib/tomtom';

export const routingRouter = Router();

const sendError = (res: Response, status: number, code: string, error: string) => {
  const body: ApiError = { error, code };
  res.status(status).json(body);
};

/** Aborts upstream work when the client goes away before we answer. */
function clientAbort(res: Response): AbortSignal {
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  return ac.signal;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function parseLatLng(v: unknown): LatLng | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const num = (x: unknown): number =>
    typeof x === 'number' ? x : typeof x === 'string' && /^\s*[-+]?\d+(?:\.\d+)?\s*$/.test(x) ? Number(x) : NaN;
  const lat = num(o.lat);
  const lng = num(o.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return undefined;
  return { lat, lng };
}

const fmt = (p: LatLng) => `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`;

export interface ValidRouteRequest {
  waypoints: LatLng[];
  departAt?: string;
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  fixedPath?: LatLng[];
  /** Notes produced while validating (e.g. a past departure time). */
  notes: string[];
}

type Validation = { ok: true; value: ValidRouteRequest } | { ok: false; status: number; code: string; error: string };

const MAX_WAYPOINTS = 25;
const MAX_FIXED_POINTS = 20_000;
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
  return { ok: true, value: { waypoints, departAt, vehicle, style, fixedPath, notes } };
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
      c.points.length * 132 +
      (c.maneuvers.length + c.traffic.length + c.speedLimits.length + c.roadSections.length) * 240 +
      (c.trafficControls?.length ?? 0) * 360,
    0,
  );
/**
 * Memory budget for one 128 MB Worker isolate: route responses 24 MB (OpenStreetMap-only answers; TomTom results
 * are never cached), Overpass chunks 12 MB (trafficControls.ts), elevation samples (elevation.ts).
 */
const ROUTE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const routeCache = new TtlLru<RouteResponse>(100, 60_000, ROUTE_CACHE_MAX_BYTES, approxResponseBytes);
const routeInflight = new SharedInflight<RouteResponse>();
/** Responses with partial/missing elevation or traffic controls: cached only briefly so a retry can fill them in. */
const partialResponse = new WeakSet<RouteResponse>();
const sha1 = (s: string) => createHash('sha1').update(s).digest('base64url');

function routeCacheKey(r: ValidRouteRequest): string {
  const v = r.vehicle;
  return JSON.stringify({
    w: r.waypoints.map((p) => [p.lat.toFixed(5), p.lng.toFixed(5)]),
    f: r.fixedPath ? sha1(r.fixedPath.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(';')) : undefined,
    d: r.departAt ?? 'now',
    v: v
      ? sha1(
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
        )
      : undefined,
    h: r.style.preferences.avoidHighways,
    t: r.style.preferences.avoidTolls,
    x: thrillLevel(r.style),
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
  const withModel = Boolean(base.vehicle);
  try {
    return await calculateRoute(locations, buildRouteQuery({ ...base, includeConsumption: withModel }), opts);
  } catch (err) {
    if (isNoRoute(err)) throw err;
    if (withModel && err instanceof UpstreamError && err.status === 400) {
      warnings.add("TomTom didn't accept this car's consumption model, so its own fuel estimate is omitted.");
      return calculateRoute(locations, buildRouteQuery({ ...base, includeConsumption: false }), opts);
    }
    throw err;
  }
}

async function planWithTomTom(r: ValidRouteRequest, departure: Date, signal: AbortSignal, warnings: Set<string>): Promise<Built[]> {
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
    return [n];
  }

  // Each job is one TomTom call (the free tier is a per-day budget of calls, not plans). The thrilling call is made
  // only for styles that can pick it (thrillLevel 'off' = Hypermiler/Eco without "prefer twisty roads"), and only
  // when the trip fits TomTom's 900 km thrilling limit: 2 calls per plan for most users, 3 for fun-leaning styles.
  // `fastest` (with alternatives, the slowest call) is dispatched first; the pacer sends the rest right behind it.
  const jobs: Array<{ flavor: RouteFlavor; maxAlternatives?: number }> = [{ flavor: 'fastest', maxAlternatives: 2 }, { flavor: 'eco' }];
  if (thrillLevel(r.style) !== 'off' && straightLineM(r.waypoints) < 650_000) jobs.push({ flavor: 'thrilling' });
  const settled = await Promise.allSettled(
    jobs.map((j) =>
      tomtomCall(r.waypoints, { ...common, flavor: j.flavor, maxAlternatives: j.maxAlternatives }, { signal }, warnings),
    ),
  );
  const built: Built[] = [];
  settled.forEach((s, i) => {
    if (s.status !== 'fulfilled') return;
    const { flavor } = jobs[i];
    (s.value.routes ?? []).forEach((route, k) => {
      const n = normalizeTomTomRoute(route, { id: k ? `tt-${flavor}-alt${k}` : `tt-${flavor}`, flavor, departure });
      built.push(n);
    });
  });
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

export async function planRoutes(r: ValidRouteRequest, signal: AbortSignal): Promise<RouteResponse> {
  const warnings = new Set<string>(r.notes);
  const departure = r.departAt ? new Date(r.departAt) : new Date();
  let built: Built[] | undefined;
  let trafficSource: TrafficSource = 'simulated';

  if (tomtomKey()) {
    try {
      built = await planWithTomTom(r, departure, signal, warnings);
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
  // Traffic controls get a ~6 s soft budget, stretched to elevation's (up to 8 s) only while elevation is still running.
  const elevationDone = addElevation(kept, { signal });
  const [elevationWarning, controlsWarning] = await Promise.all([
    elevationDone,
    realRoutes.length ? addTrafficControlsSafely(realRoutes, signal, elevationDone) : Promise.resolve(undefined),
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

  const response: RouteResponse = { candidates: kept, fetchedAt: new Date().toISOString(), trafficSource, warnings: [...warnings] };
  if (elevationWarning || controlsWarning) partialResponse.add(response);
  return response;
}

/** Stop signs/lights are an enhancement: whatever goes wrong, the route request still succeeds. */
async function addTrafficControlsSafely(routes: RouteCandidate[], signal: AbortSignal, extendWhile: Promise<unknown>): Promise<string | undefined> {
  try {
    return await addTrafficControls(routes, { signal, extendWhile });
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

routingRouter.post('/routes', async (req: Request, res: Response) => {
  const v = validateRouteRequest(req.body);
  if (!v.ok) return sendError(res, v.status, v.code, v.error);
  const signal = clientAbort(res);
  // TomTom's terms (§11.4) don't allow caching its results to serve other users, so while TomTom is in use every
  // request is planned on its own: no shared cache, no shared in-flight work. OpenStreetMap-only answers may be shared.
  if (tomtomKey()) {
    try {
      const response = await planRoutes(v.value, signal);
      if (signal.aborted || res.headersSent) return;
      return res.json(response);
    } catch (err) {
      return routeFailure(res, signal, err);
    }
  }
  const key = routeCacheKey(v.value);
  // "Refresh traffic now" asks for fresh data (?fresh=1); everything else may use the short-lived cache.
  const cached = req.query.fresh === '1' ? undefined : routeCache.get(key);
  if (cached) return res.json(cached);
  const ttl = v.value.departAt ? 10 * 60_000 : 60_000;
  try {
    const response = await routeInflight.run(key, signal, async (shared) => {
      const out = await planRoutes(v.value, shared);
      // Only completed, un-aborted work is cached; partial elevation/controls only briefly.
      // Degraded answers (fallback routing while TomTom is configured, partial elevation/controls) are kept only briefly.
      const degraded = partialResponse.has(out) || (out.trafficSource === 'simulated' && tomtomConfigured());
      // Never share an answer that contains TomTom data (it can arrive here if the key appeared mid-request).
      if (!shared.aborted && out.trafficSource === 'simulated') routeCache.set(key, out, degraded ? 10_000 : ttl);
      return out;
    });
    if (signal.aborted || res.headersSent) return;
    res.json(response);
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

/** Stops for Google/Apple Maps links, checked against what a fastest-route router does through them (OSRM). */
routingRouter.post('/export-stops', async (req: Request, res: Response) => {
  const parsed = exportRouteFromBody(req.body);
  if ('error' in parsed) return sendError(res, 400, 'BAD_REQUEST', parsed.error);
  const { route } = parsed;
  const start = route.points[0];
  if (!isInUnitedStates(start)) {
    return sendError(res, 400, 'OUTSIDE_US', `The route starts outside the United States (${fmt(start)}). Map links are available only for US routes.`);
  }
  // Abort when the client goes away or the check takes too long (timer created per request, never at module scope).
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  const timer = setTimeout(() => ac.abort(), EXPORT_CHECK_TIMEOUT_MS);
  try {
    const refined = await refineExportStops(route, osrmStopsRouter, { signal: ac.signal });
    if (res.headersSent || res.destroyed) return;
    if (!refined) return sendError(res, 400, 'BAD_REQUEST', 'This route is too short to export as map links.');
    const body: ExportStopsResponseBody = {
      origin: refined.origin,
      destination: refined.destination,
      waypoints: refined.waypoints,
      verified: refined.verified,
      offRouteM: refined.offRouteM,
      checks: refined.checks,
    };
    res.set('Cache-Control', 'no-store').json(body);
  } catch (err) {
    if (res.headersSent || res.destroyed) return;
    console.error('[export-stops] failed:', err instanceof Error ? err.message : 'unknown error');
    sendError(res, 502, 'UPSTREAM_FAILED', 'Checking the map links failed. Please try again.');
  } finally {
    clearTimeout(timer);
  }
});

// ---------------------------------------------------------------------------
// Geocoding
// ---------------------------------------------------------------------------

const PHOTON = process.env.PHOTON_BASE_URL || 'https://photon.komoot.io';
const NOMINATIM = 'https://nominatim.openstreetmap.org';
const photonPace = new MinInterval(150, 20);
const nominatimPace = new MinInterval(1100, 4);
const searchInflight = new SharedInflight<GeocodeResult[] | undefined>();
const searchCache = new TtlLru<GeocodeResult[]>(2000, 15 * 60_000);
const reverseCache = new TtlLru<ReverseGeocodeResult>(5000, 24 * 3600_000);

const STATE_ABBR: Record<string, string> = {
  Alabama: 'AL', Alaska: 'AK', Arizona: 'AZ', Arkansas: 'AR', California: 'CA', Colorado: 'CO', Connecticut: 'CT',
  Delaware: 'DE', 'District of Columbia': 'DC', Florida: 'FL', Georgia: 'GA', Hawaii: 'HI', Idaho: 'ID', Illinois: 'IL',
  Indiana: 'IN', Iowa: 'IA', Kansas: 'KS', Kentucky: 'KY', Louisiana: 'LA', Maine: 'ME', Maryland: 'MD',
  Massachusetts: 'MA', Michigan: 'MI', Minnesota: 'MN', Mississippi: 'MS', Missouri: 'MO', Montana: 'MT', Nebraska: 'NE',
  Nevada: 'NV', 'New Hampshire': 'NH', 'New Jersey': 'NJ', 'New Mexico': 'NM', 'New York': 'NY', 'North Carolina': 'NC',
  'North Dakota': 'ND', Ohio: 'OH', Oklahoma: 'OK', Oregon: 'OR', Pennsylvania: 'PA', 'Rhode Island': 'RI',
  'South Carolina': 'SC', 'South Dakota': 'SD', Tennessee: 'TN', Texas: 'TX', Utah: 'UT', Vermont: 'VT', Virginia: 'VA',
  Washington: 'WA', 'West Virginia': 'WV', Wisconsin: 'WI', Wyoming: 'WY',
};

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    osm_id?: number;
    osm_type?: string;
    osm_key?: string;
    osm_value?: string;
    type?: string;
    name?: string;
    housenumber?: string;
    street?: string;
    city?: string;
    town?: string;
    village?: string;
    district?: string;
    county?: string;
    state?: string;
    postcode?: string;
    countrycode?: string;
  };
}

export function photonLabel(p: NonNullable<PhotonFeature['properties']>): string {
  const street = p.street ? `${p.housenumber ? `${p.housenumber} ` : ''}${p.street}` : undefined;
  const place = p.city ?? p.town ?? p.village ?? p.district;
  const state = p.state ? (STATE_ABBR[p.state] ?? p.state) : undefined;
  const statePost = [state, p.postcode].filter(Boolean).join(' ');
  const parts = [p.name, street, p.name === place ? undefined : place, p.name === p.state ? undefined : statePost].filter(
    (x): x is string => Boolean(x && x.trim()),
  );
  return [...new Set(parts)].join(', ') || 'Unnamed place';
}

function photonKind(p: NonNullable<PhotonFeature['properties']>): string {
  if (p.osm_key === 'place' || ['city', 'county', 'state', 'district', 'locality'].includes(p.type ?? '')) return 'Place';
  if (p.type === 'street' || p.osm_key === 'highway') return 'Street';
  if (p.housenumber && (!p.name || p.osm_key === 'building')) return 'Address';
  return p.name ? 'POI' : 'Address';
}

export function normalizePhoton(features: PhotonFeature[]): GeocodeResult[] {
  const out: GeocodeResult[] = [];
  for (const f of features) {
    const c = f.geometry?.coordinates;
    const p = f.properties;
    if (!c || !p || p.countrycode?.toUpperCase() !== 'US') continue;
    const point = { lat: c[1], lng: c[0] };
    if (!isInUnitedStates(point)) continue;
    out.push({ id: `osm-${p.osm_type ?? ''}${p.osm_id ?? out.length}`, label: photonLabel(p), kind: photonKind(p), ...point });
  }
  return out;
}

async function photonSearch(q: string, near: LatLng | undefined, signal: AbortSignal): Promise<GeocodeResult[]> {
  await photonPace.wait(signal);
  const params = new URLSearchParams({ q, limit: '12', lang: 'en', bbox: '-179.9,17.5,-65,72' });
  if (near) {
    params.set('lat', near.lat.toFixed(4));
    params.set('lon', near.lng.toFixed(4));
  }
  const body = await fetchJson<{ features?: PhotonFeature[] }>(`${PHOTON}/api/?${params}`, {
    provider: 'Photon geocoder',
    timeoutMs: 6000,
    signal,
  });
  return normalizePhoton(body.features ?? []).slice(0, 6);
}

const COORDS = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

routingRouter.get('/geocode/search', async (req: Request, res: Response) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 2) return res.json([]);
  if (q.length > 200) return sendError(res, 400, 'BAD_REQUEST', 'Search text is too long.');
  const near = parseLatLng({ lat: req.query.lat, lng: req.query.lng });

  const m = q.match(COORDS);
  if (m) {
    const p = parseLatLng({ lat: m[1], lng: m[2] });
    const body: GeocodeResult[] = p && isInUnitedStates(p) ? [{ id: `coords-${fmt(p)}`, label: fmt(p), kind: 'Coordinates', ...p }] : [];
    return res.json(body);
  }

  const key = `${q.toLowerCase()}|${near ? `${near.lat.toFixed(1)},${near.lng.toFixed(1)}` : ''}`;
  const signal = clientAbort(res);
  // TomTom results are never shared between users (TomTom terms §11.4): search each request on its own.
  if (tomtomKey()) {
    let own: GeocodeResult[] | undefined;
    try {
      own = await tomtomSearch(q, near, signal);
    } catch {
      own = undefined;
    }
    if (own) {
      if (signal.aborted || res.headersSent) return;
      return res.json(own.filter((r) => isInUnitedStates(r)));
    }
  }
  const cached = searchCache.get(key);
  if (cached) return res.json(cached);
  let results: GeocodeResult[] | undefined;
  try {
    results = await searchInflight.run(key, signal, async (shared) => {
      let found: GeocodeResult[];
      try {
        found = await photonSearch(q, near, shared);
      } catch {
        return undefined;
      }
      const usOnly = found.filter((r) => isInUnitedStates(r));
      if (!shared.aborted) searchCache.set(key, usOnly);
      return usOnly;
    });
  } catch {
    results = undefined;
  }
  if (signal.aborted || res.headersSent) return;
  if (!results) {
    return sendError(res, 502, 'UPSTREAM_FAILED', 'Address search is unavailable right now. You can still click the map to place points.');
  }
  res.json(results);
});

async function photonReverse(p: LatLng, signal: AbortSignal): Promise<{ label?: string; countryCode?: string }> {
  await photonPace.wait(signal);
  const body = await fetchJson<{ features?: PhotonFeature[] }>(
    `${PHOTON}/reverse?lat=${p.lat.toFixed(6)}&lon=${p.lng.toFixed(6)}&lang=en`,
    { provider: 'Photon geocoder', timeoutMs: 6000, signal },
  );
  const f = body.features?.[0]?.properties;
  return f ? { label: photonLabel(f), countryCode: f.countrycode?.toUpperCase() } : {};
}

async function nominatimReverse(p: LatLng, signal: AbortSignal): Promise<{ label?: string; countryCode?: string }> {
  await nominatimPace.wait(signal);
  const body = await fetchJson<{ display_name?: string; address?: Record<string, string> }>(
    `${NOMINATIM}/reverse?format=jsonv2&lat=${p.lat.toFixed(6)}&lon=${p.lng.toFixed(6)}&zoom=18&addressdetails=1`,
    { provider: 'Nominatim', timeoutMs: 6000, signal },
  );
  const a = body.address ?? {};
  const street = a.road ? `${a.house_number ? `${a.house_number} ` : ''}${a.road}` : undefined;
  const place = a.city ?? a.town ?? a.village ?? a.hamlet;
  const state = a.state ? (STATE_ABBR[a.state] ?? a.state) : undefined;
  const label = [street, place, state].filter(Boolean).join(', ') || body.display_name;
  return { label, countryCode: a.country_code?.toUpperCase() };
}

routingRouter.get('/geocode/reverse', async (req: Request, res: Response) => {
  const p = parseLatLng({ lat: req.query.lat, lng: req.query.lng });
  if (!p) return sendError(res, 400, 'BAD_REQUEST', 'Provide numeric lat and lng.');
  const key = `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
  // Only OpenStreetMap-sourced labels are ever in this cache.
  const cached = reverseCache.get(key);
  if (cached) return res.json(cached);
  const signal = clientAbort(res);
  const inUnitedStates = isInUnitedStates(p);
  let found: { label?: string; countryCode?: string } = {};
  const providers: Array<() => Promise<{ label?: string; countryCode?: string }>> = [];
  if (tomtomKey()) providers.push(() => tomtomReverse(p, signal));
  providers.push(
    () => photonReverse(p, signal),
    () => nominatimReverse(p, signal),
  );
  let fromTomTom = false;
  for (const [i, provider] of providers.entries()) {
    try {
      found = await provider();
      if (found.label) {
        fromTomTom = i === 0 && Boolean(tomtomKey());
        break;
      }
    } catch {
      if (signal.aborted) return;
    }
  }
  const body: ReverseGeocodeResult = {
    ...p,
    label: found.label ?? `Dropped pin (${fmt(p)})`,
    ...(found.countryCode ? { countryCode: found.countryCode } : {}),
    inUnitedStates,
  };
  // TomTom results are not cached for other users (TomTom terms §11.4); OpenStreetMap ones may be.
  if (found.label && !fromTomTom) reverseCache.set(key, body);
  if (!res.headersSent) res.json(body);
});

/** Offline IANA time-zone lookup so "Depart at" is read in the route's local time, not the browser's. */
routingRouter.get('/geocode/timezone', (req: Request, res: Response) => {
  const p = parseLatLng({ lat: req.query.lat, lng: req.query.lng });
  if (!p) return sendError(res, 400, 'BAD_REQUEST', 'Provide numeric lat and lng.');
  let timeZone: string;
  try {
    timeZone = tzlookup(p.lat, p.lng);
  } catch {
    return sendError(res, 400, 'BAD_REQUEST', 'No time zone for that point.');
  }
  const body: TimeZoneResult = { ...p, timeZone };
  res.set('Cache-Control', 'public, max-age=86400').json(body);
});

// ---------------------------------------------------------------------------
// Tiles
// ---------------------------------------------------------------------------

const TILE_LAYERS: readonly TileLayer[] = ['basemap', 'basemap-night', 'traffic-flow', 'traffic-incidents'];

export function parseTile(params: Record<string, string | undefined>): { layer: TileLayer; z: number; x: number; y: number } | undefined {
  const layer = params.layer as TileLayer;
  if (!TILE_LAYERS.includes(layer)) return undefined;
  const [z, x, y] = [params.z, params.x, params.y].map((s) => (s !== undefined && /^\d{1,8}$/.test(s) ? Number(s) : NaN));
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > 22) return undefined;
  const n = 2 ** z;
  if (x < 0 || y < 0 || x >= n || y >= n) return undefined;
  return { layer, z, x, y };
}

routingRouter.get('/tiles/:layer/:z/:x/:y.png', async (req: Request, res: Response) => {
  const t = parseTile(req.params as Record<string, string>);
  if (!t) return sendError(res, 400, 'BAD_REQUEST', 'Invalid tile address.');
  if (!tomtomKey()) return sendError(res, 404, 'TILES_UNAVAILABLE', 'Map tiles need a TomTom API key; use OpenStreetMap tiles instead.');
  const traffic = t.layer.startsWith('traffic');
  // Basemaps have their own night layer; `theme` only changes traffic overlays.
  const dark = traffic && req.query.theme === 'dark';
  const maxAge = traffic ? 60 : 86_400;
  try {
    // TomTom tiles are fetched per request and never cached server-side or at a shared edge (TomTom terms §11.4);
    // `private` lets only this viewer's own browser keep them.
    const tile = await fetchTomTomTile(t.layer, t.z, t.x, t.y, dark);
    res.setHeader('Content-Type', tile.contentType);
    res.setHeader('Cache-Control', `private, max-age=${maxAge}`);
    res.end(tile.body);
  } catch (err) {
    const status = err instanceof UpstreamError && err.status === 404 ? 404 : 502;
    sendError(res, status, 'UPSTREAM_FAILED', 'Map tile unavailable.');
  }
});
