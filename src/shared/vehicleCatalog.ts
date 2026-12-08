/**
 * Static vehicle catalog: fueleconomy.gov's bulk dataset (vehicles.csv.zip), split per model year and served as
 * static files next to the app (`<base>/vehicles/v1/`). Built at deploy time by scripts/build-vehicle-catalog.ts.
 *
 * Model years up to `settledThrough` no longer change, so the app reads them from these files. Newer years always
 * come from the live fueleconomy.gov API (through /api/vehicles); their snapshot here is only a fallback for when
 * the live API is down. If the build cannot fetch the dataset it writes an index with no years, and the app uses
 * the live API for everything.
 */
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
