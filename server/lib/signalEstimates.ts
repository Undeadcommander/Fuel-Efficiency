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
 *    so extracted sign coordinates/bearings are kept only in a short-lived,
 *    bounded in-memory TtlLru (6 h TTL, 2,000 bboxes) to deduplicate route
 *    refreshes and alternative candidates within an isolate.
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
import { usTimeZoneAt } from './simulatedTraffic';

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
export type TimeRegime = 'am-peak' | 'pm-peak' | 'midday' | 'evening' | 'weekend' | 'late-night';
export type TurnOnRedSource = 'mapillary' | 'city-rule';

/** Maneuver search radius around a signal along the route, m. */
const MANEUVER_MATCH_RADIUS_M = 90;

/** Planning cycle lengths (s) — FHWA Signal Timing Manual (2nd Ed.) Ch. 5 / Ch. 6. */
const CYCLE_MINOR_S = 60; // 2-phase / minor x minor junction
const CYCLE_MIXED_S = 90; // major x minor or protected left on one street
const CYCLE_MAJOR_S = 120; // major x major / 8-phase dual-ring with protected lefts on both

/** Cycle scale factors by time of day / weekday — FHWA STM Ch. 5 & Ch. 8. */
const CYCLE_SCALE_AM_PEAK = 1.15;
const CYCLE_SCALE_PM_PEAK = 1.25;
const CYCLE_SCALE_MIDDAY = 1.0;
const CYCLE_SCALE_OFF_PEAK = 0.88; // evening (19-23), early morning (5-7), and weekends
const CYCLE_SCALE_LATE_NIGHT = 0.65; // late-night actuated / flash operation (23-5)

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
  // Queens / Nassau County border (Little Neck -> Bellerose -> Rosedale -> Far Rockaway)
  [40.775, -73.732],
  [40.735, -73.700],
  [40.665, -73.725],
  [40.595, -73.738],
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

/**
 * Determines the car's movement ('straight' | 'left' | 'right') at a light from
 * nearby maneuvers (~90 m). When `allSignalDistances` is provided, each maneuver
 * only binds to its nearest signal (or signals within 25 m) so a turn at one
 * city block doesn't bleed onto an adjacent block 70-90 m away.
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
    if (d > MANEUVER_MATCH_RADIUS_M || d >= bestDist) continue;
    if (allSignalDistances?.length && d > 25) {
      const nearerExists = allSignalDistances.some((sd) => Math.abs(sd - m.distanceM) + 1 < d);
      if (nearerExists) continue;
    }
    bestDist = d;
    closest = m;
  }
  if (!closest) return 'straight';
  if (LEFT_MANEUVERS.has(closest.type)) return 'left';
  if (RIGHT_MANEUVERS.has(closest.type)) return 'right';
  return 'straight';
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
  } else {
    // 5-7 AM early morning and 19-23 evening
    regime = 'evening';
  }
  return { hour, weekday, regime, timeZone };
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
};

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
  const routeLanes = f.routeLanes ?? defaultApproachLanes(f.routeHighway);
  const crossLanes = f.crossLanes ?? defaultApproachLanes(f.crossHighway);

  const sources: Array<'osm' | 'mapillary' | 'city-rule'> = ['osm'];
  if (input.turnOnRedSource && !sources.includes(input.turnOnRedSource)) {
    sources.push(input.turnOnRedSource);
  }

  // ---- Pedestrian (mid-block crosswalk) signals -----------------------------------------
  if (input.kind === 'pedestrian-signal') {
    let redChance =
      routeBase === undefined ? 0.16 : routeBase >= 3.0 ? 0.2 : routeBase >= 2.4 ? 0.18 : 0.14;
    if (regime === 'am-peak' || regime === 'pm-peak') redChance *= 1.15;
    else if (regime === 'evening' || regime === 'weekend') redChance *= 0.9;
    else if (regime === 'late-night') redChance *= 0.5;

    let waitS = 14 + (routeLanes >= 2 || (routeBase ?? 0) >= 3.0 ? 2 : 0);
    if (regime === 'evening' || regime === 'weekend') waitS *= 0.9;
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
          : regime === 'midday'
            ? CYCLE_SCALE_MIDDAY
            : CYCLE_SCALE_OFF_PEAK;
  cycleS *= cycleScale;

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
  if (regime === 'late-night') {
    const throughArterial =
      input.movement === 'straight' && (routeMajor || (routeBase !== undefined && routeBase >= 1.75) || onCorridor);
    if (throughArterial && !isMinorApproach) {
      redChance *= LATE_NIGHT_MAJOR_RED_FACTOR;
    } else if (input.movement === 'right' && routeBase !== undefined && routeBase >= 1.75) {
      redChance *= 0.65;
    }
  }

  const redPhaseS = cycleS * (1 - gOverC);
  let waitS = redPhaseS / 2 + STARTUP_LOST_TIME_S;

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
    basis.push(input.turnOnRed === 'prohibited' ? 'no turn on red' : 'right turn on red');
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
  const totalLen = Math.max(1, route.lengthM);
  const totalTimeMs = Math.max(0, route.travelTimeS) * 1000;

  // Precompute indices & distances of intersection signals for neighbor spacing and maneuver binding.
  const signalIndices: number[] = [];
  const signalDistances: number[] = [];
  controls.forEach((c, idx) => {
    if (c.kind === 'signal') {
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

    let turnOnRed = c.turnOnRed;
    let turnOnRedSource = opts.turnOnRedSourceByControl?.get(c);
    if (c.kind === 'signal' && turnOnRed === undefined && isInNyc(c)) {
      turnOnRed = 'prohibited';
      c.turnOnRed = 'prohibited';
      turnOnRedSource = 'city-rule';
    }

    const movement = movementAtControl(route.maneuvers, c.distanceM, signalDistances);
    const atLightMs = baseMs + (Math.min(1, Math.max(0, c.distanceM / totalLen)) * totalTimeMs);
    const { regime } = localTimeAtLight(new Date(atLightMs), c);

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

export const MAPILLARY_ENDPOINT = 'https://graph.mapillary.com/map_features';
export const MAPILLARY_NTOR_OBJECT_VALUES = [
  'regulatory--no-turn-on-red--g1',
  'regulatory--no-turn-on-red--g2',
  'regulatory--no-turn-on-red--g3',
  'regulatory--no-right-turn-on-red--g1',
] as const;

export const MAX_MAPILLARY_CALLS = 10;
const MAPILLARY_BBOX_RADIUS_M = 60;
const MAPILLARY_MATCH_DIST_M = 40;
const MAPILLARY_MAX_DIR_DIFF_DEG = 60;
const MAPILLARY_TIMEOUT_MS = 5_000;
const MAPILLARY_CACHE_TTL_MS = 6 * 3600 * 1000; // 6 h ephemeral in-memory LRU per isolate (Terms §5/§11)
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
  alignedDirection?: number;
  objectValue: string;
}

const mapillaryCache = new TtlLru<ParsedMapillarySign[]>(MAPILLARY_CACHE_MAX_ENTRIES, MAPILLARY_CACHE_TTL_MS);

/** Test hook: clears the Mapillary feature cache. */
export function resetMapillaryCache(): void {
  mapillaryCache.clear();
}

export function mapillaryCacheStats(): { entries: number } {
  return { entries: mapillaryCache.size };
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

export function buildMapillaryUrl(center: LatLng, radiusM = MAPILLARY_BBOX_RADIUS_M): string {
  const params = new URLSearchParams({
    fields: 'id,object_value,geometry,aligned_direction',
    bbox: buildMapillaryBbox(center, radiusM),
    object_values: MAPILLARY_NTOR_OBJECT_VALUES.join(','),
    limit: '100',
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
  if (!res.ok) throw new Error(`Mapillary HTTP ${res.status}`);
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
 * Matches parsed "No turn on red" signs to a light's approach.
 * If `alignedDirection` is present (compass bearing the sign faces), requires the
 * sign to roughly face the approaching car (opposite `approachBrg`, within 60°)
 * and not sit on the opposite side of a wide boulevard; otherwise falls back to
 * proximity within ~40 m.
 */
export function matchNoTurnOnRedSign(
  signs: readonly ParsedMapillarySign[],
  light: LatLng,
  approachBrg?: number,
): boolean {
  for (const s of signs) {
    if (haversineM(light, s) > MAPILLARY_MATCH_DIST_M) continue;
    if (s.alignedDirection !== undefined && approachBrg !== undefined) {
      const expectedFacing = (approachBrg + 180) % 360;
      if (angleDiffDeg(s.alignedDirection, expectedFacing) > MAPILLARY_MAX_DIR_DIFF_DEG) continue;
      // Lateral offset to the right of approachBrg (negative = far left / opposite carriageway).
      const brgToSign = bearingDeg(light, s);
      const dist = haversineM(light, s);
      const lateralRightM = dist * Math.sin(((brgToSign - approachBrg) * Math.PI) / 180);
      if (lateralRightM < -15) continue;
    }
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

export interface RightOnRedOptions {
  signal?: AbortSignal;
  fetcher?: MapillaryFetcher;
  turnOnRedSourceByControl?: WeakMap<TrafficControl, TurnOnRedSource> | Map<TrafficControl, TurnOnRedSource>;
}

/**
 * Sets `turnOnRed` on `'signal'` controls across `routes`:
 *  - Inside NYC: `'prohibited'` with source `'city-rule'`.
 *  - Outside NYC, for right-turn lights only, queries Mapillary `map_features`
 *    (≤ MAX_MAPILLARY_CALLS per request, skipped when MAPILLARY_TOKEN is absent).
 * Never throws and never leaks `MAPILLARY_TOKEN`.
 */
export async function populateRightOnRed(routes: RouteCandidate[], opts: RightOnRedOptions = {}): Promise<void> {
  const token = mapillaryToken();
  const fetcher = opts.fetcher ?? (token ? defaultMapillaryFetcher : undefined);

  interface RightTurnTarget {
    control: TrafficControl;
    approachBrg?: number;
  }
  const byKey = new Map<string, RightTurnTarget[]>();

  for (const route of routes) {
    const controls = route.trafficControls;
    if (!controls?.length) continue;
    const signalDistances = controls.filter((x) => x.kind === 'signal').map((x) => x.distanceM);
    for (const c of controls) {
      if (c.kind !== 'signal') continue;
      if (isInNyc(c)) {
        c.turnOnRed = 'prohibited';
        opts.turnOnRedSourceByControl?.set(c, 'city-rule');
        continue;
      }
      if (!fetcher) continue;
      if (movementAtControl(route.maneuvers, c.distanceM, signalDistances) !== 'right') continue;
      const key = signalKey(c);
      let list = byKey.get(key);
      if (!list) byKey.set(key, (list = []));
      list.push({ control: c, approachBrg: approachBearingAt(route, c.distanceM) });
    }
  }

  if (!fetcher || !byKey.size || opts.signal?.aborted) return;

  const authHeaders: Record<string, string> = token ? { Authorization: `OAuth ${token}` } : {};
  let callsUsed = 0;
  const work: Array<{ key: string; targets: RightTurnTarget[]; cached?: ParsedMapillarySign[] }> = [];

  for (const [key, targets] of byKey) {
    const cached = mapillaryCache.get(key);
    if (cached) {
      work.push({ key, targets, cached });
    } else if (callsUsed < MAX_MAPILLARY_CALLS) {
      callsUsed++;
      work.push({ key, targets });
    }
  }

  await Promise.allSettled(
    work.map(async (item) => {
      if (opts.signal?.aborted) return;
      let signs = item.cached;
      if (!signs) {
        try {
          const url = buildMapillaryUrl(item.targets[0].control);
          const resp = await fetcher(url, authHeaders, opts.signal);
          signs = parseMapillarySigns(resp);
          mapillaryCache.set(item.key, signs);
        } catch {
          return; // Never fail or spam logs on Mapillary errors/timeouts
        }
      }
      for (const t of item.targets) {
        const prohibited = matchNoTurnOnRedSign(signs, t.control, t.approachBrg);
        t.control.turnOnRed = prohibited ? 'prohibited' : 'allowed';
        opts.turnOnRedSourceByControl?.set(t.control, 'mapillary');
      }
    }),
  );
}
