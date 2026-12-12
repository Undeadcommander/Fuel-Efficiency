/**
 * Personalization phase 4: the owner's "Tune for my car" answers and fuel log, applied to a VehicleProfile.
 * WORKSTREAM A (engine). Pure; storage lives in src/state/ownerData.ts. See docs/vehicle-personalization.md.
 *
 * - Weight and horsepower rebuild the profile from its source (EPA record + VIN facts, or the manual-entry form),
 *   so the energy model is recalibrated around the real figures.
 * - Feature answers (regen, drive modes, cruise...) are stored on the profile; `featureConfirmed` reads them.
 * - The real-world factor scales the consumption curve (every engine fits to it): fitted from the fuel log once
 *   there are enough entries, otherwise from the tires. It is bounded to +/-15%.
 */
import type { FuelLogEntry, OwnerTuning, ProvenanceSource, VehicleProfile, VehicleProvenance } from '../../shared/types';
import { KWH_PER_GGE } from '../../shared/units';
import { buildManualProfile, buildVehicleProfile } from '../vehicleProfile';
import { DRIVER_KG } from './classTables';

/** Entries needed before the fuel log corrects the model. */
export const MIN_LOG_ENTRIES = 3;
/** The fitted correction never moves MPG by more than this share. */
export const MAX_CORRECTION = 0.15;
export { KWH_PER_GGE };
/**
 * MPG multiplier for tires that aren't the ones the car was rated on. All-season and performance (summer) tires stay
 * at 1: the difference is small and varies by tire, so no precise-looking correction is made for them.
 */
export const TIRE_FACTOR: Record<NonNullable<OwnerTuning['tires']>, number> = {
  stock: 1,
  'all-season': 1,
  performance: 1,
  winter: 0.96,
  'all-terrain': 0.93,
};
const TIRE_NAME: Record<NonNullable<OwnerTuning['tires']>, string> = {
  stock: 'stock',
  'all-season': 'all-season',
  performance: 'performance (summer)',
  winter: 'winter',
  'all-terrain': 'all-terrain',
};
const isTireChoice = (x: unknown): x is NonNullable<OwnerTuning['tires']> => typeof x === 'string' && Object.hasOwn(TIRE_FACTOR, x);

const LB_PER_KG = 1 / 0.45359237;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * Device-storage key for a car's tuning and fuel log. Stable across rebuilds, VIN decodes and tuning (unlike
 * `VehicleProfile.id`): the EPA listing, or the manual entry's year, make, model and trim.
 */
export function carKey(v: VehicleProfile): string {
  const s = v.selection;
  if (s.epaId !== undefined) return `epa-${s.epaId}`;
  const slug = `${s.year}-${s.make}-${s.model}${s.trim ? `-${s.trim}` : ''}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `manual-${slug}`;
}

/** Whether the owner answered anything at all. */
export function hasAnswers(t: OwnerTuning | undefined): t is OwnerTuning {
  return Boolean(t && Object.values(t).some((x) => x !== undefined));
}

/** Feature answers only (not weight, horsepower or tires). */
const FEATURE_KEYS = ['regen', 'ecoMode', 'sportMode', 'manualShift', 'adaptiveCruise', 'chargeHold', 'autoHold'] as const;
export const answeredFeatures = (t: OwnerTuning | undefined) => FEATURE_KEYS.some((k) => t?.[k] !== undefined);

/**
 * True when weight and horsepower can be changed: the profile knows what it was built from. A VIN-decoded car saved
 * before phase 4 has no stored VIN facts, and rebuilding it from the EPA record alone would lose the VIN's power and
 * drivetrain, so it can't be rebuilt.
 */
export function canRetune(v: VehicleProfile): boolean {
  if (v.buildInput?.manual) return true;
  if (!v.epa) return false;
  return v.selection.source !== 'vin' || Boolean(v.buildInput?.vin);
}

/** Notes `tuneVehicle` adds to `assumptions`, so a profile that can't be rebuilt can drop them again. */
const TUNING_NOTE = /^(Real world: your fuel log|Tires: [a-z() -]+ tires roll harder|Your weight and horsepower could not be applied)/;

/** The model as rated: the real-world factor divided back out of the consumption curve. */
export function withoutRealWorld(v: VehicleProfile): VehicleProfile {
  const f = v.realWorldFactor;
  if (!finite(f) || f === 1) {
    // A log that matched the ratings exactly: nothing to divide out, only the provenance to drop.
    if (!v.provenance?.realWorld) return v;
    const provenance = { ...v.provenance };
    delete provenance.realWorld;
    return { ...v, realWorldFactor: undefined, provenance };
  }
  const provenance = v.provenance && { ...v.provenance };
  if (provenance) delete provenance.realWorld;
  return {
    ...v,
    realWorldFactor: undefined,
    constantSpeedConsumption: v.constantSpeedConsumption.map((p) => ({ ...p, per100km: p.per100km * f })),
    provenance,
  };
}

/** The profile as picked: no owner weight/horsepower, features or real-world factor. */
export function baseProfile(v: VehicleProfile): VehicleProfile {
  if (!v.tuning && !v.realWorldFactor && !v.provenance?.realWorld) return v;
  if (canRetune(v)) return rebuild(v, undefined);
  // Hand-made fixtures and old saves: only the parts that don't need a rebuild.
  const out = withoutRealWorld(v);
  const provenance = out.provenance && { ...out.provenance };
  if (provenance) delete provenance.features;
  return {
    ...out,
    tuning: undefined,
    provenance,
    id: v.id.replace(/-t[0-9a-z]+$/, ''),
    assumptions: out.assumptions.filter((a) => !TUNING_NOTE.test(a)),
  };
}

/** Where a car's baseline weight or horsepower came from before any "Tune for my car" override. */
export type SpecSource = 'epa' | 'vin' | 'owner' | 'estimate';

function specSource(p: ProvenanceSource | undefined): SpecSource {
  return p === 'epa' || p === 'vin' || p === 'owner' ? p : 'estimate';
}

/** Baseline curb weight (no driver), horsepower and where each figure came from, for the Tune panel. */
export function estimatesFor(v: VehicleProfile): {
  curbWeightLb: number;
  horsepower: number;
  weightSource: SpecSource;
  powerSource: SpecSource;
} {
  const b = baseProfile(v);
  const weightSource = specSource(b.provenance?.massKg);
  const powerSource = specSource(b.provenance?.peakPowerKw);
  // Prefer exact stored source figures when available so lb↔kg / hp↔kW rounding doesn't drift by 1.
  const exactWeight = weightSource === 'owner' ? b.buildInput?.manual?.curbWeightLb : undefined;
  const exactPower =
    powerSource === 'vin'
      ? b.buildInput?.vin?.horsepower
      : powerSource === 'owner'
        ? b.buildInput?.manual?.horsepower
        : undefined;
  return {
    curbWeightLb: finite(exactWeight) ? Math.round(exactWeight) : Math.round(((b.massKg - DRIVER_KG) * LB_PER_KG) / 10) * 10,
    horsepower: finite(exactPower) ? Math.round(exactPower) : Math.round(b.peakPowerKw / 0.7457),
    weightSource,
    powerSource,
  };
}

function rebuild(v: VehicleProfile, t: OwnerTuning | undefined): VehicleProfile {
  const owner = { curbWeightLb: t?.curbWeightLb, horsepower: t?.horsepower };
  let out: VehicleProfile;
  if (v.epa) {
    out = buildVehicleProfile(v.epa, v.buildInput?.vin, owner.curbWeightLb || owner.horsepower ? owner : undefined);
  } else {
    const manual = v.buildInput!.manual!;
    out = buildManualProfile({
      ...manual,
      curbWeightLb: owner.curbWeightLb ?? manual.curbWeightLb,
      horsepower: owner.horsepower ?? manual.horsepower,
    });
  }
  // Keep how the car was picked (a VIN decode, the user's own labels).
  return { ...out, selection: v.selection, buildInput: v.buildInput ?? out.buildInput };
}

/** Fuel the car used for an entry, in gallons of gasoline equivalent. */
const fuelGge = (e: FuelLogEntry) => (e.unit === 'kWh' ? e.amount / KWH_PER_GGE : e.amount);

/** The MPG (MPGe) an entry works out to. */
export function entryMpg(e: FuelLogEntry): number {
  return e.distanceMi / fuelGge(e);
}

/** Entries that can be trusted: positive numbers, and within 2x of what the model expected (typos, partial fills). */
export function usableEntries(log: readonly FuelLogEntry[] | undefined): FuelLogEntry[] {
  return (log ?? []).filter((e) => {
    if (!finite(e.distanceMi) || !finite(e.amount) || !finite(e.expectedMpg)) return false;
    if (e.distanceMi <= 0 || e.amount <= 0 || e.expectedMpg <= 0) return false;
    const ratio = entryMpg(e) / e.expectedMpg;
    return ratio >= 0.5 && ratio <= 2;
  });
}

export interface RealWorldFit {
  /** The bounded MPG multiplier, once there are enough entries. */
  factor?: number;
  /** The unbounded ratio of what the log shows to what the model expected. */
  raw?: number;
  /** Entries used, and how many more are needed (0 once fitted). */
  used: number;
  needed: number;
}

/** Fits one MPG multiplier: total fuel the model expected over total fuel used, bounded to +/-15%. */
export function fitRealWorld(log: readonly FuelLogEntry[] | undefined): RealWorldFit {
  const ok = usableEntries(log);
  const needed = Math.max(0, MIN_LOG_ENTRIES - ok.length);
  if (needed > 0) return { used: ok.length, needed };
  const expected = ok.reduce((s, e) => s + e.distanceMi / e.expectedMpg, 0);
  const used = ok.reduce((s, e) => s + fuelGge(e), 0);
  const raw = expected / used;
  return { factor: clamp(raw, 1 - MAX_CORRECTION, 1 + MAX_CORRECTION), raw, used: ok.length, needed: 0 };
}

/** A short stable hash for cache-separating ids. */
function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

/** Sanitizes the owner's answers: out-of-range numbers are dropped, never clamped into something they didn't say. */
export function cleanTuning(t: OwnerTuning | undefined): OwnerTuning | undefined {
  if (!t || typeof t !== 'object') return undefined;
  const out: OwnerTuning = {};
  if (finite(t.curbWeightLb) && t.curbWeightLb >= 800 && t.curbWeightLb <= 26_000) out.curbWeightLb = Math.round(t.curbWeightLb);
  if (finite(t.horsepower) && t.horsepower >= 20 && t.horsepower <= 2_500) out.horsepower = Math.round(t.horsepower);
  if (t.regen === 'none' || t.regen === 'fixed' || t.regen === 'levels' || t.regen === 'one-pedal') out.regen = t.regen;
  if (isTireChoice(t.tires)) out.tires = t.tires;
  for (const k of ['ecoMode', 'sportMode', 'manualShift', 'adaptiveCruise', 'chargeHold', 'autoHold'] as const) {
    if (typeof t[k] === 'boolean') out[k] = t[k];
  }
  return hasAnswers(out) ? out : undefined;
}

/**
 * The car as the owner described it: rebuilt with their weight and horsepower, carrying their feature answers, and
 * corrected by the fuel log (or their tires). Idempotent: call it on any profile, tuned or not.
 */
export function tuneVehicle(v: VehicleProfile, tuning?: OwnerTuning, log?: readonly FuelLogEntry[]): VehicleProfile {
  const t = cleanTuning(tuning);
  const fit = fitRealWorld(log);
  const tire = t?.tires ? TIRE_FACTOR[t.tires] : 1;
  const factor = fit.factor ?? tire;
  const learned = fit.factor !== undefined;
  if (!t && factor === 1 && !learned) return baseProfile(v);

  const specs = Boolean(t?.curbWeightLb || t?.horsepower);
  let out = specs && canRetune(v) ? rebuild(v, t) : baseProfile(v);
  const provenance: VehicleProvenance = { ...out.provenance };
  const notes: string[] = [];
  if (answeredFeatures(t)) provenance.features = 'owner';
  // A fitted log counts as learned even when it matches the ratings exactly (factor 1): the model was checked.
  if (learned || factor !== 1) {
    provenance.realWorld = learned ? 'learned' : 'owner';
    if (factor !== 1) {
      out = { ...out, constantSpeedConsumption: out.constantSpeedConsumption.map((p) => ({ ...p, per100km: p.per100km / factor })) };
    }
    const pct = Math.round(Math.abs(factor - 1) * 100);
    const capped = fit.raw !== undefined && Math.abs(fit.raw - factor) > 1e-6 ? ` (capped at ${Math.round(MAX_CORRECTION * 100)}%)` : '';
    notes.push(
      learned
        ? pct === 0
          ? `Real world: your fuel log (${fit.used} entries) matches the ratings, so the estimates stand as they are.`
          : `Real world: your fuel log (${fit.used} entries) shows about ${pct}% ${factor > 1 ? 'better' : 'worse'} mileage than the ratings predict, so every estimate is adjusted to match${capped}.`
        : `Tires: ${t?.tires ? TIRE_NAME[t.tires] : 'these'} tires roll harder than the ones the car was rated on, costing about ${pct}% in mileage.`,
    );
  }
  if (specs && !canRetune(v)) notes.push('Your weight and horsepower could not be applied to this saved car; pick it again to use them.');
  const sig = hash(JSON.stringify([t ?? null, Math.round(factor * 1000), learned ? fit.used : 0]));
  return {
    ...out,
    id: `${out.id}-t${sig}`,
    tuning: t,
    realWorldFactor: factor === 1 ? undefined : factor,
    provenance,
    assumptions: [...notes, ...out.assumptions],
  };
}
