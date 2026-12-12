import { describe, expect, it } from 'vitest';
import { DRIVE_PRESETS } from '../preferences';
import {
  allIgnored,
  DEFAULT_IMPORTANCE,
  effectiveWeights,
  isDefaultImportance,
  PRESET_SAFETY_WEIGHTS,
  SAFETY_CATEGORIES,
  sanitizeImportance,
  type SafetyImportance,
} from './weights';

const sum = (w: Record<string, number>) => Object.values(w).reduce((a, b) => a + b, 0);

describe('safety weights', () => {
  it('gives every drive preset its own split that sums to 100', () => {
    for (const p of DRIVE_PRESETS) {
      expect(sum(PRESET_SAFETY_WEIGHTS[p.id])).toBe(100);
    }
    // Twisties leans on road & car more than Balanced; Scenic leans on light.
    expect(PRESET_SAFETY_WEIGHTS.twisties.road).toBeGreaterThan(PRESET_SAFETY_WEIGHTS.balanced.road);
    expect(PRESET_SAFETY_WEIGHTS.scenic.light).toBeGreaterThan(PRESET_SAFETY_WEIGHTS.balanced.light);
  });

  it('returns exactly the preset split when every step is Normal', () => {
    expect(effectiveWeights(PRESET_SAFETY_WEIGHTS.twisties, DEFAULT_IMPORTANCE)).toEqual(PRESET_SAFETY_WEIGHTS.twisties);
  });

  it('raises a category set to Top and still sums to exactly 100', () => {
    const imp: SafetyImportance = { ...DEFAULT_IMPORTANCE, weather: 4 };
    const w = effectiveWeights(PRESET_SAFETY_WEIGHTS.balanced, imp);
    expect(w.weather).toBeGreaterThan(PRESET_SAFETY_WEIGHTS.balanced.weather);
    expect(sum(w)).toBe(100);
    for (const c of SAFETY_CATEGORIES) expect(Number.isInteger(w[c])).toBe(true);
  });

  it('drops an ignored category to 0% and redistributes the rest', () => {
    const w = effectiveWeights(PRESET_SAFETY_WEIGHTS.balanced, { ...DEFAULT_IMPORTANCE, traffic: 0 });
    expect(w.traffic).toBe(0);
    expect(sum(w)).toBe(100);
  });

  it('is all zeros when every category is ignored', () => {
    const imp: SafetyImportance = { weather: 0, traffic: 0, light: 0, road: 0 };
    expect(allIgnored(imp)).toBe(true);
    expect(sum(effectiveWeights(PRESET_SAFETY_WEIGHTS.balanced, imp))).toBe(0);
  });

  it('sanitizes stored steps', () => {
    expect(sanitizeImportance(null)).toEqual(DEFAULT_IMPORTANCE);
    expect(sanitizeImportance({ weather: 4, traffic: 9, light: 'x', road: 1.5 })).toEqual({ weather: 4, traffic: 2, light: 2, road: 2 });
    expect(isDefaultImportance(DEFAULT_IMPORTANCE)).toBe(true);
    expect(isDefaultImportance({ ...DEFAULT_IMPORTANCE, road: 3 })).toBe(false);
  });
});
