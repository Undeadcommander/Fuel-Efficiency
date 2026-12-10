/**
 * Vehicle energy model. WORKSTREAM A.
 *
 * Fuel power follows a Willans line, the standard engineering model of an
 * engine (or electric drive) at part load:
 *
 *     fuelPower = baseKw * w(speed, rpm) + wheelPower / marginalEff
 *
 * - `baseKw` is the fuel burned to keep the engine turning at idle (friction,
 *   pumping, accessories). It grows with rpm, so `w` is (rpm / idleRpm)^1.1.
 *   Hybrids switch the engine off at low speed (w < 1); EVs and fuel-cell cars
 *   have a constant accessory draw (w = 1).
 * - `marginalEff` is how much extra wheel energy each extra unit of fuel buys.
 *
 * Both are calibrated per car so that the model reproduces its EPA highway
 * rating (exactly) and its EPA city rating (as closely as plausible values allow).
 */
import type { FuelKind, Powertrain, TransmissionKind } from '../../shared/types';
import { kwhPerUnit, per100kmToRating, ratingToPer100km } from './fuels';

export const AIR_DENSITY = 1.2; // kg/m^3, ~20 C at sea level
export const GRAVITY = 9.81;
const FRICTION_EXP = 1.1;

export type ModelKind = 'ice' | 'hybrid' | 'ev' | 'fuelcell';

/** Everything about a car's energy use except the two calibrated numbers. */
export interface EnergyShape {
  kind: ModelKind;
  fuelKind: FuelKind;
  massKg: number;
  cdA: number;
  crr: number;
  peakPowerKw: number;
  /** ICE/hybrid: engine rpm per km/h in top gear (0 for single-speed EVs). */
  rpmPerKmh: number;
  /** Lowest rpm the transmission holds while driving. */
  rpmFloor: number;
  idleRpm: number;
  /** Fraction of braking energy that comes back as useful wheel energy later. */
  regenFraction: number;
  /** Fraction of idle time the engine is off (start-stop, hybrids). */
  idleOffFraction: number;
  /** Hybrids: wheel power (kW) the electric side covers alone at low speed. */
  evPowerKw: number;
  /** Hybrids: below this steady speed (km/h) the engine is mostly off. */
  evCruiseKmh: number;
  /** Lift-off deceleration from engine braking / regen on top of road load, m/s^2. */
  liftOffDecelMs2: number;
  /** Turbo/supercharged engines: share of peak power where boost (and its extra fuel) starts. */
  boostLoad?: number;
}

export interface EnergyModel extends EnergyShape {
  /** ICE: fuel power at idle; EV/fuel cell: accessory draw. kW of fuel energy. */
  baseKw: number;
  marginalEff: number;
}

export interface ShapeInput {
  powertrain: Powertrain;
  fuelKind: FuelKind;
  transmission: TransmissionKind;
  gears?: number;
  massKg: number;
  cdA: number;
  crr: number;
  peakPowerKw: number;
  startStop: boolean;
  mildHybrid?: boolean;
  sporty?: boolean;
  forcedInduction?: boolean;
  displacementL?: number;
  /** PHEV/hybrid electric motor power, kW (sum). */
  motorKw?: number;
}

export function modelKindFor(powertrain: Powertrain): ModelKind {
  if (powertrain === 'electric') return 'ev';
  if (powertrain === 'hydrogen') return 'fuelcell';
  // An extended-range EV on its range extender is a series hybrid, and EPA rates it like a plug-in hybrid.
  if (powertrain === 'hybrid' || powertrain === 'plugin-hybrid' || powertrain === 'extended-range-ev') return 'hybrid';
  return 'ice';
}

/** Top-gear engine speed per km/h for a transmission (typical gearing). */
export function topGearRpmPerKmh(transmission: TransmissionKind, gears: number | undefined, sporty = false): number {
  let r: number;
  switch (transmission) {
    case 'single-speed':
      return 0;
    case 'cvt':
      r = 16;
      break;
    case 'manual':
      r = gears === undefined ? 23 : gears >= 7 ? 20 : gears === 6 ? 22 : gears === 5 ? 25 : gears === 4 ? 29 : 33;
      break;
    case 'dct':
    case 'automatic':
      r =
        gears === undefined
          ? 19
          : gears >= 9
            ? 15
            : gears === 8
              ? 16
              : gears === 7
                ? 17
                : gears === 6
                  ? 19
                  : gears === 5
                    ? 22
                    : gears === 4
                      ? 26
                      : 30;
      break;
  }
  return sporty ? r * 1.15 : r;
}

export function buildShape(input: ShapeInput): EnergyShape {
  const kind = modelKindFor(input.powertrain);
  const diesel = input.fuelKind === 'diesel';
  const bigEngine = (input.displacementL ?? 0) >= 5;
  let rpmPerKmh = topGearRpmPerKmh(input.transmission, input.gears, input.sporty);
  if (diesel) rpmPerKmh *= 0.85;
  if (bigEngine) rpmPerKmh *= 0.9;
  if (kind === 'hybrid' && input.transmission === 'cvt') rpmPerKmh = 18;

  const rpmFloorByTrans: Record<TransmissionKind, number> = {
    automatic: 1250,
    dct: 1300,
    cvt: 1150,
    manual: 1500,
    'single-speed': 0,
  };
  const phev = input.powertrain === 'plugin-hybrid' || input.powertrain === 'extended-range-ev';
  const base: EnergyShape = {
    kind,
    fuelKind: input.fuelKind,
    massKg: input.massKg,
    cdA: input.cdA,
    crr: input.crr,
    peakPowerKw: input.peakPowerKw,
    rpmPerKmh,
    rpmFloor: rpmFloorByTrans[input.transmission] - (diesel ? 150 : 0),
    idleRpm: kind === 'hybrid' ? 1000 : diesel ? 750 : bigEngine ? 650 : 700,
    regenFraction: 0,
    idleOffFraction: input.startStop ? 0.75 : 0,
    evPowerKw: 0,
    evCruiseKmh: 0,
    liftOffDecelMs2: 0.35,
    boostLoad: input.forcedInduction && kind === 'ice' && !diesel ? 0.4 : undefined,
  };
  if (input.mildHybrid) {
    base.regenFraction = 0.15;
    base.idleOffFraction = 0.85;
  }
  switch (kind) {
    case 'hybrid':
      return {
        ...base,
        regenFraction: phev ? 0.6 : 0.55,
        idleOffFraction: 0.95,
        evPowerKw: phev ? Math.max(25, (input.motorKw ?? 60) * 0.5) : 12,
        evCruiseKmh: phev ? 45 : 35,
        liftOffDecelMs2: 0.5,
      };
    case 'ev':
      return { ...base, rpmPerKmh: 0, rpmFloor: 0, idleRpm: 0, regenFraction: 0.68, idleOffFraction: 0, liftOffDecelMs2: 1.0 };
    case 'fuelcell':
      return { ...base, rpmPerKmh: 0, rpmFloor: 0, idleRpm: 0, regenFraction: 0.6, idleOffFraction: 0, liftOffDecelMs2: 0.7 };
    default:
      return base;
  }
}

// ---------------------------------------------------------------------------
// Physics
// ---------------------------------------------------------------------------

/** Road-load force at speed `v` (m/s) on a grade (rise/run), N. */
export function roadLoadN(s: Pick<EnergyShape, 'massKg' | 'cdA' | 'crr'>, v: number, grade = 0): number {
  const theta = Math.atan(grade);
  return 0.5 * AIR_DENSITY * s.cdA * v * v + s.crr * s.massKg * GRAVITY * Math.cos(theta) + s.massKg * GRAVITY * Math.sin(theta);
}

/** Share of road load that is aerodynamic drag at speed `v`. */
export function aeroShare(s: Pick<EnergyShape, 'massKg' | 'cdA' | 'crr'>, v: number): number {
  const aero = 0.5 * AIR_DENSITY * s.cdA * v * v;
  return aero / (aero + s.crr * s.massKg * GRAVITY);
}

/** Engine speed while cruising steadily at `v` m/s. */
export function cruiseRpm(s: EnergyShape, v: number): number {
  return Math.max(s.rpmFloor, s.rpmPerKmh * v * 3.6);
}

/** Hybrids: share of time the engine runs while cruising steadily at `kmh`. */
export function hybridEngineOn(s: EnergyShape, kmh: number): number {
  return Math.min(1, Math.max(0.25, (kmh - s.evCruiseKmh) / 45));
}

/** Base-loss weight while cruising steadily at `v` m/s. */
export function cruiseBaseWeight(s: EnergyShape, v: number): number {
  if (s.kind === 'ev' || s.kind === 'fuelcell') return 1;
  const rpm = cruiseRpm(s, v);
  if (s.kind === 'hybrid') {
    return hybridEngineOn(s, v * 3.6) * Math.pow(Math.max(1000, rpm) / s.idleRpm, FRICTION_EXP);
  }
  return Math.pow(rpm / s.idleRpm, FRICTION_EXP);
}

/**
 * Hybrids at low speed run the engine in bursts and drive on stored energy in
 * between; the battery round trip costs ~22% of that energy.
 */
export function hybridPathFactor(s: EnergyShape, v: number): number {
  return s.kind === 'hybrid' ? 1 + 0.28 * (1 - hybridEngineOn(s, v * 3.6)) : 1;
}

/** Fuel energy per 100 km (kWh) at a steady speed, plus the wheel/base split. */
function steadyTerms(s: EnergyShape, v: number) {
  const wheelKw = ((roadLoadN(s, v) * v) / 1000) * hybridPathFactor(s, v);
  const baseWeight = cruiseBaseWeight(s, v);
  const hoursPer100km = 100 / (v * 3.6);
  return { wheelKw, baseWeight, hoursPer100km };
}

/** Steady-speed consumption in the fuel's unit per 100 km. */
export function steadyPer100km(m: EnergyModel, v: number): number {
  const { wheelKw, baseWeight, hoursPer100km } = steadyTerms(m, v);
  const fuelKw = m.baseKw * baseWeight + Math.max(0, wheelKw) / m.marginalEff;
  return (fuelKw * hoursPer100km) / kwhPerUnit(m.fuelKind);
}

// ---------------------------------------------------------------------------
// Drive cycles
// ---------------------------------------------------------------------------

/** A repeating "drive to the next stop" pattern. */
export interface CycleSpec {
  /** Distance between stops (or slow-downs), m. */
  tripM: number;
  cruiseMs: number;
  /** Requested acceleration, m/s^2 (capped by what the car can do). */
  accelMs2: number;
  /** ICE: average engine rpm while accelerating. */
  accelRpm: number;
  /** 0..1: share of the speed shed by lifting off early (coasting) before braking. */
  coastFraction: number;
  brakeMs2: number;
  idleS: number;
  /** Share of trips that end in a full stop (anticipation turns the rest into slow-downs). */
  stopFraction: number;
  /** Speed (fraction of cruise) a slow-down bottoms out at. */
  rollingFraction: number;
}

/** Linear pieces of a cycle's fuel use: fuel kWh = baseKw * baseSeconds/3600 + wheelKwh / marginalEff. */
export interface CycleTerms {
  baseSeconds: number;
  wheelKwh: number;
  distanceM: number;
  timeS: number;
  /** Braking energy turned into heat, kWh (for coaching). */
  brakeLossKwh: number;
}

const DT = 0.2;

/** Max acceleration the car can deliver at speed `v` (traction + power), m/s^2. */
export function accelCapability(s: EnergyShape, v: number, drivenTraction = 0.55): number {
  const traction = drivenTraction * 0.95 * GRAVITY;
  // ICE engines rarely sit at peak power through a run (shift gaps, rpm below peak).
  const powerFrac = s.kind === 'ev' || s.kind === 'fuelcell' ? 0.92 : s.kind === 'hybrid' ? 0.8 : 0.72;
  const powerLimited = (s.peakPowerKw * 1000 * powerFrac) / (s.massKg * Math.max(v, 1));
  return Math.max(0.3, Math.min(traction, powerLimited) - roadLoadN(s, v) / s.massKg);
}

/**
 * Friction + pumping weight at an engine speed. Friction rises faster than rpm
 * (friction mean effective pressure grows with piston speed), so revving past
 * ~2,000 rpm costs disproportionately.
 */
export function engineFrictionWeight(s: EnergyShape, rpm: number): number {
  const r = Math.max(rpm, s.idleRpm);
  const high = Math.max(0, r - 2000) / 2000;
  return Math.pow(r / s.idleRpm, FRICTION_EXP) * (1 + 0.5 * high * high);
}

function accelBaseWeight(s: EnergyShape, accelRpm: number, wheelKw: number): number {
  if (s.kind === 'ev' || s.kind === 'fuelcell') return 1;
  if (s.kind === 'hybrid') {
    if (wheelKw <= s.evPowerKw) return 0.12;
    return engineFrictionWeight(s, Math.max(1200, accelRpm));
  }
  return engineFrictionWeight(s, accelRpm);
}

/** Extra fuel per unit wheel energy at very high load (enrichment, high-rpm pumping). */
function loadPenalty(s: EnergyShape, wheelKw: number): number {
  if (s.kind === 'ev' || s.kind === 'fuelcell') return 1 + 0.06 * Math.min(1, wheelKw / s.peakPowerKw);
  const load = wheelKw / (s.peakPowerKw * 0.92);
  let penalty = 1;
  // Power enrichment near full throttle.
  if (load > 0.55) penalty += 0.6 * (load - 0.55);
  // Under boost: retarded spark and richer mixture to protect against knock.
  if (s.boostLoad !== undefined && load > s.boostLoad) penalty += 0.25 * (load - s.boostLoad);
  return penalty;
}

/** Simulate one cycle pattern repeated over `distanceM` and return its linear terms. */
export function cycleTerms(s: EnergyShape, c: CycleSpec, drivenTraction = 0.55): CycleTerms {
  const ev = s.kind === 'ev' || s.kind === 'fuelcell';
  const hybrid = s.kind === 'hybrid';
  const regenAt = (decel: number) => s.regenFraction * Math.min(1, Math.max(0.4, 1 - (decel - 1.5) / 3));

  const runTrip = (startV: number, endV: number, idleS: number) => {
    let base = 0; // seconds of base weight
    let wheelJ = 0; // positive wheel energy (penalty-weighted) minus regen credit
    let brakeJ = 0;
    let d = 0;
    let t = 0;
    const vc = c.cruiseMs;

    // 1) accelerate startV -> vc
    let v = startV;
    // Bounded: a corrupted profile (mass <= 0, zero power) must never hang the page.
    for (let guard = 0; v < vc - 1e-6 && guard < 200_000; guard++) {
      const a = Math.max(0.05, Math.min(c.accelMs2, accelCapability(s, v, drivenTraction)) || 0.05);
      const vNext = Math.min(vc, v + a * DT);
      const vMid = (v + vNext) / 2;
      const dt = (vNext - v) / a;
      const wheelKw = ((s.massKg * a + roadLoadN(s, vMid)) * vMid) / 1000;
      base += accelBaseWeight(s, c.accelRpm, wheelKw) * dt;
      // Hybrids launching on electric power pay the battery round trip.
      const path = hybrid && wheelKw <= s.evPowerKw ? 1.28 : 1;
      wheelJ += wheelKw * 1000 * dt * loadPenalty(s, wheelKw) * path;
      d += vMid * dt;
      t += dt;
      v = vNext;
    }

    // 2) decelerate vc -> endV: coast first, then brake.
    const vBrake = Math.max(endV, vc * (1 - c.coastFraction));
    let coastD = 0;
    let coastT = 0;
    let coastBase = 0;
    let coastWheelJ = 0;
    v = vc;
    for (let guard = 0; v > vBrake + 1e-6 && guard < 200_000; guard++) {
      const road = roadLoadN(s, v) / s.massKg;
      const decel = Math.max(0.05, road + s.liftOffDecelMs2 || 0.05);
      const vNext = Math.max(vBrake, v - decel * DT);
      const vMid = (v + vNext) / 2;
      const dt = (v - vNext) / decel;
      // Energy taken by engine braking / regen (beyond road load) over this step.
      const liftJ = s.massKg * s.liftOffDecelMs2 * vMid * dt;
      if (s.regenFraction > 0) coastWheelJ -= liftJ * regenAt(s.liftOffDecelMs2);
      coastBase += (ev ? 1 : hybrid ? 0 : 0.15) * dt; // ICE: fuel cut in gear
      coastD += vMid * dt;
      coastT += dt;
      v = vNext;
    }
    // Brake vBrake -> endV
    const brakeT = (vBrake - endV) / c.brakeMs2;
    const brakeD = ((vBrake + endV) / 2) * brakeT;
    const roadDuringBrake = roadLoadN(s, (vBrake + endV) / 2) * brakeD;
    const brakeEnergy = Math.max(0, 0.5 * s.massKg * (vBrake * vBrake - endV * endV) - roadDuringBrake);
    const recovered = brakeEnergy * regenAt(c.brakeMs2);
    brakeJ += brakeEnergy - recovered;
    coastWheelJ -= recovered;
    coastBase += (ev ? 1 : hybrid ? 0 : 0.4) * brakeT;

    // 3) cruise whatever distance is left
    const cruiseD = Math.max(0, c.tripM - d - coastD - brakeD);
    const cruiseT = cruiseD / vc;
    const st = steadyTerms(s, vc);
    base += st.baseWeight * cruiseT;
    wheelJ += Math.max(0, st.wheelKw) * 1000 * cruiseT;

    // 4) idle
    const idleWeight = ev ? 1 : 1 - s.idleOffFraction;
    base += idleWeight * idleS;

    base += coastBase;
    wheelJ += coastWheelJ;
    d += coastD + brakeD + cruiseD;
    t += coastT + brakeT + cruiseT + idleS;
    return { base, wheelJ, brakeJ, d, t };
  };

  const stop = runTrip(0, 0, c.idleS);
  const rolling = c.stopFraction < 1 ? runTrip(c.cruiseMs * c.rollingFraction, c.cruiseMs * c.rollingFraction, 0) : stop;
  const f = c.stopFraction;
  const mix = (a: number, b: number) => a * f + b * (1 - f);
  return {
    baseSeconds: mix(stop.base, rolling.base),
    wheelKwh: Math.max(0, mix(stop.wheelJ, rolling.wheelJ)) / 3.6e6,
    distanceM: mix(stop.d, rolling.d),
    timeS: mix(stop.t, rolling.t),
    brakeLossKwh: mix(stop.brakeJ, rolling.brakeJ) / 3.6e6,
  };
}

/** Consumption per 100 km (fuel unit) for a cycle. */
export function cyclePer100km(m: EnergyModel, terms: CycleTerms): number {
  const fuelKwh = (m.baseKw * terms.baseSeconds) / 3600 + terms.wheelKwh / m.marginalEff;
  return (fuelKwh / kwhPerUnit(m.fuelKind)) * (100000 / terms.distanceM);
}

// ---------------------------------------------------------------------------
// EPA calibration
// ---------------------------------------------------------------------------

/** UDDS-like city driving: ~18 stops in 7.5 mi, 28 mph cruising, moderate launches, little coasting. */
export const REFERENCE_CITY: CycleSpec = {
  tripM: 670,
  cruiseMs: 12.5,
  accelMs2: 1.1,
  accelRpm: 2200,
  coastFraction: 0.15,
  brakeMs2: 1.4,
  idleS: 14,
  stopFraction: 1,
  rollingFraction: 0.5,
};

/** HWFET-like highway test: 10.3 mi, one stop, ~48 mph average with gentle speed swings. */
export const REFERENCE_HWFET: CycleSpec = {
  tripM: 16500,
  cruiseMs: 21.6,
  accelMs2: 0.7,
  accelRpm: 2000,
  coastFraction: 0.6,
  brakeMs2: 1.0,
  idleS: 4,
  stopFraction: 1,
  rollingFraction: 0.5,
};
/** Extra energy from the HWFET's speed swings that a steady cruise doesn't capture. */
const HWFET_WAVE: Record<ModelKind, number> = { ice: 1.03, hybrid: 1.02, ev: 1.015, fuelcell: 1.02 };

/** Cold-start share of the EPA city (FTP) test vs. a warm engine. */
const COLD_START: Record<ModelKind, number> = { ice: 1.06, hybrid: 1.08, ev: 1.0, fuelcell: 1.03 };

/** Steady highway reference speed (65 mph). */
export const REFERENCE_HWY_MS = 105 / 3.6;

/**
 * EPA "derived 5-cycle" adjustment (40 CFR 600.210-12): window-sticker MPG from
 * raw lab-test MPG, label = 1 / (a + b / raw). It folds in cold weather, A/C and
 * fast, harsh driving. Electric drives use the optional flat 0.7 factor.
 */
const DERIVED = { city: { a: 0.003259, b: 1.1805 }, hwy: { a: 0.001376, b: 1.3466 } } as const;

export function labelToRaw(label: number, which: 'city' | 'hwy', kind: ModelKind): number {
  if (kind === 'ev' || kind === 'fuelcell') return label / 0.7;
  const { a, b } = DERIVED[which];
  const inv = 1 / label - a;
  return inv > 0 ? b / inv : label / 0.6;
}

export function rawToLabel(raw: number, which: 'city' | 'hwy', kind: ModelKind): number {
  if (kind === 'ev' || kind === 'fuelcell') return raw * 0.7;
  const { a, b } = DERIVED[which];
  return 1 / (a + b / raw);
}

export interface EnergyPriors {
  baseKw: number;
  marginalEff: number;
  baseRange: [number, number];
  effRange: [number, number];
}

/** Physically typical values before calibration. */
export function priorsFor(s: EnergyShape, opts: { displacementL?: number; year?: number; forcedInduction?: boolean; large?: boolean }): EnergyPriors {
  const displ = opts.displacementL ?? 2.5;
  const old = (opts.year ?? 2020) < 2000;
  switch (s.kind) {
    case 'ev': {
      const aux = opts.large ? 0.75 : 0.55;
      return { baseKw: aux, marginalEff: 0.8, baseRange: [0.2, 2], effRange: [0.62, 0.93] };
    }
    case 'fuelcell':
      return { baseKw: 1.0, marginalEff: 0.47, baseRange: [0.3, 3.5], effRange: [0.33, 0.62] };
    case 'hybrid': {
      const idleKw = Math.max(0.35, 0.3 * displ + 0.12) * kwhPerUnit('gasoline');
      return { baseKw: idleKw, marginalEff: 0.37, baseRange: [idleKw * 0.3, idleKw * 2.8], effRange: [0.27, 0.48] };
    }
    default: {
      const diesel = s.fuelKind === 'diesel';
      const idleLph = diesel ? Math.max(0.35, 0.2 * displ + 0.15) : Math.max(0.35, 0.3 * displ + 0.12);
      const idleKw = idleLph * kwhPerUnit(s.fuelKind === 'diesel' ? 'diesel' : 'gasoline');
      const eff = diesel ? 0.41 : old ? 0.33 : opts.forcedInduction ? 0.37 : 0.36;
      return {
        baseKw: idleKw,
        marginalEff: eff,
        baseRange: [idleKw * 0.35, idleKw * 2.8],
        effRange: diesel ? [0.31, 0.49] : [0.25, 0.46],
      };
    }
  }
}

export interface CalibrationResult {
  model: EnergyModel;
  /** The model's own estimate of the EPA city label (MPG/MPGe). */
  modeledCityRating: number;
  modeledHwyRating: number;
  /** True when no plausible parameters fit the label and a uniform scale was applied. */
  scaled: boolean;
}

/** Simulated raw lab results (per 100 km, fuel unit) for a model. */
function labPer100km(m: EnergyModel, city: CycleTerms, hwfet: CycleTerms) {
  return {
    city: cyclePer100km(m, city) * COLD_START[m.kind],
    hwy: cyclePer100km(m, hwfet) * HWFET_WAVE[m.kind],
  };
}

/**
 * Fit (baseKw, marginalEff): convert the EPA labels back to raw lab results,
 * reproduce the highway test exactly, and pick the point on that line that best
 * matches the city test while staying near physically typical values.
 */
export function calibrate(shape: EnergyShape, priors: EnergyPriors, cityRating: number, hwyRating: number): CalibrationResult {
  const unitKwh = kwhPerUnit(shape.fuelKind);
  const city = cycleTerms(shape, REFERENCE_CITY);
  const hwfet = cycleTerms(shape, REFERENCE_HWFET);
  // Targets in kWh of fuel per 100 km (warm engine for city).
  const hwyTarget = (ratingToPer100km(labelToRaw(hwyRating, 'hwy', shape.kind), shape.fuelKind) * unitKwh) / HWFET_WAVE[shape.kind];
  const cityTarget = (ratingToPer100km(labelToRaw(cityRating, 'city', shape.kind), shape.fuelKind) * unitKwh) / COLD_START[shape.kind];

  // kWh/100 km = b * B + u * W for each cycle.
  const per100 = (t: CycleTerms) => ({ B: (t.baseSeconds / 3600) * (100000 / t.distanceM), W: t.wheelKwh * (100000 / t.distanceM) });
  const H = per100(hwfet);
  const C = per100(city);

  let best: { b: number; eff: number; score: number } | undefined;
  const [effLo, effHi] = priors.effRange;
  const N = 400;
  for (let i = 0; i <= N; i++) {
    const eff = effLo + ((effHi - effLo) * i) / N;
    const b = (hwyTarget - H.W / eff) / H.B;
    if (!(b >= priors.baseRange[0] && b <= priors.baseRange[1])) continue;
    const cityErr = Math.log((b * C.B + C.W / eff) / cityTarget);
    const score = cityErr * cityErr + 0.04 * Math.log(eff / priors.marginalEff) ** 2 + 0.02 * Math.log(b / priors.baseKw) ** 2;
    if (!best || score < best.score) best = { b, eff, score };
  }

  let scaled = false;
  if (!best) {
    // No plausible pair reproduces the highway test: keep typical values and scale both.
    const s = hwyTarget / (priors.baseKw * H.B + H.W / priors.marginalEff);
    best = { b: priors.baseKw * s, eff: priors.marginalEff / s, score: 0 };
    scaled = true;
  }
  const model: EnergyModel = { ...shape, baseKw: best.b, marginalEff: best.eff };
  const lab = labPer100km(model, city, hwfet);
  return {
    model,
    modeledCityRating: rawToLabel(per100kmToRating(lab.city, shape.fuelKind), 'city', shape.kind),
    modeledHwyRating: rawToLabel(per100kmToRating(lab.hwy, shape.fuelKind), 'hwy', shape.kind),
    scaled,
  };
}

/** Label-equivalent ratings for a model (used when the EPA has no rating for the car). */
export function estimateRatings(m: EnergyModel): { city: number; highway: number; combined: number } {
  const lab = labPer100km(m, cycleTerms(m, REFERENCE_CITY), cycleTerms(m, REFERENCE_HWFET));
  const city = rawToLabel(per100kmToRating(lab.city, m.fuelKind), 'city', m.kind);
  const highway = rawToLabel(per100kmToRating(lab.hwy, m.fuelKind), 'hwy', m.kind);
  return { city, highway, combined: combineRatings(city, highway) };
}

/** EPA combined = 55% city / 45% highway, harmonic. */
export const combineRatings = (city: number, highway: number) => 1 / (0.55 / city + 0.45 / highway);

export const CURVE_SPEEDS_KMH = [20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130];

export function consumptionCurve(m: EnergyModel): Array<{ speedKmh: number; per100km: number }> {
  return CURVE_SPEEDS_KMH.map((speedKmh) => ({
    speedKmh,
    per100km: Math.round(steadyPer100km(m, speedKmh / 3.6) * 1000) / 1000,
  }));
}

/**
 * Recover (baseKw, marginalEff) from any profile's steady-speed curve by least
 * squares (works for hand-built fixtures as well as calibrated profiles).
 */
export function fitToCurve(
  shape: EnergyShape,
  priors: EnergyPriors,
  curve: Array<{ speedKmh: number; per100km: number }>,
): EnergyModel {
  const unitKwh = kwhPerUnit(shape.fuelKind);
  // fuelKw_i = b * w_i + P_i * u, weighted by 1/fuelKw_i (relative error).
  let sww = 0;
  let swp = 0;
  let spp = 0;
  let swy = 0;
  let spy = 0;
  for (const pt of curve) {
    const v = pt.speedKmh / 3.6;
    if (!(v > 0) || !(pt.per100km > 0)) continue;
    const t = steadyTerms(shape, v);
    const y = (pt.per100km * unitKwh) / t.hoursPer100km;
    const wt = 1 / (y * y);
    const w = t.baseWeight;
    const p = Math.max(0, t.wheelKw);
    sww += wt * w * w;
    swp += wt * w * p;
    spp += wt * p * p;
    swy += wt * w * y;
    spy += wt * p * y;
  }
  const det = sww * spp - swp * swp;
  let b = priors.baseKw;
  let u = 1 / priors.marginalEff;
  if (Math.abs(det) > 1e-12) {
    b = (swy * spp - spy * swp) / det;
    u = (sww * spy - swp * swy) / det;
  }
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
  if (!(u > 0) || !(b > 0)) {
    // Degenerate curve: keep typical efficiency and fit the base term alone.
    u = 1 / priors.marginalEff;
    b = sww > 0 ? (swy - u * swp) / sww : priors.baseKw;
  }
  return {
    ...shape,
    baseKw: clamp(b, priors.baseRange[0] * 0.5, priors.baseRange[1] * 1.5),
    marginalEff: clamp(1 / u, priors.effRange[0] * 0.8, Math.min(0.97, priors.effRange[1] * 1.15)),
  };
}
