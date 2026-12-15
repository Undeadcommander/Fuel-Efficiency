/**
 * "Your taste": what the driver's own ratings say about which roads they enjoy (Spirited drives V2).
 *
 * - learnTaste turns rated drives (stars + quick tags) into a weight per road feature in -1..1: positive = they rate
 *   drives with more of it higher. Shrunk toward 0 until there are a few ratings, so one drive can't swing it.
 * - tasteFactor scores a new drive against those weights: a 'practical' factor capped at TASTE_MAX_POINTS that never
 *   touches the fun/fuel balance, with one plain sentence naming the feature that mattered most. A drive the driver
 *   already rated simply carries its own rating.
 * - suggestPreference proposes a preference change when the pattern is strong; the driver accepts or dismisses it.
 * Pure: no I/O.
 */
import type { DriveRating, DriveTag } from '../../shared/api';
import type { RoadCharacter, SpiritedDrive } from '../../shared/types';
import type { Factor } from './fitModel';
import type { DrivePreferences } from './preferences';

export const TASTE_MAX_POINTS = 6;
/** Ratings needed before taste changes any score. */
export const MIN_TASTE_RATINGS = 3;
/** Ratings needed before a preference change is suggested. */
export const MIN_SUGGEST_RATINGS = 4;
/** Prior strength: weights are sum(signal * feature) / (ratings + SHRINK). */
const SHRINK = 2;
const SUGGEST_AT = 0.35;

export type TasteFeature = 'tight' | 'flowing' | 'twisty' | 'hills' | 'highway' | 'busy' | 'stops';

const clamp1 = (x: number) => Math.max(-1, Math.min(1, x));

/** Each feature in -1..1, 0 = an ordinary back road. */
export function tasteFeatures(c: RoadCharacter, lengthM: number): Record<TasteFeature, number> {
  const km = Math.max(1, lengthM / 1000);
  return {
    tight: clamp1((c.tightCornerShare - 0.25) / 0.25),
    flowing: clamp1((c.sweeperShare - 0.3) / 0.3),
    twisty: clamp1((c.curvatureDegPerKm - 150) / 150),
    hills: c.elevationKnown ? clamp1((c.elevationGainM / km - 15) / 15) : 0,
    highway: clamp1((c.motorwayShare - 0.1) / 0.2),
    busy: clamp1((c.urbanShare - 0.15) / 0.25),
    stops: clamp1((c.stopsPer10Km - 2) / 3),
  };
}

const FEATURES: readonly TasteFeature[] = ['tight', 'flowing', 'twisty', 'hills', 'highway', 'busy', 'stops'];

/** How each feature reads in a sentence ("…you've liked hilly drives"). */
const LABEL: Record<TasteFeature, string> = {
  tight: 'tight, technical',
  flowing: 'flowing, sweeping',
  twisty: 'very twisty',
  hills: 'hilly',
  highway: 'highway-heavy',
  busy: 'busy, built-up',
  stops: 'stop-heavy',
};

/** A tag says something specific: these nudge one feature down (or the whole rating up) regardless of the stars. */
const TAG_NUDGE: Partial<Record<DriveTag, Partial<Record<TasteFeature, number>>>> = {
  'too-busy': { busy: -1, stops: -0.5 },
  'too-many-stops': { stops: -1 },
  'too-much-for-car': { tight: -1, twisty: -0.5 },
};

export interface RatedDrive {
  id: string;
  character: RoadCharacter;
  lengthM: number;
  rating: DriveRating;
}

export interface TasteModel {
  /** Rated drives the model learned from. */
  ratings: number;
  weights: Record<TasteFeature, number>;
  /** Each rated drive's own rating, by drive id. */
  rated: ReadonlyMap<string, DriveRating>;
}

export function learnTaste(drives: readonly RatedDrive[]): TasteModel {
  const sums = Object.fromEntries(FEATURES.map((f) => [f, 0])) as Record<TasteFeature, number>;
  for (const d of drives) {
    const x = tasteFeatures(d.character, d.lengthM);
    const great = d.rating.tags.includes('great-roads') ? 0.3 : 0;
    const s = clamp1((d.rating.stars - 3) / 2 + great);
    for (const f of FEATURES) sums[f] += s * x[f];
    for (const t of d.rating.tags) for (const [f, v] of Object.entries(TAG_NUDGE[t] ?? {})) sums[f as TasteFeature] += 0.5 * (v as number);
  }
  const n = drives.length;
  const weights = Object.fromEntries(FEATURES.map((f) => [f, clamp1(sums[f] / (n + SHRINK))])) as Record<TasteFeature, number>;
  return { ratings: n, weights, rated: new Map(drives.map((d) => [d.id, d.rating])) };
}

const stars = (n: number) => `${n}★`;

/** The taste factor for one drive, or undefined when taste has nothing to say. */
export function tasteFactor(drive: SpiritedDrive, model: TasteModel | undefined, ownId?: string): Factor | undefined {
  if (!model) return undefined;
  const own = ownId ? model.rated.get(ownId) : undefined;
  if (own) {
    const pts = TASTE_MAX_POINTS * clamp1((own.stars - 3) / 2);
    return { key: 'taste', kind: 'practical', points: pts, text: `You rated this drive ${stars(own.stars)}.` };
  }
  if (model.ratings < MIN_TASTE_RATINGS) return undefined;
  const x = tasteFeatures(drive.character, drive.route.lengthM);
  let raw = 0;
  let top: { f: TasteFeature; c: number } | undefined;
  for (const f of FEATURES) {
    const c = model.weights[f] * x[f];
    raw += c;
    if (!top || Math.abs(c) > Math.abs(top.c)) top = { f, c };
  }
  const points = Math.max(-TASTE_MAX_POINTS, Math.min(TASTE_MAX_POINTS, raw * 6));
  if (!top || Math.abs(points) < 0.5) return undefined;
  const w = model.weights[top.f];
  const label = LABEL[top.f];
  const basis = `(from your ${model.ratings} ratings)`;
  const text =
    top.c > 0
      ? w > 0
        ? `Matches your taste: you've liked ${label} drives ${basis}.`
        : `Matches your taste: you rate ${label} drives low, and this one isn't ${basis}.`
      : w > 0
        ? `Less ${label} than the drives you rate highly ${basis}.`
        : `You tend to rate ${label} drives low, and this one is ${basis}.`;
  return { key: 'taste', kind: 'practical', points, text };
}

export interface TasteSuggestion {
  id: string;
  text: string;
  change: Partial<DrivePreferences>;
}

/** The strongest preference change the ratings support, skipping dismissed ones and ones already in effect. */
export function suggestPreference(model: TasteModel | undefined, prefs: DrivePreferences, dismissed: readonly string[]): TasteSuggestion | undefined {
  if (!model || model.ratings < MIN_SUGGEST_RATINGS) return undefined;
  const w = model.weights;
  const options: Array<TasteSuggestion & { strength: number }> = [];
  const add = (strength: number, s: TasteSuggestion) => {
    if (strength >= SUGGEST_AT && !dismissed.includes(s.id)) options.push({ ...s, strength });
  };
  if (prefs.roadCharacter !== 'technical')
    add(w.tight, { id: 'character-technical', text: 'You rate tight, technical drives highest. Prefer technical roads?', change: { roadCharacter: 'technical' } });
  if (prefs.roadCharacter !== 'flowing')
    add(w.flowing, { id: 'character-flowing', text: 'You rate flowing, sweeping drives highest. Prefer flowing roads?', change: { roadCharacter: 'flowing' } });
  if (prefs.hills !== 'mountain') add(w.hills, { id: 'hills-mountain', text: 'You rate hilly drives highest. Prefer mountain roads?', change: { hills: 'mountain' } });
  if (prefs.hills !== 'flat') add(-w.hills, { id: 'hills-flat', text: 'You rate flatter drives highest. Prefer flat roads?', change: { hills: 'flat' } });
  if (prefs.highways === 'ok') add(-w.highway, { id: 'highways-little', text: 'You rate drives with highway stretches low. Keep highways to a minimum?', change: { highways: 'little' } });
  options.sort((a, b) => b.strength - a.strength);
  const best = options[0];
  return best ? { id: best.id, text: best.text, change: best.change } : undefined;
}
