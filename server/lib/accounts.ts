/** Account queries on the user database (server/lib/userDb.ts): users, sessions and synced settings. */
import {
  MAX_MY_DRIVES,
  MAX_USER_MY_DRIVES_BYTES,
  type AccountUser,
  type MyDrive,
  type SettingsDoc,
  type SettingsKind,
} from '../../src/shared/api';
import type { GoogleIdentity } from './googleAuth';
import { myDriveSlot, openUserData, readableRowGuard, sealUserData, settingsSlot } from './userDataCrypto';
import type { SqlDb } from './userDb';

/** A session lasts this long and is extended when it is used within its last half. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Older sessions beyond this many per user are dropped at sign-in (lost devices, cleared browsers). */
export const MAX_SESSIONS_PER_USER = 20;
/** A device clock this far ahead is not trusted: its change is stamped with the server's time instead. */
export const MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000;

interface UserRow {
  id: string;
  email: string;
  name: string | null;
}

const toUser = (r: UserRow): AccountUser => ({ id: r.id, email: r.email, ...(r.name ? { name: r.name } : {}) });

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function hashToken(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Finds the account for a Google identity (by its stable `sub`), creating it on first sign-in. */
export async function upsertGoogleUser(db: SqlDb, id: GoogleIdentity, now: number): Promise<AccountUser> {
  const found = await db.first<UserRow>('SELECT id, email, name FROM users WHERE google_sub = ?', [id.sub]);
  if (found) {
    if (found.email !== id.email || (found.name ?? undefined) !== id.name) {
      await db.run('UPDATE users SET email = ?, name = ?, updated_at = ? WHERE id = ?', [id.email, id.name ?? null, now, found.id]);
    }
    return toUser({ id: found.id, email: id.email, name: id.name ?? null });
  }
  const userId = `u_${randomToken(12)}`;
  const inserted = await db.run(
    'INSERT INTO users (id, google_sub, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (google_sub) DO NOTHING',
    [userId, id.sub, id.email, id.name ?? null, now, now],
  );
  if (inserted.changes === 0) {
    // Concurrent first-time sign-in won the insert: return that user row.
    const raced = await db.first<UserRow>('SELECT id, email, name FROM users WHERE google_sub = ?', [id.sub]);
    if (raced) return toUser(raced);
  }
  return toUser({ id: userId, email: id.email, name: id.name ?? null });
}

export async function createSession(db: SqlDb, userId: string, now: number): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken();
  const expiresAt = now + SESSION_TTL_MS;
  await db.batch([
    { sql: 'DELETE FROM sessions WHERE user_id = ? AND expires_at < ?', params: [userId, now] },
    {
      // Keep the newest sessions only; the one created below makes it MAX_SESSIONS_PER_USER.
      sql: `DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (
              SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
      params: [userId, userId, MAX_SESSIONS_PER_USER - 1],
    },
    {
      sql: 'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      params: [await hashToken(token), userId, now, expiresAt],
    },
  ]);
  return { token, expiresAt };
}

/** The signed-in user for a bearer token, or undefined (unknown, expired or deleted). Extends a well-used session. */
export async function sessionUser(db: SqlDb, token: string, now: number): Promise<{ user: AccountUser; expiresAt: number } | undefined> {
  if (!token || token.length > 128) return undefined;
  const hash = await hashToken(token);
  const row = await db.first<UserRow & { expires_at: number }>(
    `SELECT u.id, u.email, u.name, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    [hash, now],
  );
  if (!row) return undefined;
  let expiresAt = row.expires_at;
  if (expiresAt - now < SESSION_TTL_MS / 2) {
    expiresAt = now + SESSION_TTL_MS;
    await db.run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', [expiresAt, hash]);
  }
  return { user: toUser(row), expiresAt };
}

export async function deleteSession(db: SqlDb, token: string): Promise<void> {
  await db.run('DELETE FROM sessions WHERE token_hash = ?', [await hashToken(token)]);
}

/** Tables holding a user's rows, child tables first. Every new user-owned table must be added here. */
export const USER_TABLES = ['my_drives', 'settings', 'sessions'] as const;

/** Deletes the account and everything it owns, in one transaction. */
export async function deleteUser(db: SqlDb, userId: string): Promise<void> {
  await db.batch([
    ...USER_TABLES.map((t) => ({ sql: `DELETE FROM ${t} WHERE user_id = ?`, params: [userId] })),
    { sql: 'DELETE FROM users WHERE id = ?', params: [userId] },
  ]);
}

interface SettingsRow {
  kind: SettingsKind;
  data: string;
  updated_at: number;
}

// The `data` column of settings and my_drives is encrypted at rest (server/lib/userDataCrypto.ts).
const toDoc = async (userId: string, r: SettingsRow): Promise<SettingsDoc> => ({
  kind: r.kind,
  data: JSON.parse(await openUserData(userId, settingsSlot(r.kind), r.data)) as unknown,
  updatedAt: r.updated_at,
});

const toMyDrive = async (userId: string, id: string, data: string): Promise<MyDrive> =>
  JSON.parse(await openUserData(userId, myDriveSlot(id), data)) as MyDrive;

export async function getSettings(db: SqlDb, userId: string): Promise<SettingsDoc[]> {
  const rows = await db.all<SettingsRow>('SELECT kind, data, updated_at FROM settings WHERE user_id = ? ORDER BY kind', [userId]);
  return Promise.all(rows.map((r) => toDoc(userId, r)));
}

/**
 * Last write wins: the document is stored unless the account already holds a newer one (then that one comes back
 * with applied: false for the device to adopt). `json` is the already-serialized, size-checked document.
 */
export async function putSettings(
  db: SqlDb,
  userId: string,
  kind: SettingsKind,
  json: string,
  updatedAt: number,
  now: number,
): Promise<{ applied: boolean; doc: SettingsDoc }> {
  const at = updatedAt > now + MAX_CLOCK_AHEAD_MS ? now : updatedAt;
  const guard = await readableRowGuard('settings.data');
  const r = await db.run(
    `INSERT INTO settings (user_id, kind, data, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
     WHERE excluded.updated_at >= settings.updated_at AND ${guard.sql}`,
    [userId, kind, await sealUserData(userId, settingsSlot(kind), json), at, ...guard.params],
  );
  if (r.changes > 0) return { applied: true, doc: { kind, data: JSON.parse(json) as unknown, updatedAt: at } };
  const current = await db.first<SettingsRow>('SELECT kind, data, updated_at FROM settings WHERE user_id = ? AND kind = ?', [userId, kind]);
  if (!current) throw new Error('settings row vanished');
  return { applied: false, doc: await toDoc(userId, current) };
}

// ----- Saved & driven drives -----

export async function getMyDrives(db: SqlDb, userId: string): Promise<MyDrive[]> {
  const rows = await db.all<{ id: string; data: string }>('SELECT id, data FROM my_drives WHERE user_id = ? ORDER BY updated_at DESC', [userId]);
  return Promise.all(rows.map((r) => toMyDrive(userId, r.id, r.data)));
}

export async function countMyDrives(db: SqlDb, userId: string): Promise<number> {
  return (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM my_drives WHERE user_id = ?', [userId]))?.n ?? 0;
}

/**
 * Compare-and-set: the change applies only if the stored copy is still the one it was made from (`base` is that
 * copy's updatedAt, or null for "this drive is new"). Otherwise nothing changes and the answer carries the current
 * copy (none if it was removed) so the device can redo the change on it. Two devices can then never undo each
 * other's rating or save. `drive` is already validated; its updatedAt is clamped to the server clock and kept above
 * `base`, so every applied change moves the version forward.
 */
export async function putMyDrive(
  db: SqlDb,
  userId: string,
  drive: MyDrive,
  base: number | null,
  now: number,
  limits: { maxCount?: number; maxBytes?: number } = {},
): Promise<{ applied: boolean; drive?: MyDrive; limit?: 'count' | 'bytes' }> {
  const maxCount = limits.maxCount ?? MAX_MY_DRIVES;
  const maxBytes = limits.maxBytes ?? MAX_USER_MY_DRIVES_BYTES;
  const updatedAt = Math.max(Math.min(drive.updatedAt, now + MAX_CLOCK_AHEAD_MS), (base ?? 0) + 1);
  const stored: MyDrive = { ...drive, updatedAt };
  const plain = JSON.stringify(stored);
  // The account's byte cap counts the drives' JSON before encryption (plain_bytes), like it did before rows were
  // encrypted; rows from before migrations/0003 count their stored length.
  const bytes = new TextEncoder().encode(plain).length;
  const json = await sealUserData(userId, myDriveSlot(stored.id), plain);
  const used = 'COALESCE(SUM(COALESCE(plain_bytes, LENGTH(CAST(data AS BLOB)))), 0)';
  const guard = await readableRowGuard('data');
  const r =
    base === null
      ? await db.run(
          `INSERT INTO my_drives (user_id, id, data, updated_at, plain_bytes)
           SELECT ?, ?, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM my_drives WHERE user_id = ?) < ?
             AND (SELECT ${used} FROM my_drives WHERE user_id = ?) + ? <= ?
           ON CONFLICT (user_id, id) DO NOTHING`,
          [userId, stored.id, json, updatedAt, bytes, userId, maxCount, userId, bytes, maxBytes],
        )
      : await db.run(
          `UPDATE my_drives SET data = ?, updated_at = ?, plain_bytes = ?
           WHERE user_id = ? AND id = ? AND updated_at = ? AND ${guard.sql}
             AND (SELECT ${used} FROM my_drives WHERE user_id = ? AND id != ?) + ? <= ?`,
          [json, updatedAt, bytes, userId, stored.id, base, ...guard.params, userId, stored.id, bytes, maxBytes],
        );
  if (r.changes > 0) return { applied: true, drive: stored };
  const cur = await getMyDrive(db, userId, stored.id);
  if (base === null && !cur) {
    // Neither inserted nor already present: atomic quota guard blocked the insert.
    const count = await countMyDrives(db, userId);
    return { applied: false, limit: count >= maxCount ? 'count' : 'bytes' };
  }
  if (base !== null && cur && cur.updatedAt === base) {
    // Version still matches, so the byte-cap guard blocked the update.
    return { applied: false, limit: 'bytes' };
  }
  return { applied: false, drive: cur };
}

export async function getMyDrive(db: SqlDb, userId: string, id: string): Promise<MyDrive | undefined> {
  const row = await db.first<{ data: string }>('SELECT data FROM my_drives WHERE user_id = ? AND id = ?', [userId, id]);
  return row ? toMyDrive(userId, id, row.data) : undefined;
}

/** Removes the drive; with `base`, only if it is still that version (else returns the current copy, unchanged). */
export async function deleteMyDrive(
  db: SqlDb,
  userId: string,
  id: string,
  base?: number,
): Promise<{ applied: boolean; drive?: MyDrive }> {
  const r =
    base === undefined
      ? await db.run('DELETE FROM my_drives WHERE user_id = ? AND id = ?', [userId, id])
      : await db.run('DELETE FROM my_drives WHERE user_id = ? AND id = ? AND updated_at = ?', [userId, id, base]);
  if (r.changes > 0 || base === undefined) return { applied: true };
  const cur = await getMyDrive(db, userId, id);
  return cur ? { applied: false, drive: cur } : { applied: true };
}
