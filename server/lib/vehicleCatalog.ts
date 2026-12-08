/**
 * Pure helpers for the deploy-time vehicle catalog (see src/shared/vehicleCatalog.ts for the output contract and
 * scripts/build-vehicle-catalog.ts for the CLI). No network and no filesystem access here.
 */
import { inflateRawSync } from 'node:zlib';
import { disambiguateOptions } from '../../src/engine/vehicleData/optionLabels';
import type { VehicleOption } from '../../src/shared/api';
import {
  VEHICLE_CATALOG_VERSION,
  type CatalogModel,
  type VehicleCatalogIndex,
  type VehicleCatalogYear,
} from '../../src/shared/vehicleCatalog';
import type { EpaVehicleRecord } from '../../src/shared/types';
import { mapEpaRecord } from './fueleconomy';

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** RFC 4180 CSV (quoted fields, "" escapes, CRLF or LF). The first row is the header and becomes the keys. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; // BOM

  const endRow = () => {
    row.push(field);
    field = '';
    // Ignore blank lines (a lone empty field).
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
  };

  while (i < n) {
    const ch = text.charCodeAt(i);
    if (inQuotes) {
      if (ch === 34 /* " */) {
        if (text.charCodeAt(i + 1) === 34) {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        // Copy a run of ordinary characters at once.
        let j = i + 1;
        while (j < n) {
          const c = text.charCodeAt(j);
          if (c === 34) break;
          j++;
        }
        field += text.slice(i, j);
        i = j;
      }
    } else if (ch === 34) {
      inQuotes = true;
      i++;
    } else if (ch === 44 /* , */) {
      row.push(field);
      field = '';
      i++;
    } else if (ch === 13 /* \r */) {
      endRow();
      i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
    } else if (ch === 10 /* \n */) {
      endRow();
      i++;
    } else {
      let j = i + 1;
      while (j < n) {
        const c = text.charCodeAt(j);
        if (c === 34 || c === 44 || c === 13 || c === 10) break;
        j++;
      }
      field += text.slice(i, j);
      i = j;
    }
  }
  if (field !== '' || row.length > 0) endRow();

  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim());
  const out: Array<Record<string, string>> = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const rec: Record<string, string> = {};
    for (let c = 0; c < header.length; c++) rec[header[c]] = cells[c] ?? '';
    out.push(rec);
  }
  return out;
}

// ---------------------------------------------------------------------------
// ZIP (just enough to pull one file out of fueleconomy.gov's archive)
// ---------------------------------------------------------------------------

/** Extract the first file of a zip archive (stored or deflate). Throws a descriptive Error otherwise. */
export function unzipSingleFile(zip: Uint8Array): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  if (zip.length < 22) throw new Error('Not a zip file (too short)');

  // End-of-central-directory record: signature 0x06054b50, scanned back over a possible archive comment.
  let eocd = -1;
  for (let p = zip.length - 22; p >= Math.max(0, zip.length - 22 - 0xffff); p--) {
    if (view.getUint32(p, true) === 0x06054b50) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a zip file (no end-of-central-directory record)');

  const entries = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (entries < 1) throw new Error('Zip archive is empty');
  if (cdOffset === 0xffffffff) throw new Error('Zip64 archives are not supported');
  if (cdOffset + 46 > zip.length || view.getUint32(cdOffset, true) !== 0x02014b50) {
    throw new Error('Zip central directory is corrupt');
  }

  const method = view.getUint16(cdOffset + 10, true);
  const compressedSize = view.getUint32(cdOffset + 20, true);
  const uncompressedSize = view.getUint32(cdOffset + 24, true);
  const localOffset = view.getUint32(cdOffset + 42, true);
  if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
    throw new Error('Zip64 entries are not supported');
  }
  if (view.getUint16(cdOffset + 8, true) & 1) throw new Error('Encrypted zip entries are not supported');

  if (localOffset + 30 > zip.length || view.getUint32(localOffset, true) !== 0x04034b50) {
    throw new Error('Zip local file header is corrupt');
  }
  const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
  if (dataStart + compressedSize > zip.length) throw new Error('Zip archive is truncated');
  const data = zip.subarray(dataStart, dataStart + compressedSize);

  if (method === 0) return Uint8Array.from(data);
  if (method === 8) {
    const out = inflateRawSync(data);
    if (out.length !== uncompressedSize) {
      throw new Error(`Zip entry size mismatch (expected ${uncompressedSize} bytes, got ${out.length})`);
    }
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
  throw new Error(`Unsupported zip compression method ${method} (only stored and deflate are supported)`);
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/** Option label in EPA's own menu style, e.g. "Auto (S6), 4 cyl, 2.5 L, Turbo". */
export function optionLabel(r: EpaVehicleRecord): string {
  const trans = r.transmission
    .trim()
    .replace(/^Automatic\b/i, 'Auto')
    .replace(/^Manual\b/i, 'Man');

  const engine: string[] = [];
  if (r.cylinders) engine.push(`${r.cylinders} cyl`);
  if (r.displacementL) engine.push(`${r.displacementL.toFixed(1)} L`);

  const parts: string[] = [];
  if (trans) parts.push(trans);
  else if (engine.length === 0) parts.push('Version');
  parts.push(...engine);
  if (engine.length > 0) {
    if (r.turbo) parts.push('Turbo');
    if (r.supercharged) parts.push('Supercharged');
  }
  return parts.join(', ');
}

const REQUIRED_COLUMNS = ['id', 'year', 'make', 'model', 'VClass', 'trany', 'drive', 'city08', 'highway08', 'comb08'];
export const MIN_CATALOG_ROWS = 30_000;
const MAX_FAILED_SHARE = 0.02;

/** Sanity checks on a parsed dataset; an empty result means it is safe to publish. */
export function validateRows(rows: Array<Record<string, string>>): string[] {
  const problems: string[] = [];
  const present = new Set(rows.length > 0 ? Object.keys(rows[0]) : []);
  const missing = REQUIRED_COLUMNS.filter((c) => !present.has(c));
  if (missing.length > 0) problems.push(`missing required column(s): ${missing.join(', ')}`);
  if (rows.length < MIN_CATALOG_ROWS) {
    problems.push(`only ${rows.length} rows (expected at least ${MIN_CATALOG_ROWS})`);
  }
  if (missing.length === 0 && rows.length > 0) {
    let failed = 0;
    for (const row of rows) {
      try {
        mapEpaRecord(row);
      } catch {
        failed++;
      }
    }
    if (failed / rows.length > MAX_FAILED_SHARE) {
      problems.push(`${failed} of ${rows.length} rows could not be mapped (more than ${MAX_FAILED_SHARE * 100}%)`);
    }
  }
  return problems;
}

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

export interface BuildCatalogResult {
  index: VehicleCatalogIndex;
  years: VehicleCatalogYear[];
  stats: { rows: number; mapped: number; skipped: number };
}

export function buildCatalog(
  rows: Array<Record<string, string>>,
  opts: { now: Date; sourceModified?: string },
): BuildCatalogResult {
  const byYear = new Map<number, EpaVehicleRecord[]>();
  let skipped = 0;
  for (const row of rows) {
    try {
      const rec = mapEpaRecord(row);
      const list = byYear.get(rec.year);
      if (list) list.push(rec);
      else byYear.set(rec.year, [rec]);
    } catch {
      skipped++;
    }
  }

  const yearNumbers = [...byYear.keys()].sort((a, b) => b - a);
  const years: VehicleCatalogYear[] = yearNumbers.map((year) => {
    const recs = byYear.get(year)!;
    const recordMap = new Map<number, EpaVehicleRecord>(recs.map((r) => [r.id, r]));
    const grouped = new Map<string, Map<string, { c: string; options: VehicleOption[] }>>();
    const records: Record<string, EpaVehicleRecord> = {};

    for (const r of recs) {
      records[String(r.id)] = r;
      const make = r.make.trim();
      const model = r.model.trim();
      let models = grouped.get(make);
      if (!models) grouped.set(make, (models = new Map()));
      let entry = models.get(model);
      if (!entry) models.set(model, (entry = { c: r.vehicleClass, options: [] }));
      entry.options.push({ id: r.id, label: optionLabel(r) });
    }

    const makes: VehicleCatalogYear['makes'] = {};
    for (const [make, models] of grouped) {
      const out: Record<string, CatalogModel> = {};
      for (const [model, entry] of models) {
        const sorted = entry.options.sort((a, b) => collator.compare(a.label, b.label) || a.id - b.id);
        out[model] = { c: entry.c, o: disambiguateOptions(sorted, recordMap).map((o) => [o.id, o.label]) };
      }
      makes[make] = out;
    }
    return { v: VEHICLE_CATALOG_VERSION, year, makes, records };
  });

  const newest = yearNumbers[0] ?? 0;
  const index: VehicleCatalogIndex = {
    v: VEHICLE_CATALOG_VERSION,
    builtAt: opts.now.toISOString(),
    ...(opts.sourceModified ? { sourceModified: opts.sourceModified } : {}),
    settledThrough: newest === 0 ? 0 : Math.min(opts.now.getUTCFullYear() - 2, newest),
    years: yearNumbers,
  };

  return { index, years, stats: { rows: rows.length, mapped: rows.length - skipped, skipped } };
}
