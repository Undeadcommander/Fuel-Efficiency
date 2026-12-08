/**
 * Neighborhood-detour detection and repair hints for spirited-drive loops (server).
 *
 * Loop skeletons use arbitrary map points as waypoints. Routing snaps each one to the nearest road, which is often a
 * residential street, a cul-de-sac or a parking lot, so the drive dives into a subdivision and back out. This module
 * finds those detours on a routed loop and says where the waypoint should move (onto the through road the route
 * left), so discovery can re-route the loop without them.
 *
 * Two signals, both measured around each waypoint:
 * - spur: the route arrives at the waypoint and leaves by the same road (dead end, driveway, U-turn). Any road class.
 * - residential excursion: the waypoint sits on residential streets (posted/estimated <= 25 mph inside a town), with
 *   faster roads before and after. Twisty rural roads are slow too, so the town test matters: OSRM estimates every
 *   untagged residential street at its 25 mph floor, and TomTom marks towns with URBAN sections. The route must also
 *   turn off the through road (a highway that slows to 25 mph along a small town's main street keeps its name), and
 *   on OSRM routes, whose limits and "town" are both guesses from speed, the excursion must come back near where it
 *   left (a slow canyon road between two highways goes somewhere; a subdivision loop does not).
 */
import { haversineM, indexAtDistance, pointAtDistance } from '../../src/shared/geo';
import { mphToMs } from '../../src/shared/units';
import type { LatLng, RouteCandidate, RoutePoint } from '../../src/shared/types';
import { roadNameLookup } from './roadCharacter';
import type { RoadStretch } from './routingShared';

const STEP_M = 20;
/** Positions this close (m) on the way in and the way out count as the same road. */
const RETRACE_TOLERANCE_M = 40;
/** Shorter in-and-out wiggles (turning into a side street to reach the road's other carriageway) are ignored. */
const MIN_SPUR_M = 150;
/**
 * A route that drives in and back out over its own geometry (a driveway, a farm lane, a short dead end) lines up
 * within a few meters; this allows for an apex a few meters off. Hairpins and switchbacks are two separate carriageways, further apart than this, so a short
 * spur is accepted only when it retraces this tightly.
 */
const TIGHT_RETRACE_M = 12;
/** Tight retraces at least this long (one way) are spurs: a driveway into somebody's yard is never part of a drive. */
const MIN_TIGHT_SPUR_M = 40;
/** Apex search step for tight retraces (an apex off by x m puts the two sides 2x apart). */
const TIGHT_APEX_STEP_M = 5;
/**
 * A loop that starts and ends this far up the same dead end (the start snapped onto a driveway or private lane) has
 * its start moved onto the road at the end of it. Longer shared stems are the user's own way in and out.
 */
const MAX_START_SPUR_M = 300;
/** The moved start sits this far past the end of the dead end, so routing snaps it onto the through road. */
const START_PAST_JUNCTION_M = 40;
/** A residential stretch shorter than this around a waypoint is just the junction, not a detour. */
const MIN_EXCURSION_M = 250;
/** Faster road this long ends a residential excursion (shorter fast bits are collector stubs inside the neighborhood). */
const THROUGH_ROAD_M = 120;
/** Residential: posted/estimated limit at or below this. */
const RESIDENTIAL_MAX_MS = mphToMs(25) + 0.2;
/** A "detour" longer than this share of the loop is the loop itself (the whole area is streets), not a detour. */
const MAX_DETOUR_SHARE = 0.35;
/** The route never came near this waypoint (snapped far away): nothing to judge. */
const MAX_SNAP_M = 1_500;
/** The repaired waypoint sits this far before the point where the route left the through road. */
const ANCHOR_BACKOFF_M = 60;
/** The dead end's turnaround may sit this far past (or before) the point nearest the waypoint. */
const APEX_SEARCH_M = 150;
/** A waypoint matches the earliest route point within this of the best match (the route may pass it twice). */
const MATCH_SLACK_M = 30;
/** OSRM residential excursions: path length at least this multiple of the straight line between its ends. */
const MIN_EXCURSION_DETOUR_RATIO = 2;
/** Repaired waypoints closer together than this are merged (two waypoints in one neighborhood share an anchor). */
const MERGE_WAYPOINTS_M = 150;
/** A start on residential streets is moved to the first through road if it is at most this far along the loop. */
const MAX_START_STEM_M = 4_000;

export interface LoopDetour {
  /** Index of the waypoint in the skeleton (1 .. n-2). */
  viaIndex: number;
  kind: 'spur' | 'residential';
  /** The detour on the route's distance axis. */
  startM: number;
  endM: number;
  /** Where the waypoint should move: on the through road just before the detour began. */
  anchor: LatLng;
}

export interface DetourReport {
  detours: LoopDetour[];
  /** Total detour length (overlaps merged), m. */
  detourM: number;
  /**
   * Where the loop could begin instead: the road at the end of the dead end the loop starts and ends on (always
   * checked), or, when `relocateStart` was asked for and the loop starts on residential streets, the first
   * through-road point after the start.
   */
  betterStart?: LatLng;
  /**
   * The loop starts and ends up a short dead end (driveway): `betterStart` is the road at its end. That point fits any
   * loop from this start, whichever way the loop leaves.
   */
  startOnSpur?: boolean;
}

/** Road facts along a route, sampled by distance. */
function roadLookup(route: RouteCandidate) {
  const limits = route.speedLimits;
  const urban = route.roadSections.filter((s) => s.kind === 'urban');
  let li = 0;
  let ui = 0;
  let lastD = -1;
  // Lookups are mostly monotonic; restart the cursors when they are not.
  const at = (d: number) => {
    if (d < lastD) li = ui = 0;
    lastD = d;
    while (li < limits.length - 1 && limits[li].endDistanceM < d) li++;
    while (ui < urban.length - 1 && urban[ui].endDistanceM < d) ui++;
    const l = limits[li];
    const limit = l && d >= l.startDistanceM && d <= l.endDistanceM ? l.limitMs : undefined;
    const u = urban[ui];
    const inTown = Boolean(u && d >= u.startDistanceM && d <= u.endDistanceM);
    return { limit, inTown };
  };
  return {
    residential(d: number): boolean {
      const { limit, inTown } = at(d);
      return limit !== undefined && limit <= RESIDENTIAL_MAX_MS && inTown;
    },
  };
}

/**
 * Where the route visits `p`, searching [fromM, toM]: the earliest point nearly as close as the closest one, so a
 * return leg passing nearer later does not skip the next waypoint's search window.
 */
function closestDistance(points: readonly RoutePoint[], p: LatLng, fromM: number, toM: number): { d: number; gapM: number } {
  let bestGap = Infinity;
  for (const q of points) {
    if (q.distanceM < fromM) continue;
    if (q.distanceM > toM) break;
    bestGap = Math.min(bestGap, haversineM(p, q));
  }
  for (const q of points) {
    if (q.distanceM < fromM) continue;
    const g = haversineM(p, q);
    if (g <= bestGap + MATCH_SLACK_M) return { d: q.distanceM, gapM: g };
  }
  return { d: fromM, gapM: Infinity };
}

/** Half-width of the pre-extracted uniform 5 m sample table around each waypoint when checking spurs. */
const SPUR_TABLE_PAD_M = 1_500;
const STEP_TO_APEX_RATIO = STEP_M / TIGHT_APEX_STEP_M;

interface SpurSampleTable {
  c0: number;
  cMax: number;
  atStep: (k: number) => LatLng;
}

/**
 * Extracts a flat uniform 5 m sample table around `d` using a single monotonic segment cursor over `points`,
 * avoiding repeated binary searches inside the 77-apex x step spur loop. Falls back to `pointAtDistance` for
 * unusually long (> SPUR_TABLE_PAD_M) spurs.
 */
function buildSpurTable(points: RoutePoint[], d: number, lengthM: number): SpurSampleTable {
  const c0 = Math.max(0, d - APEX_SEARCH_M);
  const cMax = Math.min(lengthM, d + APEX_SEARCH_M);
  const loD = Math.max(0, c0 - SPUR_TABLE_PAD_M);
  const hiD = Math.min(lengthM, cMax + SPUR_TABLE_PAD_M);
  const minK = Math.ceil((loD - c0) / TIGHT_APEX_STEP_M);
  const maxK = Math.floor((hiD - c0) / TIGHT_APEX_STEP_M);
  const count = Math.max(0, maxK - minK + 1);
  const lats = new Float64Array(count);
  const lngs = new Float64Array(count);
  if (count > 0) {
    const last = points.length - 1;
    let seg = indexAtDistance(points, c0 + minK * TIGHT_APEX_STEP_M);
    for (let idx = 0; idx < count; idx++) {
      const q = c0 + (minK + idx) * TIGHT_APEX_STEP_M;
      while (seg < last && points[seg + 1].distanceM <= q) seg++;
      const a = points[seg];
      const b = points[Math.min(seg + 1, last)];
      const span = b.distanceM - a.distanceM;
      const t = span > 0 ? Math.min(1, Math.max(0, (q - a.distanceM) / span)) : 0;
      lats[idx] = a.lat + (b.lat - a.lat) * t;
      lngs[idx] = a.lng + (b.lng - a.lng) * t;
    }
  }
  return {
    c0,
    cMax,
    atStep: (k: number) => {
      const idx = k - minK;
      if (idx >= 0 && idx < count) return { lat: lats[idx], lng: lngs[idx] };
      return pointAtDistance(points, c0 + k * TIGHT_APEX_STEP_M);
    },
  };
}

/**
 * The longest in-and-out around `d`: the turnaround may be a little past the waypoint (end of the street, a
 * cul-de-sac bulb), so try apexes within APEX_SEARCH_M, every `apexStepM`. Returns the apex and how far the route
 * retraces either side within `toleranceM`.
 */
function spurAround(
  table: SpurSampleTable,
  d: number,
  lengthM: number,
  toleranceM = RETRACE_TOLERANCE_M,
  apexStepM = STEP_M,
): { apexM: number; spurM: number } {
  let best = { apexM: d, spurM: 0 };
  const stride = Math.max(1, Math.round(apexStepM / TIGHT_APEX_STEP_M));
  for (let offset = 0; ; offset += stride) {
    const c = table.c0 + offset * TIGHT_APEX_STEP_M;
    if (c > table.cMax) break;
    const s = retraceAround(table, offset, c, lengthM, toleranceM);
    if (s > best.spurM) best = { apexM: c, spurM: s };
  }
  return best;
}

/**
 * The spur at a waypoint: a long in-and-out on the loose test (dead-end roads, cul-de-sacs with a turning bulb), or a
 * short one that retraces its own geometry (a driveway). Undefined when neither.
 */
function spurAt(points: RoutePoint[], d: number, lengthM: number): { apexM: number; spurM: number } | undefined {
  const table = buildSpurTable(points, d, lengthM);
  const loose = spurAround(table, d, lengthM);
  if (loose.spurM >= MIN_SPUR_M) return loose;
  const tight = spurAround(table, d, lengthM, TIGHT_RETRACE_M, TIGHT_APEX_STEP_M);
  return tight.spurM >= MIN_TIGHT_SPUR_M ? tight : undefined;
}

/**
 * How far the loop's start and its end run back over the same road (m): the length of the dead end both sit on.
 * 0 when the loop leaves one way and comes back another. Sampled every STEP_M, so up to STEP_M short.
 */
function startSpurM(points: RoutePoint[], lengthM: number): number {
  let last = 0;
  for (let s = STEP_M; 2 * s <= lengthM; s += STEP_M) {
    if (haversineM(pointAtDistance(points, s), pointAtDistance(points, lengthM - s)) > TIGHT_RETRACE_M) break;
    last = s;
  }
  return last;
}

/** How far the route before `d` and after `d` run over the same road (m), within `toleranceM`. */
function retraceAround(
  table: SpurSampleTable,
  apexOffset: number,
  d: number,
  lengthM: number,
  toleranceM = RETRACE_TOLERANCE_M,
): number {
  let stepSteps = STEP_TO_APEX_RATIO;
  let last = 0;
  while (true) {
    const s = stepSteps * TIGHT_APEX_STEP_M;
    if (d - s < 0 || d + s > lengthM) break;
    if (haversineM(table.atStep(apexOffset - stepSteps), table.atStep(apexOffset + stepSteps)) > toleranceM) break;
    last = s;
    stepSteps += STEP_TO_APEX_RATIO;
  }
  return last;
}

/**
 * The residential stretch around `d`: walk outward until a through road at least THROUGH_ROAD_M long. Undefined when
 * `d` is not residential or the stretch runs into the start/end of the loop.
 */
function residentialStretch(isRes: (d: number) => boolean, d: number, lengthM: number): { startM: number; endM: number } | undefined {
  if (!isRes(d)) return undefined;
  const edge = (dir: -1 | 1): number | undefined => {
    let lastRes = d;
    for (let x = d + dir * STEP_M; x >= 0 && x <= lengthM; x += dir * STEP_M) {
      if (isRes(x)) lastRes = x;
      else if (Math.abs(x - lastRes) >= THROUGH_ROAD_M) return lastRes;
    }
    return undefined;
  };
  const startM = edge(-1);
  const endM = edge(1);
  return startM === undefined || endM === undefined ? undefined : { startM, endM };
}

/**
 * Finds neighborhood detours at the skeleton's waypoints (skeleton = [start, ...vias, start]).
 * `relocateStart` also reports a better start when the loop begins on residential streets.
 */
export function findLoopDetours(
  route: RouteCandidate,
  skeleton: readonly LatLng[],
  opts: { relocateStart?: boolean; stretches?: readonly RoadStretch[] } = {},
): DetourReport {
  const points = route.points;
  const lengthM = points.at(-1)?.distanceM ?? 0;
  if (points.length < 2 || lengthM <= 0) return { detours: [], detourM: 0 };
  const road = roadLookup(route);
  const isRes = (d: number) => road.residential(d);
  const maxDetourM = MAX_DETOUR_SHARE * lengthM;
  const detours: LoopDetour[] = [];
  const nameAt = roadNameLookup(route, opts.stretches);
  const estimatedRoads = route.dataSource !== 'tomtom';
  /** Did the route turn off the road it was on? Unknown names count as yes (only spurs and speeds to go on). */
  const leftThroughRoad = (startM: number, viaM: number, endM: number) => {
    const at = nameAt(viaM)?.toLowerCase();
    if (!at) return true;
    const before = nameAt(Math.max(0, startM - THROUGH_ROAD_M / 2))?.toLowerCase();
    const after = nameAt(Math.min(lengthM, endM + THROUGH_ROAD_M / 2))?.toLowerCase();
    return at !== before || at !== after;
  };

  let fromM = 0;
  for (let i = 1; i < skeleton.length - 1; i++) {
    const hit = closestDistance(points, skeleton[i], fromM, lengthM);
    if (hit.gapM > MAX_SNAP_M) continue;
    fromM = hit.d;
    const spur = spurAt(points, hit.d, lengthM);
    let startM = Infinity;
    let endM = -Infinity;
    let kind: LoopDetour['kind'] | undefined;
    if (spur && 2 * spur.spurM <= maxDetourM) {
      kind = 'spur';
      startM = spur.apexM - spur.spurM;
      endM = spur.apexM + spur.spurM;
    }
    const res = residentialStretch(isRes, hit.d, lengthM);
    const resLen = res ? res.endM - res.startM : 0;
    const comesBack = () =>
      resLen >= MIN_EXCURSION_DETOUR_RATIO * Math.max(STEP_M, haversineM(pointAtDistance(points, res!.startM), pointAtDistance(points, res!.endM)));
    if (
      res &&
      resLen >= MIN_EXCURSION_M &&
      resLen <= maxDetourM &&
      leftThroughRoad(res.startM, hit.d, res.endM) &&
      (!estimatedRoads || comesBack())
    ) {
      kind ??= 'residential';
      startM = Math.min(startM, res.startM);
      endM = Math.max(endM, res.endM);
    }
    if (!kind) continue;
    const anchor = pointAtDistance(points, Math.max(0, startM - ANCHOR_BACKOFF_M));
    detours.push({ viaIndex: i, kind, startM, endM, anchor: { lat: anchor.lat, lng: anchor.lng } });
  }

  let betterStart: LatLng | undefined;
  let startOnSpur = false;
  // The start snapped onto a driveway: begin at the road instead (the loop drives the same either way, minus the yard).
  const stem = startSpurM(points, lengthM);
  if (stem >= MIN_TIGHT_SPUR_M && stem <= MAX_START_SPUR_M && stem + START_PAST_JUNCTION_M < lengthM / 2) {
    const p = pointAtDistance(points, stem + START_PAST_JUNCTION_M);
    betterStart = { lat: p.lat, lng: p.lng };
    startOnSpur = true;
  }
  if (opts.relocateStart && isRes(0)) {
    for (let x = STEP_M; x <= Math.min(MAX_START_STEM_M, lengthM / 3); x += STEP_M) {
      if (isRes(x)) continue;
      let through = true;
      for (let y = x; y < x + THROUGH_ROAD_M; y += STEP_M) if (isRes(y)) through = false;
      if (through) {
        const p = pointAtDistance(points, x + ANCHOR_BACKOFF_M);
        betterStart = { lat: p.lat, lng: p.lng };
        startOnSpur = false; // this point depends on which way the loop leaves
        break;
      }
    }
  }

  return {
    detours,
    detourM: mergedLength(detours),
    ...(betterStart ? { betterStart } : {}),
    ...(startOnSpur ? { startOnSpur } : {}),
  };
}

function mergedLength(ds: readonly LoopDetour[]): number {
  const spans = ds.map((d) => [d.startM, d.endM] as const).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur: [number, number] | undefined;
  for (const [s, e] of spans) {
    if (cur && s <= cur[1]) cur[1] = Math.max(cur[1], e);
    else {
      if (cur) total += cur[1] - cur[0];
      cur = [s, e];
    }
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

/**
 * The skeleton with each detoured waypoint moved to its anchor and, if given, a new start/end. Waypoints that end up
 * on top of each other (or of the start) are merged, so two waypoints in one neighborhood don't make a dead-end loop.
 */
export function repairSkeleton(skeleton: readonly LatLng[], report: DetourReport): LatLng[] {
  const out = skeleton.map((p) => ({ lat: p.lat, lng: p.lng }));
  for (const d of report.detours) out[d.viaIndex] = d.anchor;
  if (report.betterStart) {
    out[0] = report.betterStart;
    out[out.length - 1] = report.betterStart;
  }
  const start = out[0];
  const vias: LatLng[] = [];
  for (const p of out.slice(1, -1)) {
    const prev = vias.at(-1) ?? start;
    if (haversineM(prev, p) >= MERGE_WAYPOINTS_M) vias.push(p);
  }
  while (vias.length && haversineM(vias.at(-1)!, start) < MERGE_WAYPOINTS_M) vias.pop();
  return [start, ...vias, out[out.length - 1]];
}

// ---------------------------------------------------------------------------
// Whole-loop scan: neighborhood stretches anywhere on the loop
// ---------------------------------------------------------------------------
//
// The waypoint checks above only look where the loop skeleton put a waypoint. The router can also shortcut through
// a subdivision on its own (TomTom's thrilling routing likes winding streets). This scan walks the whole loop for
// "enclaves": runs of local streets between through roads, confirmed by at least two more pieces of evidence.

/** Local street: posted/estimated limit at or below this (TomTom; and OSRM routes without raw speeds). */
const LOCAL_MAX_LIMIT_MS = mphToMs(30) + 0.2;
/** OSRM: raw typical speed at or below this (its residential/unclassified default is ~25 km/h; tertiary ~40). */
const LOCAL_MAX_RAW_SPEED_MS = 8.5;
/** A run starting or ending this close to the loop's start/end is the drive's own way in or out (a stem). */
const STEM_EDGE_M = 150;
/** Evidence needed on top of "local streets" before a run is called a neighborhood. */
const MIN_ENCLAVE_EVIDENCE = 2;
const TURN_TYPES = new Set(['turn-left', 'turn-right', 'sharp-left', 'sharp-right', 'uturn']);
const MIN_TURNS_PER_KM = 4;
const MIN_STOPS_PER_KM = 3;
const MIN_CROSSINGS_PER_KM = 6;
/** Street-name suffixes typical of subdivisions. A weak hint: never decisive on its own. */
const SUBDIVISION_SUFFIX = /\b(court|ct|circle|cir|place|pl|lane|ln|terrace|ter|trail|trl|way|loop|cove|cv|path)\.?$/i;

export type EnclaveEvidence = 'turned-off' | 'many-turns' | 'many-stops' | 'subdivision-names' | 'many-crossings';

export interface Enclave {
  startM: number;
  endM: number;
  evidence: EnclaveEvidence[];
}

export interface EnclaveScan {
  /** Neighborhood stretches away from the drive's start/end, ascending. */
  enclaves: Enclave[];
  /** Their total length, m. */
  enclaveM: number;
  /** enclaveM / loop length. */
  share: number;
  /** Local streets the drive starts or ends on (not penalized: the user picked that start), m. */
  stemM: number;
}

/** Local-street test at a distance, by provider. */
function localLookup(route: RouteCandidate, stretches: readonly RoadStretch[]): (d: number) => boolean {
  const limits = route.speedLimits;
  const urban = route.roadSections.filter((s) => s.kind === 'urban');
  const tomtom = route.dataSource === 'tomtom';
  let si = 0;
  let li = 0;
  let ui = 0;
  let lastD = -1;
  // Lookups are mostly monotonic; restart the cursors when they are not.
  return (d) => {
    if (d < lastD) si = li = ui = 0;
    lastD = d;
    while (si < stretches.length - 1 && stretches[si].endDistanceM <= d) si++;
    const s = stretches[si];
    const st = s && d >= s.startDistanceM && d < s.endDistanceM ? s : undefined;
    if (st?.ref?.trim()) return false; // numbered routes are through roads
    if (!tomtom && st?.rawSpeedMs !== undefined) return st.rawSpeedMs <= LOCAL_MAX_RAW_SPEED_MS;
    while (li < limits.length - 1 && limits[li].endDistanceM < d) li++;
    const l = limits[li];
    const limit = l && d >= l.startDistanceM && d <= l.endDistanceM ? l.limitMs : undefined;
    if (limit === undefined || limit > (tomtom ? LOCAL_MAX_LIMIT_MS : RESIDENTIAL_MAX_MS)) return false;
    while (ui < urban.length - 1 && urban[ui].endDistanceM < d) ui++;
    const u = urban[ui];
    return Boolean(u && d >= u.startDistanceM && d <= u.endDistanceM);
  };
}

/** Runs of local street, closed by THROUGH_ROAD_M of through road. */
function localRuns(isLocal: (d: number) => boolean, lengthM: number): Array<{ startM: number; endM: number }> {
  const runs: Array<{ startM: number; endM: number }> = [];
  let cur: { startM: number; endM: number } | undefined;
  for (let d = 0; d <= lengthM; d += STEP_M) {
    if (isLocal(d)) {
      if (cur && d - cur.endM < THROUGH_ROAD_M) cur.endM = d;
      else {
        if (cur) runs.push(cur);
        cur = { startM: d, endM: d };
      }
    }
  }
  if (cur) runs.push(cur);
  return runs;
}

/**
 * Scans the whole loop for neighborhood stretches. A run of local streets (no route number; TomTom: <= 30 mph in
 * town; OSRM: its residential-speed default) 250 m to 35% of the loop long counts when at least two of these agree:
 * the route turned off one named road and back onto another, many turns, many stops, subdivision-style street
 * names, many side streets passed (OSRM). A street that keeps its name through the run (a small town's main street)
 * never counts. Runs touching the loop's start or end are the user's own way in or out and are reported as stemM.
 */
export function scanLoopForEnclaves(route: RouteCandidate, stretches: readonly RoadStretch[] = []): EnclaveScan {
  const points = route.points;
  const lengthM = points.at(-1)?.distanceM ?? 0;
  const empty: EnclaveScan = { enclaves: [], enclaveM: 0, share: 0, stemM: 0 };
  if (points.length < 2 || lengthM <= 0) return empty;
  const isLocal = localLookup(route, stretches);
  const nameAt = roadNameLookup(route, stretches);
  const norm = (s: string | undefined) => s?.trim().toLowerCase() || undefined;
  const enclaves: Enclave[] = [];
  let stemM = 0;

  for (const run of localRuns(isLocal, lengthM)) {
    const len = run.endM - run.startM;
    if (len < MIN_EXCURSION_M) continue;
    if (run.startM <= STEM_EDGE_M || run.endM >= lengthM - STEM_EDGE_M) {
      stemM += len;
      continue;
    }
    if (len > MAX_DETOUR_SHARE * lengthM) continue;

    const before = norm(nameAt(Math.max(0, run.startM - THROUGH_ROAD_M / 2)));
    const after = norm(nameAt(Math.min(lengthM, run.endM + THROUGH_ROAD_M / 2)));
    // Interior samples only, and names seen for at least two samples: the run's edges sit on the junctions.
    const seen = new Map<string, number>();
    for (let d = run.startM + STEP_M / 2; d < run.endM; d += STEP_M) {
      const n = norm(nameAt(d));
      if (n) seen.set(n, (seen.get(n) ?? 0) + STEP_M);
    }
    const inside = new Map([...seen].filter(([, m]) => m >= 2 * STEP_M));
    // One street all the way through, the same before and after: a main street, not a neighborhood.
    if (before && before === after && inside.size === 1 && inside.has(before)) continue;

    const km = len / 1000;
    const evidence: EnclaveEvidence[] = [];
    const insideNames = [...inside.keys()];
    if (insideNames.length && before && after && insideNames.every((n) => n !== before && n !== after)) evidence.push('turned-off');
    const turns = route.maneuvers.filter((m) => TURN_TYPES.has(m.type) && m.distanceM >= run.startM - 30 && m.distanceM <= run.endM + 30);
    if (turns.length >= 2 && turns.length / km >= MIN_TURNS_PER_KM) evidence.push('many-turns');
    const stopsAt = new Set<number>();
    for (const m of route.maneuvers) if (m.likelyStop && m.distanceM >= run.startM && m.distanceM <= run.endM) stopsAt.add(Math.round(m.distanceM / 30));
    for (const c of route.trafficControls ?? []) if (c.distanceM >= run.startM && c.distanceM <= run.endM) stopsAt.add(Math.round(c.distanceM / 30));
    if (stopsAt.size >= 2 && stopsAt.size / km >= MIN_STOPS_PER_KM) evidence.push('many-stops');
    const suffixM = [...inside].reduce((s, [n, m]) => s + (SUBDIVISION_SUFFIX.test(n) ? m : 0), 0);
    if (suffixM >= 0.5 * len) evidence.push('subdivision-names');
    let crossings = 0;
    let crossKnown = false;
    for (const s of stretches) {
      if (s.crossings === undefined || s.endDistanceM <= run.startM || s.startDistanceM >= run.endM) continue;
      crossKnown = true;
      const span = s.endDistanceM - s.startDistanceM;
      const overlap = Math.min(s.endDistanceM, run.endM) - Math.max(s.startDistanceM, run.startM);
      crossings += span > 0 ? (s.crossings * overlap) / span : 0;
    }
    if (crossKnown && crossings / km >= MIN_CROSSINGS_PER_KM) evidence.push('many-crossings');

    if (evidence.length >= MIN_ENCLAVE_EVIDENCE) enclaves.push({ startM: run.startM, endM: run.endM, evidence });
  }

  const enclaveM = enclaves.reduce((s, e) => s + (e.endM - e.startM), 0);
  return { enclaves, enclaveM, share: enclaveM / lengthM, stemM };
}

/** Points on the through road just outside an enclave, for a bypass probe. */
export function enclaveGates(route: RouteCandidate, e: Enclave): { entry: LatLng; exit: LatLng } {
  const lengthM = route.points.at(-1)?.distanceM ?? 0;
  const a = pointAtDistance(route.points, Math.max(0, e.startM - ANCHOR_BACKOFF_M));
  const b = pointAtDistance(route.points, Math.min(lengthM, e.endM + ANCHOR_BACKOFF_M));
  return { entry: { lat: a.lat, lng: a.lng }, exit: { lat: b.lat, lng: b.lng } };
}

/** Where along the skeleton an extra waypoint at route distance `d` belongs (index to insert at, 1..n-1). */
export function insertionIndex(route: RouteCandidate, skeleton: readonly LatLng[], d: number): number {
  const lengthM = route.points.at(-1)?.distanceM ?? 0;
  let fromM = 0;
  for (let i = 1; i < skeleton.length - 1; i++) {
    const hit = closestDistance(route.points, skeleton[i], fromM, lengthM);
    if (hit.d > d) return i;
    fromM = hit.d;
  }
  return skeleton.length - 1;
}

/** Total length of local street along a route (any run, stems included), m. For checking a bypass probe. */
export function localStreetM(route: RouteCandidate, stretches: readonly RoadStretch[] = []): number {
  const lengthM = route.points.at(-1)?.distanceM ?? 0;
  const isLocal = localLookup(route, stretches);
  let m = 0;
  for (let d = 0; d <= lengthM; d += STEP_M) if (isLocal(d)) m += STEP_M;
  return m;
}
