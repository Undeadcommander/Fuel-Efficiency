/**
 * One description of a car's character, shared by the coach, the style model and Spirited drives, so every screen
 * describes the same car the same way. WORKSTREAM A (vehicle & coach); drives/carTraits.ts and
 * styleModel.ts `carTraits` are views onto this.
 */
import { isHybridDrive, isMotorDriven } from '../../shared/powertrain';
import type { VehicleClass, VehicleProfile } from '../../shared/types';

export type PowerClass = 'low' | 'mid' | 'high';

/**
 * The seven powertrain families that share a driving playbook (design doc B1/B3). Mild hybrids fold into gas or
 * turbo gas, flex-fuel and CNG into gas, and fuel-cell cars into EV.
 */
export type PowertrainFamily = 'gas' | 'turbo-gas' | 'diesel' | 'hybrid' | 'plugin-hybrid' | 'ev' | 'extended-range-ev';

export function powertrainFamily(v: Pick<VehicleProfile, 'powertrain' | 'forcedInduction' | 'fuel'>): PowertrainFamily {
  switch (v.powertrain) {
    case 'electric':
    case 'hydrogen':
      return 'ev';
    case 'extended-range-ev':
      return 'extended-range-ev';
    case 'plugin-hybrid':
      return 'plugin-hybrid';
    case 'hybrid':
      return 'hybrid';
    case 'diesel':
      return 'diesel';
    default:
      return v.fuel.kind === 'diesel' ? 'diesel' : v.forcedInduction ? 'turbo-gas' : 'gas';
  }
}

/** Power-to-weight thresholds, W/kg: below LOW is a slow car, above HIGH a quick one. */
export const POWER_LOW_WPKG = 60;
export const POWER_HIGH_WPKG = 110;

/** Agility by body style before mass and power adjust it: how happy the car is in tight, twisty roads. */
const BASE_AGILITY: Record<VehicleClass, number> = {
  sports: 0.9,
  compact: 0.75,
  wagon: 0.6,
  midsize: 0.55,
  'suv-small': 0.5,
  large: 0.4,
  minivan: 0.25,
  'suv-large': 0.2,
  pickup: 0.15,
  van: 0.1,
};

export interface VehicleTraits {
  family: PowertrainFamily;
  /** Battery EV, fuel cell or extended-range EV: electric motors are the only drive (no gears, no engine rpm). */
  electric: boolean;
  /** Battery EV only (plugs in, has an EPA electric range, no engine to fall back on). */
  batteryElectric: boolean;
  /** Full or plug-in hybrid (the engine can drive the wheels). */
  hybrid: boolean;
  /** Engine-only drive (no hybrid system). */
  ice: boolean;
  regen: boolean;
  forcedInduction: boolean;
  /** Mass with driver, kg (guarded against bad saved values). */
  massKg: number;
  peakPowerKw: number;
  /** Power-to-weight, W/kg. */
  wPerKg: number;
  powerClass: PowerClass;
  /** Estimated redline, rpm (engines only). */
  redlineRpm?: number;
  /** Driven-axle share of weight for traction. */
  drivenTraction: number;
  /** AWD or 4WD. */
  allWheel: boolean;
  /** 0..1: how nimble the car is on tight roads (body style, then mass and power). */
  agility: number;
  /** Pickup, full-size SUV or van. */
  bigBody: boolean;
  /** Long/wide body: tight hairpins need extra care. */
  longBody: boolean;
  /** Heavy enough that long steep descents are a brake-heat concern. */
  heavy: boolean;
  /** Capable of a graded unpaved road: AWD/4WD SUV or pickup. */
  offRoadCapable: boolean;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function redline(v: VehicleProfile, electric: boolean, hybrid: boolean): number | undefined {
  if (electric) return undefined;
  if (hybrid) return 5200;
  const displ = v.epa?.displacementL ?? 2.5;
  let rpm = v.fuel.kind === 'diesel' ? 4500 : displ <= 2.0 ? 6800 : displ <= 3.0 ? 6500 : displ <= 4.5 ? 6300 : 6000;
  if (v.forcedInduction && v.fuel.kind !== 'diesel') rpm -= 300;
  if (v.vehicleClass === 'sports' && v.fuel.kind !== 'diesel') rpm += 400;
  return rpm;
}

const memo = new WeakMap<VehicleProfile, VehicleTraits>();

export function vehicleTraits(v: VehicleProfile): VehicleTraits {
  const hit = memo.get(v);
  if (hit) return hit;
  const electric = isMotorDriven(v.powertrain);
  const hybrid = isHybridDrive(v.powertrain);
  const massKg = Number.isFinite(v.massKg) && v.massKg > 0 ? v.massKg : 1500;
  const peakPowerKw = Number.isFinite(v.peakPowerKw) && v.peakPowerKw > 0 ? v.peakPowerKw : 80;
  const wPerKg = (peakPowerKw * 1000) / massKg;
  const powerClass: PowerClass = wPerKg < POWER_LOW_WPKG ? 'low' : wPerKg > POWER_HIGH_WPKG ? 'high' : 'mid';

  let agility = BASE_AGILITY[v.vehicleClass] ?? 0.5;
  if (massKg < 1200) agility += 0.1;
  else if (massKg > 2300) agility -= 0.2;
  else if (massKg > 1800) agility -= 0.1;
  if (powerClass === 'high') agility += 0.05;
  else if (powerClass === 'low') agility -= 0.05;
  agility = clamp(agility, 0, 1);

  const allWheel = v.drivetrain === 'awd' || v.drivetrain === '4wd';
  const bigBody = v.vehicleClass === 'pickup' || v.vehicleClass === 'suv-large' || v.vehicleClass === 'van';
  const traits: VehicleTraits = {
    family: powertrainFamily(v),
    electric,
    batteryElectric: v.powertrain === 'electric',
    hybrid,
    ice: !electric && !hybrid,
    regen: v.regenCapable,
    forcedInduction: v.forcedInduction,
    massKg,
    peakPowerKw,
    wPerKg,
    powerClass,
    redlineRpm: redline(v, electric, hybrid),
    drivenTraction: allWheel ? 0.95 : v.drivetrain === 'rwd' ? 0.55 : 0.58,
    allWheel,
    agility,
    bigBody,
    longBody: bigBody || v.vehicleClass === 'minivan',
    heavy: massKg >= 2000 || bigBody,
    offRoadCapable: allWheel && (v.vehicleClass === 'pickup' || v.vehicleClass === 'suv-small' || v.vehicleClass === 'suv-large'),
  };
  memo.set(v, traits);
  return traits;
}
