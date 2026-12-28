/** Server entry point. PARENT-OWNED. Loads .env (if present), then listens. */
// Must stay first: ./app and its transitive imports read env vars (e.g. TOMTOM_QPS_LIMIT, PHOTON_BASE_URL, OSRM_BASE_URL) at import time.
import './loadEnv';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createApp } from './app';
import { CONTROL_PACKS_VERSION, httpPackTileReader, packTileReader } from './lib/controlPacks';
import { setControlsTileReader } from './lib/controlTiles';
import { openSqliteDb } from './lib/sqliteDb';
import { setUserDb } from './lib/userDb';
import { setVehicleCatalogReader } from './lib/vehicleCatalogSource';
import { setDevLogin } from './routes/account';

// Heights from the same source as the live site. Open-Meteo's free limit is per connection, and here the browser's own
// weather requests share it: a day of planning locally used it up.
process.env.ELEVATION_PROVIDER ??= 'terrarium';

// Accounts use a local SQLite file here (Cloudflare D1 on the Worker). USER_DB_PATH=off turns accounts off.
const dbPath = process.env.USER_DB_PATH ?? '.data/throttle-coach.sqlite';
if (dbPath !== 'off') setUserDb(openSqliteDb(dbPath));
// "Sign in as test user" for local testing without Google. Never set on the Worker (it never calls setDevLogin).
setDevLogin(process.env.ALLOW_DEV_LOGIN === '1');

// Fallback for a failing fueleconomy.gov: VEHICLE_CATALOG_URL when set, else a local `npm run catalog` build.
const localCatalog = path.resolve('public/vehicles/v1');
if (!process.env.VEHICLE_CATALOG_URL && existsSync(path.join(localCatalog, 'index.json'))) {
  setVehicleCatalogReader(async (file) => JSON.parse(await readFile(path.join(localCatalog, file), 'utf8')) as unknown);
}

// Stop signs and traffic lights: CONTROL_TILES_URL when set, else the files `npm run control-tiles` unpacks. Without
// either, every plan asks the public Overpass servers, which are often down.
const localControls = path.resolve(`public/control-tiles/v${CONTROL_PACKS_VERSION}`);
if (process.env.CONTROL_TILES_URL) setControlsTileReader(httpPackTileReader(process.env.CONTROL_TILES_URL));
else if (existsSync(localControls)) {
  setControlsTileReader(packTileReader(async (pack) => readFile(path.join(localControls, `${pack}.bin`)).catch(() => null)));
}

const port = Number(process.env.API_PORT ?? 8787);
createApp().listen(port, () => {
  const mode = process.env.TOMTOM_API_KEY ? 'TomTom live traffic' : 'simulated traffic (no TOMTOM_API_KEY)';
  console.log(`Throttle Coach API on http://localhost:${port} · ${mode}`);
});
