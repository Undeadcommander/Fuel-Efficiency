/**
 * Encryption at rest for synced account data (the `data` column of `settings` and `my_drives`), done by the server
 * with a key kept apart from the database: a leaked D1 export, backup or console view shows only ciphertext. It is not
 * end-to-end encryption: the Worker holds the key and decrypts for signed-in users.
 *
 * Keys (Worker secrets / .env):
 *   USER_DATA_KEY           32 random bytes, base64 (`openssl rand -base64 32`). Encrypts new writes. Back it up:
 *                           a Worker secret can't be read back, and without the key the data is unreadable.
 *   USER_DATA_KEY_OLD       optional, comma-separated retired keys, still accepted for reading (key rotation). While
 *                           set, the sweep re-encrypts rows to the current key; remove a retired key only after no
 *                           row names it (`SELECT COUNT(*) FROM my_drives WHERE substr(data, 6, 8) = '<key id>'`, same
 *                           for settings; the key id is logged by the sweep).
 *   USER_DATA_KEY_REQUIRED  "1" (set on the Worker; any value but empty/0/false counts): accounts refuse to run
 *                           without a valid key rather than store plaintext. Unset locally, where no key means
 *                           plaintext rows (development only).
 *
 * Stored form: `enc1.<key id>.<iv>.<ciphertext>` (base64url). enc1 = deflate-raw, then AES-256-GCM with a per-user
 * key (HKDF-SHA-256 of the master key, info = user id) and the row's owner and slot as associated data, so a row
 * copied to another user or slot fails to decrypt. Rows without the prefix are legacy plaintext JSON: they are still
 * read, and `encryptLegacyRows` rewrites them. Writes never replace a row sealed under a key the server doesn't hold
 * (`readableRowGuard`), so a wrong key set by mistake can't destroy data.
 */
import type { SqlDb } from './userDb';

const PREFIX = 'enc1.';
/** Key ids are 8 base64url characters: a row's key id is substr(data, 6, 8). */
const KID_LENGTH = 8;
const HKDF_SALT = new TextEncoder().encode('throttle-coach/user-data/v1');
const IV_BYTES = 12;
const MAX_CACHED_USER_KEYS = 256;

/** Encryption is required but its key is missing or malformed, or a row names a key the server doesn't have. */
export class UserDataKeyError extends Error {
  override name = 'UserDataKeyError';
}

interface MasterKey {
  kid: string;
  hkdf: CryptoKey;
}

interface Keyring {
  current?: MasterKey;
  byKid: Map<string, MasterKey>;
  /** A key is set but unusable (never store plaintext or guess in that case). */
  error?: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64urlEncode(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64Decode(text: string): Uint8Array<ArrayBuffer> | undefined {
  const t = text.trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t)) return undefined;
  try {
    const s = atob(t.padEnd(Math.ceil(t.length / 4) * 4, '='));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

async function loadMasterKey(text: string): Promise<MasterKey> {
  const raw = b64Decode(text);
  if (!raw || raw.length !== 32) throw new UserDataKeyError('must be 32 bytes, base64-encoded');
  const id = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...enc.encode('throttle-coach key id:'), ...raw])));
  const hkdf = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  return { kid: b64urlEncode(id).slice(0, KID_LENGTH), hkdf };
}

async function loadKeyring(current: string, old: string): Promise<Keyring> {
  const ring: Keyring = { byKid: new Map() };
  let name = 'USER_DATA_KEY';
  try {
    if (current) {
      ring.current = await loadMasterKey(current);
      ring.byKid.set(ring.current.kid, ring.current);
    }
    name = 'USER_DATA_KEY_OLD';
    for (const part of old.split(',').map((s) => s.trim()).filter(Boolean)) {
      const k = await loadMasterKey(part);
      if (!ring.byKid.has(k.kid)) ring.byKid.set(k.kid, k);
    }
    // Retired keys without a current one: rows could be read but every write would be plaintext.
    if (!ring.current && ring.byKid.size) throw new UserDataKeyError('is set without USER_DATA_KEY');
  } catch (err) {
    ring.current = undefined;
    ring.error = `${name} ${err instanceof Error ? err.message : 'is unusable'}`;
  }
  return ring;
}

let cachedRing: { source: string; ring: Promise<Keyring> } | undefined;
const userKeys = new Map<string, Promise<CryptoKey>>();

/** The keys from the environment, re-read when it changes (tests, local .env reloads). */
function keyring(): Promise<Keyring> {
  const current = process.env.USER_DATA_KEY?.trim() ?? '';
  const old = process.env.USER_DATA_KEY_OLD?.trim() ?? '';
  const source = `${current}\n${old}`;
  if (cachedRing?.source !== source) {
    cachedRing = { source, ring: loadKeyring(current, old) };
    userKeys.clear();
  }
  return cachedRing.ring;
}

const required = (): boolean => !['', '0', 'false', 'no', 'off'].includes((process.env.USER_DATA_KEY_REQUIRED ?? '').trim().toLowerCase());

function userKey(master: MasterKey, userId: string): Promise<CryptoKey> {
  const id = `${master.kid}:${userId}`;
  let key = userKeys.get(id);
  if (!key) {
    key = crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: enc.encode(userId) },
      master.hkdf,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    key.catch(() => userKeys.delete(id));
    userKeys.set(id, key);
    if (userKeys.size > MAX_CACHED_USER_KEYS) userKeys.delete(userKeys.keys().next().value!);
  }
  return key;
}

async function pipeThrough(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const body = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(body).arrayBuffer());
}

const aad = (userId: string, slot: string) => enc.encode(`throttle-coach:${slot}:${userId}`);

/**
 * Whether accounts may run: 'on' (a valid key), 'off' (no key and none required: plaintext, local development) or
 * 'misconfigured' (a key is set but malformed, or one is required and missing). Callers refuse service on the last.
 */
export async function userDataEncryption(): Promise<'on' | 'off' | 'misconfigured'> {
  const ring = await keyring();
  if (ring.error) return 'misconfigured';
  if (ring.current) return 'on';
  return required() ? 'misconfigured' : 'off';
}

/** Encrypts one row's JSON for storage. `slot` names the row within the user (e.g. `settings:app`, `my_drives:<id>`). */
export async function sealUserData(userId: string, slot: string, json: string): Promise<string> {
  const ring = await keyring();
  if (ring.error) throw new UserDataKeyError(ring.error);
  if (!ring.current) {
    if (required()) throw new UserDataKeyError('USER_DATA_KEY is required but not set');
    return json;
  }
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const packed = await pipeThrough(enc.encode(json), new CompressionStream('deflate-raw'));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(userId, slot) },
    await userKey(ring.current, userId),
    packed as Uint8Array<ArrayBuffer>,
  );
  return `${PREFIX}${ring.current.kid}.${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
}

/** The JSON stored in a row: decrypts `enc1.` values, passes legacy plaintext through. Throws if it can't be read. */
export async function openUserData(userId: string, slot: string, stored: string): Promise<string> {
  if (!isSealed(stored)) return stored;
  const [kid, ivText, ctText] = stored.slice(PREFIX.length).split('.');
  const ring = await keyring();
  const master = kid ? ring.byKid.get(kid) : undefined;
  if (!master) throw new UserDataKeyError(`no key for stored user data (key id ${kid ?? '?'})`);
  const iv = ivText ? b64Decode(ivText) : undefined;
  const ct = ctText ? b64Decode(ctText) : undefined;
  if (!iv || iv.length !== IV_BYTES || !ct) throw new UserDataKeyError('malformed stored user data');
  const packed = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad(userId, slot) },
    await userKey(master, userId),
    ct,
  );
  return dec.decode(await pipeThrough(new Uint8Array(packed), new DecompressionStream('deflate-raw')));
}

export const isSealed = (stored: string): boolean => stored.startsWith(PREFIX);

export const settingsSlot = (kind: string) => `settings:${kind}`;
export const myDriveSlot = (id: string) => `my_drives:${id}`;

/**
 * SQL that is true when the row's `column` may be overwritten: plaintext, or sealed under a key the server holds.
 * Added to every write that replaces a row, so a write never destroys data it can't read (e.g. a wrong key deployed
 * without USER_DATA_KEY_OLD): the write is refused and the read that follows fails loudly instead.
 */
export async function readableRowGuard(column: string): Promise<{ sql: string; params: string[] }> {
  const kids = [...(await keyring()).byKid.keys()];
  const known = kids.length ? ` OR substr(${column}, ${PREFIX.length + 1}, ${KID_LENGTH}) IN (${kids.map(() => '?').join(', ')})` : '';
  return { sql: `(substr(${column}, 1, ${PREFIX.length}) != '${PREFIX}'${known})`, params: kids };
}

const SWEEP_TABLES = [
  { table: 'settings', key: 'kind', slot: settingsSlot, plainIndex: 'settings_plaintext', plainBytes: false },
  { table: 'my_drives', key: 'id', slot: myDriveSlot, plainIndex: 'my_drives_plaintext', plainBytes: true },
] as const;

/**
 * Seals rows still stored as plaintext (written before encryption) and, while retired keys are configured, re-seals
 * rows under them with the current key; at most `max` rows per call. Each rewrite is compare-and-set on the old value
 * and keeps updated_at, so a concurrent sync write simply wins and device versions don't move. Rows that can't be
 * read are logged and left alone. Does nothing without a key. `more`: rows may remain (call again later).
 */
export async function encryptLegacyRows(db: SqlDb, opts: { batch?: number; max?: number } = {}): Promise<{ sealed: number; more: boolean }> {
  if ((await userDataEncryption()) !== 'on') return { sealed: 0, more: false };
  const ring = await keyring();
  const current = ring.current!;
  // 20 rows ≈ 24 D1 queries, well inside the 50-queries-per-request limit of the Workers Free plan with the
  // request's own queries (the sweep runs in the same invocation, via waitUntil).
  const max = opts.max ?? 20;
  const batch = Math.min(opts.batch ?? 50, max);
  let sealed = 0;
  const passes = SWEEP_TABLES.flatMap((t) => [
    // Plaintext rows, through the partial index from migrations/0003 (the WHERE must match its text exactly).
    { ...t, from: `${t.table} INDEXED BY ${t.plainIndex}`, where: `substr(data, 1, 5) != 'enc1.'`, params: [] as string[] },
    // Rows under a retired key (a full scan, only while USER_DATA_KEY_OLD is set).
    ...(ring.byKid.size > 1
      ? [{ ...t, from: t.table, where: `substr(data, 1, ${PREFIX.length + KID_LENGTH + 1}) != ?`, params: [`${PREFIX}${current.kid}.`] }]
      : []),
  ]);
  for (const pass of passes) {
    let after: [string, string] = ['', ''];
    for (;;) {
      if (sealed >= max) return { sealed, more: true };
      const limit = Math.min(batch, max - sealed);
      const rows = await db.all<{ user_id: string; k: string; data: string }>(
        `SELECT user_id, ${pass.key} AS k, data FROM ${pass.from}
         WHERE ${pass.where} AND (user_id, ${pass.key}) > (?, ?) ORDER BY user_id, ${pass.key} LIMIT ?`,
        [...pass.params, ...after, limit],
      );
      for (const r of rows) {
        after = [r.user_id, r.k];
        const slot = pass.slot(r.k);
        let json: string;
        try {
          json = await openUserData(r.user_id, slot, r.data);
        } catch (err) {
          console.error(`[accounts] can't re-encrypt ${pass.table} row (${err instanceof Error ? err.message : 'unreadable'})`);
          continue;
        }
        const next = await sealUserData(r.user_id, slot, json);
        const set = pass.plainBytes ? 'data = ?, plain_bytes = ?' : 'data = ?';
        const setParams = pass.plainBytes ? [next, enc.encode(json).length] : [next];
        const u = await db.run(`UPDATE ${pass.table} SET ${set} WHERE user_id = ? AND ${pass.key} = ? AND data = ?`, [
          ...setParams,
          r.user_id,
          r.k,
          r.data,
        ]);
        if (u.changes > 0) sealed++;
      }
      if (rows.length < limit) break;
    }
  }
  if (sealed || ring.byKid.size > 1) console.log(`[accounts] encrypted ${sealed} stored rows with key ${current.kid}`);
  return { sealed, more: false };
}

/** Between sweep runs while rows remain, and after a failed run. */
const SWEEP_AGAIN_MS = 60_000;
const SWEEP_RETRY_MS = 10 * 60_000;

interface SweepState {
  running?: Promise<number>;
  nextAt: number;
  done: boolean;
}
const sweeps = new WeakMap<SqlDb, SweepState>();

/**
 * Background encryption of stored rows, per database binding (Worker isolate): a short run (20 rows) at most once a
 * minute while rows remain, then never again in this isolate; after a failure, not for 10 minutes. Resolves to the
 * rows sealed by this call's run (0 when none ran).
 */
export function legacySweep(db: SqlDb, now = Date.now()): Promise<number> {
  let state = sweeps.get(db);
  if (!state) {
    state = { nextAt: 0, done: false };
    sweeps.set(db, state);
  }
  if (state.running) return state.running;
  if (state.done || now < state.nextAt) return Promise.resolve(0);
  const s = state;
  s.running = encryptLegacyRows(db)
    .then((r) => {
      s.done = !r.more;
      s.nextAt = Date.now() + SWEEP_AGAIN_MS;
      return r.sealed;
    })
    .catch((err: unknown) => {
      console.error('[accounts] encrypting stored rows failed:', err instanceof Error ? err.message : 'unknown');
      s.nextAt = Date.now() + SWEEP_RETRY_MS;
      return 0;
    })
    .finally(() => {
      s.running = undefined;
    });
  return s.running;
}
