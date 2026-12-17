import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MyDrive } from '../../src/shared/api';
import { SAMPLE_TWISTY_DRIVE } from '../../src/shared/fixtures/drives';
import { getMyDrive, getMyDrives, getSettings, putMyDrive, putSettings } from './accounts';
import { openSqliteDb } from './sqliteDb';
import {
  encryptLegacyRows,
  isSealed,
  legacySweep,
  myDriveSlot,
  openUserData,
  sealUserData,
  settingsSlot,
  UserDataKeyError,
  userDataEncryption,
} from './userDataCrypto';
import type { SqlDb } from './userDb';

const newKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const ENV = ['USER_DATA_KEY', 'USER_DATA_KEY_OLD', 'USER_DATA_KEY_REQUIRED'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

beforeEach(() => {
  for (const k of ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const json = JSON.stringify({ car: 'Miata', note: 'secret back road near Sharon Springs · café 🚗 “quotes”', n: [1, 2, 3] });

describe('userDataCrypto', () => {
  it('stores plaintext when no key is set and none is required (local development)', async () => {
    expect(await userDataEncryption()).toBe('off');
    expect(await sealUserData('u1', settingsSlot('app'), json)).toBe(json);
    expect(await openUserData('u1', settingsSlot('app'), json)).toBe(json);
  });

  it('round-trips, and the stored value reveals nothing of the data', async () => {
    process.env.USER_DATA_KEY = newKey();
    expect(await userDataEncryption()).toBe('on');
    const sealed = await sealUserData('u1', settingsSlot('app'), json);
    expect(isSealed(sealed)).toBe(true);
    expect(sealed).toMatch(/^enc1\.[A-Za-z0-9_-]{8}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain('Miata');
    expect(sealed).not.toContain('Sharon');
    expect(await openUserData('u1', settingsSlot('app'), sealed)).toBe(json);
    // A fresh IV every time.
    expect(await sealUserData('u1', settingsSlot('app'), json)).not.toBe(sealed);
  });

  it('a row moved to another user or slot, or altered, fails to decrypt', async () => {
    process.env.USER_DATA_KEY = newKey();
    const sealed = await sealUserData('u1', myDriveSlot('d_a'), json);
    await expect(openUserData('u2', myDriveSlot('d_a'), sealed)).rejects.toThrow();
    await expect(openUserData('u1', myDriveSlot('d_b'), sealed)).rejects.toThrow();
    const last = sealed.at(-2) === 'A' ? 'B' : 'A';
    await expect(openUserData('u1', myDriveSlot('d_a'), `${sealed.slice(0, -2)}${last}${sealed.at(-1)}`)).rejects.toThrow();
    const [, kid, iv, ct] = sealed.split('.');
    for (const bad of ['enc1.zzzz', `enc1.${kid}`, `enc1.${kid}.${iv}`, `enc1.${kid}.AAAA.${ct}`, `enc1.${kid}.${iv}.!!`]) {
      await expect(openUserData('u1', myDriveSlot('d_a'), bad)).rejects.toThrow(UserDataKeyError);
    }
    // Truncated tag / ciphertext.
    await expect(openUserData('u1', myDriveSlot('d_a'), `enc1.${kid}.${iv}.${ct!.slice(0, 10)}`)).rejects.toThrow();
  });

  it('reads rows written with a retired key listed in USER_DATA_KEY_OLD', async () => {
    const a = newKey();
    const b = newKey();
    process.env.USER_DATA_KEY = a;
    const sealed = await sealUserData('u1', settingsSlot('app'), json);
    process.env.USER_DATA_KEY = b;
    await expect(openUserData('u1', settingsSlot('app'), sealed)).rejects.toThrow(UserDataKeyError);
    process.env.USER_DATA_KEY_OLD = `${newKey()}, ${a}`;
    expect(await openUserData('u1', settingsSlot('app'), sealed)).toBe(json);
    expect((await sealUserData('u1', settingsSlot('app'), json)).split('.')[1]).not.toBe(sealed.split('.')[1]);
  });

  it('refuses to store plaintext when the key is malformed or required but missing', async () => {
    process.env.USER_DATA_KEY = 'too-short';
    expect(await userDataEncryption()).toBe('misconfigured');
    await expect(sealUserData('u1', settingsSlot('app'), json)).rejects.toThrow(UserDataKeyError);
    process.env.USER_DATA_KEY = newKey();
    process.env.USER_DATA_KEY_OLD = 'nope';
    expect(await userDataEncryption()).toBe('misconfigured');
    delete process.env.USER_DATA_KEY;
    delete process.env.USER_DATA_KEY_OLD;
    process.env.USER_DATA_KEY_REQUIRED = '1';
    expect(await userDataEncryption()).toBe('misconfigured');
    await expect(sealUserData('u1', settingsSlot('app'), json)).rejects.toThrow(UserDataKeyError);
    process.env.USER_DATA_KEY_REQUIRED = 'true';
    expect(await userDataEncryption()).toBe('misconfigured');
    process.env.USER_DATA_KEY_REQUIRED = '0';
    expect(await userDataEncryption()).toBe('off');
    // Retired keys without a current one would read but write plaintext.
    process.env.USER_DATA_KEY_OLD = newKey();
    expect(await userDataEncryption()).toBe('misconfigured');
    await expect(sealUserData('u1', settingsSlot('app'), json)).rejects.toThrow(/USER_DATA_KEY_OLD/);
  });

  it('accepts base64url keys', async () => {
    process.env.USER_DATA_KEY = newKey().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(await userDataEncryption()).toBe('on');
  });

  describe('stored rows', () => {
    let db: SqlDb;
    beforeEach(async () => {
      db = openSqliteDb(':memory:');
      for (const u of ['u1', 'u2', 'u3']) {
        await db.run('INSERT INTO users (id, google_sub, email, created_at, updated_at) VALUES (?, ?, ?, 1, 1)', [u, `s_${u}`, `${u}@example.com`]);
      }
    });
    const drive = (over: Partial<MyDrive> = {}): MyDrive => ({
      id: 'd_twisty01',
      drive: SAMPLE_TWISTY_DRIVE,
      saved: true,
      savedAt: 1_000,
      drivenCount: 0,
      updatedAt: 1_000,
      ...over,
    });
    const rawRows = () =>
      db.all<{ data: string; updated_at: number }>(
        'SELECT data, updated_at FROM (SELECT user_id, kind AS k, data, updated_at FROM settings UNION ALL SELECT user_id, id, data, updated_at FROM my_drives) ORDER BY user_id, k',
      );

    it('encrypts plaintext rows in place, keeping updated_at, and leaves them readable', async () => {
      await putSettings(db, 'u1', 'app', '{"theme":"dark"}', 111, Date.now()); // no key yet: plaintext
      await db.run('INSERT INTO my_drives (user_id, id, data, updated_at) VALUES (?, ?, ?, ?)', ['u2', 'd_one', '{"id":"d_one","updatedAt":222}', 222]);
      expect(await encryptLegacyRows(db)).toEqual({ sealed: 0, more: false }); // no key: nothing to do

      process.env.USER_DATA_KEY = newKey();
      expect(await encryptLegacyRows(db, { batch: 1 })).toEqual({ sealed: 2, more: false });
      const rows = await rawRows();
      expect(rows.map((r) => isSealed(r.data))).toEqual([true, true]);
      expect(rows.map((r) => r.updated_at)).toEqual([111, 222]);
      expect(await getSettings(db, 'u1')).toEqual([{ kind: 'app', data: { theme: 'dark' }, updatedAt: 111 }]);
      expect(await getMyDrives(db, 'u2')).toEqual([{ id: 'd_one', updatedAt: 222 }]);
      // The sealed drive records its plaintext size for the storage cap.
      expect(await db.first('SELECT plain_bytes FROM my_drives')).toEqual({ plain_bytes: '{"id":"d_one","updatedAt":222}'.length });
      expect(await encryptLegacyRows(db)).toEqual({ sealed: 0, more: false });
    });

    it('works through many rows a run at a time, and loses to a concurrent write', async () => {
      for (const u of ['u1', 'u2', 'u3']) {
        for (const k of ['app', 'owner'] as const) await putSettings(db, u, k, `{"u":"${u}","k":"${k}"}`, 5, Date.now());
      }
      process.env.USER_DATA_KEY = newKey();
      // A device writes u1/owner between the sweep's read and its rewrite.
      const racing: SqlDb = {
        ...db,
        run: async (sql, params) => {
          if (sql.startsWith('UPDATE settings') && params?.[2] === 'owner' && params[1] === 'u1') {
            await putSettings(db, 'u1', 'owner', '{"from":"device"}', 9, Date.now());
          }
          return db.run(sql, params);
        },
      };
      // 6 rows: the first run seals 4 (skipping the one the device rewrote), the second the last one.
      expect(await encryptLegacyRows(racing, { max: 4, batch: 3 })).toEqual({ sealed: 4, more: true });
      expect(await encryptLegacyRows(racing, { max: 4, batch: 3 })).toEqual({ sealed: 1, more: false });
      expect((await rawRows()).every((r) => isSealed(r.data))).toBe(true);
      expect(await getSettings(db, 'u1')).toEqual([
        { kind: 'app', data: { u: 'u1', k: 'app' }, updatedAt: 5 },
        { kind: 'owner', data: { from: 'device' }, updatedAt: 9 },
      ]);
    });

    it('re-encrypts rows to the current key while a retired key is configured', async () => {
      const a = newKey();
      process.env.USER_DATA_KEY = a;
      await putSettings(db, 'u1', 'app', '{"theme":"dark"}', 1, Date.now());
      const before = (await rawRows())[0]!.data;
      process.env.USER_DATA_KEY = newKey();
      process.env.USER_DATA_KEY_OLD = a;
      expect(await encryptLegacyRows(db)).toEqual({ sealed: 1, more: false });
      const after = (await rawRows())[0]!.data;
      expect(after.split('.')[1]).not.toBe(before.split('.')[1]);
      delete process.env.USER_DATA_KEY_OLD;
      expect(await getSettings(db, 'u1')).toEqual([{ kind: 'app', data: { theme: 'dark' }, updatedAt: 1 }]);
    });

    it('never overwrites a row sealed under a key the server lacks, and reading it fails loudly', async () => {
      process.env.USER_DATA_KEY = newKey();
      await putSettings(db, 'u1', 'app', '{"theme":"dark"}', 1, Date.now());
      expect((await putMyDrive(db, 'u1', drive(), null, Date.now())).applied).toBe(true);
      const before = await rawRows();
      process.env.USER_DATA_KEY = newKey(); // the wrong key, deployed without USER_DATA_KEY_OLD
      await expect(putSettings(db, 'u1', 'app', '{"theme":"light"}', 2, Date.now())).rejects.toThrow(UserDataKeyError);
      await expect(putMyDrive(db, 'u1', drive({ drivenCount: 1, updatedAt: 2_000 }), 1_000, Date.now())).rejects.toThrow(UserDataKeyError);
      await expect(getSettings(db, 'u1')).rejects.toThrow(UserDataKeyError);
      expect(await encryptLegacyRows(db)).toEqual({ sealed: 0, more: false }); // logged and skipped
      expect(await rawRows()).toEqual(before);
    });

    it('caps storage by the drives\' size before encryption', async () => {
      process.env.USER_DATA_KEY = newKey();
      const plain = JSON.stringify(drive()).length;
      expect((await putMyDrive(db, 'u1', drive(), null, Date.now(), { maxBytes: plain })).applied).toBe(true);
      const second = drive({ id: 'd_twisty02' });
      expect(await putMyDrive(db, 'u1', second, null, Date.now(), { maxBytes: plain * 2 - 1 })).toEqual({ applied: false, limit: 'bytes' });
      expect((await putMyDrive(db, 'u1', second, null, Date.now(), { maxBytes: plain * 2 + 10 })).applied).toBe(true);
      // An update is measured without the drive's own old copy (same size here).
      const updated = drive({ drivenCount: 1, updatedAt: 2_000 });
      expect(JSON.stringify(updated).length).toBe(plain);
      expect(await putMyDrive(db, 'u1', updated, 1_000, Date.now(), { maxBytes: plain * 2 - 1 })).toEqual({ applied: false, limit: 'bytes' });
      expect((await putMyDrive(db, 'u1', updated, 1_000, Date.now(), { maxBytes: plain * 2 })).applied).toBe(true);
      expect((await getMyDrive(db, 'u1', 'd_twisty01'))?.drivenCount).toBe(1);
    });

    it('legacySweep runs a short batch at most once a minute while rows remain, then stops', async () => {
      for (let i = 0; i < 30; i++) {
        await db.run('INSERT INTO my_drives (user_id, id, data, updated_at) VALUES (?, ?, ?, ?)', ['u1', `d_x${String(i).padStart(4, '0')}`, '{}', 1]);
      }
      process.env.USER_DATA_KEY = newKey();
      const t = Date.now();
      expect(await legacySweep(db, t)).toBe(20);
      expect(await legacySweep(db, t + 1_000)).toBe(0); // too soon
      expect(await legacySweep(db, t + 120_000)).toBe(10);
      expect(await legacySweep(db, t + 240_000)).toBe(0); // done for this database
      expect((await rawRows()).every((r) => isSealed(r.data))).toBe(true);
    });
  });
});
