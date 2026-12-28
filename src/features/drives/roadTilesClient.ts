/**
 * Browser loader & session cache for static road tiles (/road-tiles/v1/<key>.json).
 *
 * No added latency:
 * - Prefetches tiles as soon as a search area is chosen.
 * - On search, waits at most ROAD_TILE_WAIT_MS (or 0 ms when already cached) so missing or slow tiles never delay
 *   drive discovery.
 * - Missing tiles (404 or non-tile SPA fallback) are negative-cached for the session so we never re-request them.
 */
import { useEffect, useState } from 'react';
import {
  decodeRoadTile,
  ROAD_TILE_DEG,
  ROAD_TILES_VERSION,
  roadTileKeysForArea,
  type RoadTile,
} from '../../shared/roadTiles';
import { haversineM } from '../../shared/geo';
import type { DriveArea } from '../../shared/types';

/** Max tiles fetched for one search area (covers a 60 mi radius even at high US latitudes). */
const MAX_TILES_PER_AREA = 40;
/** Max tiles retained in memory per tab. */
const MAX_CACHED_TILES = 80;
/** Max time a search waits for cold road tiles before proceeding without seeds. */
export const ROAD_TILE_WAIT_MS = 180;

let waitMs = ROAD_TILE_WAIT_MS;
/** Test hook: override (or restore with no argument) how long search waits for cold tiles. */
export function setRoadTileWaitMs(ms?: number): void {
  waitMs = ms ?? ROAD_TILE_WAIT_MS;
}

interface CacheEntry {
  promise: Promise<RoadTile | undefined>;
  settled: boolean;
  tile?: RoadTile;
}

const cache = new Map<string, CacheEntry>();

function tileUrl(key: string): string {
  const base = (import.meta.env.BASE_URL ?? '/').replace(/\/+$/, '');
  return `${base}/road-tiles/v${ROAD_TILES_VERSION}/${encodeURIComponent(key)}.json`;
}

function canFetchRelative(): boolean {
  if (typeof fetch !== 'function') return false;
  // In jsdom without a base origin (about:blank), Node's undici fetch rejects relative URLs.
  if (typeof window !== 'undefined' && window.location?.origin === 'null') return false;
  return true;
}

function touch(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_CACHED_TILES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function fetchTile(key: string): CacheEntry {
  const hit = cache.get(key);
  if (hit) {
    touch(key, hit);
    return hit;
  }
  if (!canFetchRelative()) {
    const empty: CacheEntry = { promise: Promise.resolve(undefined), settled: true, tile: undefined };
    touch(key, empty);
    return empty;
  }
  const entry: CacheEntry = {
    settled: false,
    promise: Promise.resolve(undefined),
  };
  entry.promise = (async () => {
    try {
      const res = await fetch(tileUrl(key), { headers: { Accept: 'application/json' } });
      if (!res.ok) {
        // 404 (no tile for this area) is cached for the session; 5xx can be retried later.
        if (res.status >= 500 && cache.get(key) === entry) cache.delete(key);
        entry.settled = true;
        return undefined;
      }
      const ct = res.headers.get('content-type') ?? '';
      if (ct && !ct.includes('json')) {
        entry.settled = true;
        return undefined;
      }
      const raw: unknown = await res.json();
      const tile = decodeRoadTile(raw);
      entry.tile = tile;
      entry.settled = true;
      return tile;
    } catch {
      // Network error or invalid relative URL in tests: drop from cache so a later real request can retry.
      if (cache.get(key) === entry) cache.delete(key);
      entry.settled = true;
      return undefined;
    }
  })();
  touch(key, entry);
  return entry;
}

/** Keys touching `area`, skipping corner tiles wholly outside a circular area and sorted nearest-first. */
function orderedAreaKeys(area: DriveArea): string[] {
  const keys = roadTileKeysForArea(area);
  const cosLat = Math.max(0.05, Math.cos((area.lat * Math.PI) / 180));
  const scored: Array<{ key: string; distSq: number }> = [];
  for (const key of keys) {
    const [rStr, cStr] = key.split('_');
    const r = Number(rStr);
    const c = Number(cStr);
    const south = r * ROAD_TILE_DEG;
    const north = (r + 1) * ROAD_TILE_DEG;
    const west = c * ROAD_TILE_DEG;
    const east = (c + 1) * ROAD_TILE_DEG;
    if (!area.bounds) {
      const nearestLat = Math.max(south, Math.min(north, area.lat));
      const nearestLng = Math.max(west, Math.min(east, area.lng));
      if (haversineM(area, { lat: nearestLat, lng: nearestLng }) > area.radiusM) continue;
    }
    const midLat = (south + north) / 2;
    const midLng = (west + east) / 2;
    const dLat = midLat - area.lat;
    const dLng = (midLng - area.lng) * cosLat;
    scored.push({ key, distSq: dLat * dLat + dLng * dLng });
  }
  scored.sort((a, b) => a.distSq - b.distSq);
  return scored.slice(0, MAX_TILES_PER_AREA).map((s) => s.key);
}

function areaEntries(area: DriveArea): CacheEntry[] {
  return orderedAreaKeys(area).map(fetchTile);
}

/** Starts loading road tiles for `area` in the background (idempotent). */
export function prefetchAreaRoadTiles(area: DriveArea): void {
  areaEntries(area);
}

/** Returns already-loaded tiles for `area` without starting any network requests. */
export function peekAreaRoadTiles(area: DriveArea): RoadTile[] {
  const keys = orderedAreaKeys(area);
  const out: RoadTile[] = [];
  for (const k of keys) {
    const t = cache.get(k)?.tile;
    if (t) out.push(t);
  }
  return out;
}

/**
 * Loads road tiles for `area`, waiting at most `timeoutMs` (default ROAD_TILE_WAIT_MS) when any tile is still in
 * flight. Already-cached areas resolve immediately without timers.
 */
export async function getAreaRoadTiles(area: DriveArea, timeoutMs = waitMs): Promise<RoadTile[]> {
  const entries = areaEntries(area);
  if (entries.every((e) => e.settled)) {
    return entries.map((e) => e.tile).filter((t): t is RoadTile => Boolean(t));
  }
  const all = Promise.all(entries.map((e) => e.promise)).then((list) =>
    list.filter((t): t is RoadTile => Boolean(t)),
  );
  if (timeoutMs <= 0) {
    return entries.map((e) => e.tile).filter((t): t is RoadTile => Boolean(t));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      all,
      new Promise<RoadTile[]>((resolve) => {
        timer = setTimeout(() => {
          resolve(entries.map((e) => e.tile).filter((t): t is RoadTile => Boolean(t)));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** React hook: returns the loaded road tiles for `area` and updates once any in-flight tiles finish. */
export function useAreaRoadTiles(area: DriveArea | undefined): RoadTile[] {
  const key = area ? orderedAreaKeys(area).join(',') : '';
  const [tiles, setTiles] = useState<RoadTile[]>(() => (area ? peekAreaRoadTiles(area) : []));

  useEffect(() => {
    if (!area) {
      setTiles([]);
      return;
    }
    const entries = areaEntries(area);
    const current = entries.map((e) => e.tile).filter((t): t is RoadTile => Boolean(t));
    setTiles(current);
    if (entries.every((e) => e.settled)) return;
    let cancelled = false;
    void Promise.all(entries.map((e) => e.promise)).then((loaded) => {
      if (cancelled) return;
      setTiles(loaded.filter((t): t is RoadTile => Boolean(t)));
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- key fingerprints the exact tile set for area; skip re-running on equivalent area objects.
  }, [key]);

  return tiles;
}

/** Test hook: clear the in-memory road-tile cache. */
export function resetRoadTilesCache(): void {
  cache.clear();
}
