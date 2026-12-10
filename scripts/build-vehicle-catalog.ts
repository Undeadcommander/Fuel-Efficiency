/**
 * Deploy-time build step: turns fueleconomy.gov's free bulk dataset into static per-year JSON files
 * (public/vehicles/v1/index.json + <year>.json). See src/shared/vehicleCatalog.ts for the contract.
 *
 *   tsx scripts/build-vehicle-catalog.ts [--input <vehicles.csv.zip | vehicles.csv>] [--out <dir>] [--now <ISO date>]
 *
 * This step never fails the build: on any problem it writes an index with no years (so the app uses the live API
 * for everything), prints a GitHub Actions warning and exits 0.
 *
 * After the catalog is written it also refits the per-class fleet trends (src/engine/vehicleData/classTrends.ts, see
 * scripts/lib/classRefit.ts). A refit problem is logged and leaves the existing file alone; it never fails the build.
 * `--refit-only [--out <dir>]` (npm run catalog:refit) refits from an existing catalog directory without downloading.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { VEHICLE_CATALOG_VERSION, type VehicleCatalogIndex } from '../src/shared/vehicleCatalog';
import { buildCatalog, parseCsv, unzipSingleFile, validateRows } from '../server/lib/vehicleCatalog';
import { type RefitRecord, readCatalogRecords, writeClassTrends } from './lib/classRefit';

const SOURCE_URL = 'https://www.fueleconomy.gov/feg/epadata/vehicles.csv.zip';
const USER_AGENT = 'ThrottleCoach/1.0 (fuel-economy coaching app)';
const TIMEOUT_MS = 60_000;
const TRIES = 3;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function download(): Promise<{ bytes: Uint8Array; modified?: string }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    try {
      const res = await fetch(SOURCE_URL, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      return { bytes, modified: res.headers.get('last-modified') ?? undefined };
    } catch (err) {
      lastError = err;
      console.error(`Vehicle catalog download attempt ${attempt}/${TRIES} failed: ${describe(err)}`);
      if (attempt < TRIES) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw new Error(`download failed after ${TRIES} tries: ${describe(lastError)}`);
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? ` (${err.cause.message})` : '';
    return `${err.message}${cause}`;
  }
  return String(err);
}

async function resetDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    if (name.endsWith('.json')) await rm(path.join(dir, name), { force: true });
  }
}

/** Refit the class trends; any failure is logged and the existing generated file stays as it is. */
async function refit(records: () => Promise<RefitRecord[]> | RefitRecord[]): Promise<void> {
  try {
    const { written, rows } = await writeClassTrends(await records());
    console.log(`Class trends: ${written ? 'updated' : 'unchanged'} (${rows} class-years) in src/engine/vehicleData/classTrends.ts`);
  } catch (err) {
    console.log(`::warning::Class trends refit skipped, keeping the existing file: ${describe(err).replace(/\r?\n/g, ' ')}`);
  }
}

async function main(): Promise<void> {
  const out = path.resolve(arg('out') ?? 'public/vehicles/v1');
  if (process.argv.includes('--refit-only')) {
    await refit(() => readCatalogRecords(out));
    return;
  }
  const nowArg = arg('now');
  const now = nowArg ? new Date(nowArg) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`invalid --now value: ${nowArg}`);
  const input = arg('input');
  const started = Date.now();

  try {
    let raw: Uint8Array;
    let modified: string | undefined;
    if (input) {
      raw = new Uint8Array(await readFile(input));
      modified = (await stat(input)).mtime.toUTCString();
    } else {
      ({ bytes: raw, modified } = await download());
    }

    const isZip = raw[0] === 0x50 && raw[1] === 0x4b;
    const csvBytes = isZip ? unzipSingleFile(raw) : raw;
    const rows = parseCsv(new TextDecoder('utf-8').decode(csvBytes));

    const problems = validateRows(rows);
    if (problems.length > 0) throw new Error(`dataset failed validation: ${problems.join('; ')}`);

    const { index, years, stats } = buildCatalog(rows, { now, sourceModified: modified });
    if (index.years.length === 0) throw new Error('dataset produced no model years');

    await resetDir(out);
    let total = 0;
    const write = async (name: string, value: unknown) => {
      const json = JSON.stringify(value);
      total += Buffer.byteLength(json);
      await writeFile(path.join(out, name), json, 'utf8');
    };
    for (const y of years) await write(`${y.year}.json`, y);
    await write('index.json', index);

    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
      `Vehicle catalog: ${years.length} years, ${stats.mapped} rows (${stats.skipped} skipped), ` +
        `${(total / 1024 / 1024).toFixed(1)} MB written to ${out} in ${seconds}s (settled through ${index.settledThrough})`,
    );
    await refit(() => years.flatMap((y) => Object.values(y.records)));
  } catch (err) {
    const reason = describe(err).replace(/\r?\n/g, ' ');
    console.log(`::warning::Vehicle catalog: ${reason}`);
    const fallback: VehicleCatalogIndex = {
      v: VEHICLE_CATALOG_VERSION,
      builtAt: now.toISOString(),
      settledThrough: 0,
      years: [],
    };
    try {
      await resetDir(out);
      await writeFile(path.join(out, 'index.json'), JSON.stringify(fallback), 'utf8');
    } catch (writeErr) {
      console.log(`::warning::Vehicle catalog: could not write the fallback index: ${describe(writeErr)}`);
    }
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    // Even an unexpected error (bad flags, ...) must not fail the deploy.
    console.log(`::warning::Vehicle catalog: ${describe(err)}`);
    process.exit(0);
  },
);
