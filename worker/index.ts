/**
 * Cloudflare Worker entry: runs the same Express API (server/app.ts) through
 * Workers' Node.js HTTP server support. The frontend is served by Cloudflare Pages.
 * Secrets: TOMTOM_API_KEY, MAPILLARY_TOKEN, optional VALHALLA_API_KEY (wrangler secret).
 * Vars: ALLOWED_ORIGINS, ELEVATION_PROVIDER, VEHICLE_CATALOG_URL, CONTROL_TILES_URL (stop signs and lights), optional VALHALLA_BASE_URL, TOMTOM_QPS_LIMIT.
 * Optional R2 bindings: CONTROLS_BUCKET (static US OSM traffic-control tiles), CACHE_BUCKET (edge cache).
 * KV binding: VEHICLE_CACHE (persistent fueleconomy.gov menu/record cache).
 * D1 binding: USER_DB (accounts; schema in migrations/, applied by `npm run worker:deploy`). Var: GOOGLE_CLIENT_ID.
 * Cron Trigger (wrangler.jsonc `triggers.crons`): daily vehicle-catalog check, server/lib/catalogRefresh.ts. Secret:
 * PAGES_DEPLOY_HOOK_URL (Cloudflare Pages deploy hook for `main`; without it the check only logs).
 * Secret: USER_DATA_KEY (encrypts synced account data at rest; required by the USER_DATA_KEY_REQUIRED var), optional
 * USER_DATA_KEY_OLD (retired keys, read only). Never roll the Worker back to a version from before encryption
 * (2026-12-17) and never replace/delete USER_DATA_KEY: see "Account data encryption" in AGENTS.md.
 */
import { httpServerHandler } from 'cloudflare:node';
import { waitUntil } from 'cloudflare:workers';
import { createApp } from '../server/app';
import { runCatalogRefresh } from '../server/lib/catalogRefresh';
import { httpPackTileReader } from '../server/lib/controlPacks';
import { setEdgeCacheStore } from '../server/lib/edgeCache';
import { setVehicleCacheStore } from '../server/lib/fueleconomy';
import { setKeepAlive } from '../server/lib/keepAlive';
import { setControlsTileReader } from '../server/lib/controlTiles';
import { d1Db, setUserDb } from '../server/lib/userDb';
import { gzipStreamedRoutes } from './streamGzip';

// Background cache warming and trailing provider calls must outlive the response they started in.
setKeepAlive((promise) => waitUntil(promise));

createApp().listen(8080);

const handler = httpServerHandler({ port: 8080 });

let boundControlsBucket: R2BucketLike | undefined;
let boundControlsUrl: string | undefined;
let boundCacheBucket: R2BucketLike | undefined;
let boundVehicleKv: KvNamespaceLike | undefined;
let boundUserDb: unknown;

/** KV requires expirationTtl >= 60 s. */
const KV_MIN_TTL_S = 60;

/** Wires optional R2/KV bindings once per isolate (never calls setters repeatedly on hot requests). */
function bindEdgeEnv(env: WorkerEnv | undefined): void {
  if (!env) return;
  if (env.USER_DB && env.USER_DB !== boundUserDb) {
    boundUserDb = env.USER_DB;
    setUserDb(d1Db(env.USER_DB));
  }
  if (env.VEHICLE_CACHE && env.VEHICLE_CACHE !== boundVehicleKv) {
    const kv = env.VEHICLE_CACHE;
    boundVehicleKv = kv;
    setVehicleCacheStore({
      async get(key) {
        const buf = await kv.get(key, 'arrayBuffer');
        return buf ? new Uint8Array(buf) : null;
      },
      async put(key, value, ttlSeconds) {
        await kv.put(key, value, ttlSeconds ? { expirationTtl: Math.max(KV_MIN_TTL_S, Math.round(ttlSeconds)) } : undefined);
      },
    });
  }
  if (!env.CONTROLS_BUCKET && env.CONTROL_TILES_URL && env.CONTROL_TILES_URL !== boundControlsUrl) {
    boundControlsUrl = env.CONTROL_TILES_URL;
    setControlsTileReader(httpPackTileReader(boundControlsUrl));
  }
  if (env.CONTROLS_BUCKET && env.CONTROLS_BUCKET !== boundControlsBucket) {
    const bucket = env.CONTROLS_BUCKET;
    boundControlsBucket = bucket;
    setControlsTileReader({
      async getTile(key) {
        const obj = await bucket.get(key);
        return obj ? await obj.arrayBuffer() : null;
      },
    });
  }
  if (env.CACHE_BUCKET && env.CACHE_BUCKET !== boundCacheBucket) {
    const bucket = env.CACHE_BUCKET;
    boundCacheBucket = bucket;
    setEdgeCacheStore({
      async get(key) {
        const obj = await bucket.get(key);
        if (!obj) return null;
        const exp = Number(obj.customMetadata?.expiresAt ?? 0);
        if (exp > 0 && Date.now() > exp) return null;
        return new Uint8Array(await obj.arrayBuffer());
      },
      async put(key, value, ttlSeconds) {
        await bucket.put(
          key,
          value,
          ttlSeconds ? { customMetadata: { expiresAt: String(Date.now() + ttlSeconds * 1000) } } : undefined,
        );
      },
    });
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: unknown): Promise<Response> {
    bindEdgeEnv(env);
    return gzipStreamedRoutes(request, await handler.fetch!(request, env, ctx));
  },
  /** Daily: rebuild the frontend when its vehicle catalog is stale or was carried over during an outage. */
  async scheduled(_controller: unknown, env: WorkerEnv, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<void> {
    ctx.waitUntil(
      runCatalogRefresh({
        catalogUrl: typeof env.VEHICLE_CATALOG_URL === 'string' ? env.VEHICLE_CATALOG_URL : undefined,
        deployHookUrl: typeof env.PAGES_DEPLOY_HOOK_URL === 'string' ? env.PAGES_DEPLOY_HOOK_URL : undefined,
      }),
    );
  },
};
