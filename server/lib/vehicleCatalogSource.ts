/**
 * The static vehicle catalog (src/shared/vehicleCatalog.ts) as the API's fallback for when fueleconomy.gov fails and
 * the persistent cache has nothing. WORKSTREAM A.
 *
 * - The Worker reads the files the frontend deploy publishes: `VEHICLE_CATALOG_URL` (e.g.
 *   https://throttle-coach.pages.dev/vehicles/v1), read lazily on first use (Workers forbid I/O at module scope).
 * - The Node dev server reads `public/vehicles/v1` from disk when it exists (server/index.ts sets the reader).
 * - Unset: no fallback, the API behaves as before.
 *
 * The index is kept for 10 minutes and a few year files for an hour (a year file is ~0.5-1 MB of JSON). A failed or
 * missing file is remembered for a minute so an outage does not turn every request into another catalog fetch.
 */
import {
  type VehicleCatalogIndex,
  type VehicleCatalogYear,
  isCatalogIndex,
  isCatalogYear,
} from '../../src/shared/vehicleCatalog';
import type { EpaVehicleRecord } from '../../src/shared/types';
import { keepAlive } from './keepAlive';

/** Resolves a catalog file (`index.json`, `<year>.json`) parsed, or null when it is missing or unreadable. */
export type CatalogFileReader = (file: string) => Promise<unknown>;

const INDEX_TTL_MS = 10 * 60 * 1000;
const YEAR_TTL_MS = 60 * 60 * 1000;
const MISS_TTL_MS = 60 * 1000;
const MAX_YEARS = 3;
const INDEX_TIMEOUT_MS = 4000;
const YEAR_TIMEOUT_MS = 10_000;

/** Reads catalog files over HTTP (the deployed frontend). */
export function urlCatalogReader(baseUrl: string, fetchImpl: typeof fetch = (...a) => fetch(...a)): CatalogFileReader {
  const base = baseUrl.replace(/\/+$/, '');
  return async (file) => {
    const res = await fetchImpl(`${base}/${file}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(file === 'index.json' ? INDEX_TIMEOUT_MS : YEAR_TIMEOUT_MS),
    });
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return null;
    return (await res.json()) as unknown;
  };
}

/** undefined = not decided yet (take VEHICLE_CATALOG_URL on first use); null = no catalog. */
let reader: CatalogFileReader | null | undefined;

interface Slot<T> {
  expires: number;
  value: Promise<T | null>;
  settled?: T | null;
}
let indexSlot: Slot<VehicleCatalogIndex> | undefined;
const yearSlots = new Map<number, Slot<VehicleCatalogYear>>();

/** Sets where the catalog comes from (`null`: nowhere; `undefined`: VEHICLE_CATALOG_URL). Clears what was cached. */
export function setVehicleCatalogReader(next: CatalogFileReader | null | undefined): void {
  reader = next;
  clearVehicleCatalogSource();
}

/** For tests. */
export function clearVehicleCatalogSource(): void {
  indexSlot = undefined;
  yearSlots.clear();
}

function currentReader(): CatalogFileReader | null {
  if (reader === undefined) {
    const url = typeof process !== 'undefined' ? process.env.VEHICLE_CATALOG_URL?.trim() : undefined;
    reader = url ? urlCatalogReader(url) : null;
  }
  return reader;
}

/** A cached file read. */
function load<T>(file: string, valid: (v: unknown) => v is T, ttlMs: number): Slot<T> | undefined {
  const read = currentReader();
  if (!read) return undefined;
  const slot: Slot<T> = { expires: Date.now() + ttlMs, value: Promise.resolve(null) };
  slot.value = Promise.resolve()
    .then(() => read(file))
    .then((v) => (valid(v) ? v : null))
    .catch(() => null)
    .then((v) => {
      slot.settled = v;
      if (!v) slot.expires = Math.min(slot.expires, Date.now() + MISS_TTL_MS);
      return v;
    });
  // Later requests share this read: on Workers it must outlive the request that started it.
  keepAlive(slot.value);
  return slot;
}

/** The catalog index, or null when there is no catalog (or it lists no years). Never rejects. */
export async function catalogIndex(): Promise<VehicleCatalogIndex | null> {
  if (!indexSlot || indexSlot.expires <= Date.now()) {
    indexSlot = load('index.json', isCatalogIndex, INDEX_TTL_MS);
    if (!indexSlot) return null;
  }
  const index = await indexSlot.value;
  return index && index.years.length > 0 ? index : null;
}

/** One model year's file, or null when the catalog has no such year. Never rejects. */
export async function catalogYear(year: number): Promise<VehicleCatalogYear | null> {
  const hit = yearSlots.get(year);
  if (hit && hit.expires > Date.now()) {
    // Most recently used last, so the oldest one is evicted first.
    yearSlots.delete(year);
    yearSlots.set(year, hit);
    return hit.value;
  }
  yearSlots.delete(year);
  // Years the index does not list never take a slot (junk year hints must not evict real files).
  if (!(await catalogIndex())?.years.includes(year)) return null;
  // A concurrent caller may have started this year's read while we waited for the index: share it.
  const started = yearSlots.get(year);
  if (started && started.expires > Date.now()) return started.value;
  const slot = load(`${year}.json`, (v): v is VehicleCatalogYear => isCatalogYear(v, year), YEAR_TTL_MS);
  if (!slot) return null;
  yearSlots.set(year, slot);
  while (yearSlots.size > MAX_YEARS) {
    const oldest = yearSlots.keys().next().value;
    if (oldest === undefined) break;
    yearSlots.delete(oldest);
  }
  return slot.value;
}

/** A record from a year file this isolate already holds (for record lookups that come without a year). */
export function heldCatalogRecord(id: number): EpaVehicleRecord | undefined {
  for (const slot of yearSlots.values()) {
    const record = slot.settled?.records[String(id)];
    if (record) return record;
  }
  return undefined;
}
