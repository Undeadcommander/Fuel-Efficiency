/**
 * AWS Open Data Terrarium DEM elevation fetcher + zero-dependency pure-TS PNG decoder.
 *
 * Tiles are 256x256 PNGs encoding elevation in meters as `(R * 256 + G + B / 256) - 32768`.
 * Decoded tiles are stored compactly as `Uint16Array(w * h)` in biased decimeters (`(elevM + 500) * 10`,
 * 128 KB per tile covering `-500.0 m` to `+6,053.5 m`) inside a bounded 96-tile LRU (~12 MB), backed by
 * optional `edgeCache` (compressed PNG bytes) and `SharedInflight` per-tile deduplication.
 */
import { inflateSync } from 'node:zlib';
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
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Bias applied before storing decimeters in `Uint16Array` (covers -500.0 m to +6,053.5 m). */
export const TERRARIUM_ELEV_OFFSET_M = 500;

export interface DecodedTerrariumTile {
  width: number;
  height: number;
  /** Biased elevation in decimeters: `Math.round((elevM + TERRARIUM_ELEV_OFFSET_M) * 10)`, clamped `0..65535`. */
  elevDm: Uint16Array;
}

interface ParsedPng {
  width: number;
  height: number;
  bpp: 3 | 4;
  idat: Uint8Array;
}

class TileFetchSemaphore {
  private active = 0;
  private readonly waiters: Array<{
    signal: AbortSignal;
    grant: () => void;
    cancel: () => void;
  }> = [];

  constructor(private readonly limit: number) {}

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(new UpstreamError('Terrarium elevation request was cancelled', 'Terrarium elevation'));
    }
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new UpstreamError('Terrarium elevation request was cancelled', 'Terrarium elevation'));
      };
      const waiter = {
        signal,
        grant: () => {
          signal.removeEventListener('abort', onAbort);
          resolve(this.makeRelease());
        },
        cancel: () => {
          signal.removeEventListener('abort', onAbort);
          reject(new UpstreamError('Terrarium elevation request was cancelled', 'Terrarium elevation'));
        },
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  reset(): void {
    while (this.waiters.length > 0) {
      this.waiters.shift()!.cancel();
    }
    this.active = 0;
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drain();
    };
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal.aborted) {
        next.cancel();
        continue;
      }
      this.active++;
      next.grant();
    }
  }
}

let tileCache = new TtlLru<DecodedTerrariumTile>(MAX_CACHED_TILES, TILE_TTL_MS);
let tileInflight = new SharedInflight<DecodedTerrariumTile>();
let tileFetchSemaphore = new TileFetchSemaphore(GLOBAL_TILE_FETCH_LIMIT);

function terrariumBaseUrl(): string {
  return (process.env.TERRARIUM_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function parsePng(bytes: Uint8Array): ParsedPng {
  if (bytes.length < 33) throw new Error('Invalid PNG: too short');
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('Invalid PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bpp: 3 | 4 | 0 = 0;
  let sawIhdr = false;
  const idatChunks: Uint8Array[] = [];
  let totalIdatBytes = 0;

  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset, false);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) throw new Error('Invalid PNG: truncated chunk');
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);

    if (type === 'IHDR') {
      if (sawIhdr || len !== 13) throw new Error('Invalid PNG: malformed IHDR');
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (!width || !height || width > 4096 || height > 4096) throw new Error('Unsupported PNG dimensions');
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || compression !== 0 || filter !== 0 || interlace !== 0) {
        throw new Error(`Unsupported PNG format: depth=${bitDepth} color=${colorType} interlace=${interlace}`);
      }
      bpp = colorType === 6 ? 4 : 3;
      sawIhdr = true;
    } else if (type === 'IDAT') {
      if (!sawIhdr) throw new Error('Invalid PNG: IDAT before IHDR');
      const chunk = bytes.subarray(dataStart, dataEnd);
      idatChunks.push(chunk);
      totalIdatBytes += chunk.length;
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !bpp || !idatChunks.length) throw new Error('Invalid PNG: missing IHDR or IDAT');
  const idat = new Uint8Array(totalIdatBytes);
  let pos = 0;
  for (const c of idatChunks) {
    idat.set(c, pos);
    pos += c.length;
  }
  return { width, height, bpp, idat };
}

function decodeScanlines({ width, height, bpp }: ParsedPng, raw: Uint8Array): DecodedTerrariumTile {
  const stride = width * bpp;
  const expected = height * (1 + stride);
  if (raw.length < expected) throw new Error('Invalid PNG: truncated image data');

  let prev = new Uint8Array(stride);
  let curr = new Uint8Array(stride);
  const elevDm = new Uint16Array(width * height);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filterType = raw[rowStart];
    for (let x = 0; x < stride; x++) {
      const sample = raw[rowStart + 1 + x];
      const a = x >= bpp ? curr[x - bpp] : 0;
      const b = y > 0 ? prev[x] : 0;
      const c = x >= bpp && y > 0 ? prev[x - bpp] : 0;
      switch (filterType) {
        case 0:
          curr[x] = sample;
          break;
        case 1:
          curr[x] = (sample + a) & 0xff;
          break;
        case 2:
          curr[x] = (sample + b) & 0xff;
          break;
        case 3:
          curr[x] = (sample + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          curr[x] = (sample + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG scanline filter: ${filterType}`);
      }
    }
    const rowOffset = y * width;
    for (let px = 0; px < width; px++) {
      const base = px * bpp;
      const elevM = curr[base] * 256 + curr[base + 1] + curr[base + 2] / 256 - 32768;
      const dm = Math.round((elevM + TERRARIUM_ELEV_OFFSET_M) * 10);
      elevDm[rowOffset + px] = dm < 0 ? 0 : dm > 65535 ? 65535 : dm;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return { width, height, elevDm };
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
      const copy = new Uint8Array(idat.byteLength);
      copy.set(idat);
      const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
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
