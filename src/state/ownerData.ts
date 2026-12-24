/**
 * The owner's "Tune for my car" answers and fuel log, per car (personalization phase 4). Kept on this device and,
 * when signed in, synced with the account (src/features/account/accountSync.ts). Keyed by `carKey` so the answers
 * follow the car through re-picks, VIN decodes and rebuilds. The app store applies them in `setVehicle`.
 */
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { cleanTuning } from '../engine/vehicleData/tuning';
import type { FuelLogEntry, OwnerTuning } from '../shared/types';

export interface OwnerDataState {
  tuning: Record<string, OwnerTuning>;
  fuelLog: Record<string, FuelLogEntry[]>;
  /** Saves (or, with no answers left, forgets) a car's tuning. */
  saveTuning: (key: string, tuning: OwnerTuning | undefined) => void;
  /** Adds an entry (a fresh id is assigned) and returns it. */
  addLogEntry: (key: string, entry: Omit<FuelLogEntry, 'id'>) => FuelLogEntry;
  removeLogEntry: (key: string, id: string) => void;
  /** Forgets a car's fuel log (and with it the learned correction). */
  clearLog: (key: string) => void;
  /** The same car under another name (its owner corrected it): its answers and log go along, unless that name has its own. */
  renameCar: (from: string, to: string) => void;
}

/** At most this many entries per car are kept (newest first). */
export const MAX_LOG_ENTRIES = 100;

const finite = (x: unknown, lo: number, hi: number): x is number => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;

/** Structural check for a stored entry (storage can hold anything). */
export function isFuelLogEntry(e: unknown): e is FuelLogEntry {
  if (!e || typeof e !== 'object') return false;
  const o = e as Partial<FuelLogEntry>;
  return (
    typeof o.id === 'string' &&
    typeof o.date === 'string' &&
    (o.kind === 'fill-up' || o.kind === 'trip') &&
    (o.unit === 'gal' || o.unit === 'kWh') &&
    finite(o.distanceMi, 0.1, 5_000) &&
    finite(o.amount, 0.01, 1_000) &&
    finite(o.expectedMpg, 1, 500)
  );
}

let storageFailed = false;
/** True when the last save couldn't reach device storage (kept for this visit only). */
export const ownerStorageFailed = () => storageFailed;
/** Appended to "saved" messages when the browser isn't keeping data. */
export const unsavedNote = () => (storageFailed ? ' This browser isn’t saving data right now, so it lasts until you close the page.' : '');

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export const useOwnerData = create<OwnerDataState>()(
  persist(
    (set, get) => ({
      tuning: {},
      fuelLog: {},
      saveTuning: (key, tuning) => {
        const clean = cleanTuning(tuning);
        const next = { ...get().tuning };
        if (clean) next[key] = clean;
        else delete next[key];
        set({ tuning: next });
      },
      addLogEntry: (key, entry) => {
        const full: FuelLogEntry = { ...entry, id: newId() };
        if (!isFuelLogEntry(full)) throw new Error('Fuel log entry out of range');
        const list = [full, ...(get().fuelLog[key] ?? [])].slice(0, MAX_LOG_ENTRIES);
        set({ fuelLog: { ...get().fuelLog, [key]: list } });
        return full;
      },
      removeLogEntry: (key, id) => {
        const list = (get().fuelLog[key] ?? []).filter((e) => e.id !== id);
        const next = { ...get().fuelLog };
        if (list.length) next[key] = list;
        else delete next[key];
        set({ fuelLog: next });
      },
      clearLog: (key) => {
        const next = { ...get().fuelLog };
        delete next[key];
        set({ fuelLog: next });
      },
      renameCar: (from, to) => {
        const moved = <T,>(all: Record<string, T>): Record<string, T> => {
          if (from === to || !(from in all) || to in all) return all;
          const { [from]: own, ...rest } = all;
          return { ...rest, [to]: own };
        };
        const { tuning, fuelLog } = get();
        set({ tuning: moved(tuning), fuelLog: moved(fuelLog) });
      },
    }),
    {
      name: 'throttle-coach-owner',
      version: 1,
      storage: createJSONStorage(() => {
        // Private mode, blocked storage or a full quota: keep the data in memory for this visit instead of throwing
        // out of a save (the in-memory state already changed, so a throw would leave the UI out of step).
        const mem = new Map<string, string>();
        let local: Storage | undefined;
        try {
          const probe = '__tc_owner_probe__';
          localStorage.setItem(probe, '1');
          localStorage.removeItem(probe);
          local = localStorage;
        } catch {
          storageFailed = true;
        }
        return {
          getItem: (k: string) => mem.get(k) ?? local?.getItem(k) ?? null,
          setItem: (k: string, v: string) => {
            try {
              if (!local) throw new Error('no storage');
              local.setItem(k, v);
              mem.delete(k);
              storageFailed = false;
            } catch {
              mem.set(k, v);
              storageFailed = true;
            }
          },
          removeItem: (k: string) => {
            mem.delete(k);
            try {
              local?.removeItem(k);
            } catch {
              // nothing stored to forget
            }
          },
        };
      }),
      partialize: (s) => ({ tuning: s.tuning, fuelLog: s.fuelLog }),
      // Whatever is stored is checked entry by entry: a bad save never breaks the app.
      merge: (persisted, current) => ({ ...current, ...sanitizeOwnerData(persisted) }),
    },
  ),
);

/** Checks stored or synced owner data entry by entry: a bad save never breaks the app. */
export function sanitizeOwnerData(raw: unknown): Pick<OwnerDataState, 'tuning' | 'fuelLog'> {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Partial<OwnerDataState>;
  const tuning: Record<string, OwnerTuning> = {};
  for (const [k, t] of Object.entries(p.tuning && typeof p.tuning === 'object' ? p.tuning : {})) {
    const clean = cleanTuning(t && typeof t === 'object' ? (t as OwnerTuning) : undefined);
    if (clean) tuning[k] = clean;
  }
  const fuelLog: Record<string, FuelLogEntry[]> = {};
  for (const [k, list] of Object.entries(p.fuelLog && typeof p.fuelLog === 'object' ? p.fuelLog : {})) {
    const ok = Array.isArray(list) ? list.filter(isFuelLogEntry).slice(0, MAX_LOG_ENTRIES) : [];
    if (ok.length) fuelLog[k] = ok;
  }
  return { tuning, fuelLog };
}

/** What syncs with an account (the same fields saved on this device). */
export const savedOwnerData = (): Pick<OwnerDataState, 'tuning' | 'fuelLog'> => {
  const s = useOwnerData.getState();
  return { tuning: s.tuning, fuelLog: s.fuelLog };
};

/** Replaces the owner data with a synced copy (checked like a device save). */
export function applySavedOwnerData(raw: unknown): void {
  useOwnerData.setState(sanitizeOwnerData(raw));
}
