/**
 * Safety weights (how much each risk category counts) and the "hide high-risk drives" toggle, persisted per device.
 * The base split follows the drive preset (preferencesStore.basePresetId); choosing a preset resets the steps to
 * Normal (preferencesStore.setPreset calls resetImportance). Storage failures never break the app.
 */
import { create } from 'zustand';
import { askMap } from '../../map/mapDrawn';
import {
  DEFAULT_IMPORTANCE,
  sanitizeImportance,
  type Importance,
  type SafetyCategory,
  type SafetyImportance,
} from '../../../engine/drives/safety/weights';

export const SAFETY_STORAGE_KEY = 'throttle-coach.driveSafety.v1';

interface Persisted {
  importance: SafetyImportance;
  hideHighRisk: boolean;
}

interface SafetyState extends Persisted {
  setImportance: (category: SafetyCategory, level: Importance) => void;
  resetImportance: () => void;
  /** Replace every step at once (restoring the saved Custom setup). */
  replaceImportance: (importance: SafetyImportance) => void;
  setHideHighRisk: (hide: boolean) => void;
  /** Replace everything with a synced copy from the account. */
  replaceAll: (raw: unknown) => void;
}

/** Checks a saved copy (this device's or one synced from the account). Never throws. */
function parsePersisted(raw: unknown): Persisted {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Persisted, unknown>>;
  return { importance: sanitizeImportance(obj.importance), hideHighRisk: obj.hideHighRisk === true };
}

function load(): Persisted {
  try {
    const raw = window.localStorage.getItem(SAFETY_STORAGE_KEY);
    return parsePersisted(raw ? JSON.parse(raw) : undefined);
  } catch {
    return parsePersisted(undefined);
  }
}

function save(s: Persisted): void {
  try {
    window.localStorage.setItem(SAFETY_STORAGE_KEY, JSON.stringify({ importance: s.importance, hideHighRisk: s.hideHighRisk }));
  } catch {
    /* storage unavailable or full: keep working in memory */
  }
}

export const useSafetyStore = create<SafetyState>()((set, get) => ({
  ...load(),
  setImportance: (category, level) => {
    const next = { importance: { ...get().importance, [category]: level }, hideHighRisk: get().hideHighRisk };
    set(next);
    save(next);
  },
  resetImportance: () => {
    const next = { importance: { ...DEFAULT_IMPORTANCE }, hideHighRisk: get().hideHighRisk };
    set(next);
    save(next);
  },
  replaceImportance: (importance) => {
    const next = { importance: sanitizeImportance(importance), hideHighRisk: get().hideHighRisk };
    set(next);
    save(next);
  },
  setHideHighRisk: (hide) => {
    askMap(); // other drives may be on the map then
    const next = { importance: get().importance, hideHighRisk: hide };
    set(next);
    save(next);
  },
  replaceAll: (raw) => {
    const next = parsePersisted(raw);
    set(next);
    save(next);
  },
}));

/** What syncs with an account: exactly what this device saves. */
export function savedSafety(): Persisted {
  const s = useSafetyStore.getState();
  return { importance: s.importance, hideHighRisk: s.hideHighRisk };
}
