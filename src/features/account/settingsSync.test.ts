// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PutSettingsResponse, SettingsDoc, SettingsKind } from '../../shared/api';
import { createSettingsSync, type SyncApi, type SyncedDoc } from './settingsSync';

/** A store holding one object, like the app's zustand stores. */
function fakeDoc(kind: SettingsKind, initial: Record<string, unknown>) {
  let value = initial;
  const subs = new Set<() => void>();
  const doc: SyncedDoc & { set: (v: Record<string, unknown>) => void; get: () => Record<string, unknown> } = {
    kind,
    label: kind,
    snapshot: () => value,
    parts: () => [value],
    apply: (data) => {
      value = data as Record<string, unknown>;
      subs.forEach((s) => s());
    },
    subscribe: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    set: (v) => {
      value = v;
      subs.forEach((s) => s());
    },
    get: () => value,
  };
  return doc;
}

/** The server's rules: last write wins by updatedAt; a losing write gets the newer copy back. */
function fakeServer() {
  const docs = new Map<string, Map<SettingsKind, SettingsDoc>>();
  const of = (token: string) => docs.get(token) ?? docs.set(token, new Map()).get(token)!;
  let failing: unknown;
  const api: SyncApi & { puts: number } = {
    puts: 0,
    async settings(token) {
      if (failing) throw failing;
      return { settings: [...of(token).values()] };
    },
    async putSettings(token, kind, data, updatedAt): Promise<PutSettingsResponse> {
      if (failing) throw failing;
      api.puts++;
      const cur = of(token).get(kind);
      if (cur && cur.updatedAt > updatedAt) return { applied: false, doc: cur };
      const doc = { kind, data: structuredClone(data), updatedAt };
      of(token).set(kind, doc);
      return { applied: true, doc };
    },
  };
  return { api, of, fail: (err: unknown) => (failing = err) };
}

const SIGNED_OUT = new Error('401');

function setup(opts: { userId?: string; storage?: Storage; server?: ReturnType<typeof fakeServer>; app?: Record<string, unknown> } = {}) {
  const server = opts.server ?? fakeServer();
  const app = fakeDoc('app', opts.app ?? { car: 'mx5' });
  const prefs = fakeDoc('drivePrefs', { preset: 'balanced' });
  let session: { token: string; userId: string } | null = { token: 't1', userId: opts.userId ?? 'u1' };
  let clock = 1_000;
  const adopted: string[][] = [];
  const onExpired = vi.fn(() => (session = null));
  const sync = createSettingsSync({
    docs: [app, prefs],
    api: server.api,
    session: () => session,
    onExpired,
    onAdopted: (l) => adopted.push(l),
    isSignedOutError: (e) => e === SIGNED_OUT,
    now: () => (clock += 10),
    storage: opts.storage ?? localStorage,
    debounceMs: 50,
  });
  sync.start();
  return { sync, server, app, prefs, adopted, onExpired, signOut: () => (session = null) };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('settings sync', () => {
  it('uploads this device’s settings to an empty account', async () => {
    const { sync, server } = setup();
    await sync.sync();
    expect(server.of('t1').get('app')?.data).toEqual({ car: 'mx5' });
    expect(server.of('t1').get('drivePrefs')?.data).toEqual({ preset: 'balanced' });
  });

  it('on a new device, the account’s copy wins and the user is told what changed', async () => {
    const server = fakeServer();
    server.of('t1').set('app', { kind: 'app', data: { car: 'gti' }, updatedAt: 500 });
    server.of('t1').set('drivePrefs', { kind: 'drivePrefs', data: { preset: 'balanced' }, updatedAt: 500 });
    const { sync, app, adopted } = setup({ server });
    await sync.sync();
    expect(app.get()).toEqual({ car: 'gti' });
    // Only kinds whose content changed are reported.
    expect(adopted).toEqual([['app']]);
    expect(server.api.puts).toBe(0);
  });

  it('pushes a local edit after the debounce', async () => {
    const { sync, server, prefs } = setup();
    await sync.sync();
    prefs.set({ preset: 'twisties' });
    expect(sync.isDirty('drivePrefs')).toBe(true);
    await vi.advanceTimersByTimeAsync(60);
    expect(server.of('t1').get('drivePrefs')?.data).toEqual({ preset: 'twisties' });
    expect(sync.isDirty('drivePrefs')).toBe(false);
  });

  it('ignores store updates that do not change the saved copy', async () => {
    const { sync, server, app } = setup();
    await sync.sync();
    const puts = server.api.puts;
    app.set({ car: 'mx5' });
    await vi.advanceTimersByTimeAsync(60);
    expect(server.api.puts).toBe(puts);
  });

  it('adopts a newer copy made on another device when nothing changed here', async () => {
    const { sync, server, app } = setup();
    await sync.sync();
    server.of('t1').set('app', { kind: 'app', data: { car: 'wrx' }, updatedAt: 99_999 });
    await sync.sync();
    expect(app.get()).toEqual({ car: 'wrx' });
    // Adopting is not a local edit: nothing is pushed back.
    expect(sync.isDirty('app')).toBe(false);
  });

  it('a newer local edit beats an older account copy', async () => {
    const { sync, server, app } = setup();
    await sync.sync();
    // Another device wrote after this one last synced (1010) but before the local edit below (1030).
    server.of('t1').set('app', { kind: 'app', data: { car: 'old' }, updatedAt: 1_015 });
    app.set({ car: 'mine' });
    await sync.sync();
    expect(server.of('t1').get('app')?.data).toEqual({ car: 'mine' });
    expect(app.get()).toEqual({ car: 'mine' });
  });

  it('a losing push adopts the account’s newer copy', async () => {
    const { sync, server, app } = setup();
    await sync.sync();
    app.set({ car: 'mine' });
    server.of('t1').set('app', { kind: 'app', data: { car: 'newer' }, updatedAt: 10_000_000 });
    await vi.advanceTimersByTimeAsync(60);
    expect(app.get()).toEqual({ car: 'newer' });
  });

  it('keeps failed changes dirty and retries later', async () => {
    const { sync, server, prefs } = setup();
    await sync.sync();
    server.fail(new Error('offline'));
    prefs.set({ preset: 'easy' });
    await vi.advanceTimersByTimeAsync(60);
    expect(sync.isDirty('drivePrefs')).toBe(true);
    server.fail(undefined);
    await sync.sync();
    expect(server.of('t1').get('drivePrefs')?.data).toEqual({ preset: 'easy' });
  });

  it('signs out when the server refuses the session', async () => {
    const { sync, server, onExpired } = setup();
    server.fail(SIGNED_OUT);
    await sync.sync();
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('does nothing while signed out', async () => {
    const { sync, server, prefs, signOut } = setup();
    signOut();
    prefs.set({ preset: 'mountain' });
    await vi.advanceTimersByTimeAsync(60);
    await sync.sync();
    expect(server.api.puts).toBe(0);
  });

  it('treats a different account on this device as a first sync without uploading the previous user’s settings', async () => {
    const server = fakeServer();
    const a = setup({ server });
    await a.sync.sync();
    a.sync.forget('u1');
    a.sync.stop();
    const serverB = fakeServer();
    serverB.of('t1').set('app', { kind: 'app', data: { car: 'theirs' }, updatedAt: 5 });
    // Note: drivePrefs is absent in user B's account; user A's local drivePrefs must NOT be uploaded into B's account.
    const b = setup({ server: serverB, userId: 'u2', app: { car: 'mx5' } });
    await b.sync.sync();
    expect(b.app.get()).toEqual({ car: 'theirs' });
    expect(serverB.of('t1').get('drivePrefs')).toBeUndefined();
    expect(serverB.api.puts).toBe(0);
  });

  it('throttles visibilitychange resume pulls within resumeCooldownMs when clean, but pulls immediately when dirty or expired', async () => {
    const server = fakeServer();
    let pulls = 0;
    const origSettings = server.api.settings.bind(server.api);
    server.api.settings = async (token) => {
      pulls++;
      return origSettings(token);
    };
    let clock = 1_000;
    const app = fakeDoc('app', { car: 'mx5' });
    const sync = createSettingsSync({
      docs: [app],
      api: server.api,
      session: () => ({ token: 't1', userId: 'u1' }),
      onExpired: () => undefined,
      isSignedOutError: () => false,
      now: () => clock,
      storage: localStorage,
      debounceMs: 50,
      resumeCooldownMs: 30_000,
    });
    sync.start();
    try {
      await sync.sync();
      expect(pulls).toBe(1);

      // Quick tab switch within cooldown (5 s later): no redundant pull.
      clock += 5_000;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(pulls).toBe(1);

      // Past cooldown (30 s later): pulls again.
      clock += 30_000;
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(pulls).toBe(2);

      // Local dirty edit triggers resume sync immediately even inside cooldown.
      clock += 2_000;
      app.set({ car: 'brz' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(pulls).toBe(3);

      // Clock moving backwards also triggers a resume pull rather than stalling.
      clock -= 10_000;
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(pulls).toBe(4);
    } finally {
      sync.stop();
    }
  });

  it('clears the device saved-drives cache on sign-out even when myDrivesStore was never loaded', async () => {
    const { useSessionStore, SESSION_STORAGE_KEY } = await import('./sessionStore');
    const session = { token: 'tok_'.padEnd(43, 'x'), expiresAt: Date.now() + 86_400_000, user: { id: 'u1', email: 'a@b.com' } };
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    localStorage.setItem('throttle-coach.myDrives.v1', JSON.stringify({ userId: 'u1', drives: [{ id: 'd_123456' }] }));
    useSessionStore.setState({ session });

    useSessionStore.getState().expire(session.token);
    expect(localStorage.getItem('throttle-coach.myDrives.v1')).toBeNull();
  });
});
