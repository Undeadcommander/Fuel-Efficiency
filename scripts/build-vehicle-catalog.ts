/**
 * Deploy-time build step: turns fueleconomy.gov's free bulk dataset into static per-year JSON files
 * (public/vehicles/v1/index.json + <year>.json). See src/shared/vehicleCatalog.ts for the contract.
 *
 *   tsx scripts/build-vehicle-catalog.ts [--input <vehicles.csv.zip | vehicles.csv>] [--out <dir>] [--now <ISO date>]
 *                                         [--fallback <catalog URL | none>]
 *
 * This step never fails the build. If the EPA dataset cannot be downloaded or read, it carries the last deployed
 * catalog forward: it copies index.json and every year file from `--fallback` (default VEHICLE_CATALOG_FALLBACK_URL,
 * else the production site) and marks the index `carriedOver`. Only when that fails too does it write an index with
 * no years (the app then uses the live API for everything). Either way it prints a loud banner and exits 0.
 *
 * After the catalog is written it also refits the per-class fleet trends (src/engine/vehicleData/classTrends.ts, see
 * scripts/lib/classRefit.ts). A refit problem is logged and leaves the existing file alone; it never fails the build.
 * `--refit-only [--out <dir>]` (npm run catalog:refit) refits from an existing catalog directory without downloading.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  VEHICLE_CATALOG_VERSION,
  type VehicleCatalogIndex,
  isCatalogIndex,
  isCatalogYear,
} from '../src/shared/vehicleCatalog';
import { buildCatalog, parseCsv, unzipSingleFile, validateRows } from '../server/lib/vehicleCatalog';
import { type RefitRecord, readCatalogRecords, writeClassTrends } from './lib/classRefit';

const SOURCE_URL = 'https://www.fueleconomy.gov/feg/epadata/vehicles.csv.zip';
const USER_AGENT = 'ThrottleCoach/1.0 (fuel-economy coaching app)';
const TIMEOUT_MS = 60_000;
const TRIES = 3;
/** The live catalog of the production site: what this build carries forward when the EPA download fails. */
const DEFAULT_FALLBACK_URL = 'https://throttle-coach.pages.dev/vehicles/v1';
const FALLBACK_TIMEOUT_MS = 30_000;
/** The whole carry-over gives up after this, well inside the Pages build limit. */
const FALLBACK_DEADLINE_MS = 5 * 60_000;
const FALLBACK_CONCURRENCY = 6;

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

async function fetchJsonWithRetry(url: string, deadline: AbortSignal): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= TRIES && !deadline.aborted; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.any([AbortSignal.timeout(FALLBACK_TIMEOUT_MS), deadline]),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!(res.headers.get('content-type') ?? '').includes('json')) throw new Error('not JSON');
      return (await res.json()) as unknown;
    } catch (err) {
      lastError = err;
      if (attempt < TRIES) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw new Error(`${url}: ${deadline.aborted && !lastError ? 'carry-over time limit reached' : describe(lastError)}`);
}

/**
 * Copy the deployed catalog at `base` into `out` (already emptied). Year files that fail to download are left out of
 * the index. Returns the written index, or throws when the source has no usable catalog.
 */
async function carryOver(
  base: string,
  out: string,
  now: Date,
  reason: string,
): Promise<{ index: VehicleCatalogIndex; missing: number[] }> {
  const source = base.replace(/\/+$/, '');
  const deadline = AbortSignal.timeout(FALLBACK_DEADLINE_MS);
  const index = await fetchJsonWithRetry(`${source}/index.json`, deadline);
  if (!isCatalogIndex(index)) throw new Error('its index.json is not a catalog index');
  if (index.years.length === 0) throw new Error('its catalog is empty too');

  const kept = new Set<number>();
  const failed: string[] = [];
  const queue = [...index.years];
  const worker = async () => {
    for (let year = queue.shift(); year !== undefined; year = queue.shift()) {
      try {
        const file = await fetchJsonWithRetry(`${source}/${year}.json`, deadline);
        if (!isCatalogYear(file, year)) throw new Error('not a catalog year file');
        await writeFile(path.join(out, `${year}.json`), JSON.stringify(file), 'utf8');
        kept.add(year);
      } catch (err) {
        failed.push(`${year} (${describe(err)})`);
      }
    }
  };
  await Promise.all(Array.from({ length: FALLBACK_CONCURRENCY }, worker));
  if (kept.size === 0) throw new Error(`no year file could be copied: ${failed.join('; ')}`);
  if (failed.length > 0) console.log(`::warning::Vehicle catalog: left out years that failed to copy: ${failed.join('; ')}`);

  const carried: VehicleCatalogIndex = {
    ...index,
    years: index.years.filter((y) => kept.has(y)),
    // Keep the original record of where the data came from; an earlier carry-over is replaced by this one.
    carriedOver: { from: source, at: now.toISOString(), reason },
  };
  await writeFile(path.join(out, 'index.json'), JSON.stringify(carried), 'utf8');
  return { index: carried, missing: index.years.filter((y) => !kept.has(y)) };
}

/** Cloudflare Pages shows only the raw build log: make a degraded catalog impossible to miss in it. */
function banner(lines: string[]): void {
  const rule = '!'.repeat(100);
  console.log(['', rule, ...lines.map((l) => `!!  ${l}`), rule, ''].join('\n'));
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
    const fallbackUrl = arg('fallback') ?? (process.env.VEHICLE_CATALOG_FALLBACK_URL?.trim() || DEFAULT_FALLBACK_URL);

    if (fallbackUrl !== 'none') {
      try {
        await resetDir(out);
        const { index: carried, missing } = await carryOver(fallbackUrl, out, now, reason);
        banner([
          `VEHICLE CATALOG NOT REBUILT: ${reason}`,
          `Carried forward ${carried.years.length} model years from ${fallbackUrl}`,
          `(originally built ${carried.builtAt}${carried.sourceModified ? `, EPA data of ${carried.sourceModified}` : ''}).`,
          ...(missing.length > 0
            ? [`MISSING ${missing.length} year(s) that failed to copy: ${missing.join(', ')}. They stay missing until a full rebuild.`]
            : []),
          'Class trends were not refit. The next build that can reach fueleconomy.gov rebuilds it.',
        ]);
        return;
      } catch (carryErr) {
        console.log(`::warning::Vehicle catalog: could not carry over ${fallbackUrl}: ${describe(carryErr)}`);
      }
    }

    const empty: VehicleCatalogIndex = {
      v: VEHICLE_CATALOG_VERSION,
      builtAt: now.toISOString(),
      settledThrough: 0,
      years: [],
    };
    try {
      await resetDir(out);
      await writeFile(path.join(out, 'index.json'), JSON.stringify(empty), 'utf8');
    } catch (writeErr) {
      console.log(`::warning::Vehicle catalog: could not write the fallback index: ${describe(writeErr)}`);
    }
    banner([
      `VEHICLE CATALOG IS EMPTY IN THIS DEPLOY: ${reason}`,
      fallbackUrl === 'none' ? 'Carrying the deployed catalog forward was turned off.' : `No usable catalog at ${fallbackUrl} either.`,
      'Every vehicle menu now depends on the live fueleconomy.gov API. Re-run the deploy once it is reachable.',
    ]);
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
