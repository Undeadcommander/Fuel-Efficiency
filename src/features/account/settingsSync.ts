/**
 * Syncs personal settings with the signed-in account: one JSON document per kind (SETTINGS_KINDS), last write wins.
 *
 * - Each device remembers, per kind, when it last changed locally (`changedAt`) and which account copy it last
 *   matched (`syncedAt`). A kind is dirty when changedAt > syncedAt.
 * - First sync of an account on this device: the account's copy wins where it has one (the user is told what changed);
 *   kinds the account lacks are uploaded from this device.
 * - Later: a newer account copy replaces a clean local one; a dirty local copy is pushed, and the server keeps
 *   whichever is newer (a losing push gets the newer copy back to adopt).
 * - Local edits push after a short debounce; the account is re-read when the tab becomes visible again or comes back
 *   online. Failures stay dirty and retry on the next change, focus or reconnect.
 */
import { SETTINGS_KINDS, type PutSettingsResponse, type SettingsDoc, type SettingsKind, type SettingsResponse } from '../../shared/api';

export interface SyncedDoc {
  kind: SettingsKind;
  /** Human label for notices, e.g. "your car". */
  label: string;
  /** The current saved copy (what would be written to device storage). */
  snapshot: () => unknown;
  /** Cheap identity of the parts that make up the snapshot: a change in any reference may mean a change. */
  parts: () => readonly unknown[];
  apply: (data: unknown) => void;
  subscribe: (onChange: () => void) => () => void;
}

export interface SyncApi {
  settings: (token: string) => Promise<SettingsResponse>;
  putSettings: (token: string, kind: SettingsKind, data: unknown, updatedAt: number) => Promise<PutSettingsResponse>;
}

interface DocMeta {
  changedAt: number;
  syncedAt: number;
}
interface Meta {
  userId?: string;
  /** The last user who explicitly signed out on this device (prevents uploading their settings to a different account). */
  lastUserId?: string;
  docs: Partial<Record<SettingsKind, DocMeta>>;
}

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'offline';

export interface SettingsSyncOptions {
  docs: readonly SyncedDoc[];
  api: SyncApi;
  /** The current session, if signed in. */
  session: () => { token: string; userId: string } | null;
  /** The server refused the session token. */
  onExpired: (token?: string) => void;
  /** The server reported a refreshed session expiry (sliding 30-day window). */
  onExpiresAt?: (expiresAt: number) => void;
  /** After the first sync of an account on this device: labels of the kinds the account's copy replaced. */
  onAdopted?: (labels: string[]) => void;
  onStatus?: (status: SyncStatus) => void;
  isSignedOutError: (err: unknown) => boolean;
  now?: () => number;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  debounceMs?: number;
  /** Minimum ms between automatic visibilitychange resume pulls when nothing is dirty locally (default 30 s). */
  resumeCooldownMs?: number;
}

export const SYNC_META_KEY = 'throttle-coach.sync.v1';
export const DEFAULT_RESUME_COOLDOWN_MS = 30_000;
/** Applying order: the owner's car answers before the car itself; drive preferences before their safety weights. */
const APPLY_ORDER: readonly SettingsKind[] = ['owner', 'app', 'drivePrefs', 'driveSafety'];

export function createSettingsSync(o: SettingsSyncOptions) {
  const now = o.now ?? Date.now;
  const storage = o.storage ?? safeLocalStorage();
  const debounceMs = o.debounceMs ?? 1_500;
  const resumeCooldownMs = o.resumeCooldownMs ?? DEFAULT_RESUME_COOLDOWN_MS;
  const byKind = new Map(o.docs.map((d) => [d.kind, d]));
  let meta = loadMeta();
  let applying = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let lastPullAt = -Infinity;
  /** A run asked for while one was in flight (a pull outranks a push). */
  let again: 'pull' | 'push' | undefined;
  const lastParts = new Map<SettingsKind, readonly unknown[]>();
  const lastJson = new Map<SettingsKind, string>();
  const unsubs: Array<() => void> = [];

  function loadMeta(): Meta {
    try {
      const raw = storage?.getItem(SYNC_META_KEY);
      const m = raw ? (JSON.parse(raw) as Meta) : undefined;
      if (m && typeof m === 'object' && m.docs && typeof m.docs === 'object') return m;
    } catch {
      /* start fresh */
    }
    return { docs: {} };
  }
  const saveMeta = () => {
    try {
      storage?.setItem(SYNC_META_KEY, JSON.stringify(meta));
    } catch {
      /* the next visit re-syncs from the account */
    }
  };
  const docMeta = (k: SettingsKind): DocMeta => (meta.docs[k] ??= { changedAt: 0, syncedAt: 0 });
  const dirty = (k: SettingsKind) => docMeta(k).changedAt > docMeta(k).syncedAt;
  const remember = (d: SyncedDoc) => {
    lastParts.set(d.kind, d.parts());
    lastJson.set(d.kind, JSON.stringify(d.snapshot()));
  };

  function onLocalChange(d: SyncedDoc) {
    if (applying) return;
    const parts = d.parts();
    const prev = lastParts.get(d.kind);
    if (prev && prev.length === parts.length && prev.every((p, i) => p === parts[i])) return;
    lastParts.set(d.kind, parts);
    const json = JSON.stringify(d.snapshot());
    if (json === lastJson.get(d.kind)) return;
    lastJson.set(d.kind, json);
    // Strictly after the last synced copy, even if the clock went backwards.
    const m = docMeta(d.kind);
    m.changedAt = Math.max(now(), m.syncedAt + 1);
    saveMeta();
    schedule();
  }

  function schedule(delay = debounceMs) {
    if (!o.session()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run('push');
    }, delay);
  }

  function adopt(doc: SettingsDoc): boolean {
    const d = byKind.get(doc.kind);
    if (!d) return false;
    const before = JSON.stringify(d.snapshot());
    applying = true;
    try {
      d.apply(doc.data);
    } finally {
      applying = false;
    }
    remember(d);
    meta.docs[doc.kind] = { changedAt: doc.updatedAt, syncedAt: doc.updatedAt };
    return before !== lastJson.get(d.kind);
  }

  async function push(token: string, kinds: readonly SettingsKind[]) {
    for (const k of kinds) {
      const d = byKind.get(k);
      if (!d || !dirty(k)) continue;
      const sentAt = docMeta(k).changedAt;
      const r = await o.api.putSettings(token, k, d.snapshot(), sentAt);
      if (r.applied) {
        // A change made while the request was out stays dirty and goes next time.
        docMeta(k).syncedAt = r.doc.updatedAt;
        if (docMeta(k).changedAt === sentAt) docMeta(k).changedAt = r.doc.updatedAt;
      } else if (docMeta(k).changedAt === sentAt) adopt(r.doc);
      saveMeta();
    }
  }

  async function pull(token: string, userId: string) {
    const res = await o.api.settings(token);
    if (typeof res.expiresAt === 'number') o.onExpiresAt?.(res.expiresAt);
    const remote = new Map(res.settings.map((s) => [s.kind, s]));
    const first = meta.userId !== userId;
    const prevOwner = meta.userId ?? meta.lastUserId;
    const switchedAccount = Boolean(prevOwner && prevOwner !== userId);
    if (first) meta = { userId, docs: {} };
    const adopted: string[] = [];
    for (const k of APPLY_ORDER) {
      const d = byKind.get(k);
      if (!d) continue;
      const s = remote.get(k);
      if (first) {
        if (s) {
          if (adopt(s)) adopted.push(d.label);
        } else if (!switchedAccount) {
          // Only upload this device's existing settings into an empty account when they did not belong to another user.
          meta.docs[k] = { changedAt: Math.max(1, now()), syncedAt: 0 };
        }
        continue;
      }
      const m = docMeta(k);
      if (s && s.updatedAt > m.syncedAt && !(dirty(k) && m.changedAt > s.updatedAt)) adopt(s);
      else if (!s && m.syncedAt === 0 && m.changedAt === 0) m.changedAt = Math.max(1, now());
      else if (!s) m.changedAt = Math.max(m.changedAt, m.syncedAt + 1);
    }
    saveMeta();
    lastPullAt = now();
    if (first && adopted.length) o.onAdopted?.(adopted);
  }

  async function run(kind: 'pull' | 'push'): Promise<void> {
    if (running) {
      again = again === 'pull' || kind === 'pull' ? 'pull' : 'push';
      return running;
    }
    const s = o.session();
    if (!s) return;
    o.onStatus?.('syncing');
    running = (async () => {
      try {
        if (kind === 'pull') await pull(s.token, s.userId);
        await push(s.token, APPLY_ORDER);
        o.onStatus?.('synced');
      } catch (err) {
        if (o.isSignedOutError(err)) {
          o.onStatus?.('idle');
          o.onExpired(s.token);
        } else o.onStatus?.('offline');
      } finally {
        running = undefined;
      }
      const next = again;
      again = undefined;
      if (next) await run(next);
    })();
    return running;
  }

  const onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    const anyDirty = APPLY_ORDER.some((k) => byKind.has(k) && dirty(k));
    const elapsed = now() - lastPullAt;
    if (anyDirty || elapsed < 0 || elapsed >= resumeCooldownMs) void run('pull');
  };
  const onOnline = () => void run('pull');

  return {
    /** Starts watching the stores (and tab focus). Call once. */
    start() {
      for (const d of o.docs) {
        remember(d);
        unsubs.push(d.subscribe(() => onLocalChange(d)));
      }
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
      if (typeof window !== 'undefined') window.addEventListener('online', onOnline);
    },
    stop() {
      unsubs.splice(0).forEach((u) => u());
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
    },
    /** Pull the account's copies and push local changes (at sign-in and start-up). */
    sync: () => run('pull'),
    /** Push pending local changes now. */
    flush: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      return run('push');
    },
    /** After sign-out or account deletion: forget synced timestamps, remembering who last owned this device's copy. */
    forget(previousUserId?: string) {
      if (timer) clearTimeout(timer);
      timer = undefined;
      lastPullAt = -Infinity;
      const last = previousUserId ?? meta.userId ?? meta.lastUserId;
      meta = last ? { lastUserId: last, docs: {} } : { docs: {} };
      if (last) saveMeta();
      else {
        try {
          storage?.removeItem(SYNC_META_KEY);
        } catch {
          /* nothing stored */
        }
      }
    },
    /** Test hook. */
    isDirty: dirty,
  };
}

function safeLocalStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export { SETTINGS_KINDS };
