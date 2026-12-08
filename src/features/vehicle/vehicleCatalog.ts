/**
 * Reads the static vehicle catalog (src/shared/vehicleCatalog.ts) that the deploy build puts next to the app.
 *
 * - The index is fetched once per session. A missing/broken catalog (local dev, failed build) resolves `null`, and
 *   the picker simply uses the live API.
 * - Year files are fetched on demand, shared between concurrent callers, and kept in memory for the session
 *   (the browser's HTTP cache keeps them across reloads). A failed year fetch is forgotten so a retry can succeed.
 */
import type { VehicleOption } from '../../shared/api';
import type { EpaVehicleRecord } from '../../shared/types';
import {
  VEHICLE_CATALOG_DIR,
  VEHICLE_CATALOG_VERSION,
  type VehicleCatalogIndex,
  type VehicleCatalogYear,
} from '../../shared/vehicleCatalog';

const INDEX_TIMEOUT_MS = 5000;
const YEAR_TIMEOUT_MS = 15000;

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

function catalogUrl(file: string): string {
  const base = (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || '/';
  return `${base.endsWith('/') ? base : `${base}/`}${VEHICLE_CATALOG_DIR}/${file}`;
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Vite's dev server answers unknown paths with index.html; that is "no catalog", not an error to surface.
    if (!(res.headers.get('content-type') ?? '').includes('json')) throw new Error('not JSON');
    return (await res.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

function isIndex(v: unknown): v is VehicleCatalogIndex {
  const o = v as Partial<VehicleCatalogIndex> | null;
  return (
    !!o &&
    o.v === VEHICLE_CATALOG_VERSION &&
    typeof o.settledThrough === 'number' &&
    Array.isArray(o.years) &&
    o.years.every((y) => Number.isInteger(y))
  );
}

function isYear(v: unknown, year: number): v is VehicleCatalogYear {
  const o = v as Partial<VehicleCatalogYear> | null;
  return !!o && o.v === VEHICLE_CATALOG_VERSION && o.year === year && !!o.makes && typeof o.makes === 'object' && !!o.records && typeof o.records === 'object';
}

let indexPromise: Promise<VehicleCatalogIndex | null> | undefined;
let indexValue: VehicleCatalogIndex | null | undefined;
const yearPromises = new Map<number, Promise<VehicleCatalogYear | null>>();
const loadedYears = new Map<number, VehicleCatalogYear>();

/** The catalog index, or null when this deployment has none. Never rejects. */
export function loadCatalogIndex(): Promise<VehicleCatalogIndex | null> {
  indexPromise ??= fetchJson(catalogUrl('index.json'), INDEX_TIMEOUT_MS)
    .then((v) => (isIndex(v) ? v : null))
    .catch(() => null)
    .then((v) => {
      indexValue = v;
      return v;
    });
  return indexPromise;
}

/** The index if it has already loaded (synchronous; undefined while loading). */
export function peekCatalogIndex(): VehicleCatalogIndex | null | undefined {
  return indexValue;
}

/** Years EPA has finished adding cars to: read them from the catalog instead of the live API. */
export function isSettledYear(index: VehicleCatalogIndex | null | undefined, year: number): boolean {
  return !!index && year <= index.settledThrough && index.years.includes(year);
}

export function hasCatalogYear(index: VehicleCatalogIndex | null | undefined, year: number): boolean {
  return !!index && index.years.includes(year);
}

/** One model year's file, or null when the catalog has no such year or it failed to load. Never rejects. */
export async function loadCatalogYear(year: number): Promise<VehicleCatalogYear | null> {
  const loaded = loadedYears.get(year);
  if (loaded) return loaded;
  const index = await loadCatalogIndex();
  if (!hasCatalogYear(index, year)) return null;
  let p = yearPromises.get(year);
  if (!p) {
    p = fetchJson(catalogUrl(`${year}.json`), YEAR_TIMEOUT_MS)
      .then((v) => {
        if (!isYear(v, year)) return null;
        loadedYears.set(year, v);
        return v;
      })
      .catch(() => null)
      .then((v) => {
        if (!v) yearPromises.delete(year);
        return v;
      });
    yearPromises.set(year, p);
  }
  return p;
}

// ---------------------------------------------------------------------------
// Menus from a year file (same shapes as the /api/vehicles menus)
// ---------------------------------------------------------------------------

export function catalogMakes(y: VehicleCatalogYear): string[] {
  return Object.keys(y.makes).sort(collator.compare);
}

export function catalogModels(y: VehicleCatalogYear, make: string): string[] {
  return Object.keys(y.makes[make] ?? {}).sort(collator.compare);
}

export function catalogOptions(y: VehicleCatalogYear, make: string, model: string): VehicleOption[] {
  return (y.makes[make]?.[model]?.o ?? []).map(([id, label]) => ({ id, label }));
}

/** Raw model -> EPA size class for one make, when that year's file is loaded (sharper display names). */
export function catalogModelClasses(year: number, make: string): Record<string, string> | undefined {
  const models = loadedYears.get(year)?.makes[make];
  if (!models) return undefined;
  return Object.fromEntries(Object.entries(models).map(([m, v]) => [m, v.c]));
}

/** A record from any year file loaded this session. */
export function catalogRecord(id: number): EpaVehicleRecord | undefined {
  for (const y of loadedYears.values()) {
    const r = y.records[String(id)];
    if (r) return r;
  }
  return undefined;
}

/** For tests. */
export function resetVehicleCatalog(): void {
  indexPromise = undefined;
  indexValue = undefined;
  yearPromises.clear();
  loadedYears.clear();
}
