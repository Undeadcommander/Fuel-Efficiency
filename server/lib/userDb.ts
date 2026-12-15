/**
 * The accounts database behind one small async interface, so the same SQL runs on Cloudflare D1 (the Worker binds
 * it in worker/index.ts) and on node:sqlite in local development and tests (server/lib/sqliteDb.ts, Node only:
 * the Worker bundle must never import node:sqlite). With no database bound, accounts are off.
 */

export type SqlValue = string | number | null;

export interface SqlDb {
  /** INSERT/UPDATE/DELETE. */
  run(sql: string, params?: readonly SqlValue[]): Promise<{ changes: number }>;
  all<T>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  first<T>(sql: string, params?: readonly SqlValue[]): Promise<T | undefined>;
  /** Runs the statements in order as one transaction (D1 batch / SQLite BEGIN…COMMIT). */
  batch(statements: ReadonlyArray<{ sql: string; params?: readonly SqlValue[] }>): Promise<void>;
}

let db: SqlDb | undefined;

export function setUserDb(next: SqlDb | undefined): void {
  db = next;
}

export function userDb(): SqlDb | undefined {
  return db;
}

/** The parts of a Cloudflare D1 binding this app uses. */
export interface D1Like {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown>;
}
export interface D1StatementLike {
  bind(...values: SqlValue[]): D1StatementLike;
  run(): Promise<{ meta?: { changes?: number } }>;
  all<T>(): Promise<{ results?: T[] | null }>;
  first<T>(): Promise<T | null>;
}

export function d1Db(d1: D1Like): SqlDb {
  const stmt = (sql: string, params?: readonly SqlValue[]) => {
    const s = d1.prepare(sql);
    return params?.length ? s.bind(...params) : s;
  };
  return {
    async run(sql, params) {
      const r = await stmt(sql, params).run();
      return { changes: r.meta?.changes ?? 0 };
    },
    async all<T>(sql: string, params?: readonly SqlValue[]) {
      const r = await stmt(sql, params).all<T>();
      return r.results ?? [];
    },
    async first<T>(sql: string, params?: readonly SqlValue[]) {
      return (await stmt(sql, params).first<T>()) ?? undefined;
    },
    async batch(statements) {
      if (statements.length) await d1.batch(statements.map((s) => stmt(s.sql, s.params)));
    },
  };
}
