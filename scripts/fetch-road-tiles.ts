/**
 * Deploy-time build step: downloads the prebuilt road-tiles bundle (`road-tiles-v1.tsv.gz`) from GitHub Releases
 * and unpacks it into `public/road-tiles/v1/<key>.json` for static hosting on Cloudflare Pages.
 *
 *   tsx scripts/fetch-road-tiles.ts [--input <road-tiles-v1.tsv.gz>] [--out <dir>] [--url <release asset URL>]
 *
 * Like scripts/build-vehicle-catalog.ts, this step never fails the build: if the release asset is unavailable or the
 * network fails, it logs a warning and exits 0 (areas without tiles simply use standard discovery).
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROAD_TILES_VERSION } from '../src/shared/roadTiles';

const DEFAULT_URL = `https://github.com/Undeadcommander/Fuel-Efficiency/releases/download/road-tiles-v${ROAD_TILES_VERSION}/road-tiles-v${ROAD_TILES_VERSION}.tsv.gz`;
/** Pinned SHA-256 of the published road-tiles-v1.tsv.gz release asset (checked when using DEFAULT_URL). */
const DEFAULT_SHA256 = '6e9bd4cb5b724c81eb0783f59bea1b406ba6ff6e24e5398c7fd4b9201bb65ac4';
const USER_AGENT = 'ThrottleCoach/1.0 (spirited-drives road tiles)';
const TIMEOUT_MS = 120_000;
const TRIES = 3;
/** Safety cap on uncompressed TSV bundle size (guards against zip-bomb responses). */
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const TILE_KEY_RE = /^-?\d+_-?\d+$/;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? ` (${err.cause.message})` : '';
    return `${err.message}${cause}`;
  }
  return String(err);
}

async function download(url: string): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      lastError = err;
      console.error(`Road tiles download attempt ${attempt}/${TRIES} failed: ${describe(err)}`);
      if (attempt < TRIES) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw new Error(`download failed after ${TRIES} tries: ${describe(lastError)}`);
}

async function unpackBundle(gz: Uint8Array, outDir: string): Promise<number> {
  const text = zlib.gunzipSync(gz, { maxOutputLength: MAX_UNCOMPRESSED_BYTES }).toString('utf8');
  await mkdir(outDir, { recursive: true });
  for (const name of await readdir(outDir)) {
    if (name.endsWith('.json')) await rm(path.join(outDir, name), { force: true });
  }
  let count = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const key = line.slice(0, tab);
    const json = line.slice(tab + 1);
    if (!TILE_KEY_RE.test(key) || !json.startsWith('{')) continue;
    await writeFile(path.join(outDir, `${key}.json`), json, 'utf8');
    count++;
  }
  return count;
}

async function main(): Promise<void> {
  const out = path.resolve(arg('out') ?? `public/road-tiles/v${ROAD_TILES_VERSION}`);
  if (process.argv.includes('--if-cf-pages')) {
    if (process.env.CF_PAGES !== '1') return;
    try {
      const existing = await readdir(out);
      if (existing.some((f) => f.endsWith('.json'))) return;
    } catch {
      /* directory not unpacked yet: proceed to download */
    }
  }
  const input = arg('input');
  const customUrl = arg('url') ?? process.env.ROAD_TILES_URL;
  const url = customUrl ?? DEFAULT_URL;
  const expectedSha = (arg('sha256') ?? process.env.ROAD_TILES_SHA256 ?? (!input && !customUrl ? DEFAULT_SHA256 : undefined))
    ?.trim()
    .toLowerCase();
  try {
    const bytes = input ? new Uint8Array(await readFile(path.resolve(input))) : await download(url);
    if (expectedSha) {
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== expectedSha) throw new Error(`SHA-256 mismatch (expected ${expectedSha}, got ${actual})`);
    }
    const count = await unpackBundle(bytes, out);
    console.log(`Road tiles: unpacked ${count} tiles → ${out}`);
  } catch (err) {
    console.log(`::warning::Road tiles unavailable (${describe(err).replace(/\r?\n/g, ' ')}); discovery will fall back to standard search.`);
  }
}

void main();
