/**
 * What a driving style means for one specific car: expected MPG, launch
 * behaviour (throttle, shift rpm, 0-45 time) and energy cost. WORKSTREAM A.
 *
 * Expected MPG is anchored to the EPA label: the label is what a typical
 * driver gets, so we simulate the same trips driven "typically" and in the
 * chosen style and scale the label by the ratio.
 */
import type { DrivingStyle, Prices, VehicleProfile } from '../../shared/types';
import { styleDynamics } from '../../shared/style';
import { MS_PER_MPH } from '../../shared/units';
import {
  type CycleSpec,
  type CycleTerms,
  type EnergyModel,
  REFERENCE_CITY,
  accelCapability,
  combineRatings,
  cyclePer100km,
  cycleTerms,
  roadLoadN,
} from './energyModel';
import { costPer100Mi } from './fuels';

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Speed limits the expected-MPG figures assume. */
export const TYPICAL_CITY_LIMIT_MPH = 30;
export const TYPICAL_HIGHWAY_LIMIT_MPH = 70;
const MPH_45 = 45 * MS_PER_MPH;

export interface StyleOutcome {
  exhilaration: number;
  expectedMpg: { city: number; highway: number; combined: number };
  costPer100Mi: number;
  /** 0-45 mph at this style, seconds. */
  zeroTo45S: number;
  /** Flat-out 0-45 mph for this car, seconds. */
  maxZeroTo45S: number;
  /** Average launch acceleration used, m/s^2. */
  accelMs2: number;
  /** Rough share of available power used while launching, 0..1. */
  throttleFraction: number;
  /** ICE: rpm to upshift at (manual) or let the automatic shift by. */
  shiftRpm?: number;
  /** Highway cruise band on a 70 mph road. */
  highwayCruiseMph: { min: number; max: number };
  /** Cruise speed on a 30 mph street. */
  cityCruiseMph: number;
  /** Share of stops avoided by anticipating lights and traffic. */
  stopsAvoidedFraction: number;
  /** Engines: fuel-optimal launch rate for this car, m/s^2. */
  optimalLaunchMs2?: number;
}

export interface CarTraits {
  ice: boolean;
  hybrid: boolean;
  electric: boolean;
  /** Estimated redline, rpm (ICE only). */
  redlineRpm?: number;
  /** Driven-axle share of weight for traction. */
  drivenTraction: number;
}

export function carTraits(v: VehicleProfile): CarTraits {
  const electric = v.powertrain === 'electric' || v.powertrain === 'hydrogen';
  const hybrid = v.powertrain === 'hybrid' || v.powertrain === 'plugin-hybrid';
  const displ = v.epa?.displacementL ?? 2.5;
  let redline: number | undefined;
  if (!electric) {
    redline = v.fuel.kind === 'diesel' ? 4500 : displ <= 2.0 ? 6800 : displ <= 3.0 ? 6500 : displ <= 4.5 ? 6300 : 6000;
    if (v.forcedInduction && v.fuel.kind !== 'diesel') redline -= 300;
    if (v.vehicleClass === 'sports' && v.fuel.kind !== 'diesel') redline += 400;
    if (hybrid) redline = 5200;
  }
  const drivenTraction = v.drivetrain === 'awd' || v.drivetrain === '4wd' ? 0.95 : v.drivetrain === 'rwd' ? 0.55 : 0.58;
  return { ice: !electric && !hybrid, hybrid, electric, redlineRpm: redline, drivenTraction };
}

/** Time to reach `targetMs` using at most `wantAccel` (or flat out if undefined). */
export function timeTo(model: EnergyModel, traits: CarTraits, targetMs: number, wantAccel?: number): number {
  let v = 0;
  let t = 0;
  const dt = 0.05;
  // Clutch/torque-converter launch and shift pauses for engines.
  if (!traits.electric) t += wantAccel === undefined ? 0.3 : 0.15;
  while (v < targetMs) {
    const cap = accelCapability(model, v, traits.drivenTraction);
    const a = Math.max(0.01, (wantAccel === undefined ? cap : Math.min(wantAccel, cap)) || 0.01);
    v += a * dt;
    t += dt;
    if (t > 120) break;
  }
  return t;
}

/** Engine rpm while accelerating, from how hard you press (automatics rev higher under more pedal). */
function launchRpm(v: VehicleProfile, traits: CarTraits, load: number, t: number): number | undefined {
  if (!traits.redlineRpm || traits.electric) return undefined;
  const lo = (v.efficientRpm?.min ?? 1500) + 300;
  const hi = traits.redlineRpm * 0.9;
  const byLoad = lo + (hi - lo) * Math.pow(clamp(load / 0.9, 0, 1), 1.6);
  // Spirited drivers also choose to hold gears longer, into the engine's strong band.
  const holdFloor = t >= 0.65 ? traits.redlineRpm * (0.5 + 0.3 * ((t - 0.65) / 0.35)) : 0;
  return clamp(Math.max(byLoad * (1 + 0.35 * t * t), holdFloor), lo, traits.redlineRpm * 0.92);
}

/** Share of peak power a launch at `a` uses around 20 mph. */
function launchLoad(model: EnergyModel, a: number): number {
  const v = 9;
  return clamp(((model.massKg * a + roadLoadN(model, v)) * v) / 1000 / (model.peakPowerKw * 0.92), 0, 1);
}

/**
 * Fuel-optimal launch for an engine: too gentle keeps the engine at light,
 * inefficient load for longer; too hard revs it, boosts and enriches the
 * mixture. Compares launches to 30 mph over the same 300 m. The search stops
 * at ~0.15 g (0-50 mph in ~15 s, the Natural Resources Canada eco-driving
 * guideline): harder launches look cheap in a steady model, but in traffic they
 * mean kickdowns, more braking and wheelspin.
 */
export const MAX_ECO_LAUNCH_MS2 = 1.5;
export function optimalLaunchAccel(v: VehicleProfile, model: EnergyModel, traits: CarTraits): number {
  let best = { a: 1.2, fuel: Number.POSITIVE_INFINITY };
  for (let a = 0.7; a <= MAX_ECO_LAUNCH_MS2 + 1e-9; a += 0.05) {
    const load = launchLoad(model, a);
    const rpm = launchRpm(v, traits, load, 0) ?? 2000;
    const spec: CycleSpec = {
      tripM: 300,
      cruiseMs: 13.4,
      accelMs2: a,
      accelRpm: rpm,
      coastFraction: 1,
      brakeMs2: 1,
      idleS: 0,
      stopFraction: 1,
      rollingFraction: 0.5,
    };
    const fuel = cyclePer100km(model, cycleTerms(model, spec, traits.drivenTraction));
    if (fuel < best.fuel) best = { a, fuel };
  }
  return best.a;
}

/**
 * A typical real-world driver (what the EPA label represents): at the limit in
 * town, firm launches, little coasting, ~68 mph on a 70 mph interstate.
 */
const TYPICAL_CITY: CycleSpec = {
  ...REFERENCE_CITY,
  cruiseMs: TYPICAL_CITY_LIMIT_MPH * MS_PER_MPH,
  accelMs2: 1.5,
  accelRpm: 2600,
  coastFraction: 0.12,
  brakeMs2: 2.0,
  stopFraction: 0.92,
  rollingFraction: 0.45,
};

/** Highway trip with a slow-down every 5 miles. */
const highwaySpec = (cruiseMs: number, accel: number, rpm: number, coast: number, brake: number): CycleSpec => ({
  tripM: 8000,
  cruiseMs,
  accelMs2: accel,
  accelRpm: rpm,
  coastFraction: coast,
  brakeMs2: brake,
  idleS: 0,
  stopFraction: 0,
  rollingFraction: 0.72,
});

/** a + k * b */
const addTerms = (a: CycleTerms, b: CycleTerms, k = 1): CycleTerms => ({
  baseSeconds: a.baseSeconds + k * b.baseSeconds,
  wheelKwh: a.wheelKwh + k * b.wheelKwh,
  distanceM: a.distanceM + k * b.distanceM,
  timeS: a.timeS + k * b.timeS,
  brakeLossKwh: a.brakeLossKwh + k * b.brakeLossKwh,
});

const memo = new WeakMap<EnergyModel, Map<string, StyleOutcome>>();

export function evaluateStyle(
  v: VehicleProfile,
  model: EnergyModel,
  style: Pick<DrivingStyle, 'exhilaration'> & Partial<DrivingStyle>,
  prices: Prices,
): StyleOutcome {
  const key = `${style.exhilaration}|${prices.gasUsdPerGal}|${prices.dieselUsdPerGal}|${prices.electricityUsdPerKwh}`;
  let cache = memo.get(model);
  if (!cache) memo.set(model, (cache = new Map()));
  const hit = cache.get(key);
  if (hit) return hit;

  const t = clamp(style.exhilaration / 100, 0, 1);
  const dyn = styleDynamics({
    exhilaration: style.exhilaration,
    levelId: style.levelId ?? 'balanced',
    preferences: style.preferences ?? { preferTwistyRoads: false, avoidHighways: false, avoidTolls: false, maxExtraTimePct: 15 },
  });
  const traits = carTraits(v);

  // --- launch ---
  const maxZeroTo45S = timeTo(model, traits, MPH_45);
  const capAvg = MPH_45 / maxZeroTo45S;
  let accel = dyn.targetAccelMs2;
  const aOpt = traits.ice ? optimalLaunchAccel(v, model, traits) : undefined;
  // Engines: the fuel-optimal launch is moderate, not the gentlest possible.
  if (aOpt !== undefined) accel = Math.max(accel, aOpt);
  // EVs: launches gentler than ~0-45 in 17 s save almost nothing (no idle or throttling losses).
  if (traits.electric) accel = Math.max(accel, 1.2);
  accel = Math.min(accel, capAvg * 0.95);
  const load = launchLoad(model, accel);
  const rpm = launchRpm(v, traits, load, t);
  const accelRpm = rpm ? rpm * 0.8 : 2000;
  const zeroTo45S = timeTo(model, traits, MPH_45, accel);

  // --- city ---
  const cityCruiseMph = TYPICAL_CITY_LIMIT_MPH * dyn.maxCruiseFractionOfLimit;
  const stopsAvoided = lerp(0.3, 0.05, t);
  const citySpec: CycleSpec = {
    ...REFERENCE_CITY,
    cruiseMs: cityCruiseMph * MS_PER_MPH,
    accelMs2: accel,
    accelRpm,
    // Coasting habits fall away quickly as fun takes over.
    coastFraction: clamp(Math.pow(dyn.coastPreference, 1.6) * 0.9, 0, 0.95),
    brakeMs2: dyn.brakeDecelMs2,
    stopFraction: 1 - stopsAvoided,
    rollingFraction: 0.45,
  };
  // Each block also has a turn or bend: slow to ~55% and pull away again, driven in the same style.
  // Fun styles pick more engaging roads (styleToWeights), so they meet more bends.
  const withCorners = (spec: CycleSpec, corners: number) => {
    const trip = cycleTerms(model, spec, traits.drivenTraction);
    const corner = cycleTerms(model, { ...spec, tripM: 220, idleS: 0, stopFraction: 0, rollingFraction: 0.55 }, traits.drivenTraction);
    return addTerms(trip, corner, corners);
  };
  const cityRatio = clamp(
    cyclePer100km(model, withCorners(TYPICAL_CITY, 1)) / cyclePer100km(model, withCorners(citySpec, 1 + 1.5 * t * t)),
    0.65,
    1.55,
  );

  // --- highway ---
  const hwyMax = Math.round(TYPICAL_HIGHWAY_LIMIT_MPH * dyn.maxCruiseFractionOfLimit);
  // Every style cruises at the posted limit (2026-12-03); allow ~2 mph of natural speed float below it.
  const hwyMin = hwyMax - 2;
  const hwyMid = (hwyMin + hwyMax) / 2;
  const refHwy = highwaySpec(68 * MS_PER_MPH, 1.2, 2600, 0.2, 2.0);
  const styleHwy = highwaySpec(
    hwyMid * MS_PER_MPH,
    Math.min(accel * 0.75, capAvg * 0.6),
    accelRpm,
    clamp(Math.pow(dyn.coastPreference, 1.6), 0, 1),
    dyn.brakeDecelMs2,
  );
  // Brisk passes / on-ramp pulls: a typical driver makes ~1 per 5 miles, fun styles more.
  const withPasses = (spec: CycleSpec, passes: number) => {
    const trip = cycleTerms(model, spec, traits.drivenTraction);
    const pass = cycleTerms(model, { ...spec, tripM: 1500, rollingFraction: 0.82 }, traits.drivenTraction);
    return addTerms(trip, pass, passes);
  };
  const hwyRatio = clamp(
    cyclePer100km(model, withPasses(refHwy, 1)) / cyclePer100km(model, withPasses(styleHwy, lerp(0.5, 2.5, t * t))),
    0.75,
    1.45,
  );

  const city = v.ratedCityMpg * cityRatio;
  const highway = v.ratedHighwayMpg * hwyRatio;
  const combined = combineRatings(city, highway);
  const outcome: StyleOutcome = {
    exhilaration: style.exhilaration,
    expectedMpg: { city, highway, combined },
    costPer100Mi: costPer100Mi(combined, v.fuel.kind, prices),
    zeroTo45S,
    maxZeroTo45S,
    accelMs2: MPH_45 / zeroTo45S,
    throttleFraction: clamp(load * 1.1 + 0.05, 0.08, 1),
    shiftRpm: rpm ? Math.round(rpm / 100) * 100 : undefined,
    highwayCruiseMph: { min: hwyMin, max: hwyMax },
    cityCruiseMph,
    stopsAvoidedFraction: stopsAvoided,
    optimalLaunchMs2: aOpt,
  };
  cache.set(key, outcome);
  return outcome;
}
