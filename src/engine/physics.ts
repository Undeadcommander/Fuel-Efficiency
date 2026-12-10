/**
 * WORKSTREAM C: longitudinal vehicle model.
 *
 * Road load:   F = m·g·Crr·cosθ + ½·ρ·Cd·A·v² + m·g·sinθ + m_eff·a
 * Wheel power: P_w = F·v   (P_w < 0 means something other than road load is
 *              taking energy out: engine braking, regen or the brakes)
 *
 * Fuel:
 *  - ICE: Willans-line engine map. Fuel power = (P_engine + friction(rpm) +
 *    pumping(rpm, load)) / η_indicated(load). That makes efficiency poor at
 *    very low load (friction and throttling dominate), best at moderate-high
 *    load and low-mid rpm, and a little worse again at full load (enrichment).
 *    Deceleration fuel cut-off (DFCO) when lifted off in gear above ~11 mph,
 *    idle fuel when stopped (start-stop cars mostly switch off, and pay a
 *    small restart cost when they pull away).
 *  - Hybrid: the engine runs near its best point and switches off when no
 *    tractive power is needed; braking/lift-off energy is regenerated
 *    (~0.8 each way, ~0.64 round trip) and credited as saved fuel. While the
 *    engine is off (coasting, braking, stopped) the battery still feeds the
 *    accessories, and that energy is charged at what it costs the engine to
 *    put it back; the engine pays a small restart cost on each pull-away.
 *  - EV: motor/inverter efficiency vs load, regen ~0.8 each way, small
 *    auxiliary draw (also while stopped).
 *
 * Calibration: for every vehicle the raw map is scaled, per speed, so that a
 * steady cruise on a flat road reproduces VehicleProfile.constantSpeedConsumption
 * exactly. The map's shape then decides how acceleration, hills, coasting and
 * braking change that number.
 *
 * Units: SI. Fuel quantities are in the vehicle's own unit (L, kWh or kg).
 */
import type { VehicleProfile } from '../shared/types';

export const G = 9.80665;
export const AIR_DENSITY_KG_M3 = 1.2;

export type DriveKind = 'ice' | 'hybrid' | 'ev';

export interface PhysicsModel {
  vehicle: VehicleProfile;
  kind: DriveKind;
  diesel: boolean;
  massKg: number;
  /** Mass including rotating inertia, used for m·a terms. */
  inertialMassKg: number;
  crr: number;
  /** Cd·A, m². */
  cdA: number;
  peakPowerW: number;
  /** Wheel <- engine/motor shaft efficiency (gearbox, diffs, tyres' share). */
  drivelineEff: number;
  /** Fuel energy per vehicle unit (J/L, J/kWh, J/kg). */
  energyJPerUnit: number;
  /** ICE only. */
  displacementL: number;
  idleRpm: number;
  /** Engine speed at peak power. */
  ratedRpm: number;
  redlineRpm: number;
  /** Engine rpm per m/s in top gear (or the CVT's cruise ratio). */
  topGearRpmPerMs: number;
  /** Lowest rpm the transmission holds while cruising (anti-lugging). */
  minCruiseRpm: number;
  /** Indicated efficiency of the engine (ICE/hybrid). */
  indicatedEff: number;
  /** Peak motor+inverter efficiency (EV). */
  motorEff: number;
  /** Electrical/accessory load, W (engine-driven for ICE). */
  auxPowerW: number;
  /** Wheel -> battery (and battery -> wheel) efficiency for regen. */
  regenOneWayEff: number;
  regenMaxPowerW: number;
  /** Fuel cut-off works above this speed when lifted off in gear. */
  dfcoMinSpeedMs: number;
  /**
   * Fraction of stopped time `idleFuelRate` applies: 1 for plain engines, ~0.2 for start-stop engines
   * (mostly switched off), 1 for hybrids and EVs, whose `idleFuelRate` is only the accessory load.
   */
  stoppedIdleFraction: number;
  /** Best wheel efficiency of the calibrated model, used to value regen. */
  bestWheelEff: number;
  /** Per-speed calibration factors (sorted by speed). */
  calSpeedsMs: number[];
  calScale: number[];
  /** Fuel use while stopped, units per second (engine idle; battery-fed accessories for hybrids/EVs). */
  idleFuelRate: number;
  /** Fuel to restart the engine when pulling away from a standstill (hybrids, start-stop), vehicle units. */
  restartFuel: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const smoothstep = (lo: number, hi: number, x: number) => {
  const t = clamp((x - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
};

export function driveKindOf(vehicle: VehicleProfile): DriveKind {
  if (vehicle.powertrain === 'electric' || vehicle.powertrain === 'hydrogen' || vehicle.fuel.kind === 'electricity') return 'ev';
  if (vehicle.powertrain === 'hybrid' || vehicle.powertrain === 'plugin-hybrid' || vehicle.powertrain === 'extended-range-ev') return 'hybrid';
  return 'ice';
}

const cache = new WeakMap<VehicleProfile, PhysicsModel>();

/** Builds (and caches per vehicle object) the calibrated physics model. */
export function getPhysicsModel(vehicle: VehicleProfile): PhysicsModel {
  const hit = cache.get(vehicle);
  if (hit) return hit;
  const model = createPhysicsModel(vehicle);
  cache.set(vehicle, model);
  return model;
}

export function createPhysicsModel(vehicle: VehicleProfile): PhysicsModel {
  const kind = driveKindOf(vehicle);
  const diesel = vehicle.fuel.kind === 'diesel' || vehicle.powertrain === 'diesel';
  const sports = vehicle.vehicleClass === 'sports';
  const gears = vehicle.gears ?? (vehicle.transmission === 'manual' ? 6 : vehicle.transmission === 'dct' ? 7 : 8);

  const redlineRpm = diesel ? 4600 : sports ? 7400 : vehicle.forcedInduction ? 6200 : 6600;
  const ratedRpm = redlineRpm * 0.9;
  const idleRpm = diesel ? 750 : 720;

  // Top-gear rpm at 70 mph (31.3 m/s), by transmission.
  let rpmAt70: number;
  switch (vehicle.transmission) {
    case 'manual':
      rpmAt70 = sports ? 2900 : gears >= 6 ? 2400 : 2900;
      break;
    case 'dct':
      rpmAt70 = 2100;
      break;
    case 'cvt':
      rpmAt70 = 1900;
      break;
    case 'single-speed':
      rpmAt70 = 9000;
      break;
    default:
      rpmAt70 = gears >= 8 ? 1700 : gears >= 6 ? 2000 : 2300;
  }
  if (diesel) rpmAt70 *= 0.85;
  const topGearRpmPerMs = rpmAt70 / 31.29;
  const minCruiseRpm =
    vehicle.transmission === 'manual'
      ? Math.max(1300, (vehicle.efficientRpm?.min ?? 1600) * 0.8)
      : vehicle.transmission === 'cvt'
        ? 1150
        : 1250;

  const drivelineEff =
    kind === 'ev'
      ? 0.97
      : vehicle.transmission === 'manual'
        ? 0.94
        : vehicle.transmission === 'dct'
          ? 0.93
          : vehicle.transmission === 'cvt'
            ? 0.88
            : 0.91;

  const specificPower = diesel ? 55 : vehicle.forcedInduction ? 85 : kind === 'hybrid' ? 45 : 62; // kW per litre
  const displacementL = vehicle.epa?.displacementL ?? clamp(vehicle.peakPowerKw / specificPower, 1.0, 6.5);

  const massKg = vehicle.massKg;
  const inertialMassKg = massKg * (kind === 'ev' ? 1.03 : vehicle.transmission === 'manual' ? 1.06 : 1.05);
  const peakPowerW = vehicle.peakPowerKw * 1000;

  const model: PhysicsModel = {
    vehicle,
    kind,
    diesel,
    massKg,
    inertialMassKg,
    crr: vehicle.rollingResistance,
    cdA: vehicle.dragCoefficient * vehicle.frontalAreaM2,
    peakPowerW,
    drivelineEff,
    energyJPerUnit: vehicle.fuel.energyMjPerUnit * 1e6,
    displacementL,
    idleRpm,
    ratedRpm,
    redlineRpm,
    topGearRpmPerMs,
    minCruiseRpm,
    indicatedEff: diesel ? 0.44 : kind === 'hybrid' ? 0.4 : 0.38,
    motorEff: kind === 'ev' ? clamp(vehicle.drivetrainEfficiency, 0.6, 0.95) : 0.9,
    auxPowerW: kind === 'ev' ? 300 : 450,
    regenOneWayEff: kind === 'ev' ? 0.85 : 0.8,
    regenMaxPowerW: kind === 'ev' ? Math.min(peakPowerW * 0.6, 150_000) : kind === 'hybrid' ? Math.min(peakPowerW * 0.4, 40_000) : 0,
    dfcoMinSpeedMs: 5,
    stoppedIdleFraction: kind === 'ice' && vehicle.startStop ? 0.2 : 1,
    bestWheelEff: 0.3,
    calSpeedsMs: [],
    calScale: [],
    idleFuelRate: 0,
    restartFuel: 0,
  };

  // Match the vehicle's stated best wheel efficiency (ICE/hybrid) before per-speed calibration.
  if (kind !== 'ev') {
    const best = bestRawWheelEfficiency(model);
    if (best > 0 && vehicle.drivetrainEfficiency > 0.1) {
      model.indicatedEff = clamp(model.indicatedEff * (vehicle.drivetrainEfficiency / best), 0.25, 0.5);
    }
  }

  // Per-speed calibration against the steady-speed consumption curve.
  const curve = [...vehicle.constantSpeedConsumption].filter((p) => p.speedKmh > 0 && p.per100km > 0).sort((a, b) => a.speedKmh - b.speedKmh);
  for (const p of curve) {
    const v = p.speedKmh / 3.6;
    const target = (p.per100km / 100_000) * v * model.energyJPerUnit; // W of fuel energy
    const raw = rawFuelPowerW(model, wheelPowerW(model, v, 0, 0), v, cruiseRpm(model, v));
    if (raw > 0) {
      model.calSpeedsMs.push(v);
      model.calScale.push(clamp(target / raw, 0.3, 3.5));
    }
  }
  if (model.calSpeedsMs.length === 0) {
    model.calSpeedsMs.push(20);
    model.calScale.push(1);
  }

  model.idleFuelRate = rawIdleFuelPowerW(model) / model.energyJPerUnit;
  // Restart on pull-away: a hybrid spins its engine up with the motor (~12 kJ of fuel ≈ 0.4 mL of gasoline);
  // a start-stop engine burns about a second of idle fuel restarting. Plain engines idle through the stop.
  model.restartFuel = kind === 'hybrid' ? 12_000 / model.energyJPerUnit : kind === 'ice' && vehicle.startStop ? model.idleFuelRate : 0;
  // Best calibrated wheel efficiency near the sweet spot, used to value regen as saved fuel.
  const vSweet = ((vehicle.sweetSpotSpeedMs?.min ?? 0) + (vehicle.sweetSpotSpeedMs?.max ?? 0)) / 2 || 22;
  const pw = wheelPowerW(model, vSweet, 0, 0.6);
  model.bestWheelEff = clamp(pw / (fuelPowerW(model, pw, vSweet, accelRpm(model, vSweet, 2500)) || 1), 0.1, 0.9);
  return model;
}

// ---------------------------------------------------------------------------
// Forces & power
// ---------------------------------------------------------------------------

/** Road-load force (N) at speed v (m/s) on `grade` (rise/run, 0.05 = 5 %) while accelerating at `a`. */
export function roadLoadN(m: PhysicsModel, v: number, grade: number, a = 0): number {
  const inv = 1 / Math.sqrt(1 + grade * grade);
  const cos = inv;
  const sin = grade * inv;
  return m.massKg * G * m.crr * cos + 0.5 * AIR_DENSITY_KG_M3 * m.cdA * v * v + m.massKg * G * sin + m.inertialMassKg * a;
}

/** Power needed at the wheels, W. Negative when the car must shed energy beyond road load. */
export function wheelPowerW(m: PhysicsModel, v: number, grade: number, a = 0): number {
  return roadLoadN(m, v, grade, a) * v;
}

// ---------------------------------------------------------------------------
// Engine speed
// ---------------------------------------------------------------------------

/** Engine rpm while cruising at v (highest sensible gear / CVT cruise ratio). */
export function cruiseRpm(m: PhysicsModel, v: number): number {
  if (m.kind === 'ev') return 0;
  return clamp(Math.max(m.minCruiseRpm, v * m.topGearRpmPerMs), m.idleRpm, m.redlineRpm);
}

/** Upshift (or CVT hold) rpm for a target acceleration (m/s²). */
export function shiftRpmForAccel(m: PhysicsModel, accelMs2: number): number {
  if (m.kind === 'ev') return 0;
  const effMax = m.vehicle.efficientRpm?.max ?? (m.diesel ? 2000 : 2500);
  const t = clamp((accelMs2 - 1.2) / 2.4, 0, 1);
  return Math.round((effMax + (m.redlineRpm * 0.85 - effMax) * t) / 100) * 100;
}

/** Average engine rpm while accelerating with upshifts at `shiftRpm`. */
export function accelRpm(m: PhysicsModel, v: number, shiftRpm: number): number {
  if (m.kind === 'ev') return 0;
  return clamp(Math.max(cruiseRpm(m, v), shiftRpm * 0.82), m.idleRpm, m.redlineRpm);
}

/** Maximum power the engine can make at an rpm (simple torque-curve shape). */
export function availableEnginePowerW(m: PhysicsModel, rpm: number): number {
  const x = rpm / m.ratedRpm;
  const shape = m.vehicle.forcedInduction ? Math.min(1, 1.3 * x) : Math.min(1, x * (1.15 - 0.15 * x));
  return m.peakPowerW * clamp(shape, 0.08, 1);
}

function frictionPowerW(m: PhysicsModel, rpm: number): number {
  const k = rpm / 1000;
  const fmepPa = (0.97 + 0.15 * k + 0.05 * k * k) * 1e5 * (m.diesel ? 1.15 : 1);
  return (fmepPa * (m.displacementL / 1000) * rpm) / 120;
}

function pumpingPowerW(m: PhysicsModel, rpm: number, load: number): number {
  const pmepBar = (m.diesel ? 0.15 : m.kind === 'hybrid' ? 0.45 : 0.9) * (1 - clamp(load, 0, 1));
  return (pmepBar * 1e5 * (m.displacementL / 1000) * rpm) / 120;
}

/**
 * Brake thermal efficiency of the (uncalibrated) engine map at a load
 * fraction (0..1 of the power available at that rpm) and rpm. Exposed for
 * tests and the coach text: poor at low load, best ~60-85 % load at low-mid
 * rpm, dipping again at full load (enrichment) and at high rpm (friction).
 */
export function engineEfficiency(m: PhysicsModel, loadFraction: number, rpm: number): number {
  const pe = availableEnginePowerW(m, rpm) * clamp(loadFraction, 0, 1.2);
  if (pe <= 0) return 0;
  const fuel = (pe + frictionPowerW(m, rpm) + pumpingPowerW(m, rpm, loadFraction)) / (m.indicatedEff * enrichment(loadFraction));
  return pe / fuel;
}

function enrichment(load: number): number {
  return load > 0.85 ? 1 - 0.8 * (Math.min(load, 1.1) - 0.85) : 1;
}

// ---------------------------------------------------------------------------
// Fuel / energy
// ---------------------------------------------------------------------------

/** Fuel power (W) to run the accessories from a hybrid's battery: recharged later by the engine near its best point. */
function hybridBatteryAuxW(m: PhysicsModel): number {
  return m.auxPowerW / (m.indicatedEff * 0.82 * m.regenOneWayEff);
}

function rawIdleFuelPowerW(m: PhysicsModel): number {
  if (m.kind === 'ev') return m.auxPowerW;
  if (m.kind === 'hybrid') return hybridBatteryAuxW(m);
  const rpm = m.idleRpm;
  return (m.auxPowerW + frictionPowerW(m, rpm) + pumpingPowerW(m, rpm, 0)) / m.indicatedEff;
}

/** Uncalibrated fuel power (W of fuel energy) for a wheel-power demand. Negative = regen credit. */
function rawFuelPowerW(m: PhysicsModel, pw: number, v: number, rpm: number): number {
  if (m.kind === 'ev') {
    if (pw <= 0) {
      // One-pedal / blended regen handles up to ~2.2 m/s^2; harder stops blend friction brakes.
      const maxRegenW = Math.min(m.regenMaxPowerW, m.inertialMassKg * 2.2 * Math.max(v, 0.5));
      const regen = Math.min(-pw, maxRegenW) * m.regenOneWayEff * smoothstep(1.5, 4, v);
      return m.auxPowerW - regen;
    }
    const load = pw / m.peakPowerW;
    // Motor + inverter: ~peak efficiency above ~12 % load, falling off below it.
    const eff = m.motorEff * (0.8 + 0.2 * smoothstep(0, 0.12, load)) * (load > 0.7 ? 0.97 : 1);
    return pw / (eff * m.drivelineEff) + m.auxPowerW;
  }

  if (m.kind === 'hybrid') {
    if (pw <= 0) {
      // Hybrids blend friction pads beyond ~1.5 m/s^2 of regenerative deceleration.
      const maxRegenW = Math.min(m.regenMaxPowerW, m.inertialMassKg * 1.5 * Math.max(v, 0.5));
      const regen = Math.min(-pw, maxRegenW) * m.regenOneWayEff * smoothstep(2, 5, v);
      // Battery energy later replaces engine output: value it at the engine's good-point efficiency.
      // The engine is off, so the accessories run from the battery meanwhile.
      return hybridBatteryAuxW(m) - (regen * m.regenOneWayEff) / Math.max(0.2, m.bestWheelEff);
    }
    const pe = pw / m.drivelineEff + m.auxPowerW;
    const bestEff = (m.indicatedEff * 0.82) / 1; // engine held near its efficient island
    // Low demand: engine cycles on/off and charges the battery, which costs conversion losses.
    const lowLoad = 0.55 + 0.45 * smoothstep(0, 0.25 * m.peakPowerW, pe);
    const highLoad = pe > 0.75 * m.peakPowerW ? 0.92 : 1;
    return pe / (bestEff * lowLoad * highLoad);
  }

  // ICE
  if (pw <= 0) {
    if (v > m.dfcoMinSpeedMs) return 0; // deceleration fuel cut-off
    return rawIdleFuelPowerW(m);
  }
  const pe = pw / m.drivelineEff + m.auxPowerW;
  // The transmission downshifts if the requested power isn't available at this rpm.
  let r = Math.max(rpm, m.idleRpm);
  let avail = availableEnginePowerW(m, r);
  if (pe > 0.92 * avail) {
    const needed = Math.min(m.redlineRpm, r * 1.6);
    for (let k = 0; k < 6 && pe > 0.92 * avail && r < needed; k++) {
      r = Math.min(m.redlineRpm, r * 1.15);
      avail = availableEnginePowerW(m, r);
    }
  }
  const load = clamp(pe / avail, 0, 1.1);
  return (pe + frictionPowerW(m, r) + pumpingPowerW(m, r, load)) / (m.indicatedEff * enrichment(load));
}

function bestRawWheelEfficiency(m: PhysicsModel): number {
  let best = 0;
  for (const rpm of [1500, 2000, 2500, 3000]) {
    for (const load of [0.5, 0.65, 0.8]) {
      const pe = availableEnginePowerW(m, rpm) * load;
      const pw = (pe - m.auxPowerW) * m.drivelineEff;
      if (pw <= 0) continue;
      const fuel = m.kind === 'hybrid' ? rawFuelPowerW(m, pw, 25, rpm) : (pe + frictionPowerW(m, rpm) + pumpingPowerW(m, rpm, load)) / (m.indicatedEff * enrichment(load));
      best = Math.max(best, pw / fuel);
    }
  }
  return best;
}

/** Calibration factor at speed v (linear interpolation, flat beyond the ends). */
export function calibrationScale(m: PhysicsModel, v: number): number {
  const xs = m.calSpeedsMs;
  const ys = m.calScale;
  if (v <= xs[0]) return ys[0];
  const n = xs.length - 1;
  if (v >= xs[n]) return ys[n];
  let i = 0;
  while (i < n && xs[i + 1] < v) i++;
  const t = (v - xs[i]) / (xs[i + 1] - xs[i]);
  return ys[i] + (ys[i + 1] - ys[i]) * t;
}

/** Calibrated fuel power, W of fuel energy (negative = regen credit for hybrids/EVs). */
export function fuelPowerW(m: PhysicsModel, pw: number, v: number, rpm: number): number {
  const raw = rawFuelPowerW(m, pw, v, rpm);
  if (raw <= 0) return raw; // regen credits and fuel cut-off are not scaled
  if (m.kind !== 'ev' && pw <= 0) return raw; // engine idle / battery-fed accessories: not on the cruise curve
  return raw * calibrationScale(m, v);
}

/**
 * Fuel use rate in the vehicle's unit per second (L/s, kWh/s, kg/s) at speed
 * v, acceleration a and grade. Negative values are regenerated energy credits.
 * `rpm` defaults to the cruise rpm (pass accelRpm(...) while accelerating).
 */
export function fuelRate(m: PhysicsModel, v: number, a: number, grade: number, rpm?: number): number {
  if (v < 0.05 && Math.abs(a) < 1e-6) return m.idleFuelRate * m.stoppedIdleFraction;
  const pw = wheelPowerW(m, v, grade, a);
  return fuelPowerW(m, pw, v, rpm ?? cruiseRpm(m, v)) / m.energyJPerUnit;
}

/** Fuel used while stopped for `seconds` (engine idle; start-stop mostly off; hybrids/EVs: accessories only). */
export function stoppedFuel(m: PhysicsModel, seconds: number): number {
  return m.idleFuelRate * m.stoppedIdleFraction * seconds;
}

export interface StepResult {
  /** Fuel in vehicle units (negative = net regen credit). */
  fuel: number;
  /** Time taken, s. */
  dt: number;
  /** Average wheel power, W. */
  wheelPowerW: number;
}

/**
 * Fuel and time to cover `ds` meters while speed changes linearly-in-v² from
 * v0 to v1 (constant acceleration) on `grade`.
 */
export function stepFuel(m: PhysicsModel, v0: number, v1: number, ds: number, grade: number, rpm?: number): StepResult {
  const vavg = (v0 + v1) / 2;
  if (ds <= 0 || vavg < 0.05) return { fuel: 0, dt: 0, wheelPowerW: 0 };
  const dt = ds / vavg;
  const a = (v1 * v1 - v0 * v0) / (2 * ds);
  const pw = wheelPowerW(m, vavg, grade, a);
  let fuel = (fuelPowerW(m, pw, vavg, rpm ?? cruiseRpm(m, vavg)) / m.energyJPerUnit) * dt;
  // Pulling away from a standstill: hybrids and start-stop engines restart.
  if (v0 < 0.3 && v1 > v0) fuel += m.restartFuel;
  return { fuel, dt, wheelPowerW: pw };
}

/** Steady-speed consumption per 100 km (L, kWh or kg) at `speedKmh` on `grade`. */
export function steadyConsumptionPer100km(m: PhysicsModel, speedKmh: number, grade = 0): number {
  const v = speedKmh / 3.6;
  if (!(v > 0)) return Number.POSITIVE_INFINITY;
  return (fuelRate(m, v, 0, grade) * 100_000) / v;
}

// ---------------------------------------------------------------------------
// Coasting & acceleration limits
// ---------------------------------------------------------------------------

/**
 * Deceleration (m/s², positive = slowing) when the driver lifts off completely:
 * ICE stays in gear (fuel cut-off, engine braking), hybrids add their mild
 * lift-off regen, EVs glide at zero power. Negative on descents steep enough
 * to speed the car up.
 */
export function coastDecelMs2(m: PhysicsModel, v: number, grade: number): number {
  let f = roadLoadN(m, v, grade, 0);
  if (m.kind === 'ice' && v > 0.5) {
    const rpm = cruiseRpm(m, v);
    const engineBrakeW = frictionPowerW(m, rpm) + pumpingPowerW(m, rpm, 0);
    // Torque converters unlock / clutch goes in at crawling speeds.
    f += (engineBrakeW / m.drivelineEff / Math.max(v, 3)) * smoothstep(3, 7, v);
  } else if (m.kind === 'hybrid') {
    f += m.massKg * 0.22 * smoothstep(3, 8, v);
  }
  return f / m.inertialMassKg;
}

/**
 * Distance (m) needed to coast from v1 down to v2 (m/s) on a constant grade.
 * Returns 0 when v2 >= v1 and Infinity when coasting can't shed the speed.
 */
export function coastDistanceM(m: PhysicsModel, v1: number, v2: number, grade = 0): number {
  if (v2 >= v1) return 0;
  const lo = Math.max(0, v2);
  const steps = Math.max(4, Math.ceil((v1 - lo) / 0.25));
  const dv = (v1 - lo) / steps;
  let s = 0;
  for (let k = 0; k < steps; k++) {
    const v = v1 - (k + 0.5) * dv;
    const d = coastDecelMs2(m, v, grade);
    if (d <= 1e-3) return Infinity;
    s += (v * dv) / d;
  }
  return s;
}

/** Speed (m/s) after coasting `distanceM` from v0 on a constant grade. */
export function coastSpeedAfter(m: PhysicsModel, v0: number, distanceM: number, grade = 0): number {
  if (!(distanceM > 0)) return v0;
  let v = v0;
  let left = Math.min(distanceM, 500_000); // bounded: no infinite loop on Infinity
  const ds = 5;
  while (left > 0) {
    const step = Math.min(ds, left);
    const d = coastDecelMs2(m, Math.max(v, 0.1), grade);
    const v2 = v * v - 2 * d * step;
    if (v2 <= 0) return 0;
    v = Math.sqrt(v2);
    left -= step;
  }
  return v;
}

/** Maximum acceleration (m/s²) the car can make at v on a grade (power & traction limited). */
export function maxAccelMs2(m: PhysicsModel, v: number, grade = 0): number {
  const vEff = Math.max(v, m.kind === 'ev' ? 6 : 4);
  const tractive = (m.peakPowerW * m.drivelineEff * (m.kind === 'ev' ? 0.97 : 0.9)) / vEff;
  const driven = m.vehicle.drivetrain === 'awd' || m.vehicle.drivetrain === '4wd' ? 0.95 : m.vehicle.drivetrain === 'rwd' ? 0.55 : 0.6;
  const traction = 0.9 * G * driven * m.massKg;
  const f = Math.min(tractive, traction) - roadLoadN(m, v, grade, 0);
  return f / m.inertialMassKg;
}
