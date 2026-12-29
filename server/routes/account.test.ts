/** Accounts end to end over HTTP: Google sign-in, sessions, settings sync (last write wins) and account deletion. */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_MY_DRIVES, type MyDrive, type MyDrivesResponse, type PutMyDriveResponse, type PutSettingsResponse, type SettingsResponse, type SignInResponse } from '../../src/shared/api';
import { SAMPLE_TWISTY_DRIVE } from '../../src/shared/fixtures/drives';
import { createApp } from '../app';
import { createSession, hashToken, MAX_SESSIONS_PER_USER, SESSION_TTL_MS, sessionUser } from '../lib/accounts';
import { resetGoogleKeyCache } from '../lib/googleAuth';
import { openSqliteDb } from '../lib/sqliteDb';
import { fakeGoogle, googleClaims, TEST_CLIENT_ID, type FakeGoogle } from '../lib/testGoogleKeys';
import { isSealed, legacySweep } from '../lib/userDataCrypto';
import { setUserDb, type SqlDb } from '../lib/userDb';
import { setDevLogin, setGoogleKeySource } from './account';

let server: Server;
let base = '';
let g: FakeGoogle;
let db: SqlDb;
const savedEnv = { ...process.env };

beforeAll(async () => {
  g = await fakeGoogle();
});
// A fresh app per test: each gets its own rate-limit buckets.
beforeEach(async () => {
  server = createApp().listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.GOOGLE_CLIENT_ID = TEST_CLIENT_ID;
  process.env.ALLOWED_ORIGINS = 'https://throttle-coach.pages.dev';
  db = openSqliteDb(':memory:');
  setUserDb(db);
  setGoogleKeySource(g.keys);
  resetGoogleKeyCache();
  setDevLogin(false);
});
afterEach(() => {
  server.close();
  setUserDb(undefined);
  setGoogleKeySource(undefined);
  setDevLogin(false);
  process.env = { ...savedEnv };
});

const call = (path: string, init: RequestInit & { token?: string } = {}) =>
  fetch(base + path, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      ...init.headers,
    },
  });

async function signIn(claims: Record<string, unknown> = {}): Promise<SignInResponse> {
  const credential = await g.sign(googleClaims(Date.now(), claims));
  const res = await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential }) });
  expect(res.status).toBe(200);
  return (await res.json()) as SignInResponse;
}

const put = (token: string, kind: string, data: unknown, updatedAt: number) =>
  call(`/api/account/settings/${kind}`, { method: 'PUT', token, body: JSON.stringify({ data, updatedAt }) });

describe('auth config', () => {
  it('reports the client id when accounts are configured, and nothing otherwise', async () => {
    expect(await (await call('/api/auth/config')).json()).toEqual({ googleClientId: TEST_CLIENT_ID, devLogin: false });
    setUserDb(undefined);
    expect(await (await call('/api/auth/config')).json()).toEqual({ googleClientId: null, devLogin: false });
  });
});

describe('Google sign-in', () => {
  it('creates the account once and returns a working session token', async () => {
    const a = await signIn();
    expect(a.user).toMatchObject({ email: 'driver@example.com', name: 'Dana Driver' });
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const b = await signIn({ email: 'new@example.com' });
    expect(b.user.id).toBe(a.user.id);
    expect(b.user.email).toBe('new@example.com');
    const me = await call('/api/account', { token: a.token });
    expect(me.status).toBe(200);
    expect(me.headers.get('cache-control')).toBe('no-store');
    expect(((await me.json()) as { user: { id: string } }).user.id).toBe(a.user.id);
  });

  it('hands the picture to the device without storing it', async () => {
    const picture = 'https://lh3.googleusercontent.com/a/abc=s96-c';
    expect((await signIn({ picture })).user.picture).toBe(picture);
    expect(JSON.stringify(await db.all('SELECT * FROM users'))).not.toContain('googleusercontent');
  });

  it('stores only a hash of the token', async () => {
    const a = await signIn();
    const rows = await db.all<{ token_hash: string }>('SELECT token_hash FROM sessions');
    expect(rows.map((r) => r.token_hash)).toEqual([await hashToken(a.token)]);
    expect(JSON.stringify(rows)).not.toContain(a.token);
  });

  it('rejects a token for another app, a forged token and a missing credential', async () => {
    const wrongAud = await g.sign(googleClaims(Date.now(), { aud: 'other' }));
    const r1 = await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential: wrongAud }) });
    expect(r1.status).toBe(401);
    expect(await r1.json()).toMatchObject({ code: 'BAD_CREDENTIAL' });
    const r2 = await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential: 'a.b.c' }) });
    expect(r2.status).toBe(401);
    const r3 = await call('/api/auth/google', { method: 'POST', body: JSON.stringify({}) });
    expect(r3.status).toBe(400);
    expect(await db.all('SELECT * FROM users')).toEqual([]);
  });

  it('is off without a client id or a database', async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    const credential = await g.sign(googleClaims(Date.now()));
    expect((await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential }) })).status).toBe(503);
    process.env.GOOGLE_CLIENT_ID = TEST_CLIENT_ID;
    setUserDb(undefined);
    expect((await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential }) })).status).toBe(503);
  });
});

describe('sessions', () => {
  it('rejects requests without, or with an unknown, bearer token', async () => {
    expect((await call('/api/account')).status).toBe(401);
    expect((await call('/api/account', { token: 'x'.repeat(43) })).status).toBe(401);
    expect((await call('/api/account', { headers: { Authorization: 'Basic abc' } })).status).toBe(401);
  });

  it('signs out only this session', async () => {
    const a = await signIn();
    const b = await signIn();
    expect((await call('/api/auth/signout', { method: 'POST', token: a.token })).status).toBe(204);
    expect((await call('/api/account', { token: a.token })).status).toBe(401);
    expect((await call('/api/account', { token: b.token })).status).toBe(200);
  });

  it('expires after its lifetime and is extended when used in its last half', async () => {
    const a = await signIn();
    const t0 = Date.now();
    expect(await sessionUser(db, a.token, t0 + SESSION_TTL_MS + 1)).toBeUndefined();
    const late = await sessionUser(db, a.token, t0 + SESSION_TTL_MS * 0.75);
    expect(late?.expiresAt).toBe(t0 + SESSION_TTL_MS * 0.75 + SESSION_TTL_MS);
    expect(await sessionUser(db, a.token, t0 + SESSION_TTL_MS + 1)).toBeDefined();
  });

  it(`keeps at most ${MAX_SESSIONS_PER_USER} sessions per account`, async () => {
    const first = await signIn();
    for (let i = 0; i < MAX_SESSIONS_PER_USER; i++) await createSession(db, first.user.id, Date.now());
    const n = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM sessions');
    expect(n?.n).toBe(MAX_SESSIONS_PER_USER);
    expect((await call('/api/account', { token: first.token })).status).toBe(401);
  });
});

describe('settings sync', () => {
  it('stores a document and returns it', async () => {
    const { token } = await signIn();
    const r = await put(token, 'drivePrefs', { prefs: { a: 1 } }, 1000);
    expect(((await r.json()) as PutSettingsResponse).applied).toBe(true);
    const all = (await (await call('/api/account/settings', { token })).json()) as SettingsResponse;
    expect(all.settings).toEqual([{ kind: 'drivePrefs', data: { prefs: { a: 1 } }, updatedAt: 1000 }]);
  });

  it('keeps the newer copy (last write wins) and hands it back to an older writer', async () => {
    const { token } = await signIn();
    await put(token, 'app', { v: 'new' }, 2000);
    const r = (await (await put(token, 'app', { v: 'old' }, 1500)).json()) as PutSettingsResponse;
    expect(r).toEqual({ applied: false, doc: { kind: 'app', data: { v: 'new' }, updatedAt: 2000 } });
    const same = (await (await put(token, 'app', { v: 'retry' }, 2000)).json()) as PutSettingsResponse;
    expect(same.applied).toBe(true);
  });

  it('stamps a change from a clock far in the future with the server time', async () => {
    const { token } = await signIn();
    const r = (await (await put(token, 'owner', { x: 1 }, Date.now() + 86_400_000)).json()) as PutSettingsResponse;
    expect(r.doc.updatedAt).toBeLessThanOrEqual(Date.now());
  });

  it('validates kind, body and size', async () => {
    const { token } = await signIn();
    expect((await put(token, 'secrets', { a: 1 }, 1)).status).toBe(400);
    expect((await put(token, 'app', [1, 2], 1)).status).toBe(400);
    expect((await put(token, 'app', { a: 1 }, -5)).status).toBe(400);
    expect((await put(token, 'app', { big: 'x'.repeat(300 * 1024) }, 1)).status).toBe(413);
  });

  it('keeps accounts apart', async () => {
    const a = await signIn();
    const b = await signIn({ sub: 'someone-else', email: 'b@example.com' });
    await put(a.token, 'app', { mine: true }, 1);
    const theirs = (await (await call('/api/account/settings', { token: b.token })).json()) as SettingsResponse;
    expect(theirs.settings).toEqual([]);
  });
});

describe('account deletion', () => {
  it('deletes the account, its sessions and its settings', async () => {
    const a = await signIn();
    await put(a.token, 'app', { x: 1 }, 1);
    expect((await call('/api/account', { method: 'DELETE', token: a.token })).status).toBe(204);
    expect((await call('/api/account', { token: a.token })).status).toBe(401);
    for (const t of ['users', 'sessions', 'settings']) expect(await db.all(`SELECT * FROM ${t}`)).toEqual([]);
    const again = await signIn();
    expect(again.user.id).not.toBe(a.user.id);
  });
});

describe('dev login', () => {
  it('is off unless the local server turns it on', async () => {
    expect((await call('/api/auth/dev', { method: 'POST', body: '{}' })).status).toBe(404);
    setDevLogin(true);
    expect(await (await call('/api/auth/config')).json()).toMatchObject({ devLogin: true });
    const r = await call('/api/auth/dev', { method: 'POST', body: JSON.stringify({ email: 'qa@example.com' }) });
    expect(((await r.json()) as SignInResponse).user.email).toBe('qa@example.com');
  });
});

describe('CORS', () => {
  it('allows the Authorization header and PUT/DELETE from the frontend origin', async () => {
    const r = await call('/api/account/settings/app', {
      method: 'OPTIONS',
      headers: { Origin: 'https://throttle-coach.pages.dev', 'Access-Control-Request-Method': 'PUT' },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-headers')).toContain('Authorization');
    expect(r.headers.get('access-control-allow-methods')).toContain('DELETE');
  });
});

describe('saved & driven drives', () => {
  const myDrive = (over: Partial<MyDrive> = {}): MyDrive => ({
    id: 'd_twisty01',
    drive: SAMPLE_TWISTY_DRIVE,
    saved: true,
    savedAt: 1_000,
    drivenCount: 0,
    updatedAt: 1_000,
    ...over,
  });
  const putDrive = (token: string, d: unknown, id = (d as MyDrive).id, base: unknown = null) =>
    call(`/api/account/drives/${id}`, { method: 'PUT', token, body: JSON.stringify({ drive: d, base }) });
  const putJson = async (token: string, d: MyDrive, base: number | null) =>
    (await (await putDrive(token, d, d.id, base)).json()) as PutMyDriveResponse;

  it('saves, lists, updates (compare-and-set) and deletes a drive', async () => {
    const { token } = await signIn();
    expect((await putJson(token, myDrive(), null)).applied).toBe(true);
    const rated = myDrive({ drivenCount: 1, lastDrivenAt: 2_000, rating: { stars: 5, tags: ['great-roads'], at: 2_000 }, updatedAt: 2_000 });
    const r = await putJson(token, rated, 1_000);
    expect(r).toMatchObject({ applied: true, drive: { updatedAt: 2_000 } });
    const list = (await (await call('/api/account/drives', { token })).json()) as MyDrivesResponse;
    expect(list.drives.map((d) => [d.id, d.drivenCount])).toEqual([['d_twisty01', 1]]);
    expect((await call('/api/account/drives/d_twisty01', { method: 'DELETE', token })).status).toBe(204);
    expect(((await (await call('/api/account/drives', { token })).json()) as MyDrivesResponse).drives).toEqual([]);
  });

  it('never overwrites a copy the change was not made from, and returns the current one', async () => {
    const { token } = await signIn();
    const rated = myDrive({ saved: false, drivenCount: 1, rating: { stars: 4, tags: [], at: 2_000 }, updatedAt: 2_000 });
    expect((await putJson(token, rated, null)).applied).toBe(true);
    // A device that had not loaded the list yet (e.g. Save right after sign-in) thinks the drive is new.
    const blind = await putJson(token, myDrive({ updatedAt: 9_000 }), null);
    expect(blind.applied).toBe(false);
    expect(blind.drive?.rating?.stars).toBe(4);
    // A device holding an older copy, even with a later clock.
    const stale = await putJson(token, myDrive({ updatedAt: 9_000 }), 1_000);
    expect(stale.applied).toBe(false);
    expect(stale.drive?.drivenCount).toBe(1);
    // Redone on the current copy, it applies.
    expect((await putJson(token, { ...rated, saved: true, savedAt: 9_000, updatedAt: 9_000 }, 2_000)).applied).toBe(true);
    // A copy removed elsewhere: no current copy comes back.
    await call('/api/account/drives/d_twisty01', { method: 'DELETE', token });
    expect(await putJson(token, myDrive({ updatedAt: 10_000 }), 9_000)).toEqual({ applied: false });
  });

  it('keeps versions moving forward even when a device clock is behind', async () => {
    const { token } = await signIn();
    await putJson(token, myDrive({ updatedAt: 5_000 }), null);
    const r = await putJson(token, myDrive({ updatedAt: 10 }), 5_000);
    expect(r).toMatchObject({ applied: true, drive: { updatedAt: 5_001 } });
  });

  it('removes with ?base only when the copy is unchanged', async () => {
    const { token } = await signIn();
    await putJson(token, myDrive({ updatedAt: 3_000 }), null);
    const stale = await call('/api/account/drives/d_twisty01?base=1000', { method: 'DELETE', token });
    expect(stale.status).toBe(200);
    expect(((await stale.json()) as PutMyDriveResponse).drive?.updatedAt).toBe(3_000);
    expect((await call('/api/account/drives/d_twisty01?base=x', { method: 'DELETE', token })).status).toBe(400);
    expect((await call('/api/account/drives/d_twisty01?base=3000', { method: 'DELETE', token })).status).toBe(204);
    expect((await call('/api/account/drives/d_twisty01?base=3000', { method: 'DELETE', token })).status).toBe(204);
  });

  it('requires a valid base', async () => {
    const { token } = await signIn();
    const noBase = await call('/api/account/drives/d_twisty01', { method: 'PUT', token, body: JSON.stringify({ drive: myDrive() }) });
    expect(noBase.status).toBe(400);
    expect((await putDrive(token, myDrive(), 'd_twisty01', '5')).status).toBe(400);
    expect((await putDrive(token, myDrive(), 'd_twisty01', -1)).status).toBe(400);
  });

  it('rejects malformed drives, an id mismatch and a record that is neither saved nor driven', async () => {
    const { token } = await signIn();
    expect((await putDrive(token, myDrive(), 'd_other001')).status).toBe(400);
    expect((await putDrive(token, myDrive({ id: 'BAD ID' }), 'BAD')).status).toBe(400);
    expect((await putDrive(token, myDrive({ saved: false, drivenCount: 0 }))).status).toBe(400);
    expect((await putDrive(token, { ...myDrive(), drive: { name: 'x' } })).status).toBe(400);
  });

  it('drops unknown fields (including nested drive/point fields) and bad tags', async () => {
    const { token } = await signIn();
    const base = myDrive({ drivenCount: 1, rating: { stars: 4, tags: ['scenic', 'evil' as never], at: 5 } });
    const raw = {
      ...base,
      admin: true,
      drive: {
        ...base.drive,
        injected: 'nope',
        route: {
          ...base.drive.route,
          extraBlob: 'x'.repeat(200),
          points: base.drive.route.points.map((p) => ({ ...p, secret: 123 })),
        },
      },
    };
    const r = (await (await putDrive(token, raw)).json()) as PutMyDriveResponse;
    expect(r.drive).not.toHaveProperty('admin');
    expect(r.drive?.drive).not.toHaveProperty('injected');
    expect(r.drive?.drive.route).not.toHaveProperty('extraBlob');
    expect(r.drive?.drive.route.points[0]).not.toHaveProperty('secret');
    expect(r.drive?.rating?.tags).toEqual(['scenic']);
  });

  it(`caps an account at ${MAX_MY_DRIVES} drives`, async () => {
    const { token, user } = await signIn();
    const stmts = Array.from({ length: MAX_MY_DRIVES }, (_, i) => ({
      sql: 'INSERT INTO my_drives (user_id, id, data, updated_at) VALUES (?, ?, ?, ?)',
      params: [user.id, `d_fill${String(i).padStart(4, '0')}`, '{}', 1],
    }));
    await db.batch(stmts);
    const r = await putDrive(token, myDrive());
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'TOO_MANY' });
  });

  it('deleting the account deletes its drives', async () => {
    const a = await signIn();
    await putDrive(a.token, myDrive());
    await call('/api/account', { method: 'DELETE', token: a.token });
    expect(await db.all('SELECT * FROM my_drives')).toEqual([]);
  });
});

describe('encryption at rest', () => {
  beforeEach(() => {
    process.env.USER_DATA_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    process.env.USER_DATA_KEY_REQUIRED = '1';
  });

  it('stores settings and drives encrypted and serves them decrypted', async () => {
    const { token, user } = await signIn();
    // A brand-new account starts empty and signs in again into the same account.
    expect(((await (await call('/api/account/settings', { token })).json()) as SettingsResponse).settings).toEqual([]);
    expect((await signIn()).user.id).toBe(user.id);
    expect((await put(token, 'app', { theme: 'dark', home: 'Sharon Springs' }, 1_000)).status).toBe(200);
    const drive: MyDrive = { id: 'd_twisty01', drive: SAMPLE_TWISTY_DRIVE, saved: true, savedAt: 1_000, drivenCount: 0, updatedAt: 1_000 };
    const putDrive = (d: MyDrive, base: number | null) =>
      call(`/api/account/drives/${d.id}`, { method: 'PUT', token, body: JSON.stringify({ drive: d, base }) });
    expect(((await (await putDrive(drive, null)).json()) as PutMyDriveResponse).applied).toBe(true);

    const raw = await db.all<{ data: string }>('SELECT data FROM settings UNION ALL SELECT data FROM my_drives');
    expect(raw).toHaveLength(2);
    for (const r of raw) {
      expect(isSealed(r.data)).toBe(true);
      expect(r.data).not.toContain('Sharon');
      expect(r.data).not.toContain(SAMPLE_TWISTY_DRIVE.name);
    }
    const settings = (await (await call('/api/account/settings', { token })).json()) as SettingsResponse;
    expect(settings.settings).toEqual([{ kind: 'app', data: { theme: 'dark', home: 'Sharon Springs' }, updatedAt: 1_000 }]);
    // Compare-and-set still works on encrypted rows, and a stale writer gets the current copy back decrypted.
    expect(((await (await putDrive({ ...drive, drivenCount: 1, updatedAt: 2_000 }, 1_000)).json()) as PutMyDriveResponse).applied).toBe(true);
    const stale = (await (await putDrive({ ...drive, savedAt: 5, updatedAt: 3_000 }, 1_000)).json()) as PutMyDriveResponse;
    expect(stale).toMatchObject({ applied: false, drive: { drivenCount: 1, updatedAt: 2_000 } });
    const list = (await (await call('/api/account/drives', { token })).json()) as MyDrivesResponse;
    expect(list.drives[0]?.drive.name).toBe(SAMPLE_TWISTY_DRIVE.name);
  });

  it('encrypts rows stored before encryption once an account request comes in', async () => {
    const { token, user } = await signIn();
    await db.run('INSERT INTO settings (user_id, kind, data, updated_at) VALUES (?, ?, ?, ?)', [user.id, 'app', '{"theme":"light"}', 7]);
    const settings = (await (await call('/api/account/settings', { token })).json()) as SettingsResponse;
    expect(settings.settings).toEqual([{ kind: 'app', data: { theme: 'light' }, updatedAt: 7 }]);
    await legacySweep(db);
    const row = await db.first<{ data: string; updated_at: number }>('SELECT data, updated_at FROM settings');
    expect(row && isSealed(row.data)).toBe(true);
    expect(row?.updated_at).toBe(7);
  });

  it('answers a plain 500 for a row sealed under a key the server lacks, and keeps the row', async () => {
    const { token } = await signIn();
    await put(token, 'app', { theme: 'dark' }, 1_000);
    const before = await db.all('SELECT * FROM settings');
    process.env.USER_DATA_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const r = await call('/api/account/settings', { token });
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: 'Something went wrong on the server.', code: 'INTERNAL' });
    expect((await put(token, 'app', { theme: 'light' }, 2_000)).status).toBe(500);
    expect(await db.all('SELECT * FROM settings')).toEqual(before);
  });

  it('turns accounts off rather than store plaintext when the required key is missing or malformed', async () => {
    const { token } = await signIn();
    for (const key of [undefined, 'not-a-key']) {
      if (key === undefined) delete process.env.USER_DATA_KEY;
      else process.env.USER_DATA_KEY = key;
      expect(await (await call('/api/auth/config')).json()).toEqual({ googleClientId: null, devLogin: false });
      // No new sessions either (the existing one is kept, not signed out: 503, never 401).
      const credential = await g.sign(googleClaims(Date.now(), {}));
      expect((await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential }) })).status).toBe(503);
      const r = await put(token, 'app', { theme: 'dark' }, 1_000);
      expect(r.status).toBe(503);
      expect(await r.json()).toMatchObject({ code: 'ACCOUNTS_OFF' });
    }
    expect(await db.all('SELECT * FROM settings')).toEqual([]);
  });
});
