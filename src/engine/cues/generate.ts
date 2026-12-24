/**
 * WORKSTREAM C: turns a planned speed profile into DrivingCues that say
 * exactly where and how to accelerate, cruise, coast, brake and stop, plus
 * hills, traffic and (at spirited/exhilarating) fun-but-legal technique.
 */
import { DEFAULT_SIGNAL_SETTINGS, isLight, signalKey, stopChance, stopWaitS } from '../../shared/signals';
import type { CueKind, DrivingCue, Maneuver, RouteCandidate, SignalSettings, TrafficControl, TrafficControlKind, TrafficSeverity } from '../../shared/types';
import { mphToMs } from '../../shared/units';
import { coastDistanceM, coastSpeedAfter, stoppedFuel } from '../physics';
import { ifFeature } from '../vehicleData/confidence';
import { controlKey, plansToStop, siteExpectation, siteStopChance, siteWaitS, type ControlStopDelta } from './controls';
import { CONTROL_MERGE_RADIUS_M, validControls, type ControlSite, type Hill, type PlannedStop, type SlowPoint, type TwistySection } from './features';
import { M_ACCEL, M_BRAKE, M_COAST, M_CRUISE, modeRuns, type SpeedPlan } from './profile';
import { gridIndex, kindAt, type RouteGrid } from './sampling';
import {
  accelerateHow,
  adverb,
  brakeHow,
  coastHow,
  cruiseHow,
  dist,
  feet,
  gearAt,
  mph,
  ordinal,
  pct,
  placeFromDescription,
  rpmIn,
  streetOf,
  type CueContext,
} from './text';

export interface CueInputs {
  route: RouteCandidate;
  grid: RouteGrid;
  hills: Hill[];
  twisty: TwistySection[];
  stops: PlannedStop[];
  slows: SlowPoint[];
  merges: Array<{ idx: number; maneuver: Maneuver }>;
  plan: SpeedPlan;
  base: SpeedPlan;
  ctx: CueContext;
  signals?: SignalSettings;
  controlDeltas?: ControlStopDelta[];
}

interface RawEntry {
  cue: DrivingCue;
  priority: number;
  critical: boolean;
  /** Never deduped (pull-away after a stop, info). */
  exempt: boolean;
  /** A light/yield cue: if it is dropped, its savedFuel moves to the cue that covers it (counts and savings stay consistent). */
  foldSaved: boolean;
}

/** A lower limit this soon after a light is the one to pull away to. */
const PULL_AWAY_LOOK_M = 200;

interface PrecomputedControl {
  delta: ControlStopDelta;
  at: number;
  lim: number;
  /** Lowest limit from the line to PULL_AWAY_LOOK_M past it: the most to pull away to after a stop. */
  limPast: number;
  key: string | undefined;
  /** Cross street for the cue: the mapped one, else the nearest maneuver's street (see lightName). */
  name: string | undefined;
  corridor: boolean;
  matchedIdx: number;
  turnTag: string | undefined;
  turnTargetMph: number | undefined;
  vApproach: number;
  vDecelApproach: number;
  grade: number;
  minGeomCueAtM: number;
  rawCoastMed: number;
  rawCoastHigh: number;
  sightCapM: number;
  dYield: number;
  vLineYield: number;
  latYield: number;
  lngYield: number;
  dLow: number;
  vLineLow: number;
  latLow: number;
  lngLow: number;
  dMed: number;
  vLineMed: number;
  latMed: number;
  lngMed: number;
  dHigh: number;
  vLineHigh: number;
  latHigh: number;
  lngHigh: number;
}

interface PrecomputedCueState {
  route: RouteCandidate;
  grid: RouteGrid;
  hills: Hill[];
  twisty: TwistySection[];
  stops: PlannedStop[];
  slows: SlowPoint[];
  merges: Array<{ idx: number; maneuver: Maneuver }>;
  base: SpeedPlan;
  controlDeltas: ControlStopDelta[] | undefined;
  ctxKind: CueContext['kind'];
  ctxTier: CueContext['conf']['tier'];
  ctxVehicle: CueContext['vehicle'];
  ctxModel: CueContext['model'];
  ctxFun: boolean;
  ctxT: number;
  ctxCoastPref: number;
  ctxHillStrategy: number;
  ctxAccelIntensity: CueContext['dyn']['accelIntensity'];
  idleRate: number;
  baseEntries: RawEntry[];
  controls: PrecomputedControl[];
  corridors: Corridor[];
  followUps: FollowUpLight[];
}

/** >= 3 lights within CORRIDOR_MAX_GAP_M of each other: one cue at the start, worded per the lights' red chances. */
interface Corridor {
  members: PrecomputedControl[];
  startAtM: number;
  endAtM: number;
  lat: number;
  lng: number;
  targetSpeedMs: number;
  lim: number;
  spanM: number;
}

/**
 * A light that gets no decision-point cue of its own: absorbed into a stop within CONTROL_MERGE_RADIUS_M (its cost is
 * that stop's), or right at the destination (not counted). It still gets a short keyed cue so its red chance and
 * wait stay editable from the cue sheet.
 */
interface FollowUpLight {
  control: TrafficControl;
  site: ControlSite | undefined;
  at: number;
  cueAtM: number;
  lat: number;
  lng: number;
  key: string;
  name: string | undefined;
  relation: 'after' | 'before' | 'at' | 'destination';
  /** 'stop sign', 'all-way stop', 'U-turn', 'stop' (for 'after' / 'before' / 'at'). */
  stopWhat: string;
  stopName: string | undefined;
  gapM: number;
  lim: number;
}

const precomputeCache = new WeakMap<SpeedPlan, PrecomputedCueState>();

const PRIORITY: Record<CueKind, number> = {
  stop: 9,
  traffic: 8,
  brake: 7,
  coast: 6,
  'hill-climb': 5,
  'hill-descent': 5,
  fun: 4,
  accelerate: 4,
  cruise: 2,
  info: 1,
};

/** Cues closer than this are merged/deduped (critical ones survive). */
export const MIN_CUE_GAP_M = 100;

/** Accelerate cues shorter than this, or to a target below MIN_ACCEL_TARGET_MS, aren't worth a cue ("pull away to 0 mph"). */
export const MIN_ACCEL_CUE_M = 100;
export const MIN_ACCEL_TARGET_MS = mphToMs(3);

const SEVERITY_WORD: Record<TrafficSeverity, string> = {
  slow: 'Slow',
  queuing: 'Queuing',
  stationary: 'Stop-and-go',
  closed: 'Closure',
  roadwork: 'Roadwork',
  unknown: 'Slow',
};

const CORRIDOR_MAX_GAP_M = 410;

/** A light without a mapped cross street borrows the street of a maneuver this close to it. */
export const LIGHT_NAME_RADIUS_M = 60;

/**
 * Cross street to name a light by: the mapped one, else the street of the nearest turn/keep maneuver within
 * LIGHT_NAME_RADIUS_M. Never the street the route is on as it reaches the intersection (the street of the last
 * maneuver before that window); undefined then ("Light ahead").
 */
function lightNamer(route: RouteCandidate): (c: TrafficControl, atM: number) => string | undefined {
  const mans = route.maneuvers.filter((m) => Number.isFinite(m.distanceM)).sort((a, b) => a.distanceM - b.distanceM);
  const norm = (x: string) => x.trim().toLowerCase();
  return (c, atM) => {
    const ref = Number.isFinite(c.distanceM) ? c.distanceM : atM;
    let lo = 0;
    let hi = mans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (mans[mid].distanceM < ref - LIGHT_NAME_RADIUS_M) lo = mid + 1;
      else hi = mid;
    }
    const current = lo > 0 ? streetOf(mans[lo - 1]) : undefined;
    const usable = (x: string | undefined): x is string => !!x && x.trim().length > 0 && (!current || norm(x) !== norm(current));
    if (usable(c.crossStreet)) return c.crossStreet;
    let best: Maneuver | undefined;
    let bestD = Infinity;
    for (let k = lo; k < mans.length && mans[k].distanceM <= ref + LIGHT_NAME_RADIUS_M; k++) {
      const m = mans[k];
      if (m.type === 'depart' || m.type === 'arrive') continue;
      const dd = Math.abs(m.distanceM - ref);
      if (dd < bestD) {
        bestD = dd;
        best = m;
      }
    }
    const st = streetOf(best);
    return usable(st) ? st : undefined;
  };
}

/** `list` sorted ascending by idx. Returns the same array when it already is (identical to a stable copy+sort). */
function sortedByIdx<T extends { idx: number }>(list: T[]): T[] {
  for (let i = 1; i < list.length; i++) if (list[i].idx < list[i - 1].idx) return [...list].sort((a, b) => a.idx - b.idx);
  return list;
}

/** Lookups over the non-arrival stops that replace per-light / per-hill linear scans of the stop list. */
interface StopIndex {
  /** Nearest non-arrival stop to `at` by distance; ties go to the earlier stop in idx order (`byIdx` = stops sorted by idx). */
  nearestNonArrival(byIdx: PlannedStop[], at: number): PlannedStop | undefined;
  /** Any non-arrival stop with startIdx < idx < endIdx. */
  hasNonArrivalBetween(startIdx: number, endIdx: number): boolean;
  /** First non-arrival stop (in list order) with distanceM < at and at - distanceM <= radiusM. */
  firstNonArrivalBefore(at: number, radiusM: number): PlannedStop | undefined;
}

const stopIndexCache = new WeakMap<PlannedStop[], StopIndex>();

function stopIndexFor(stops: PlannedStop[]): StopIndex {
  let ix = stopIndexCache.get(stops);
  if (!ix) {
    ix = buildStopIndex(stops);
    stopIndexCache.set(stops, ix);
  }
  return ix;
}

function buildStopIndex(stops: PlannedStop[]): StopIndex {
  // Position in `stops` is the tie-break rank (the original linear scans returned the first match in list order).
  const entries = stops.map((st, rank) => ({ st, rank })).filter((e) => !e.st.arrival);
  const finite = entries.every((e) => Number.isFinite(e.st.distanceM) && Number.isFinite(e.st.idx));
  if (!finite) {
    // Degenerate input (NaN): keep the exact original scans.
    return {
      nearestNonArrival(byIdx, at) {
        let stop: PlannedStop | undefined;
        for (const st of byIdx) if (!st.arrival && (!stop || Math.abs(st.distanceM - at) < Math.abs(stop.distanceM - at))) stop = st;
        return stop;
      },
      hasNonArrivalBetween: (a, b) => stops.some((st) => !st.arrival && st.idx > a && st.idx < b),
      firstNonArrivalBefore: (at, r) => stops.find((st) => !st.arrival && st.distanceM < at && at - st.distanceM <= r),
    };
  }
  // By distance (ties by rank in `stops`), and by idx.
  const byDist = [...entries].sort((a, b) => a.st.distanceM - b.st.distanceM || a.rank - b.rank);
  const idxs = entries.map((e) => e.st.idx).sort((a, b) => a - b);
  const lowerDist = (x: number): number => {
    let lo = 0;
    let hi = byDist.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byDist[mid].st.distanceM < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return {
    nearestNonArrival(byIdx, at) {
      if (byDist.length === 0) return undefined;
      const lo = lowerDist(at);
      let best = Infinity;
      if (lo > 0) best = Math.min(best, Math.abs(byDist[lo - 1].st.distanceM - at));
      if (lo < byDist.length) best = Math.min(best, Math.abs(byDist[lo].st.distanceM - at));
      // Everything tied at the best distance (each side of `at`); the earliest in idx order wins.
      let pick: PlannedStop | undefined;
      const consider = (st: PlannedStop) => {
        if (!pick || byIdx.indexOf(st) < byIdx.indexOf(pick)) pick = st;
      };
      for (let i = lo - 1; i >= 0 && Math.abs(byDist[i].st.distanceM - at) === best; i--) consider(byDist[i].st);
      for (let i = lo; i < byDist.length && Math.abs(byDist[i].st.distanceM - at) === best; i++) consider(byDist[i].st);
      return pick;
    },
    hasNonArrivalBetween(startIdx, endIdx) {
      // First idx strictly greater than startIdx.
      let lo = 0;
      let hi = idxs.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (idxs[mid] <= startIdx) lo = mid + 1;
        else hi = mid;
      }
      return lo < idxs.length && idxs[lo] < endIdx;
    },
    firstNonArrivalBefore(at, radiusM) {
      let pick: { st: PlannedStop; rank: number } | undefined;
      // Candidates have at - radiusM <= distanceM < at (tiny slack for floating-point rounding of the subtraction).
      for (let i = lowerDist(at - radiusM - 1e-6); i < byDist.length && byDist[i].st.distanceM < at; i++) {
        const e = byDist[i];
        if (at - e.st.distanceM <= radiusM && (!pick || e.rank < pick.rank)) pick = e;
      }
      return pick?.st;
    },
  };
}

function pointAtGrid(grid: RouteGrid, atM: number): { lat: number; lng: number } {
  if (grid.n <= 1) return { lat: grid.lat[0] ?? 0, lng: grid.lng[0] ?? 0 };
  const pos = Math.max(0, Math.min(grid.n - 1, atM / grid.step));
  const i = Math.min(grid.n - 2, Math.floor(pos));
  const t = Math.max(0, Math.min(1, pos - i));
  return {
    lat: grid.lat[i] + (grid.lat[i + 1] - grid.lat[i]) * t,
    lng: grid.lng[i] + (grid.lng[i + 1] - grid.lng[i]) * t,
  };
}

function precomputeCueState(inp: CueInputs): PrecomputedCueState {
  const { route, grid, plan, base, ctx } = inp;
  const { n, dist: D, limit } = grid;
  const v = plan.v;
  const entries: RawEntry[] = [];
  let seq = 0;

  const saved = (i0: number, i1: number): number | undefined => {
    const a = Math.max(0, Math.min(n - 1, i0));
    const b = Math.max(0, Math.min(n - 1, i1));
    if (b <= a) return undefined;
    const s = base.cumFuel[b] - base.cumFuel[a] - (plan.cumFuel[b] - plan.cumFuel[a]);
    return s > 1e-4 ? Math.round(s * 10000) / 10000 : undefined;
  };

  const push = (
    kind: CueKind,
    idx: number,
    title: string,
    detail: string,
    extra: Partial<DrivingCue> & { endIdx?: number; critical?: boolean; exempt?: boolean; foldSaved?: boolean } = {},
  ): DrivingCue => {
    const at = extra.atDistanceM ?? D[Math.max(0, Math.min(n - 1, idx))];
    const p =
      extra.lat !== undefined && extra.lng !== undefined
        ? { lat: extra.lat, lng: extra.lng }
        : pointAtGrid(grid, at);
    const { endIdx, critical, exempt, foldSaved, ...rest } = extra;
    const endD = endIdx !== undefined && endIdx > idx ? D[Math.min(n - 1, endIdx)] : undefined;
    const cue: DrivingCue = {
      id: `${kind}-${Math.round(at)}-${seq++}`,
      kind,
      atDistanceM: at,
      ...(endD !== undefined && endD > at + 1 ? { endDistanceM: endD } : {}),
      lat: p.lat,
      lng: p.lng,
      title,
      detail,
      ...rest,
    };
    entries.push({
      cue,
      priority: PRIORITY[kind],
      critical: critical ?? (kind === 'stop' || kind === 'traffic'),
      exempt: exempt ?? false,
      foldSaved: foldSaved ?? false,
    });
    return cue;
  };

  const stopsByIdx = sortedByIdx(inp.stops);
  const slowsByIdx = sortedByIdx(inp.slows);
  const stopIndex = stopIndexFor(inp.stops);
  /** First entry (lowest idx) within [idx - before, idx + after] of an idx-sorted list (binary search). */
  const near = <T extends { idx: number }>(list: T[], idx: number, before: number, after: number): T | undefined => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].idx < idx - before) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length && list[lo].idx <= idx + after ? list[lo] : undefined;
  };

  /** What the car is slowing for at sample e (end of a decel zone). */
  const reasonAt = (startIdx: number, e: number): { text: string; stop?: PlannedStop } => {
    const stop = near(stopsByIdx, e, 3, 3);
    if (stop) {
      if (stop.arrival) return { text: 'your destination', stop };
      if (stop.control?.kind === 'stop-sign') {
        return { text: stop.control.crossStreet ? `the stop sign at ${stop.control.crossStreet}` : 'the stop sign', stop };
      }
      if (stop.control?.kind === 'all-way-stop') {
        return { text: stop.control.crossStreet ? `the all-way stop at ${stop.control.crossStreet}` : 'the all-way stop', stop };
      }
      const st = streetOf(stop.maneuver);
      return { text: st ? `the stop for ${st}` : 'the stop ahead', stop };
    }
    const slow = near(slowsByIdx, e, 3, 3);
    if (slow) {
      const st = streetOf(slow.maneuver);
      const dir = /left/.test(slow.maneuver.type) ? 'left' : /right/.test(slow.maneuver.type) ? 'right' : '';
      if (slow.maneuver.type === 'roundabout') return { text: 'the roundabout' };
      return { text: `the ${dir ? `${dir} ` : ''}turn${st ? ` onto ${st}` : ''}` };
    }
    const after = Math.min(n - 1, e + 1);
    if (limit[after] < limit[startIdx] - 0.5) return { text: `the ${mph(limit[after])} mph zone` };
    for (let k = e; k <= Math.min(n - 1, e + 4); k++) {
      const ti = grid.trafficIdx[k];
      if (ti >= 0 && grid.trafficIdx[startIdx] < 0) {
        const place = placeFromDescription(route.traffic[ti]?.description);
        return { text: place ? `slow traffic near ${place}` : 'the slow traffic ahead' };
      }
    }
    for (let k = e; k <= Math.min(n - 1, e + 3); k++) if (plan.curveCap[k] < v[startIdx] - 1) return { text: 'the bend' };
    const descent = inp.hills.find((h) => h.kind === 'descent' && Math.abs(h.startIdx - e) <= 15);
    if (descent) return { text: 'and over the crest' };
    return { text: mph(v[e]) >= 3 ? `back down to ${mph(v[e])} mph` : 'down for the stop ahead' };
  };

  const runs = modeRuns(plan, grid, 60);
  /** Lowest posted limit on [a, b]: advice for a stretch must respect its strictest limit. */
  const minLimit = (a: number, b: number) => {
    let m = Infinity;
    for (let k = Math.max(0, a); k <= Math.min(n - 1, b); k++) m = Math.min(m, limit[k]);
    return Number.isFinite(m) ? m : limit[Math.max(0, Math.min(n - 1, a))];
  };

  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    const s = run.startIdx;
    const eNext = Math.min(n - 1, run.endIdx + 1);
    const lenM = D[eNext] - D[s];

    if (run.mode === M_ACCEL) {
      const v0 = v[s];
      const v1 = v[eNext];
      const fromStop = v0 < 0.5;
      if (v1 - v0 < 2.2 && !fromStop) continue;
      const accel = lenM > 0 ? (v1 * v1 - v0 * v0) / (2 * lenM) : 0;
      const seconds = plan.cumTime[eNext] - plan.cumTime[s] - plan.dwell[eNext];
      const merge = inp.merges.find((m) => m.idx >= s - Math.round(250 / grid.step) && m.idx <= eNext);
      const slow = near(slowsByIdx, s, 3, 3);
      const stop = near(stopsByIdx, s, 1, 1);
      const limitUp = limit[Math.min(n - 1, eNext)] > limit[Math.max(0, s - 3)] + 0.5;
      const trafficClears = s > 0 && grid.trafficIdx[Math.max(0, s - 2)] >= 0 && grid.trafficIdx[eNext] < 0;
      const target = mph(v1);
      const how = accelerateHow(ctx, { fromStop, targetMs: v1, seconds, accelMs2: accel, merge: Boolean(merge) });
      const savedFuel = saved(s, eNext);
      if (merge) {
        const st = streetOf(merge.maneuver) ?? 'the highway';
        if (ctx.fun) {
          push('fun', s, `Strong, legal merge onto ${st}`, `Use the whole ramp to reach traffic speed (~${target} mph). ${how}`, {
            endIdx: eNext,
            targetSpeedMs: v1,
            intensity: ctx.dyn.accelIntensity,
          });
        } else {
          push('accelerate', s, `Merge onto ${st}: build to ${target} mph`, how, {
            endIdx: eNext,
            targetSpeedMs: v1,
            intensity: ctx.dyn.accelIntensity === 'gentle' ? 'moderate' : ctx.dyn.accelIntensity,
            savedFuel,
          });
        }
        continue;
      }
      if (v1 < MIN_ACCEL_TARGET_MS || lenM < MIN_ACCEL_CUE_M) continue;
      let title: string;
      if (fromStop && s === 0) title = `Pull away ${adverb(ctx)} to ${target} mph`;
      else if (fromStop) {
        const st = stop && !stop.arrival ? streetOf(stop.maneuver) : undefined;
        const prep = stop?.control && stop.maneuver.type === 'straight' ? 'from' : 'onto';
        title = `Pull away ${adverb(ctx)}${st ? ` ${prep} ${st}` : ''} to ${target} mph`;
      } else if (slow) {
        const st = streetOf(slow.maneuver);
        title = ctx.fun
          ? `Smooth, brisk corner exit${st ? ` onto ${st}` : ''}: roll on to ${target} mph`
          : `Out of the turn${st ? ` onto ${st}` : ''}: build ${adverb(ctx)} to ${target} mph`;
      } else if (limitUp) title = `Limit rises to ${mph(limit[eNext])} mph: build ${adverb(ctx)} to ${target} mph`;
      else if (trafficClears) title = `Traffic clears: build back ${adverb(ctx)} to ${target} mph`;
      else title = `Accelerate ${adverb(ctx)} to ${target} mph`;
      push('accelerate', s, title, how, {
        endIdx: eNext,
        targetSpeedMs: v1,
        intensity: ctx.dyn.accelIntensity,
        savedFuel,
        exempt: fromStop,
      });
      continue;
    }

    if (run.mode === M_CRUISE) {
      if (lenM < 1200) continue;
      // Split at posted-limit changes so one cue never spans a limit drop ("Cruise at 65" into a 50 zone).
      const pieces: Array<[number, number]> = [];
      let ps = s;
      for (let k = s + 1; k <= eNext; k++) {
        if (k === eNext || Math.abs(limit[k] - limit[ps]) > 0.45) {
          pieces.push([ps, k]);
          ps = k;
        }
      }
      if (pieces.length === 0) pieces.push([s, eNext]);
      for (const [cs, ce] of pieces) {
        const segM = D[ce] - D[cs];
        if (segM < 1200) continue;
        let inTraffic = 0;
        for (let k = cs; k <= ce; k++) if (grid.trafficIdx[k] >= 0) inTraffic++;
        if (inTraffic > (ce - cs + 1) / 2) continue; // the traffic cue covers it
        const mid = Math.round((cs + ce) / 2);
        let vMed = v[mid];
        // Typical cruise speed: the most common rounded mph within the stretch.
        const counts = new Map<number, number>();
        for (let k = cs; k <= ce; k++) counts.set(mph(v[k]), (counts.get(mph(v[k])) ?? 0) + 1);
        let best = 0;
        for (const [k, c] of counts)
          if (c > best) {
            best = c;
            vMed = k * 0.44704;
          }
        // Never advise more than the strictest limit on this stretch (the boundary point belongs to the next one).
        const lim = minLimit(cs, Math.max(cs, ce - 1));
        vMed = Math.min(vMed, lim);
        let lo = Infinity;
        let hi = -Infinity;
        let maxG = 0;
        let traffic = false;
        for (let k = cs; k <= ce; k++) {
          const e = grid.elev[k];
          if (Number.isFinite(e)) {
            lo = Math.min(lo, e);
            hi = Math.max(hi, e);
          }
          maxG = Math.max(maxG, Math.abs(grid.grade[k]));
          if (grid.trafficIdx[k] >= 0) traffic = true;
        }
        const flat = !grid.hasElevation || (hi - lo < 12 && maxG < 0.02);
        const motorway = kindAt(grid, mid) === 'motorway';
        const sweetSpot = ctx.cfg.ecoBand > 0 && motorway && vMed < lim * ctx.cfg.cruiseFraction - 0.3 && vMed >= lim - 4.6;
        const title = `Cruise at ${mph(vMed)} mph${segM > 1600 ? ` for ${dist(segM)}` : ''}`;
        push('cruise', cs, title, cruiseHow(ctx, vMed, { motorway, flat, traffic, limitMs: lim, sweetSpot }), {
          endIdx: ce,
          targetSpeedMs: vMed,
          savedFuel: saved(cs, ce),
        });
      }
    }
  }

  // Track deceleration cues by end distance so a light/yield at the same intersection can merge cleanly.
  const decelCues: Array<{ cue: DrivingCue; entryIdx: number; endM: number; startIdx: number; endIdx: number; reasonText: string; isStop: boolean }> = [];

  // ---- Deceleration zones: where to lift off, and brake only if needed -----------
  const seg = (k: number) => D[Math.min(n - 1, k + 1)] - D[k];
  for (let i = 0; i < n - 1; ) {
    if (!(v[i + 1] < v[i] - 0.01)) {
      i++;
      continue;
    }
    const s = i;
    let e = i + 1;
    while (e < n - 1 && v[e + 1] < v[e] - 0.01) e++;
    i = e;
    const stopAtEnd = near(stopsByIdx, e, 2, 2);
    const drop = v[s] - v[e];
    if (drop < 2 && !stopAtEnd) continue;
    let coastM = 0;
    let brakeM = 0;
    let fc = -1;
    let fb = -1;
    for (let k = s; k < e; k++) {
      if (plan.mode[k] === M_COAST) {
        coastM += seg(k);
        if (fc < 0) fc = k;
      } else if (plan.mode[k] === M_BRAKE) {
        brakeM += seg(k);
        if (fb < 0) fb = k;
      }
    }
    if (coastM + brakeM < (D[e] - D[s]) * 0.5) continue; // mostly a gentle bleed under throttle (climbs)
    const reason = reasonAt(s, e);
    const endMph = mph(v[e]);
    const toStop = reason.stop || endMph < 3 ? ' to a stop' : ` to ${endMph} mph`;
    const coastEnd = fc >= 0 && fb > fc ? fb : e;
    const coastShed = fc >= 0 ? v[fc] - v[coastEnd] : 0;
    const isMandatorySign = reason.stop?.control?.kind === 'stop-sign' || reason.stop?.control?.kind === 'all-way-stop';
    if (coastM >= 60 && (fb < 0 || fc < fb) && (coastShed >= 1.3 || fb < 0)) {
      // Coast first, brake (if at all) at the end.
      const lenM = D[coastEnd] - D[fc];
      const target = /^(back|and|down) /.test(reason.text) ? reason.text : `to ${reason.text}`;
      const title = ctx.kind === 'ev' ? `Ease to zero power: glide ${dist(lenM)} ${target}` : `Lift off now: coast ${dist(lenM)} ${target}`;
      let detail = coastHow(ctx, v[fc], v[coastEnd]);
      if (fb > fc && v[fb] - v[e] > 0.5) detail += ` Then ${brakeHow(ctx)} from ${mph(v[fb])} mph${toStop}.`;
      else if (reason.stop) detail += ' Finish with a light touch of the brake.';
      if (!ctx.fun && reason.stop && !reason.stop.arrival && !isMandatorySign) {
        detail += ' Rolling up slowly often means the queue moves before you fully stop.';
      }
      const cue = push('coast', fc, title, detail, { endIdx: e, targetSpeedMs: v[e], savedFuel: saved(fc, e) });
      decelCues.push({ cue, entryIdx: entries.length - 1, endM: D[e], startIdx: fc, endIdx: e, reasonText: reason.text, isStop: Boolean(reason.stop) });
    } else if (fb >= 0 && (brakeM >= 40 || v[fb] - v[e] >= 2)) {
      let brakeEnd = e;
      for (let k = fb; k < e; k++)
        if (plan.mode[k] !== M_BRAKE) {
          brakeEnd = k;
          break;
        }
      const descent = grid.grade[fb] < -0.02;
      const vAfterMph = mph(v[brakeEnd]);
      const how = ctx.fun ? 'smoothly' : 'gently';
      const coastAfter = brakeEnd < e && D[e] - D[brakeEnd] >= 60 && vAfterMph >= 3;
      const title = coastAfter
        ? `Brake ${how} to ${vAfterMph} mph, then coast ${/^(back|and|down) /.test(reason.text) ? reason.text : `to ${reason.text}`}`
        : reason.stop || endMph < 3
          ? reason.text === 'the stop ahead' || endMph < 3
            ? `Brake ${how} to a stop`
            : `Brake ${how} to a stop for ${reason.text.replace(/^the stop for /, '')}`
          : reason.text === 'and over the crest'
            ? `Brake ${how} to ${endMph} mph over the crest`
            : `Brake ${how} to ${endMph} mph for ${reason.text.replace(/^back down to \d+ mph$/, 'the slower stretch')}`;
      const why = descent
        ? 'Coasting can’t shed speed on this downhill. '
        : ctx.cfg.coastPreference >= 0.6 && coastM < 60
          ? 'Coasting alone can’t shed enough speed here. '
          : '';
      const cornering = /bend|turn|roundabout/.test(reason.text);
      const technique =
        ctx.fun && cornering
          ? 'Brake progressively in a straight line and finish before you turn in, then roll back on smoothly.'
          : ctx.kind === 'ice'
            ? 'Brake gently, early and progressively.'
            : `Slow down early and progressively: ${brakeHow(ctx)}.`;
      const then = coastAfter ? ` Then lift off and coast the last ${dist(D[e] - D[brakeEnd])}${toStop}.` : '';
      const cue = push('brake', fb, title, `${why}${technique}${then}`, { endIdx: e, targetSpeedMs: v[e], savedFuel: saved(fb, e) });
      decelCues.push({ cue, entryIdx: entries.length - 1, endM: D[e], startIdx: fb, endIdx: e, reasonText: reason.text, isStop: Boolean(reason.stop) });
    }
  }

  // ---- Stops -----------------------------------------------------------------
  const stopCues: DrivingCue[] = [];
  for (const st of inp.stops) {
    const m = st.maneuver;
    if (st.arrival) {
      stopCues.push(
        push('stop', st.idx, `Arrive${m.instruction && !/^arrive$/i.test(m.instruction) ? `: ${m.instruction.replace(/^Arrive (at|in)\s*/i, '')}` : ''}`, arrivalDetail(ctx), {
          targetSpeedMs: 0,
        }),
      );
      continue;
    }
    const instr = m.instruction ? m.instruction.replace(/^\w/, (c) => c.toLowerCase()) : 'continue';
    if (st.control && (st.control.kind === 'stop-sign' || st.control.kind === 'all-way-stop')) {
      const place = st.control.crossStreet ? ` at ${st.control.crossStreet}` : '';
      const turnAction =
        m.type === 'straight'
          ? ''
          : st.control.crossStreet && instr.toLowerCase().includes(st.control.crossStreet.toLowerCase())
            ? instr.replace(/\s+(?:onto|on|at|toward)\s+.+$/i, '')
            : instr;
      const turnSuffix = turnAction ? `, then ${turnAction}` : '';
      const title =
        st.control.kind === 'all-way-stop'
          ? `All-way stop${place}: full stop, take turns${turnSuffix}`
          : `Stop sign${place}: full stop${turnSuffix}`;
      stopCues.push(
        push('stop', st.idx, title, controlStopDetail(ctx, st), {
          targetSpeedMs: 0,
          control: st.control.kind,
        }),
      );
      continue;
    }
    // No known stop sign or light here: the stop is inferred from the turn, so don't state it as certain.
    stopCues.push(push('stop', st.idx, `Be ready to stop, then ${instr}`, stopDetail(ctx, st), { targetSpeedMs: 0 }));
  }

  // ---- Traffic lights, pedestrian signals & yields (precompute geometry/physics once per plan) ----
  const idleRate = stoppedFuel(ctx.model, 1);
  const allDeltas = inp.controlDeltas ?? [];

  // Absorbed yields (within 90 m of a stop sign or likelyStop turn) are named on that stop's cue. Absorbed lights
  // get their own short keyed cue instead (followUps below), so their red chance stays editable.
  let stopCursor = 0;
  for (const d of allDeltas) {
    if (!d.drawnAsStop || !d.site.absorbed || isLight(d.control.kind)) continue;
    const name = d.control.crossStreet;
    if (!name) continue;
    const at = d.site.distanceM;
    while (stopCursor < stopCues.length && stopCues[stopCursor].atDistanceM < at - 100) stopCursor++;
    for (let k = stopCursor; k < stopCues.length && stopCues[k].atDistanceM <= at + 100; k++) {
      const sc = stopCues[k];
      if (!sc.title.includes(name) && !sc.detail.includes(name)) {
        sc.detail += ` (${d.control.kind === 'yield' ? 'Yield' : 'Signal'} at ${name}.)`;
      }
      break;
    }
  }

  const probDeltas = allDeltas.filter((d) => !d.drawnAsStop);

  // Signalized corridors: >= 3 lights within CORRIDOR_MAX_GAP_M of each other. Geometry here; the wording depends
  // on the lights' red chances, so the cue is built per SignalSettings in generateCues.
  const inCorridor = new Set<ControlStopDelta>();
  const corridorGroups: Array<{ group: ControlStopDelta[]; geom: Omit<Corridor, 'members'> }> = [];
  const lightDeltas = probDeltas.filter((d) => isLight(d.control.kind));
  let gi = 0;
  while (gi < lightDeltas.length) {
    let gj = gi + 1;
    while (gj < lightDeltas.length && lightDeltas[gj].site.distanceM - lightDeltas[gj - 1].site.distanceM <= CORRIDOR_MAX_GAP_M) gj++;
    if (gj - gi >= 3) {
      const group = lightDeltas.slice(gi, gj);
      for (const item of group) inCorridor.add(item);
      const first = group[0];
      const last = group[group.length - 1];
      const startAtM = Math.max(0, first.site.distanceM - 120);
      const startIdx = gridIndex(grid, startAtM);
      const lim = minLimit(startIdx, last.idx);
      const frac = ctx.fun ? 1 : 0.85 + 0.15 * Math.min(1, ctx.t / 0.75);
      const pt = pointAtGrid(grid, startAtM);
      corridorGroups.push({
        group,
        geom: {
          startAtM,
          endAtM: last.site.distanceM,
          lat: pt.lat,
          lng: pt.lng,
          targetSpeedMs: Math.min(lim, lim * frac),
          lim,
          spanM: Math.max(100, last.site.distanceM - startAtM),
        },
      });
    }
    gi = gj;
  }

  // Precompute grade prefix sum & quantized coast memos once per route × vehicle × style.
  const gradePrefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) gradePrefix[i + 1] = gradePrefix[i] + grid.grade[i];
  const coastDistMemo = new Map<number, number>();
  const coastAfterMemo = new Map<number, number>();
  const fastCoastDist = (v0: number, v1: number, g: number) => {
    const gKey = Math.max(-500, Math.min(500, Math.round(g * 250))) + 512;
    const k = (Math.round(v0 * 20) * 4096 + Math.max(0, Math.min(4095, Math.round(v1 * 20)))) * 1024 + gKey;
    let res = coastDistMemo.get(k);
    if (res === undefined) {
      res = coastDistanceM(ctx.model, v0, v1, g);
      coastDistMemo.set(k, res);
    }
    return res;
  };
  const fastCoastAfter = (v0: number, dM: number, g: number) => {
    const gKey = Math.max(-500, Math.min(500, Math.round(g * 250))) + 512;
    const k = (Math.round(v0 * 20) * 4096 + Math.max(0, Math.min(4095, Math.round(dM)))) * 1024 + gKey;
    let res = coastAfterMemo.get(k);
    if (res === undefined) {
      res = coastSpeedAfter(ctx.model, v0, dM, g);
      coastAfterMemo.set(k, res);
    }
    return res;
  };
  const nameOf = lightNamer(route);
  const lookBackSteps = Math.round(240 / grid.step);
  const gradeBackSteps = Math.round(200 / grid.step);
  const pullAwaySteps = Math.round(PULL_AWAY_LOOK_M / grid.step);

  // Two-pointer helpers for matching decel cues and upstream stops in O(N).
  let decelIdx = 0;
  let upstreamStopPtr = 0;
  const controls: PrecomputedControl[] = new Array(probDeltas.length);

  for (let pi = 0; pi < probDeltas.length; pi++) {
    const d = probDeltas[pi];
    const c = d.control;
    const at = d.site.distanceM;
    const lim = limit[Math.max(0, Math.min(n - 1, d.idx))];
    const key = isLight(c.kind)
      ? Number.isFinite(c.lat) && Number.isFinite(c.lng)
        ? controlKey(c)
        : signalKey(pointAtGrid(grid, at))
      : undefined;

    while (upstreamStopPtr < stopsByIdx.length && stopsByIdx[upstreamStopPtr].distanceM < at - 15) upstreamStopPtr++;
    const prevStopM = upstreamStopPtr > 0 && !stopsByIdx[upstreamStopPtr - 1].arrival ? stopsByIdx[upstreamStopPtr - 1].distanceM : -Infinity;
    const prevLightM = pi > 0 ? probDeltas[pi - 1].site.distanceM : -Infinity;

    while (decelIdx < decelCues.length && decelCues[decelIdx].endM < at - 60) decelIdx++;
    const matchedDecel =
      decelIdx < decelCues.length && Math.abs(decelCues[decelIdx].endM - at) <= 60 && !decelCues[decelIdx].isStop
        ? decelCues[decelIdx++]
        : undefined;

    // Approaching speed and grade before this intersection.
    const approachStart = Math.max(0, d.idx - lookBackSteps);
    let vApproach = v[d.idx];
    for (let k = d.idx - 1; k >= approachStart; k--) {
      if (v[k] < 0.5) break;
      if (v[k] > vApproach) vApproach = v[k];
    }
    if (vApproach < mphToMs(10)) {
      vApproach = Math.min(lim, Math.max(vApproach, plan.want[Math.max(0, d.idx - 1)]));
    }
    vApproach = Math.min(vApproach, limit[Math.max(0, d.idx - 1)] || lim);

    const gStart = Math.max(0, d.idx - gradeBackSteps);
    const grade = (gradePrefix[d.idx + 1] - gradePrefix[gStart]) / (d.idx - gStart + 1);

    const minGeomCueAtM = Math.max(15, prevStopM + 60, prevLightM + 15);
    const geomAvailM = Math.max(20, at - minGeomCueAtM);
    const corridor = inCorridor.has(d);

    const dYield = Math.min(geomAvailM, 90);
    const dLow = Math.min(geomAvailM, 55);
    const rawCoastMed = fastCoastDist(vApproach, Math.min(vApproach * 0.42, mphToMs(11)), grade);
    const rawCoastHigh = fastCoastDist(vApproach, mphToMs(3), grade);
    const sightCapM = corridor ? Math.min(180, geomAvailM) : Math.min(260, Math.max(110, vApproach * 13));
    const dMed = !Number.isFinite(rawCoastMed)
      ? Math.min(geomAvailM, sightCapM)
      : Math.max(Math.min(30, geomAvailM), Math.min(rawCoastMed, sightCapM, geomAvailM));
    const dHigh = !Number.isFinite(rawCoastHigh)
      ? Math.min(geomAvailM, sightCapM)
      : Math.max(Math.min(30, geomAvailM), Math.min(rawCoastHigh, sightCapM, geomAvailM));

    const pYield = pointAtGrid(grid, Math.max(0, at - dYield));
    const pLow = pointAtGrid(grid, Math.max(0, at - dLow));
    const pMed = pointAtGrid(grid, Math.max(0, at - dMed));
    const pHigh = pointAtGrid(grid, Math.max(0, at - dHigh));

    const vDecelApproach = matchedDecel
      ? Math.min(Math.max(vApproach, v[matchedDecel.startIdx]), limit[Math.max(0, matchedDecel.startIdx)] || lim)
      : vApproach;
    const turnTag = matchedDecel ? turnTagFromReason(matchedDecel.reasonText) : undefined;
    const turnTargetMph =
      matchedDecel && matchedDecel.cue.targetSpeedMs !== undefined ? mph(matchedDecel.cue.targetSpeedMs) : undefined;

    controls[pi] = {
      delta: d,
      at,
      lim,
      limPast: minLimit(d.idx, d.idx + pullAwaySteps),
      key,
      name: isLight(c.kind) ? nameOf(c, at) : c.crossStreet,
      corridor,
      matchedIdx: matchedDecel ? matchedDecel.entryIdx : -1,
      turnTag,
      turnTargetMph,
      vApproach,
      vDecelApproach,
      grade,
      minGeomCueAtM,
      rawCoastMed,
      rawCoastHigh,
      sightCapM,
      dYield,
      vLineYield: fastCoastAfter(vApproach, dYield, grade),
      latYield: pYield.lat,
      lngYield: pYield.lng,
      dLow,
      vLineLow: fastCoastAfter(vApproach, dLow, grade),
      latLow: pLow.lat,
      lngLow: pLow.lng,
      dMed,
      vLineMed: fastCoastAfter(vApproach, dMed, grade),
      latMed: pMed.lat,
      lngMed: pMed.lng,
      dHigh,
      vLineHigh: fastCoastAfter(vApproach, dHigh, grade),
      latHigh: pHigh.lat,
      lngHigh: pHigh.lng,
    };
  }

  const byDelta = new Map<ControlStopDelta, PrecomputedControl>();
  for (const pc of controls) byDelta.set(pc.delta, pc);
  const corridors: Corridor[] = corridorGroups.map(({ group, geom }) => ({ ...geom, members: group.map((d) => byDelta.get(d)!) }));

  // Lights without a decision-point cue of their own (absorbed into a nearby stop, or right at the destination).
  const followUps: FollowUpLight[] = [];
  if (inp.controlDeltas) {
    const inSites = new Set<TrafficControl>();
    for (const d of allDeltas) for (const m of d.site.members) inSites.add(m);
    const lightsNeedingCue: Array<{ control: TrafficControl; site?: ControlSite; at: number }> = [];
    for (const d of allDeltas) if (d.site.absorbed && isLight(d.control.kind)) lightsNeedingCue.push({ control: d.control, site: d.site, at: d.site.distanceM });
    for (const c of validControls(route) ?? []) {
      if (isLight(c.kind) && !inSites.has(c)) lightsNeedingCue.push({ control: c, at: Math.max(0, Math.min(grid.lengthM, c.distanceM)) });
    }
    for (const { control: c, site, at } of lightsNeedingCue) {
      const key = Number.isFinite(c.lat) && Number.isFinite(c.lng) ? controlKey(c) : signalKey(pointAtGrid(grid, at));
      let relation: FollowUpLight['relation'] = 'destination';
      let stopWhat = 'stop';
      let stopName: string | undefined;
      let gapM = 0;
      let cueAtM = Math.max(0, at - 60);
      if (site) {
        // The deterministic stop that absorbed it (nearest non-arrival stop).
        // (nearest by distance; ties go to the earlier stop in idx order)
        const stop = stopIndex.nearestNonArrival(stopsByIdx, at);
        if (stop) {
          gapM = at - stop.distanceM;
          stopWhat =
            stop.control?.kind === 'stop-sign'
              ? 'stop sign'
              : stop.control?.kind === 'all-way-stop'
                ? 'all-way stop'
                : stop.maneuver.type === 'uturn'
                  ? 'U-turn'
                  : 'stop';
          stopName = stop.control?.crossStreet ?? (stop.maneuver.type === 'straight' ? undefined : streetOf(stop.maneuver));
          relation = Math.abs(gapM) < 15 ? 'at' : gapM > 0 ? 'after' : 'before';
          // Right after the stop: a short cue between pulling away and the light.
          if (relation === 'after') cueAtM = Math.max(stop.distanceM + 5, at - 60);
        } else relation = 'at';
      }
      cueAtM = Math.min(cueAtM, Math.max(0, at - 1));
      const pt = pointAtGrid(grid, cueAtM);
      followUps.push({
        control: c,
        site,
        at,
        cueAtM,
        lat: pt.lat,
        lng: pt.lng,
        key,
        name: nameOf(c, at),
        relation,
        stopWhat,
        stopName,
        gapM,
        lim: limit[Math.max(0, Math.min(n - 1, gridIndex(grid, at)))],
      });
    }
    followUps.sort((a, b) => a.at - b.at);
  }

  // ---- Hills ---------------------------------------------------------------------
  for (const h of inp.hills) {
    if (Math.abs(h.deltaM) < 20 || h.endM - h.startM < 300) continue;
    const len = h.endM - h.startM;
    if (h.kind === 'climb') {
      const lead = ctx.cfg.hillStrategy > 0 ? Math.round(400 / grid.step) : 0;
      const idx = Math.max(0, h.startIdx - lead);
      const vBase = v[h.startIdx];
      const vCrest = v[h.endIdx];
      const lim = minLimit(h.startIdx, h.endIdx);
      const stopInside = stopIndex.hasNonArrivalBetween(h.startIdx, h.endIdx);
      const parts: string[] = [];
      let target = vCrest;
      if (ctx.cfg.hillStrategy > 0) {
        const vApproach = v[idx];
        const builds = mph(vBase) - mph(vApproach) >= 2;
        const bleeds = mph(vBase) - mph(vCrest) >= 2;
        if (builds) parts.push(`Build to ${mph(vBase)} mph before the base (within the ${mph(lim)} mph limit).`);
        parts.push(
          bleeds
            ? `${builds ? 'Then hold' : 'Hold'} the pedal steady and let speed bleed to ~${mph(vCrest)} mph by the crest instead of pressing harder.`
            : 'Hold a steady, light pedal up the climb and accept losing a couple of mph rather than pressing harder.',
        );
        if (ctx.kind === 'ice' && ctx.vehicle.transmission !== 'manual') parts.push('Press gently so the gearbox doesn’t kick down.');
        if (ctx.kind === 'ice' && ctx.vehicle.transmission === 'manual') parts.push(`Downshift only if revs fall below ${rpmIn(ctx, ctx.model.minCruiseRpm, true)}.`);
        if (ctx.kind === 'ev') parts.push('Keep the power meter steady rather than chasing speed.');
        if (ctx.kind === 'hybrid') parts.push('The engine will run; keep the meter out of the Power zone.');
      } else {
        const vClimb = vBase >= 2 ? vBase : Math.max(vBase, plan.want[Math.min(h.endIdx, h.startIdx + 1)]);
        const g = climbGear(ctx, vClimb);
        const gearTip =
          ctx.kind !== 'ice'
            ? ''
            : g && ctx.vehicle.transmission === 'manual'
              ? `: ${ordinal(g.gear)} gear keeps ${rpmIn(ctx, g.rpm, true)} for response`
              : ifFeature(
                  ctx.vehicle,
                  'sport-mode',
                  ': let the gearbox hold a lower gear (Sport mode) for response',
                  ': let the gearbox hold a lower gear (Sport mode, if your car has one) for response',
                  ': a steady pedal keeps the gearbox in a lower gear for response',
                );
        const hold = Math.min(lim, vClimb);
        target = hold;
        parts.push(`Hold ${mph(hold)} mph up the climb${gearTip}. Ease off before the crest and let the car roll over it.`);
      }
      if (stopInside) parts.push('There’s a stop partway up: pull away smoothly on the grade.');
      push('hill-climb', idx, `Climb ahead: +${feet(h.deltaM)} over ${dist(len)} (${pct(h.avgGrade)})`, parts.join(' '), {
        endIdx: h.endIdx,
        targetSpeedMs: target,
        savedFuel: saved(idx, h.endIdx),
      });
    } else {
      const lim = minLimit(h.startIdx, h.endIdx);
      const steep = h.avgGrade <= -0.05 || h.maxGrade <= -0.07;
      let detail: string;
      if (ctx.kind === 'ev' || ctx.kind === 'hybrid')
        detail = `Glide, then use light regen${ctx.kind === 'ev' ? ' (or lift partly)' : ' (B mode if fitted)'} to hold ${mph(lim)} mph: free energy back into the battery. Brake only if regen can't hold the limit.`;
      else
        detail = `Lift off and stay in gear: fuel cut-off makes this stretch free. Stay at or below the ${mph(lim)} mph limit, braking lightly only if needed to hold it.`;
      if (steep) detail += ` Long, steep grade: ${ctx.kind === 'ice' ? 'select a lower gear' : 'lean on regen'} to save your brakes.`;
      push('hill-descent', h.startIdx, `Descent: −${feet(h.deltaM)} over ${dist(len)} (${pct(h.avgGrade)})`, detail, {
        endIdx: h.endIdx,
        targetSpeedMs: lim,
        savedFuel: saved(h.startIdx, h.endIdx),
      });
    }
  }

  // ---- Traffic -------------------------------------------------------------------
  route.traffic.forEach((t) => {
    if (!(t.endDistanceM > t.startDistanceM)) return;
    const sIdx = gridIndex(grid, t.startDistanceM);
    const eIdx = gridIndex(grid, t.endDistanceM);
    // Lift-off point: start of the slow-down that ends at the queue.
    let lift = sIdx;
    let j = Math.min(n - 1, sIdx + 2);
    const jMin = Math.max(1, sIdx - 10);
    while (j > jMin && !(v[j - 1] > v[j] + 0.01)) j--;
    if (v[j - 1] > v[j] + 0.01) {
      lift = j;
      while (lift > 0 && v[lift - 1] > v[lift] + 0.01 && D[sIdx] - D[lift - 1] < 3000) lift--;
    }
    if (D[sIdx] - D[lift] < 100) lift = Math.max(0, sIdx - Math.round(250 / grid.step));
    const place = placeFromDescription(t.description);
    const crawl = grid.trafficSpeed[Math.min(n - 1, sIdx + 1)];
    const delayMin = Math.max(1, Math.round(t.delaySeconds / 60));
    const word = SEVERITY_WORD[t.severity] ?? 'Slow';
    const title = `${word} traffic ${place ? `near ${place}` : 'ahead'}: ${dist(t.endDistanceM - t.startDistanceM)}, +${delayMin} min`;
    const crawlMph = Number.isFinite(crawl) ? Math.max(3, mph(crawl)) : undefined;
    let detail =
      t.severity === 'closed'
        ? 'Road closure reported: expect a detour or a long wait. Slow early and follow signs.'
        : `Lift off early and roll into the queue. Leave a 3-4 s gap so you can creep at a steady ~${crawlMph ?? 10} mph instead of stop-and-go: smoother, safer, and easier on fuel and brakes.`;
    if (ctx.kind === 'hybrid') detail += ' A light pedal keeps you in EV mode at crawling speeds.';
    if (ctx.kind === 'ev')
      detail += ` Slow traffic is where EVs shine; ${ifFeature(
        ctx.vehicle,
        'one-pedal',
        'one-pedal regen handles the small slow-downs.',
        'if your car has one-pedal mode, it handles the small slow-downs.',
        'lifting early lets regen handle the small slow-downs.',
      )}`;
    if (ctx.kind === 'ice' && ctx.vehicle.transmission === 'manual') detail += ' Stay in 1st/2nd and use the gap instead of the clutch.';
    detail += ` Adds about ${delayMin} min.`;
    push('traffic', lift, title, detail, {
      endIdx: eIdx,
      targetSpeedMs: Number.isFinite(crawl) ? crawl : undefined,
      savedFuel: saved(lift, eIdx),
    });
  });

  // ---- Fun (spirited / exhilarating only) -----------------------------------------
  if (ctx.fun) {
    // Split twisty stretches at stops/turns so each cue names one road; skip town streets.
    const breaks = [...inp.stops.map((x) => x.idx), ...inp.slows.map((x) => x.idx)].sort((a, b) => a - b);
    const pieces: TwistySection[] = [];
    for (const tw of inp.twisty) {
      const after = Math.round(150 / grid.step);
      let a = tw.startIdx;
      for (const b of [...breaks.filter((x) => x > tw.startIdx && x < tw.endIdx), tw.endIdx]) {
        let urban = 0;
        for (let k = a; k <= b; k++) if (kindAt(grid, k) === 'urban') urban++;
        if (D[b] - D[a] >= 1200 && urban < (b - a + 1) / 2) pieces.push({ ...tw, startIdx: a, endIdx: b, startM: D[a], endM: D[b] });
        a = Math.min(b + after, tw.endIdx);
      }
    }
    for (const tw of pieces) {
      let maxLim = 0;
      for (let k = tw.startIdx; k <= tw.endIdx; k++) maxLim = Math.max(maxLim, limit[k]);
      const strictLim = minLimit(tw.startIdx, tw.endIdx);
      let man: Maneuver | undefined;
      for (let mi = route.maneuvers.length - 1; mi >= 0; mi--) {
        const m = route.maneuvers[mi];
        if (m.distanceM <= tw.startM + 50 && streetOf(m)) {
          man = m;
          break;
        }
      }
      const st = streetOf(man);
      const len = tw.endM - tw.startM;
      let how: string;
      if (ctx.kind === 'ev') how = 'Use regen to set your entry speed, then feed in torque smoothly from the apex.';
      else if (ctx.vehicle.transmission === 'manual') {
        const g = gearAt(ctx, Math.min(maxLim, v[tw.startIdx]));
        how = `Hold ${g ? (g.gear > 3 ? '3rd/4th' : '2nd/3rd') : 'a lower gear'} to keep ${rpmIn(ctx, Math.min(ctx.model.redlineRpm * 0.65, 4500), true)} for instant response; rev-match your downshifts.`;
      } else if (ctx.vehicle.transmission === 'cvt')
        how = ifFeature(
          ctx.vehicle,
          'sport-mode',
          'Use Sport or manual mode so the CVT holds revs between bends.',
          'If your car has Sport or manual mode, use it so the CVT holds revs between bends.',
          'Keep a steady, light pedal between bends so the CVT holds its revs.',
        );
      else
        how = ifFeature(
          ctx.vehicle,
          'paddle-shift',
          'Manual mode or the paddles: hold a gear between bends so the car is ready to pull.',
          'If your car has manual mode or paddles, hold a gear between bends so the car is ready to pull.',
          'Keep a light pedal between bends so the gearbox holds a gear and is ready to pull.',
        );
      push(
        'fun',
        tw.startIdx,
        `Twisty section: ${dist(len)} of bends${st ? ` on ${st}` : ''}`,
        `Brake in a straight line before each bend, turn in smoothly and roll on from the apex: never above the ${mph(strictLim)} mph limit or faster than you can see to stop. ${how}`,
        { endIdx: tw.endIdx, intensity: ctx.dyn.accelIntensity },
      );
    }
  }

  return {
    route,
    grid,
    hills: inp.hills,
    twisty: inp.twisty,
    stops: inp.stops,
    slows: inp.slows,
    merges: inp.merges,
    base,
    controlDeltas: inp.controlDeltas,
    ctxKind: ctx.kind,
    ctxTier: ctx.conf.tier,
    ctxVehicle: ctx.vehicle,
    ctxModel: ctx.model,
    ctxFun: ctx.fun,
    ctxT: ctx.t,
    ctxCoastPref: ctx.cfg.coastPreference,
    ctxHillStrategy: ctx.cfg.hillStrategy,
    ctxAccelIntensity: ctx.dyn.accelIntensity,
    idleRate,
    baseEntries: entries,
    controls,
    corridors,
    followUps,
  };
}

export function generateCues(inp: CueInputs): DrivingCue[] {
  const { plan, base, ctx, grid } = inp;
  let pre = precomputeCache.get(plan);
  if (
    !pre ||
    pre.route !== inp.route ||
    pre.grid !== grid ||
    pre.hills !== inp.hills ||
    pre.twisty !== inp.twisty ||
    pre.stops !== inp.stops ||
    pre.slows !== inp.slows ||
    pre.merges !== inp.merges ||
    pre.base !== base ||
    pre.controlDeltas !== inp.controlDeltas ||
    pre.ctxKind !== ctx.kind ||
    pre.ctxTier !== ctx.conf.tier ||
    pre.ctxVehicle !== ctx.vehicle ||
    pre.ctxModel !== ctx.model ||
    pre.ctxFun !== ctx.fun ||
    pre.ctxT !== ctx.t ||
    pre.ctxCoastPref !== ctx.cfg.coastPreference ||
    pre.ctxHillStrategy !== ctx.cfg.hillStrategy ||
    pre.ctxAccelIntensity !== ctx.dyn.accelIntensity
  ) {
    pre = precomputeCueState(inp);
    precomputeCache.set(plan, pre);
  }

  const signals = inp.signals ?? DEFAULT_SIGNAL_SETTINGS;
  const baseCount = pre.baseEntries.length;
  const entries: RawEntry[] = new Array(baseCount + pre.controls.length + pre.corridors.length + pre.followUps.length);
  for (let i = 0; i < baseCount; i++) {
    const b = pre.baseEntries[i];
    entries[i] = { cue: { ...b.cue }, priority: b.priority, critical: b.critical, exempt: b.exempt, foldSaved: b.foldSaved };
  }
  let writeIdx = baseCount;
  let seq = baseCount;
  let prevCueAtM = -Infinity;

  for (let pi = 0; pi < pre.controls.length; pi++) {
    const pc = pre.controls[pi];
    const c = pc.delta.control;
    const at = pc.at;
    const e = siteExpectation(pc.delta, signals, ctx.cfg.coastPreference, pre.idleRate, base.config.coastPreference);
    const savedQty = e.baseFuel - e.planFuel;
    const savedFuel = savedQty > 1e-4 ? Math.round(savedQty * 10000) / 10000 : undefined;

    const limitAvailM = Math.max(20, at - (prevCueAtM + 10));
    let decisionDistM: number;
    let vLine: number;
    let lat: number;
    let lng: number;

    if (c.kind === 'yield') {
      if (limitAvailM >= pc.dYield) {
        decisionDistM = pc.dYield;
        vLine = pc.vLineYield;
        lat = pc.latYield;
        lng = pc.lngYield;
      } else {
        decisionDistM = limitAvailM;
        vLine = coastSpeedAfter(ctx.model, pc.vApproach, decisionDistM, pc.grade);
        const pt = pointAtGrid(grid, Math.max(0, at - decisionDistM));
        lat = pt.lat;
        lng = pt.lng;
      }
    } else if (e.p <= 0.15) {
      if (limitAvailM >= pc.dLow) {
        decisionDistM = pc.dLow;
        vLine = pc.vLineLow;
        lat = pc.latLow;
        lng = pc.lngLow;
      } else {
        decisionDistM = limitAvailM;
        vLine = coastSpeedAfter(ctx.model, pc.vApproach, decisionDistM, pc.grade);
        const pt = pointAtGrid(grid, Math.max(0, at - decisionDistM));
        lat = pt.lat;
        lng = pt.lng;
      }
    } else {
      const stop = plansToStop(e.p);
      const preD = stop ? pc.dHigh : pc.dMed;
      if (limitAvailM >= preD) {
        decisionDistM = preD;
        vLine = stop ? pc.vLineHigh : pc.vLineMed;
        lat = stop ? pc.latHigh : pc.latMed;
        lng = stop ? pc.lngHigh : pc.lngMed;
      } else {
        const rawCoast = stop ? pc.rawCoastHigh : pc.rawCoastMed;
        const capM = Math.min(pc.sightCapM, limitAvailM);
        decisionDistM = !Number.isFinite(rawCoast)
          ? capM
          : Math.max(Math.min(30, limitAvailM), Math.min(rawCoast, capM, limitAvailM));
        vLine = coastSpeedAfter(ctx.model, pc.vApproach, decisionDistM, pc.grade);
        const pt = pointAtGrid(grid, Math.max(0, at - decisionDistM));
        lat = pt.lat;
        lng = pt.lng;
      }
    }

    // A light right after the start: the decision point can't be farther back than the start itself.
    decisionDistM = Math.min(decisionDistM, at);

    if (pc.matchedIdx >= 0) {
      const entry = entries[pc.matchedIdx];
      const dc = entry.cue;
      // The merged cue must start by this light's decision point. A brake/coast segment that only starts later
      // (e.g. braking ~10 m before a turn at a light) is moved back there, with a lift-off lead-in.
      const decisionAtM = Math.max(0, at - decisionDistM);
      const leadIn = dc.atDistanceM > decisionAtM + 5;
      if (leadIn) {
        dc.atDistanceM = decisionAtM;
        dc.lat = lat;
        dc.lng = lng;
      }
      const mergedDistM = dc.kind === 'coast' && at - dc.atDistanceM >= 25 ? at - dc.atDistanceM : decisionDistM;
      const vLineMatched = coastSpeedAfter(ctx.model, pc.vDecelApproach, mergedDistM, pc.grade);
      const { title, detail } = probabilisticControlText(ctx, c.kind, pc.name, e.p, e.waitS, pc.lim, {
        decisionDistM: mergedDistM,
        vApproach: pc.vDecelApproach,
        limPast: pc.limPast,
        vLine: vLineMatched,
        grade: pc.grade,
        corridor: pc.corridor,
        turnTag: pc.turnTag,
        turnTargetMph: pc.turnTargetMph,
        isBrakeCue: dc.kind === 'brake',
        existingBrakeDetail: dc.kind === 'brake' ? dc.detail : undefined,
        leadIn: leadIn && dc.kind === 'brake',
      });
      dc.title = title;
      dc.detail = detail;
      dc.control = c.kind;
      if (pc.key) dc.controlKey = pc.key;
      entry.exempt = true;
      entry.foldSaved = true;
      if (savedFuel) dc.savedFuel = Math.round(((dc.savedFuel ?? 0) + savedFuel) * 10000) / 10000;
      prevCueAtM = Math.max(prevCueAtM, dc.atDistanceM);
      continue;
    }

    // A light 50-90 m after a deterministic stop is its own intersection (costed on its own), but you're still
    // pulling away from the stop: a decision point would land inside the pull-away, so word it as a follow-up.
    const prevStop = isLight(c.kind)
      ? stopIndexFor(inp.stops).firstNonArrivalBefore(at, CONTROL_MERGE_RADIUS_M)
      : undefined;
    if (prevStop) {
      const followAtM = Math.min(Math.max(prevStop.distanceM + 5, at - 60), Math.max(0, at - 1));
      const fpt = pointAtGrid(grid, followAtM);
      const stopWhat =
        prevStop.control?.kind === 'stop-sign' ? 'stop sign' : prevStop.control?.kind === 'all-way-stop' ? 'all-way stop' : prevStop.maneuver.type === 'uturn' ? 'U-turn' : 'stop';
      const f: FollowUpLight = {
        control: c,
        site: pc.delta.site,
        at,
        cueAtM: followAtM,
        lat: fpt.lat,
        lng: fpt.lng,
        key: pc.key ?? controlKey(c),
        name: pc.name,
        relation: 'after',
        stopWhat,
        stopName: prevStop.control?.crossStreet ?? (prevStop.maneuver.type === 'straight' ? undefined : streetOf(prevStop.maneuver)),
        gapM: at - prevStop.distanceM,
        lim: pc.lim,
      };
      const { title, detail } = followUpText(ctx, f, e.p, e.waitS);
      entries[writeIdx++] = {
        cue: {
          id: `coast-${Math.round(followAtM)}-${seq++}`,
          kind: 'coast',
          atDistanceM: followAtM,
          ...(at > followAtM + 1 ? { endDistanceM: at } : {}),
          lat: fpt.lat,
          lng: fpt.lng,
          title,
          detail,
          ...(savedFuel !== undefined ? { savedFuel } : {}),
          control: c.kind,
          controlKey: f.key,
        },
        priority: PRIORITY.coast,
        critical: false,
        exempt: true,
        foldSaved: true,
      };
      prevCueAtM = followAtM;
      continue;
    }

    const cueAtM = Math.max(0, at - decisionDistM);
    const { title, detail } = probabilisticControlText(ctx, c.kind, pc.name, e.p, e.waitS, pc.lim, {
      decisionDistM,
      vApproach: pc.vApproach,
      limPast: pc.limPast,
      vLine,
      grade: pc.grade,
      corridor: pc.corridor,
    });
    const cue: DrivingCue = {
      id: `coast-${Math.round(cueAtM)}-${seq++}`,
      kind: 'coast',
      atDistanceM: cueAtM,
      ...(at > cueAtM + 1 ? { endDistanceM: at } : {}),
      lat,
      lng,
      title,
      detail,
      ...(savedFuel !== undefined ? { savedFuel } : {}),
      control: c.kind,
      ...(pc.key ? { controlKey: pc.key } : {}),
    };
    entries[writeIdx++] = {
      cue,
      priority: PRIORITY.coast,
      critical: false,
      exempt: true,
      foldSaved: true,
    };
    prevCueAtM = cueAtM;
  }

  // Corridors: one cue at the start, worded for how likely these lights are to be red (per-light overrides too).
  for (const cor of pre.corridors) {
    const ps = cor.members.map((m) => siteStopChance(m.delta.site, signals));
    const { title, detail } = corridorText(ctx, ps, cor.members.map((m) => m.name), cor.targetSpeedMs, cor.lim, cor.spanM);
    const cue: DrivingCue = {
      id: `cruise-${Math.round(cor.startAtM)}-${seq++}`,
      kind: 'cruise',
      atDistanceM: cor.startAtM,
      ...(cor.endAtM > cor.startAtM + 1 ? { endDistanceM: cor.endAtM } : {}),
      lat: cor.lat,
      lng: cor.lng,
      title,
      detail,
      targetSpeedMs: cor.targetSpeedMs,
      control: 'signal',
    };
    entries[writeIdx++] = { cue, priority: PRIORITY.cruise, critical: false, exempt: true, foldSaved: false };
  }

  // Lights with no decision-point cue (absorbed into a nearby stop, or at the destination): a short keyed cue each.
  for (const f of pre.followUps) {
    const p = f.site ? siteStopChance(f.site, signals) : stopChance(f.control, signals);
    const waitS = f.site ? siteWaitS(f.site, signals) : stopWaitS(f.control, signals);
    const { title, detail } = followUpText(ctx, f, p, waitS);
    const cue: DrivingCue = {
      id: `coast-${Math.round(f.cueAtM)}-${seq++}`,
      kind: 'coast',
      atDistanceM: f.cueAtM,
      ...(f.at > f.cueAtM + 1 ? { endDistanceM: f.at } : {}),
      lat: f.lat,
      lng: f.lng,
      title,
      detail,
      control: f.control.kind,
      controlKey: f.key,
    };
    entries[writeIdx++] = { cue, priority: PRIORITY.coast, critical: false, exempt: true, foldSaved: false };
  }

  entries.length = writeIdx;
  return dedupe(entries);
}

const lightLabel = (kind: TrafficControlKind, name: string | undefined): string => {
  const base = kind === 'pedestrian-signal' ? 'Crosswalk light' : 'Light';
  return name ? `${base} at ${name}` : `${base} ahead`;
};

const capitalize = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);

/** "A", "A and B", "A, B and 1 more". */
function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/**
 * Corridor cue text from the lights' effective red chances (incl. per-light overrides). Mostly red: expect stops and
 * coast between them (never "fewer stops"); mostly green: hold a steady speed; mixed: hold steady, lift off for reds.
 */
function corridorText(
  ctx: CueContext,
  ps: number[],
  names: Array<string | undefined>,
  targetSpeedMs: number,
  limitMs: number,
  spanM: number,
): { title: string; detail: string } {
  const n = ps.length;
  const avg = ps.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const avgPct = Math.round(avg * 100);
  const likelyRed = ps.filter((p) => p >= 0.5).length;
  const holdMph = mph(targetSpeedMs);
  const limMph = mph(limitMs);
  const named = (pred: (p: number) => boolean) => listNames(names.filter((nm, i): nm is string => !!nm && pred(ps[i])));
  const head = `${n} lights in the next ${dist(spanM)}`;
  const funSafety = ctx.fun ? ` Never run a yellow or red, and stay within the ${limMph} mph limit.` : '';

  if (likelyRed * 2 > n || avg >= 0.6) {
    const glide =
      ctx.kind === 'ev'
        ? 'ease to zero power and glide'
        : ctx.kind === 'hybrid'
          ? 'lift off for light regen'
          : 'lift off in gear (fuel cut-off) and coast';
    const finish =
      ctx.kind === 'ev'
        ? 'Let regen finish each stop.'
        : ctx.kind === 'hybrid'
          ? 'Regen does most of the slowing, and the engine shuts off on its own while you wait.'
          : 'Brake gently to finish each stop.';
    const greens = named(eLow);
    return {
      title: `${head}: expect to stop at most of them`,
      detail: `Most of these are likely red (~${avgPct}% on average), so don’t speed up between them: pull away ${adverb(ctx)} to no more than ~${holdMph} mph (within the ${limMph} mph limit), then ${glide} early to each stop. ${finish}${greens ? ` ${capitalize(greens)} ${greens.includes(' and ') ? 'are' : 'is'} usually green.` : ''}${funSafety}`,
    };
  }

  const how =
    ctx.kind === 'ev'
      ? 'Use smooth zero-power glides between blocks.'
      : ctx.kind === 'hybrid'
        ? 'Light pedal and gentle regen carry you between blocks.'
        : 'Light throttle and early fuel cut-off keep you rolling with the wave.';
  if (avg <= 0.2) {
    const reds = named(eHigh);
    return {
      title: `${head}: mostly green, hold a steady ~${holdMph} mph`,
      detail: `Usually green (~${avgPct}% red on average): holding ~${holdMph} mph (within the ${limMph} mph limit) instead of sprinting between them means fewer stops, and you arrive at the same time.${reds ? ` Plan to stop at ${reds}: usually red.` : ''} ${how}${funSafety}`,
    };
  }
  const expectRed = Math.max(1, Math.round(avg * n));
  const reds = named(eHigh);
  return {
    title: `${head}: hold a steady ~${holdMph} mph instead of sprinting between them`,
    detail: `Holding ~${holdMph} mph (within the ${limMph} mph limit) means fewer stops, and you arrive at the same time. Expect about ${expectRed} of the ${n} to be red: when the next one is, lift off early and roll up to it.${reds ? ` Plan to stop at ${reds}: usually red.` : ''} ${how}${funSafety}`,
  };
}

/** Short keyed cue for a light absorbed into a nearby stop, or right at the destination. */
function followUpText(ctx: CueContext, f: FollowUpLight, p: number, waitS: number): { title: string; detail: string } {
  const label = lightLabel(f.control.kind, f.name);
  const ped = f.control.kind === 'pedestrian-signal';
  const pct = Math.round(p * 100);
  const chance = eLow(p) ? (ped ? 'usually clear' : 'usually green') : plansToStop(p) ? oftenRed(p, ped) : `${ped ? 'active' : 'red'} ~${pct}% of the time`;
  const stopLine = ped ? 'stop for pedestrians if it’s active' : 'stop at the line if it’s red';
  const waitNote = eLow(p) ? '' : waitAdviceText(ctx, waitS);
  const funSafety = ctx.fun ? ` Never run a yellow or red, and stay within the ${mph(f.lim)} mph limit.` : '';
  const ref = `${f.stopWhat}${f.stopName ? ` at ${f.stopName}` : ''}`;
  const gap = feet(Math.abs(f.gapM));
  let title: string;
  let detail: string;
  switch (f.relation) {
    case 'after':
      title = `${label}, right after the ${f.stopWhat}: ${chance}`;
      detail = `It’s only ~${gap} past the ${ref}, so you won’t build much speed: pull away ${adverb(ctx)} with your eyes on the light, and ${stopLine}.`;
      break;
    case 'before':
      title = `${label}, just before the ${f.stopWhat}: ${chance}`;
      detail = `The ${ref} is only ~${gap} past it and you’re slowing for it anyway: lift off early, and ${stopLine} before you carry on.`;
      break;
    case 'at':
      title = `${label}: ${chance}`;
      detail = `Your ${ref} is at this light: ${stopLine}, and go only on a green${f.stopWhat === 'U-turn' ? ' where U-turns are allowed' : ''}.`;
      break;
    default:
      title = `${label}, just before your destination: ${chance}`;
      detail = `It’s the last light before you arrive: lift off early and ${stopLine}, then roll gently to your destination.`;
  }
  return { title, detail: `${detail}${funSafety}${waitNote}` };
}

/** Gear (manual) that puts revs near the middle of the band on a climb. */
function climbGear(ctx: CueContext, v: number): { gear: number; rpm: number } | undefined {
  const gears = ctx.vehicle.gears ?? (ctx.vehicle.transmission === 'manual' ? 6 : undefined);
  if (!gears || ctx.kind === 'ev') return undefined;
  const target = ctx.model.redlineRpm * 0.55;
  const top = v * ctx.model.topGearRpmPerMs;
  let best: { gear: number; rpm: number } | undefined;
  for (let g = gears; g >= 1; g--) {
    const rpm = top * Math.pow(1.22, gears - g);
    if (rpm > ctx.model.redlineRpm * 0.8) break;
    if (!best || Math.abs(rpm - target) < Math.abs(best.rpm - target)) best = { gear: g, rpm };
  }
  return best;
}

function stopDetail(ctx: CueContext, st: PlannedStop): string {
  const parts: string[] = ['Turns like this often need a stop: slow early and be ready to stop.'];
  if (ctx.kind === 'hybrid') parts.push('If you wait, the engine shuts off; pull away on battery.');
  else if (ctx.kind === 'ev') parts.push('If you wait, hold the car on the brake (or Auto Hold, if your car has it); waiting costs almost nothing.');
  else if (ctx.vehicle.startStop) parts.push('If you wait, auto start-stop cuts the engine; keep the brake held.');
  else parts.push('If you wait, idle without revving.');
  if (st.dwellS > 0 && ctx.fun) parts.push('When it’s clear, pull away briskly but smoothly: no wheelspin, no racing the car beside you.');
  return parts.join(' ');
}

function controlStopDetail(ctx: CueContext, st: PlannedStop): string {
  const parts: string[] = [];
  if (ctx.kind === 'ev') parts.push('Ease to zero power early and let regen bring you to a complete stop at the line.');
  else if (ctx.kind === 'hybrid') parts.push('Lift off early so regen slows you smoothly to a full stop at the line.');
  else parts.push('Lift off early in gear (fuel cut-off) and coast smoothly to a full stop at the line.');

  if (st.control?.kind === 'all-way-stop') parts.push('Take turns in order of arrival.');
  if (ctx.kind === 'hybrid') parts.push('The engine shuts off at the line.');
  else if (ctx.kind === 'ev') parts.push('Hold on the brake (or Auto Hold, if your car has it); waiting uses almost nothing.');
  else if (ctx.vehicle.startStop) parts.push('Auto start-stop cuts the engine while you stop; keep the brake held.');
  else parts.push('Come to a complete stop without revving.');
  const driveMode = ctx.kind === 'hybrid' ? ' on battery' : '';
  if (!ctx.fun) parts.push(`When clear, pull away ${adverb(ctx)}${driveMode}.`);
  else parts.push(`When clear, pull away briskly but smoothly${driveMode}: no wheelspin and stay within the posted limit.`);
  return parts.join(' ');
}

function turnTagFromReason(reasonText: string): string | undefined {
  if (/roundabout/.test(reasonText)) return 'roundabout';
  const m = /\b(left turn|right turn|turn)\b/.exec(reasonText);
  return m ? m[1] : undefined;
}

function waitAdviceText(ctx: CueContext, waitS: number): string {
  if (waitS < 60) return '';
  const sec = Math.round(waitS);
  if (ctx.kind === 'ev' || ctx.kind === 'hybrid') {
    return ` Expected wait ~${sec} s: the engine/motor is already off; waiting costs almost nothing.`;
  }
  if (ctx.vehicle.startStop) {
    return ` Expected wait ~${sec} s: let start-stop shut the engine off; don't creep forward (creeping restarts it).`;
  }
  return ` Expected wait ~${sec} s: hold the brake and don't creep or rev.`;
}

interface ControlCueTextOpts {
  decisionDistM: number;
  vApproach: number;
  limPast: number;
  vLine: number;
  grade: number;
  corridor: boolean;
  turnTag?: string;
  turnTargetMph?: number;
  isBrakeCue?: boolean;
  existingBrakeDetail?: string;
  /** Merged brake cue moved back to the decision point: lift off first, then brake. */
  leadIn?: boolean;
}

function probabilisticControlText(
  ctx: CueContext,
  kind: TrafficControlKind,
  crossStreet: string | undefined,
  p: number,
  waitS: number,
  limitMs: number,
  opts: ControlCueTextOpts,
): { title: string; detail: string } {
  const pctRed = Math.round(p * 100);
  const place = crossStreet ? ` at ${crossStreet}` : ' ahead';
  const placeWithTurn = opts.turnTag ? `${place} (${opts.turnTag})` : place;
  const lim = mph(limitMs);
  const distStr = dist(opts.decisionDistM);
  const fromMph = mph(opts.vApproach);
  const toMph = mph(opts.vLine);
  // A long wait only matters if you're likely to stop there.
  const waitNote = eLow(p) ? '' : waitAdviceText(ctx, waitS);
  const funSafety = ctx.fun ? ` Never run a yellow or red, and stay within the ${lim} mph limit.` : '';

  const glideOrCoast =
    ctx.kind === 'ev'
      ? 'ease to zero power and glide'
      : ctx.kind === 'hybrid'
        ? 'lift off early for light regen'
        : 'lift off early in gear (fuel cut-off) and coast';

  const turnFinish =
    opts.turnTag && opts.turnTargetMph !== undefined && opts.turnTargetMph >= 3
      ? toMph > opts.turnTargetMph + 2
        ? ` Then ${brakeHow(ctx)} to ${opts.turnTargetMph} mph for the ${opts.turnTag}.`
        : ` Roll into the ${opts.turnTag} at ~${opts.turnTargetMph} mph.`
      : '';

  if (kind === 'yield') {
    const yieldPlace = crossStreet ? placeWithTurn : opts.turnTag ? ` (${opts.turnTag})` : '';
    const title = `Yield${yieldPlace}: scan early, carry momentum if clear`;
    const detail = ctx.fun
      ? `Check cross traffic ~${distStr} out (~${pctRed}% stop chance); ${glideOrCoast} if someone is coming, or merge cleanly without exceeding the ${lim} mph limit.${turnFinish}`
      : `Scan cross traffic ~${distStr} out (~${pctRed}% chance of stopping); yield if someone is coming, or ${glideOrCoast} to merge smoothly if clear.${turnFinish}`;
    return { title, detail };
  }

  // Merged downhill/steep brake cue at a light or crosswalk light.
  if (opts.isBrakeCue && opts.existingBrakeDetail) {
    const label = kind === 'pedestrian-signal' ? 'Crosswalk light' : 'Light';
    const pctText = eLow(p) ? 'usually green' : `red ~${pctRed}%`;
    const meta = opts.turnTag ? ` (${opts.turnTag}, ${pctText})` : ` (${pctText})`;
    const target = opts.turnTargetMph && opts.turnTargetMph >= 3 ? ` to ${opts.turnTargetMph} mph` : ' for the intersection';
    const title = `${label}${place}${meta}: ${opts.leadIn ? `lift off ~${distStr} out, then brake smoothly` : 'brake smoothly'}${target}`;
    const liftWord = ctx.kind === 'ev' ? 'Ease to zero power' : ctx.kind === 'hybrid' ? 'Lift off for light regen' : 'Lift off in gear (fuel cut-off)';
    const chanceText = kind === 'pedestrian-signal' ? `Stops ~${pctRed}% of the time; watch for pedestrians.` : `Red ~${pctRed}% of the time.`;
    // Inside a corridor the corridor cue carries the technique: keep the per-light cue short.
    const body = opts.corridor
      ? opts.leadIn
        ? `${liftWord} ~${distStr} before the light, then ${brakeHow(ctx)}${target}.`
        : `${capitalize(brakeHow(ctx))}${target}.`
      : `${opts.leadIn ? `${liftWord} ~${distStr} before the light first. ` : ''}${opts.existingBrakeDetail}`;
    const detail = `${body} ${chanceText}${funSafety}${waitNote}`;
    return { title, detail };
  }

  const downhill = opts.grade <= -0.025;
  const rollExpectation = downhill
    ? ctx.kind === 'ev'
      ? `Ease to zero power, then use light regen on this downhill to keep speed controlled within ${lim} mph.`
      : ctx.kind === 'hybrid'
        ? `Lift off for regen on this downhill to keep speed controlled within ${lim} mph.`
        : `Lift off in gear (fuel cut-off) and use light braking on this downhill to keep speed controlled within ${lim} mph.`
    : toMph < 3
      ? ctx.kind === 'ev'
        ? `Ease to zero power: you'll glide from ${fromMph} mph to a gentle stop by the line.`
        : ctx.kind === 'hybrid'
          ? `Lift off for light regen: you'll slow from ${fromMph} mph to a gentle stop by the line.`
          : `Lift off in gear (fuel cut-off): you'll roll from ${fromMph} mph to a gentle stop by the line.`
      : ctx.kind === 'ev'
        ? `Ease to zero power: you'll glide from ${fromMph} to ~${toMph} mph by the line.`
        : ctx.kind === 'hybrid'
          ? `Lift off for light regen: you'll slow from ${fromMph} to ~${toMph} mph by the line.`
          : `You'll roll from ${fromMph} to ~${toMph} mph by the line in gear (fuel cut-off).`;

  const corridorRoll =
    toMph >= 3 && !downhill
      ? `${ctx.kind === 'ev' ? 'zero-power glide' : ctx.kind === 'hybrid' ? 'light regen' : 'fuel cut-off'} from ${fromMph} to ~${toMph} mph`
      : ctx.kind === 'ev'
        ? 'zero-power glide'
        : ctx.kind === 'hybrid'
          ? 'light regen'
          : 'fuel cut-off';
  const lowerRoll = rollExpectation.charAt(0).toLowerCase() + rollExpectation.slice(1);
  // Downhill rolls never reach a stop on their own, so they always need the stop instruction.
  const needsStop = toMph >= 3 || downhill;
  const stillRedStop = !opts.turnTag && needsStop ? ' Stop at the line if it stays red.' : '';

  // After a planned stop the car has to get back up to speed (a corridor's own cue says how to drive between its lights).
  const pullAwayMph = Math.min(fromMph, mph(opts.limPast));
  const pullAway =
    !opts.turnTag && fromMph >= 10
      ? ` ${kind === 'pedestrian-signal' ? 'Once it’s clear' : 'On green'}, pull away ${adverb(ctx)} ${pullAwayMph < fromMph ? 'to' : 'back to'} ${pullAwayMph} mph.`
      : '';

  if (kind === 'pedestrian-signal') {
    if (plansToStop(p)) {
      const often = oftenRed(p, true);
      const title = opts.corridor
        ? `Crosswalk light${placeWithTurn}: ${often}, lift off ~${distStr} out`
        : `Crosswalk light${placeWithTurn}: ${often}, lift off at ~${distStr}`;
      const detail = opts.corridor
        ? `Watch for pedestrians (${pctRed}% active); use ${corridorRoll} to a clean stop.${turnFinish}${funSafety}${waitNote}`
        : `${capitalize(often)}: watch for pedestrians and plan to stop. ${rollExpectation}${turnFinish}${pullAway}${funSafety}${waitNote}`;
      return { title, detail };
    }
    if (eLow(p)) {
      const title = opts.corridor
        ? `Crosswalk light${placeWithTurn}: usually clear, watch crosswalk`
        : `Crosswalk light${placeWithTurn}: usually clear, hold speed and watch the crosswalk`;
      const detail = opts.corridor
        ? `Stops ~${pctRed}% of the time: stay within ${lim} mph, watch for pedestrians, and ${glideOrCoast} if active.${turnFinish}${waitNote}`
        : `Stops ~${pctRed}% of the time. Hold speed within ${lim} mph and scan the crosswalk; ${glideOrCoast} to a clean stop if a pedestrian is crossing, and never push through a flashing crosswalk.${turnFinish}${waitNote}`;
      return { title, detail };
    }
    const title = opts.corridor
      ? `Crosswalk light${placeWithTurn}: lift off ~${distStr} out if active`
      : `Crosswalk light${placeWithTurn}: if active by ~${distStr} out, lift off`;
    const detail = opts.corridor
      ? `Stops ~${pctRed}% of the time: watch for pedestrians and use ${corridorRoll} if active, stopping at the line if needed.${turnFinish}${funSafety}${waitNote}`
      : `Stops ~${pctRed}% of the time. Watch for pedestrians; if active, ${lowerRoll}${needsStop ? ' Stop at the line if needed.' : ''}${turnFinish}${funSafety}${waitNote}`;
    return { title, detail };
  }

  // Traffic light ('signal')
  if (plansToStop(p)) {
    const often = oftenRed(p, false);
    const title = opts.corridor
      ? `Light${placeWithTurn}: ${often}, lift off ~${distStr} out`
      : `Light${placeWithTurn}: ${often}, lift off at ~${distStr}`;
    const stopFinish = !opts.turnTag && needsStop ? ` Then ${brakeHow(ctx)} to a stop at the line.` : '';
    const detail = opts.corridor
      ? `${capitalize(often)}: plan to stop with ${corridorRoll} to the line.${turnFinish}${funSafety}${waitNote}`
      : `${capitalize(often)}: plan to stop. Lift off at ~${distStr} and coast to the line. ${rollExpectation}${stopFinish}${turnFinish}${pullAway}${funSafety}${waitNote}`;
    return { title, detail };
  }

  if (eLow(p)) {
    const title = opts.corridor
      ? `Light${placeWithTurn}: usually green, hold speed`
      : `Light${placeWithTurn}: usually green, hold your speed and cover the brake`;
    const turnNote =
      opts.turnTag && opts.turnTargetMph && opts.turnTargetMph >= 3
        ? ` Ease off to ${opts.turnTargetMph} mph for the ${opts.turnTag}.`
        : '';
    const detail = opts.corridor
      ? `${pctRed > 0 ? `Red ~${pctRed}%` : 'Rarely red'}; hold speed within ${lim} mph and cover the brake (${glideOrCoast} if it turns).${turnNote}${funSafety}${waitNote}`
      : `${pctRed > 0 ? `Red ~${pctRed}% of the time. ` : ''}Hold steady at or below the ${lim} mph limit and cover the brake; ${glideOrCoast} if the light changes.${turnNote}${funSafety}${waitNote}`;
    return { title, detail };
  }

  const title = opts.corridor
    ? `Light${placeWithTurn}: lift off by ~${distStr} out if red`
    : `Light${placeWithTurn}: if it isn't green by ~${distStr} out, lift off`;
  const detail = opts.corridor
    ? `Red ~${pctRed}% of the time: use ${corridorRoll}, and stop at the line if it stays red.${turnFinish}${funSafety}${waitNote}`
    : `Red ~${pctRed}% of the time. ${rollExpectation}${stillRedStop}${turnFinish} If it turns green before the line, roll back on smoothly.${funSafety}${waitNote}`;
  return { title, detail };
}

const eHigh = (p: number) => p >= 0.7;
/** How a light that plansToStop() is described: "usually red (~80%)". */
const oftenRed = (p: number, crosswalk: boolean) => {
  const state = crosswalk ? 'active' : 'red';
  if (p >= 0.95) return `almost always ${state}`;
  return `${eHigh(p) ? `usually ${state}` : `${state} more often than not`} (~${Math.round(p * 100)}%)`;
};
const eLow = (p: number) => p <= 0.15;

function arrivalDetail(ctx: CueContext): string {
  if (ctx.kind === 'ev') return 'Lift early and let regen bring you in; plug in if you can.';
  if (ctx.kind === 'hybrid') return 'Roll in on battery and let regen do the stopping.';
  return 'Coast the last stretch and stop gently.';
}

function dedupe(entries: RawEntry[]): DrivingCue[] {
  entries.sort((a, b) => a.cue.atDistanceM - b.cue.atDistanceM || b.priority - a.priority);
  const kept: RawEntry[] = [];
  let last: RawEntry | undefined;
  let lastAt = -1;
  let needResort = false;
  for (const e of entries) {
    if (e.exempt || e.cue.kind === 'info') {
      kept.push(e);
      continue;
    }
    if (!last || e.cue.atDistanceM - last.cue.atDistanceM >= MIN_CUE_GAP_M || (e.critical && last.critical)) {
      lastAt = kept.push(e) - 1;
      last = e;
      continue;
    }
    // Too close to the previous cue: keep the more important one. A dropped light/yield cue's saving moves to
    // the kept cue, so the cue sheet's savings still add up over every counted intersection.
    const fold = (from: RawEntry, to: RawEntry) => {
      if (from.foldSaved && from.cue.savedFuel) {
        to.cue.savedFuel = Math.round(((to.cue.savedFuel ?? 0) + from.cue.savedFuel) * 10000) / 10000;
      }
    };
    if ((e.critical && !last.critical) || (!last.critical && e.priority > last.priority)) {
      fold(last, e);
      if (kept.length - 1 > lastAt) needResort = true;
      kept[lastAt] = e;
      last = e;
    } else fold(e, last);
  }
  if (needResort) kept.sort((a, b) => a.cue.atDistanceM - b.cue.atDistanceM);
  const out: DrivingCue[] = new Array(kept.length);
  for (let i = 0; i < kept.length; i++) out[i] = kept[i].cue;
  return out;
}
