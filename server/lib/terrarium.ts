/**
 * AWS Open Data Terrarium DEM elevation fetcher (the PNG decoder is src/shared/terrariumPng.ts, shared with the map).
 *
 * Tiles are 256x256 PNGs encoding elevation in meters as `(R * 256 + G + B / 256) - 32768`.
 * Decoded tiles are stored compactly as `Uint16Array(w * h)` in biased decimeters (`(elevM + 500) * 10`,
 * 128 KB per tile covering `-500.0 m` to `+6,053.5 m`) inside a bounded 96-tile LRU (~12 MB), backed by
 * optional `edgeCache` (compressed PNG bytes) and `SharedInflight` per-tile deduplication.
 */
import { inflateSync } from 'node:zlib';
import { decodeScanlines, inflateStream, parsePng, TERRARIUM_ELEV_OFFSET_M, type DecodedTerrariumTile } from '../../src/shared/terrariumPng';
import { getEdgeCacheStore } from './edgeCache';
import type { ElevationFetcher } from './elevation';
import { keepAlive } from './keepAlive';
import { mapLimit, SharedInflight, TtlLru, UpstreamError, USER_AGENT } from './routingShared';

const DEFAULT_BASE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const DEFAULT_ZOOM = 11;
const FALLBACK_ZOOM = 10;
const MAX_Z11_TILES = 24;
const MAX_CACHED_TILES = 96;
const TILE_TTL_MS = 30 * 24 * 3600 * 1000;
const EDGE_TTL_S = 30 * 24 * 3600;
const TILE_CONCURRENCY = 6;
const GLOBAL_TILE_FETCH_LIMIT = 4;
const TIMEOUT_MS = 8_000;
const MAX_MERCATOR_LAT = 85.05112878;

/** How long a download counts against the limit at most. */
const PERMIT_MS = 2_500;

/**
 * At most `limit` tile downloads at a time. On Workers a request whose client left just stops, not even running its
 * `finally`: a permit it held counts only for PERMIT_MS, and a free one is never handed to a waiter (which may be gone
 * too), every waiter is woken to take it.
 */
class TileFetchSemaphore {
  /** Until when each download counts. */
  private readonly held = new Map<symbol, number>();
  private waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(signal: AbortSignal): Promise<() => void> {
    for (;;) {
      if (signal.aborted) throw new UpstreamError('Terrarium elevation request was cancelled', 'Terrarium elevation');
      const now = Date.now();
      for (const [id, until] of this.held) if (until <= now) this.held.delete(id);
      if (this.held.size < this.limit) {
        const id = Symbol();
        this.held.set(id, now + PERMIT_MS);
        return () => {
          if (this.held.delete(id)) this.wake();
        };
      }
      await this.change(signal, Math.min(...this.held.values()) - now);
    }
  }

  /** Resolves when a download is done, the oldest permit is over or the caller gives up. */
  private change(signal: AbortSignal, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        const i = this.waiting.indexOf(done);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
      this.waiting.push(done);
    });
  }

  private wake(): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const done of waiting) done();
  }

  reset(): void {
    this.held.clear();
    this.wake();
  }
}

export { TERRARIUM_ELEV_OFFSET_M, type DecodedTerrariumTile };

let tileCache = new TtlLru<DecodedTerrariumTile>(MAX_CACHED_TILES, TILE_TTL_MS);
let tileInflight = new SharedInflight<DecodedTerrariumTile>();
let tileFetchSemaphore = new TileFetchSemaphore(GLOBAL_TILE_FETCH_LIMIT);

function terrariumBaseUrl(): string {
  return (process.env.TERRARIUM_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

/** Synchronously decodes a Terrarium RGB/RGBA PNG into compact decimeter elevation values. */
export function decodeTerrariumPng(bytes: Uint8Array): DecodedTerrariumTile {
  const parsed = parsePng(bytes);
  const raw = new Uint8Array(inflateSync(parsed.idat));
  return decodeScanlines(parsed, raw);
}

async function inflateIdatAsync(idat: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      return await inflateStream(idat);
    } catch {
      // Fall back to synchronous zlib inflation when stream inflation is unavailable or rejects.
    }
  }
  return new Uint8Array(inflateSync(idat));
}

async function decodeTerrariumPngAsync(bytes: Uint8Array): Promise<DecodedTerrariumTile> {
  const parsed = parsePng(bytes);
  const raw = await inflateIdatAsync(parsed.idat);
  return decodeScanlines(parsed, raw);
}

function latLngToTileFloat(lat: number, lng: number, zoom: number): { xFloat: number; yFloat: number; tileX: number; tileY: number } {
  const n = 2 ** zoom;
  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const normLng = ((((lng + 180) % 360) + 360) % 360) - 180;
  const rad = (clampedLat * Math.PI) / 180;
  const xFloat = Math.max(0, Math.min(n - 1e-9, ((normLng + 180) / 360) * n));
  const yFloat = Math.max(0, Math.min(n - 1e-9, ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n));
  return { xFloat, yFloat, tileX: Math.floor(xFloat), tileY: Math.floor(yFloat) };
}

function sampleTileElevationM(tile: DecodedTerrariumTile, xFloat: number, yFloat: number, tileX: number, tileY: number): number {
  const px = Math.max(0, Math.min(tile.width - 1, (xFloat - tileX) * tile.width - 0.5));
  const py = Math.max(0, Math.min(tile.height - 1, (yFloat - tileY) * tile.height - 0.5));
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const x1 = Math.min(tile.width - 1, x0 + 1);
  const y1 = Math.min(tile.height - 1, y0 + 1);
  const tx = px - x0;
  const ty = py - y0;
  const w = tile.width;
  const v00 = tile.elevDm[y0 * w + x0];
  const v10 = tile.elevDm[y0 * w + x1];
  const v01 = tile.elevDm[y1 * w + x0];
  const v11 = tile.elevDm[y1 * w + x1];
  const top = v00 + (v10 - v00) * tx;
  const bot = v01 + (v11 - v01) * tx;
  return (top + (bot - top) * ty) / 10 - TERRARIUM_ELEV_OFFSET_M;
}

async function fetchTilePng(url: string, signal: AbortSignal): Promise<Uint8Array> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const combined = AbortSignal.any([timeout, signal]);
  try {
    const res = await fetch(url, {
      signal: combined,
      headers: { 'User-Agent': USER_AGENT, Accept: 'image/png,image/*' },
    });
    if (!res.ok) {
      throw new UpstreamError(`Terrarium elevation returned HTTP ${res.status}`, 'Terrarium elevation', res.status);
    }
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    if (timeout.aborted) throw new UpstreamError('Terrarium elevation timed out', 'Terrarium elevation');
    if (signal.aborted) throw new UpstreamError('Terrarium elevation request was cancelled', 'Terrarium elevation');
    const reason = err instanceof Error ? err.message : String(err);
    throw new UpstreamError(`Terrarium elevation failed (${reason.replace(/https?:\/\/\S+/g, '[url]')})`, 'Terrarium elevation');
  }
}

/** One terrain tile as stored (PNG bytes), for the map's relief shading. The caller validates the address. */
export async function fetchTerrainTile(z: number, x: number, y: number, signal: AbortSignal): Promise<Uint8Array> {
  return fetchTilePng(`${terrariumBaseUrl()}/${z}/${x}/${y}.png`, signal);
}

async function loadTile(zoom: number, tileX: number, tileY: number, signal?: AbortSignal): Promise<DecodedTerrariumTile> {
  const key = `${zoom}/${tileX}/${tileY}`;
  const cached = tileCache.get(key);
  if (cached) return cached;

  const clientSignal = signal ?? new AbortController().signal;
  return tileInflight.run(key, clientSignal, async (sharedSignal) => {
    const hot = tileCache.get(key);
    if (hot) return hot;

    const edgeKey = `terrarium/${key}.png`;
    const edgeStore = getEdgeCacheStore();
    if (edgeStore) {
      try {
        const edgePng = await edgeStore.get(edgeKey);
        if (edgePng) {
          const decoded = await decodeTerrariumPngAsync(edgePng);
          tileCache.set(key, decoded);
          return decoded;
        }
      } catch {
        // Ignore edge-cache read or decode errors and fall through to origin fetch.
      }
    }

    const release = await tileFetchSemaphore.acquire(sharedSignal);
    let pngBytes: Uint8Array;
    try {
      pngBytes = await fetchTilePng(`${terrariumBaseUrl()}/${key}.png`, sharedSignal);
    } finally {
      release();
    }
    const decoded = await decodeTerrariumPngAsync(pngBytes);
    tileCache.set(key, decoded);
    if (edgeStore) {
      try {
        keepAlive(edgeStore.put(edgeKey, pngBytes, EDGE_TTL_S));
      } catch {
        // Ignore edge-cache write errors.
      }
    }
    return decoded;
  });
}

/** Fetches elevation (meters) for a coordinate batch from AWS Terrarium DEM tiles. */
export const terrariumBatchFetcher: ElevationFetcher = async (batch, signal) => {
  if (!batch.length) return [];

  let zoom = DEFAULT_ZOOM;
  const mapPoint = (p: { lat: number; lng: number }, z: number) =>
    Number.isFinite(p.lat) && Number.isFinite(p.lng) ? latLngToTileFloat(p.lat, p.lng, z) : undefined;
  let mapped = batch.map((p) => mapPoint(p, zoom));
  const uniqueTiles = new Map<string, { zoom: number; tileX: number; tileY: number }>();
  for (const m of mapped) {
    if (!m) continue;
    const key = `${zoom}/${m.tileX}/${m.tileY}`;
    if (!uniqueTiles.has(key)) uniqueTiles.set(key, { zoom, tileX: m.tileX, tileY: m.tileY });
  }

  if (uniqueTiles.size > MAX_Z11_TILES) {
    let uncachedZ11 = 0;
    for (const key of uniqueTiles.keys()) {
      if (!tileCache.has(key)) {
        uncachedZ11++;
        if (uncachedZ11 > MAX_Z11_TILES) break;
      }
    }
    if (uncachedZ11 > MAX_Z11_TILES) {
      zoom = FALLBACK_ZOOM;
      mapped = batch.map((p) => mapPoint(p, zoom));
      uniqueTiles.clear();
      for (const m of mapped) {
        if (!m) continue;
        const key = `${zoom}/${m.tileX}/${m.tileY}`;
        if (!uniqueTiles.has(key)) uniqueTiles.set(key, { zoom, tileX: m.tileX, tileY: m.tileY });
      }
    }
  }

  const tileEntries = [...uniqueTiles.entries()];
  const loaded = await mapLimit(tileEntries, TILE_CONCURRENCY, async ([key, spec]) => {
    const tile = await loadTile(spec.zoom, spec.tileX, spec.tileY, signal);
    return [key, tile] as const;
  });
  const tilesByKey = new Map<string, DecodedTerrariumTile>(loaded);

  return mapped.map((m) => {
    if (!m) return Number.NaN;
    const tile = tilesByKey.get(`${zoom}/${m.tileX}/${m.tileY}`)!;
    return sampleTileElevationM(tile, m.xFloat, m.yFloat, m.tileX, m.tileY);
  });
};

/** Clears in-memory Terrarium tile cache and inflight deduplication map (test hook). */
export function resetTerrariumState(): void {
  tileCache.clear();
  tileInflight = new SharedInflight();
  tileFetchSemaphore.reset();
  tileFetchSemaphore = new TileFetchSemaphore(GLOBAL_TILE_FETCH_LIMIT);
}
