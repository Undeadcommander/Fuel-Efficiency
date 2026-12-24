/**
 * WORKSTREAM C: speed planner. Builds a target speed for every grid sample,
 * runs a forward (acceleration-limited) and a backward (deceleration, prefers
 * coasting) pass, labels modes and integrates fuel/time with the physics model.
 *
 * The same planner models both the user's plan (style-driven DriverConfig)
 * and the "typical driver" baseline (hard launches, limit + 5 mph, late
 * braking, stop-and-go in jams). The baseline is a model of other drivers for
 * comparison only; it is never shown as advice.
 */
import { styleDynamics } from '../../shared/style';
import type { DrivingStyle, SpeedMode } from '../../shared/types';
import { mphToMs } from '../../shared/units';
import {
  accelRpm,
  coastDecelMs2,
  maxAccelMs2,
  shiftRpmForAccel,
  stepFuel,
  stoppedFuel,
  type PhysicsModel,
} from '../physics';
import type { Hill, PlannedStop, SlowPoint } from './features';
import { kindAt, type RouteGrid } from './sampling';

export interface DriverConfig {
  label: 'plan' | 'typical';
  /** Launch acceleration target, m/s² (tapers with speed, capped by the car). */
  accelMs2: number;
  /** Upshift / CVT hold rpm while accelerating. */
  shiftRpm: number;
  /** Cruise speed as a fraction of the posted limit (plan). */
  cruiseFraction: number;
  /** Added to the limit on fast roads (typical driver only); scaled down on slow streets, see overLimitMs(). */
  cruiseOffsetMs: number;
  /** 0..1: how strongly to prefer the car's sweet-spot band on motorways. */
  ecoBand: number;
  lateralMs2: number;
  /** 0..1, 1 = always coast early. */
  coastPreference: number;
  /** Extra deceleration (m/s^2) on lift-off (e.g. EV one-pedal regen) before touching the brake. */
  liftOffRegenMs2?: number;
  brakeDecelMs2: number;
  /** 0..1: momentum before climbs + let speed bleed on climbs. */
  hillStrategy: number;
  /** Plan holds a steady crawl in jams; the typical driver does stop-and-go. */
  smoothTraffic: boolean;
  /** Only the typical-driver model may exceed the limit. */
  allowAboveLimit: boolean;
  /** Even gentle styles merge briskly onto motorways (safety). */
  mergeAccelMs2: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** How far over the limit an `allowAboveLimit` driver goes: ~0.6 mph at 25 mph, ~2 mph at 30 mph, full offset from ~41 mph. */
export function overLimitMs(cfg: Pick<DriverConfig, 'cruiseOffsetMs'>, limitMs: number): number {
  return cfg.cruiseOffsetMs * clamp((limitMs - mphToMs(23)) / mphToMs(17.5), 0.1, 1);
}

export function planConfig(style: DrivingStyle, model: PhysicsModel): DriverConfig {
  const dyn = styleDynamics(style);
  const t = clamp(style.exhilaration / 100, 0, 1);
  return {
    label: 'plan',
    accelMs2: dyn.targetAccelMs2,
    shiftRpm: shiftRpmForAccel(model, dyn.targetAccelMs2),
    cruiseFraction: Math.min(1, dyn.maxCruiseFractionOfLimit),
    cruiseOffsetMs: 0,
    // No freeway "sweet spot" pull-down: eco cruises at the posted limit like every style (user decision 2026-12-03).
    ecoBand: 0,
    lateralMs2: dyn.lateralAccelMs2,
    coastPreference: dyn.coastPreference,
    brakeDecelMs2: dyn.brakeDecelMs2,
    // Momentum-before-climbs only pays when braking energy comes back (hybrids/EVs); for engines the
    // model shows it costs fuel, so engine cars just hold a steady pedal and let speed ease on climbs.
    hillStrategy: model.kind === 'ice' ? 0 : clamp(1 - t / 0.7, 0, 1),
    smoothTraffic: true,
    allowAboveLimit: false,
    mergeAccelMs2: 1.6,
  };
}

/**
 * A typical (non-coached) driver, used only as the comparison baseline.
 *
 * Calibration: launches at ~1.4 m/s² tapering down at speed, brakes at ~2.2 m/s², and drives ~0.6 mph over a
 * 25 mph limit, ~2 mph over 30 mph, up to ~5 mph over on 45+ mph roads. Typical EV drivers lift off into
 * one-pedal regen (~1.15 m/s² on top of road load) before touching the brake, and typical hybrid drivers use
 * mild lift-off regen (~0.5 m/s² total).
 */
export function typicalConfig(model: PhysicsModel): DriverConfig {
  const accel = 1.4;
  const coastPreference = model.kind === 'ev' ? 0.85 : model.kind === 'hybrid' ? 0.25 : 0.2;
  const liftOffRegenMs2 = model.kind === 'ev' ? 1.15 : model.kind === 'hybrid' ? 0.25 : 0;
  return {
    label: 'typical',
    accelMs2: accel,
    shiftRpm: shiftRpmForAccel(model, accel),
    cruiseFraction: 1,
    cruiseOffsetMs: mphToMs(5),
    ecoBand: 0,
    lateralMs2: 3.2,
    coastPreference,
    liftOffRegenMs2,
    brakeDecelMs2: 2.2,
    hillStrategy: 0,
    smoothTraffic: false,
    allowAboveLimit: true,
    mergeAccelMs2: 2.4,
  };
}

/**
 * ETA reference driver: same launch, braking and traffic habits as `typicalConfig`,
 * but cruises AT the posted limit (never above it) so `travelTimeS` tracks provider ETAs.
 */
export function etaReferenceConfig(model: PhysicsModel): DriverConfig {
  return {
    ...typicalConfig(model),
    cruiseFraction: 1,
    cruiseOffsetMs: 0,
    allowAboveLimit: false,
  };
}

export const MODES: readonly SpeedMode[] = ['accelerate', 'cruise', 'coast', 'brake', 'stopped'];
export const M_ACCEL = 0;
export const M_CRUISE = 1;
export const M_COAST = 2;
export const M_BRAKE = 3;
export const M_STOP = 4;
const NO_HINT = 255;

export interface PlanInputs {
  grid: RouteGrid;
  hills: Hill[];
  stops: PlannedStop[];
  slows: SlowPoint[];
  merges: Array<{ idx: number }>;
  /** Traffic sections (to model stop-and-go for the typical driver). */
  trafficWaves: Array<{ startIdx: number; endIdx: number; speedMs: number }>;
}

export interface SpeedPlan {
  config: DriverConfig;
  /** Planned speed at each sample, m/s. */
  v: Float64Array;
  /** Mode from sample i to i+1 (index into MODES). */
  mode: Uint8Array;
  /** Speed the driver powers up to (before hill/traffic shaping), m/s. */
  want: Float64Array;
  /** Hard cap (limit, curve, traffic, stops), m/s. */
  cap: Float64Array;
  /** Curvature-limited speed, m/s (Infinity on straights). */
  curveCap: Float64Array;
  /** Cumulative fuel (vehicle units) and time (s) at each sample, including stop dwell. */
  cumFuel: Float64Array;
  cumTime: Float64Array;
  /** Dwell time at sample i, s. */
  dwell: Float64Array;
  totalFuel: number;
  totalTimeS: number;
}

/**
 * Maximum pure-coast distance (m) before switching to brake/regen for a stop.
 * Prevents low-drag EVs/hybrids from coasting for half a mile before a stop sign.
 */
const MAX_STOP_COAST_M = 250;

/** Deceleration (m/s², positive) for a backward-pass step toward `anchor` from `capI`. */
export function stepDecel(
  model: PhysicsModel,
  cfg: Pick<DriverConfig, 'coastPreference' | 'brakeDecelMs2' | 'liftOffRegenMs2'>,
  vn: number,
  capI: number,
  anchor: number,
  grade: number,
): { d: number; cd: number; vSwitch: number; brk: number } {
  const p = clamp(cfg.coastPreference, 0, 1);
  const span = Math.max(0, capI - anchor);
  const extra = cfg.liftOffRegenMs2 ?? 0;
  const cd = coastDecelMs2(model, Math.max(vn, 0.5), grade) + extra;
  const cdHigh = coastDecelMs2(model, Math.max(capI * 0.85, 0.5), grade) + extra;
  const maxCoastM = clamp(capI * 8.5, 80, MAX_STOP_COAST_M);
  const maxCoastSwitch =
    anchor < 0.5 || cdHigh >= 0.05
      ? Math.sqrt(Math.max(0, capI * capI - 2 * Math.max(cdHigh, 0.05) * maxCoastM))
      : 0;
  // Stops: brake (or regen) the last ~30 % of the speed rather than crawling up to the line.
  const minBand =
    anchor < 0.5 ? Math.max(2.5, 0.3 * span, maxCoastSwitch - anchor) : Math.max(0, maxCoastSwitch - anchor);
  const vSwitch = anchor + Math.max(minBand, (1 - p) * span);
  const brk = Math.max(cfg.brakeDecelMs2, cd);
  const d = vn < vSwitch - 1e-9 || cd < 0.05 ? brk : cd;
  return { d, cd, vSwitch, brk };
}

/**
 * Backward-pass speed over step `ds` (m), splitting smoothly at `vSwitch` so the
 * 20 m grid never creates sudden quantization cliffs between coasting and braking.
 */
export function stepDecelSpeed(
  model: PhysicsModel,
  cfg: Pick<DriverConfig, 'coastPreference' | 'brakeDecelMs2' | 'liftOffRegenMs2'>,
  vn: number,
  capI: number,
  anchor: number,
  grade: number,
  ds: number,
): { vb: number; cd: number } {
  const { d, cd, vSwitch, brk } = stepDecel(model, cfg, vn, capI, anchor, grade);
  const vbFull = Math.sqrt(vn * vn + 2 * d * ds);
  if (cd >= 0.05 && vn < vSwitch - 1e-9 && vbFull > vSwitch) {
    const dsBrake = (vSwitch * vSwitch - vn * vn) / (2 * brk);
    const dsCoast = Math.max(0, ds - dsBrake);
    return { vb: Math.sqrt(vSwitch * vSwitch + 2 * cd * dsCoast), cd };
  }
  return { vb: vbFull, cd };
}

export function planSpeeds(inputs: PlanInputs, model: PhysicsModel, cfg: DriverConfig): SpeedPlan {
  const { grid, hills, stops, slows, merges } = inputs;
  const { n, step, grade, limit, curvature, trafficSpeed } = grid;
  const v = new Float64Array(n);
  const want = new Float64Array(n);
  const cap = new Float64Array(n);
  const curveCap = new Float64Array(n);
  const accelFloor = new Float64Array(n);
  const dwell = new Float64Array(n);
  const sweetMax = model.vehicle.sweetSpotSpeedMs?.max ?? mphToMs(55);
  const tenMph = mphToMs(10);

  // ---- 1. Targets -------------------------------------------------------
  for (let i = 0; i < n; i++) {
    const lim = limit[i];
    const over = cfg.allowAboveLimit ? overLimitMs(cfg, lim) : 0;
    let base = cfg.allowAboveLimit ? lim + over : lim * Math.min(1, cfg.cruiseFraction);
    if (cfg.ecoBand > 0 && kindAt(grid, i) === 'motorway') {
      const band = clamp(sweetMax, lim - tenMph, lim * cfg.cruiseFraction);
      if (band < base) base += (band - base) * cfg.ecoBand;
    }
    const k = curvature[i];
    // Motorway curves are engineered for close to the posted speed.
    const curveFloor = kindAt(grid, i) === 'motorway' ? lim * 0.8 : 4;
    const vc = k > 0 ? Math.max(curveFloor, Math.sqrt(cfg.lateralMs2 / k)) : Infinity;
    curveCap[i] = vc;
    let hard = cfg.allowAboveLimit ? lim + over : lim;
    hard = Math.min(hard, vc);
    const ts = trafficSpeed[i];
    if (Number.isFinite(ts)) {
      hard = Math.min(hard, ts);
      base = Math.min(base, ts);
    }
    cap[i] = hard;
    want[i] = Math.min(base, hard);
  }

  // Hills (plan only): momentum before climbs, bleed on climbs.
  if (cfg.hillStrategy > 0) {
    const bleed = mphToMs(5) * cfg.hillStrategy;
    for (const h of hills) {
      if (h.kind !== 'climb' || h.avgGrade < 0.02) continue;
      const approach = Math.max(0, h.startIdx - Math.round(400 / step));
      for (let i = approach; i < h.startIdx; i++) {
        if (Number.isFinite(trafficSpeed[i])) continue;
        want[i] += (cap[i] - want[i]) * cfg.hillStrategy;
      }
      const vm = want[Math.max(0, h.startIdx - 1)];
      const len = Math.max(1, h.endIdx - h.startIdx);
      for (let i = h.startIdx; i <= h.endIdx; i++) {
        if (Number.isFinite(trafficSpeed[i])) continue;
        const lim = limit[i];
        const floor = kindAt(grid, i) === 'motorway' ? lim - tenMph : lim * 0.8;
        const end = Math.max(floor, want[i] - bleed);
        const p = (i - h.startIdx) / len;
        want[i] = Math.min(cap[i], Math.max(floor, vm + (end - vm) * p));
      }
    }
  }

  // Typical driver: stop-and-go waves through heavy traffic. Written BEFORE the real stops and slow turns below, which
  // must win inside a queue (a stop sign in a jam is still a full stop).
  if (!cfg.smoothTraffic) {
    for (const w of inputs.trafficWaves) {
      const waveM = clamp(w.speedMs * 30, 80, 320);
      const every = Math.max(2, Math.round(waveM / step));
      const L = every * step;
      // Peak speed and wait per wave chosen so the average matches the traffic flow.
      const peak = Math.min(limit[w.startIdx], w.speedMs * 1.4 + 0.5);
      // Time to cover one wave on the 20 m grid (launch and stop steps each average peak/2).
      const launchM = Math.max(step, (peak * peak) / (2 * cfg.accelMs2));
      const stopM = Math.max(step, (peak * peak) / (2 * cfg.brakeDecelMs2));
      const moving = (L - launchM - stopM) / peak + (2 * (launchM + stopM)) / peak;
      const wait = Math.max(1, L / w.speedMs - moving);
      for (let i = w.startIdx + 1; i < w.endIdx; i++) {
        cap[i] = Math.min(limit[i], curveCap[i], peak);
        want[i] = cap[i];
      }
      for (let i = w.startIdx + every; i < w.endIdx; i += every) {
        cap[i] = 0;
        want[i] = 0;
        dwell[i] = wait;
      }
    }
  }
  // Stops and slow turns.
  for (const s of slows) {
    cap[s.idx] = Math.min(cap[s.idx], s.speedMs);
    want[s.idx] = Math.min(want[s.idx], cap[s.idx]);
  }
  for (const s of stops) {
    cap[s.idx] = 0;
    want[s.idx] = 0;
    dwell[s.idx] = Math.max(dwell[s.idx], s.dwellS);
  }
  // Merges: reach traffic speed by the end of the ramp, even in gentle styles.
  for (const m of merges) {
    const end = Math.min(n - 1, m.idx + Math.round(600 / step));
    for (let i = Math.max(0, m.idx - Math.round(200 / step)); i <= end; i++) accelFloor[i] = cfg.mergeAccelMs2;
  }

  // ---- 2. Forward pass ----------------------------------------------------
  const hint = new Uint8Array(n).fill(NO_HINT);
  v[0] = 0;
  for (let i = 0; i < n - 1; i++) {
    const vi = v[i];
    const g = grade[i];
    const cd = coastDecelMs2(model, Math.max(vi, 0.5), g);
    const target = want[i + 1];
    let vNext: number;
    if (vi < target - 1e-6) {
      const taper = clamp(1.1 - vi / 45, 0.55, 1);
      let a = Math.max(cfg.accelMs2 * taper, accelFloor[i]);
      a = Math.min(a, maxAccelMs2(model, vi, g));
      if (a <= 0.02) a = 0.02; // crawl up a very steep hill
      const powered = Math.sqrt(vi * vi + 2 * a * step);
      const gravity = cd < 0 ? Math.sqrt(vi * vi - 2 * cd * step) : 0;
      vNext = Math.min(target, powered);
      hint[i] = M_ACCEL;
      if (gravity > vNext) {
        vNext = Math.min(cap[i + 1], gravity);
        hint[i] = M_COAST;
      }
    } else {
      const free = vi * vi - 2 * cd * step;
      const vFree = free > 0 ? Math.sqrt(free) : 0;
      if (cd < 0) {
        if (vFree > cap[i + 1]) {
          vNext = cap[i + 1];
          hint[i] = vFree - vNext > 0.02 ? M_BRAKE : M_COAST;
        } else {
          vNext = vFree;
          hint[i] = M_COAST;
        }
      } else if (vFree < target) {
        vNext = target;
        hint[i] = M_CRUISE;
      } else {
        vNext = vFree;
        hint[i] = M_COAST;
      }
    }
    v[i + 1] = Math.min(vNext, cap[i + 1]);
  }

  // ---- 3. Backward pass (prefers coasting) --------------------------------
  const fwd = v.slice();
  let anchor = v[n - 1];
  for (let i = n - 2; i >= 0; i--) {
    const capI = fwd[i];
    const vn = v[i + 1];
    if (capI <= vn + 1e-9) {
      v[i] = capI;
      anchor = capI;
      continue;
    }
    const { vb, cd } = stepDecelSpeed(model, cfg, vn, capI, anchor, grade[i], step);
    if (vb >= capI) {
      v[i] = capI;
      anchor = capI;
    } else v[i] = vb;
    // Label by the deceleration actually needed on this step.
    const dAct = (v[i] * v[i] - vn * vn) / (2 * step);
    if (dAct > 1e-3) hint[i] = dAct > cd + 0.1 ? M_BRAKE : dAct >= cd - 0.1 ? M_COAST : M_CRUISE;
  }

  // ---- 4. Modes -------------------------------------------------------------
  const mode = new Uint8Array(n);
  for (let i = 0; i < n - 1; i++) {
    const v0 = v[i];
    const v1 = v[i + 1];
    if (v0 < 0.3 && v1 < 0.3) {
      mode[i] = M_STOP;
      continue;
    }
    // Only real acceleration (>= 0.02 m/s^2) counts as ACCEL; a speed drifting up on a long climb is cruising.
    const dsI = grid.dist[i + 1] - grid.dist[i];
    const accelI = dsI > 0 ? (v1 * v1 - v0 * v0) / (2 * dsI) : 0;
    if (v1 > v0 + 1e-6 && accelI >= 0.02 && hint[i] !== M_COAST) {
      mode[i] = M_ACCEL;
      continue;
    }
    if (hint[i] !== NO_HINT && !(hint[i] === M_ACCEL && v1 <= v0 + 1e-6)) {
      mode[i] = hint[i];
      if (mode[i] === M_ACCEL) mode[i] = M_CRUISE;
      continue;
    }
    mode[i] = M_CRUISE;
  }
  mode[n - 1] = v[n - 1] < 0.3 ? M_STOP : mode[Math.max(0, n - 2)];

  // ---- 5. Fuel & time -------------------------------------------------------
  const cumFuel = new Float64Array(n);
  const cumTime = new Float64Array(n);
  let fuel = stoppedFuel(model, dwell[0]);
  let time = dwell[0];
  cumFuel[0] = fuel;
  cumTime[0] = time;
  for (let i = 0; i < n - 1; i++) {
    const ds = grid.dist[i + 1] - grid.dist[i];
    // Price at acceleration rpm only when the car is really accelerating; gentle drift stays at cruise rpm.
    const aStep = ds > 0 ? (v[i + 1] * v[i + 1] - v[i] * v[i]) / (2 * ds) : 0;
    const rpm = mode[i] === M_ACCEL && aStep >= 0.25 ? accelRpm(model, (v[i] + v[i + 1]) / 2, cfg.shiftRpm) : undefined;
    const r = stepFuel(model, v[i], v[i + 1], ds, grade[i], rpm);
    fuel += r.fuel + stoppedFuel(model, dwell[i + 1]);
    time += r.dt + dwell[i + 1];
    cumFuel[i + 1] = fuel;
    cumTime[i + 1] = time;
  }

  return { config: cfg, v, mode, want, cap, curveCap, cumFuel, cumTime, dwell, totalFuel: Math.max(0, fuel), totalTimeS: time };
}

export interface ModeRun {
  mode: number;
  startIdx: number;
  /** Inclusive index of the last sample whose step belongs to the run (run covers startIdx..endIdx+1). */
  endIdx: number;
}

/** Collapses per-step modes into runs, folding runs shorter than `minM` into a neighbour. */
export function modeRuns(plan: SpeedPlan, grid: RouteGrid, minM = 60): ModeRun[] {
  const runs: ModeRun[] = [];
  const { mode } = plan;
  const n = grid.n;
  let s = 0;
  for (let i = 1; i <= n - 1; i++) {
    if (i === n - 1 || mode[i] !== mode[s]) {
      runs.push({ mode: mode[s], startIdx: s, endIdx: i === n - 1 && mode[i] === mode[s] ? i : i - 1 });
      s = i;
    }
  }
  if (runs.length === 0) runs.push({ mode: mode[0], startIdx: 0, endIdx: n - 1 });
  const minSteps = Math.max(1, Math.round(minM / grid.step));
  const out: ModeRun[] = [];
  const v = plan.v;
  for (const r of runs) {
    const len = r.endIdx - r.startIdx + 1;
    const prev = out[out.length - 1];
    // Never fold a pull-away from a standstill (or anything right after one) into its neighbour.
    const standstill = v[r.startIdx] < 0.5 || (prev !== undefined && v[Math.min(v.length - 1, prev.endIdx + 1)] < 0.5);
    if (prev && len < minSteps && r.mode !== M_STOP && prev.mode !== M_STOP && !standstill) {
      prev.endIdx = r.endIdx;
      continue;
    }
    // Two pull-aways with a standstill between them stay two: merged, the wait would count as acceleration time.
    if (prev && prev.mode === r.mode && (r.mode === M_STOP || !standstill)) {
      prev.endIdx = r.endIdx;
      continue;
    }
    out.push({ ...r });
  }
  return out;
}
