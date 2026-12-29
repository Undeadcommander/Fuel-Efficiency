/**
 * How much the app knows about a car, and how precise its advice may sound. Shared
 * by the coach, route cues, Spirited drives and the vehicle UI. Design: docs/vehicle-personalization.md (phase 3).
 *
 * The tier is computed from `VehicleProfile.provenance`, never set by hand:
 *   0 Standard  - no usable ratings (manual entry with only a class) or a powertrain type the app doesn't know
 *   1 Rated     - EPA (or owner) ratings; weight and power are estimates. Profiles saved before provenance existed.
 *   2 Specified - tier 1 plus known power (VIN, owner or EPA motor rating) and owner-confirmed weight
 *   3 Learned   - tier 2 plus a correction learned from the owner's own trips or fill-ups (phase 4)
 *
 * Tiers 2-3 quote exact car-specific numbers (today's behaviour). Tier 1 shows them as ranges, tier 0 as ranges and
 * plain-language distances. Numbers that come from the road (speed limits, grades, route miles) are never softened.
 */
import type { ProvenanceSource, VehicleClass, VehicleProfile } from '../../shared/types';
import { formatUsd } from '../../shared/units';
import { type PowerClass, type PowertrainFamily, vehicleTraits } from './traits';
import { MIN_LOG_ENTRIES } from './tuning';

export type Tier = 0 | 1 | 2 | 3;
export type TierName = 'Standard' | 'Rated' | 'Specified' | 'Learned';

/** Body group of an archetype (design doc B1). */
export type BodyGroup = 'car' | 'crossover' | 'large' | 'van';

/** Powertrain family x body group x performance band: who shares a standard playbook. */
export interface Archetype {
  family: PowertrainFamily;
  body: BodyGroup;
  performance: PowerClass;
  /** Stable id, e.g. "hybrid/crossover/mid". */
  key: string;
  /** "hybrid crossover", "turbocharged car", "diesel pickup"... */
  noun: string;
}

export interface UpgradeAction {
  /**
   * `enter-ratings`: manual entry with the city/highway MPG; `tune`: the "Tune for my car" panel (weight,
   * horsepower, features); `log-fuel`: the fuel log (3 entries reach tier 3).
   */
  id: 'enter-ratings' | 'tune' | 'log-fuel';
  /** Short button-style text: "Tune for my car". */
  label: string;
  /** One sentence on what it improves. */
  detail: string;
  /** True when doing it moves the car up a tier (not only sharper estimates within the tier). */
  raisesTier: boolean;
}

export interface VehicleConfidence {
  tier: Tier;
  name: TierName;
  /** One line for the vehicle card and coach panel, e.g. "Based on EPA ratings; weight and power estimated". */
  label: string;
  /** How car-specific numbers are written: exact (tiers 2-3), ranges (1), ranges and plain-language distances (0). */
  numbers: 'exact' | 'range' | 'general';
  /** Half-width of car-specific number ranges as a fraction of the value (0 when exact). */
  spread: number;
  /** Half-width of the band shown around fuel and cost estimates (0 = show one value). */
  fuelSpread: number;
  /** The single action that would improve this car's advice the most, if the app offers one today. */
  upgrade?: UpgradeAction;
  archetype: Archetype;
}

const TIER_NAME: Record<Tier, TierName> = { 0: 'Standard', 1: 'Rated', 2: 'Specified', 3: 'Learned' };
const SPREAD: Record<Tier, number> = { 0: 0.2, 1: 0.12, 2: 0, 3: 0 };
/**
 * Fuel totals are calibrated to the EPA ratings, so mass and drag guesses mostly cancel out: about +/-8% at tier 1.
 * Without ratings (tier 0) the whole curve is a physics estimate.
 */
const FUEL_SPREAD: Record<Tier, number> = { 0: 0.2, 1: 0.08, 2: 0, 3: 0 };

const BODY_OF: Record<VehicleClass, BodyGroup> = {
  compact: 'car',
  midsize: 'car',
  large: 'car',
  wagon: 'car',
  sports: 'car',
  'suv-small': 'crossover',
  'suv-large': 'large',
  pickup: 'large',
  minivan: 'van',
  van: 'van',
};

const FAMILY_ADJ: Record<PowertrainFamily, string> = {
  gas: 'gas',
  'turbo-gas': 'turbocharged',
  diesel: 'diesel',
  hybrid: 'hybrid',
  'plugin-hybrid': 'plug-in hybrid',
  ev: 'electric',
  'extended-range-ev': 'extended-range electric',
};

const BODY_NOUN: Record<VehicleClass, string> = {
  compact: 'car',
  midsize: 'car',
  large: 'car',
  wagon: 'wagon',
  sports: 'sports car',
  'suv-small': 'crossover',
  'suv-large': 'SUV',
  pickup: 'pickup',
  minivan: 'minivan',
  van: 'van',
};

export function archetypeOf(v: VehicleProfile): Archetype {
  const t = vehicleTraits(v);
  const body = BODY_OF[v.vehicleClass] ?? 'car';
  const adj = v.powertrain === 'hydrogen' ? 'fuel-cell' : FAMILY_ADJ[t.family];
  return {
    family: t.family,
    body,
    performance: t.powerClass,
    key: `${t.family}/${body}/${t.powerClass}`,
    noun: `${adj} ${BODY_NOUN[v.vehicleClass] ?? 'car'}`,
  };
}

/**
 * Where the car's values came from. Undefined for a car saved before that was recorded: tuning one that can't be rebuilt
 * records only the owner's part (`features`, `realWorld`), which says nothing about its ratings.
 */
const provenanceOf = (v: VehicleProfile) => (v.provenance?.ratings === undefined ? undefined : v.provenance);
/** A manual car saved before provenance existed with no MPG entered at all (its ratings were physics-estimated). */
const legacyUnrated = (v: VehicleProfile) => !v.epa && v.assumptions.some((a) => a.startsWith('Ratings: no EPA figures'));

const KNOWN_POWER: readonly ProvenanceSource[] = ['vin', 'owner', 'epa', 'learned'];
const OWNER_MASS: readonly ProvenanceSource[] = ['owner', 'learned'];
const article = (word: string) => (/^[aeiou]/i.test(word) ? 'an' : 'a');
/** EPA's ratings, whether the car was picked from the list or matched from a VIN. */
const epaRated = (v: VehicleProfile) => ratingSource(v) === 'epa';
/** Who the car's MPG ratings come from, for labels: EPA, the owner, or an estimate. */
export type RatingSource = 'epa' | 'owner' | 'estimated';
export function ratingSource(v: VehicleProfile): RatingSource {
  const p = provenanceOf(v);
  if (!p) return v.epa ? 'epa' : legacyUnrated(v) ? 'estimated' : 'owner';
  if (p.ratings === 'epa') return 'epa';
  return p.ratings === 'owner' || p.ratings === 'learned' || p.ratings === 'derived' ? 'owner' : 'estimated';
}
/** True when ratings were partly entered and the missing city/highway figures were filled in by ratio. */
export function ratingsDerived(v: VehicleProfile): boolean {
  const p = provenanceOf(v);
  if (p) return p.ratings === 'derived';
  return !v.epa && !legacyUnrated(v) && v.assumptions.some((a) => a.startsWith('Ratings:'));
}
/** "EPA 39", "rated 39", "est. 39". */
export const ratingWord = (v: VehicleProfile) => ({ epa: 'EPA', owner: 'rated', estimated: 'est.' })[ratingSource(v)];

/** Entered by hand: the owner can add what's missing in manual entry. A VIN match to an EPA listing is not manual. */
const isManual = (v: VehicleProfile) => v.selection.source === 'manual' || !v.epa;

function tierOf(v: VehicleProfile): Tier {
  const p = provenanceOf(v);
  if (!p) return legacyUnrated(v) ? 0 : 1; // saved before provenance existed, or a hand-made fixture
  if (p.powertrain === 'derived' || p.ratings === 'class-default') return 0;
  const powerKnown = p.peakPowerKw !== undefined && KNOWN_POWER.includes(p.peakPowerKw);
  const massKnown = p.massKg !== undefined && OWNER_MASS.includes(p.massKg);
  // Design doc: known power plus owner-confirmed weight *or* features ("Tune for my car").
  if (!powerKnown || !(massKnown || p.features === 'owner')) return 1;
  // Learned: the fuel log corrected the model (at least 3 entries).
  return p.realWorld === 'learned' || p.massKg === 'learned' || p.peakPowerKw === 'learned' ? 3 : 2;
}

function labelFor(v: VehicleProfile, tier: Tier, archetype: Archetype): string {
  const p = provenanceOf(v);
  if (tier === 0) {
    const general = `General advice for ${article(archetype.noun)} ${archetype.noun}`;
    return p?.powertrain === 'derived' ? `New powertrain type: ${general.charAt(0).toLowerCase()}${general.slice(1)}` : general;
  }
  if (tier === 2) return 'Tuned to your car';
  if (tier === 3) return 'Tuned to your car and your driving';
  const source = epaRated(v) ? 'EPA ratings' : 'your ratings';
  const powerKnown = p?.peakPowerKw !== undefined && KNOWN_POWER.includes(p.peakPowerKw);
  const via = p?.peakPowerKw === 'vin' ? ' and your VIN' : '';
  return `Based on ${source}${via}; ${powerKnown ? 'weight' : 'weight and power'} estimated`;
}

function upgradeFor(v: VehicleProfile, tier: Tier): UpgradeAction | undefined {
  const p = provenanceOf(v);
  if (tier === 0) {
    if (p?.powertrain === 'derived') return undefined; // nothing the owner can do; the app needs to learn the type
    return isManual(v)
      ? {
          id: 'enter-ratings',
          label: 'Update your car',
          detail: 'Add the city and highway MPG from the window sticker or fueleconomy.gov so the advice fits your car.',
          raisesTier: true,
        }
      : undefined;
  }
  if (!p) return undefined;
  if (tier === 1) {
    const powerKnown = p.peakPowerKw !== undefined && KNOWN_POWER.includes(p.peakPowerKw);
    return {
      id: 'tune',
      label: 'Tune for my car',
      detail: powerKnown
        ? 'Add the curb weight, or say which regen and drive modes your car has, to get exact numbers instead of ranges.'
        : 'Add the horsepower and curb weight (owner’s manual or door-jamb sticker) to get exact numbers instead of ranges.',
      raisesTier: true,
    };
  }
  if (tier === 2) {
    if (v.powertrain === 'hydrogen') return undefined; // the fuel log doesn't take hydrogen yet
    return {
      id: 'log-fuel',
      label: 'Log your fill-ups',
      detail: `After ${MIN_LOG_ENTRIES} fill-ups or trip-computer readings, every estimate is corrected to how your car really does.`,
      raisesTier: true,
    };
  }
  return undefined;
}

const memo = new WeakMap<VehicleProfile, VehicleConfidence>();

/** Tier, label, number style and upgrade prompt for a car. Memoized per profile object. */
export function vehicleConfidence(v: VehicleProfile): VehicleConfidence {
  const hit = memo.get(v);
  if (hit) return hit;
  const tier = tierOf(v);
  const archetype = archetypeOf(v);
  const out: VehicleConfidence = {
    tier,
    name: TIER_NAME[tier],
    label: labelFor(v, tier, archetype),
    numbers: tier >= 2 ? 'exact' : tier === 1 ? 'range' : 'general',
    spread: SPREAD[tier],
    fuelSpread: FUEL_SPREAD[tier],
    upgrade: upgradeFor(v, tier),
    archetype,
  };
  memo.set(v, out);
  return out;
}

// ---------------------------------------------------------------------------
// Number formatting by confidence
// ---------------------------------------------------------------------------

/** Anything with a number style: a VehicleConfidence, or `EXACT` for callers that always want today's numbers. */
export type NumberStyle = Pick<VehicleConfidence, 'numbers' | 'spread'>;
export const EXACT: NumberStyle = { numbers: 'exact', spread: 0 };

const roundStep = (x: number, step: number) => Math.round(x / step) * step;
// Formatters are built once per decimal count (toLocaleString with options builds one on every call).
const US_NUM_FORMATS = new Map<number, Intl.NumberFormat>();
const usNum = (n: number, decimals = 0) => {
  let f = US_NUM_FORMATS.get(decimals);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    US_NUM_FORMATS.set(decimals, f);
  }
  return f.format(n);
};

/**
 * A value as an exact number or a low-high range around it. Range ends are rounded to `step` and stay at least
 * `minWidth` apart, so a range never collapses to one number.
 */
export function approxRange(value: number, style: NumberStyle, step: number, minWidth = step): { lo: number; hi: number } | undefined {
  if (style.numbers === 'exact' || style.spread <= 0 || !Number.isFinite(value) || value < 0) return undefined;
  let lo = roundStep(value * (1 - style.spread), step);
  let hi = roundStep(value * (1 + style.spread), step);
  if (hi - lo < minWidth) {
    const mid = roundStep(value, step);
    lo = mid - roundStep(minWidth / 2, step);
    hi = lo + Math.max(minWidth, step);
  }
  lo = Math.max(0, lo);
  // Near zero the window slides up rather than collapsing: never "0.5-0" or "5-5%".
  return { lo, hi: Math.max(hi, lo + Math.max(minWidth, step)) };
}

/** "2,200 rpm" exact; "1,900-2,500 rpm" otherwise. */
export function approxRpm(rpm: number, style: NumberStyle): string {
  const r = approxRange(rpm, style, 100, 300);
  return r ? `${usNum(r.lo)}-${usNum(r.hi)} rpm` : `${usNum(roundStep(rpm, 100))} rpm`;
}

/** An rpm band: exact ends when known, otherwise widened by the spread. */
export function approxRpmBand(lo: number, hi: number, style: NumberStyle): string {
  if (style.numbers === 'exact' || style.spread <= 0) return `${usNum(roundStep(lo, 100))}-${usNum(roundStep(hi, 100))} rpm`;
  const a = roundStep(lo * (1 - style.spread / 2), 100);
  const b = Math.max(roundStep(hi * (1 + style.spread / 2), 100), a + 300);
  return `about ${usNum(a)}-${usNum(b)} rpm`;
}

/** Seconds without the unit: "6.5" exact; "6-7.5" otherwise (callers add " s"). */
export function approxSeconds(s: number, style: NumberStyle): string {
  const fmt = (x: number) => (x < 10 ? (Number.isInteger(x) ? String(x) : x.toFixed(1)) : String(Math.round(x)));
  const step = s < 10 ? 0.5 : 1;
  const r = approxRange(s, style, step);
  if (!r) return s < 10 ? s.toFixed(1) : String(Math.round(s));
  const lo = Math.max(step, r.lo);
  return `${fmt(lo)}-${fmt(Math.max(r.hi, lo + step))}`;
}

/** Pedal or load percentage: "35%" exact; "30-40%" otherwise. */
export function approxPercent(p: number, style: NumberStyle): string {
  const r = approxRange(p, style, 5, 10);
  if (!r) return `${Math.round(p)}%`;
  const lo = Math.min(95, Math.max(5, r.lo));
  return `${lo}-${Math.min(100, Math.max(r.hi, lo + 5))}%`;
}

/** Weight from kg: "3,200 lb" exact (nearest 50); "3,000-3,400 lb" otherwise. */
export function approxWeightLb(kg: number, style: NumberStyle): string {
  const lb = kg / 0.45359237;
  const r = approxRange(lb, style, 100, 200);
  return r ? `${usNum(r.lo)}-${usNum(r.hi)} lb` : `${usNum(roundStep(lb, 50))} lb`;
}

/** Power in kW or hp (pass the unit): "150 hp" exact; "130-170 hp" otherwise. */
export function approxPower(value: number, unit: 'kW' | 'hp', style: NumberStyle): string {
  const r = approxRange(value, style, 5, 10);
  if (!r) return `${usNum(Math.round(value))} ${unit}`;
  return r.lo > 0 ? `${usNum(r.lo)}-${usNum(r.hi)} ${unit}` : `under ${usNum(r.hi)} ${unit}`;
}

/** Plain-language length for a car-specific distance at tier 0 (no feet). */
export function distanceWords(ft: number): string {
  if (ft < 200) return 'a few car lengths';
  if (ft < 500) return 'about a block';
  if (ft < 900) return 'a block or two';
  if (ft < 1_500) return 'about a quarter mile';
  return 'a quarter mile or more';
}

/**
 * A car-specific distance (lift-off, stopping): "900 ft" exact (callers round), "800-1,000 ft" as a range, and
 * plain words at tier 0. Distances measured along the route are road facts: don't pass them here.
 */
export function approxFeet(ft: number, style: NumberStyle, step = 50): string {
  if (style.numbers === 'general') return distanceWords(ft);
  const r = approxRange(ft, style, step, step * 2);
  return r ? `${usNum(r.lo)}-${usNum(r.hi)} ft` : `${usNum(roundStep(ft, step))} ft`;
}

/** Low/high band around a fuel or cost estimate, or undefined when the car's tier shows a single value. */
export function fuelBand(value: number, c: Pick<VehicleConfidence, 'fuelSpread'>): { lo: number; hi: number } | undefined {
  if (!(c.fuelSpread > 0) || !Number.isFinite(value)) return undefined;
  return { lo: Math.max(0, value * (1 - c.fuelSpread)), hi: value * (1 + c.fuelSpread) };
}

/** Low-high text with the fewest decimals (at least `min`) that keep the two ends different: "1.2-1.4". */
export function rangeText(lo: number, hi: number, min = 0, prefix = ''): string {
  for (let d = min; d <= 4; d++) {
    const a = lo.toFixed(d);
    const b = hi.toFixed(d);
    if (a !== b) return `${prefix}${a}-${prefix}${b}`;
  }
  return `${prefix}${hi.toFixed(min)}`;
}

/** True for an "under N kW" ceiling from `approxPower` (a range that would start at zero). */
export const isCeiling = (text: string) => text.startsWith('under ');

/** A fuel-economy or energy estimate: "43" at tiers 2-3, "40-47" while the car's numbers are estimates. */
export function bandText(value: number, c: Pick<VehicleConfidence, 'fuelSpread'>, decimals = 0): string {
  const b = fuelBand(value, c);
  return b ? rangeText(b.lo, b.hi, decimals) : value.toFixed(decimals);
}

/** A cost: "$7.30" at tiers 2-3, "$6.72-$7.88" while the car's numbers are estimates ("~$0.05" when tiny). */
export function costBand(usd: number, c: Pick<VehicleConfidence, 'fuelSpread'>): string {
  const b = fuelBand(usd, c);
  if (!b) return formatUsd(usd);
  const lo = formatUsd(b.lo);
  const hi = formatUsd(b.hi);
  return lo === hi ? `~${hi}` : `${lo}-${hi}`;
}

// ---------------------------------------------------------------------------
// Driver-selectable features
// ---------------------------------------------------------------------------

/** Features no public dataset reports; advice must not assume them until the owner confirms (phase 4). */
export type CarFeature =
  | 'one-pedal' // a one-pedal or strongest-regen driving mode
  | 'regen-levels' // paddles or a B/L position that changes regen strength
  | 'charge-hold' // a plug-in's "Hold" / "Save" battery mode
  | 'paddle-shift' // manual mode or paddles on an automatic
  | 'eco-mode' // an Eco drive mode
  | 'sport-mode' // a Sport / Power drive mode (or a CVT's S position)
  | 'auto-hold' // brake hold at a stop
  | 'adaptive-cruise';

/** The owner's answer about a feature from "Tune for my car": true, false, or undefined when not answered. */
export function featureAnswer(v: VehicleProfile, f: CarFeature): boolean | undefined {
  const t = v.tuning;
  if (!t) return undefined;
  switch (f) {
    case 'one-pedal':
      return t.regen === undefined ? undefined : t.regen === 'one-pedal';
    case 'regen-levels':
      return t.regen === undefined ? undefined : t.regen === 'levels' || t.regen === 'one-pedal';
    case 'charge-hold':
      return t.chargeHold;
    case 'paddle-shift':
      return t.manualShift;
    case 'eco-mode':
      return t.ecoMode;
    case 'sport-mode':
      return t.sportMode;
    case 'auto-hold':
      return t.autoHold;
    case 'adaptive-cruise':
      return t.adaptiveCruise;
  }
}

/** Whether the owner confirmed the car has a feature (in "Tune for my car"). */
export function featureConfirmed(v: VehicleProfile, f: CarFeature): boolean {
  return featureAnswer(v, f) === true;
}

/**
 * Direct wording when the owner confirmed the feature, conditional wording ("If your car has ...") otherwise.
 * `absent` (optional) replaces the conditional when the owner said the car doesn't have it.
 */
export function ifFeature(v: VehicleProfile, f: CarFeature, direct: string, conditional: string, absent?: string): string {
  const a = featureAnswer(v, f);
  return a === true ? direct : a === false && absent !== undefined ? absent : conditional;
}
