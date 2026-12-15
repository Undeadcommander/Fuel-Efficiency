/**
 * The signed-in driver's saved and driven drives (Spirited drives V2). The account is the source of truth; this
 * device keeps a copy per account so cards and "Your taste" show instantly, and changes apply optimistically (undone,
 * with a message, if the server refuses). Saving and rating need an account (requireAccount opens sign-in).
 */
import { create } from 'zustand';
import { ApiRequestError } from '../../../api/client';
import type { DriveRating, DriveTag, MyDrive } from '../../../shared/api';
import { driveKey, MY_DRIVE_MAX_POINTS, sanitizeMyDrive } from '../../../shared/myDrive';
import type { RoutePoint, SpiritedDrive } from '../../../shared/types';
import { isSignedOutError } from '../../account/accountApi';
import { useSessionStore } from '../../account/sessionStore';
import { myDrivesApi } from './myDrivesApi';

export const MY_DRIVES_CACHE_KEY = 'throttle-coach.myDrives.v1';
export const TASTE_SETTINGS_KEY = 'throttle-coach.taste.v1';

interface TasteSettings {
  /** Ratings change scores ("Your taste"). */
  learning: boolean;
  /** Ratings before this time are ignored (Reset). */
  resetAt: number;
  /** Suggestion ids the driver said no to. */
  dismissed: string[];
}

interface MyDrivesState extends TasteSettings {
  /** The account these drives belong to. */
  userId?: string;
  drives: Record<string, MyDrive>;
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** The spirited drive last sent to the planner, so the plan screen can offer "I drove it". */
  lastPlanned?: { drive: SpiritedDrive; id: string };
  /** The last change that failed, in plain words. */
  error?: string;
  load: () => Promise<void>;
  /** `id` defaults to driveKey(drive); pass the MyDrive id for a stored copy (its thinned path has another key). */
  toggleSave: (drive: SpiritedDrive, id?: string) => Promise<void>;
  markDriven: (drive: SpiritedDrive, rating: { stars: DriveRating['stars']; tags: DriveTag[] }, id?: string) => Promise<void>;
  /** Forget a drive entirely (saved flag, history and rating). */
  remove: (id: string) => Promise<void>;
  setLearning: (on: boolean) => void;
  resetTaste: () => void;
  dismissSuggestion: (id: string) => void;
  clearError: () => void;
}

function readJson(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}
function writeJson(key: string, value: unknown): void {
  try {
    if (value === undefined) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the account still has everything */
  }
}

function loadTasteSettings(): TasteSettings {
  const o = (readJson(TASTE_SETTINGS_KEY) ?? {}) as Partial<TasteSettings>;
  return {
    learning: o.learning !== false,
    resetAt: typeof o.resetAt === 'number' && Number.isFinite(o.resetAt) ? o.resetAt : 0,
    dismissed: Array.isArray(o.dismissed) ? o.dismissed.filter((x): x is string => typeof x === 'string').slice(0, 50) : [],
  };
}

function loadCache(userId: string | undefined): Record<string, MyDrive> {
  const c = readJson(MY_DRIVES_CACHE_KEY) as { userId?: unknown; drives?: unknown } | undefined;
  if (!userId || !c || c.userId !== userId || !Array.isArray(c.drives)) return {};
  const out: Record<string, MyDrive> = {};
  for (const raw of c.drives) {
    const d = sanitizeMyDrive(raw);
    if (d) out[d.id] = d;
  }
  return out;
}

/** A copy of a found drive small enough to keep: path thinned, live traffic dropped (stale by the next visit). */
export function snapshotDrive(drive: SpiritedDrive): SpiritedDrive {
  const pts = drive.route.points;
  let points: RoutePoint[] = pts;
  if (pts.length > MY_DRIVE_MAX_POINTS) {
    points = [];
    const step = (pts.length - 1) / (MY_DRIVE_MAX_POINTS - 1);
    for (let i = 0; i < MY_DRIVE_MAX_POINTS; i++) points.push(pts[Math.round(i * step)]);
  }
  return { ...drive, route: { ...drive.route, points, traffic: [], trafficDelayS: 0 } };
}

const errorText = (err: unknown, fallback: string) =>
  err instanceof ApiRequestError && err.status >= 400 && err.status < 500 && err.status !== 401 ? err.message : fallback;

const session = () => useSessionStore.getState().session;

export const useMyDrives = create<MyDrivesState>()((set, get) => {
  const persist = () => {
    const { userId, drives } = get();
    writeJson(MY_DRIVES_CACHE_KEY, userId ? { userId, drives: Object.values(drives) } : undefined);
  };
  const saveSettings = () => {
    const { learning, resetAt, dismissed } = get();
    writeJson(TASTE_SETTINGS_KEY, { learning, resetAt, dismissed });
  };
  const setDrive = (d: MyDrive | undefined, id: string) => {
    const drives = { ...get().drives };
    if (d) drives[id] = d;
    else delete drives[id];
    set({ drives });
    persist();
  };

  /** Apply locally now, then on the server; undo on failure. */
  async function commit(id: string, next: MyDrive | undefined, failMessage: string): Promise<void> {
    const s = session();
    if (!s) return;
    const before = get().drives[id];
    setDrive(next, id);
    set({ error: undefined });
    try {
      if (next) {
        const r = await myDrivesApi.put(s.token, next);
        if (!r.applied) setDrive(sanitizeMyDrive(r.drive), id);
      } else await myDrivesApi.remove(s.token, id);
    } catch (err) {
      if (isSignedOutError(err)) {
        useSessionStore.getState().expire();
        return;
      }
      setDrive(before, id);
      set({ error: errorText(err, failMessage) });
    }
  }

  const userId0 = session()?.user.id;
  return {
    ...loadTasteSettings(),
    userId: userId0,
    drives: loadCache(userId0),
    status: 'idle',
    load: async () => {
      const s = session();
      if (!s) return;
      set({ status: 'loading' });
      const startedAt = Date.now();
      try {
        const { drives } = await myDrivesApi.list(s.token);
        if (session()?.user.id !== s.user.id) return;
        const byId: Record<string, MyDrive> = {};
        for (const raw of drives) {
          const d = sanitizeMyDrive(raw);
          if (d) byId[d.id] = d;
        }
        // A change made here while the list was loading (e.g. the Save that asked for sign-in) wins.
        for (const d of Object.values(get().drives)) {
          const remote = byId[d.id];
          if (remote ? d.updatedAt > remote.updatedAt : d.updatedAt >= startedAt) byId[d.id] = d;
        }
        set({ drives: byId, status: 'ready' });
        persist();
      } catch (err) {
        if (isSignedOutError(err)) useSessionStore.getState().expire();
        set({ status: 'error' });
      }
    },
    toggleSave: async (drive, id = driveKey(drive)) => {
      const cur = get().drives[id];
      const now = Date.now();
      if (cur?.saved) {
        const next: MyDrive | undefined = cur.drivenCount > 0 ? { ...cur, saved: false, savedAt: undefined, updatedAt: now } : undefined;
        if (next) delete next.savedAt;
        await commit(id, next, 'Couldn’t remove this drive from your saved drives. Please try again.');
      } else {
        const next: MyDrive = cur
          ? { ...cur, saved: true, savedAt: now, updatedAt: now }
          : { id, drive: snapshotDrive(drive), saved: true, savedAt: now, drivenCount: 0, updatedAt: now };
        await commit(id, next, 'Couldn’t save this drive. Please try again.');
      }
    },
    markDriven: async (drive, r, id = driveKey(drive)) => {
      const cur = get().drives[id];
      const now = Date.now();
      const base: MyDrive = cur ?? { id, drive: snapshotDrive(drive), saved: false, drivenCount: 0, updatedAt: now };
      const next: MyDrive = {
        ...base,
        drivenCount: base.drivenCount + 1,
        lastDrivenAt: now,
        rating: { stars: r.stars, tags: [...new Set(r.tags)], at: now },
        updatedAt: now,
      };
      await commit(id, next, 'Couldn’t save your rating. Please try again.');
    },
    remove: async (id) => commit(id, undefined, 'Couldn’t remove this drive. Please try again.'),
    setLearning: (learning) => {
      set({ learning });
      saveSettings();
    },
    resetTaste: () => {
      set({ resetAt: Date.now(), dismissed: [] });
      saveSettings();
    },
    dismissSuggestion: (id) => {
      set({ dismissed: [...new Set([...get().dismissed, id])] });
      saveSettings();
    },
    clearError: () => set({ error: undefined }),
  };
});

// Follow the session: load the account's drives at sign-in, forget them (and this device's copy) at sign-out.
let lastUser = session()?.user.id;
if (lastUser) void useMyDrives.getState().load();
useSessionStore.subscribe((s) => {
  const id = s.session?.user.id;
  if (id === lastUser) return;
  lastUser = id;
  useMyDrives.setState({ userId: id, drives: loadCache(id), status: 'idle', error: undefined });
  if (id) void useMyDrives.getState().load();
  else writeJson(MY_DRIVES_CACHE_KEY, undefined);
});

/**
 * Runs `action` now when signed in; otherwise opens sign-in with `reason` and runs it once the driver signs in
 * (dropped if they close the dialog instead).
 */
export function requireAccount(reason: string, action: () => void): void {
  const store = useSessionStore.getState();
  if (store.session) {
    action();
    return;
  }
  store.openPanel(reason);
  const unsub = useSessionStore.subscribe((s) => {
    if (s.session) {
      unsub();
      action();
    } else if (!s.panelOpen) unsub();
  });
}
