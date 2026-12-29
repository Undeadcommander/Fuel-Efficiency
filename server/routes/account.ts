/**
 * Accounts: Google sign-in, sessions and synced settings (Spirited drives V2).
 *   GET    /api/auth/config            → AuthConfigResponse
 *   POST   /api/auth/google {credential} → SignInResponse
 *   POST   /api/auth/dev {email}       → SignInResponse (local development only, see setDevLogin)
 *   POST   /api/auth/signout           → 204 (Bearer)
 *   GET    /api/account                → { user } (Bearer)
 *   DELETE /api/account                → 204: the account and everything it owns (Bearer)
 *   GET    /api/account/settings       → SettingsResponse (Bearer)
 *   PUT    /api/account/settings/:kind {data, updatedAt} → PutSettingsResponse (Bearer)
 *   GET    /api/account/drives         → MyDrivesResponse (Bearer)
 *   PUT    /api/account/drives/:id {drive, base} → PutMyDriveResponse (Bearer; compare-and-set on base)
 *   DELETE /api/account/drives/:id[?base=N] → 204, or 200 PutMyDriveResponse when base no longer matches (Bearer)
 * Synced data is encrypted at rest (server/lib/userDataCrypto.ts); with its key required but missing or malformed,
 * accounts answer 503 ACCOUNTS_OFF instead of storing plaintext.
 * Sessions are opaque bearer tokens, not cookies: the frontend (pages.dev) and the Worker (workers.dev) are different
 * sites, and browsers like Brave and Safari block third-party cookies.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  MAX_MY_DRIVE_BYTES,
  MAX_MY_DRIVES,
  MAX_SETTINGS_BYTES,
  SETTINGS_KINDS,
  type ApiError,
  type AccountUser,
  type AuthConfigResponse,
  type MyDrivesResponse,
  type PutMyDriveResponse,
  type PutSettingsResponse,
  type SettingsKind,
  type SettingsResponse,
  type SignInResponse,
} from '../../src/shared/api';
import {
  createSession,
  deleteMyDrive,
  deleteSession,
  deleteUser,
  getMyDrives,
  getSettings,
  putMyDrive,
  putSettings,
  sessionUser,
  upsertGoogleUser,
} from '../lib/accounts';
import { MY_DRIVE_ID, sanitizeMyDrive } from '../../src/shared/myDrive';
import { GoogleTokenError, verifyGoogleIdToken, type GoogleKeySource } from '../lib/googleAuth';
import { keepAlive } from '../lib/keepAlive';
import { legacySweep, userDataEncryption } from '../lib/userDataCrypto';
import { userDb, type SqlDb } from '../lib/userDb';

let devLogin = false;
/** Turns on POST /api/auth/dev. Only server/index.ts (local Node) calls this, and only with ALLOW_DEV_LOGIN=1. */
export function setDevLogin(on: boolean): void {
  devLogin = on;
}

let keySource: GoogleKeySource | undefined;
/** Test hook: Google's signing keys. */
export function setGoogleKeySource(source: GoogleKeySource | undefined): void {
  keySource = source;
}

const googleClientId = (): string | undefined => process.env.GOOGLE_CLIENT_ID?.trim() || undefined;

const fail = (res: Response, status: number, code: string, error: string) => res.status(status).json({ error, code } satisfies ApiError);

let warnedKey = false;
/** The accounts database, or undefined when accounts are off: none bound, or the data encryption key is unusable. */
async function accountsDb(): Promise<SqlDb | undefined> {
  const db = userDb();
  if (!db) return undefined;
  if ((await userDataEncryption()) === 'misconfigured') {
    if (!warnedKey) console.error('[accounts] off: USER_DATA_KEY is missing or malformed');
    warnedKey = true;
    return undefined;
  }
  return db;
}

interface Authed {
  db: SqlDb;
  user: AccountUser;
  token: string;
  expiresAt: number;
}

const authed = (res: Response): Authed => res.locals.account as Authed;

function bearer(req: Request): string | undefined {
  const m = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(req.headers.authorization ?? '');
  return m?.[1];
}

async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const db = await accountsDb();
  if (!db) {
    fail(res, 503, 'ACCOUNTS_OFF', 'Accounts aren’t available on this server.');
    return;
  }
  const token = bearer(req);
  const found = token ? await sessionUser(db, token, Date.now()) : undefined;
  if (!token || !found) {
    fail(res, 401, 'SIGNED_OUT', 'Your sign-in has expired. Please sign in again.');
    return;
  }
  res.locals.account = { db, user: found.user, token, expiresAt: found.expiresAt } satisfies Authed;
  // Once per database binding (Worker isolate): encrypt rows written before encryption, in the background.
  keepAlive(legacySweep(db));
  next();
}

const isKind = (k: unknown): k is SettingsKind => typeof k === 'string' && (SETTINGS_KINDS as readonly string[]).includes(k);

export const authRouter = Router();
export const accountRouter = Router();

authRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
accountRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

authRouter.get('/config', async (_req, res) => {
  const on = Boolean(await accountsDb());
  const body: AuthConfigResponse = { googleClientId: on ? (googleClientId() ?? null) : null, devLogin: on && devLogin };
  res.json(body);
});

authRouter.post('/google', async (req, res) => {
  const db = await accountsDb();
  const clientId = googleClientId();
  if (!db || !clientId) return fail(res, 503, 'ACCOUNTS_OFF', 'Accounts aren’t available on this server.');
  const credential = (req.body as { credential?: unknown } | undefined)?.credential;
  if (typeof credential !== 'string' || !credential) return fail(res, 400, 'BAD_REQUEST', 'Missing Google credential.');
  let identity;
  try {
    identity = await verifyGoogleIdToken(credential, { clientId, keys: keySource });
  } catch (err) {
    if (err instanceof GoogleTokenError) return fail(res, 401, 'BAD_CREDENTIAL', 'Google sign-in couldn’t be verified. Please try again.');
    return fail(res, 502, 'UPSTREAM_FAILED', 'Couldn’t reach Google to check the sign-in. Please try again.');
  }
  const now = Date.now();
  const user = await upsertGoogleUser(db, identity, now);
  const session = await createSession(db, user.id, now);
  // The picture is passed on, not stored.
  res.json({ ...session, user: { ...user, picture: identity.picture } } satisfies SignInResponse);
});

authRouter.post('/dev', async (req, res) => {
  const db = await accountsDb();
  if (!db || !devLogin) return fail(res, 404, 'NOT_FOUND', 'Not found.');
  const email = (req.body as { email?: unknown } | undefined)?.email;
  const clean = typeof email === 'string' && /^[^@\s]{1,64}@[^@\s]{1,190}$/.test(email) ? email : 'test.driver@example.com';
  const now = Date.now();
  const user = await upsertGoogleUser(db, { sub: `dev:${clean}`, email: clean, emailVerified: true, name: 'Test Driver' }, now);
  const session = await createSession(db, user.id, now);
  res.json({ ...session, user } satisfies SignInResponse);
});

authRouter.post('/signout', async (req, res) => {
  const db = userDb();
  const token = bearer(req);
  if (db && token) await deleteSession(db, token);
  res.status(204).end();
});

accountRouter.use(requireUser);

accountRouter.get('/', (_req, res) => {
  const { user, expiresAt } = authed(res);
  res.json({ user, expiresAt });
});

accountRouter.delete('/', async (_req, res) => {
  const { db, user } = authed(res);
  await deleteUser(db, user.id);
  res.status(204).end();
});

accountRouter.get('/settings', async (_req, res) => {
  const { db, user, expiresAt } = authed(res);
  res.json({ settings: await getSettings(db, user.id), expiresAt } satisfies SettingsResponse);
});

accountRouter.put('/settings/:kind', async (req, res) => {
  const { db, user } = authed(res);
  const kind = req.params.kind;
  if (!isKind(kind)) return fail(res, 400, 'BAD_REQUEST', 'Unknown kind of setting.');
  const body = req.body as { data?: unknown; updatedAt?: unknown } | undefined;
  const now = Date.now();
  const updatedAt = body?.updatedAt;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return fail(res, 400, 'BAD_REQUEST', 'Missing updatedAt.');
  if (!body?.data || typeof body.data !== 'object' || Array.isArray(body.data)) return fail(res, 400, 'BAD_REQUEST', 'Settings must be an object.');
  const json = JSON.stringify(body.data);
  if (new TextEncoder().encode(json).length > MAX_SETTINGS_BYTES) return fail(res, 413, 'TOO_LARGE', 'These settings are too large to save.');
  res.json((await putSettings(db, user.id, kind, json, Math.round(updatedAt), now)) satisfies PutSettingsResponse);
});

accountRouter.get('/drives', async (_req, res) => {
  const { db, user } = authed(res);
  res.json({ drives: await getMyDrives(db, user.id) } satisfies MyDrivesResponse);
});

accountRouter.put('/drives/:id', async (req, res) => {
  const { db, user } = authed(res);
  const body = req.body as { drive?: unknown; base?: unknown } | undefined;
  const raw = body?.drive;
  const base = body?.base;
  if (base !== null && !(typeof base === 'number' && Number.isSafeInteger(base) && base >= 0)) {
    return fail(res, 400, 'BAD_REQUEST', 'That drive can’t be saved.');
  }
  if (new TextEncoder().encode(JSON.stringify(raw ?? null)).length > MAX_MY_DRIVE_BYTES * 2) {
    return fail(res, 413, 'TOO_LARGE', 'This drive is too large to save.');
  }
  const drive = sanitizeMyDrive(raw);
  if (!drive || drive.id !== req.params.id) return fail(res, 400, 'BAD_REQUEST', 'That drive can’t be saved.');
  if (new TextEncoder().encode(JSON.stringify(drive)).length > MAX_MY_DRIVE_BYTES) {
    return fail(res, 413, 'TOO_LARGE', 'This drive is too large to save.');
  }
  const r = await putMyDrive(db, user.id, drive, base, Date.now());
  if (r.limit === 'count') {
    return fail(res, 409, 'TOO_MANY', `You can keep up to ${MAX_MY_DRIVES} drives. Remove some you no longer need first.`);
  }
  if (r.limit === 'bytes') {
    return fail(res, 413, 'TOO_LARGE', 'Your saved drives storage limit is full. Remove some drives you no longer need first.');
  }
  res.json({ applied: r.applied, ...(r.drive ? { drive: r.drive } : {}) } satisfies PutMyDriveResponse);
});

accountRouter.delete('/drives/:id', async (req, res) => {
  const { db, user } = authed(res);
  if (!MY_DRIVE_ID.test(req.params.id)) return fail(res, 400, 'BAD_REQUEST', 'Unknown drive.');
  const q = req.query.base;
  let base: number | undefined;
  if (q !== undefined) {
    base = typeof q === 'string' && /^\d{1,16}$/.test(q) ? Number(q) : NaN;
    if (!Number.isSafeInteger(base)) return fail(res, 400, 'BAD_REQUEST', 'Unknown drive.');
  }
  const r = await deleteMyDrive(db, user.id, req.params.id, base);
  if (r.applied) res.status(204).end();
  else res.json(r satisfies PutMyDriveResponse);
});
