/** The current effective risk weights (preset base x the driver's steps). Stable between renders: risk timelines memoize on it. */
import { useMemo } from 'react';
import { effectiveWeights, PRESET_SAFETY_WEIGHTS, type SafetyWeights } from '../../../engine/drives/safety/weights';
import { usePreferencesStore } from '../preferencesStore';
import { useSafetyStore } from './safetyStore';

export function useSafetyWeights(): SafetyWeights {
  const basePresetId = usePreferencesStore((s) => s.basePresetId);
  const importance = useSafetyStore((s) => s.importance);
  return useMemo(() => effectiveWeights(PRESET_SAFETY_WEIGHTS[basePresetId], importance), [basePresetId, importance]);
}
