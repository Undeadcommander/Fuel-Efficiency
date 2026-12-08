/**
 * WORKSTREAM B: Cloudflare R2 static US traffic-controls tile adapter.
 *
 * Reads pre-built 0.1° × 0.1° gzipped JSON tiles (`controls/v1/<latIdx>_<lngIdx>.json.gz`)
 * through an injected `ControlsTileReader` (installed at startup by the Cloudflare Worker
 * entry, mirroring `keepAlive.ts` so `server/` never imports `cloudflare:*`).
 *
 * Designed to run in both Node and Cloudflare Workers: standard Web Streams
 * (`DecompressionStream('gzip')`) + bounded per-isolate `TtlLru` (4 MB / 128 entries)
 * + `SharedInflight` deduplication. Missing or corrupt tiles return `null` / are
 * omitted so callers fall back seamlessly to Overpass.
 */
import { pointAtDistance } from '../../src/shared/geo';
import type { LatLng, RoutePoint } from '../../src/shared/types';
import { mapLimit, SharedInflight, TtlLru } from './routingShared';
import type { OverpassNode, OverpassWay } from './trafficControls';

export const TILE_SIZE_DEG = 0.1;

const TILE_READ_CONCURRENCY = 12;
const TILE_CACHE_MAX_ENTRIES = 128;
const TILE_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const TILE_CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_MAX_TILES = 64;

const NODE_BYTES = 160;
const WAY_BYTES = 340;
const WAY_VERTEX_BYTES = 96;
const TILE_BASE_BYTES = 400;

const NON_INTERSECTION_SIGNALS = new Set(['level_crossing', 'emergency', 'ramp_meter', 'blinker']);
const NON_VEHICULAR_HIGHWAY = new Set([
  'footway',
  'cycleway',
  'path',
  'pedestrian',
  'steps',
  'bridleway',
  'corridor',
  'construction',
  'proposed',
  'platform',
  'elevator',
]);
const NODE_TAG_KEYS = [
  'highway',
  'stop',
  'direction',
  'stop:direction',
  'traffic_signals',
  'traffic_signals:direction',
  'crossing',
  'crossing:signals',
] as const;
const WAY_TAG_KEYS = [
  'highway',
  'oneway',
  'junction',
  'name',
  'ref',
  'service',
  'lanes',
  'lanes:forward',
  'lanes:backward',
  'turn:lanes',
  'turn:lanes:forward',
  'turn:lanes:backward',
  'maxspeed',
] as const;

export interface ControlsTileReader {
  getTile(key: string, signal?: AbortSignal): Promise<Uint8Array | ArrayBuffer | null>;
}

export interface TileRef {
  key: string;
  latIdx: number;
  lngIdx: number;
}

export interface DecodedControlsTile {
  nodes: OverpassNode[];
  ways: OverpassWay[];
  bytes: number;
}

let tileReader: ControlsTileReader | undefined;
let generation = 0;

const tileCache = new TtlLru<DecodedControlsTile>(
  TILE_CACHE_MAX_ENTRIES,
  TILE_CACHE_TTL_MS,
  TILE_CACHE_MAX_BYTES,
  (t) => t.bytes,
);
let sharedTiles = new SharedInflight<DecodedControlsTile | null>();

/** Registers the runtime's R2 tile reader (e.g. bound to `env.CONTROLS_BUCKET` in a Worker). */
export function setControlsTileReader(reader: ControlsTileReader | undefined): void {
  generation++;
  tileReader = reader;
  tileCache.clear();
  sharedTiles = new SharedInflight<DecodedControlsTile | null>();
}

/** Returns the active R2 tile reader, if configured. */
export function getControlsTileReader(): ControlsTileReader | undefined {
  return tileReader;
}

/** Test hook: clears decoded R2 tiles and in-flight reads without unregistering the reader. */
export function resetR2ControlsCache(): void {
  generation++;
  tileCache.clear();
  sharedTiles = new SharedInflight<DecodedControlsTile | null>();
}

/** Diagnostics (tests, memory checks). */
export function r2ControlsCacheStats(): { entries: number; bytes: number } {
  return { entries: tileCache.size, bytes: tileCache.byteSize };
}

/** Evicts specific tile keys (e.g. if matching systematically fails on corrupt data). */
export function evictControlsTiles(keys: Iterable<string>): void {
  for (const k of keys) tileCache.delete(k);
}

/** Returns the R2 object key for tile `(latIdx, lngIdx)` on the `0.1° × 0.1°` grid. */
export function controlsTileKey(latIdx: number, lngIdx: number): string {
  return 'controls/v1/' + latIdx + '_' + lngIdx + '.json.gz';
}

function tileIdx(deg: number): number {
  return Math.floor(deg * 10);
}

function extractSpanVertices(points: RoutePoint[], startM: number, endM: number): LatLng[] {
  if (points.length < 2 || endM <= startM) return [];
  const startPt = pointAtDistance(points, startM);
  const out: LatLng[] = [{ lat: startPt.lat, lng: startPt.lng }];
  for (const p of points) {
    if (p.distanceM > startM && p.distanceM < endM && Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
      out.push({ lat: p.lat, lng: p.lng });
    }
  }
  const endPt = pointAtDistance(points, endM);
  out.push({ lat: endPt.lat, lng: endPt.lng });
  return out;
}

/**
 * Computes the ordered, deduplicated list of `0.1° × 0.1°` tiles intersected by the route
 * segments inside `spans`, capped at `maxTiles` (default 64).
 */
export function tilesForSpans(
  points: RoutePoint[],
  spans: Array<{ start: number; end: number }>,
  maxTiles = DEFAULT_MAX_TILES,
): Array<{ key: string; latIdx: number; lngIdx: number }> {
  if (points.length < 2 || !spans.length || maxTiles <= 0) return [];
  const seen = new Set<string>();
  const out: Array<{ key: string; latIdx: number; lngIdx: number }> = [];

  const pushTile = (latIdx: number, lngIdx: number): boolean => {
    const key = controlsTileKey(latIdx, lngIdx);
    if (seen.has(key)) return out.length < maxTiles;
    seen.add(key);
    out.push({ key, latIdx, lngIdx });
    return out.length < maxTiles;
  };

  for (const span of spans) {
    const verts = extractSpanVertices(points, span.start, span.end);
    if (verts.length < 2) continue;

    for (let i = 0; i < verts.length - 1; i++) {
      const a = verts[i];
      const b = verts[i + 1];
      if (!Number.isFinite(a.lat) || !Number.isFinite(a.lng) || !Number.isFinite(b.lat) || !Number.isFinite(b.lng)) continue;

      const y0 = a.lat * 10;
      const x0 = a.lng * 10;
      const y1 = b.lat * 10;
      const x1 = b.lng * 10;

      let iy = Math.floor(y0);
      let ix = Math.floor(x0);
      const endIy = Math.floor(y1);
      const endIx = Math.floor(x1);

      if (!pushTile(iy, ix)) return out;
      if (iy === endIy && ix === endIx) continue;

      const dy = y1 - y0;
      const dx = x1 - x0;
      const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
      const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;

      let tMaxY = stepY > 0 ? (iy + 1 - y0) / dy : stepY < 0 ? (iy - y0) / dy : Infinity;
      let tMaxX = stepX > 0 ? (ix + 1 - x0) / dx : stepX < 0 ? (ix - x0) / dx : Infinity;
      const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
      const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;

      const maxSteps = Math.abs(endIy - iy) + Math.abs(endIx - ix) + 2;
      for (let s = 0; s < maxSteps && (iy !== endIy || ix !== endIx); s++) {
        if (tMaxY < tMaxX) {
          iy += stepY;
          tMaxY += tDeltaY;
        } else if (tMaxX < tMaxY) {
          ix += stepX;
          tMaxX += tDeltaX;
        } else {
          // Corner crossing: step both axes (add orthogonal neighbors too if still under cap).
          if (!pushTile(iy + stepY, ix)) return out;
          if (!pushTile(iy, ix + stepX)) return out;
          iy += stepY;
          ix += stepX;
          tMaxY += tDeltaY;
          tMaxX += tDeltaX;
        }
        if (!pushTile(iy, ix)) return out;
      }
    }
  }

  return out;
}

const isFiniteNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const validLat = (x: unknown): x is number => isFiniteNumber(x) && Math.abs(x) <= 90;
const validLon = (x: unknown): x is number => isFiniteNumber(x) && Math.abs(x) <= 180;

function pickTags(raw: unknown, keys: readonly string[]): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  let out: Record<string, string> | undefined;
  for (const k of keys) {
    const v = src[k];
    if (typeof v === 'string' && v.length > 0 && v.length <= 200) (out ??= {})[k] = v;
  }
  return out;
}

function isControlNode(tags: Record<string, string> | undefined): boolean {
  if (!tags) return false;
  const hw = tags.highway;
  if (hw === 'stop' || hw === 'give_way') return true;
  if (hw === 'traffic_signals') return !NON_INTERSECTION_SIGNALS.has(tags.traffic_signals ?? '');
  if (hw === 'crossing' && (tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes')) return true;
  return false;
}

function tileByteSize(nodes: readonly OverpassNode[], ways: readonly OverpassWay[]): number {
  let b = TILE_BASE_BYTES + nodes.length * NODE_BYTES;
  for (const w of ways) b += WAY_BYTES + (w.geometry?.length ?? 0) * WAY_VERTEX_BYTES;
  return b;
}

function validateAndSanitizeTile(raw: unknown): DecodedControlsTile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as { nodes?: unknown; ways?: unknown };
  if (!Array.isArray(obj.nodes) || !Array.isArray(obj.ways)) return null;

  const nodes: OverpassNode[] = [];
  for (const el of obj.nodes) {
    if (!el || typeof el !== 'object' || Array.isArray(el)) continue;
    const e = el as Record<string, unknown>;
    if (e.type !== undefined && e.type !== 'node') continue;
    if (!isFiniteNumber(e.id) || !validLat(e.lat) || !validLon(e.lon)) continue;
    const tags = pickTags(e.tags, NODE_TAG_KEYS);
    if (!isControlNode(tags)) continue;
    nodes.push({ type: 'node', id: e.id, lat: e.lat, lon: e.lon, tags });
  }

  const ways: OverpassWay[] = [];
  for (const el of obj.ways) {
    if (!el || typeof el !== 'object' || Array.isArray(el)) continue;
    const e = el as Record<string, unknown>;
    if (e.type !== undefined && e.type !== 'way') continue;
    if (!isFiniteNumber(e.id)) continue;
    const tags = pickTags(e.tags, WAY_TAG_KEYS);
    if (!tags?.highway || NON_VEHICULAR_HIGHWAY.has(tags.highway)) continue;
    if (!Array.isArray(e.geometry)) continue;
    const rawGeom = e.geometry as unknown[];
    const rawNodes = Array.isArray(e.nodes) && e.nodes.length === rawGeom.length ? (e.nodes as unknown[]) : undefined;
    const geometry: Array<{ lat: number; lon: number }> = [];
    const nodeIds: number[] = [];
    let idsOk = Boolean(rawNodes);
    for (let i = 0; i < rawGeom.length; i++) {
      const g = rawGeom[i] as { lat?: unknown; lon?: unknown } | null;
      if (!g || typeof g !== 'object' || !validLat(g.lat) || !validLon(g.lon)) continue;
      geometry.push({ lat: g.lat, lon: g.lon });
      if (rawNodes) {
        const nid = rawNodes[i];
        if (isFiniteNumber(nid)) nodeIds.push(nid);
        else idsOk = false;
      }
    }
    if (geometry.length < 2) continue;
    ways.push({ type: 'way', id: e.id, ...(idsOk ? { nodes: nodeIds } : {}), geometry, tags });
  }

  return { nodes, ways, bytes: tileByteSize(nodes, ways) };
}

async function decodeTileBytes(raw: Uint8Array | ArrayBuffer): Promise<DecodedControlsTile | null> {
  const bytes: Uint8Array<ArrayBuffer> =
    raw instanceof Uint8Array
      ? raw.buffer instanceof ArrayBuffer
        ? (raw as Uint8Array<ArrayBuffer>)
        : new Uint8Array(raw)
      : new Uint8Array(raw);
  if (bytes.byteLength === 0) return null;

  let text: string;
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new ReadableStream<BufferSource>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }).pipeThrough(new DecompressionStream('gzip'));
    text = await new Response(stream).text();
  } else {
    text = new TextDecoder().decode(bytes);
  }

  const parsed: unknown = JSON.parse(text);
  return validateAndSanitizeTile(parsed);
}

/**
 * Fetches and decodes `tiles` from the configured `ControlsTileReader` with bounded
 * concurrency (4), gzip decompression + plain JSON fallback, `{ nodes, ways }` validation,
 * bounded `TtlLru` caching (4 MB / 128 entries), and `SharedInflight` deduplication.
 *
 * Missing (`null`) or corrupt/errored tiles are omitted from the returned Map so callers
 * seamlessly fall back to Overpass for uncovered spans.
 */
export async function readControlsTiles(
  tiles: ReadonlyArray<{ key: string; latIdx?: number; lngIdx?: number }>,
  signal?: AbortSignal,
): Promise<Map<string, DecodedControlsTile>> {
  const out = new Map<string, DecodedControlsTile>();
  const reader = tileReader;
  if (!reader || !tiles.length || signal?.aborted) return out;

  const missing: string[] = [];
  const seen = new Set<string>();
  for (const t of tiles) {
    if (seen.has(t.key)) continue;
    seen.add(t.key);
    const hit = tileCache.get(t.key);
    if (hit) out.set(t.key, hit);
    else missing.push(t.key);
  }
  if (!missing.length) return out;

  const clientSignal = signal ?? new AbortController().signal;
  const gen = generation;

  await mapLimit(missing, TILE_READ_CONCURRENCY, async (key) => {
    if (clientSignal.aborted) return;
    try {
      const decoded = await sharedTiles.run(key, clientSignal, async (sharedSignal) => {
        try {
          const raw = await reader.getTile(key, sharedSignal);
          if (raw === null || raw === undefined) return null;
          const tile = await decodeTileBytes(raw);
          if (tile && gen === generation) tileCache.set(key, tile);
          return tile;
        } catch {
          return null;
        }
      });
      if (decoded) out.set(key, decoded);
    } catch {
      // Request aborted or shared inflight cancelled: omit tile so Overpass fallback covers it.
    }
  });

  return out;
}

export { tileIdx as tileIndexForDeg };
