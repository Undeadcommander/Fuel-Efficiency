/**
 * WORKSTREAM B: TomTom Routing API v1 (calculateRoute), Search API v2 (fuzzy
 * search, reverse geocode) and raster tiles (Map Display v1, Traffic v4).
 * Parameter names follow docs.tomtom.com "TomTom Maps" (non-Orbis) reference
 * pages, checked 2026-12. The key is read from process.env.TOMTOM_API_KEY on
 * the server only and is never logged or returned.
 */
import { withCumulativeDistance } from '../../src/shared/geo';
import { thrillLevel, THRILL_MIN_EXHILARATION } from '../../src/shared/style';
import type { GeocodeResult, TileLayer } from '../../src/shared/api';
import type {
  DrivingStyle,
  LatLng,
  Maneuver,
  ManeuverType,
  RouteCandidate,
  RouteFlavor,
  SpeedLimitSection,
  TrafficSection,
  TrafficSeverity,
  VehicleProfile,
} from '../../src/shared/types';
import {
  breakerOpen,
  buildRoadSections,
  completeSpeedLimits,
  fetchBinary,
  fetchJson,
  labelFromShares,
  WindowPacer,
  type PacerPriority,
  normalizeRef,
  roadKindAt,
  roadShares,
  shortRoadName,
  type Interval,
  type RoadStretch,
  UpstreamError,
} from './routingShared';
import { recordTomTomCall } from './tomtomUsage';

const HOST = 'https://api.tomtom.com';
const ROUTE_TIMEOUT_MS = 9_000;
const SEARCH_TIMEOUT_MS = 6_000;

/** True when a key is configured, even if calls are paused by the circuit breaker. */
export const tomtomConfigured = (): boolean => Boolean(process.env.TOMTOM_API_KEY?.trim());
/** The key to use right now, or undefined when none is configured or TomTom is paused after a 403/429. */
export const tomtomKey = (): string | undefined => (breakerOpen('tomtom') ? undefined : process.env.TOMTOM_API_KEY?.trim() || undefined);

// ---------------------------------------------------------------------------
// Response types (subset)
// ---------------------------------------------------------------------------

export interface TomTomPoint {
  latitude: number;
  longitude: number;
}

export interface TomTomSummary {
  lengthInMeters: number;
  travelTimeInSeconds: number;
  trafficDelayInSeconds?: number;
  trafficLengthInMeters?: number;
  departureTime?: string;
  arrivalTime?: string;
  noTrafficTravelTimeInSeconds?: number;
  historicTrafficTravelTimeInSeconds?: number;
  liveTrafficIncidentsTravelTimeInSeconds?: number;
  fuelConsumptionInLiters?: number;
  batteryConsumptionInkWh?: number;
}

export interface TomTomSection {
  startPointIndex: number;
  endPointIndex: number;
  sectionType: string;
  simpleCategory?: 'JAM' | 'ROAD_WORK' | 'ROAD_CLOSURE' | 'OTHER' | string;
  effectiveSpeedInKmh?: number;
  delayInSeconds?: number;
  magnitudeOfDelay?: number;
  tec?: { effectCode?: number; causes?: Array<{ mainCauseCode?: number; subCauseCode?: number }> };
  maxSpeedLimitInKmh?: number;
  importantRoadStretchIndex?: number;
  streetName?: { text?: string };
  roadNumbers?: Array<{ text?: string }>;
}

export interface TomTomInstruction {
  routeOffsetInMeters: number;
  travelTimeInSeconds?: number;
  point?: TomTomPoint;
  pointIndex?: number;
  instructionType?: string;
  maneuver?: string;
  junctionType?: 'REGULAR' | 'ROUNDABOUT' | 'BIFURCATION' | string;
  turnAngleInDecimalDegrees?: number;
  street?: string;
  roadNumbers?: string[];
  signpostText?: string;
  exitNumber?: string;
  message?: string;
}

export interface TomTomLeg {
  summary?: TomTomSummary;
  points?: TomTomPoint[];
  /** Present when routeRepresentation=encodedPolyline (compact ~5 B/pt vs ~44 B/pt JSON objects). */
  encodedPolyline?: string;
  /** Decimal precision of encodedPolyline (default 5 if omitted; TomTom v1 returns 5 or 6). */
  encodedPolylinePrecision?: number;
}

export interface TomTomRoute {
  summary: TomTomSummary;
  legs: TomTomLeg[];
  sections?: TomTomSection[];
  guidance?: { instructions?: TomTomInstruction[] };
  /** With extendedRouteRepresentation=distance,travelTime: run-length progress (speed is constant between entries). */
  progress?: Array<{ pointIndex: number; distanceInMeters?: number; travelTimeInSeconds?: number }>;
}

export interface TomTomRouteResponse {
  formatVersion?: string;
  routes: TomTomRoute[];
}

// ---------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------

export const SECTION_TYPES = ['traffic', 'speedLimit', 'motorway', 'urban', 'tunnel', 'toll', 'unpaved', 'importantRoadStretch'] as const;

/** Consumption-model query params for TomTom (empty when the profile can't be expressed). */
export function consumptionParams(vehicle: VehicleProfile): Array<[string, string]> {
  const electric = vehicle.fuel.unit === 'kWh';
  const liquid = vehicle.fuel.unit === 'L';
  if (!electric && !liquid) return [];
  // 1-25 points, unique speeds in [0, 255], consumption >= 0.01, last >= penultimate.
  const bySpeed = new Map<number, number>();
  for (const p of vehicle.constantSpeedConsumption ?? []) {
    if (!Number.isFinite(p.speedKmh) || !Number.isFinite(p.per100km)) continue;
    const s = Math.round(Math.min(255, Math.max(1, p.speedKmh)));
    bySpeed.set(s, Math.max(0.01, p.per100km));
  }
  let curve = [...bySpeed.entries()].sort((a, b) => a[0] - b[0]);
  if (curve.length > 25) curve = curve.filter((_, i) => i % Math.ceil(curve.length / 25) === 0 || i === curve.length - 1).slice(-25);
  if (!curve.length) return [];
  if (curve.length >= 2 && curve.at(-1)![1] < curve.at(-2)![1]) curve[curve.length - 1][1] = curve.at(-2)![1];
  const encoded = curve.map(([s, c]) => `${s},${Math.round(c * 1000) / 1000}`).join(':');
  const weight = Math.round(Math.min(40_000, Math.max(500, vehicle.massKg || 1500)));
  const eff = Math.min(0.95, Math.max(0.05, vehicle.drivetrainEfficiency || (electric ? 0.85 : 0.28)));
  const params: Array<[string, string]> = [['vehicleWeight', String(weight)]];
  if (electric) {
    const accel = Math.min(0.95, Math.max(0.3, eff * 0.8));
    const decel = Math.min(1 / accel, vehicle.regenCapable ? 0.9 : 0.4);
    const up = Math.min(0.95, Math.max(0.3, eff * 0.86));
    const down = Math.min(1 / up, vehicle.regenCapable ? 0.73 : 0.35);
    params.push(
      ['constantSpeedConsumptionInkWhPerHundredkm', encoded],
      ['accelerationEfficiency', accel.toFixed(2)],
      ['decelerationEfficiency', decel.toFixed(2)],
      ['uphillEfficiency', up.toFixed(2)],
      ['downhillEfficiency', down.toFixed(2)],
    );
  } else {
    const accel = Math.min(0.5, Math.max(0.12, eff * 1.1));
    const decel = Math.min(1 / accel, vehicle.regenCapable ? 0.9 : 0.83);
    const up = Math.min(0.5, Math.max(0.12, eff));
    const down = Math.min(1 / up, vehicle.regenCapable ? 0.6 : 0.51);
    params.push(
      ['constantSpeedConsumptionInLitersPerHundredkm', encoded],
      ['fuelEnergyDensityInMJoulesPerLiter', String(Math.max(1, vehicle.fuel.energyMjPerUnit || (vehicle.fuel.kind === 'diesel' ? 35.8 : 34.2)))],
      ['accelerationEfficiency', accel.toFixed(2)],
      ['decelerationEfficiency', decel.toFixed(2)],
      ['uphillEfficiency', up.toFixed(2)],
      ['downhillEfficiency', down.toFixed(2)],
    );
  }
  return params;
}

export interface RouteQueryOptions {
  flavor: Exclude<RouteFlavor, 'shortest'> | 'shortest';
  style: DrivingStyle;
  vehicle?: VehicleProfile;
  /** ISO time; omit for "now" (live traffic). */
  departAt?: string;
  includeConsumption: boolean;
  maxAlternatives?: number;
}

export { thrillLevel, THRILL_MIN_EXHILARATION };

/** Query parameters for calculateRoute (without the key). Repeated params use repeated keys. */
export function buildRouteQuery(o: RouteQueryOptions): URLSearchParams {
  const q = new URLSearchParams();
  const routeType = o.flavor === 'fixed' ? 'fastest' : o.flavor;
  q.set('routeType', routeType);
  if (routeType === 'thrilling') {
    // An explicit thrilling request (callers normally skip it when the style's level is 'off') still needs a valid value.
    const level = thrillLevel(o.style) === 'high' ? 'high' : 'normal';
    q.set('hilliness', level);
    q.set('windingness', level);
  }
  q.set('traffic', 'true');
  if (o.departAt) q.set('departAt', o.departAt);
  q.set('computeTravelTimeFor', 'all');
  // encodedPolyline shrinks upstream TomTom geometry ~85-90% with identical 1:1 point indices for sections & progress.
  q.set('routeRepresentation', 'encodedPolyline');
  q.set('instructionsType', 'text');
  q.set('language', 'en-US');
  q.set('travelMode', 'car');
  // Per-point expected travel time: locates typical/predicted congestion that isn't an incident.
  q.append('extendedRouteRepresentation', 'distance');
  q.append('extendedRouteRepresentation', 'travelTime');
  for (const s of SECTION_TYPES) q.append('sectionType', s);
  // The app is US-only: never route through Canada or Mexico when a US road route exists.
  q.append('avoid', 'borderCrossings');
  if (o.style.preferences.avoidHighways) q.append('avoid', 'motorways');
  if (o.style.preferences.avoidTolls) q.append('avoid', 'tollRoads');
  if (o.maxAlternatives) q.set('maxAlternatives', String(Math.min(5, o.maxAlternatives)));
  const electric = o.vehicle?.fuel.unit === 'kWh';
  q.set('vehicleEngineType', electric ? 'electric' : 'combustion');
  if (o.includeConsumption && o.vehicle) for (const [k, v] of consumptionParams(o.vehicle)) q.set(k, v);
  return q;
}

/** RFC 3339 without milliseconds, as TomTom's examples use. */
export const tomtomDateTime = (iso: string) => new Date(iso).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * TomTom's free tier allows about 5 routing queries per second. One route request makes 2-3 calls at once,
 * so two requests close together used to draw a per-second 429, which paused live traffic for everyone
 * for a minute. A sliding window lets at most ROUTE_QPS_LIMIT calls start in any second (a 2-3 call plan
 * goes out as one burst, ROUTE_MIN_GAP_MS apart, instead of a 220 ms-per-call stagger), and a 429 is
 * retried once before giving up.
 */
export const ROUTE_QPS_LIMIT = 4;
export const ROUTE_QPS_WINDOW_MS = 1_000;
export const ROUTE_MIN_GAP_MS = 25;
function effectiveQpsLimit(): number {
  const raw = Number(process.env.TOMTOM_QPS_LIMIT);
  return Number.isFinite(raw) && raw >= 1 ? Math.min(50, Math.floor(raw)) : ROUTE_QPS_LIMIT;
}
let routePace = new WindowPacer(effectiveQpsLimit(), ROUTE_QPS_WINDOW_MS, 24, ROUTE_MIN_GAP_MS);

/** Test hook: a fresh routing pacer (no recent calls, empty queue). */
export function resetTomTomPacer(): void {
  routePace = new WindowPacer(effectiveQpsLimit(), ROUTE_QPS_WINDOW_MS, 24, ROUTE_MIN_GAP_MS);
}
/** Retry delay = base + random jitter, so loops that failed together don't retry together. */
const RATE_LIMIT_RETRY_MS = 1100;
const RATE_LIMIT_JITTER_MS = 700;
const TRANSIENT_RETRY_MS = 400;
const TRANSIENT_JITTER_MS = 400;

/** TomTom can't be used right now: no key, the circuit breaker is open, or the key/quota was refused. */
export class TomTomUnavailableError extends Error {
  constructor(message = 'TomTom is not configured') {
    super(message);
    this.name = 'TomTomUnavailableError';
  }
}

/** True for "this request was cancelled by us" (as opposed to a provider time-out or network failure). */
const isCancelled = (err: UpstreamError) => /cancelled/i.test(err.message);

/** True for "TomTom did not answer within N s" (fetchJson's time-out message). A hung upstream is not retried. */
const isTimedOut = (err: UpstreamError) => /did not answer within/i.test(err.message);

/**
 * Milliseconds to wait before the single retry of a failed routing call, or undefined when it must not be
 * retried. 429 -> 1100 + 0..700; 502/503/504 and network errors -> 400 + 0..400. Never 400/403/404, and never
 * a time-out (a request that hung for the whole timeout would only hang again and double the wait).
 * Math.random is only called here (inside a function), never at module scope.
 */
function retryDelayMs(err: unknown): number | undefined {
  if (!(err instanceof UpstreamError)) return undefined;
  if (err.status === 429) return RATE_LIMIT_RETRY_MS + Math.random() * RATE_LIMIT_JITTER_MS;
  const transient =
    err.status === 502 || err.status === 503 || err.status === 504 || (err.status === undefined && !isCancelled(err) && !isTimedOut(err));
  return transient ? TRANSIENT_RETRY_MS + Math.random() * TRANSIENT_JITTER_MS : undefined;
}

export async function calculateRoute(
  locations: LatLng[],
  query: URLSearchParams,
  opts: { supportingPoints?: LatLng[]; signal?: AbortSignal; timeoutMs?: number; maxRetries?: number; priority?: PacerPriority } = {},
): Promise<TomTomRouteResponse> {
  const priority = opts.priority ?? 'foreground';
  const maxRetries = opts.maxRetries ?? 1;
  await routePace.wait(opts.signal, priority);
  try {
    return await calculateRouteOnce(locations, query, opts);
  } catch (err) {
    if (opts.signal?.aborted || maxRetries <= 0) throw err;
    const delay = retryDelayMs(err);
    if (delay === undefined) throw err;
    await sleep(delay, opts.signal);
    await routePace.wait(opts.signal, priority);
    return calculateRouteOnce(locations, query, opts);
  }
}

const NO_ROUTE_CODES = new Set(['MAP_MATCHING_FAILURE', 'NO_ROUTE_FOUND', 'CANNOT_RESTORE_BASEROUTE']);

/**
 * TomTom is unusable for this call: not configured / breaker open, key refused (403), or still rate-limited
 * (429) after calculateRoute's retry. Callers should stop sending more requests and fall back.
 */
export function isTomTomUnavailable(err: unknown): boolean {
  if (err instanceof TomTomUnavailableError) return true;
  return err instanceof UpstreamError && (err.status === 403 || err.status === 429);
}

/**
 * TomTom answered but could not route these points (HTTP 400, or a known no-route provider code):
 * "this skeleton has no route", not "TomTom is broken".
 */
export function isNoRouteError(err: unknown): boolean {
  if (!(err instanceof UpstreamError)) return false;
  if (err.status === 403 || err.status === 429) return false;
  if (err.status === 400) return true;
  return err.providerCode !== undefined && NO_ROUTE_CODES.has(err.providerCode);
}

/** Short, log-safe summary of a routing failure ("429", "400 MAP_MATCHING_FAILURE", "timeout"...). No URL, no key. */
export function describeRoutingError(err: unknown): string {
  if (err instanceof TomTomUnavailableError) return 'unavailable';
  if (err instanceof UpstreamError) {
    if (err.status !== undefined) {
      const code = err.providerCode && /^[A-Za-z0-9_]{1,48}$/.test(err.providerCode) ? ` ${err.providerCode}` : '';
      return `${err.status}${code}`;
    }
    if (isCancelled(err)) return 'aborted';
    if (/did not answer/i.test(err.message)) return 'timeout';
    if (/unreachable/i.test(err.message)) return 'unreachable';
    if (/invalid json/i.test(err.message)) return 'invalid response';
    return 'upstream error';
  }
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) return err.name === 'AbortError' ? 'aborted' : 'timeout';
  return 'error';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new UpstreamError('TomTom routing request was cancelled', 'TomTom routing'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new UpstreamError('TomTom routing request was cancelled', 'TomTom routing'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function calculateRouteOnce(
  locations: LatLng[],
  query: URLSearchParams,
  opts: { supportingPoints?: LatLng[]; signal?: AbortSignal; timeoutMs?: number },
): Promise<TomTomRouteResponse> {
  const key = tomtomKey();
  if (!key) throw new TomTomUnavailableError('TomTom is not configured');
  const loc = locations.map((p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`).join(':');
  const q = new URLSearchParams(query);
  q.set('key', key);
  const url = `${HOST}/routing/1/calculateRoute/${loc}/json?${q}`;
  recordTomTomCall('routing');
  const init: RequestInit | undefined = opts.supportingPoints
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          supportingPoints: opts.supportingPoints.map((p) => ({
            latitude: Math.round(p.lat * 1e6) / 1e6,
            longitude: Math.round(p.lng * 1e6) / 1e6,
          })),
        }),
      }
    : undefined;
  return fetchJson<TomTomRouteResponse>(url, {
    provider: 'TomTom routing',
    timeoutMs: opts.timeoutMs ?? ROUTE_TIMEOUT_MS,
    init,
    signal: opts.signal,
  });
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

const MANEUVERS: Record<string, ManeuverType> = {
  DEPART: 'depart',
  ARRIVE: 'arrive',
  ARRIVE_LEFT: 'arrive',
  ARRIVE_RIGHT: 'arrive',
  WAYPOINT_REACHED: 'waypoint',
  WAYPOINT_LEFT: 'waypoint',
  WAYPOINT_RIGHT: 'waypoint',
  STRAIGHT: 'straight',
  FOLLOW: 'straight',
  KEEP_RIGHT: 'keep-right',
  BEAR_RIGHT: 'keep-right',
  KEEP_LEFT: 'keep-left',
  BEAR_LEFT: 'keep-left',
  TURN_RIGHT: 'turn-right',
  TURN_LEFT: 'turn-left',
  SHARP_RIGHT: 'sharp-right',
  SHARP_LEFT: 'sharp-left',
  MAKE_UTURN: 'uturn',
  TRY_MAKE_UTURN: 'uturn',
  ENTER_MOTORWAY: 'merge',
  ENTER_FREEWAY: 'merge',
  ENTER_HIGHWAY: 'merge',
  ENTRANCE_RAMP: 'merge',
  TAKE_EXIT: 'exit',
  MOTORWAY_EXIT_LEFT: 'exit',
  MOTORWAY_EXIT_RIGHT: 'exit',
  ROUNDABOUT_CROSS: 'roundabout',
  ROUNDABOUT_RIGHT: 'roundabout',
  ROUNDABOUT_LEFT: 'roundabout',
  ROUNDABOUT_BACK: 'roundabout',
  TAKE_FERRY: 'other',
  SWITCH_PARALLEL_ROAD: 'other',
  SWITCH_MAIN_ROAD: 'other',
};

export const mapTomTomManeuver = (code: string | undefined): ManeuverType => (code ? (MANEUVERS[code] ?? 'other') : 'other');

/**
 * Likely full stop: arrival/waypoints, U-turns, turns at regular junctions in
 * urban areas, and left/sharp turns anywhere (crossing traffic). Ramps,
 * exits, keeps, merges and roundabouts flow.
 */
export function likelyStopFor(type: ManeuverType, junction: string | undefined, urban: boolean): boolean {
  if (type === 'arrive' || type === 'waypoint' || type === 'uturn') return true;
  const isTurn = type === 'turn-left' || type === 'turn-right' || type === 'sharp-left' || type === 'sharp-right';
  if (!isTurn || junction === 'ROUNDABOUT' || junction === 'BIFURCATION') return false;
  return urban || type === 'turn-left' || type === 'sharp-left';
}

/** TPEG2-TEC main cause codes worth naming. */
const TEC_CAUSES: Record<number, string> = {
  2: 'accident',
  3: 'roadwork',
  4: 'lane closure',
  5: 'impassable road',
  9: 'hazardous conditions',
  10: 'debris on the road',
  13: 'broken-down vehicle',
  17: 'severe weather',
  23: 'major event',
  26: 'slow vehicles',
};

export function trafficSeverity(s: Pick<TomTomSection, 'simpleCategory' | 'magnitudeOfDelay' | 'effectiveSpeedInKmh'>): TrafficSeverity {
  if (s.simpleCategory === 'ROAD_CLOSURE') return 'closed';
  if (s.simpleCategory === 'ROAD_WORK') return 'roadwork';
  switch (s.magnitudeOfDelay) {
    case 1:
      return 'slow';
    case 2:
      return 'queuing';
    case 3:
      return 'stationary';
    case 4:
      return s.simpleCategory === 'JAM' ? 'stationary' : 'closed';
    default: {
      const v = s.effectiveSpeedInKmh;
      if (v === undefined) return s.simpleCategory === 'JAM' ? 'queuing' : 'unknown';
      return v < 10 ? 'stationary' : v < 30 ? 'queuing' : 'slow';
    }
  }
}

const SEVERITY_TEXT: Record<TrafficSeverity, string> = {
  slow: 'Slow traffic',
  queuing: 'Queuing traffic',
  stationary: 'Stationary traffic',
  closed: 'Road closed',
  roadwork: 'Roadwork',
  unknown: 'Traffic',
};

/**
 * Turns TomTom's run-length `progress` (constant speed between entries) into
 * "expected congestion" sections: stretches of >= 400 m on motorways/rural
 * roads where the expected speed is well below free flow (posted limit), or
 * crawling city streets. Skips anything already covered by an incident.
 */
export function congestionFromProgress(
  progress: NonNullable<TomTomRoute['progress']>,
  ctx: {
    distanceAtIndex: (i: number) => number;
    /** Scales provider meters to our geometry's meters. */
    providerToRoute: number;
    speedLimits: SpeedLimitSection[];
    roadSections: RouteCandidate['roadSections'];
    incidents: TrafficSection[];
    roadNameAt: (d: number) => string | undefined;
  },
): TrafficSection[] {
  const pieces: Array<{ start: number; end: number; time: number; freeTime: number }> = [];
  const baseRoads = ctx.roadSections.filter((s) => s.kind === 'motorway' || s.kind === 'urban' || s.kind === 'rural');
  let slIdx = 0;
  let rsIdx = 0;
  for (let k = 1; k < progress.length; k++) {
    const a = progress[k - 1];
    const b = progress[k];
    if (a.travelTimeInSeconds === undefined || b.travelTimeInSeconds === undefined) continue;
    const start = ctx.distanceAtIndex(a.pointIndex);
    const end = ctx.distanceAtIndex(b.pointIndex);
    const len =
      a.distanceInMeters !== undefined && b.distanceInMeters !== undefined
        ? (b.distanceInMeters - a.distanceInMeters) * ctx.providerToRoute
        : end - start;
    const time = b.travelTimeInSeconds - a.travelTimeInSeconds;
    if (!(end > start) || !(len > 0) || !(time > 0)) continue;
    const mid = (start + end) / 2;
    while (rsIdx > 0 && baseRoads[rsIdx].startDistanceM > mid) rsIdx--;
    while (rsIdx < baseRoads.length - 1 && baseRoads[rsIdx].endDistanceM < mid) rsIdx++;
    const rs = baseRoads[rsIdx];
    const kind = rs && mid >= rs.startDistanceM && mid <= rs.endDistanceM ? rs.kind : 'rural';
    while (slIdx > 0 && ctx.speedLimits[slIdx].startDistanceM > mid) slIdx--;
    while (slIdx < ctx.speedLimits.length - 1 && ctx.speedLimits[slIdx].endDistanceM < mid) slIdx++;
    const sl = ctx.speedLimits[slIdx];
    const limit = sl && mid >= sl.startDistanceM && mid <= sl.endDistanceM ? sl.limitMs : 20;
    const free = limit * (kind === 'motorway' ? 0.95 : kind === 'urban' ? 0.7 : 0.85);
    const ratio = len / time / free;
    // City streets are slowed by signals anyway; only flag them when crawling.
    const congested = kind === 'urban' ? ratio < 0.3 : ratio < 0.65;
    if (!congested) continue;
    const last = pieces.at(-1);
    if (last && Math.abs(last.end - start) < 1) {
      last.end = end;
      last.time += time;
      last.freeTime += len / free;
    } else pieces.push({ start, end, time, freeTime: len / free });
  }
  const overlaps = (s: number, e: number) => ctx.incidents.some((t) => t.startDistanceM < e && t.endDistanceM > s);
  return pieces
    .filter((p) => p.end - p.start >= 400 && p.time - p.freeTime >= 15 && !overlaps(p.start, p.end))
    .map((p) => {
      const ratio = p.freeTime / p.time;
      const severity: TrafficSeverity = ratio < 0.22 ? 'stationary' : ratio < 0.5 ? 'queuing' : 'slow';
      const delay = Math.round(p.time - p.freeTime);
      const road = ctx.roadNameAt((p.start + p.end) / 2);
      return {
        startDistanceM: p.start,
        endDistanceM: p.end,
        delaySeconds: delay,
        severity,
        averageSpeedMs: Math.round(((p.end - p.start) / p.time) * 10) / 10,
        description: `${SEVERITY_TEXT[severity]} expected${road ? ` on ${road}` : ''}${delay >= 60 ? ` +${Math.round(delay / 60)} min` : ''}`,
      };
    });
}

export interface NormalizedTomTom {
  candidate: RouteCandidate;
  stretches: RoadStretch[];
  /** Meters of the route with no posted limit from TomTom (filled with conservative defaults). */
  estimatedLimitM: number;
}

/** Decodes a TomTom encodedPolyline string at the given decimal precision (typically 5 or 6). */
export function decodeTomTomPolyline(encoded: string, precision = 5): LatLng[] {
  const factor = 10 ** (Number.isFinite(precision) && precision >= 1 && precision <= 8 ? precision : 5);
  const out: LatLng[] = [];
  const n = encoded.length;
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = (): number | undefined => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      if (i >= n) return undefined;
      byte = encoded.charCodeAt(i++) - 63;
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
    out.push({ lat: lat / factor, lng: lng / factor });
  }
  return out;
}

function extractLegPoints(legs: readonly TomTomLeg[]): LatLng[] {
  const out: LatLng[] = [];
  for (const leg of legs) {
    if (typeof leg.encodedPolyline === 'string' && leg.encodedPolyline.length > 0) {
      for (const p of decodeTomTomPolyline(leg.encodedPolyline, leg.encodedPolylinePrecision ?? 5)) out.push(p);
    } else if (Array.isArray(leg.points)) {
      for (const p of leg.points) out.push({ lat: p.latitude, lng: p.longitude });
    }
  }
  return out;
}

export function normalizeTomTomRoute(
  route: TomTomRoute,
  ctx: { id: string; flavor: RouteFlavor; departure: Date; label?: string },
): NormalizedTomTom {
  const points = withCumulativeDistance(extractLegPoints(route.legs));
  const lengthM = points.at(-1)?.distanceM ?? 0;
  const last = Math.max(0, points.length - 1);
  const dAt = (i: number | undefined) => points[Math.min(last, Math.max(0, i ?? 0))]?.distanceM ?? 0;
  const providerLen = route.summary.lengthInMeters || lengthM;
  const offsetToD = (offset: number) => Math.min(lengthM, (offset * lengthM) / Math.max(1, providerLen));

  const sections = route.sections ?? [];
  const spans = (type: string): Interval[] =>
    sections.filter((s) => s.sectionType === type).map((s) => ({ start: dAt(s.startPointIndex), end: dAt(s.endPointIndex) }));
  const roadSections = buildRoadSections(lengthM, {
    motorway: spans('MOTORWAY'),
    urban: spans('URBAN'),
    tunnel: spans('TUNNEL'),
    toll: [...spans('TOLL'), ...spans('TOLL_ROAD')],
    unpaved: spans('UNPAVED'),
  });

  // Guidance -> maneuvers + road stretches.
  const instructions = route.guidance?.instructions ?? [];
  const stretches: RoadStretch[] = [];
  const maneuvers: Maneuver[] = [];
  instructions.forEach((ins, i) => {
    const d = ins.pointIndex !== undefined ? dAt(ins.pointIndex) : offsetToD(ins.routeOffsetInMeters);
    const next = instructions[i + 1];
    const nextD = next ? (next.pointIndex !== undefined ? dAt(next.pointIndex) : offsetToD(next.routeOffsetInMeters)) : lengthM;
    const ref = ins.roadNumbers?.[0];
    if (nextD > d) stretches.push({ name: ins.street, ref, startDistanceM: d, endDistanceM: nextD });
    if (ins.instructionType === 'DIRECTION_INFO') return;
    const type = mapTomTomManeuver(ins.maneuver);
    if (type === 'straight' && ins.instructionType === 'ROAD_CHANGE' && ins.junctionType !== 'REGULAR') return;
    const street = ref ? normalizeRef(ref) : ins.street ? shortRoadName(ins.street) : undefined;
    const urban = roadKindAt(roadSections, Math.max(0, d - 20)) === 'urban';
    maneuvers.push({
      distanceM: d,
      type,
      instruction: ins.message?.replace(/<[^>]+>/g, '') || defaultInstruction(type, street),
      ...(street ? { street } : {}),
      likelyStop: likelyStopFor(type, ins.junctionType, urban),
    });
  });
  if (!maneuvers.length || maneuvers.at(-1)!.type !== 'arrive') {
    maneuvers.push({ distanceM: lengthM, type: 'arrive', instruction: 'Arrive at your destination', likelyStop: true });
  }
  maneuvers[maneuvers.length - 1].distanceM = lengthM;

  // Important road stretches (when provided) are the best label source.
  const important = sections
    .filter((s) => s.sectionType === 'IMPORTANT_ROAD_STRETCH')
    .map((s) => ({
      name: s.streetName?.text,
      ref: s.roadNumbers?.[0]?.text,
      startDistanceM: dAt(s.startPointIndex),
      endDistanceM: dAt(s.endPointIndex),
    }));
  let stretchIdx = 0;
  const roadNameAt = (d: number) => {
    if (!stretches.length) return undefined;
    if (stretchIdx >= stretches.length || stretches[stretchIdx].startDistanceM > d) stretchIdx = 0;
    while (stretchIdx < stretches.length - 1 && stretches[stretchIdx].endDistanceM <= d) stretchIdx++;
    const s = stretches[stretchIdx];
    const hit = s && d >= s.startDistanceM && d < s.endDistanceM ? s : stretches.find((x) => d >= x.startDistanceM && d < x.endDistanceM);
    return hit ? ((hit.ref && normalizeRef(hit.ref)) ?? (hit.name ? shortRoadName(hit.name) : undefined)) : undefined;
  };

  // Traffic.
  const traffic: TrafficSection[] = sections
    .filter((s) => s.sectionType === 'TRAFFIC')
    .map((s) => {
      const severity = trafficSeverity(s);
      const start = dAt(s.startPointIndex);
      const end = dAt(s.endPointIndex);
      const cause = s.tec?.causes?.map((c) => (c.mainCauseCode ? TEC_CAUSES[c.mainCauseCode] : undefined)).find(Boolean);
      const road = roadNameAt((start + end) / 2);
      const delay = Math.max(0, Math.round(s.delayInSeconds ?? 0));
      const description = [
        `${SEVERITY_TEXT[severity]}${cause && !SEVERITY_TEXT[severity].toLowerCase().includes(cause) ? ` (${cause})` : ''}`,
        road ? `on ${road}` : undefined,
        delay >= 60 ? `+${Math.round(delay / 60)} min` : undefined,
      ]
        .filter(Boolean)
        .join(' ');
      return {
        startDistanceM: start,
        endDistanceM: end,
        delaySeconds: delay,
        severity,
        ...(s.effectiveSpeedInKmh !== undefined ? { averageSpeedMs: Math.round((s.effectiveSpeedInKmh / 3.6) * 10) / 10 } : {}),
        description,
      };
    })
    .filter((t) => t.endDistanceM > t.startDistanceM);

  // Speed limits (fill gaps conservatively).
  const known: SpeedLimitSection[] = sections
    .filter((s) => s.sectionType === 'SPEED_LIMIT' && (s.maxSpeedLimitInKmh ?? 0) > 0)
    .map((s) => ({ startDistanceM: dAt(s.startPointIndex), endDistanceM: dAt(s.endPointIndex), limitMs: s.maxSpeedLimitInKmh! / 3.6 }));
  const { sections: speedLimits, estimatedM } = completeSpeedLimits(known, roadSections, lengthM);

  // Typical/predicted congestion (not an incident) from per-point travel times.
  const expected = congestionFromProgress(route.progress ?? [], {
    distanceAtIndex: dAt,
    providerToRoute: lengthM / Math.max(1, providerLen),
    speedLimits,
    roadSections,
    incidents: traffic,
    roadNameAt,
  });
  traffic.push(...expected);
  traffic.sort((a, b) => a.startDistanceM - b.startDistanceM);

  const sum = route.summary;
  const travelTimeS = Math.round(sum.travelTimeInSeconds);
  const incidentDelay = Math.max(0, Math.round(sum.trafficDelayInSeconds ?? 0));
  const noTraffic = Math.round(sum.noTrafficTravelTimeInSeconds ?? Math.max(0, travelTimeS - incidentDelay));
  // trafficDelayInSeconds only counts live incidents; typical/predicted congestion is inside travelTime.
  const trafficDelayS = Math.max(incidentDelay, travelTimeS - noTraffic);
  const departure = sum.departureTime ? new Date(sum.departureTime) : ctx.departure;
  const arrival = sum.arrivalTime ? new Date(sum.arrivalTime) : new Date(departure.getTime() + travelTimeS * 1000);
  const providerFuelEstimate =
    sum.fuelConsumptionInLiters !== undefined
      ? { liters: sum.fuelConsumptionInLiters }
      : sum.batteryConsumptionInkWh !== undefined
        ? { kWh: sum.batteryConsumptionInkWh }
        : undefined;

  const shares = roadShares(important.length ? important : stretches, points);
  return {
    candidate: {
      id: ctx.id,
      flavor: ctx.flavor,
      label: ctx.label ?? labelFromShares(shares, lengthM, 'TomTom route'),
      points,
      lengthM,
      travelTimeS,
      noTrafficTravelTimeS: noTraffic,
      trafficDelayS,
      departureTime: (Number.isNaN(departure.getTime()) ? ctx.departure : departure).toISOString(),
      arrivalTime: (Number.isNaN(arrival.getTime()) ? new Date(ctx.departure.getTime() + travelTimeS * 1000) : arrival).toISOString(),
      traffic,
      speedLimits,
      maneuvers,
      roadSections,
      ...(providerFuelEstimate ? { providerFuelEstimate } : {}),
      dataSource: 'tomtom',
    },
    stretches,
    estimatedLimitM: estimatedM,
  };
}

function defaultInstruction(type: ManeuverType, street?: string): string {
  const onto = street ? ` onto ${street}` : '';
  switch (type) {
    case 'depart':
      return `Depart${street ? ` on ${street}` : ''}`;
    case 'arrive':
      return 'Arrive at your destination';
    case 'waypoint':
      return 'Arrive at your stop';
    case 'merge':
      return `Merge${onto}`;
    case 'exit':
      return `Take the exit${onto}`;
    case 'roundabout':
      return `Take the roundabout${onto}`;
    case 'uturn':
      return 'Make a U-turn';
    default:
      return `${type.replace('-', ' ')}${onto}`.replace(/^./, (c) => c.toUpperCase());
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

interface TomTomSearchResult {
  type?: string;
  id?: string;
  poi?: { name?: string };
  address?: { freeformAddress?: string; countryCode?: string; municipality?: string; countrySubdivision?: string };
  position?: { lat: number; lon: number };
}

const KIND: Record<string, string> = {
  POI: 'POI',
  Street: 'Street',
  Geography: 'Place',
  'Point Address': 'Address',
  'Address Range': 'Address',
  'Cross Street': 'Intersection',
};

export function normalizeTomTomSearch(results: TomTomSearchResult[]): GeocodeResult[] {
  return results
    .filter((r) => r.position && Number.isFinite(r.position.lat) && Number.isFinite(r.position.lon))
    .filter((r) => !r.address?.countryCode || r.address.countryCode === 'US')
    .map((r, i) => {
      const addr = r.address?.freeformAddress ?? '';
      const label = r.poi?.name ? (addr ? `${r.poi.name}, ${addr}` : r.poi.name) : addr || 'Unnamed place';
      return { id: r.id ?? `tt-${i}`, label, kind: KIND[r.type ?? ''] ?? 'Place', lat: r.position!.lat, lng: r.position!.lon };
    });
}

export async function tomtomSearch(q: string, near: LatLng | undefined, signal?: AbortSignal): Promise<GeocodeResult[]> {
  const key = tomtomKey();
  if (!key) throw new Error('TomTom is not configured');
  const params = new URLSearchParams({ key, typeahead: 'true', limit: '6', countrySet: 'US', language: 'en-US' });
  if (near) {
    params.set('lat', near.lat.toFixed(5));
    params.set('lon', near.lng.toFixed(5));
  }
  recordTomTomCall('search');
  const body = await fetchJson<{ results?: TomTomSearchResult[] }>(
    `${HOST}/search/2/search/${encodeURIComponent(q)}.json?${params}`,
    { provider: 'TomTom search', timeoutMs: SEARCH_TIMEOUT_MS, signal },
  );
  return normalizeTomTomSearch(body.results ?? []);
}

export async function tomtomReverse(p: LatLng, signal?: AbortSignal): Promise<{ label?: string; countryCode?: string }> {
  const key = tomtomKey();
  if (!key) throw new Error('TomTom is not configured');
  const params = new URLSearchParams({ key, language: 'en-US', radius: '200' });
  recordTomTomCall('search');
  const body = await fetchJson<{ addresses?: Array<{ address?: { freeformAddress?: string; countryCode?: string } }> }>(
    `${HOST}/search/2/reverseGeocode/${p.lat.toFixed(6)},${p.lng.toFixed(6)}.json?${params}`,
    { provider: 'TomTom reverse geocode', timeoutMs: SEARCH_TIMEOUT_MS, signal },
  );
  const a = body.addresses?.[0]?.address;
  return { label: a?.freeformAddress, countryCode: a?.countryCode };
}

// ---------------------------------------------------------------------------
// Traffic incidents (spirited-drive conditions)
// ---------------------------------------------------------------------------

/** Raw TomTom Incident Details v5 feature (only the fields we ask for). */
export interface TomTomIncident {
  type?: string;
  geometry?: { type?: string; coordinates?: unknown };
  properties?: {
    id?: string;
    iconCategory?: number | string;
    magnitudeOfDelay?: number | string;
    events?: Array<{ description?: string; code?: number; iconCategory?: number | string }>;
    from?: string;
    to?: string;
    delay?: number;
    roadNumbers?: string[];
  };
}

/** TomTom's incident bbox may cover at most 10,000 km². */
export const INCIDENT_BBOX_MAX_KM2 = 10_000;
const INCIDENT_FIELDS =
  '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code,iconCategory},from,to,delay,roadNumbers}}}';
const INCIDENT_TIMEOUT_MS = 10_000;

/** Live (present) incidents inside a [west, south, east, north] box. One TomTom traffic call. */
export async function tomtomIncidentDetails(bbox: [number, number, number, number], signal?: AbortSignal): Promise<TomTomIncident[]> {
  const key = tomtomKey();
  if (!key) throw new TomTomUnavailableError('TomTom is not configured');
  const params = new URLSearchParams({
    key,
    bbox: bbox.map((v) => v.toFixed(5)).join(','),
    fields: INCIDENT_FIELDS,
    language: 'en-US',
    timeValidityFilter: 'present',
  });
  recordTomTomCall('traffic');
  const body = await fetchJson<{ incidents?: TomTomIncident[] }>(`${HOST}/traffic/services/5/incidentDetails?${params}`, {
    provider: 'TomTom traffic incidents',
    timeoutMs: INCIDENT_TIMEOUT_MS,
    signal,
  });
  return Array.isArray(body.incidents) ? body.incidents : [];
}

// ---------------------------------------------------------------------------
// Tiles
// ---------------------------------------------------------------------------

export type TomTomTileLayer = Exclude<TileLayer, 'terrain'>;

/** Upstream tile URL (with key) for a layer; `dark` picks the night/dark styles of traffic overlays. */
export function tomtomTileUrl(layer: TomTomTileLayer, z: number, x: number, y: number, dark = false): string {
  const key = tomtomKey();
  if (!key) throw new Error('TomTom is not configured');
  switch (layer) {
    case 'basemap':
      return `${HOST}/map/1/tile/basic/main/${z}/${x}/${y}.png?key=${key}&tileSize=256&view=Unified&language=en-US`;
    case 'basemap-night':
      return `${HOST}/map/1/tile/basic/night/${z}/${x}/${y}.png?key=${key}&tileSize=256&view=Unified&language=en-US`;
    case 'traffic-flow':
      return `${HOST}/traffic/map/4/tile/flow/${dark ? 'relative0-dark' : 'relative0'}/${z}/${x}/${y}.png?key=${key}&tileSize=256`;
    case 'traffic-incidents':
      return `${HOST}/traffic/map/4/tile/incidents/${dark ? 's0-dark' : 's0'}/${z}/${x}/${y}.png?key=${key}&tileSize=256`;
  }
}

export async function fetchTomTomTile(layer: TomTomTileLayer, z: number, x: number, y: number, dark: boolean) {
  const url = tomtomTileUrl(layer, z, x, y, dark);
  recordTomTomCall('tiles');
  return fetchBinary(url, { provider: 'TomTom tiles', timeoutMs: 8000 });
}
