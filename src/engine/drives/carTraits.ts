/**
 * Car traits used by the spirited-drive fit model (WORKSTREAM D, engine). Pure: derived only from a VehicleProfile.
 * Everything here is an explainable rule of thumb, not physics (fuel and time come from the shared route engine).
 */
import type { Drivetrain, Powertrain, TransmissionKind, VehicleClass, VehicleProfile } from '../../shared/types';
import { approxPower, approxRange, approxWeightLb, vehicleConfidence, type VehicleConfidence } from '../vehicleData/confidence';
import { vehicleDisplayName } from '../vehicleData/modelNames';
import { POWER_HIGH_WPKG, POWER_LOW_WPKG, type PowerClass, vehicleTraits } from '../vehicleData/traits';

export { POWER_HIGH_WPKG, POWER_LOW_WPKG, type PowerClass };

const KG_TO_LB = 2.20462262;
const KW_TO_HP = 1.34102209;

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
  /** The car this was derived from (feature wording asks it what the owner confirmed). */
  vehicle: VehicleProfile;
  /** How precisely car-specific numbers may be quoted (tier 0-1: ranges; 2-3: exact). */
  confidence: VehicleConfidence;
  /** Weight for text: "3,400 lb" when exact, "3,000-3,800 lb" otherwise. */
  weightText: string;
  /** Power for text: "181 hp" when exact, "160-200 hp" otherwise. */
  hpText: string;
  /** Power-to-weight number for text, without the unit: "53" when exact, "45-60" otherwise. */
  hpPer1000LbText: string;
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
  /** Motors alone drive the wheels (EV, fuel cell, extended-range EV): EV driving technique, no gears. */
  motorDriven: boolean;
  isHybrid: boolean;
  regen: boolean;
  forcedInduction: boolean;
  /** EPA all-electric range, mi: only for pure EVs, and only when the EPA record gives it. */
  evRangeMi?: number;
  /** Capable of a graded unpaved road: AWD/4WD SUV or pickup. */
  offRoadCapable: boolean;
}

/** The shared vehicle traits (vehicleData/traits.ts) plus the names and US units the drive cards print. */
export function carTraits(v: VehicleProfile): CarTraits {
  const t = vehicleTraits(v);
  const massLb = t.massKg * KG_TO_LB;
  const hp = t.peakPowerKw * KW_TO_HP;
  const evRange = v.epa?.evRangeMi;
  const confidence = vehicleConfidence(v);
  const exact = confidence.numbers === 'exact';
  const hpPer1000Lb = Math.round(hp / (massLb / 1000));
  const per1000 = approxRange(hpPer1000Lb, confidence, 5, 10);
  const massLbRounded = Math.round(massLb / 100) * 100;
  return {
    vehicle: v,
    confidence,
    weightText: exact ? `${formatInt(massLbRounded)} lb` : approxWeightLb(t.massKg, confidence),
    hpText: exact ? `${formatInt(Math.round(hp))} hp` : approxPower(hp, 'hp', confidence),
    hpPer1000LbText: per1000 ? `${per1000.lo}-${per1000.hi}` : String(hpPer1000Lb),
    displayName: vehicleDisplayName(undefined, v.selection.make, v.selection.model) || v.label,
    model: v.selection.model.trim() || v.label,
    massKg: t.massKg,
    massLbRounded,
    peakPowerKw: t.peakPowerKw,
    hp: Math.round(hp),
    wPerKg: t.wPerKg,
    hpPer1000Lb,
    powerClass: t.powerClass,
    agility: t.agility,
    lowAgility: t.agility < 0.3,
    heavy: t.heavy,
    longBody: t.longBody,
    vehicleClass: v.vehicleClass,
    classLabel: CLASS_LABEL[v.vehicleClass] ?? 'passenger',
    drivetrain: v.drivetrain,
    allWheel: t.allWheel,
    transmission: v.transmission,
    gears: v.gears && v.gears > 0 ? v.gears : undefined,
    powertrain: v.powertrain,
    isEv: t.batteryElectric,
    motorDriven: t.electric,
    isHybrid: t.hybrid,
    regen: t.regen,
    forcedInduction: t.forcedInduction,
    evRangeMi: t.batteryElectric && typeof evRange === 'number' && Number.isFinite(evRange) && evRange > 0 ? evRange : undefined,
    offRoadCapable: t.offRoadCapable,
  };
}

/** "a 3,400-lb F-150" when weight is exact, "an F-150 of about 3,000-3,800 lb" when it is a range. */
export function weightedModel(car: CarTraits): string {
  return car.confidence.numbers === 'exact'
    ? `a ${formatInt(car.massLbRounded)}-lb ${car.model}`
    : `${withArticle(car.model)} of about ${car.weightText}`;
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
