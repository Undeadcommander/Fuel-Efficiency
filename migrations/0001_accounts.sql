-- Accounts (Spirited drives V2, phase 1): Google sign-in, sessions, and synced settings.
-- Applied to Cloudflare D1 by `npm run worker:deploy` (wrangler d1 migrations apply) and to the local
-- node:sqlite database by server/lib/sqliteDb.ts. Every user-owned row is deleted with its user.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  name TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Opaque bearer tokens: only their SHA-256 hash is stored, so a database leak does not leak sessions.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

-- One JSON document per kind of synced setting (app, owner, drivePrefs, driveSafety). Last write wins by updated_at.
CREATE TABLE IF NOT EXISTS settings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
);
