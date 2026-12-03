/**
 * WORKSTREAM C: probabilistic & deterministic traffic-control cost model.
 *
 * Stop signs and all-way stops are baked into the deterministic SpeedPlan as
 * full stops (dwell = STOP_DWELL_S). Traffic lights, pedestrian signals and
 * yields are evaluated probabilistically from the local SpeedPlan using the
 * same physics & style dynamics (stepFuel, stoppedFuel, coastDecelMs2,
 * maxAccelMs2), scaled by stopChance(control, signals) and an anticipation
 * factor (coasting toward a stale green reduces the chance of a full stop
 * for eco styles when p < 1, while matching a certain stop at p = 1).
 */
import { isLight, STOP_DWELL_S, stopChance } from '../../shared/signals';
import type { DrivePlan, RouteCandidate, SignalSettings, TrafficControl, VehicleProfile } from '../../shared/types';
import { accelRpm, coastDecelMs2, maxAccelMs2, stepFuel, stoppedFuel, type PhysicsModel } from '../physics';
import { isElectric, modelUnitsToRealWorld, round } from './estimate';
import { CONTROL_MERGE_RADIUS_M, turnSpeedFor, type PlannedStop } from './features';
import { stepDecel, type DriverConfig, type SpeedPlan } from './profile';
import { gridIndex, type RouteGrid } from './sampling';

/**
 * Maximum reduction in effective per-red stop cost for an anticipating driver
 * (coastPreference = 1) as p -> 0. Multiplied by (1 - p) so that p = 1 (always
 * red) matches a deterministic stop at the same spot.
 */
export const ANTICIPATION_DISCOUNT = 0.25;

export interface ControlStopDelta {
  control: TrafficControl;
  idx: number;
  /** Full-stop fuel delta (model units) at p = 1 for the coached plan. */
  planFuel: number;
  /** Full-stop time delta (s) at p = 1 for the coached plan. */
  planTimeS: number;
  /** Full-stop fuel delta (model units) at p = 1 for the typical-driver baseline. */
  baseFuel: number;
  /** Full-stop time delta (s) at p = 1 for the typical-driver baseline. */
  baseTimeS: number;
  /** True when already baked into the deterministic SpeedPlan (stop signs, all-way stops). */
  drawnAsStop: boolean;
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

const deltaCache = new WeakMap<SpeedPlan, WeakMap<SpeedPlan, ControlStopDelta[]>>();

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
 * through as planned.
 */
export function simulateLocalStop(
  grid: RouteGrid,
  speedPlan: SpeedPlan,
  model: PhysicsModel,
  idx: number,
  dwellS: number,
): { fuel: number; timeS: number } {
  if (idx <= 0 || idx >= grid.n - 1 || speedPlan.v[idx] < 0.3) return { fuel: 0, timeS: 0 };
  const cfg = speedPlan.config;

  // Backward pass from v = 0 at idx until merging back into speedPlan.v.
  const backSpeeds: number[] = [0];
  let vn = 0;
  let iStart = idx;
  for (let i = idx - 1; i >= 0; i--) {
    const capI = speedPlan.v[i];
    if (capI <= vn + 1e-6) {
      iStart = i;
      backSpeeds.push(capI);
      break;
    }
    const ds = grid.dist[i + 1] - grid.dist[i];
    const { d } = stepDecel(model, cfg, vn, capI, 0, grid.grade[i]);
    const vb = Math.sqrt(vn * vn + 2 * d * ds);
    if (vb >= capI) {
      iStart = i;
      backSpeeds.push(capI);
      break;
    }
    backSpeeds.push(vb);
    vn = vb;
    if (i === 0) iStart = 0;
  }

  // Forward pass from v = 0 at idx until merging back into speedPlan.v.
  const fwdSpeeds: number[] = [0];
  let vi = 0;
  let iEnd = idx;
  for (let i = idx; i < grid.n - 1; i++) {
    const ds = grid.dist[i + 1] - grid.dist[i];
    const next = forwardStepSpeed(model, cfg, vi, ds, grid.grade[i]);
    const target = speedPlan.v[i + 1];
    if (next >= target - 1e-6 || target < 0.3) {
      fwdSpeeds.push(target);
      iEnd = i + 1;
      break;
    }
    fwdSpeeds.push(next);
    vi = next;
    if (i === grid.n - 2) iEnd = grid.n - 1;
  }

  let newFuel = stoppedFuel(model, dwellS);
  let newTime = dwellS;
  for (let i = iStart; i < idx; i++) {
    const v0 = backSpeeds[idx - i];
    const v1 = backSpeeds[idx - i - 1];
    const ds = grid.dist[i + 1] - grid.dist[i];
    const r = stepFuel(model, v0, v1, ds, grid.grade[i]);
    newFuel += r.fuel;
    newTime += r.dt;
  }
  for (let i = idx; i < iEnd; i++) {
    const v0 = fwdSpeeds[i - idx];
    const v1 = fwdSpeeds[i - idx + 1];
    const ds = grid.dist[i + 1] - grid.dist[i];
    const aStep = ds > 0 ? (v1 * v1 - v0 * v0) / (2 * ds) : 0;
    const rpm = aStep >= 0.25 ? accelRpm(model, (v0 + v1) / 2, cfg.shiftRpm) : undefined;
    const r = stepFuel(model, v0, v1, ds, grid.grade[i], rpm);
    newFuel += r.fuel;
    newTime += r.dt;
  }

  let baseFuel = speedPlan.cumFuel[iEnd] - speedPlan.cumFuel[iStart];
  let baseTime = speedPlan.cumTime[iEnd] - speedPlan.cumTime[iStart];
  for (let k = iStart + 1; k <= iEnd; k++) {
    if (speedPlan.dwell[k] > 0) {
      baseFuel -= stoppedFuel(model, speedPlan.dwell[k]);
      baseTime -= speedPlan.dwell[k];
    }
  }
  return {
    fuel: Math.max(0, newFuel - baseFuel),
    timeS: Math.max(0, newTime - baseTime),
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
    const { d } = stepDecel(model, cfg, cf[k + 1], cf[k], cf[len - 1], grid.grade[gi]);
    cf[k] = Math.min(cf[k], Math.sqrt(cf[k + 1] * cf[k + 1] + 2 * d * ds));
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

/**
 * Computes (and memoises per SpeedPlan pair) the full-stop delta for every control on `route`.
 * Independent of `SignalSettings`, so changing `redChance` or overrides does not re-simulate physics.
 */
export function computeControlDeltas(
  route: RouteCandidate,
  grid: RouteGrid,
  stops: PlannedStop[],
  plan: SpeedPlan,
  base: SpeedPlan,
  model: PhysicsModel,
): ControlStopDelta[] {
  const controls = route.trafficControls;
  if (!controls || controls.length === 0) return [];

  let perBase = deltaCache.get(plan);
  const cached = perBase?.get(base);
  if (cached) return cached;

  const measuredStops = new Set<number>();
  const out: ControlStopDelta[] = controls.map((control) => {
    const d = Math.max(0, Math.min(grid.lengthM, control.distanceM));
    const idx = gridIndex(grid, d);
    const isBaked = control.kind === 'stop-sign' || control.kind === 'all-way-stop';
    if (isBaked) {
      const matchedStop = stops.find(
        (st) => st.control === control || (!st.arrival && !st.control && Math.abs(st.distanceM - d) <= CONTROL_MERGE_RADIUS_M),
      );
      const stopIdx = matchedStop ? matchedStop.idx : idx;
      if (measuredStops.has(stopIdx)) {
        return { control, idx: stopIdx, planFuel: 0, planTimeS: 0, baseFuel: 0, baseTimeS: 0, drawnAsStop: true };
      }
      measuredStops.add(stopIdx);
      const pCost = measureBakedStopCost(grid, plan, model, matchedStop, stopIdx);
      const bCost = measureBakedStopCost(grid, base, model, matchedStop, stopIdx);
      return {
        control,
        idx: stopIdx,
        planFuel: pCost.fuel,
        planTimeS: pCost.timeS,
        baseFuel: bCost.fuel,
        baseTimeS: bCost.timeS,
        drawnAsStop: true,
      };
    }
    const alreadyStoppedNearby = stops.some((st) => !st.arrival && Math.abs(st.distanceM - d) <= CONTROL_MERGE_RADIUS_M);
    if (alreadyStoppedNearby) {
      return { control, idx, planFuel: 0, planTimeS: 0, baseFuel: 0, baseTimeS: 0, drawnAsStop: false };
    }
    const dwellS = STOP_DWELL_S[control.kind];
    const pCost = simulateLocalStop(grid, plan, model, idx, dwellS);
    const bCost = simulateLocalStop(grid, base, model, idx, dwellS);
    return {
      control,
      idx,
      planFuel: pCost.fuel,
      planTimeS: pCost.timeS,
      baseFuel: bCost.fuel,
      baseTimeS: bCost.timeS,
      drawnAsStop: false,
    };
  });

  if (!perBase) {
    perBase = new WeakMap();
    deltaCache.set(plan, perBase);
  }
  perBase.set(base, out);
  return out;
}

/**
 * Aggregates probabilistic control costs and builds `DrivePlan.controls` for `signals`.
 */
export function summarizeControlCosts(
  route: RouteCandidate,
  deltas: ControlStopDelta[],
  signals: SignalSettings,
  planCoastPref: number,
  vehicle: VehicleProfile,
): ControlSummaryResult {
  if (route.trafficControls === undefined) {
    return {
      probPlanFuel: 0,
      probPlanTimeS: 0,
      probBaseFuel: 0,
      probBaseTimeS: 0,
      probExpectedStops: 0,
      controls: undefined,
    };
  }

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

  for (const d of deltas) {
    switch (d.control.kind) {
      case 'signal':
        signalsCount++;
        break;
      case 'stop-sign':
      case 'all-way-stop':
        stopSigns++;
        break;
      case 'yield':
        yields++;
        break;
      case 'pedestrian-signal':
        pedestrianSignals++;
        break;
    }

    const p = stopChance(d.control, signals);
    if (isLight(d.control.kind)) expectedRedLights += p;

    if (d.drawnAsStop) {
      // Already included in the deterministic SpeedPlan; count toward total control cost only.
      totalPlanFuel += d.planFuel;
      totalPlanTimeS += d.planTimeS;
    } else {
      const anticipation = 1 - ANTICIPATION_DISCOUNT * clamp(planCoastPref, 0, 1) * (1 - p);
      const ef = p * anticipation * d.planFuel;
      const et = p * anticipation * d.planTimeS;
      probPlanFuel += ef;
      probPlanTimeS += et;
      probBaseFuel += p * d.baseFuel;
      probBaseTimeS += p * d.baseTimeS;
      probExpectedStops += p;
      totalPlanFuel += ef;
      totalPlanTimeS += et;
    }
  }

  const realWorldFuel = modelUnitsToRealWorld(vehicle, totalPlanFuel);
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
      expectedFuel: round(realWorldFuel, isElectric(vehicle) ? 3 : 4),
      expectedTimeS: Math.round(totalPlanTimeS),
      // TODO(fix round): split idle out of the stop cost and honour the user's red-light wait.
      expectedIdleS: 0,
      idleFuel: 0,
    },
  };
}
