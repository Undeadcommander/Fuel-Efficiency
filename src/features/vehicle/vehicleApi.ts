/**
 * Stale-while-revalidate cache + prefetch for the vehicle picker's fueleconomy.gov menus and records.
 *
 * - Settled model years are served from the static catalog (./vehicleCatalog.ts) with no API call; newer years use
 *   the live API, with the catalog snapshot as a fallback when it fails.
 * - In-memory map: one session never refetches a menu it already has (concurrent calls share one request).
 * - localStorage (versioned key, capped): menus survive reloads. Entries older than 7 days are still served instantly
 *   (`peek`) while a background refresh replaces them. Every storage access is wrapped in try/catch.
 * - Failures and empty menus are never cached. An answer the API took from its catalog snapshot (fueleconomy.gov
 *   down) is kept in memory as already stale, never in localStorage, so the next call asks again.
 */
import { api, isSnapshotAnswer } from '../../api/client';
import type { VehicleOption } from '../../shared/api';
import type { EpaVehicleRecord } from '../../shared/types';
import type { VehicleCatalogIndex, VehicleCatalogYear } from '../../shared/vehicleCatalog';
import {
  catalogMakes,
  catalogModelClasses,
  catalogModels,
  catalogOptions,
  catalogRecord,
  hasCatalogYear,
  isSettledYear,
  loadCatalogIndex,
  loadCatalogYear,
  peekCatalogIndex,
} from './vehicleCatalog';

export const MENU_FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const STORAGE_PREFIX = 'tc.vm.v1:';
const MAX_STORED_ENTRIES = 150;
const MAX_ENTRY_CHARS = 200_000;

interface Entry {
  t: number;
  d: unknown;
}

const memory = new Map<string, Entry>();
/** Keys known to be absent from storage, so a render loop does not re-read localStorage for them. */
const missing = new Set<string>();
const inflight = new Map<string, Promise<unknown>>();

function storage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function readStored(key: string): Entry | undefined {
  if (missing.has(key)) return undefined;
  try {
    const raw = storage()?.getItem(STORAGE_PREFIX + key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Entry>;
      if (typeof parsed.t === 'number' && parsed.d !== undefined) return { t: parsed.t, d: parsed.d };
    }
  } catch {
    /* unreadable entry: treat as missing */
  }
  missing.add(key);
  return undefined;
}

function evictOldest(store: Storage, keep: number) {
  const entries: Array<{ k: string; t: number }> = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (!k?.startsWith(STORAGE_PREFIX)) continue;
    let t = 0;
    try {
      t = (JSON.parse(store.getItem(k) ?? '{}') as Partial<Entry>).t ?? 0;
    } catch {
      /* corrupt: evict first */
    }
    entries.push({ k, t });
  }
  entries.sort((a, b) => a.t - b.t);
  for (const { k } of entries.slice(0, Math.max(0, entries.length - keep))) {
    store.removeItem(k);
    memory.delete(k.slice(STORAGE_PREFIX.length));
  }
}

function writeStored(key: string, entry: Entry) {
  const store = storage();
  if (!store) return;
  try {
    const raw = JSON.stringify(entry);
    if (raw.length > MAX_ENTRY_CHARS) return;
    try {
      store.setItem(STORAGE_PREFIX + key, raw);
    } catch {
      // Quota: drop the older half and try once more.
      evictOldest(store, Math.floor(MAX_STORED_ENTRIES / 2));
      store.setItem(STORAGE_PREFIX + key, raw);
    }
    if (store.length > MAX_STORED_ENTRIES) evictOldest(store, MAX_STORED_ENTRIES);
  } catch {
    /* storage unavailable or full: the in-memory copy still works */
  }
}

function entryFor(key: string): Entry | undefined {
  const hit = memory.get(key);
  if (hit) return hit;
  const stored = readStored(key);
  if (stored) memory.set(key, stored);
  return stored;
}

/** The cached value for `key` (any age), or undefined. Synchronous: safe to call during render. */
export function peekCached<T>(key: string): T | undefined {
  return entryFor(key)?.d as T | undefined;
}

const isEmpty = (v: unknown) => Array.isArray(v) && v.length === 0;

/**
 * Resolves with the cached value when it is fresh. A stale value is returned at once while one shared network
 * request refreshes it in the background (`onRefresh` fires if the refreshed data differs). With nothing cached it
 * waits for the network. The shared request is deliberately not tied to any caller's AbortSignal.
 */
export function cachedFetch<T>(key: string, fetcher: () => Promise<T>, onRefresh?: (fresh: T) => void): Promise<T> {
  const entry = entryFor(key);
  const fresh = entry !== undefined && Date.now() - entry.t < MENU_FRESH_MS;
  if (entry && fresh) return Promise.resolve(entry.d as T);

  let request = inflight.get(key) as Promise<T> | undefined;
  if (!request) {
    request = fetcher().then((data) => {
      if (isSnapshotAnswer(data)) {
        // Shown now, but neither fresh nor persisted: the live API is asked again next time.
        if (!entry && !isEmpty(data)) {
          memory.set(key, { t: 0, d: data });
          missing.delete(key);
        }
      } else if (!isEmpty(data)) {
        const next: Entry = { t: Date.now(), d: data };
        memory.set(key, next);
        missing.delete(key);
        writeStored(key, next);
      }
      return data;
    });
    inflight.set(key, request);
    const clear = () => {
      if (inflight.get(key) === request) inflight.delete(key);
    };
    request.then(clear, clear);
  }
  if (entry) {
    // Stale: answer now, refresh behind the scenes.
    void request.then(
      (data) => {
        // A blank or snapshot answer is never cached, so it must not replace the live menu the caller is showing.
        if (!isEmpty(data) && !isSnapshotAnswer(data)) onRefresh?.(data);
      },
      () => undefined,
    );
    return Promise.resolve(entry.d as T);
  }
  return request;
}

/** For tests: forget everything this module cached. */
export function resetVehicleCache() {
  memory.clear();
  missing.clear();
  inflight.clear();
  const store = storage();
  if (!store) return;
  try {
    for (const k of Object.keys(store)) if (k.startsWith(STORAGE_PREFIX)) store.removeItem(k);
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Typed menu accessors (cache key + loader per menu)
// ---------------------------------------------------------------------------

export const menuKeys = {
  years: () => 'years',
  makes: (year: number | string) => `makes|${year}`,
  models: (year: number | string, make: string) => `models|${year}|${make}`,
  options: (year: number | string, make: string, model: string) => `options|${year}|${make}|${model}`,
  vehicle: (id: number | string) => `vehicle|${id}`,
};

/** Keep a catalog-served value in memory (not localStorage: the catalog is already cached by the browser). */
function remember(key: string, data: unknown) {
  memory.set(key, { t: Date.now(), d: data });
  missing.delete(key);
}

/** How long a live menu waits for the catalog index before going ahead without it. */
const INDEX_WAIT_MS = 1500;

/** The catalog index, without letting a slow index fetch hold up the live API for long. */
async function catalogIndexSoon(): Promise<VehicleCatalogIndex | null> {
  const known = peekCatalogIndex();
  if (known !== undefined) return known;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), INDEX_WAIT_MS);
  });
  try {
    return await Promise.race([loadCatalogIndex(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One menu for one model year. Settled years come from the static catalog (no API call). Newer years come from the
 * live API; if it fails, that year's catalog snapshot (when the build had one) answers instead.
 */
async function yearMenu<T>(
  year: number,
  key: string,
  live: () => Promise<T>,
  fromCatalog: (y: VehicleCatalogYear) => T,
  onRefresh?: (fresh: T) => void,
): Promise<T> {
  const index = await catalogIndexSoon();
  if (isSettledYear(index, year)) {
    const file = await loadCatalogYear(year);
    if (file) {
      const data = fromCatalog(file);
      remember(key, data);
      return data;
    }
  }
  try {
    return await cachedFetch(key, live, onRefresh);
  } catch (err) {
    const file = hasCatalogYear(index, year) ? await loadCatalogYear(year) : null;
    const data = file ? fromCatalog(file) : undefined;
    if (data === undefined || isEmpty(data)) throw err;
    // Keep the snapshot only as an already-stale entry: it answers at once, but the next call retries the live API.
    memory.set(key, { t: 0, d: data });
    missing.delete(key);
    return data;
  }
}

/** Newest first, no duplicates. */
const mergeYears = (...lists: Array<number[] | undefined>) =>
  [...new Set(lists.flatMap((l) => l ?? []))].sort((a, b) => b - a);

export const vehicleMenus = {
  /** Catalog years at once (plus any newer year the live API lists, refreshed in the background). */
  years: async (onRefresh?: (v: number[]) => void): Promise<number[]> => {
    const index = await catalogIndexSoon();
    if (!index?.years.length) return cachedFetch(menuKeys.years(), () => api.years(), onRefresh);
    const shown = mergeYears(index.years, peekCached<number[]>(menuKeys.years()));
    // A stale cached list answers at once and is refreshed behind it, so listen to both.
    const notify = (live: number[]) => {
      const next = mergeYears(index.years, live);
      if (next.length !== shown.length || next.some((y, i) => y !== shown[i])) onRefresh?.(next);
    };
    prefetch(async () => notify(await cachedFetch(menuKeys.years(), () => api.years(), notify)));
    return shown;
  },
  makes: (year: number, onRefresh?: (v: string[]) => void) =>
    yearMenu(year, menuKeys.makes(year), () => api.makes(year), catalogMakes, onRefresh),
  models: (year: number, make: string, onRefresh?: (v: string[]) => void) =>
    yearMenu(year, menuKeys.models(year, make), () => api.models(year, make), (y) => catalogModels(y, make), onRefresh),
  options: (year: number, make: string, model: string, onRefresh?: (v: VehicleOption[]) => void) =>
    yearMenu(
      year,
      menuKeys.options(year, make, model),
      () => api.options(year, make, model),
      (y) => catalogOptions(y, make, model),
      onRefresh,
    ),
  /** `year`, when known, lets a failed live lookup fall back to that year's catalog snapshot. */
  vehicle: async (id: number, onRefresh?: (v: EpaVehicleRecord) => void, year?: number): Promise<EpaVehicleRecord> => {
    const fromCatalog = catalogRecord(id);
    // Settled years are final in the catalog; a newer year's snapshot is only a fallback for the live API.
    if (fromCatalog && isSettledYear(peekCatalogIndex(), fromCatalog.year)) {
      remember(menuKeys.vehicle(id), fromCatalog);
      return fromCatalog;
    }
    try {
      return await cachedFetch(
        menuKeys.vehicle(id),
        () => (year !== undefined ? api.vehicle(id, undefined, year) : api.vehicle(id)),
        onRefresh,
      );
    } catch (err) {
      const file = !fromCatalog && year !== undefined ? await loadCatalogYear(year) : null;
      const record = fromCatalog ?? file?.records[String(id)];
      if (!record) throw err;
      return record;
    }
  },
  /** Raw model -> EPA size class, when the catalog file for that year is loaded. */
  modelClasses: (year: number, make: string) => catalogModelClasses(year, make),
};

/** Fire-and-forget warm-up: never throws, never surfaces errors. */
export function prefetch(task: () => Promise<unknown>): void {
  try {
    void task().catch(() => undefined);
  } catch {
    /* ignore */
  }
}

let menusPrefetched = false;

/** After first paint: load the year list, then the makes for the most likely model year. */
export function prefetchMenus(): void {
  if (menusPrefetched) return;
  menusPrefetched = true;
  prefetch(() => loadCatalogIndex());
  prefetch(async () => {
    const years = await vehicleMenus.years();
    const now = new Date().getFullYear();
    const likely = years.includes(now) ? now : years[0];
    if (likely !== undefined) await vehicleMenus.makes(likely);
  });
}

/** For tests. */
export function resetPrefetchState() {
  menusPrefetched = false;
}
