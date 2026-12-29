/**
 * Spatial corridor index, bounded in-memory chunk cache, shared in-flight map,
 * isolate generation/lifetime state, and cross-isolate edge-cache persistence.
 */
import { edgeCacheGetJson, edgeCachePutJson, getEdgeCacheStore } from '../edgeCache';
import { isFiniteNumber, validLat, validLon } from '../osmControlRules';
import { SharedInflight, TtlLru } from '../routingShared';
import {
  DEG,
  M_PER_DEG,
  type ChunkSpec,
  type OverpassNode,
  type OverpassWay,
  type ParsedChunk,
} from './types';

// Cache (memory budget for a 128 MB Worker isolate; see approxChunkBytes)
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const CACHE_MAX_ENTRIES = 2_000;
const CACHE_MAX_BYTES = 12 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Corridor index: which cached/planned query polylines cover a point
// ---------------------------------------------------------------------------

const CELL_DEG = 0.004; // ~445 m north-south
const cellKeyOf = (lat: number, lng: number) => Math.floor(lat / CELL_DEG) * 100_000 + Math.floor(lng / CELL_DEG);

/** Distance in meters from (lat, lng) to segment `seg` of a flat [lat, lng, ...] polyline. */
export function segDistM(lat: number, lng: number, a: ArrayLike<number>, seg: number): number {
  const kx = M_PER_DEG * Math.cos(lat * DEG);
  const i = seg * 2;
  const ax = (a[i + 1] - lng) * kx;
  const ay = (a[i] - lat) * M_PER_DEG;
  const dx = (a[i + 3] - a[i + 1]) * kx;
  const dy = (a[i + 2] - a[i]) * M_PER_DEG;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

interface CorridorSlot {
  key: string;
  token: unknown;
  pieces: readonly Float64Array[];
  cells: number[];
  registrations: number;
}

export interface CorridorHit {
  key: string;
  slot: number;
  ref: number;
}

/** Grid of polyline segments (cell ~450 m) answering "is this point within X m of a corridor?". */
export class CorridorIndex {
  private readonly cells = new Map<number, number[]>();
  private readonly slots: Array<CorridorSlot | undefined> = [];
  private readonly slotByKey = new Map<string, number>();
  private readonly freeSlots: number[] = [];
  registrations = 0;

  get size(): number {
    return this.slotByKey.size;
  }

  /** Registers `pieces` under `key`; returns the number of cell registrations. */
  add(key: string, token: unknown, pieces: readonly Float64Array[]): number {
    this.remove(key);
    const slot = this.freeSlots.pop() ?? this.slots.length;
    const used = new Set<number>();
    let registrations = 0;
    for (let pi = 0; pi < pieces.length; pi++) {
      const a = pieces[pi];
      for (let i = 0; i + 3 < a.length; i += 2) {
        const ref = pi * 65_536 + i / 2;
        const lat1 = a[i];
        const lng1 = a[i + 1];
        const dLat = a[i + 2] - lat1;
        const dLng = a[i + 3] - lng1;
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dLat), Math.abs(dLng)) / (CELL_DEG / 2)));
        let prev = NaN;
        for (let s = 0; s <= steps; s++) {
          const c = cellKeyOf(lat1 + (dLat * s) / steps, lng1 + (dLng * s) / steps);
          if (c === prev) continue;
          prev = c;
          let list = this.cells.get(c);
          if (!list) this.cells.set(c, (list = []));
          list.push(slot, ref);
          used.add(c);
          registrations++;
        }
      }
    }
    this.slots[slot] = { key, token, pieces, cells: [...used], registrations };
    this.slotByKey.set(key, slot);
    this.registrations += registrations;
    return registrations;
  }

  /** Removes `key` (only when it still holds `token`, if one is given). */
  remove(key: string, token?: unknown): void {
    const slot = this.slotByKey.get(key);
    if (slot === undefined) return;
    const s = this.slots[slot]!;
    if (token !== undefined && s.token !== token) return;
    for (const c of s.cells) {
      const list = this.cells.get(c);
      if (!list) continue;
      const kept: number[] = [];
      for (let i = 0; i < list.length; i += 2) if (list[i] !== slot) kept.push(list[i], list[i + 1]);
      if (kept.length) this.cells.set(c, kept);
      else this.cells.delete(c);
    }
    this.registrations -= s.registrations;
    this.slots[slot] = undefined;
    this.freeSlots.push(slot);
    this.slotByKey.delete(key);
  }

  clear(): void {
    this.cells.clear();
    this.slots.length = 0;
    this.slotByKey.clear();
    this.freeSlots.length = 0;
    this.registrations = 0;
  }

  /** A corridor within `tolM` of the point, preferring `hint` (the previous sample's hit). */
  find(lat: number, lng: number, tolM: number, accept: (key: string) => boolean, hint?: CorridorHit): CorridorHit | undefined {
    if (hint) {
      const s = this.slots[hint.slot];
      if (s && s.key === hint.key) {
        const pi = Math.floor(hint.ref / 65_536);
        const seg = hint.ref % 65_536;
        const a = s.pieces[pi];
        const nSeg = a.length / 2 - 1;
        for (let k = Math.max(0, seg - 1); k <= Math.min(nSeg - 1, seg + 2); k++) {
          if (segDistM(lat, lng, a, k) <= tolM) return { key: s.key, slot: hint.slot, ref: pi * 65_536 + k };
        }
      }
    }
    const ci = Math.floor(lat / CELL_DEG);
    const cj = Math.floor(lng / CELL_DEG);
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        const list = this.cells.get((ci + di) * 100_000 + (cj + dj));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          const s = this.slots[list[i]];
          if (!s || !accept(s.key)) continue;
          const ref = list[i + 1];
          if (segDistM(lat, lng, s.pieces[Math.floor(ref / 65_536)], ref % 65_536) <= tolM) {
            return { key: s.key, slot: list[i], ref };
          }
        }
      }
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Chunk cache & shared in-flight state
// ---------------------------------------------------------------------------

/*
 * Heap cost, measured with Node 24 (--expose-gc, heapUsed + arrayBuffers) on
 * parsed, sanitized chunks: ~150 B per control node (with its few kept tags),
 * ~330 B per way + ~90 B per kept geometry vertex (vertex object + node id),
 * corridor polylines at 16 B per point + ~100 B per piece, and ~40 B per index
 * cell registration. The old estimate (24 B per vertex) was ~2.5-3x low.
 */
const NODE_BYTES = 160;
const WAY_BYTES = 340;
const WAY_VERTEX_BYTES = 96;
const CORRIDOR_PIECE_BYTES = 120;
const CORRIDOR_POINT_BYTES = 16;
const INDEX_REGISTRATION_BYTES = 40;
const CHUNK_BASE_BYTES = 400;

export function chunkDataBytes(c: Pick<ParsedChunk, 'nodes' | 'ways' | 'corridor'>): number {
  let b = CHUNK_BASE_BYTES + c.nodes.length * NODE_BYTES;
  for (const w of c.ways) b += WAY_BYTES + (w.geometry?.length ?? 0) * WAY_VERTEX_BYTES;
  for (const p of c.corridor) b += CORRIDOR_PIECE_BYTES + (p.length / 2) * CORRIDOR_POINT_BYTES;
  return b;
}

export const corridorIndex = new CorridorIndex();
export const chunkCache = new TtlLru<ParsedChunk>(CACHE_MAX_ENTRIES, CACHE_TTL_MS, CACHE_MAX_BYTES, (c) => c.bytes, (key, value) =>
  corridorIndex.remove(key, value),
);
export let sharedChunks = new SharedInflight<ParsedChunk>();
/** Bumped by reset so background fetches from an earlier generation never write into the cache. */
export let generation = 0;
/** Aborted by reset: stops background warming and hedges of an earlier generation. */
export let lifetime = new AbortController();

/** Resets cached chunks, the corridor index, in-flight map, and isolate generation/lifetime. */
export function resetCorridorState(): void {
  generation++;
  lifetime.abort();
  lifetime = new AbortController();
  chunkCache.clear();
  corridorIndex.clear();
  sharedChunks = new SharedInflight<ParsedChunk>();
}

/** Diagnostics (tests, memory checks). */
export function trafficControlsCacheStats(): { entries: number; bytes: number; indexed: number; registrations: number } {
  return { entries: chunkCache.size, bytes: chunkCache.byteSize, indexed: corridorIndex.size, registrations: corridorIndex.registrations };
}

export function storeChunk(key: string, chunk: ParsedChunk): void {
  // Index first: if the cache rejects/evicts the entry right away, onEvict removes it again.
  const registrations = corridorIndex.add(key, chunk, chunk.corridor);
  chunk.bytes = chunkDataBytes(chunk) + registrations * INDEX_REGISTRATION_BYTES;
  chunkCache.set(key, chunk);
}

// Shared (cross-isolate) persistence of parsed Overpass chunks. OSM data only; the corridor is rebuilt from the
// requesting chunk's own pieces, so only the sanitized nodes and ways are stored (plain JSON, no Maps/typed arrays).
const EDGE_KEY_PREFIX = 'ovp:v2:'; // v1 did not include the wider signal corridor
const EDGE_TTL_S = CACHE_TTL_MS / 1000;
/** A slow edge-cache read must never delay the Overpass call it tries to save. */
export const EDGE_LOOKUP_BUDGET_MS = 600;

interface EdgeChunkPayload {
  v: 1;
  nodes: OverpassNode[];
  ways: OverpassWay[];
}

export function writeChunkToEdge(key: string, chunk: ParsedChunk): void {
  const payload: EdgeChunkPayload = { v: 1, nodes: chunk.nodes, ways: chunk.ways };
  edgeCachePutJson(EDGE_KEY_PREFIX + key, payload, EDGE_TTL_S);
}

/** Rebuilds a ParsedChunk from an edge-cache payload (re-validated: nothing unchecked reaches the cache). */
function chunkFromEdge(payload: unknown, corridor: Float64Array[]): ParsedChunk | undefined {
  const p = payload as Partial<EdgeChunkPayload> | null;
  if (!p || typeof p !== 'object' || p.v !== 1 || !Array.isArray(p.nodes) || !Array.isArray(p.ways)) return undefined;
  // The entry was written from an already sanitized chunk; only guard against a corrupt or foreign shape.
  for (const n of p.nodes) {
    if (!n || n.type !== 'node' || !isFiniteNumber(n.id) || !validLat(n.lat) || !validLon(n.lon)) return undefined;
  }
  for (const w of p.ways) {
    if (!w || w.type !== 'way' || !isFiniteNumber(w.id) || !Array.isArray(w.geometry) || w.geometry.length < 2) return undefined;
    if (w.nodes !== undefined && (!Array.isArray(w.nodes) || w.nodes.length !== w.geometry.length)) return undefined;
  }
  const chunk: ParsedChunk = { nodes: p.nodes, ways: p.ways, corridor, bytes: 0 };
  chunk.bytes = chunkDataBytes(chunk);
  return chunk;
}

/**
 * Looks up `specs` in the shared edge cache in parallel and returns what arrived within `budgetMs`
 * (late answers are ignored). Resolves immediately when no edge store is bound.
 */
export async function lookupEdgeChunks(specs: readonly ChunkSpec[], budgetMs: number, signal?: AbortSignal): Promise<Map<string, ParsedChunk>> {
  const found = new Map<string, ParsedChunk>();
  if (!specs.length || !getEdgeCacheStore()) return found;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const all = Promise.all(
    specs.map(async (spec) => {
      const payload = await edgeCacheGetJson<unknown>(EDGE_KEY_PREFIX + spec.key);
      if (closed || payload === null) return;
      const chunk = chunkFromEdge(payload, spec.corridor);
      if (chunk) found.set(spec.key, chunk);
    }),
  );
  try {
    await Promise.race([
      all,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs);
        signal?.addEventListener('abort', () => resolve(), { once: true });
      }),
    ]);
  } finally {
    closed = true;
    clearTimeout(timer);
  }
  return found;
}
