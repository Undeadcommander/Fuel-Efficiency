/** Spirited-drive preferences, persisted per device (WORKSTREAM D). Storage failures never break the app. */
import { create } from 'zustand';
import {
  DEFAULT_DRIVE_PREFERENCES,
  DEFAULT_DRIVE_PRESET,
  DRIVE_PRESETS,
  matchesPreset,
  sanitizePreferences,
  type DrivePreferences,
  type DrivePresetId,
} from '../../engine/drives/preferences';
import { useSafetyStore } from './conditions/safetyStore';

export const DRIVE_PREFS_STORAGE_KEY = 'throttle-coach.drivePrefs.v1';

export type PresetSelection = DrivePresetId | 'custom';

interface PersistedPrefs {
  presetId: PresetSelection;
  prefs: DrivePreferences;
  /** Last preset picked (or matched); what "Reset to preset" returns to. */
  basePresetId: DrivePresetId;
}

interface PreferencesState extends PersistedPrefs {
  setPreset: (id: DrivePresetId) => void;
  update: (partial: Partial<DrivePreferences>) => void;
  /** Back to the preset the prefs started from (the matching one, else the last chosen, else the default). */
  resetToPreset: () => void;
}

const presetPrefs = (id: DrivePresetId): DrivePreferences => ({
  ...(DRIVE_PRESETS.find((p) => p.id === id)?.prefs ?? DEFAULT_DRIVE_PREFERENCES),
});

export function detectPreset(prefs: DrivePreferences): PresetSelection {
  return DRIVE_PRESETS.find((p) => matchesPreset(prefs, p.id))?.id ?? 'custom';
}

function load(): PersistedPrefs {
  const fallback: PersistedPrefs = { presetId: DEFAULT_DRIVE_PRESET, prefs: presetPrefs(DEFAULT_DRIVE_PRESET), basePresetId: DEFAULT_DRIVE_PRESET };
  try {
    const raw = window.localStorage.getItem(DRIVE_PREFS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as { basePresetId?: unknown; prefs?: unknown };
    const prefs = sanitizePreferences(obj.prefs);
    // The label always follows the values (presets may change between releases); the base preset is only a memory.
    const presetId = detectPreset(prefs);
    const base = DRIVE_PRESETS.find((p) => p.id === obj.basePresetId)?.id;
    return { presetId, prefs, basePresetId: presetId === 'custom' ? (base ?? DEFAULT_DRIVE_PRESET) : presetId };
  } catch {
    return fallback;
  }
}

function save(s: PersistedPrefs): void {
  try {
    window.localStorage.setItem(DRIVE_PREFS_STORAGE_KEY, JSON.stringify({ presetId: s.presetId, prefs: s.prefs, basePresetId: s.basePresetId }));
  } catch {
    /* storage unavailable or full: keep working in memory */
  }
}

const initialPrefs = load();

export const usePreferencesStore = create<PreferencesState>()((set, get) => ({
  ...initialPrefs,
  setPreset: (id) => {
    const next: PersistedPrefs = { presetId: id, prefs: presetPrefs(id), basePresetId: id };
    set(next);
    save(next);
    // A preset also loads its own safety weights (each preset's base split, all steps back to Normal).
    useSafetyStore.getState().resetImportance();
  },
  update: (partial) => {
    const prefs = { ...get().prefs, ...partial };
    const presetId = detectPreset(prefs);
    const next: PersistedPrefs = { presetId, prefs, basePresetId: presetId === 'custom' ? get().basePresetId : presetId };
    set(next);
    save(next);
  },
  resetToPreset: () => {
    const id = get().basePresetId;
    const next: PersistedPrefs = { presetId: id, prefs: presetPrefs(id), basePresetId: id };
    set(next);
    save(next);
  },
}));
