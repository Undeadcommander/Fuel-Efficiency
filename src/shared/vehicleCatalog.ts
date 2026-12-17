/**
 * Static vehicle catalog: fueleconomy.gov's bulk dataset (vehicles.csv.zip), split per model year and served as
 * static files next to the app (`<base>/vehicles/v1/`). Built at deploy time by scripts/build-vehicle-catalog.ts.
 *
 * Model years up to `settledThrough` no longer change, so the app reads them from these files. Newer years always
 * come from the live fueleconomy.gov API (through /api/vehicles); their snapshot here is only a fallback for when
 * the live API is down. If the build cannot fetch the dataset it carries the last deployed catalog forward
 * (`carriedOver`); only when that fails too does it write an index with no years, and the app uses the live API for
 * everything. The API Worker reads the same files as its own fallback when fueleconomy.gov is down.
 */
import type { VehicleOption } from './api';
import type { EpaVehicleRecord } from './types';

export const VEHICLE_CATALOG_VERSION = 1;
/** Path below the app's base URL. */
export const VEHICLE_CATALOG_DIR = 'vehicles/v1';

export interface VehicleCatalogIndex {
  v: typeof VEHICLE_CATALOG_VERSION;
  /** ISO time the catalog was built. */
  builtAt: string;
  /** Last-Modified of the EPA download, when known. */
  sourceModified?: string;
  /** Newest model year EPA has finished adding cars to; read years <= this from the catalog. */
  settledThrough: number;
  /** Every model year with a file, newest first (includes unsettled years as a fallback snapshot). */
  years: number[];
  /**
   * Set when this build could not download the EPA dataset and copied the previously deployed catalog instead:
   * where it came from, when, and why. `builtAt`/`sourceModified` then still describe the original build.
   */
  carriedOver?: { from: string; at: string; reason: string };
}

/** One option of a model: [EPA vehicle id, label such as "Auto (S6), 4 cyl, 2.5 L"]. */
export type CatalogOption = [id: number, label: string];

export interface CatalogModel {
  /** EPA size class (`VClass`) of the model's listings (the first one when they differ). */
  c: string;
  /** Engine/transmission versions, labels already disambiguated. */
  o: CatalogOption[];
}

export interface VehicleCatalogYear {
  v: typeof VEHICLE_CATALOG_VERSION;
  year: number;
  /** make -> raw EPA model name -> model. */
  makes: Record<string, Record<string, CatalogModel>>;
  /** EPA vehicle id -> record (same shape as GET /api/vehicles/:id). */
  records: Record<string, EpaVehicleRecord>;
}

// ---------------------------------------------------------------------------
// Validation and menus (shared by the browser, the API Worker and the build script)
// ---------------------------------------------------------------------------

export function isCatalogIndex(v: unknown): v is VehicleCatalogIndex {
  const o = v as Partial<VehicleCatalogIndex> | null;
  return (
    !!o &&
    o.v === VEHICLE_CATALOG_VERSION &&
    typeof o.settledThrough === 'number' &&
    Array.isArray(o.years) &&
    o.years.every((y) => Number.isInteger(y))
  );
}

export function isCatalogYear(v: unknown, year: number): v is VehicleCatalogYear {
  const o = v as Partial<VehicleCatalogYear> | null;
  return (
    !!o &&
    o.v === VEHICLE_CATALOG_VERSION &&
    o.year === year &&
    !!o.makes &&
    typeof o.makes === 'object' &&
    !!o.records &&
    typeof o.records === 'object'
  );
}

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** Same shapes as the /api/vehicles menus. */
export function catalogMakes(y: VehicleCatalogYear): string[] {
  return Object.keys(y.makes).sort(collator.compare);
}

export function catalogModels(y: VehicleCatalogYear, make: string): string[] {
  return Object.keys(y.makes[make] ?? {}).sort(collator.compare);
}

export function catalogOptions(y: VehicleCatalogYear, make: string, model: string): VehicleOption[] {
  return (y.makes[make]?.[model]?.o ?? []).map(([id, label]) => ({ id, label }));
}
