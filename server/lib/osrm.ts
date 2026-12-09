/**
 * WORKSTREAM B: keyless routing fallback on the public OSRM demo server
 * (router.project-osrm.org, OpenStreetMap data, car profile).
 *
 * The demo has no traffic, no `maxspeed` annotation, no road `classes` and no
 * `exclude`, so this module estimates speed limits from OSRM segment speeds
 * (the car profile drives at ~80% of a tagged limit), road kinds from names,
 * refs and speeds, and likely stops from maneuver geometry. Traffic is added
 * afterwards by simulatedTraffic.ts.
 */
import { bearingDeg, haversineM, pointAtDistance, withCumulativeDistance } from '../../src/shared/geo';
import { mphToMs, msToMph } from '../../src/shared/units';
import type { LatLng, Maneuver, ManeuverType, RouteCandidate, RouteFlavor, SpeedLimitSection } from '../../src/shared/types';
import {
  buildRoadSections,
  completeSpeedLimits,
  fetchJson,
  labelFromShares,
  normalizeRef,
  roadShares,
  shortRoadName,
  type Interval,
  type RoadStretch,
  UpstreamError,
} from './routingShared';

export const OSRM_BASE = process.env.OSRM_BASE_URL || 'https://router.project-osrm.org';
const TIMEOUT_MS = 12_000;
/** followPathWithOsrm: all of its attempts together; later attempts get shorter time-outs, and none starts below the floor. */
const FOLLOW_TOTAL_BUDGET_MS = 10_000;
const MIN_ATTEMPT_MS = 1_500;

// ---------------------------------------------------------------------------
// Response types (subset we use)
// ---------------------------------------------------------------------------

export interface OsrmManeuver {
  type: string;
  modifier?: string;
  location: [number, number];
  bearing_before?: number;
  bearing_after?: number;
  exit?: number;
}

export interface OsrmStep {
  distance: number;
  duration: number;
  name?: string;
  ref?: string;
  destinations?: string;
  exits?: string;
  rotary_name?: string;
  mode?: string;
  maneuver: OsrmManeuver;
  /** Present with steps=true; the first is the maneuver point, the rest are junctions passed along the step. */
  intersections?: Array<{ location?: [number, number]; bearings?: number[]; entry?: boolean[] }>;
}

export interface OsrmLeg {
  distance: number;
  duration: number;
  summary?: string;
  steps: OsrmStep[];
  annotation?: { distance?: number[]; duration?: number[]; speed?: number[] };
}

export interface OsrmRoute {
  distance: number;
  duration: number;
  /** Decoded from OSRM's polyline6 `geometry` string; coordinates are [lng, lat] like GeoJSON. */
  geometry: { type?: string; coordinates: Array<[number, number]> };
  legs: OsrmLeg[];
}

/** A route/matching exactly as OSRM returns it with `geometries=polyline6`. */
export interface OsrmRawRoute extends Omit<OsrmRoute, 'geometry'> {
  geometry: string;
  /** Map-matching only: 0..1 match quality. */
  confidence?: number;
}

export interface OsrmResponse {
  code: string;
  message?: string;
  routes?: OsrmRawRoute[];
}

export interface OsrmMatchResponse {
  code: string;
  message?: string;
  matchings?: OsrmRawRoute[];
}

// ---------------------------------------------------------------------------
// Polyline6
// ---------------------------------------------------------------------------

/**
 * Decodes a Google-style encoded polyline with 1e6 precision (OSRM
 * `geometries=polyline6`). Returns [] for an empty string and stops cleanly at
 * truncated input instead of emitting a half-decoded vertex.
 */
export function decodePolyline6(encoded: string): LatLng[] {
  const out: LatLng[] = [];
  const n = encoded.length;
  let i = 0;
  let lat = 0;
  let lng = 0;
  /** Reads one zigzag varint, or undefined when the string ends mid-value. */
  const next = (): number | undefined => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      if (i >= n) return undefined;
      byte = encoded.charCodeAt(i++) - 63;
      // Multiplication instead of << keeps values correct past 31 bits.
      result += (byte & 0x1f) * 2 ** shift;
      shift += 5;
    } while (byte >= 0x20);
    return result % 2 === 1 ? -(result + 1) / 2 : result / 2;
  };
  while (i < n) {
    const dLat = next();
    const dLng = next();
    if (dLat === undefined || dLng === undefined) break;
    lat += dLat;
    lng += dLng;
    out.push({ lat: lat / 1e6, lng: lng / 1e6 });
  }
  return out;
}

function toOsrmRoute(raw: OsrmRawRoute): OsrmRoute {
  const { geometry, confidence: _confidence, ...rest } = raw;
  return { ...rest, geometry: { type: 'LineString', coordinates: decodePolyline6(geometry).map((p) => [p.lng, p.lat]) } };
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

export interface OsrmRouteOptions {
  alternatives?: number;
  /** One "bearing,range" per coordinate (or empty string). */
  bearings?: string[];
  radiuses?: number[];
  /** Treat only the first and last coordinate as leg ends (others are via points). */
  viaOnly?: boolean;
  signal?: AbortSignal;
  /** false allows U-turns at waypoints (as map apps do); true forbids them; undefined keeps OSRM's default. */
  continueStraight?: boolean;
  /** Per-request time-out override (default TIMEOUT_MS). */
  timeoutMs?: number;
}

const OSRM_PROVIDER = 'OpenStreetMap routing (OSRM)';
const coordPath = (coords: LatLng[]) => coords.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');

export async function fetchOsrmRoutes(coords: LatLng[], opts: OsrmRouteOptions = {}): Promise<OsrmRoute[]> {
  const params = new URLSearchParams({
    overview: 'full',
    geometries: 'polyline6',
    steps: 'true',
    annotations: 'distance,duration,speed',
    continue_straight: 'default',
  });
  if (opts.continueStraight !== undefined) params.set('continue_straight', String(opts.continueStraight));
  if (opts.alternatives && coords.length === 2) params.set('alternatives', String(opts.alternatives));
  if (opts.bearings) params.set('bearings', opts.bearings.join(';'));
  if (opts.radiuses) params.set('radiuses', opts.radiuses.join(';'));
  if (opts.viaOnly && coords.length > 2) params.set('waypoints', `0;${coords.length - 1}`);
  const body = await fetchJson<OsrmResponse>(`${OSRM_BASE}/route/v1/driving/${coordPath(coords)}?${params}`, {
    provider: OSRM_PROVIDER,
    timeoutMs: opts.timeoutMs ?? TIMEOUT_MS,
    signal: opts.signal,
  });
  if (body.code !== 'Ok' || !body.routes?.length) {
    throw Object.assign(new Error(body.message || `OSRM: ${body.code}`), { osrmCode: body.code });
  }
  const routes = body.routes.filter((r) => typeof r.geometry === 'string');
  if (!routes.length) throw Object.assign(new Error('OSRM: route without geometry'), { osrmCode: body.code });
  return routes.map(toOsrmRoute);
}

/** OSRM could not route between the points (an end point on an island, a lake, a disconnected service road). */
export function isOsrmNoRoute(err: unknown): boolean {
  const code =
    err instanceof UpstreamError ? (err.status === 400 ? err.providerCode : undefined) : (err as { osrmCode?: unknown } | undefined)?.osrmCode;
  return code === 'NoRoute' || code === 'NoSegment';
}

const NEAREST_TIMEOUT_MS = 3_000;
/** A snap farther than this moves the trip somewhere the user didn't ask for (e.g. across a lake): don't use it. */
export const NEAREST_MAX_SNAP_M = 3_000;

/**
 * The nearest point on a drivable road (OSRM nearest), or undefined when OSRM has none. Used to retry a route whose
 * end point is away from roads, instead of falling back to a straight line that never gets real road data.
 */
export async function snapToNearestRoad(
  p: LatLng,
  opts: { signal?: AbortSignal; maxDistanceM?: number } = {},
): Promise<LatLng | undefined> {
  const maxM = opts.maxDistanceM ?? NEAREST_MAX_SNAP_M;
  try {
    const body = await fetchJson<{ code?: string; waypoints?: Array<{ location?: unknown; distance?: unknown }> }>(
      `${OSRM_BASE}/nearest/v1/driving/${coordPath([p])}?number=1`,
      { provider: OSRM_PROVIDER, timeoutMs: NEAREST_TIMEOUT_MS, signal: opts.signal },
    );
    const loc = body.code === 'Ok' ? body.waypoints?.[0]?.location : undefined;
    if (!Array.isArray(loc) || !Number.isFinite(loc[0]) || !Number.isFinite(loc[1])) return undefined;
    // OSRM reports how far it moved the point; without it, measure it ourselves.
    // (Number(null) and Number('') are 0, so only a real finite number counts as OSRM's report.)
    const reported = body.waypoints?.[0]?.distance;
    const moved = typeof reported === 'number' && Number.isFinite(reported) ? reported : haversineM(p, { lat: Number(loc[1]), lng: Number(loc[0]) });
    if (!(moved <= maxM)) return undefined;
    const lng = Number(loc[0]);
    const lat = Number(loc[1]);
    return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : undefined;
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return undefined;
  }
}

export interface NearestRoad {
  lat: number;
  lng: number;
  name?: string;
  distanceM: number;
}

const NEAREST_DEFAULT_COUNT = 5;
const NEAREST_MAX_COUNT = 10;
const NEAREST_DEFAULT_MAX_M = 1_500;

/**
 * Up to `number` (default 5, max 10) nearest drivable road points with their street names (one OSRM /nearest call),
 * nearest first. Candidates farther than `maxDistanceM` (default 1500 m) or with bad coordinates are dropped.
 * Resolves [] on any failure; re-throws only cancellation (like snapToNearestRoad).
 */
export async function nearestRoads(
  p: LatLng,
  opts: { number?: number; maxDistanceM?: number; signal?: AbortSignal } = {},
): Promise<NearestRoad[]> {
  const count = Math.min(NEAREST_MAX_COUNT, Math.max(1, Math.round(opts.number ?? NEAREST_DEFAULT_COUNT)));
  const maxM = opts.maxDistanceM ?? NEAREST_DEFAULT_MAX_M;
  try {
    const body = await fetchJson<{ code?: string; waypoints?: Array<{ location?: unknown; distance?: unknown; name?: unknown }> }>(
      `${OSRM_BASE}/nearest/v1/driving/${coordPath([p])}?number=${count}`,
      { provider: OSRM_PROVIDER, timeoutMs: NEAREST_TIMEOUT_MS, signal: opts.signal },
    );
    if (body.code !== 'Ok' || !Array.isArray(body.waypoints)) return [];
    const out: NearestRoad[] = [];
    for (const w of body.waypoints) {
      const loc = w?.location;
      if (!Array.isArray(loc) || !Number.isFinite(loc[0]) || !Number.isFinite(loc[1])) continue;
      const lng = Number(loc[0]);
      const lat = Number(loc[1]);
      if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) continue;
      const reported = Number(w.distance);
      const distanceM = w.distance != null && Number.isFinite(reported) ? reported : haversineM(p, { lat, lng });
      if (!(distanceM <= maxM)) continue;
      const name = typeof w.name === 'string' && w.name.trim() ? w.name.trim() : undefined;
      out.push({ lat, lng, ...(name ? { name } : {}), distanceM });
    }
    return out;
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return [];
  }
}

// Name hints for pickThroughRoad. Suffixes are only a weak hint about a road's role (a "Lane" can be a main road and
// a "Boulevard" a cul-de-sac), so they just nudge the score; distance and having a name matter as much.
const THROUGH_ROAD_REF = /\b(?:I|US|SR|CA|CR|FM|RM|TX|NY|PA|FL|OH|VA|NC|Route|Rte|Hwy|Highway|State Route|County Road)[\s-]*\d+[A-Z]?\b/i;
const THROUGH_ROAD_WORDS = ['Highway', 'Hwy', 'Road', 'Rd', 'Pkwy', 'Parkway', 'Blvd', 'Boulevard', 'Avenue', 'Ave'];
const RESIDENTIAL_WORDS = ['Court', 'Ct', 'Circle', 'Cir', 'Place', 'Pl', 'Lane', 'Ln', 'Terrace', 'Ter', 'Trail', 'Trl', 'Way', 'Loop', 'Cove', 'Path'];
const SERVICE_WORDS = ['Parking', 'Driveway', 'Alley', 'Access', 'Service'];
const wordsRe = (words: string[]) => new RegExp(`\\b(?:${words.join('|')})\\b\\.?`, 'i');
const THROUGH_ROAD_WORDS_RE = wordsRe(THROUGH_ROAD_WORDS);
const RESIDENTIAL_WORDS_RE = wordsRe(RESIDENTIAL_WORDS);
const SERVICE_WORDS_RE = wordsRe(SERVICE_WORDS);

function throughRoadScore(c: NearestRoad): number {
  const name = c.name?.trim();
  let score = -c.distanceM / 100; // small penalty per 100 m
  if (!name) return score - 4;
  if (THROUGH_ROAD_REF.test(name)) score += 4;
  if (THROUGH_ROAD_WORDS_RE.test(name)) score += 2;
  if (RESIDENTIAL_WORDS_RE.test(name)) score -= 3;
  if (SERVICE_WORDS_RE.test(name)) score -= 5;
  return score;
}

/** Picks the candidate most likely to be a through road rather than a residential street, parking aisle or unnamed way. */
export function pickThroughRoad(cands: NearestRoad[]): NearestRoad | undefined {
  let best: NearestRoad | undefined;
  let bestScore = -Infinity;
  for (const c of cands) {
    const s = throughRoadScore(c);
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  return best;
}

/** Matchings below this confidence are noise (OSRM reports 0..1). */
const MIN_MATCH_CONFIDENCE = 0.2;
/** Snap radius per trace point for map matching. */
const MATCH_RADIUS_M = 25;
/** Map matching is an optimisation: give up quickly so a slow OSRM doesn't delay the /route fallback. */
const MATCH_TIMEOUT_MS = 3_000;
/** Hedge /route if /match hasn't answered after this long, so a slow /match doesn't stall GPX following. */
const MATCH_HEDGE_MS = 800;

/**
 * Snaps a GPS trace to the road network with OSRM's map-matching service.
 * Resolves undefined when OSRM cannot match it (NoMatch/NoSegment/TooBig, any
 * 4xx, no matchings, confidence too low) or is down (5xx/timeout) so the caller
 * can fall back to /route. Cancellation is re-thrown.
 */
export async function fetchOsrmMatch(coords: LatLng[], opts: { signal?: AbortSignal } = {}): Promise<OsrmRoute | undefined> {
  const params = new URLSearchParams({
    overview: 'full',
    geometries: 'polyline6',
    steps: 'true',
    annotations: 'distance,duration,speed',
    radiuses: coords.map(() => MATCH_RADIUS_M).join(';'),
    gaps: 'ignore',
    tidy: 'true',
  });
  if (coords.length > 2) params.set('waypoints', `0;${coords.length - 1}`);
  try {
    const body = await fetchJson<OsrmMatchResponse>(`${OSRM_BASE}/match/v1/driving/${coordPath(coords)}?${params}`, {
      provider: OSRM_PROVIDER,
      timeoutMs: MATCH_TIMEOUT_MS,
      signal: opts.signal,
    });
    const m = body.code === 'Ok' ? body.matchings?.[0] : undefined;
    if (!m || typeof m.geometry !== 'string' || (m.confidence ?? 1) < MIN_MATCH_CONFIDENCE) return undefined;
    return toOsrmRoute(m);
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    return undefined;
  }
}

/**
 * Follows a user-supplied path (GPX): first snaps it with OSRM map matching
 * (one request, follows the recorded track), then falls back to routing
 * through evenly spaced via points with travel-direction bearings, trying
 * progressively fewer via points. Keeps the first result whose length matches
 * the path (+-12%).
 */
export async function followPathWithOsrm(path: LatLng[], signal?: AbortSignal): Promise<OsrmRoute | undefined> {
  const startedAt = Date.now();
  /** Time left of the total budget, so a slow OSRM can't stack several 12 s attempts. */
  const budgetLeftMs = () => FOLLOW_TOTAL_BUDGET_MS - (Date.now() - startedAt);
  /** Per-attempt time-out: the usual one, shrunk to what is left of the total budget. */
  const attemptTimeoutMs = () => Math.max(MIN_ATTEMPT_MS, Math.min(TIMEOUT_MS, budgetLeftMs()));
  const pts = withCumulativeDistance(path);
  const total = pts.at(-1)!.distanceM;
  const first = Math.min(25, Math.max(2, Math.ceil(total / 3000) + 1));
  let best: { route: OsrmRoute; err: number } | undefined;
  const consider = (route: OsrmRoute): boolean => {
    const err = Math.abs(route.distance - total) / Math.max(1, total);
    if (!best || err < best.err) best = { route, err };
    return err <= 0.12;
  };
  let matchedOnce = false;
  for (const n of [...new Set([first, Math.ceil(first / 2), Math.ceil(first / 4), 2])].filter((x) => x >= 2)) {
    if (matchedOnce && budgetLeftMs() < MIN_ATTEMPT_MS) break; // out of budget: keep the best result so far
    const coords: LatLng[] = [];
    const bearings: string[] = [];
    for (let i = 0; i < n; i++) {
      const d = (total * i) / (n - 1);
      const p = i === 0 ? pts[0] : i === n - 1 ? pts.at(-1)! : pointAtDistance(pts, d);
      const a = pointAtDistance(pts, Math.max(0, d - 40));
      const b = pointAtDistance(pts, Math.min(total, d + 40));
      coords.push(p);
      bearings.push(a.lat === b.lat && a.lng === b.lng ? '' : `${Math.round(bearingDeg(a, b))},60`);
    }
    if (!matchedOnce) {
      matchedOnce = true;
      // Hedge /route if /match stalls past MATCH_HEDGE_MS so a slow /match doesn't waste 3 s before falling back.
      const matchAc = new AbortController();
      const routeAc = new AbortController();
      const onOuterAbort = () => {
        matchAc.abort();
        routeAc.abort();
      };
      if (signal?.aborted) {
        onOuterAbort();
      } else {
        signal?.addEventListener('abort', onOuterAbort, { once: true });
      }
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
      let hedgedRoutePromise: Promise<OsrmRoute | undefined> | undefined;
      const startRoute = () => {
        if (!hedgedRoutePromise) {
          hedgedRoutePromise = fetchOsrmRoutes(coords, {
            bearings,
            radiuses: coords.map(() => 60),
            viaOnly: true,
            signal: routeAc.signal,
            timeoutMs: attemptTimeoutMs(),
          })
            .then(([r]) => r)
            .catch((e) => {
              if (signal?.aborted) throw e;
              return undefined;
            });
        }
        return hedgedRoutePromise;
      };
      try {
        const matchedPromise = fetchOsrmMatch(coords, { signal: matchAc.signal });
        let hedgedResult: OsrmRoute | undefined;
        const winner = await new Promise<{ kind: 'match'; route: OsrmRoute | undefined } | { kind: 'route'; route: OsrmRoute | undefined }>(
          (resolve, reject) => {
            let settled = false;
            const done = (v: { kind: 'match' | 'route'; route: OsrmRoute | undefined }) => {
              if (settled) return;
              settled = true;
              clearTimeout(hedgeTimer);
              resolve(v);
            };
            matchedPromise.then(
              (r) => done({ kind: 'match', route: r }),
              (e) => {
                if (settled) return;
                settled = true;
                clearTimeout(hedgeTimer);
                reject(e);
              },
            );
            hedgeTimer = setTimeout(() => {
              void startRoute().then(
                (r) => {
                  hedgedResult = r;
                  if (r && consider(r)) done({ kind: 'route', route: r });
                },
                () => undefined,
              );
            }, MATCH_HEDGE_MS);
          },
        );
        if (winner.kind === 'route' && winner.route) {
          matchAc.abort();
          return winner.route;
        }
        if (winner.route && consider(winner.route)) {
          routeAc.abort();
          return winner.route;
        }
        // Match didn't satisfy accuracy: reuse the hedged /route if already started, else run it now.
        const fallback = hedgedResult ?? (await startRoute());
        if (fallback && consider(fallback)) return fallback;
        continue;
      } finally {
        clearTimeout(hedgeTimer);
        signal?.removeEventListener('abort', onOuterAbort);
      }
    }
    try {
      const [route] = await fetchOsrmRoutes(coords, {
        bearings,
        radiuses: coords.map(() => 60),
        viaOnly: true,
        signal,
        timeoutMs: attemptTimeoutMs(),
      });
      if (consider(route)) return route;
    } catch (e) {
      if (signal?.aborted) throw e;
    }
  }
  return best && best.err <= 0.3 ? best.route : undefined;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

const US_LIMITS_MPH = [15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75];
const snapLimit = (mph: number) => US_LIMITS_MPH.reduce((best, v) => (Math.abs(v - mph) < Math.abs(best - mph) ? v : best));

const MOTORWAY_NAME = /\b(Freeway|Fwy|Expressway|Expy|Interstate|Turnpike|Tpke|Tollway|Thruway|Beltway)\b/i;

function isMotorwayStep(step: OsrmStep, limitMph: number): boolean {
  const ref = step.ref ? normalizeRef(step.ref) : undefined;
  if (ref?.startsWith('I-')) return true;
  if (step.maneuver.type === 'on ramp' || step.maneuver.type === 'off ramp') return true;
  if (step.name && MOTORWAY_NAME.test(step.name)) return true;
  return limitMph >= 60;
}

function roadDisplay(step: Pick<OsrmStep, 'name' | 'ref'>): string | undefined {
  const ref = step.ref ? normalizeRef(step.ref) : undefined;
  const name = step.name?.trim() ? shortRoadName(step.name) : undefined;
  if (ref && name && !name.includes(ref)) return `${name} (${ref})`;
  return name ?? ref;
}

const CARDINALS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
const cardinalWord = (b: number) => CARDINALS[Math.round((((b % 360) + 360) % 360) / 45) % 8];

export function mapOsrmManeuver(step: OsrmStep): ManeuverType {
  const { type, modifier = '' } = step.maneuver;
  const side = modifier.includes('left') ? 'left' : modifier.includes('right') ? 'right' : '';
  switch (type) {
    case 'depart':
      return 'depart';
    case 'arrive':
      return 'arrive';
    case 'merge':
    case 'on ramp':
      return 'merge';
    case 'off ramp':
      return 'exit';
    case 'fork':
      return side === 'left' ? 'keep-left' : side === 'right' ? 'keep-right' : 'straight';
    case 'roundabout':
    case 'rotary':
    case 'roundabout turn':
    case 'exit roundabout':
    case 'exit rotary':
      return 'roundabout';
    case 'turn':
    case 'end of road':
    case 'continue':
    case 'new name':
    case 'notification':
    default: {
      if (modifier === 'uturn') return 'uturn';
      if (modifier === 'straight') return 'straight';
      if (modifier.startsWith('sharp')) return side === 'left' ? 'sharp-left' : 'sharp-right';
      if (modifier.startsWith('slight')) return side === 'left' ? 'keep-left' : 'keep-right';
      if (side && (type === 'turn' || type === 'end of road')) return side === 'left' ? 'turn-left' : 'turn-right';
      if (side && type === 'continue') return side === 'left' ? 'turn-left' : 'turn-right';
      return type === 'turn' || type === 'end of road' ? 'other' : 'straight';
    }
  }
}

function instructionFor(step: OsrmStep, type: ManeuverType, opts: { isLastArrive: boolean; stopNumber: number }): string {
  const road = roadDisplay(step);
  const onto = road ? ` onto ${road}` : '';
  const toward = step.destinations ? ` toward ${step.destinations.split(':').pop()!.trim()}` : '';
  const m = step.maneuver;
  switch (m.type) {
    case 'depart':
      return `Head ${cardinalWord(m.bearing_after ?? 0)}${road ? ` on ${road}` : ''}`;
    case 'arrive':
      return opts.isLastArrive ? 'Arrive at your destination' : `Arrive at stop ${opts.stopNumber}`;
    case 'on ramp':
      return `Take the ramp${road ? ` onto ${road}` : toward}`;
    case 'off ramp':
      return `Take ${step.exits ? `exit ${step.exits.split(';')[0]}` : 'the exit'}${toward || onto}`;
    case 'fork':
      return `Keep ${m.modifier?.includes('left') ? 'left' : 'right'} at the fork${toward || onto}`;
    case 'merge':
      return `Merge${onto}`;
    case 'roundabout':
    case 'rotary':
    case 'roundabout turn':
      return `At the roundabout, take the ${ordinal(m.exit ?? 1)} exit${onto}`;
    case 'end of road':
      return `At the end of the road, turn ${m.modifier?.includes('left') ? 'left' : 'right'}${onto}`;
    default:
      break;
  }
  switch (type) {
    case 'turn-left':
    case 'turn-right':
      return `Turn ${type === 'turn-left' ? 'left' : 'right'}${onto}`;
    case 'sharp-left':
    case 'sharp-right':
      return `Make a sharp ${type === 'sharp-left' ? 'left' : 'right'}${onto}`;
    case 'keep-left':
    case 'keep-right':
      return `Bear ${type === 'keep-left' ? 'left' : 'right'}${onto}`;
    case 'uturn':
      return `Make a U-turn${onto}`;
    default:
      return road ? `Continue onto ${road}` : 'Continue straight';
  }
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

function weightedMedian(values: Array<{ v: number; w: number }>): number | undefined {
  const sorted = values.filter((x) => x.w > 0 && Number.isFinite(x.v)).sort((a, b) => a.v - b.v);
  const total = sorted.reduce((s, x) => s + x.w, 0);
  if (!total) return undefined;
  let acc = 0;
  for (const x of sorted) {
    acc += x.w;
    if (acc >= total / 2) return x.v;
  }
  return sorted.at(-1)?.v;
}

export interface NormalizedOsrm {
  candidate: RouteCandidate;
  stretches: RoadStretch[];
  /** Meters of the route whose speed limit is an estimate (all of it, for OSRM). */
  estimatedLimitM: number;
}

/**
 * Converts one OSRM route into a RouteCandidate with no traffic (the caller
 * adds simulated traffic). Distances are rescaled to our haversine geometry
 * so every section lines up with `points[].distanceM`.
 */
export function normalizeOsrmRoute(
  route: OsrmRoute,
  ctx: { id: string; flavor: RouteFlavor; departure: Date; label?: string },
): NormalizedOsrm {
  const points = withCumulativeDistance(route.geometry.coordinates.map(([lng, lat]) => ({ lat, lng })));
  const lengthM = points.at(-1)?.distanceM ?? 0;
  const scale = route.distance > 0 ? lengthM / route.distance : 1;

  // Segment speeds along the route (annotation arrays are per leg).
  const segs: Array<{ start: number; end: number; speed: number }> = [];
  let cursor = 0;
  for (const leg of route.legs) {
    const dist = leg.annotation?.distance ?? [];
    const speed = leg.annotation?.speed ?? [];
    dist.forEach((d, i) => {
      const len = d * scale;
      if (len > 0) segs.push({ start: cursor, end: cursor + len, speed: speed[i] ?? 0 });
      cursor += len;
    });
  }

  // Steps with their distance spans.
  const steps: Array<{ step: OsrmStep; start: number; end: number; legIndex: number; isLastStepOfLeg: boolean }> = [];
  cursor = 0;
  route.legs.forEach((leg, legIndex) => {
    leg.steps.forEach((step, i) => {
      const len = step.distance * scale;
      steps.push({ step, start: cursor, end: cursor + len, legIndex, isLastStepOfLeg: i === leg.steps.length - 1 });
      cursor += len;
    });
  });

  // Per-step limit estimate and road kind.
  const knownLimits: SpeedLimitSection[] = [];
  const motorway: Interval[] = [];
  const urban: Interval[] = [];
  const tunnel: Interval[] = [];
  const toll: Interval[] = [];
  const stretches: RoadStretch[] = [];
  const limitAt: Array<{ start: number; end: number; mph: number }> = [];
  let segIdx = 0;
  for (const s of steps) {
    if (s.end - s.start < 0.5) continue;
    const local: Array<{ v: number; w: number }> = [];
    while (segIdx < segs.length && segs[segIdx].end <= s.start) segIdx++;
    for (let k = segIdx; k < segs.length && segs[k].start < s.end; k++) {
      const overlap = Math.min(s.end, segs[k].end) - Math.max(s.start, segs[k].start);
      if (overlap > 0) local.push({ v: segs[k].speed, w: overlap });
    }
    const typical = weightedMedian(local) ?? s.step.distance / Math.max(1, s.step.duration);
    // The OSRM car profile drives ~80% of a tagged limit; untagged residential streets default to ~25 km/h.
    let mph = snapLimit(msToMph(typical / 0.8));
    const isMw = isMotorwayStep(s.step, mph);
    if (isMw && s.step.maneuver.type !== 'on ramp' && s.step.maneuver.type !== 'off ramp') mph = Math.min(Math.max(mph, 55), 70);
    else mph = Math.max(mph, 25);
    if (s.step.maneuver.type === 'on ramp' || s.step.maneuver.type === 'off ramp') mph = Math.min(mph, 45);
    knownLimits.push({ startDistanceM: s.start, endDistanceM: s.end, limitMs: mphToMs(mph) });
    limitAt.push({ start: s.start, end: s.end, mph });
    if (isMw) motorway.push({ start: s.start, end: s.end });
    else if (mph <= 40) urban.push({ start: s.start, end: s.end });
    if (s.step.name && /\bTunnel\b/i.test(s.step.name)) tunnel.push({ start: s.start, end: s.end });
    if (s.step.name && /\b(Toll|Turnpike|Tollway)\b/i.test(s.step.name)) toll.push({ start: s.start, end: s.end });
    stretches.push({
      name: s.step.name,
      ref: s.step.ref,
      startDistanceM: s.start,
      endDistanceM: s.end,
      ...(Array.isArray(s.step.intersections) ? { crossings: Math.max(0, s.step.intersections.length - 1) } : {}),
      ...(Number.isFinite(typical) ? { rawSpeedMs: typical } : {}),
    });
  }

  const roadSections = buildRoadSections(lengthM, { motorway, urban, tunnel, toll });
  const { sections: speedLimits } = completeSpeedLimits(knownLimits, roadSections, lengthM);
  const mphAt = (d: number) => limitAt.find((x) => d >= x.start && d <= x.end)?.mph ?? 35;

  // Maneuvers.
  const maneuvers: Maneuver[] = [];
  const legCount = route.legs.length;
  for (const s of steps) {
    const t = s.step.maneuver.type;
    if (t === 'depart' && s.legIndex > 0) continue;
    if (t === 'notification' || t === 'use lane') continue;
    const isArrive = t === 'arrive';
    const isLastArrive = isArrive && s.legIndex === legCount - 1;
    let type = mapOsrmManeuver(s.step);
    if (isArrive && !isLastArrive) type = 'waypoint';
    // Continue/new-name steps are not decisions; keep only real maneuvers.
    if (type === 'straight' && (t === 'new name' || t === 'continue')) continue;
    const d = Math.min(lengthM, s.start);
    const urbanHere = mphAt(Math.max(0, d - 30)) <= 45;
    let likelyStop = false;
    if (isArrive || type === 'uturn') likelyStop = true;
    else if (t === 'end of road') likelyStop = true;
    else if (type === 'turn-left' || type === 'sharp-left') likelyStop = true;
    else if (type === 'turn-right' || type === 'sharp-right') likelyStop = urbanHere;
    maneuvers.push({
      distanceM: d,
      type,
      instruction: instructionFor(s.step, type, { isLastArrive, stopNumber: s.legIndex + 1 }),
      ...(roadDisplay(s.step) ? { street: roadDisplay(s.step) } : {}),
      likelyStop,
    });
  }
  if (!maneuvers.length || maneuvers.at(-1)!.type !== 'arrive') {
    maneuvers.push({ distanceM: lengthM, type: 'arrive', instruction: 'Arrive at your destination', likelyStop: true });
  }
  maneuvers[maneuvers.length - 1].distanceM = lengthM;

  const duration = Math.round(route.duration);
  const arrival = new Date(ctx.departure.getTime() + duration * 1000);
  const shares = roadShares(stretches, points);
  return {
    candidate: {
      id: ctx.id,
      flavor: ctx.flavor,
      label: ctx.label ?? labelFromShares(shares, lengthM, 'OpenStreetMap route'),
      points,
      lengthM,
      travelTimeS: duration,
      noTrafficTravelTimeS: duration,
      trafficDelayS: 0,
      departureTime: ctx.departure.toISOString(),
      arrivalTime: arrival.toISOString(),
      traffic: [],
      speedLimits,
      maneuvers,
      roadSections,
      dataSource: 'simulated',
    },
    stretches,
    estimatedLimitM: lengthM,
  };
}
