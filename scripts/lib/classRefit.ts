/**
 * Class-table refit: keeps the "typical engine" of each EPA size class current as the fleet changes (turbo 2.0 L
 * engines replacing 3.5 L V6s), from the same EPA dataset the vehicle catalog is built from.
 *
 * EPA publishes displacement, ratings and EV range/consumption, not mass or power, so this covers what EPA
 * publishes. Per size-class bucket and model year it computes the record count, the median engine size of engine
 * cars, the median combined MPG of gas cars, the EV share and the median EV kWh/100 mi, and renders them as the
 * generated module `src/engine/vehicleData/classTrends.ts`.
 *
 * Used by scripts/build-vehicle-catalog.ts (every catalog build, and `npm run catalog:refit` on the existing local
 * catalog). It is pure apart from `writeClassTrends`, so it is unit-tested with synthetic records.
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { EpaVehicleRecord } from '../../src/shared/types';
import { CLASS_PHYSICS } from '../../src/engine/vehicleData/classTables';
import { type ClassBucket, parsePowertrain, parseVehicleClass } from '../../src/engine/vehicleData/epaParsing';

/** A bucket-year needs at least this many engine records to use its own numbers. */
export const MIN_ENGINE_RECORDS = 15;
/** A year's EV consumption needs at least this many EV records. */
export const MIN_EV_RECORDS = 5;
/** The refit displacement must stay within this fraction of the hand-set `refDisplacementL`. */
export const MAX_DEVIATION = 0.4;
/** First model year of the table (the catalog starts at 1984). */
export const FIRST_YEAR = 1984;
export const TRENDS_RELATIVE_PATH = 'src/engine/vehicleData/classTrends.ts';

/** The record fields the refit reads. */
export type RefitRecord = Pick<
  EpaVehicleRecord,
  'year' | 'vehicleClass' | 'fuelType' | 'combinedMpg' | 'atvType' | 'engineDescription' | 'evMotor' | 'model' | 'transmission' | 'evRangeMi' | 'displacementL' | 'kwhPer100Mi'
>;

/** [engineRecords, medianDisplacementL | null, medianGasMpg | null, evSharePercent, medianEvKwhPer100Mi | null] */
export type TrendRow = [engineCount: number, displacementL: number | null, gasMpg: number | null, evSharePct: number, kwhPer100Mi: number | null];
export type TrendTable = Record<ClassBucket, TrendRow[]>;

const BUCKETS = Object.keys(CLASS_PHYSICS) as ClassBucket[];

export function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const roundTo = (x: number, step: number) => Number((Math.round(x / step) * step).toFixed(2));

/** Is a refit displacement inside the sanity band around the hand value? */
export function withinBounds(bucket: ClassBucket, displacementL: number): boolean {
  const hand = CLASS_PHYSICS[bucket].refDisplacementL;
  return Number.isFinite(displacementL) && displacementL >= hand * (1 - MAX_DEVIATION) && displacementL <= hand * (1 + MAX_DEVIATION);
}

interface YearStats {
  total: number;
  engineCount: number;
  displacements: number[];
  gasMpg: number[];
  evCount: number;
  kwh: number[];
}

/** Raw per-bucket, per-year statistics. */
export function computeYearStats(records: Iterable<RefitRecord>): Map<ClassBucket, Map<number, YearStats>> {
  const out = new Map<ClassBucket, Map<number, YearStats>>();
  for (const r of records) {
    if (!Number.isInteger(r.year) || r.year < FIRST_YEAR) continue;
    const bucket = parseVehicleClass(r.vehicleClass, r.displacementL).bucket;
    const pt = parsePowertrain(r).powertrain;
    let years = out.get(bucket);
    if (!years) out.set(bucket, (years = new Map()));
    let s = years.get(r.year);
    if (!s) years.set(r.year, (s = { total: 0, engineCount: 0, displacements: [], gasMpg: [], evCount: 0, kwh: [] }));
    s.total++;
    if (pt === 'electric') {
      s.evCount++;
      if (Number.isFinite(r.kwhPer100Mi) && (r.kwhPer100Mi as number) > 0) s.kwh.push(r.kwhPer100Mi as number);
      continue;
    }
    // EVs, fuel cells and extended-range EVs have no engine that sizes the car.
    if (pt === 'hydrogen' || pt === 'extended-range-ev') continue;
    if (Number.isFinite(r.displacementL) && (r.displacementL as number) > 0) {
      s.engineCount++;
      s.displacements.push(r.displacementL as number);
      if ((pt === 'gas' || pt === 'flex-fuel') && Number.isFinite(r.combinedMpg) && r.combinedMpg > 0) s.gasMpg.push(r.combinedMpg);
    }
  }
  return out;
}

/** Table rows (index = year - FIRST_YEAR) for every bucket, through `lastYear`. */
export function refitClassTrends(records: Iterable<RefitRecord>): TrendTable {
  const stats = computeYearStats(records);
  let lastYear = FIRST_YEAR;
  for (const years of stats.values()) for (const y of years.keys()) lastYear = Math.max(lastYear, y);

  const table = {} as TrendTable;
  for (const bucket of BUCKETS) {
    const years = stats.get(bucket) ?? new Map<number, YearStats>();
    const enough = [...years.entries()].filter(([, s]) => s.engineCount >= MIN_ENGINE_RECORDS).map(([y]) => y);
    const rows: TrendRow[] = [];
    for (let year = FIRST_YEAR; year <= lastYear; year++) {
      const own = years.get(year);
      // The nearest year with enough engine records (the older one on a tie: its data is settled).
      let source: number | undefined;
      if (own && own.engineCount >= MIN_ENGINE_RECORDS) source = year;
      else {
        for (const y of enough) {
          if (source === undefined || Math.abs(y - year) < Math.abs(source - year) || (Math.abs(y - year) === Math.abs(source - year) && y < source)) source = y;
        }
      }
      const src = source === undefined ? undefined : years.get(source);
      const displ = src ? median(src.displacements) : undefined;
      const mpg = src ? median(src.gasMpg) : undefined;
      const evShare = src && src.total > 0 ? Math.round((100 * src.evCount) / src.total) : 0;
      const kwh = own && own.kwh.length >= MIN_EV_RECORDS ? median(own.kwh) : undefined;
      const displRounded = displ === undefined ? undefined : roundTo(displ, 0.1);
      rows.push([
        own?.engineCount ?? 0,
        displRounded !== undefined && withinBounds(bucket, displRounded) ? displRounded : null,
        mpg === undefined ? null : roundTo(mpg, 0.1),
        evShare,
        kwh === undefined ? null : Math.round(kwh),
      ]);
    }
    table[bucket] = rows;
  }
  return table;
}

const fmtCell = (v: number | null) => (v === null ? 'null' : String(v));

/** The generated module's source. Deterministic (no timestamps), so an unchanged dataset gives an unchanged file. */
export function renderClassTrendsModule(table: TrendTable): string {
  const lines = BUCKETS.map((b) => {
    const rows = table[b].map((r) => `[${r.map(fmtCell).join(',')}]`).join(',');
    return `  ${JSON.stringify(b)}: [${rows}],`;
  });
  return `/**
 * Per-class fleet trends from fueleconomy.gov: the typical engine size, gas MPG, EV share and EV consumption of each
 * size class by model year.
 *
 * GENERATED by \`npm run catalog:refit\` (scripts/lib/classRefit.ts, also run by \`npm run catalog\`). Do not edit by hand.
 *
 * EPA publishes displacement, ratings and EV consumption, not mass or power, so this refits only those. The hand-set
 * class tables (classTables.ts) stay the source of mass, drag and power; this tells them what a typical engine of a
 * given year looks like (turbo 2.0 L engines replaced 3.5 L V6s), so a car with the typical engine for its class and
 * year gets the class mass.
 *
 * Rules: a year needs ${MIN_ENGINE_RECORDS}+ engine records in a class to use its own numbers, else it takes the nearest year that has
 * them; a displacement more than ${MAX_DEVIATION * 100}% away from the hand value is not used (null: the hand value applies).
 */
import { CLASS_PHYSICS } from './classTables';
import type { ClassBucket } from './epaParsing';

/** [engineRecords, medianDisplacementL | null, medianGasMpg | null, evSharePercent, medianEvKwhPer100Mi | null] */
type TrendRow = readonly [engineRecords: number, displacementL: number | null, gasMpg: number | null, evSharePct: number, kwhPer100Mi: number | null];

/** First model year of the rows below (row index = year - CLASS_TREND_FIRST_YEAR). */
export const CLASS_TREND_FIRST_YEAR = ${FIRST_YEAR};
/** The most the refit engine size may differ from the hand-set \`refDisplacementL\`, as a fraction of it. */
export const CLASS_TREND_MAX_DEVIATION = ${MAX_DEVIATION};

const ROWS: Record<ClassBucket, readonly TrendRow[]> = {
${lines.join('\n')}
};

export interface ClassTrend {
  year: number;
  /** Engine records of this class and year in the dataset (not the year the numbers came from). */
  engineRecords: number;
  /** Median engine size of the class's engine cars (gas, diesel, hybrid) that year, L. */
  displacementL?: number;
  /** Median combined MPG of the class's gas cars. */
  gasMpg?: number;
  /** Percent of the class's listings that are battery EVs. */
  evSharePct: number;
  /** Median battery-EV consumption, kWh per 100 mi. */
  kwhPer100Mi?: number;
}

const inBounds = (bucket: ClassBucket, displacementL: number): boolean => {
  const hand = CLASS_PHYSICS[bucket].refDisplacementL;
  return (
    Number.isFinite(displacementL) &&
    displacementL >= hand * (1 - CLASS_TREND_MAX_DEVIATION) &&
    displacementL <= hand * (1 + CLASS_TREND_MAX_DEVIATION)
  );
};

/**
 * The class's fleet numbers for a model year. Years after the table end use its last year; years before it, a class
 * the table lacks, or a displacement outside the sanity bounds report no displacement (the caller uses the hand value).
 */
export function classTrend(bucket: ClassBucket, year: number): ClassTrend | undefined {
  const rows = ROWS[bucket];
  if (!rows || rows.length === 0 || !Number.isFinite(year)) return undefined;
  const index = Math.round(year) - CLASS_TREND_FIRST_YEAR;
  if (index < 0) return undefined;
  const clamped = Math.min(index, rows.length - 1);
  const row = rows[clamped];
  if (!row) return undefined;
  const [engineRecords, displacementL, gasMpg, evSharePct, kwhPer100Mi] = row;
  return {
    year: CLASS_TREND_FIRST_YEAR + clamped,
    engineRecords,
    displacementL: displacementL !== null && inBounds(bucket, displacementL) ? displacementL : undefined,
    gasMpg: gasMpg ?? undefined,
    evSharePct,
    kwhPer100Mi: kwhPer100Mi ?? undefined,
  };
}

/**
 * The typical engine size, L, of a class in a model year: what the class's mass is calibrated on. Falls back to the
 * hand-set \`refDisplacementL\` whenever the refit has nothing trustworthy for that class and year.
 */
export function refDisplacementFor(bucket: ClassBucket, year: number): number {
  return classTrend(bucket, year)?.displacementL ?? CLASS_PHYSICS[bucket].refDisplacementL;
}
`;
}

/** Records of every year file in a catalog directory (public/vehicles/v1). */
export async function readCatalogRecords(dir: string): Promise<RefitRecord[]> {
  const out: RefitRecord[] = [];
  for (const name of await readdir(dir)) {
    if (!/^\d{4}\.json$/.test(name)) continue;
    const file = JSON.parse(await readFile(path.join(dir, name), 'utf8')) as { records?: Record<string, RefitRecord> };
    out.push(...Object.values(file.records ?? {}));
  }
  return out;
}

/** Refit from records and write the generated module; leaves an unchanged file alone. Returns whether it wrote. */
export async function writeClassTrends(records: Iterable<RefitRecord>, file = path.resolve(TRENDS_RELATIVE_PATH)): Promise<{ written: boolean; rows: number }> {
  const table = refitClassTrends(records);
  const source = renderClassTrendsModule(table);
  let current: string | undefined;
  try {
    current = await readFile(file, 'utf8');
  } catch {
    current = undefined;
  }
  await mkdir(path.dirname(file), { recursive: true });
  const rows = Object.values(table).reduce((n, r) => n + r.length, 0);
  if (current === source) return { written: false, rows };
  await writeFile(file, source, 'utf8');
  return { written: true, rows };
}
