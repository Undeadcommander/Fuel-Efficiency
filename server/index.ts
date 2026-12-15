/** Server entry point. PARENT-OWNED. Loads .env (if present), then listens. */
import { createApp } from './app';
import { openSqliteDb } from './lib/sqliteDb';
import { setUserDb } from './lib/userDb';
import { setDevLogin } from './routes/account';

try {
  process.loadEnvFile();
} catch {
  // No .env file: TomTom features fall back to simulated traffic.
}

// Accounts use a local SQLite file here (Cloudflare D1 on the Worker). USER_DB_PATH=off turns accounts off.
const dbPath = process.env.USER_DB_PATH ?? '.data/throttle-coach.sqlite';
if (dbPath !== 'off') setUserDb(openSqliteDb(dbPath));
// "Sign in as test user" for local testing without Google. Never set on the Worker (it never calls setDevLogin).
setDevLogin(process.env.ALLOW_DEV_LOGIN === '1');

const port = Number(process.env.API_PORT ?? 8787);
createApp().listen(port, () => {
  const mode = process.env.TOMTOM_API_KEY ? 'TomTom live traffic' : 'simulated traffic (no TOMTOM_API_KEY)';
  console.log(`Throttle Coach API on http://localhost:${port} · ${mode}`);
});
