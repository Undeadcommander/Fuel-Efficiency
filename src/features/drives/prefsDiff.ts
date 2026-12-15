/** How far the driver's setup is from the preset it started from: the count shown on the Preferences button. */
import { DEFAULT_DRIVE_PREFERENCES, DRIVE_PRESETS, type DrivePreferences, type DrivePresetId } from '../../engine/drives/preferences';
import { NORMAL_IMPORTANCE, SAFETY_CATEGORIES, type SafetyImportance } from '../../engine/drives/safety/weights';

/** Number of road preferences that differ from the base preset, plus safety categories not at Normal. */
export function changedSettingsCount(prefs: DrivePreferences, basePresetId: DrivePresetId, importance: SafetyImportance): number {
  const base = DRIVE_PRESETS.find((p) => p.id === basePresetId)?.prefs ?? DEFAULT_DRIVE_PREFERENCES;
  const roads = (Object.keys(base) as Array<keyof DrivePreferences>).filter((k) => prefs[k] !== base[k]).length;
  const safety = SAFETY_CATEGORIES.filter((c) => importance[c] !== NORMAL_IMPORTANCE).length;
  return roads + safety;
}
