/**
 * Routing HTTP endpoints (contract: src/shared/api.ts). Route planning lives in
 * server/lib/routePlanner.ts; geocoding and map tiles live in
 * server/routes/geocode.ts and server/routes/tiles.ts and are mounted here.
 *
 *   POST /api/routes                      RouteRequest -> RouteResponse
 *   POST /api/routes/enrich               phase-2 elevation/control enrichment
 *   POST /api/export-stops                verified Google/Apple Maps stops
 *   GET  /api/geocode/search?q=&lat=&lng= -> GeocodeResult[] (US only, geocode.ts)
 *   GET  /api/geocode/reverse?lat=&lng=   -> ReverseGeocodeResult (geocode.ts)
 *   GET  /api/tiles/:layer/:z/:x/:y.png   -> image/png (tiles.ts)
 */
import { Router, type Request, type Response } from 'express';
import { compactRouteCandidate, compactRouteResponse, expandRouteCandidate, type WireRouteCandidate } from '../../src/shared/compactRoute';
import { downsamplePath } from '../../src/shared/path';
import type { ExportStopsResponseBody } from '../../src/shared/api';
import { haversineM } from '../../src/shared/geo';
import { refineExportStops } from '../../src/shared/mapLinks';
import { DEFAULT_STYLE } from '../../src/shared/style';
import type {
  DrivingStyle,
  LatLng,
  RouteCandidate,
  RouteFlavor,
  RouteRequest,
  RouteResponse,
  VehicleProfile,
} from '../../src/shared/types';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import { addElevation } from '../lib/elevation';
import { edgeCacheGetJson, edgeCachePutJson } from '../lib/edgeCache';
import { exportRouteFromBody, osrmStopsRouter } from '../lib/exportCheck';
import {
  addTrafficControlsSafely,
  assignFallbackFlavors,
  leavesUnitedStates,
  NoRouteError,
  partialResponse,
  planRoutes,
  resetRoutePlannerCaches,
  sha1,
  vehicleHash,
  type ValidRouteRequest,
} from '../lib/routePlanner';
import { applySignalEstimates } from '../lib/signalEstimates';
import { controlOsmFeatures, controlTurnOnRedSources } from '../lib/trafficControls';
import { SharedInflight, TtlLru } from '../lib/routingShared';
import { thrillLevel, tomtomConfigured, tomtomKey } from '../lib/tomtom';
import { currentUsageUser } from '../lib/tomtomUsage';
import { geocodeRouter } from './geocode';
import { clientAbort, fmt, parseLatLng, sendError } from './http';
import { tilesRouter } from './tiles';

export { assignFallbackFlavors, leavesUnitedStates, parseLatLng, planRoutes, type ValidRouteRequest };

export const routingRouter = Router();

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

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
// Route caching & streaming
// ---------------------------------------------------------------------------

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

/** Test hook: clears in-memory route, export-stops, and consumption-rejection caches. */
export function resetRoutingCaches(): void {
  routeCache.clear();
  exportStopsCache.clear();
  resetRoutePlannerCaches();
}

const wantsCompact = (req: Request): boolean => req.query.compact === '1' || req.header('x-compact-points') === '1';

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
