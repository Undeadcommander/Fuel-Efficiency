/**
 * Browser-local cache of spirited-drive discovery responses (WORKSTREAM D).
 *
 * A repeat search, or toggling back to a variant/area searched earlier, renders instantly with no network call.
 * Per-user and per-browser only (memory + sessionStorage): nothing here is shared between users, which keeps it within
 * TomTom's terms. Every storage access is wrapped in try/catch: the cache is an optimization, never required.
 */
import type { DriveDiscoveryRequest, DriveDiscoveryResponse } from '../../shared/types';

export const DISCOVERY_CACHE_TTL_MS = 30 * 60_000;
export const DISCOVERY_CACHE_MAX_ENTRIES = 10;
const STORAGE_KEY = 'tc.drives.discovery.v1';

interface Entry {
  key: string;
  at: number;
  response: DriveDiscoveryResponse;
}

let entries: Entry[] | undefined;
let nowFn: () => number = () => Date.now();

/** Test hook: a controllable clock for TTL checks. */
export function setDiscoveryCacheClock(fn: (() => number) | undefined): void {
  nowFn = fn ?? (() => Date.now());
}

const r4 = (x: number) => x.toFixed(4);

/**
 * Everything the server's answer depends on: the area (center rounded to ~11 m, radius to the meter, drawn bounds),
 * the variant/filter flags, and the vehicle + style inputs discovery actually reads. The server fixes its own thrill
 * level from the vehicle (bulky vs. sporty) and only reads `avoidTolls` from the style, so the style's exhilaration
 * level is deliberately not part of the key.
 */
export function discoveryCacheKey(req: DriveDiscoveryRequest): string {
  const a = req.area;
  const b = a.bounds;
  const box = b ? [b.south, b.west, b.north, b.east].map(r4).join(',') : '-';
  const v = req.vehicle;
  const vehicle = v ? `${v.id}:${v.vehicleClass}:${Math.round(v.massKg)}` : '-';
  const tolls = req.style?.preferences.avoidTolls ? 1 : 0;
  return [
    `${r4(a.lat)},${r4(a.lng)}`,
    Math.round(a.radiusM),
    box,
    `pop${req.avoidPopulated ? 1 : 0}`,
    `dirt${req.avoidUnpaved === false ? 0 : 1}`,
    `ctr${req.startAtCenter ? 1 : 0}`,
    vehicle,
    `toll${tolls}`,
  ].join('|');
}

function load(): Entry[] {
  if (entries) return entries;
  entries = [];
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        entries = parsed.filter(
          (e): e is Entry => Boolean(e) && typeof e.key === 'string' && typeof e.at === 'number' && Boolean(e.response) && Array.isArray(e.response.drives),
        );
      }
    }
  } catch {
    entries = [];
  }
  return entries;
}

function persist(list: Entry[]): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    return;
  } catch {
    /* quota or storage unavailable: shed the oldest entries and retry */
  }
  try {
    const trimmed = [...list];
    while (trimmed.length > 1) {
      trimmed.shift();
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
        return;
      } catch {
        /* keep trimming */
      }
    }
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* nothing more to do: the in-memory copy still works */
  }
}

/**
 * Degraded answers are never kept (the next search may get the full picture), mirroring the server's own rule: an
 * empty result, a drive without elevation, or a TomTom-busy/unavailable fallback.
 */
export function isCacheableDiscovery(response: DriveDiscoveryResponse): boolean {
  if (!response.drives.length) return false;
  if (response.drives.some((d) => d.character.elevationKnown === false)) return false;
  return !response.warnings.some((w) => /TomTom's twisty-road routing/.test(w));
}

/** A fresh cached response for this request (or one up to `maxAgeMs` old), or undefined. The stored object is returned as is: treat it as read-only. */
export function getCachedDiscovery(req: DriveDiscoveryRequest, maxAgeMs = DISCOVERY_CACHE_TTL_MS): DriveDiscoveryResponse | undefined {
  const list = load();
  const now = nowFn();
  const fresh = list.filter((e) => now - e.at < maxAgeMs);
  if (fresh.length !== list.length) {
    entries = fresh;
    persist(fresh);
  }
  const key = discoveryCacheKey(req);
  const hit = fresh.find((e) => e.key === key);
  // The last one used goes last: `trimDiscoveryCache` keeps what is on screen.
  if (hit) entries = [...fresh.filter((e) => e !== hit), hit];
  return hit?.response;
}

/** Stores a response (most recent last), keeping at most DISCOVERY_CACHE_MAX_ENTRIES. */
export function putCachedDiscovery(req: DriveDiscoveryRequest, response: DriveDiscoveryResponse): void {
  const key = discoveryCacheKey(req);
  const list = load().filter((e) => e.key !== key);
  list.push({ key, at: nowFn(), response });
  while (list.length > DISCOVERY_CACHE_MAX_ENTRIES) list.shift();
  entries = list;
  persist(list);
}

/** Makes room in the tab's storage: keeps the last search only (it can have two answers, with and without busy areas). */
export function trimDiscoveryCache(): void {
  entries = load().slice(-2);
  persist(entries);
}

export function clearDiscoveryCache(): void {
  entries = [];
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Re-labels a cached response for the request that hit it. The cache key rounds the center, so the stored area may be
 * a few meters off; a center+radius search must report exactly the area asked for or it would be flagged as stale.
 * A drawn box keeps the stored (server-adjusted) area: the store adopts it, exactly as on the first search.
 */
export function adaptCachedResponse(cached: DriveDiscoveryResponse, req: DriveDiscoveryRequest): DriveDiscoveryResponse {
  const area = req.area.bounds
    ? { ...cached.area, label: req.area.label }
    : { ...cached.area, lat: req.area.lat, lng: req.area.lng, label: req.area.label };
  return { ...cached, area };
}
