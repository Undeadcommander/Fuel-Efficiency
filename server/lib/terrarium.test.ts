import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setEdgeCacheStore, type EdgeCacheStore } from './edgeCache';
import { setKeepAlive } from './keepAlive';
import { decodeTerrariumPng, resetTerrariumState, TERRARIUM_ELEV_OFFSET_M, terrariumBatchFetcher } from './terrarium';

// Standard IEEE 802.3 CRC-32 for synthesizing valid PNG chunks.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function encodeTerrariumRgb(elevM: number): [number, number, number] {
  const shifted = elevM + 32768;
  const r = Math.floor(shifted / 256);
  const rem = shifted - r * 256;
  const g = Math.floor(rem);
  const b = Math.round((rem - g) * 256) & 0xff;
  return [r & 0xff, g & 0xff, b];
}

/**
 * Synthesizes a valid PNG with explicit per-row scanline filter types (0..4) and real zlib IDAT + CRC32.
 */
function buildSyntheticPng(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => number,
  opts: { colorType?: 2 | 6; rowFilters?: number[]; splitIdat?: boolean } = {},
): Uint8Array {
  const colorType = opts.colorType ?? 2;
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const rawPixels = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = encodeTerrariumRgb(pixelAt(x, y));
      const idx = (y * width + x) * bpp;
      rawPixels[idx] = r;
      rawPixels[idx + 1] = g;
      rawPixels[idx + 2] = b;
      if (bpp === 4) rawPixels[idx + 3] = 255;
    }
  }

  const filtered = new Uint8Array(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const filterType = opts.rowFilters ? opts.rowFilters[y % opts.rowFilters.length] : y % 5;
    const outRow = y * (1 + stride);
    filtered[outRow] = filterType;
    for (let x = 0; x < stride; x++) {
      const cur = rawPixels[y * stride + x];
      const a = x >= bpp ? rawPixels[y * stride + x - bpp] : 0;
      const b = y > 0 ? rawPixels[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? rawPixels[(y - 1) * stride + x - bpp] : 0;
      let pred = 0;
      if (filterType === 1) pred = a;
      else if (filterType === 2) pred = b;
      else if (filterType === 3) pred = (a + b) >> 1;
      else if (filterType === 4) pred = paeth(a, b, c);
      filtered[outRow + 1 + x] = (cur - pred) & 0xff;
    }
  }

  const compressed = new Uint8Array(deflateSync(filtered));
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks: Uint8Array[] = [sig, pngChunk('IHDR', ihdr)];
  if (opts.splitIdat && compressed.length > 4) {
    const mid = compressed.length >> 1;
    chunks.push(pngChunk('IDAT', compressed.subarray(0, mid)));
    chunks.push(pngChunk('IDAT', compressed.subarray(mid)));
  } else {
    chunks.push(pngChunk('IDAT', compressed));
  }
  chunks.push(pngChunk('IEND', new Uint8Array(0)));

  const total = chunks.reduce((s, c) => s + c.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    png.set(c, off);
    off += c.length;
  }
  return png;
}

/** Converts tile pixel center `(z, tileX, tileY, px, py)` back to `(lat, lng)` for exact interpolation tests. */
function tilePixelCenterLatLng(z: number, tileX: number, tileY: number, px: number, py: number, size = 256) {
  const n = 2 ** z;
  const xFloat = tileX + (px + 0.5) / size;
  const yFloat = tileY + (py + 0.5) / size;
  const lng = (xFloat / n) * 360 - 180;
  const mercN = Math.PI - (2 * Math.PI * yFloat) / n;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(mercN) - Math.exp(-mercN)));
  return { lat, lng };
}

describe('terrarium', () => {
  beforeEach(() => {
    resetTerrariumState();
    setEdgeCacheStore(undefined);
    setKeepAlive(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.TERRARIUM_BASE_URL;
  });

  it('decodes synthetic PNGs across all 5 scanline filter types, split IDATs, and RGBA', () => {
    const pngRgb = buildSyntheticPng(10, 10, (x, y) => -120.5 + x * 12.3 + y * 45.7, {
      colorType: 2,
      rowFilters: [0, 1, 2, 3, 4],
      splitIdat: true,
    });
    const decodedRgb = decodeTerrariumPng(pngRgb);
    expect(decodedRgb.width).toBe(10);
    expect(decodedRgb.height).toBe(10);
    expect(decodedRgb.elevDm).toBeInstanceOf(Uint16Array);
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 10; x++) {
        const expectedDm = Math.round((-120.5 + x * 12.3 + y * 45.7 + TERRARIUM_ELEV_OFFSET_M) * 10);
        expect(Math.abs(decodedRgb.elevDm[y * 10 + x] - expectedDm)).toBeLessThanOrEqual(1);
      }
    }

    const pngRgba = buildSyntheticPng(6, 6, (x, y) => 2500 + x * 30 - y * 15, {
      colorType: 6,
      rowFilters: [4, 3, 2, 1, 0],
    });
    const decodedRgba = decodeTerrariumPng(pngRgba);
    expect(decodedRgba.elevDm[0]).toBe((2500 + TERRARIUM_ELEV_OFFSET_M) * 10);
    expect(decodedRgba.elevDm[5 * 6 + 5]).toBe((2500 + 150 - 75 + TERRARIUM_ELEV_OFFSET_M) * 10);
  });

  it('preserves high mountain passes above 3,277 m, clamps out-of-range values, and rejects invalid PNGs', () => {
    const extreme = buildSyntheticPng(3, 1, (x) => (x === 0 ? -5000 : x === 1 ? 4302.5 : 8000));
    const decoded = decodeTerrariumPng(extreme);
    expect(decoded.elevDm[0]).toBe(0);
    expect(decoded.elevDm[1] / 10 - TERRARIUM_ELEV_OFFSET_M).toBeCloseTo(4302.5, 1);
    expect(decoded.elevDm[2]).toBe(65535);

    expect(() => decodeTerrariumPng(new Uint8Array([1, 2, 3]))).toThrow();
    expect(() => decodeTerrariumPng(new Uint8Array(40))).toThrow(/signature/i);
  });

  it('bilinearly interpolates Web Mercator coordinates and caches tiles in memory and edgeCache', async () => {
    process.env.TERRARIUM_BASE_URL = 'https://tiles.example.test/terrarium';
    const tileX = 329;
    const tileY = 795;
    // Smooth planar gradient: elev(x, y) = 100 + 2*x + 4*y
    const tilePng = buildSyntheticPng(256, 256, (x, y) => 100 + 2 * x + 4 * y);
    const fetchMock = vi.fn(async (_url: string | URL) => new Response(new Uint8Array(tilePng), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const backing = new Map<string, Uint8Array>();
    const kept: Array<Promise<unknown>> = [];
    const store: EdgeCacheStore = {
      get: vi.fn(async (k) => backing.get(k) ?? null),
      put: vi.fn(async (k, v) => {
        backing.set(k, v);
      }),
    };
    setKeepAlive((p) => kept.push(p));
    setEdgeCacheStore(store);

    // Query exact pixel center (100, 150) and midpoint (100.5, 150.5)
    const pExact = tilePixelCenterLatLng(11, tileX, tileY, 100, 150, 256);
    const pMid = tilePixelCenterLatLng(11, tileX, tileY, 100.5, 150.5, 256);
    const [eExact, eMid] = await terrariumBatchFetcher([pExact, pMid]);

    expect(eExact).toBeCloseTo(100 + 2 * 100 + 4 * 150, 0);
    expect(eMid).toBeCloseTo(100 + 2 * 100.5 + 4 * 150.5, 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://tiles.example.test/terrarium/11/${tileX}/${tileY}.png`);

    await Promise.all(kept);
    expect(store.put).toHaveBeenCalledTimes(1);

    // Second fetch hits in-memory LRU without hitting edgeCache or fetch
    await terrariumBatchFetcher([pExact]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.get).toHaveBeenCalledTimes(1);

    // Clear in-memory LRU -> next fetch is served from edgeCache without network fetch!
    resetTerrariumState();
    const [fromEdge] = await terrariumBatchFetcher([pExact]);
    expect(fromEdge).toBeCloseTo(eExact, 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.get).toHaveBeenCalledTimes(2);
  });

  it('downgrades from z=11 to z=10 when a batch spans more than 24 unique z=11 tiles', async () => {
    const flatTile = buildSyntheticPng(256, 256, () => 425);
    const fetchMock = vi.fn(async (_url: string | URL) => new Response(new Uint8Array(flatTile), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // 26 points spaced ~0.2 deg apart longitudinally => > 24 unique z=11 tiles, ~13 unique z=10 tiles.
    const batch = Array.from({ length: 26 }, (_, i) => ({ lat: 37.4, lng: -124.0 + i * 0.2 }));
    const values = await terrariumBatchFetcher(batch);
    expect(values).toHaveLength(26);
    expect(values.every((v) => Math.abs(v - 425) < 0.2)).toBe(true);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(20);
    expect(fetchMock.mock.calls.every((c) => /\/10\/\d+\/\d+\.png$/.test(String(c[0])))).toBe(true);
  });

  it('stays at z=11 when total z=11 tiles > 24 but uncached z=11 tiles <= 24', async () => {
    const flatTile = buildSyntheticPng(256, 256, () => 512);
    const fetchMock = vi.fn(async (_url: string | URL) => new Response(new Uint8Array(flatTile), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // Warm the cache with the first 10 points (<= 24 unique z=11 tiles).
    const batch = Array.from({ length: 26 }, (_, i) => ({ lat: 37.4, lng: -124.0 + i * 0.2 }));
    await terrariumBatchFetcher(batch.slice(0, 10));
    expect(fetchMock.mock.calls.every((c) => /\/11\/\d+\/\d+\.png$/.test(String(c[0])))).toBe(true);

    fetchMock.mockClear();
    const values = await terrariumBatchFetcher(batch);
    expect(values).toHaveLength(26);
    expect(values.every((v) => Math.abs(v - 512) < 0.2)).toBe(true);
    // Remaining uncached z=11 tiles <= 24, so all new fetches stay at z=11.
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(24);
    expect(fetchMock.mock.calls.every((c) => /\/11\/\d+\/\d+\.png$/.test(String(c[0])))).toBe(true);
  });

  it('caps global tile fetch concurrency at 4 across parallel callers and aborts cleanly while queued', async () => {
    const flatTile = buildSyntheticPng(256, 256, () => 300);
    let active = 0;
    let peak = 0;
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 15);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
        return new Response(new Uint8Array(flatTile), { status: 200 });
      } finally {
        active--;
      }
    });
    vi.stubGlobal('fetch', fetchMock);

    // Two concurrent batches of 10 unique z=11 tiles each (each batch has TILE_CONCURRENCY=6).
    const batchA = Array.from({ length: 10 }, (_, i) => ({ lat: 37.4, lng: -124.0 + i * 0.2 }));
    const batchB = Array.from({ length: 10 }, (_, i) => ({ lat: 37.4, lng: -120.0 + i * 0.2 }));
    const [valsA, valsB] = await Promise.all([terrariumBatchFetcher(batchA), terrariumBatchFetcher(batchB)]);
    expect(valsA).toHaveLength(10);
    expect(valsB).toHaveLength(10);
    expect(peak).toBe(4);

    // Queue abort test: fill all 4 global slots with slow fetches, then abort a queued batch before slots free.
    resetTerrariumState();
    let blockFetches = true;
    const gates: Array<() => void> = [];
    const gatedFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (blockFetches) {
        await new Promise<void>((resolve, reject) => {
          gates.push(resolve);
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return new Response(new Uint8Array(flatTile), { status: 200 });
    });
    vi.stubGlobal('fetch', gatedFetch);

    const blockerPromise = terrariumBatchFetcher(batchA.slice(0, 4));
    await vi.waitFor(() => expect(gates).toHaveLength(4));

    const ctlQueued = new AbortController();
    const queuedPromise = terrariumBatchFetcher(batchB.slice(0, 4), ctlQueued.signal);
    await Promise.resolve();
    ctlQueued.abort();
    await expect(queuedPromise).rejects.toThrow(/cancelled/i);
    // Queued batch never reached fetch because it aborted while waiting in the semaphore.
    expect(gatedFetch).toHaveBeenCalledTimes(4);

    blockFetches = false;
    for (const release of gates) release();
    const blockerVals = await blockerPromise;
    expect(blockerVals.every((v) => Math.abs(v - 300) < 0.2)).toBe(true);

    // Semaphore remains healthy for subsequent requests after abort + completion.
    const followUp = await terrariumBatchFetcher(batchB.slice(0, 2));
    expect(followUp.every((v) => Math.abs(v - 300) < 0.2)).toBe(true);
    expect(gatedFetch).toHaveBeenCalledTimes(6);
  });

  it('lets another request have its turn while a long trip downloads', async () => {
    resetTerrariumState();
    vi.useFakeTimers();
    vi.stubGlobal('DecompressionStream', undefined);
    try {
      const flatTile = buildSyntheticPng(256, 256, () => 300);
      const urls: string[] = [];
      vi.stubGlobal('fetch', async (url: string | URL) => {
        urls.push(String(url));
        await new Promise((r) => setTimeout(r, 20));
        return new Response(new Uint8Array(flatTile), { status: 200 });
      });
      const long = terrariumBatchFetcher(Array.from({ length: 16 }, (_, i) => ({ lat: 40, lng: -120 + i })));
      const short = terrariumBatchFetcher([{ lat: 30, lng: -90 }]);
      const urlsAtShort = short.then(() => urls.length);
      await vi.advanceTimersByTimeAsync(300);
      expect(await urlsAtShort).toBeLessThan(14);
      await long;
      expect(urls).toHaveLength(17);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gets its tiles even when all downloads under way belong to requests that are gone (Workers)', async () => {
    resetTerrariumState();
    vi.useFakeTimers();
    try {
      const flatTile = buildSyntheticPng(256, 256, () => 300);
      const fetches = vi.fn((_url: string | URL) => new Promise<Response>(() => undefined)); // never settles, nor runs a finally
      vi.stubGlobal('fetch', fetches);
      const spots = [-120, -115, -110, -105].map((lng) => ({ lat: 40, lng }));
      void terrariumBatchFetcher(spots).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetches).toHaveBeenCalledTimes(4);
      fetches.mockImplementation(async () => new Response(new Uint8Array(flatTile), { status: 200 }));
      const later = terrariumBatchFetcher([{ lat: 35, lng: -90 }]);
      await vi.advanceTimersByTimeAsync(2_600);
      expect((await later)[0]).toBeCloseTo(300, 0);
    } finally {
      vi.useRealTimers();
    }
  });
});
