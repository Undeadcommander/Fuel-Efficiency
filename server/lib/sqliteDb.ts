/**
 * node:sqlite backend for the accounts database (local `npm run dev` and tests). NODE ONLY: imported by
 * server/index.ts and tests, never by server/app.ts, so the Worker bundle (D1) never pulls in node:sqlite.
 * Applies the same migrations/*.sql files that `wrangler d1 migrations apply` uses on D1.
 */
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { SqlDb, SqlValue } from './userDb';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** Opens (creating if needed) a database file, or ':memory:', and brings it up to the latest migration. */
export function openSqliteDb(file: string): SqlDb {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  const prep = (sql: string, params?: readonly SqlValue[]) => ({ s: db.prepare(sql), p: (params ?? []) as SqlValue[] });
  return {
    async run(sql, params) {
      const { s, p } = prep(sql, params);
      return { changes: Number(s.run(...p).changes) };
    },
    async all<T>(sql: string, params?: readonly SqlValue[]) {
      const { s, p } = prep(sql, params);
      return s.all(...p) as T[];
    },
    async first<T>(sql: string, params?: readonly SqlValue[]) {
      const { s, p } = prep(sql, params);
      return (s.get(...p) as T | undefined) ?? undefined;
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        for (const st of statements) db.prepare(st.sql).run(...((st.params ?? []) as SqlValue[]));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

/** Same bookkeeping idea as wrangler (a table of applied file names), applied in file-name order. */
function migrate(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS _local_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const done = new Set((db.prepare('SELECT name FROM _local_migrations').all() as Array<{ name: string }>).map((r) => r.name));
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    if (done.has(f)) continue;
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
      db.prepare('INSERT INTO _local_migrations (name, applied_at) VALUES (?, ?)').run(f, Date.now());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
