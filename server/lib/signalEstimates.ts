/**
 * WORKSTREAM B: per-light signal timing & red-chance estimates + "No turn on red"
 * detection (NYC city-wide ban + Mapillary Graph API v4 `map_features`).
 *
 * Pure FHWA Signal Timing Manual (STM, 2nd Ed.) & Highway Capacity Manual (HCM,
 * 6th Ed. Ch. 19) planning model using OSM way/junction features, route
 * maneuvers, signal spacing, local departure time, and right-on-red rules.
 *
 * Mapillary caching & attribution (https://www.mapillary.com/legal):
 *  - Terms §5/§11 forbid permanent copying/redistribution of Mapillary content,
 *    so extracted sign coordinates/bearings are kept only in short-lived,
 *    bounded in-memory TtlLrus (signs 6 h, "no sign" 30 min, failures 2 min;
 *    2,000 bboxes) to deduplicate route refreshes and alternative candidates
 *    within an isolate. See the Mapillary section below for the evidence rules.
 *  - Terms §11 require visible attribution whenever Mapillary-derived sign data
 *    is used; any light decided by Mapillary carries `'mapillary'` in `sources`.
 */
import tzlookup from '@photostructure/tz-lookup';
import { bearingDeg, haversineM, pointAtDistance } from '../../src/shared/geo';
import { signalKey } from '../../src/shared/signals';
import type {
  LatLng,
  Maneuver,
  ManeuverType,
  RouteCandidate,
  SignalEstimate,
  TrafficControl,
} from '../../src/shared/types';
import { TtlLru, USER_AGENT } from './routingShared';
import { createLocalClock, usTimeZoneAt } from './simulatedTraffic';

// ---------------------------------------------------------------------------
// Types & Constants
// ---------------------------------------------------------------------------

export interface LightOsmFeatures {
  /** OSM `highway` tag of the matched route way (e.g. 'primary', 'secondary', 'residential'). */
  routeHighway?: string;
  /** Estimated directional lanes for the car's approach on the matched route way. */
  routeLanes?: number;
  /** OSM `turn:lanes` string for the car's direction on the matched route way. */
  routeTurnLanes?: string;
  /** OSM `maxspeed` on the route way in m/s (if parsed). */
  routeMaxspeedMs?: number;
  /** OSM `highway` tag of the most major crossing vehicular way. */
  crossHighway?: string;
  /** Estimated directional lanes of the most major crossing way. */
  crossLanes?: number;
  /** Number of distinct vehicular legs meeting at the junction. */
  legCount?: number;
}

export type SignalMovement = 'straight' | 'left' | 'right';
export type TimeRegime = 'am-peak' | 'pm-peak' | 'midday' | 'evening' | 'weekend' | 'late-night' | 'early-morning';
export type TurnOnRedSource = 'mapillary' | 'city-rule';

/** Maneuver search radius around a signal along the route, m. */
const MANEUVER_MATCH_RADIUS_M = 90;
/** A 'keep-left' / 'keep-right' fork only counts as a turn at a light when the fork is this close to it, m. */
const FORK_MATCH_RADIUS_M = 20;
/** Maneuvers this close to a light always bind to it (dual-carriageway signal pairs of one junction), m. */
const MANEUVER_SHARED_RADIUS_M = 25;

/** Planning cycle lengths (s) — FHWA Signal Timing Manual (2nd Ed.) Ch. 5 / Ch. 6. */
const CYCLE_MINOR_S = 60; // 2-phase / minor x minor junction
const CYCLE_MIXED_S = 90; // major x minor or protected left on one street
const CYCLE_MAJOR_S = 120; // major x major / 8-phase dual-ring with protected lefts on both

/** Cycle scale factors by time of day / weekday — FHWA STM Ch. 5 & Ch. 8. */
const CYCLE_SCALE_AM_PEAK = 1.15;
const CYCLE_SCALE_PM_PEAK = 1.25;
const CYCLE_SCALE_MIDDAY = 1.0;
const CYCLE_SCALE_OFF_PEAK = 0.88; // evening (19-23) and weekends
/**
 * Early morning (weekdays 05:00-07:00): volumes are still light and many agencies keep their night/actuated
 * plan or a short "early AM" plan until the AM-peak plan starts around 06:00-07:00 (FHWA STM Ch. 5 / Ch. 8).
 * Shorter cycles than off-peak, longer than late night.
 */
const CYCLE_SCALE_EARLY_MORNING = 0.8;
const CYCLE_SCALE_LATE_NIGHT = 0.65; // late-night actuated / flash operation (23-5)
/** Longest planning cycle after all scaling (FHWA STM: peak cycles above ~150 s are rare outside special cases). */
const MAX_CYCLE_S = 150;

/** Minor-approach green-share squeeze during peak periods (priority given to arterial progression). */
const MINOR_PEAK_GC_SCALE_AM = 0.88;
const MINOR_PEAK_GC_SCALE_PM = 0.85;

/** Start-up lost time per stopped phase, s — HCM 6th Ed. Ch. 19 §3 (default l1 = 2.0 s). */
const STARTUP_LOST_TIME_S = 2;

/**
 * HCM 6th Ed. Ch. 19 Exhibit 19-13 Platoon Ratio (Rp):
 *  - Arrival Type 3 (random/isolated arrivals): Rp = 1.00
 *  - Arrival Type 4 (favorable progression): Rp = 1.33
 */
const RP_ISOLATED = 1.0;
const RP_CORRIDOR_EDGE = 1.2;
const RP_CORRIDOR_INTERIOR = 1.33;
const CORRIDOR_MIN_SPACING_M = 150;
const CORRIDOR_MAX_SPACING_M = 800;

/** Late-night (23:00-05:00) major-road through red-chance factor (rest-in-green / flashing yellow). */
const LATE_NIGHT_MAJOR_RED_FACTOR = 0.5;
/**
 * Late-night factor for every other approach (minor street, turns): actuated control answers a lone car's
 * detector call quickly and some side streets run flashing red, so fewer arrivals actually stop. Smaller than
 * the major-through reduction because the main street usually rests in green.
 */
const LATE_NIGHT_OTHER_RED_FACTOR = 0.7;
/** Early-morning (05:00-07:00 weekdays) red-chance factors: lighter actuated demand, smaller than late night. */
const EARLY_MORNING_MAJOR_RED_FACTOR = 0.8;
const EARLY_MORNING_OTHER_RED_FACTOR = 0.9;
/** The expected wait if stopped never exceeds this share of the cycle (red/2 + lost time stays well below it). */
const MAX_WAIT_CYCLE_SHARE = 0.6;
/** Default directional lanes are used for lane counts that are missing, non-finite or not positive. */
const MAX_PLAUSIBLE_LANES = 8;

/** Expected wait (s) when stopping on red before making a legal right turn on red. */
const RTOR_WAIT_BASE_S = 8;
const RTOR_WAIT_MIN_S = 6;
const RTOR_WAIT_MAX_S = 10;

/** Output clamps required by contract / model spec. */
const MIN_RED_CHANCE = 0.05;
const MAX_RED_CHANCE = 0.9;
const MIN_WAIT_S = 5;
const MAX_WAIT_S = 120;

// ---------------------------------------------------------------------------
// Geometry & NYC Five-Borough Polygon
// ---------------------------------------------------------------------------

function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

const clamp = (x: number, lo: number, hi: number) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo);

/**
 * Coarse polygons for the five boroughs of New York City (Manhattan, Brooklyn,
 * Queens, Bronx, Staten Island), excluding New Jersey (Jersey City, Hoboken,
 * Bayonne, Elizabeth), Yonkers, and Nassau County where right-turn-on-red is
 * permitted by default.
 *
 * Coordinates are [lat, lng] in boundary order.
 */
const NYC_MAIN_POLYGON: ReadonlyArray<readonly [number, number]> = [
  // Hudson River west edge (Battery Park -> Riverdale)
  [40.698, -74.022],
  [40.744, -74.016],
  [40.785, -73.992],
  [40.852, -73.952],
  [40.915, -73.918],
  // Bronx northern border (Yonkers / Mount Vernon / Pelham)
  [40.915, -73.902],
  [40.903, -73.845],
  [40.892, -73.818],
  [40.885, -73.782],
  // Long Island Sound / Bronx eastern islands (City Island / Throgs Neck)
  [40.855, -73.765],
  [40.805, -73.775],
  // Queens / Nassau County border, traced from the OSM Queens County boundary (relation 369519):
  // Little Neck Bay -> Glen Oaks / Lake Success -> Bellerose / Floral Park -> Queens Village / Elmont ->
  // Rosedale / Valley Stream -> Inwood -> Far Rockaway. Floral Park, Elmont, Valley Stream and New Hyde Park
  // (Nassau County, where right on red is allowed) stay outside.
  [40.7825, -73.7503],
  [40.7525, -73.7016],
  [40.7393, -73.7002],
  [40.7278, -73.708],
  [40.7262, -73.7176],
  [40.7222, -73.7303],
  [40.7111, -73.7273],
  [40.6797, -73.7256],
  [40.666, -73.7284],
  [40.6523, -73.7248],
  [40.6473, -73.7411],
  [40.628, -73.7637],
  [40.6149, -73.7654],
  [40.608, -73.7431],
  [40.5962, -73.7386],
  [40.5935, -73.7376],
  [40.58, -73.75],
  // Rockaways / Coney Island / Lower Bay / Upper Bay (Brooklyn waterfront)
  [40.555, -73.915],
  [40.570, -74.012],
  [40.625, -74.045],
  [40.680, -74.025],
];

const STATEN_ISLAND_POLYGON: ReadonlyArray<readonly [number, number]> = [
  [40.495, -74.258],
  [40.558, -74.215],
  [40.642, -74.205],
  [40.651, -74.140],
  [40.648, -74.060],
  [40.595, -74.050],
  [40.535, -74.120],
  [40.495, -74.225],
];

function pointInPolygon(p: LatLng, poly: ReadonlyArray<readonly [number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [yi, xi] = poly[i];
    const [yj, xj] = poly[j];
    const intersect = yi > p.lat !== yj > p.lat && p.lng < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** True when `p` lies inside the five boroughs of New York City (city-wide RTOR ban). */
export function isInNyc(p: LatLng): boolean {
  return pointInPolygon(p, NYC_MAIN_POLYGON) || pointInPolygon(p, STATEN_ISLAND_POLYGON);
}

// ---------------------------------------------------------------------------
// Per-Light Feature Helpers (Movement, Road Class, Time of Day, Spacing)
// ---------------------------------------------------------------------------

const LEFT_MANEUVERS = new Set<ManeuverType>(['turn-left', 'sharp-left', 'keep-left', 'uturn']);
const RIGHT_MANEUVERS = new Set<ManeuverType>(['turn-right', 'sharp-right', 'keep-right']);

/** Distances closer than this are a tie when binding a maneuver to a light, m. */
const BIND_TIE_EPS_M = 0.5;

/**
 * Determines the car's movement ('straight' | 'left' | 'right') at a light from
 * nearby maneuvers (~90 m; 'keep-left' / 'keep-right' forks only within ~20 m).
 * When `allSignalDistances` is provided, each maneuver binds to exactly one light:
 * the nearest, and on a tie the later one (signals within 25 m of the maneuver
 * always share it), so a turn at one city block doesn't bleed onto an adjacent
 * block 70-90 m away.
 */
export function movementAtControl(
  maneuvers: readonly Maneuver[],
  distanceM: number,
  allSignalDistances?: readonly number[],
): SignalMovement {
  let closest: Maneuver | undefined;
  let bestDist = Infinity;
  for (const m of maneuvers) {
    if (m.type === 'depart' || m.type === 'arrive' || m.type === 'waypoint') continue;
    const d = Math.abs(m.distanceM - distanceM);
    const radius = m.type === 'keep-left' || m.type === 'keep-right' ? FORK_MATCH_RADIUS_M : MANEUVER_MATCH_RADIUS_M;
    if (d > radius || d >= bestDist) continue;
    if (allSignalDistances?.length && d > MANEUVER_SHARED_RADIUS_M && !ownsManeuver(distanceM, m.distanceM, allSignalDistances)) {
      continue;
    }
    bestDist = d;
    closest = m;
  }
  if (!closest) return 'straight';
  if (LEFT_MANEUVERS.has(closest.type)) return 'left';
  if (RIGHT_MANEUVERS.has(closest.type)) return 'right';
  return 'straight';
}

/** True when the light at `lightM` is the one a maneuver at `maneuverM` binds to: nearest, ties to the later light. */
function ownsManeuver(lightM: number, maneuverM: number, allSignalDistances: readonly number[]): boolean {
  const own = Math.abs(lightM - maneuverM);
  for (const sd of allSignalDistances) {
    const d = Math.abs(sd - maneuverM);
    if (d < own - BIND_TIE_EPS_M) return false; // a nearer light owns it
    if (Math.abs(d - own) <= BIND_TIE_EPS_M && sd > lightM + BIND_TIE_EPS_M) return false; // tie: the later light owns it
  }
  return true;
}

const HIGHWAY_SCORE: Record<string, number> = {
  motorway: 4.0,
  trunk: 4.0,
  primary: 3.5,
  secondary: 2.5,
  tertiary: 1.75,
  unclassified: 1.0,
  residential: 1.0,
  living_street: 0.7,
  service: 0.6,
  track: 0.5,
};

function highwayBaseScore(highway: string | undefined): number | undefined {
  if (!highway) return undefined;
  const link = highway.endsWith('_link');
  const base = HIGHWAY_SCORE[link ? highway.slice(0, -5) : highway];
  if (base === undefined) return undefined;
  return link ? Math.max(0.5, base - 0.4) : base;
}

function defaultApproachLanes(highway: string | undefined): number {
  const clean = highway?.replace(/_link$/, '');
  if (clean === 'motorway' || clean === 'trunk' || clean === 'primary') return 2;
  if (clean === 'secondary') return 1.5;
  return 1;
}

function isArterialHighway(highway: string | undefined): boolean {
  if (!highway) return true; // unknown road class at a signalized intersection is typically arterial/collector
  const clean = highway.replace(/_link$/, '');
  return clean === 'motorway' || clean === 'trunk' || clean === 'primary' || clean === 'secondary' || clean === 'tertiary';
}

function isMajorRoad(highway: string | undefined, lanes: number | undefined): boolean {
  const base = highwayBaseScore(highway);
  if (base === undefined) return false;
  if (base >= 3.0) return true; // trunk / primary
  return base >= 2.4 && (lanes ?? 1) >= 2; // multi-lane secondary arterial
}

function hasDedicatedLeftTurnLane(turnLanes: string | undefined): boolean {
  if (!turnLanes) return false;
  return turnLanes
    .toLowerCase()
    .split('|')
    .some((lane) => lane.split(';').some((t) => t.trim() === 'left'));
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

/** Local hour, weekday, and signal timing regime at `p` for timestamp `date`. */
export function localTimeAtLight(
  date: Date,
  p: LatLng,
): { hour: number; weekday: number; regime: TimeRegime; timeZone: string } {
  let timeZone: string;
  try {
    timeZone = tzlookup(p.lat, p.lng);
  } catch {
    timeZone = usTimeZoneAt(p);
  }
  let fmt = zoneFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    zoneFormatters.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(date);
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? '0';
  const hour = (Number(get('hour')) % 24) + Number(get('minute')) / 60;
  const weekday = Math.max(0, WEEKDAYS.indexOf(get('weekday')));
  return { hour, weekday, regime: timeRegime(hour, weekday), timeZone };
}

/** IANA zone at `p` (tz-lookup, falling back to the coarse US table). */
export function timeZoneAt(p: LatLng): string {
  try {
    return tzlookup(p.lat, p.lng);
  } catch {
    return usTimeZoneAt(p);
  }
}

/** Spacing of the zone checks along a route; a route that is in one zone at every check uses it for every light. */
const ZONE_PROBE_SPACING_M = 10_000;

/**
 * Zone resolver for one route: when tz-lookup gives the same zone at the start, the end and every
 * ZONE_PROBE_SPACING_M in between (almost every trip), that zone is used for every light without another
 * lookup; a route that crosses a zone line looks each light up on its own. When the probes would cost more
 * lookups than `maxProbes` (a long trip with few lights), each light is simply looked up.
 */
export function routeZoneResolver(route: Pick<RouteCandidate, 'points' | 'lengthM'>, maxProbes = Infinity): (p: LatLng) => string {
  if (route.points.length < 2 || !(route.lengthM > 0)) return timeZoneAt;
  const steps = Math.max(1, Math.ceil(route.lengthM / ZONE_PROBE_SPACING_M));
  if (steps + 1 > maxProbes) return timeZoneAt;
  const first = timeZoneAt(route.points[0]);
  for (let i = 1; i <= steps; i++) {
    if (timeZoneAt(pointAtDistance(route.points, (route.lengthM * i) / steps)) !== first) return timeZoneAt;
  }
  return () => first;
}

/** Signal timing regime for a local fractional hour and weekday (0 = Sunday). */
export function timeRegime(hour: number, weekday: number): TimeRegime {
  let regime: TimeRegime;
  if (hour >= 23 || hour < 5) {
    regime = 'late-night';
  } else if (weekday === 0 || weekday === 6) {
    regime = 'weekend';
  } else if (hour >= 7 && hour < 9) {
    regime = 'am-peak';
  } else if (hour >= 16 && hour < 19) {
    regime = 'pm-peak';
  } else if (hour >= 9 && hour < 16) {
    regime = 'midday';
  } else if (hour < 7) {
    regime = 'early-morning'; // weekdays 05:00-07:00
  } else {
    regime = 'evening'; // 19:00-23:00
  }
  return regime;
}

// ---------------------------------------------------------------------------
// Pure Signal Estimation Model
// ---------------------------------------------------------------------------

export interface EstimateSignalInput {
  kind: 'signal' | 'pedestrian-signal';
  lat: number;
  lng: number;
  movement: SignalMovement;
  features?: LightOsmFeatures;
  /** Distance to nearest preceding and following 'signal' along the route, m. */
  prevSignalGapM?: number;
  nextSignalGapM?: number;
  /** Local time regime (pre-resolved, or resolved from `date`). */
  regime?: TimeRegime;
  date?: Date;
  /** Right-turn-on-red rule when known. */
  turnOnRed?: 'allowed' | 'prohibited';
  turnOnRedSource?: TurnOnRedSource;
}

const REGIME_LABEL: Record<TimeRegime, string | undefined> = {
  'am-peak': 'AM peak',
  'pm-peak': 'PM peak',
  midday: undefined,
  evening: 'evening',
  weekend: 'weekend',
  'late-night': 'late night',
  'early-morning': 'early morning',
};

/** Sanitized directional lane count: missing, non-finite or non-positive counts fall back to the road-class default. */
function laneCount(lanes: number | undefined, highway: string | undefined): number {
  if (typeof lanes !== 'number' || !Number.isFinite(lanes) || lanes <= 0) return defaultApproachLanes(highway);
  return Math.min(MAX_PLAUSIBLE_LANES, lanes);
}

/**
 * Estimates per-light `redChance`, `waitS`, `basis`, and `sources` from OSM
 * junction structure, route movement, corridor spacing, local time, and
 * right-on-red restrictions (FHWA Signal Timing Manual & HCM Ch. 19).
 */
export function estimateSignal(input: EstimateSignalInput): SignalEstimate {
  const regime = input.regime ?? localTimeAtLight(input.date ?? new Date(), { lat: input.lat, lng: input.lng }).regime;
  const f = input.features ?? {};
  const routeBase = highwayBaseScore(f.routeHighway);
  const crossBase = highwayBaseScore(f.crossHighway);
  const routeLanes = laneCount(f.routeLanes, f.routeHighway);
  const crossLanes = laneCount(f.crossLanes, f.crossHighway);

  // The right-on-red provenance (NYC rule / Mapillary sign) only matters when the car actually turns right here.
  const sources: Array<'osm' | 'mapillary' | 'city-rule'> = ['osm'];
  if (input.movement === 'right' && input.turnOnRedSource && !sources.includes(input.turnOnRedSource)) {
    sources.push(input.turnOnRedSource);
  }

  // ---- Pedestrian (mid-block crosswalk) signals -----------------------------------------
  if (input.kind === 'pedestrian-signal') {
    let redChance =
      routeBase === undefined ? 0.16 : routeBase >= 3.0 ? 0.2 : routeBase >= 2.4 ? 0.18 : 0.14;
    if (regime === 'am-peak' || regime === 'pm-peak') redChance *= 1.15;
    else if (regime === 'evening' || regime === 'weekend') redChance *= 0.9;
    else if (regime === 'early-morning') redChance *= 0.7; // few pedestrians before 7 am
    else if (regime === 'late-night') redChance *= 0.5;

    let waitS = 14 + (routeLanes >= 2 || (routeBase ?? 0) >= 3.0 ? 2 : 0);
    if (regime === 'evening' || regime === 'weekend') waitS *= 0.9;
    else if (regime === 'early-morning') waitS *= 0.85;
    else if (regime === 'late-night') waitS *= 0.8;

    const basis: string[] = ['mid-block crosswalk'];
    const rLabel = REGIME_LABEL[regime];
    if (rLabel) basis.push(rLabel);
    return {
      redChance: Math.round(clamp(redChance, MIN_RED_CHANCE, MAX_RED_CHANCE) * 100) / 100,
      waitS: clamp(Math.round(waitS), 10, 20),
      basis: basis.slice(0, 3),
      sources: ['osm'],
    };
  }

  // ---- Intersection signals -------------------------------------------------------------
  const routeScore = (routeBase ?? 2.5) + Math.min(1.0, Math.max(0, (routeLanes - 1) * 0.35));
  const crossScore = (crossBase ?? 2.5) + Math.min(1.0, Math.max(0, (crossLanes - 1) * 0.35));
  const routeMajor = isMajorRoad(f.routeHighway, routeLanes);
  const crossMajor = isMajorRoad(f.crossHighway, crossLanes);
  const knownCross = crossBase !== undefined;
  const knownRoute = routeBase !== undefined;
  const diff = knownCross && knownRoute ? routeScore - crossScore : 0;

  // 1. Planning cycle length C (FHWA STM Ch. 5 / Ch. 6)
  let cycleS: number;
  if (knownRoute && knownCross) {
    if (routeMajor && crossMajor) cycleS = CYCLE_MAJOR_S;
    else if (routeMajor || crossMajor || (routeBase >= 2.4 && crossBase >= 2.4)) cycleS = CYCLE_MIXED_S;
    else cycleS = CYCLE_MINOR_S;
  } else if (routeMajor) {
    cycleS = CYCLE_MIXED_S;
  } else if (knownRoute && routeBase < 2.0) {
    cycleS = 70;
  } else {
    cycleS = CYCLE_MIXED_S;
  }

  if (f.legCount === 3 && !(routeMajor && crossMajor)) {
    cycleS *= 0.9;
  } else if (f.legCount !== undefined && f.legCount >= 5) {
    cycleS *= 1.15;
  }
  if (input.movement === 'left' && hasDedicatedLeftTurnLane(f.routeTurnLanes)) {
    cycleS = Math.max(cycleS, 75);
  }

  const cycleScale =
    regime === 'am-peak'
      ? CYCLE_SCALE_AM_PEAK
      : regime === 'pm-peak'
        ? CYCLE_SCALE_PM_PEAK
        : regime === 'late-night'
          ? CYCLE_SCALE_LATE_NIGHT
          : regime === 'early-morning'
            ? CYCLE_SCALE_EARLY_MORNING
            : regime === 'midday'
              ? CYCLE_SCALE_MIDDAY
              : CYCLE_SCALE_OFF_PEAK;
  cycleS = Math.min(MAX_CYCLE_S, cycleS * cycleScale);

  // 2. Through green share g/C (FHWA STM Ch. 5 / HCM Ch. 19)
  let gThru: number;
  let hierarchyLabel: string | undefined;
  if (knownRoute && knownCross) {
    if (diff >= 1.5) {
      gThru = 0.58;
      hierarchyLabel = 'major arterial through';
    } else if (diff >= 0.5) {
      gThru = 0.52;
      hierarchyLabel = 'arterial through';
    } else if (diff > -0.5) {
      gThru = routeMajor && crossMajor ? 0.45 : 0.48;
      hierarchyLabel = routeMajor && crossMajor ? 'major intersection' : 'balanced intersection';
    } else if (diff > -1.5) {
      gThru = 0.36;
      hierarchyLabel = 'minor approach';
    } else {
      gThru = 0.29;
      hierarchyLabel = 'minor street onto a major road';
    }
  } else if (knownRoute) {
    if (routeMajor) {
      gThru = 0.55;
      hierarchyLabel = 'major arterial';
    } else if (routeBase >= 2.4) {
      gThru = 0.48;
      hierarchyLabel = 'arterial road';
    } else if (routeBase >= 1.5) {
      gThru = 0.42;
    } else {
      gThru = 0.34;
      hierarchyLabel = 'local street signal';
    }
  } else {
    gThru = 0.47;
  }

  if (f.legCount === 3 && input.movement === 'straight') {
    gThru += 0.04;
  } else if (f.legCount !== undefined && f.legCount >= 5) {
    gThru -= 0.06;
  }

  const isMinorApproach = knownRoute && knownCross ? diff < -0.2 : knownRoute && routeBase < 1.8;
  if (isMinorApproach) {
    if (regime === 'am-peak') gThru *= MINOR_PEAK_GC_SCALE_AM;
    else if (regime === 'pm-peak') gThru *= MINOR_PEAK_GC_SCALE_PM;
  }
  gThru = clamp(gThru, 0.2, 0.65);

  // 3. Movement g/C
  let gOverC: number;
  let movementLabel: string | undefined;
  const protectedLeft =
    routeMajor ||
    crossMajor ||
    routeLanes >= 2 ||
    hasDedicatedLeftTurnLane(f.routeTurnLanes) ||
    cycleS >= 85;

  if (input.movement === 'left') {
    if (protectedLeft) {
      const baseLeft = diff >= 1.2 ? 0.22 : diff <= -1.2 ? 0.16 : 0.19;
      const peakScale = isMinorApproach
        ? regime === 'pm-peak'
          ? MINOR_PEAK_GC_SCALE_PM
          : regime === 'am-peak'
            ? MINOR_PEAK_GC_SCALE_AM
            : 1
        : 1;
      gOverC = Math.min(gThru * 0.7, baseLeft * peakScale);
      movementLabel = 'left turn (protected arrow likely)';
    } else {
      gOverC = gThru * 0.72;
      movementLabel = 'left turn';
    }
  } else {
    gOverC = gThru;
  }
  gOverC = clamp(gOverC, 0.12, 0.65);

  // 4. Signal spacing & coordinated corridor platoon ratio Rp (HCM Ch. 19)
  const prevInCorridor =
    input.prevSignalGapM !== undefined &&
    input.prevSignalGapM >= CORRIDOR_MIN_SPACING_M &&
    input.prevSignalGapM <= CORRIDOR_MAX_SPACING_M;
  const nextInCorridor =
    input.nextSignalGapM !== undefined &&
    input.nextSignalGapM >= CORRIDOR_MIN_SPACING_M &&
    input.nextSignalGapM <= CORRIDOR_MAX_SPACING_M;
  const onCorridor =
    input.movement === 'straight' && isArterialHighway(f.routeHighway) && (prevInCorridor || nextInCorridor);

  let rp = RP_ISOLATED;
  if (onCorridor) {
    const arterialTier = routeBase === undefined || routeBase >= 2.4;
    if (prevInCorridor && nextInCorridor) {
      rp = arterialTier ? RP_CORRIDOR_INTERIOR : 1.22;
    } else {
      rp = arterialTier ? RP_CORRIDOR_EDGE : 1.14;
    }
  }

  // 5. Red probability and expected stopped wait
  let redChance = 1 - Math.min(1, rp * gOverC);
  if (regime === 'late-night' || regime === 'early-morning') {
    const throughArterial =
      input.movement === 'straight' && (routeMajor || (routeBase !== undefined && routeBase >= 1.75) || onCorridor);
    const late = regime === 'late-night';
    if (throughArterial && !isMinorApproach) {
      redChance *= late ? LATE_NIGHT_MAJOR_RED_FACTOR : EARLY_MORNING_MAJOR_RED_FACTOR;
    } else if (late && input.movement === 'right' && routeBase !== undefined && routeBase >= 1.75) {
      redChance *= 0.65;
    } else {
      // Minor approaches and turns: actuated control serves a lone car quickly (smaller reduction).
      redChance *= late ? LATE_NIGHT_OTHER_RED_FACTOR : EARLY_MORNING_OTHER_RED_FACTOR;
    }
  }

  const redPhaseS = cycleS * (1 - gOverC);
  let waitS = Math.min(redPhaseS / 2 + STARTUP_LOST_TIME_S, MAX_WAIT_CYCLE_SHARE * cycleS);

  if (input.movement === 'right' && input.turnOnRed !== 'prohibited') {
    // Stop on red, then turn right once a gap opens in cross traffic (~6-10 s).
    let rtorWait = RTOR_WAIT_BASE_S;
    if (regime === 'am-peak' || regime === 'pm-peak' || crossMajor) rtorWait += 1.5;
    if (regime === 'late-night' || (!crossMajor && regime !== 'am-peak' && regime !== 'pm-peak')) rtorWait -= 1.5;
    waitS = clamp(rtorWait, RTOR_WAIT_MIN_S, RTOR_WAIT_MAX_S);
  }

  // 6. Basis reasons (1-3 concise reasons)
  const basis: string[] = [];
  if (input.movement === 'right') {
    // Only a known rule earns "right turn on red"; an undecided light (no sign data) is labelled neutrally.
    basis.push(
      input.turnOnRed === 'prohibited'
        ? 'no turn on red'
        : input.turnOnRed === 'allowed'
          ? 'right turn on red'
          : 'right turn (on red if allowed)',
    );
  } else if (movementLabel) {
    basis.push(movementLabel);
  }
  if (hierarchyLabel && !(input.movement === 'left' && hierarchyLabel === 'balanced intersection')) {
    if (!(input.movement === 'left' && hierarchyLabel.includes('through'))) {
      basis.push(hierarchyLabel);
    }
  }
  if (onCorridor) basis.push('coordinated corridor');
  else if (f.legCount !== undefined && f.legCount >= 5) basis.push('multi-leg junction');

  const rLabel = REGIME_LABEL[regime];
  if (rLabel) basis.push(rLabel);
  if (!basis.length) basis.push('standard signalized intersection');

  return {
    redChance: Math.round(clamp(redChance, MIN_RED_CHANCE, MAX_RED_CHANCE) * 100) / 100,
    waitS: clamp(Math.round(waitS), MIN_WAIT_S, MAX_WAIT_S),
    basis: basis.slice(0, 3),
    sources,
  };
}

// ---------------------------------------------------------------------------
// Route-Level Application
// ---------------------------------------------------------------------------

export interface ApplySignalEstimatesOptions {
  departAt?: string;
  now?: Date;
  featuresByControl?: WeakMap<TrafficControl, LightOsmFeatures> | Map<TrafficControl, LightOsmFeatures>;
  turnOnRedSourceByControl?: WeakMap<TrafficControl, TurnOnRedSource> | Map<TrafficControl, TurnOnRedSource>;
}

/**
 * Populates `control.estimate` (and NYC `turnOnRed` if not yet set) for every
 * `'signal'` and `'pedestrian-signal'` on `route.trafficControls`.
 */
export function applySignalEstimates(route: RouteCandidate, opts: ApplySignalEstimatesOptions = {}): void {
  const controls = route.trafficControls;
  if (!controls?.length) return;

  const baseDate = opts.departAt ? new Date(opts.departAt) : opts.now ?? new Date(route.departureTime || Date.now());
  const baseMs = Number.isNaN(baseDate.getTime()) ? Date.now() : baseDate.getTime();
  const lengthM = Number.isFinite(route.lengthM) && route.lengthM >= 0 ? route.lengthM : route.points?.at(-1)?.distanceM;
  const totalLen = Math.max(1, Number.isFinite(lengthM) ? (lengthM as number) : 0);
  const totalTimeMs = Number.isFinite(route.travelTimeS) ? Math.max(0, route.travelTimeS) * 1000 : 0;
  // One zone lookup per route (unless it crosses a zone line) and one Intl call per zone and quarter hour.
  let zoneAt: ((p: LatLng) => string) | undefined;
  const clock = createLocalClock();

  // Precompute indices & distances of intersection signals for neighbor spacing and maneuver binding.
  const signalIndices: number[] = [];
  const signalDistances: number[] = [];
  controls.forEach((c, idx) => {
    if (c.kind === 'signal' && Number.isFinite(c.distanceM)) {
      signalIndices.push(idx);
      signalDistances.push(c.distanceM);
    }
  });

  const prevGapByIdx = new Map<number, number>();
  const nextGapByIdx = new Map<number, number>();
  for (let i = 0; i < signalIndices.length; i++) {
    const idx = signalIndices[i];
    if (i > 0) prevGapByIdx.set(idx, controls[idx].distanceM - controls[signalIndices[i - 1]].distanceM);
    if (i < signalIndices.length - 1) {
      nextGapByIdx.set(idx, controls[signalIndices[i + 1]].distanceM - controls[idx].distanceM);
    }
  }

  for (let i = 0; i < controls.length; i++) {
    const c = controls[i];
    if (c.kind !== 'signal' && c.kind !== 'pedestrian-signal') continue;
    if (!Number.isFinite(c.distanceM)) continue; // a malformed control gets no estimate; the rest of the route still does

    let turnOnRed = c.turnOnRed;
    let turnOnRedSource = opts.turnOnRedSourceByControl?.get(c);
    if (c.kind === 'signal' && turnOnRed === undefined && isInNyc(c)) {
      turnOnRed = 'prohibited';
      c.turnOnRed = 'prohibited';
      turnOnRedSource = 'city-rule';
    }

    const movement = movementAtControl(route.maneuvers, c.distanceM, signalDistances);
    const atLightMs = baseMs + (Math.min(1, Math.max(0, c.distanceM / totalLen)) * totalTimeMs);
    zoneAt ??= routeZoneResolver(route, controls.filter((x) => x.kind === 'signal' || x.kind === 'pedestrian-signal').length);
    if (!Number.isFinite(atLightMs)) continue;
    const { hour, weekday } = clock(new Date(atLightMs), zoneAt(c));
    const regime = timeRegime(hour, weekday);

    c.estimate = estimateSignal({
      kind: c.kind,
      lat: c.lat,
      lng: c.lng,
      movement,
      features: opts.featuresByControl?.get(c),
      prevSignalGapM: prevGapByIdx.get(i),
      nextSignalGapM: nextGapByIdx.get(i),
      regime,
      turnOnRed,
      turnOnRedSource,
    });
  }
}


// ---------------------------------------------------------------------------
// Mapillary "No turn on red" Lookup (Graph API v4 map_features)
// ---------------------------------------------------------------------------
//
// Evidence rules
//  - Only a matched sign decides a light ('prohibited', source 'mapillary'). No sign found is NOT evidence that
//    right on red is allowed (coverage is patchy), so such lights stay undecided (`turnOnRed` undefined).
//  - `aligned_direction` is documented as the "compass angle that the object faces" (Mapillary API v4,
//    Map feature fields), i.e. the direction the SIGN FACE points, not the capturing camera's heading
//    (that is the image's `compass_angle`). A sign meant for a car driving on bearing B faces B + 180.
//  - A sign counts for an approach only when it faces that approach (within MAPILLARY_MAX_DIR_DIFF_DEG),
//    sits on the approach side of the light (along-track from MAPILLARY_SIGN_MAX_BEFORE_M before the light
//    node to MAPILLARY_SIGN_MAX_PAST_M past it, which covers near-side posts and mast arms over the near
//    half of the junction), and is not across a wide median. Signs without `aligned_direction` decide nothing.
//
// Calls, caching and back-off (Terms §5/§11: short-lived, in-memory only)
//  - Signs found: MAPILLARY_CACHE_TTL_MS. Nothing found: MAPILLARY_EMPTY_TTL_MS (new imagery may appear).
//    Failures (HTTP errors, time-outs): MAPILLARY_FAILURE_TTL_MS, so a broken light isn't retried every request.
//  - HTTP 401/403 stop all calls for MAPILLARY_AUTH_COOLDOWN_MS, HTTP 429 for MAPILLARY_RATE_COOLDOWN_MS.
//  - One in-flight call per light, shared by simultaneous requests. A call is bounded by MAPILLARY_TIMEOUT_MS
//    and keeps running (to warm the cache) after the request that started it stops waiting.
//  - At most MAX_MAPILLARY_CALLS new calls per request (MAPILLARY_CONCURRENCY at a time), spent on the
//    best-ranked route's right-turn lights first, then later routes, each in order from the start.
//  - Right-turn lights within MAPILLARY_CLUSTER_RADIUS_M of a cluster's first light share one call: its bbox
//    covers every member's own bbox, and each member keeps (and caches) only the signs inside its own bbox,
//    so matching and cache entries are exactly what a per-light call would give. Urban routes need about
//    half the calls (and round-trip waves).

export const MAPILLARY_ENDPOINT = 'https://graph.mapillary.com/map_features';
export const MAPILLARY_NTOR_OBJECT_VALUES = [
  'regulatory--no-turn-on-red--g1',
  'regulatory--no-turn-on-red--g2',
  'regulatory--no-turn-on-red--g3',
  'regulatory--no-right-turn-on-red--g1',
] as const;

export const MAX_MAPILLARY_CALLS = 16;
const MAPILLARY_CONCURRENCY = 8;
const MAPILLARY_BBOX_RADIUS_M = 60;
/** Lights within this distance of a cluster's first light share one Mapillary call. */
export const MAPILLARY_CLUSTER_RADIUS_M = 200;
/** Mapillary `limit` per call; a multi-light answer this long may be truncated, so its empty members aren't cached. */
const MAPILLARY_PAGE_LIMIT = 100;
/** Straight-line limit between the light node and a sign, m. */
const MAPILLARY_MATCH_DIST_M = 45;
const MAPILLARY_SIGN_MAX_BEFORE_M = 40;
const MAPILLARY_SIGN_MAX_PAST_M = 12;
/** A sign this far left of the approach line is on the opposite carriageway, m. */
const MAPILLARY_SIGN_MAX_LEFT_M = 15;
const MAPILLARY_SIGN_MAX_RIGHT_M = 25;
const MAPILLARY_MAX_DIR_DIFF_DEG = 45;
export const MAPILLARY_TIMEOUT_MS = 2_000;
const MAPILLARY_CACHE_TTL_MS = 6 * 3600 * 1000;
const MAPILLARY_EMPTY_TTL_MS = 30 * 60 * 1000;
const MAPILLARY_FAILURE_TTL_MS = 2 * 60 * 1000;
const MAPILLARY_AUTH_COOLDOWN_MS = 15 * 60 * 1000;
const MAPILLARY_RATE_COOLDOWN_MS = 5 * 60 * 1000;
const MAPILLARY_CACHE_MAX_ENTRIES = 2_000;
const M_PER_DEG_LAT = 111_195.08;

export interface MapillaryFeature {
  id?: string;
  object_value?: string;
  geometry?: { type?: string; coordinates?: [number, number] };
  aligned_direction?: number;
}

export interface MapillaryResponse {
  data?: MapillaryFeature[];
}

export type MapillaryFetcher = (url: string, headers: Record<string, string>, signal?: AbortSignal) => Promise<MapillaryResponse>;

export interface ParsedMapillarySign {
  lat: number;
  lng: number;
  /** Compass bearing the sign face points toward (Mapillary `aligned_direction`). */
  alignedDirection?: number;
  objectValue: string;
}

/** HTTP failure from Mapillary (status drives the back-off). */
export class MapillaryHttpError extends Error {
  constructor(readonly status: number) {
    super(`Mapillary HTTP ${status}`);
    this.name = 'MapillaryHttpError';
  }
}

const mapillaryCache = new TtlLru<ParsedMapillarySign[]>(MAPILLARY_CACHE_MAX_ENTRIES, MAPILLARY_CACHE_TTL_MS);
const mapillaryFailures = new TtlLru<true>(MAPILLARY_CACHE_MAX_ENTRIES, MAPILLARY_FAILURE_TTL_MS);
const mapillaryInflight = new Map<string, Promise<ParsedMapillarySign[] | undefined>>();
let mapillaryBlockedUntil = 0;
let mapillaryLifetime = new AbortController();

/** Test hook: clears the Mapillary caches, in-flight calls and back-off. */
export function resetMapillaryCache(): void {
  mapillaryLifetime.abort();
  mapillaryLifetime = new AbortController();
  mapillaryCache.clear();
  mapillaryFailures.clear();
  mapillaryInflight.clear();
  mapillaryBlockedUntil = 0;
}

export function mapillaryCacheStats(): { entries: number; failures: number; inflight: number; blockedForMs: number } {
  return {
    entries: mapillaryCache.size,
    failures: mapillaryFailures.size,
    inflight: mapillaryInflight.size,
    blockedForMs: Math.max(0, mapillaryBlockedUntil - Date.now()),
  };
}

export const mapillaryToken = (): string | undefined => process.env.MAPILLARY_TOKEN?.trim() || undefined;

export function buildMapillaryBbox(center: LatLng, radiusM = MAPILLARY_BBOX_RADIUS_M): string {
  const dLat = radiusM / M_PER_DEG_LAT;
  const dLng = radiusM / (M_PER_DEG_LAT * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
  return [
    (center.lng - dLng).toFixed(6),
    (center.lat - dLat).toFixed(6),
    (center.lng + dLng).toFixed(6),
    (center.lat + dLat).toFixed(6),
  ].join(',');
}

/** Smallest bbox (lng,lat,lng,lat) that contains every center's own `radiusM` bbox. */
export function buildMapillaryClusterBbox(centers: readonly LatLng[], radiusM = MAPILLARY_BBOX_RADIUS_M): string {
  if (centers.length === 1) return buildMapillaryBbox(centers[0], radiusM);
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const c of centers) {
    const [cw, cs, ce, cn] = buildMapillaryBbox(c, radiusM).split(',').map(Number);
    w = Math.min(w, cw);
    s = Math.min(s, cs);
    e = Math.max(e, ce);
    n = Math.max(n, cn);
  }
  return [w, s, e, n].map((v) => v.toFixed(6)).join(',');
}

const signInBbox = (sign: LatLng, bbox: string) => {
  const [w, s, e, n] = bbox.split(',').map(Number);
  return sign.lng >= w && sign.lng <= e && sign.lat >= s && sign.lat <= n;
};

export function buildMapillaryUrl(center: LatLng | readonly LatLng[], radiusM = MAPILLARY_BBOX_RADIUS_M): string {
  const params = new URLSearchParams({
    fields: 'id,object_value,geometry,aligned_direction',
    bbox: Array.isArray(center) ? buildMapillaryClusterBbox(center, radiusM) : buildMapillaryBbox(center as LatLng, radiusM),
    object_values: MAPILLARY_NTOR_OBJECT_VALUES.join(','),
    limit: String(MAPILLARY_PAGE_LIMIT),
  });
  return `${MAPILLARY_ENDPOINT}?${params.toString()}`;
}

export const defaultMapillaryFetcher: MapillaryFetcher = async (url, headers, signal) => {
  const timeout = AbortSignal.timeout(MAPILLARY_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const res = await fetch(url, {
    method: 'GET',
    signal: combined,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      ...headers,
    },
  });
  if (!res.ok) throw new MapillaryHttpError(res.status);
  return (await res.json()) as MapillaryResponse;
};

const NTOR_SET = new Set<string>(MAPILLARY_NTOR_OBJECT_VALUES);

export function parseMapillarySigns(resp: unknown): ParsedMapillarySign[] {
  const data = (resp as MapillaryResponse | undefined)?.data;
  if (!Array.isArray(data)) return [];
  const out: ParsedMapillarySign[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const f = item as MapillaryFeature;
    if (typeof f.object_value !== 'string' || !NTOR_SET.has(f.object_value)) continue;
    const coords = f.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const [lng, lat] = coords;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    const dir =
      typeof f.aligned_direction === 'number' && Number.isFinite(f.aligned_direction)
        ? ((f.aligned_direction % 360) + 360) % 360
        : undefined;
    out.push({ lat, lng, alignedDirection: dir, objectValue: f.object_value });
  }
  return out;
}

/**
 * True when one of the "No turn on red" signs applies to the approach arriving at `light` on bearing
 * `approachBrg`: the sign faces the car (its `alignedDirection` within 45° of approachBrg + 180), sits on
 * the approach side (40 m before to 12 m past the light node along the approach), and is not across a
 * wide median (≤ 15 m left / ≤ 25 m right of the approach line). Without a direction for the sign or an
 * approach bearing nothing can be decided, so the answer is false.
 */
export function matchNoTurnOnRedSign(
  signs: readonly ParsedMapillarySign[],
  light: LatLng,
  approachBrg?: number,
): boolean {
  if (approachBrg === undefined || !Number.isFinite(approachBrg)) return false;
  const expectedFacing = (approachBrg + 180) % 360;
  for (const s of signs) {
    if (s.alignedDirection === undefined) continue;
    const dist = haversineM(light, s);
    if (dist > MAPILLARY_MATCH_DIST_M) continue;
    if (angleDiffDeg(s.alignedDirection, expectedFacing) > MAPILLARY_MAX_DIR_DIFF_DEG) continue;
    const rel = dist < 0.5 ? 0 : ((bearingDeg(light, s) - approachBrg) * Math.PI) / 180;
    const alongM = dist * Math.cos(rel); // + past the light node, - before it (approach side)
    const rightM = dist * Math.sin(rel); // + right of the approach line
    if (alongM < -MAPILLARY_SIGN_MAX_BEFORE_M || alongM > MAPILLARY_SIGN_MAX_PAST_M) continue;
    if (rightM < -MAPILLARY_SIGN_MAX_LEFT_M || rightM > MAPILLARY_SIGN_MAX_RIGHT_M) continue;
    return true;
  }
  return false;
}

function approachBearingAt(route: RouteCandidate, distanceM: number): number | undefined {
  if (route.points.length < 2) return undefined;
  const startM = Math.max(0, distanceM - 30);
  const endM = Math.min(route.lengthM, distanceM);
  const a = pointAtDistance(route.points, startM);
  const b = pointAtDistance(route.points, endM);
  if (haversineM(a, b) >= 5) return bearingDeg(a, b);
  const aheadM = Math.min(route.lengthM, distanceM + 20);
  const c = pointAtDistance(route.points, aheadM);
  return haversineM(b, c) >= 5 ? bearingDeg(b, c) : undefined;
}

function httpStatusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

interface ClusterMember {
  key: string;
  center: LatLng;
}

/**
 * One shared, bounded call for a cluster of nearby lights. Resolves (never rejects) to each member's signs inside
 * its own bbox, or undefined on any failure (or when a truncated multi-light answer found nothing there).
 */
function lookupCluster(
  members: readonly ClusterMember[],
  fetcher: MapillaryFetcher,
  headers: Record<string, string>,
): Promise<Map<string, ParsedMapillarySign[] | undefined>> {
  const life = mapillaryLifetime;
  const signal = AbortSignal.any([AbortSignal.timeout(MAPILLARY_TIMEOUT_MS), life.signal]);
  const url = buildMapillaryUrl(members.length === 1 ? members[0].center : members.map((m) => m.center));
  const shared = (async (): Promise<Map<string, ParsedMapillarySign[] | undefined>> => {
    const out = new Map<string, ParsedMapillarySign[] | undefined>();
    try {
      // Bounded even when a custom fetcher ignores its signal.
      const resp = await raceSignal(fetcher(url, headers, signal), signal);
      const signs = parseMapillarySigns(resp);
      const raw = (resp as MapillaryResponse | undefined)?.data;
      const truncated = members.length > 1 && Array.isArray(raw) && raw.length >= MAPILLARY_PAGE_LIMIT;
      for (const m of members) {
        const box = buildMapillaryBbox(m.center);
        const own = members.length === 1 ? signs : signs.filter((x) => signInBbox(x, box));
        if (truncated) {
          // The answer may be cut off: signs found are real evidence for this request, but neither "none" nor
          // a partial list may be cached as the complete answer for this light.
          out.set(m.key, own.length ? own : undefined);
          continue;
        }
        if (!life.signal.aborted) mapillaryCache.set(m.key, own, own.length ? MAPILLARY_CACHE_TTL_MS : MAPILLARY_EMPTY_TTL_MS);
        out.set(m.key, own);
      }
    } catch (err) {
      if (life.signal.aborted) return out;
      const status = httpStatusOf(err);
      if (status === 401 || status === 403) mapillaryBlockedUntil = Math.max(mapillaryBlockedUntil, Date.now() + MAPILLARY_AUTH_COOLDOWN_MS);
      else if (status === 429) mapillaryBlockedUntil = Math.max(mapillaryBlockedUntil, Date.now() + MAPILLARY_RATE_COOLDOWN_MS);
      for (const m of members) mapillaryFailures.set(m.key, true);
      // never fail or spam logs on Mapillary errors/timeouts
    }
    return out;
  })();
  return shared;
}

/**
 * Registers `key` as in flight before its cluster's call starts, so a concurrent lookup (e.g. the final pass while
 * the early pass still has clusters queued) joins it instead of spending budget on a duplicate call.
 */
function registerInflight(key: string): {
  promise: Promise<ParsedMapillarySign[] | undefined>;
  settle: (signs: ParsedMapillarySign[] | undefined) => void;
} {
  let settle!: (signs: ParsedMapillarySign[] | undefined) => void;
  const pending = new Promise<ParsedMapillarySign[] | undefined>((resolve) => (settle = resolve));
  const promise: Promise<ParsedMapillarySign[] | undefined> = pending.finally(() => {
    if (mapillaryInflight.get(key) === promise) mapillaryInflight.delete(key);
  });
  mapillaryInflight.set(key, promise);
  return { promise, settle };
}

/** Rejects when `signal` aborts, even if `p` ignores it. */
function raceSignal<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Resolves with `p`, or with undefined as soon as `signal` aborts (the caller stops waiting). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) return p;
  return raceSignal(p, signal).catch(() => undefined);
}

export interface RightOnRedOptions {
  /** Aborting stops waiting (and starting new calls); calls already sent finish in the background to warm the cache. */
  signal?: AbortSignal;
  fetcher?: MapillaryFetcher;
  turnOnRedSourceByControl?: WeakMap<TrafficControl, TurnOnRedSource> | Map<TrafficControl, TurnOnRedSource>;
  /**
   * New Mapillary calls this request may still start (default: a fresh MAX_MAPILLARY_CALLS). Pass the same object
   * to several calls of one request (an early lookup for the best route, then all routes) so they share the cap.
   */
  callBudget?: { remaining: number };
}

/**
 * Sets `turnOnRed` on `'signal'` controls across `routes` (expected in rank order):
 *  - Inside NYC: `'prohibited'` (city-wide rule); source `'city-rule'` for right-turn lights only.
 *  - Outside NYC, for right-turn lights only, queries Mapillary `map_features` and sets `'prohibited'`
 *    (source `'mapillary'`) when a matching sign is found. Lights without evidence stay undefined.
 *    At most MAX_MAPILLARY_CALLS new calls per request; skipped when MAPILLARY_TOKEN is absent.
 * Never throws and never leaks `MAPILLARY_TOKEN`.
 */
export async function populateRightOnRed(routes: RouteCandidate[], opts: RightOnRedOptions = {}): Promise<void> {
  const token = mapillaryToken();
  const fetcher = opts.fetcher ?? (token ? defaultMapillaryFetcher : undefined);

  interface RightTurnTarget {
    control: TrafficControl;
    approachBrg?: number;
  }
  // Insertion order = priority: best-ranked route first, then by distance from the start.
  const byKey = new Map<string, RightTurnTarget[]>();

  for (const route of routes) {
    const controls = route.trafficControls;
    if (!controls?.length) continue;
    const signalDistances = controls.filter((x) => x.kind === 'signal').map((x) => x.distanceM);
    const ordered = controls.filter((x) => x.kind === 'signal').sort((a, b) => a.distanceM - b.distanceM);
    for (const c of ordered) {
      const right = movementAtControl(route.maneuvers, c.distanceM, signalDistances) === 'right';
      if (isInNyc(c)) {
        c.turnOnRed = 'prohibited';
        if (right) opts.turnOnRedSourceByControl?.set(c, 'city-rule');
        continue;
      }
      if (!fetcher || !right) continue;
      const key = signalKey(c);
      let list = byKey.get(key);
      if (!list) byKey.set(key, (list = []));
      list.push({ control: c, approachBrg: approachBearingAt(route, c.distanceM) });
    }
  }

  if (!fetcher || !byKey.size) return;

  const authHeaders: Record<string, string> = token ? { Authorization: `OAuth ${token}` } : {};
  const apply = (targets: RightTurnTarget[], signs: readonly ParsedMapillarySign[] | undefined) => {
    if (!signs?.length) return;
    for (const t of targets) {
      if (!matchNoTurnOnRedSign(signs, t.control, t.approachBrg)) continue;
      t.control.turnOnRed = 'prohibited';
      opts.turnOnRedSourceByControl?.set(t.control, 'mapillary');
    }
  };

  const joined: Array<Promise<void>> = [];
  const budget = opts.callBudget ?? { remaining: MAX_MAPILLARY_CALLS };
  type PlannedMember = ClusterMember & { targets: RightTurnTarget[] } & ReturnType<typeof registerInflight>;
  /** New calls in priority order; nearby lights join the first cluster whose seed light is within the radius. */
  const clusters: Array<{ seed: LatLng; members: PlannedMember[] }> = [];
  for (const [key, targets] of byKey) {
    // Cache hits cost no network round trip, so apply them even when the fetch signal is already aborted.
    const cached = mapillaryCache.get(key);
    if (cached) {
      apply(targets, cached);
      continue;
    }
    if (opts.signal?.aborted) continue;
    if (mapillaryFailures.get(key)) continue; // failed recently: undecided until the negative entry expires
    const inflight = mapillaryInflight.get(key);
    if (inflight) {
      // It never fails by itself: the request that made the call is gone (Workers; see SharedInflight). Undecided, then.
      const orGone = inflight.catch(() => {
        if (mapillaryInflight.get(key) === inflight) mapillaryInflight.delete(key);
        return undefined;
      });
      joined.push(untilAborted(orGone, opts.signal).then((signs) => apply(targets, signs)));
      continue;
    }
    const center = targets[0].control;
    const home = clusters.find((c) => haversineM(c.seed, center) <= MAPILLARY_CLUSTER_RADIUS_M);
    if (home) home.members.push({ key, center, targets, ...registerInflight(key) });
    else if (budget.remaining > 0) {
      budget.remaining--;
      clusters.push({ seed: center, members: [{ key, center, targets, ...registerInflight(key) }] });
    }
  }

  if (opts.signal?.aborted || (!joined.length && !clusters.length)) return;

  let next = 0;
  const worker = async () => {
    while (next < clusters.length) {
      if (opts.signal?.aborted || mapillaryBlockedUntil > Date.now()) return;
      const { members } = clusters[next++];
      void lookupCluster(members, fetcher, authHeaders).then((byKey) => {
        for (const m of members) m.settle(byKey.get(m.key));
      });
      await Promise.all(members.map(async (m) => apply(m.targets, await untilAborted(m.promise, opts.signal))));
    }
  };
  try {
    await Promise.all([...joined, ...Array.from({ length: Math.min(MAPILLARY_CONCURRENCY, clusters.length) }, worker)]);
  } finally {
    // Clusters never started (aborted or provider blocked): release their in-flight entries and refund their calls.
    for (let i = next; i < clusters.length; i++) {
      budget.remaining++;
      for (const m of clusters[i].members) m.settle(undefined);
    }
    next = clusters.length;
  }
}
