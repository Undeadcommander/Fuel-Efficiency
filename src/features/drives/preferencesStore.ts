/** Spirited-drive preferences, persisted per device. Storage failures never break the app. */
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
import { sanitizeImportance, type SafetyImportance } from '../../engine/drives/safety/weights';
import { askMap } from '../map/mapDrawn';
import { useSafetyStore } from './conditions/safetyStore';

export const DRIVE_PREFS_STORAGE_KEY = 'throttle-coach.drivePrefs.v1';

export type PresetSelection = DrivePresetId | 'custom';

/**
 * The driver's own setup, kept apart from the presets so switching to a preset and back never loses it. It changes
 * only when the driver presses "Save as Custom" (saveCustom).
 */
export interface CustomSetup {
  prefs: DrivePreferences;
  /** The preset the setup started from: it sets the safety weights' base split. */
  basePresetId: DrivePresetId;
  importance: SafetyImportance;
}

interface PersistedPrefs {
  presetId: PresetSelection;
  prefs: DrivePreferences;
  /** Last preset picked (or matched); what "Reset to preset" returns to. */
  basePresetId: DrivePresetId;
  /** The saved Custom setup; null until the driver first saves one. */
  custom: CustomSetup | null;
}

interface PreferencesState extends PersistedPrefs {
  setPreset: (id: DrivePresetId) => void;
  update: (partial: Partial<DrivePreferences>) => void;
  /** Back to the preset the prefs started from (the matching one, else the last chosen, else the default). */
  resetToPreset: () => void;
  /** Load the saved Custom setup (preferences and safety weights). No-op when nothing is saved yet. */
  applyCustom: () => void;
  /** Save the current preferences and safety weights as the Custom setup, replacing any saved one. */
  saveCustom: () => void;
  /** Replace everything with a synced copy from the account (checked like a device save). */
  replaceAll: (raw: unknown) => void;
}

const presetPrefs = (id: DrivePresetId): DrivePreferences => ({
  ...(DRIVE_PRESETS.find((p) => p.id === id)?.prefs ?? DEFAULT_DRIVE_PREFERENCES),
});

export function detectPreset(prefs: DrivePreferences): PresetSelection {
  return DRIVE_PRESETS.find((p) => matchesPreset(prefs, p.id))?.id ?? 'custom';
}

const findPreset = (id: unknown): DrivePresetId | undefined => DRIVE_PRESETS.find((p) => p.id === id)?.id;

function loadCustom(raw: unknown): CustomSetup | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { prefs?: unknown; basePresetId?: unknown; importance?: unknown };
  if (!obj.prefs || typeof obj.prefs !== 'object') return null;
  return {
    prefs: sanitizePreferences(obj.prefs),
    basePresetId: findPreset(obj.basePresetId) ?? DEFAULT_DRIVE_PRESET,
    importance: sanitizeImportance(obj.importance),
  };
}

const currentImportance = (): SafetyImportance => ({ ...useSafetyStore.getState().importance });

function fallbackPrefs(): PersistedPrefs {
  return {
    presetId: DEFAULT_DRIVE_PRESET,
    prefs: presetPrefs(DEFAULT_DRIVE_PRESET),
    basePresetId: DEFAULT_DRIVE_PRESET,
    custom: null,
  };
}

/** Checks a saved copy (this device's or one synced from the account). Never throws. */
function parsePersisted(parsed: unknown): PersistedPrefs {
  if (!parsed || typeof parsed !== 'object') return fallbackPrefs();
  const obj = parsed as { basePresetId?: unknown; prefs?: unknown; custom?: unknown };
  const prefs = sanitizePreferences(obj.prefs);
  // The label always follows the values (presets may change between releases); the base preset is only a memory.
  const presetId = detectPreset(prefs);
  const base = findPreset(obj.basePresetId);
  const basePresetId = presetId === 'custom' ? (base ?? DEFAULT_DRIVE_PRESET) : presetId;
  // Saves from before the Custom slot existed: an off-preset set of values (the driver's own) becomes Custom.
  const custom = loadCustom(obj.custom) ?? (presetId === 'custom' ? { prefs, basePresetId, importance: currentImportance() } : null);
  return { presetId, prefs, basePresetId, custom };
}

function load(): PersistedPrefs {
  try {
    const raw = window.localStorage.getItem(DRIVE_PREFS_STORAGE_KEY);
    return raw ? parsePersisted(JSON.parse(raw)) : fallbackPrefs();
  } catch {
    return fallbackPrefs();
  }
}

function save(s: PersistedPrefs): void {
  try {
    window.localStorage.setItem(
      DRIVE_PREFS_STORAGE_KEY,
      JSON.stringify({ presetId: s.presetId, prefs: s.prefs, basePresetId: s.basePresetId, custom: s.custom }),
    );
  } catch {
    /* storage unavailable or full: keep working in memory */
  }
}

const persisted = (s: PersistedPrefs): PersistedPrefs => ({
  presetId: s.presetId,
  prefs: s.prefs,
  basePresetId: s.basePresetId,
  custom: s.custom,
});

const initialPrefs = load();

export const usePreferencesStore = create<PreferencesState>()((set, get) => {
  const commit = (next: PersistedPrefs) => {
    set(next);
    save(next);
  };
  /** By the user: other drives may be on the map then. */
  const pick = (next: PersistedPrefs) => {
    askMap();
    commit(next);
  };
  return {
    ...initialPrefs,
    setPreset: (id) => {
      pick({ presetId: id, prefs: presetPrefs(id), basePresetId: id, custom: get().custom });
      // A preset also loads its own safety weights (each preset's base split, all steps back to Normal).
      useSafetyStore.getState().resetImportance();
    },
    update: (partial) => {
      const prefs = { ...get().prefs, ...partial };
      const presetId = detectPreset(prefs);
      const basePresetId = presetId === 'custom' ? get().basePresetId : presetId;
      pick({ presetId, prefs, basePresetId, custom: get().custom });
    },
    resetToPreset: () => {
      const id = get().basePresetId;
      pick({ presetId: id, prefs: presetPrefs(id), basePresetId: id, custom: get().custom });
    },
    applyCustom: () => {
      const custom = get().custom;
      if (!custom) return;
      pick({ presetId: detectPreset(custom.prefs), prefs: { ...custom.prefs }, basePresetId: custom.basePresetId, custom });
      useSafetyStore.getState().replaceImportance(custom.importance);
    },
    saveCustom: () => {
      const s = get();
      commit({ ...persisted(s), custom: { prefs: { ...s.prefs }, basePresetId: s.basePresetId, importance: currentImportance() } });
    },
    replaceAll: (raw) => commit(parsePersisted(raw)),
  };
});

const samePrefs = (a: DrivePreferences, b: DrivePreferences): boolean =>
  (Object.keys(a) as Array<keyof DrivePreferences>).every((k) => a[k] === b[k]);

/** True when the current preferences and safety weights are exactly the saved Custom setup. */
export function isOnCustom(custom: CustomSetup | null, prefs: DrivePreferences, importance: SafetyImportance): boolean {
  if (!custom || !samePrefs(custom.prefs, prefs)) return false;
  return (Object.keys(custom.importance) as Array<keyof SafetyImportance>).every((k) => custom.importance[k] === importance[k]);
}

/** What syncs with an account: exactly what this device saves. */
export const savedDrivePrefs = (): PersistedPrefs => persisted(usePreferencesStore.getState());
