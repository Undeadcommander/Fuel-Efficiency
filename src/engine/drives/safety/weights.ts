/**
 * Safety weights for the spirited-drive risk score: how much each risk category counts.
 *
 * Every drive preset carries its own base split (percent, summing to 100). The driver tunes it with a five-step
 * "how much I care" control per category; each step multiplies that category's base share, and the result is
 * renormalized to 100%. All steps at "Normal" = exactly the preset's split. Pure.
 */
import type { DrivePresetId } from '../preferences';

export type SafetyCategory = 'weather' | 'traffic' | 'light' | 'road';

export const SAFETY_CATEGORIES: readonly SafetyCategory[] = ['weather', 'traffic', 'light', 'road'];

export const CATEGORY_LABEL: Record<SafetyCategory, string> = {
  weather: 'Weather',
  traffic: 'Traffic',
  light: 'Light',
  road: 'Road & car',
};

export const CATEGORY_HINT: Record<SafetyCategory, string> = {
  weather: 'Wet or icy roads (now and from recent rain), snow, fog, wind gusts, storms and official weather alerts.',
  traffic: 'Live crashes and closures, live delays on the drive, and how busy its roads usually are at that hour.',
  light: 'Darkness, dusk and dawn (wildlife is most active), and low sun shining straight down the road.',
  road: 'How demanding the drive is (tight corners, steep descents, gravel) for your car, its tires and your driving style.',
};

/** 0 = Ignore, 1 = Low, 2 = Normal, 3 = High, 4 = Top. */
export type Importance = 0 | 1 | 2 | 3 | 4;
export const IMPORTANCE_LABELS = ['Ignore', 'Low', 'Normal', 'High', 'Top'] as const;
export const NORMAL_IMPORTANCE: Importance = 2;
/** Multiplier on the preset's base share for each step. */
export const IMPORTANCE_MULTIPLIER: Record<Importance, number> = { 0: 0, 1: 0.5, 2: 1, 3: 1.6, 4: 2.4 };

export type SafetyImportance = Record<SafetyCategory, Importance>;
/** Percent per category; sums to 100 (or all 0 when every category is ignored). */
export type SafetyWeights = Record<SafetyCategory, number>;

export const DEFAULT_IMPORTANCE: SafetyImportance = { weather: 2, traffic: 2, light: 2, road: 2 };

/**
 * Each preset's base split. Twisties and Mountain lean on road & car (wet hairpins and long descents punish
 * mistakes); Scenic leans on light (the views need daylight) and traffic (tourists on the same roads).
 */
export const PRESET_SAFETY_WEIGHTS: Record<DrivePresetId, SafetyWeights> = {
  balanced: { weather: 35, traffic: 25, light: 20, road: 20 },
  twisties: { weather: 35, traffic: 15, light: 20, road: 30 },
  mountain: { weather: 40, traffic: 10, light: 20, road: 30 },
  scenic: { weather: 30, traffic: 30, light: 30, road: 10 },
  easy: { weather: 35, traffic: 30, light: 20, road: 15 },
};

/** Why a preset splits the score the way it does. */
export const PRESET_WEIGHT_REASON: Record<DrivePresetId, string> = {
  balanced: 'An even split, weather first.',
  twisties: 'Road & car counts more: tight corners punish mistakes, more so in the wet.',
  mountain: 'Weather and road & car count more: it gets colder with altitude, and long descents work the brakes.',
  scenic: 'Light and traffic count more: the views need daylight, and scenic roads draw tourists.',
  easy: 'Traffic counts more: a relaxed drive is about quiet roads.',
};

/** Effective percentages: base share x importance multiplier, renormalized to 100 (whole numbers, exact sum). */
export function effectiveWeights(base: SafetyWeights, importance: SafetyImportance): SafetyWeights {
  const raw = SAFETY_CATEGORIES.map((c) => Math.max(0, base[c]) * IMPORTANCE_MULTIPLIER[importance[c]]);
  const total = raw.reduce((s, x) => s + x, 0);
  if (total <= 0) return { weather: 0, traffic: 0, light: 0, road: 0 };
  // Largest-remainder rounding so the shown percentages always add up to exactly 100.
  const exact = raw.map((x) => (x / total) * 100);
  const floors = exact.map(Math.floor);
  let left = 100 - floors.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] += 1;
    left -= 1;
  }
  return { weather: floors[0], traffic: floors[1], light: floors[2], road: floors[3] };
}

export const isDefaultImportance = (imp: SafetyImportance): boolean => SAFETY_CATEGORIES.every((c) => imp[c] === NORMAL_IMPORTANCE);

export const allIgnored = (imp: SafetyImportance): boolean => SAFETY_CATEGORIES.every((c) => imp[c] === 0);

/** Coerces untrusted (localStorage) data to valid importance steps, filling gaps with Normal. Never throws. */
export function sanitizeImportance(raw: unknown): SafetyImportance {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const step = (v: unknown): Importance => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 4 ? (v as Importance) : NORMAL_IMPORTANCE);
  return { weather: step(r.weather), traffic: step(r.traffic), light: step(r.light), road: step(r.road) };
}
