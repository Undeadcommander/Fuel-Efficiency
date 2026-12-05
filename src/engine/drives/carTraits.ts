/**
 * Car traits used by the spirited-drive fit model (WORKSTREAM D, engine). Pure: derived only from a VehicleProfile.
 * Everything here is an explainable rule of thumb, not physics (fuel and time come from the shared route engine).
 */
import type { Drivetrain, Powertrain, TransmissionKind, VehicleClass, VehicleProfile } from '../../shared/types';

export type PowerClass = 'low' | 'mid' | 'high';

const KG_TO_LB = 2.20462262;
const KW_TO_HP = 1.34102209;

/** Power-to-weight thresholds, W/kg: below LOW is a modest car, above HIGH a strong one. */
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

const CLASS_LABEL: Record<VehicleClass, string> = {
  sports: 'sports-car',
  compact: 'compact',
  wagon: 'wagon',
  midsize: 'midsize',
  'suv-small': 'small-SUV',
  large: 'full-size',
  minivan: 'minivan',
  'suv-large': 'large-SUV',
  pickup: 'pickup',
  van: 'van',
};

export interface CarTraits {
  /** Short name for text, e.g. "Mazda MX-5 Miata". */
  displayName: string;
  /** Model only, for "your MX-5 Miata". */
  model: string;
  massKg: number;
  /** Mass in lb rounded to the nearest 100, for text. */
  massLbRounded: number;
  peakPowerKw: number;
  hp: number;
  /** Power-to-weight, W/kg. */
  wPerKg: number;
  /** Power-to-weight in US terms: hp per 1,000 lb (rounded). */
  hpPer1000Lb: number;
  powerClass: PowerClass;
  /** 0..1: how nimble the car is on tight roads (body style, then mass and power). */
  agility: number;
  /** agility < 0.3: pickups, vans, big SUVs and very heavy cars. */
  lowAgility: boolean;
  /** Heavy enough that long steep descents are a brake-heat concern. */
  heavy: boolean;
  /** Long/wide body: tight hairpins need extra care. */
  longBody: boolean;
  vehicleClass: VehicleClass;
  classLabel: string;
  drivetrain: Drivetrain;
  /** AWD or 4WD. */
  allWheel: boolean;
  transmission: TransmissionKind;
  gears?: number;
  powertrain: Powertrain;
  isEv: boolean;
  isHybrid: boolean;
  regen: boolean;
  forcedInduction: boolean;
  /** EPA all-electric range, mi: only for pure EVs, and only when the EPA record gives it. */
  evRangeMi?: number;
  /** Capable of a graded unpaved road: AWD/4WD SUV or pickup. */
  offRoadCapable: boolean;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export function carTraits(v: VehicleProfile): CarTraits {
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

  const bigClass = v.vehicleClass === 'pickup' || v.vehicleClass === 'suv-large' || v.vehicleClass === 'van';
  const longBody = bigClass || v.vehicleClass === 'minivan';
  const massLb = massKg * KG_TO_LB;
  const hp = peakPowerKw * KW_TO_HP;
  const isEv = v.powertrain === 'electric';
  const evRange = v.epa?.evRangeMi;

  return {
    displayName: `${v.selection.make} ${v.selection.model}`.trim() || v.label,
    model: v.selection.model.trim() || v.label,
    massKg,
    massLbRounded: Math.round(massLb / 100) * 100,
    peakPowerKw,
    hp: Math.round(hp),
    wPerKg,
    hpPer1000Lb: Math.round(hp / (massLb / 1000)),
    powerClass,
    agility,
    lowAgility: agility < 0.3,
    heavy: massKg >= 2000 || bigClass,
    longBody,
    vehicleClass: v.vehicleClass,
    classLabel: CLASS_LABEL[v.vehicleClass] ?? 'passenger',
    drivetrain: v.drivetrain,
    allWheel: v.drivetrain === 'awd' || v.drivetrain === '4wd',
    transmission: v.transmission,
    gears: v.gears && v.gears > 0 ? v.gears : undefined,
    powertrain: v.powertrain,
    isEv,
    isHybrid: v.powertrain === 'hybrid' || v.powertrain === 'plugin-hybrid',
    regen: v.regenCapable,
    forcedInduction: v.forcedInduction,
    evRangeMi: isEv && typeof evRange === 'number' && Number.isFinite(evRange) && evRange > 0 ? evRange : undefined,
    offRoadCapable:
      (v.drivetrain === 'awd' || v.drivetrain === '4wd') &&
      (v.vehicleClass === 'pickup' || v.vehicleClass === 'suv-small' || v.vehicleClass === 'suv-large'),
  };
}

/** 1 -> "1st", 2 -> "2nd", 6 -> "6th". */
export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

/** 5,000 style integer with thousands separators (en-US, independent of the runtime locale). */
/**
 * "a" or "an" plus the word, by sound: "an MX-5", "an F-150", "an AWD SUV", "an Outback", but "a Civic", "a 4WD truck".
 * Leading capitals read as letter names when they look like an initialism (two capitals, or a capital then a digit/dash).
 */
export function withArticle(word: string): string {
  const w = word.trim();
  const initialism = /^[A-Z](?:[A-Z]|[-\d\s]|$)/.test(w);
  const an = initialism ? /^[AEFHILMNORSX]/.test(w) : /^[aeiou]/i.test(w) && !/^(uni|use|usu|eu|one)/i.test(w);
  return `${an ? 'an' : 'a'} ${w}`;
}

export function formatInt(n: number): string {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
