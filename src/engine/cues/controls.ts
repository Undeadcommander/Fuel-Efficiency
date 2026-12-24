/**
 * WORKSTREAM C: traffic-control cost model.
 *
 * Each intersection (a ControlSite, see features.ts) costs two parts:
 *  (a) the maneuver: slow to a stop and pull away again, minus cruising through as planned. Simulated with the
 *      same physics and style dynamics as the plan (stepFuel, coastDecelMs2, maxAccelMs2), once per SpeedPlan
 *      (route × vehicle × style) and memoised. It does not depend on SignalSettings.
 *  (b) the wait: waitS × the car's stopped fuel rate (stoppedFuel: engine idle, start-stop mostly off, hybrids
 *      and EVs only their accessories). waitS = stopWaitS(): the user's red-light wait (or a per-light override)
 *      for lights, STOP_DWELL_S otherwise. This part is a multiplication, so a red-chance or wait slider never
 *      re-runs physics.
 * Stop signs and all-way stops are certain stops, already drawn into the SpeedPlan with their fixed dwell.
 * Lights, crosswalk lights and yields are expected costs: stopChance × (a + b), with an anticipation
 * discount for drivers who coast toward a stale green (p < 1). Inside queuing/stationary jams the provider's
 * delay already includes queueing, so a light there costs only its (small) maneuver part.
 * Close lights (dense grids): when a light's slow-down / pull-away window overlaps the previous light's, a stop
 * there right after a stop at the previous one starts from the pull-away, not from cruise. Part (a) is reduced by
 * the previous light's stop chance × that overlap (simulated once per plan, so sliders still don't re-simulate).
 * Without it every stop on a 130 m grid was costed from full cruise, overstating stop costs on dense grids.
 */
import { isLight, RED_WAIT_RANGE_S, signalKey, STOP_DWELL_S, stopChance, stopWaitS, usableEstimate } from '../../shared/signals';
import type { DrivePlan, RouteCandidate, SignalSettings, TrafficControl, VehicleProfile } from '../../shared/types';
import { accelRpm, coastDecelMs2, getPhysicsModel, maxAccelMs2, stepFuel, stoppedFuel, type PhysicsModel } from '../physics';
import { isElectric, modelUnitsToRealWorld, round } from './estimate';
import { maneuverConstraints, turnSpeedFor, validControls, type ControlSite, type PlannedStop } from './features';
import { M_ACCEL, M_BRAKE, M_COAST, M_CRUISE, M_STOP, stepDecelSpeed, type DriverConfig, type SpeedPlan } from './profile';
import type { RouteGrid } from './sampling';

/**
 * Maximum reduction in effective per-red stop cost for an anticipating driver
 * (coastPreference = 1) as p -> 0. Multiplied by (1 - p) so that p = 1 (always
 * red) matches a deterministic stop at the same spot.
 */
export const ANTICIPATION_DISCOUNT = 0.25;

/** Counts control-stop physics simulations (tests use it to prove a slider change doesn't re-simulate). */
export const controlSimStats = { simulations: 0 };

export interface ControlStopDelta {
  /** The intersection's main control. */
  control: TrafficControl;
  idx: number;
  /** Maneuver-only fuel delta (model units) of one full stop for the coached plan: stop and pull away vs cruising through. Excludes waiting. */
  planFuel: number;
  /** Maneuver-only time delta (s) of one full stop for the coached plan. Excludes waiting. */
  planTimeS: number;
  /** Maneuver-only fuel delta (model units) of one full stop for the typical-driver baseline. */
  baseFuel: number;
  /** Maneuver-only time delta (s) of one full stop for the typical-driver baseline. */
  baseTimeS: number;
  /** True when its stop is already in the deterministic SpeedPlan (stop signs, all-way stops, absorbed sites). */
  drawnAsStop: boolean;
  /** The intersection this delta describes (one delta per intersection). */
  site: ControlSite;
  /**
   * The previous light/yield whose stop-and-pull-away window overlaps this one (dense grids). When both stop, this
   * stop starts from that pull-away instead of full cruise and costs the *PairFuel / *PairTimeS less.
   */
  prevSite?: ControlSite;
  planPairFuel?: number;
  planPairTimeS?: number;
  basePairFuel?: number;
  basePairTimeS?: number;
}

export interface ControlSummaryResult {
  /** Expected extra fuel (model units) for probabilistic controls NOT drawn as stops. */
  probPlanFuel: number;
  /** Expected extra time (s) for probabilistic controls NOT drawn as stops. */
  probPlanTimeS: number;
  /** Expected extra fuel (model units) for the typical-driver baseline. */
  probBaseFuel: number;
  /** Expected extra time (s) for the typical-driver baseline. */
  probBaseTimeS: number;
  /** Expected number of probabilistic stops (for route flow scoring). */
  probExpectedStops: number;
  /** Populated DrivePlan.controls (undefined when route.trafficControls is undefined). */
  controls?: DrivePlan['controls'];
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function forwardStepSpeed(model: PhysicsModel, cfg: DriverConfig, vi: number, ds: number, grade: number): number {
  const taper = clamp(1.1 - vi / 45, 0.55, 1);
  let a = Math.min(cfg.accelMs2 * taper, maxAccelMs2(model, vi, grade));
  if (a <= 0.02) a = 0.02;
  const powered = Math.sqrt(vi * vi + 2 * a * ds);
  const cd = coastDecelMs2(model, Math.max(vi, 0.5), grade);
  const gravity = cd < 0 ? Math.sqrt(vi * vi - 2 * cd * ds) : 0;
  return Math.max(powered, gravity);
}

/**
 * Simulates adding a single full stop (dwell = `dwellS`) at grid sample `idx` on top of an
 * existing `SpeedPlan`, returning the extra fuel (model units) and extra time (s) vs. cruising
 * through as planned. With dwellS = 0 this is the maneuver part of a control's cost.
 */
export function simulateLocalStop(
  grid: RouteGrid,
  speedPlan: SpeedPlan,
  model: PhysicsModel,
  idx: number,
  dwellS: number,
): { fuel: number; timeS: number } {
  if (idx <= 0 || idx >= grid.n - 1 || speedPlan.v[idx] < 0.3) return { fuel: 0, timeS: 0 };
  controlSimStats.simulations++;
  const env = stopEnvelope(grid, speedPlan, model, idx);
  const r = priceWindow(grid, speedPlan, model, env.iStart, env.iEnd, (i) => env.v[i - env.iStart]);
  // Not clipped: the physics makes a full stop cost more than cruising through (tests pin this down);
  // callers that need a non-negative expectation clamp.
  return { fuel: r.fuel + stoppedFuel(model, dwellS), timeS: r.timeS + dwellS };
}

/** Speeds over [iStart, iEnd] for one extra full stop at `idx`: slow to 0 and pull away, merging back into the plan. */
interface StopEnvelope {
  iStart: number;
  iEnd: number;
  /** Speed at sample iStart + k. */
  v: Float64Array;
}

function stopEnvelope(grid: RouteGrid, speedPlan: SpeedPlan, model: PhysicsModel, idx: number): StopEnvelope {
  const cfg = speedPlan.config;
  // Backward pass from v = 0 at idx until merging back into speedPlan.v.
  const back: number[] = [0];
  let vn = 0;
  let iStart = idx;
  for (let i = idx - 1; i >= 0; i--) {
    const capI = speedPlan.v[i];
    if (capI <= vn + 1e-6) {
      iStart = i;
      back.push(capI);
      break;
    }
    const ds = grid.dist[i + 1] - grid.dist[i];
    const { vb } = stepDecelSpeed(model, cfg, vn, capI, 0, grid.grade[i], ds);
    if (vb >= capI) {
      iStart = i;
      back.push(capI);
      break;
    }
    back.push(vb);
    vn = vb;
    if (i === 0) iStart = 0;
  }

  // Forward pass from v = 0 at idx until merging back into speedPlan.v.
  const fwd: number[] = [0];
  let vi = 0;
  let iEnd = idx;
  for (let i = idx; i < grid.n - 1; i++) {
    const ds = grid.dist[i + 1] - grid.dist[i];
    const next = forwardStepSpeed(model, cfg, vi, ds, grid.grade[i]);
    const target = speedPlan.v[i + 1];
    if (next >= target - 1e-6 || target < 0.3) {
      fwd.push(target);
      iEnd = i + 1;
      break;
    }
    fwd.push(next);
    vi = next;
    if (i === grid.n - 2) iEnd = grid.n - 1;
  }

  const v = new Float64Array(iEnd - iStart + 1);
  for (let i = iStart; i <= idx; i++) v[i - iStart] = back[idx - i];
  for (let i = idx; i <= iEnd; i++) v[i - iStart] = fwd[i - idx];
  return { iStart, iEnd, v };
}

/** Fuel and time of driving speeds `speedAt(i)` over [iStart, iEnd] minus the plan over the same stretch (dwell excluded). */
function priceWindow(
  grid: RouteGrid,
  speedPlan: SpeedPlan,
  model: PhysicsModel,
  iStart: number,
  iEnd: number,
  speedAt: (i: number) => number,
): { fuel: number; timeS: number } {
  const cfg = speedPlan.config;
  let newFuel = 0;
  let newTime = 0;
  let v0 = speedAt(iStart);
  for (let i = iStart; i < iEnd; i++) {
    const v1 = speedAt(i + 1);
    const ds = grid.dist[i + 1] - grid.dist[i];
    const aStep = ds > 0 ? (v1 * v1 - v0 * v0) / (2 * ds) : 0;
    const rpm = aStep >= 0.25 ? accelRpm(model, (v0 + v1) / 2, cfg.shiftRpm) : undefined;
    const r = stepFuel(model, v0, v1, ds, grid.grade[i], rpm);
    newFuel += r.fuel;
    newTime += r.dt;
    v0 = v1;
  }
  let baseFuel = speedPlan.cumFuel[iEnd] - speedPlan.cumFuel[iStart];
  let baseTime = speedPlan.cumTime[iEnd] - speedPlan.cumTime[iStart];
  for (let k = iStart + 1; k <= iEnd; k++) {
    if (speedPlan.dwell[k] > 0) {
      baseFuel -= stoppedFuel(model, speedPlan.dwell[k]);
      baseTime -= speedPlan.dwell[k];
    }
  }
  return { fuel: newFuel - baseFuel, timeS: newTime - baseTime };
}

/**
 * Overlap of two extra stops whose slow-down / pull-away windows touch (lights closer together than the car needs
 * to stop and get back to speed): single-stop cost A + single-stop cost B − cost of stopping at both. A stop
 * right after another starts from the slow pull-away, not from full cruise, so the pair costs less than the sum.
 * Returns 0 when the windows don't overlap.
 */
function pairOverlap(
  grid: RouteGrid,
  speedPlan: SpeedPlan,
  model: PhysicsModel,
  a: StopEnvelope,
  b: StopEnvelope,
  costA: { fuel: number; timeS: number },
  costB: { fuel: number; timeS: number },
): { fuel: number; timeS: number } {
  if (a.iEnd <= b.iStart) return { fuel: 0, timeS: 0 };
  controlSimStats.simulations++;
  const iStart = Math.min(a.iStart, b.iStart);
  const iEnd = Math.max(a.iEnd, b.iEnd);
  const both = priceWindow(grid, speedPlan, model, iStart, iEnd, (i) => {
    let s = speedPlan.v[i];
    if (i >= a.iStart && i <= a.iEnd) s = Math.min(s, a.v[i - a.iStart]);
    if (i >= b.iStart && i <= b.iEnd) s = Math.min(s, b.v[i - b.iStart]);
    return s;
  });
  const clampTo = (x: number, hi: number) => Math.max(0, Math.min(Math.max(0, hi), x));
  return {
    fuel: clampTo(costA.fuel + costB.fuel - both.fuel, Math.min(costA.fuel, costB.fuel)),
    timeS: clampTo(costA.timeS + costB.timeS - both.timeS, Math.min(costA.timeS, costB.timeS)),
  };
}

/**
 * Estimates the fuel & time cost of a stop sign / all-way stop that is already baked into
 * `speedPlan` by comparing its local deceleration/dwell/launch window against rolling through
 * without the stop sign.
 */
function measureBakedStopCost(
  grid: RouteGrid,
  speedPlan: SpeedPlan,
  model: PhysicsModel,
  stop: PlannedStop | undefined,
  idx: number,
): { fuel: number; timeS: number } {
  if (idx <= 0 || idx >= grid.n - 1) return { fuel: 0, timeS: 0 };
  controlSimStats.simulations++;
  const cfg = speedPlan.config;

  let iStart = Math.max(0, idx - 1);
  for (let k = 1; k <= 40 && idx - k >= 0; k++) {
    iStart = idx - k;
    if (speedPlan.v[iStart] >= speedPlan.want[iStart] - 0.2 || speedPlan.v[iStart] < 0.3) break;
  }
  let iEnd = Math.min(grid.n - 1, idx + 1);
  for (let k = 1; k <= 40 && idx + k < grid.n; k++) {
    iEnd = idx + k;
    if (speedPlan.v[iEnd] >= speedPlan.want[iEnd] - 0.2 || speedPlan.v[iEnd] < 0.3) break;
  }
  if (iEnd <= iStart) return { fuel: 0, timeS: 0 };

  const len = iEnd - iStart + 1;
  const cf = new Float64Array(len);
  const turnCap = stop ? turnSpeedFor(stop.maneuver) : undefined;
  const wantAtStop = (speedPlan.want[Math.max(0, idx - 1)] + speedPlan.want[Math.min(grid.n - 1, idx + 1)]) / 2;

  for (let k = 0; k < len; k++) {
    const gi = iStart + k;
    cf[k] = gi === idx ? Math.min(wantAtStop, turnCap ?? Infinity) : speedPlan.want[gi] > 0 ? speedPlan.want[gi] : wantAtStop;
  }
  cf[0] = speedPlan.v[iStart];
  for (let k = 0; k < len - 1; k++) {
    const gi = iStart + k;
    const ds = grid.dist[gi + 1] - grid.dist[gi];
    const next = forwardStepSpeed(model, cfg, cf[k], ds, grid.grade[gi]);
    cf[k + 1] = Math.min(cf[k + 1], next);
  }
  cf[len - 1] = Math.min(cf[len - 1], speedPlan.v[iEnd]);
  for (let k = len - 2; k >= 0; k--) {
    const gi = iStart + k;
    const ds = grid.dist[gi + 1] - grid.dist[gi];
    const { vb } = stepDecelSpeed(model, cfg, cf[k + 1], cf[k], cf[len - 1], grid.grade[gi], ds);
    cf[k] = Math.min(cf[k], vb);
  }

  let cfFuel = 0;
  let cfTime = 0;
  for (let k = 0; k < len - 1; k++) {
    const gi = iStart + k;
    const ds = grid.dist[gi + 1] - grid.dist[gi];
    const aStep = ds > 0 ? (cf[k + 1] * cf[k + 1] - cf[k] * cf[k]) / (2 * ds) : 0;
    const rpm = aStep >= 0.25 ? accelRpm(model, (cf[k] + cf[k + 1]) / 2, cfg.shiftRpm) : undefined;
    const r = stepFuel(model, cf[k], cf[k + 1], ds, grid.grade[gi], rpm);
    cfFuel += r.fuel;
    cfTime += r.dt;
  }

  let actFuel = speedPlan.cumFuel[iEnd] - speedPlan.cumFuel[iStart];
  let actTime = speedPlan.cumTime[iEnd] - speedPlan.cumTime[iStart];
  for (let k = iStart + 1; k <= iEnd; k++) {
    if (k !== idx && speedPlan.dwell[k] > 0) {
      actFuel -= stoppedFuel(model, speedPlan.dwell[k]);
      actTime -= speedPlan.dwell[k];
    }
  }
  return {
    fuel: Math.max(0, actFuel - cfFuel),
    timeS: Math.max(0, actTime - cfTime),
  };
}

interface SiteCosts {
  fuel: Float64Array;
  time: Float64Array;
  /** Index of the previous probabilistic site whose stop window overlaps this one (-1: none). */
  prev: Int32Array;
  /** Overlap with `prev` (see pairOverlap): saved when both stop. */
  pairFuel: Float64Array;
  pairTime: Float64Array;
}

const siteCostCache = new WeakMap<SpeedPlan, { sites: ControlSite[]; costs: SiteCosts }>();
const deltaCache = new WeakMap<SpeedPlan, WeakMap<SpeedPlan, ControlStopDelta[]>>();

/** Maneuver-only full-stop cost of every site on one SpeedPlan (memoised per plan). */
function siteManeuverCosts(grid: RouteGrid, sites: ControlSite[], stops: PlannedStop[], plan: SpeedPlan, model: PhysicsModel): SiteCosts {
  const hit = siteCostCache.get(plan);
  if (hit && hit.sites === sites) return hit.costs;
  const fuel = new Float64Array(sites.length);
  const time = new Float64Array(sites.length);
  const prev = new Int32Array(sites.length).fill(-1);
  const pairFuel = new Float64Array(sites.length);
  const pairTime = new Float64Array(sites.length);
  const stopAt = new Map<number, PlannedStop>();
  for (const st of stops) if (!st.arrival) stopAt.set(st.idx, st);
  const measured = new Set<number>();
  let last: { k: number; env: StopEnvelope; cost: { fuel: number; timeS: number } } | undefined;
  sites.forEach((site, k) => {
    if (site.absorbed) return;
    if (site.certain) {
      // A certain stop is already in the plan: a light after it is simulated from that stop's pull-away.
      last = undefined;
      if (measured.has(site.idx)) return;
      measured.add(site.idx);
      const stop = stopAt.get(site.idx);
      const dwell = plan.dwell[site.idx];
      const c = measureBakedStopCost(grid, plan, model, stop, site.idx);
      // Split off the fixed dwell: the summary adds the wait back with the idle rate.
      fuel[k] = c.fuel - stoppedFuel(model, dwell);
      time[k] = c.timeS - dwell;
      return;
    }
    const idx = site.idx;
    if (idx <= 0 || idx >= grid.n - 1 || plan.v[idx] < 0.3) return;
    controlSimStats.simulations++;
    const env = stopEnvelope(grid, plan, model, idx);
    const c = priceWindow(grid, plan, model, env.iStart, env.iEnd, (i) => env.v[i - env.iStart]);
    fuel[k] = c.fuel;
    time[k] = c.timeS;
    // Lights closer than one stop-and-pull-away: when both are red, the second stop starts from the pull-away.
    if (last && last.env.iEnd > env.iStart) {
      const o = pairOverlap(grid, plan, model, last.env, env, last.cost, c);
      prev[k] = last.k;
      pairFuel[k] = o.fuel;
      pairTime[k] = o.timeS;
    }
    last = { k, env, cost: c };
  });
  const costs = { fuel, time, prev, pairFuel, pairTime };
  siteCostCache.set(plan, { sites, costs });
  return costs;
}

/**
 * Computes (and memoises per SpeedPlan pair) the maneuver-only full-stop delta of every intersection on `route`
 * (one entry per ControlSite). Independent of `SignalSettings`, so changing the red chance, the red-light wait
 * or per-light overrides never re-simulates physics.
 */
export function computeControlDeltas(
  route: RouteCandidate,
  grid: RouteGrid,
  stops: PlannedStop[],
  plan: SpeedPlan,
  base: SpeedPlan,
  model: PhysicsModel,
): ControlStopDelta[] {
  const controls = validControls(route);
  if (!controls || controls.length === 0) return [];

  let perBase = deltaCache.get(plan);
  const cached = perBase?.get(base);
  if (cached) return cached;

  const { sites } = maneuverConstraints(route, grid);
  const p = siteManeuverCosts(grid, sites, stops, plan, model);
  const b = siteManeuverCosts(grid, sites, stops, base, model);
  const out: ControlStopDelta[] = sites.map((site, k) => {
    const prev = p.prev[k] >= 0 ? p.prev[k] : b.prev[k];
    return {
      control: site.control,
      idx: site.idx,
      planFuel: p.fuel[k],
      planTimeS: p.time[k],
      baseFuel: b.fuel[k],
      baseTimeS: b.time[k],
      drawnAsStop: site.certain || site.absorbed,
      site,
      ...(prev >= 0 && {
        prevSite: sites[prev],
        planPairFuel: p.prev[k] === prev ? p.pairFuel[k] : 0,
        planPairTimeS: p.prev[k] === prev ? p.pairTime[k] : 0,
        basePairFuel: b.prev[k] === prev ? b.pairFuel[k] : 0,
        basePairTimeS: b.prev[k] === prev ? b.pairTime[k] : 0,
      }),
    };
  });

  if (!perBase) {
    perBase = new WeakMap();
    deltaCache.set(plan, perBase);
  }
  perBase.set(base, out);
  return out;
}

const keyCache = new WeakMap<TrafficControl, string>();
/** signalKey(), memoised per control object: the slider path evaluates thousands of lights per change. */
export function controlKey(c: TrafficControl): string {
  let k = keyCache.get(c);
  if (k === undefined) keyCache.set(c, (k = signalKey(c)));
  return k;
}

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** stopChance() with a memoised key (same result for sanitized settings). */
function chanceOf(c: TrafficControl, s: SignalSettings): number {
  if (!isLight(c.kind)) return stopChance(c, s);
  // Same precedence as stopChance(): override > the light's own estimate (smart defaults) > global default.
  const o = s.overrides[controlKey(c)];
  if (o !== undefined) return clamp01(o);
  const e = usableEstimate(c, s);
  return clamp01(e ? e.redChance : c.kind === 'signal' ? s.redChance : s.pedestrianRedChance);
}

/** stopWaitS() with a memoised key (same result for sanitized settings). */
function waitOf(c: TrafficControl, s: SignalSettings): number {
  if (!isLight(c.kind)) return stopWaitS(c, s);
  // Same precedence as stopWaitS(): override > the light's own estimate (smart defaults) > global default.
  const o = s.waitOverrides?.[controlKey(c)];
  const w = o !== undefined ? o : (usableEstimate(c, s)?.waitS ?? (c.kind === 'signal' ? s.redWaitS : STOP_DWELL_S['pedestrian-signal']));
  return Number.isFinite(w) ? Math.min(RED_WAIT_RANGE_S.max, Math.max(RED_WAIT_RANGE_S.min, w)) : STOP_DWELL_S.signal;
}

/**
 * Chance (0..1) that this intersection stops the car: the highest of its controls (stop signs: 1). A per-light
 * override on the main light (the one its cue edits) decides for the whole intersection.
 */
export function siteStopChance(site: ControlSite, signals: SignalSettings): number {
  if (site.certain) return 1;
  if (isLight(site.control.kind) && signals.overrides[controlKey(site.control)] !== undefined) return chanceOf(site.control, signals);
  let p = 0;
  for (const c of site.members) p = Math.max(p, chanceOf(c, signals));
  return p;
}

/**
 * Wait (s) when this intersection does stop the car: the longest of its controls (a per-light wait override on
 * the main light decides); 0 inside a queuing/stationary jam, whose delay already includes it.
 */
export function siteWaitS(site: ControlSite, signals: SignalSettings): number {
  if (site.certain) return stopWaitS(site.control, signals);
  if (site.inJam) return 0;
  if (site.control.kind === 'signal' && signals.waitOverrides?.[controlKey(site.control)] !== undefined) return waitOf(site.control, signals);
  let w = 0;
  for (const c of site.members) w = Math.max(w, waitOf(c, signals));
  return w;
}

/**
 * Whether the drive is planned as a stop at a light with this red chance: more often red than green. The advice and the
 * drawn speeds (withLikelyStops) both use it, so they always agree.
 */
export const plansToStop = (redChance: number): boolean => redChance > 0.5;

/**
 * The plan's speeds and modes with a full stop drawn at every light that plansToStop(). Display only: the fuel and time
 * of lights stay expected values (siteExpectation), so nothing is counted twice. Cheap enough for every slider change:
 * only the slow-down and pull-away of the lights drawn are walked.
 */
export function withLikelyStops(
  grid: RouteGrid,
  plan: SpeedPlan,
  model: PhysicsModel,
  deltas: readonly ControlStopDelta[],
  signals: SignalSettings,
): Pick<SpeedPlan, 'v' | 'mode'> {
  let v: Float64Array | undefined;
  const windows: StopEnvelope[] = [];
  for (const d of deltas) {
    const { idx } = d.site;
    if (d.drawnAsStop || idx <= 0 || idx >= grid.n - 1 || plan.v[idx] < 0.3 || !plansToStop(siteStopChance(d.site, signals))) continue;
    const env = stopEnvelope(grid, plan, model, idx);
    v ??= plan.v.slice();
    for (let i = env.iStart; i <= env.iEnd; i++) v[i] = Math.min(v[i], env.v[i - env.iStart]);
    windows.push(env);
  }
  if (!v) return plan;
  const mode = plan.mode.slice();
  for (const { iStart, iEnd } of windows) {
    for (let i = iStart; i < iEnd; i++) {
      const v0 = v[i];
      const v1 = v[i + 1];
      if (v0 === plan.v[i] && v1 === plan.v[i + 1]) continue;
      const ds = grid.dist[i + 1] - grid.dist[i];
      const a = ds > 0 ? (v1 * v1 - v0 * v0) / (2 * ds) : 0;
      const coast = coastDecelMs2(model, Math.max(Math.min(v0, v1), 0.5), grid.grade[i]);
      if (v0 < 0.3 && v1 < 0.3) mode[i] = M_STOP;
      else if (a >= 0.02) mode[i] = a <= -coast + 1e-3 ? M_COAST : M_ACCEL;
      else if (a > -1e-3) mode[i] = M_CRUISE;
      else mode[i] = -a > coast + 0.1 ? M_BRAKE : -a >= coast - 0.1 ? M_COAST : M_CRUISE;
    }
  }
  return { v, mode };
}

export interface SiteExpectation {
  /** Chance of a full stop. */
  p: number;
  /** Wait when stopped, s. */
  waitS: number;
  /** Expected fuel (model units) and time (s) for the coached plan, incl. idling. */
  planFuel: number;
  planTimeS: number;
  /** Expected seconds and fuel (model units) idling at this site for the coached plan. */
  idleS: number;
  idleFuel: number;
  /** Expected fuel and time for the typical driver, incl. idling. */
  baseFuel: number;
  baseTimeS: number;
}

/** The typical driver's lift-off habit (typicalConfig().coastPreference): it anticipates lights a little too. */
const TYPICAL_COAST_PREFERENCE = 0.2;

const ZERO_EXPECTATION: SiteExpectation = { p: 0, waitS: 0, planFuel: 0, planTimeS: 0, idleS: 0, idleFuel: 0, baseFuel: 0, baseTimeS: 0 };

/**
 * Expected cost of one intersection for these settings: chance × (maneuver + wait × idle rate). Certain stops
 * have chance 1 and their fixed dwell; absorbed sites cost nothing here (their stop is another stop's).
 * `idleRate` is stoppedFuel(model, 1).
 */
export function siteExpectation(
  d: ControlStopDelta,
  signals: SignalSettings,
  planCoastPref: number,
  idleRate: number,
  baseCoastPref = TYPICAL_COAST_PREFERENCE,
): SiteExpectation {
  const site = d.site;
  if (site.absorbed) return ZERO_EXPECTATION;
  const p = siteStopChance(site, signals);
  const waitS = siteWaitS(site, signals);
  const anticipation = (coast: number) => (site.certain ? 1 : 1 - ANTICIPATION_DISCOUNT * clamp(coast, 0, 1) * (1 - p));
  const w = p * anticipation(planCoastPref);
  const wb = p * anticipation(baseCoastPref);
  const idle = waitS * idleRate;
  // Chance the previous close light also stopped the car: then this stop starts from its pull-away (cheaper).
  const pPrev = d.prevSite ? siteStopChance(d.prevSite, signals) : 0;
  const maneuver = (cost: number, overlap: number | undefined) => Math.max(0, Math.max(0, cost) - pPrev * Math.max(0, overlap ?? 0));
  return {
    p,
    waitS,
    planFuel: w * (maneuver(d.planFuel, d.planPairFuel) + idle),
    planTimeS: w * (maneuver(d.planTimeS, d.planPairTimeS) + waitS),
    idleS: w * waitS,
    idleFuel: w * idle,
    baseFuel: wb * (maneuver(d.baseFuel, d.basePairFuel) + idle),
    baseTimeS: wb * (maneuver(d.baseTimeS, d.basePairTimeS) + waitS),
  };
}

/**
 * Aggregates control costs for `signals` and builds `DrivePlan.controls`. Counts are per intersection (site),
 * by the kind of its main control; sites at the destination are part of arriving and are not listed at all.
 */
export function summarizeControlCosts(
  route: RouteCandidate,
  deltas: ControlStopDelta[],
  signals: SignalSettings,
  planCoastPref: number,
  vehicle: VehicleProfile,
  baseCoastPref = TYPICAL_COAST_PREFERENCE,
): ControlSummaryResult {
  if (validControls(route) === undefined) {
    return {
      probPlanFuel: 0,
      probPlanTimeS: 0,
      probBaseFuel: 0,
      probBaseTimeS: 0,
      probExpectedStops: 0,
      controls: undefined,
    };
  }

  const idleRate = stoppedFuel(getPhysicsModel(vehicle), 1);
  let signalsCount = 0;
  let stopSigns = 0;
  let yields = 0;
  let pedestrianSignals = 0;
  let expectedRedLights = 0;

  let probPlanFuel = 0;
  let probPlanTimeS = 0;
  let probBaseFuel = 0;
  let probBaseTimeS = 0;
  let probExpectedStops = 0;

  let totalPlanFuel = 0;
  let totalPlanTimeS = 0;
  let idleS = 0;
  let idleFuel = 0;

  for (const d of deltas) {
    const kind = d.site.control.kind;
    if (kind === 'signal') signalsCount++;
    else if (kind === 'stop-sign' || kind === 'all-way-stop') stopSigns++;
    else if (kind === 'yield') yields++;
    else pedestrianSignals++;

    const e = siteExpectation(d, signals, planCoastPref, idleRate, baseCoastPref);
    if (isLight(kind)) expectedRedLights += siteStopChance(d.site, signals);
    totalPlanFuel += e.planFuel;
    totalPlanTimeS += e.planTimeS;
    idleS += e.idleS;
    idleFuel += e.idleFuel;
    // Certain and absorbed stops are already in the deterministic SpeedPlan.
    if (!d.drawnAsStop) {
      probPlanFuel += e.planFuel;
      probPlanTimeS += e.planTimeS;
      probBaseFuel += e.baseFuel;
      probBaseTimeS += e.baseTimeS;
      probExpectedStops += e.p;
    }
  }

  const digits = isElectric(vehicle) ? 3 : 4;
  return {
    probPlanFuel,
    probPlanTimeS,
    probBaseFuel,
    probBaseTimeS,
    probExpectedStops,
    controls: {
      signals: signalsCount,
      stopSigns,
      yields,
      pedestrianSignals,
      expectedRedLights: round(expectedRedLights, 2),
      expectedFuel: round(modelUnitsToRealWorld(vehicle, totalPlanFuel), digits),
      expectedTimeS: Math.round(totalPlanTimeS),
      expectedIdleS: Math.round(idleS),
      idleFuel: round(modelUnitsToRealWorld(vehicle, idleFuel), digits),
    },
  };
}
