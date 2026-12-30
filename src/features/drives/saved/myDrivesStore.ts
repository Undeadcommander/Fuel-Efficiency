/**
 * The signed-in driver's saved and driven drives (Spirited drives V2). The account is the source of truth; this
 * device keeps a copy per account so cards and "Your taste" show instantly, and changes apply optimistically (undone,
 * with a message, if the server refuses). Saving and rating need an account (requireAccount opens sign-in).
 */
import { create } from 'zustand';
import { ApiRequestError } from '../../../api/client';
import type { DriveRating, DriveTag, MyDrive, PutMyDriveResponse } from '../../../shared/api';
import { driveKey, MY_DRIVE_MAX_POINTS, sanitizeMyDrive } from '../../../shared/myDrive';
import type { RoutePoint, SpiritedDrive } from '../../../shared/types';
import { isSignedOutError } from '../../account/accountApi';
import { useSessionStore } from '../../account/sessionStore';
import { askMap } from '../../map/mapDrawn';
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
  /** Hide drives whose roads mostly overlap drives the user has already driven. */
  hideMostlyDriven: boolean;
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
  /** Changes the rating of a drive already driven (not another time driving it). */
  rate: (id: string, rating: { stars: DriveRating['stars']; tags: DriveTag[] }) => Promise<void>;
  /** Forget a drive entirely (saved flag, history and rating). */
  remove: (id: string) => Promise<void>;
  setLearning: (on: boolean) => void;
  setHideMostlyDriven: (on: boolean) => void;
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
    hideMostlyDriven: o.hideMostlyDriven === true,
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
    const { learning, resetAt, dismissed, hideMostlyDriven } = get();
    writeJson(TASTE_SETTINGS_KEY, { learning, resetAt, dismissed, hideMostlyDriven });
  };
  const setDrive = (d: MyDrive | undefined, id: string) => {
    const drives = { ...get().drives };
    if (d) drives[id] = d;
    else delete drives[id];
    set({ drives });
    persist();
  };

  /** Serializes server writes per drive id so rapid Save -> Unsave / Forget never arrive out of order. */
  const queues = new Map<string, Promise<void>>();
  const enqueue = (id: string, task: () => Promise<void>): Promise<void> => {
    const prev = queues.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    const tracked = run.finally(() => {
      if (queues.get(id) === tracked) queues.delete(id);
    });
    queues.set(id, tracked);
    return tracked;
  };

  /**
   * A change, as what it does to a drive's current copy (undefined: not stored; returning undefined removes it).
   * Applied here at once, then on the server against the copy it was made from (serialized per drive id so a fast
   * Save -> Unsave can't race out of order). If another device (or a list still loading at sign-in) means the server
   * has a different copy, the same change is redone on that copy, so a Save never wipes a rating made elsewhere.
   * Undone, with a message, if the server refuses.
   */
  async function commit(id: string, change: (cur: MyDrive | undefined) => MyDrive | undefined, failMessage: string): Promise<void> {
    const s = session();
    if (!s) return;
    const optimisticBefore: MyDrive | undefined = get().drives[id];
    const optimisticNext = change(optimisticBefore);
    setDrive(optimisticNext, id);
    set({ error: undefined });
    await enqueue(id, async () => {
      if (session()?.token !== s.token) return;
      const before = optimisticBefore;
      let base: MyDrive | undefined = before;
      let next = optimisticNext;
      try {
        for (let attempt = 0; ; attempt++) {
          const r: PutMyDriveResponse | undefined = next
            ? await myDrivesApi.put(s.token, next, base?.updatedAt ?? null)
            : base
              ? await myDrivesApi.remove(s.token, id, base.updatedAt)
              : { applied: true };
          if (session()?.token !== s.token) return;
          if (!r || r.applied) {
            const stored = r?.drive ? sanitizeMyDrive(r.drive) : undefined;
            // Keep the server's copy (its version is the base of the next change) unless something newer is here.
            if (get().drives[id] === next) setDrive(next ? (stored ?? next) : undefined, id);
            return;
          }
          if (attempt >= 2) throw new Error('drive kept changing');
          base = r.drive ? sanitizeMyDrive(r.drive) : undefined;
          const redo = change(base);
          if (get().drives[id] === next) setDrive(redo, id);
          next = redo;
        }
      } catch (err) {
        if (isSignedOutError(err)) {
          useSessionStore.getState().expire(s.token);
          return;
        }
        if (get().drives[id] === next) setDrive(before, id);
        set({ error: errorText(err, failMessage) });
      }
    });
  }

  /** A change's time: now, but always after the copy it changes, so versions only move forward. */
  const stamp = (cur: MyDrive | undefined) => Math.max(Date.now(), (cur?.updatedAt ?? 0) + 1);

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
        if (isSignedOutError(err)) useSessionStore.getState().expire(s.token);
        set({ status: 'error' });
      }
    },
    toggleSave: async (drive, id = driveKey(drive)) => {
      const save = !get().drives[id]?.saved;
      if (save) {
        await commit(
          id,
          (cur) => {
            const now = stamp(cur);
            return cur
              ? { ...cur, saved: true, savedAt: cur.savedAt ?? now, updatedAt: now }
              : { id, drive: snapshotDrive(drive), saved: true, savedAt: now, drivenCount: 0, updatedAt: now };
          },
          'Couldn’t save this drive. Please try again.',
        );
      } else {
        await commit(
          id,
          (cur) => {
            // Unsaving keeps a drive you've driven (its history and rating); one you only saved goes.
            if (!cur || cur.drivenCount === 0) return undefined;
            const next: MyDrive = { ...cur, saved: false, updatedAt: stamp(cur) };
            delete next.savedAt;
            return next;
          },
          'Couldn’t remove this drive from your saved drives. Please try again.',
        );
      }
    },
    markDriven: async (drive, r, id = driveKey(drive)) => {
      const rating = { stars: r.stars, tags: [...new Set(r.tags)] };
      await commit(
        id,
        (cur) => {
          const now = stamp(cur);
          const base: MyDrive = cur ?? { id, drive: snapshotDrive(drive), saved: false, drivenCount: 0, updatedAt: now };
          return { ...base, drivenCount: base.drivenCount + 1, lastDrivenAt: now, rating: { ...rating, at: now }, updatedAt: now };
        },
        'Couldn’t save your rating. Please try again.',
      );
    },
    rate: async (id, r) => {
      const rating = { stars: r.stars, tags: [...new Set(r.tags)] };
      await commit(
        id,
        (cur) => {
          // Forgotten on another device meanwhile: a changed star doesn't bring it back.
          if (!cur) return undefined;
          const now = stamp(cur);
          return { ...cur, rating: { ...rating, at: now }, updatedAt: now };
        },
        'Couldn’t save your rating. Please try again.',
      );
    },
    remove: async (id) => {
      const s = session();
      if (!s) return;
      // Removing is final whatever changed elsewhere, so no version check (still serialized behind any in-flight PUT).
      const before = get().drives[id];
      setDrive(undefined, id);
      set({ error: undefined });
      await enqueue(id, async () => {
        if (session()?.token !== s.token) return;
        try {
          await myDrivesApi.remove(s.token, id);
        } catch (err) {
          if (isSignedOutError(err)) {
            useSessionStore.getState().expire(s.token);
            return;
          }
          if (!get().drives[id]) setDrive(before, id);
          set({ error: errorText(err, 'Couldn’t remove this drive. Please try again.') });
        }
      });
    },
    setLearning: (learning) => {
      set({ learning });
      saveSettings();
    },
    setHideMostlyDriven: (hideMostlyDriven) => {
      askMap(); // other drives may be on the map then
      set({ hideMostlyDriven });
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
