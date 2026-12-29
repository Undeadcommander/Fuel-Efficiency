/**
 * Multi-provider route planning (moved out of server/routes/routing.ts).
 *
 * Provider chain: TomTom (live/predicted traffic, eco/fastest/thrilling) ->
 * Valhalla (if configured) -> public OSRM + simulated traffic -> synthetic
 * straight-line estimate. Every fallback adds a plain-English warning; the
 * endpoint never crashes. Every provider gets elevation and OSM traffic
 * controls unless `skipEnrich` is set.
 */
import { createHash } from 'node:crypto';
import { downsamplePath, pathLengthM } from '../../src/shared/path';
import { makeSyntheticRoute } from '../../src/shared/fixtures/routes';
import { haversineM, withCumulativeDistance } from '../../src/shared/geo';
import type {
  DrivingStyle,
  LatLng,
  RouteCandidate,
  RouteFlavor,
  RouteResponse,
  TrafficSource,
  VehicleProfile,
} from '../../src/shared/types';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import { addElevation } from './elevation';
import { applySignalEstimates } from './signalEstimates';
import {
  addTrafficControls,
  controlOsmFeatures,
  controlTurnOnRedSources,
  TRAFFIC_CONTROLS_PARTIAL_WARNING,
  TRAFFIC_CONTROLS_WARNING,
} from './trafficControls';
import { fetchOsrmRoutes, followPathWithOsrm, isOsrmNoRoute, normalizeOsrmRoute, snapToNearestRoad, type NormalizedOsrm } from './osrm';
import { fetchValhallaRoutes, normalizeValhallaRoute, valhallaConfigured } from './valhalla';
import {
  breakerRemainingS,
  curviness,
  dedupeRoutes,
  labelFromShares,
  roadShares,
  roughFuelUse,
  TtlLru,
  uniquifyLabels,
  UpstreamError,
  type RoadStretch,
} from './routingShared';
import { simulateTraffic } from './simulatedTraffic';
import {
  buildRouteQuery,
  calculateRoute,
  normalizeTomTomRoute,
  thrillLevel,
  tomtomConfigured,
  tomtomDateTime,
  tomtomKey,
  type TomTomRouteResponse,
} from './tomtom';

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

export class NoRouteError extends Error {}

/** Vehicle consumption-model hashes TomTom rejected with HTTP 400: avoids repeated serial 400 retries across calls. */
const rejectedConsumption = new TtlLru<true>(128, 30 * 60_000);
/** Responses with partial/missing elevation or traffic controls: cached only briefly so a retry can fill them in. */
export const partialResponse = new WeakSet<RouteResponse>();

export function resetRoutePlannerCaches(): void {
  rejectedConsumption.clear();
}

export const sha1 = (s: string) => createHash('sha1').update(s).digest('base64url');

export function vehicleHash(v: VehicleProfile | undefined): string | undefined {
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
export async function addTrafficControlsSafely(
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
