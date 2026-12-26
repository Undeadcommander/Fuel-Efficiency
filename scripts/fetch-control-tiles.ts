/**
 * Deploy-time build step: downloads our prebuilt stop signs and traffic lights (`control-tiles-v1.bin.gz`) from GitHub
 * Releases and unpacks them into `public/control-tiles/v1/<cell>.bin`, where the API reads them (CONTROL_TILES_URL).
 *
 *   tsx scripts/fetch-control-tiles.ts [--input <control-tiles-v1.bin.gz>] [--out <dir>] [--url <release asset URL>]
 *
 * Never fails the build: without the files, plans ask the public Overpass servers instead.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONTROL_PACKS_VERSION } from '../server/lib/controlPacks';
import { unbundlePacks } from './lib/controlTiles/bundle';

const NAME = `control-tiles-v${CONTROL_PACKS_VERSION}`;
/** A rebuild is uploaded under a new dated name, so the builds of older commits keep finding theirs. */
const DEFAULT_URL = `https://github.com/Undeadcommander/Fuel-Efficiency/releases/download/${NAME}/${NAME}-20261226.bin.gz`;
/** SHA-256 of the published release asset (checked when using DEFAULT_URL). */
const DEFAULT_SHA256 = '735f8f685b479df1e0d8ce6686c8ad47a9e9f1c552918c3ae228d102f16cde5e';
const TIMEOUT_MS = 300_000;
const TRIES = 3;
/** Guards against a zip bomb. */
const MAX_UNPACKED_BYTES = 1536 * 1024 * 1024;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const describe = (err: unknown) => (err instanceof Error ? `${err.message}${err.cause instanceof Error ? ` (${err.cause.message})` : ''}` : String(err));

async function download(url: string): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'ThrottleCoach/1.0 (control tiles)' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      lastError = err;
      console.error(`Control tiles download attempt ${attempt}/${TRIES} failed: ${describe(err)}`);
      if (attempt < TRIES) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw new Error(`download failed after ${TRIES} tries: ${describe(lastError)}`);
}

async function main(): Promise<void> {
  const out = path.resolve(arg('out') ?? `public/control-tiles/v${CONTROL_PACKS_VERSION}`);
  if (process.argv.includes('--if-cf-pages')) {
    if (process.env.CF_PAGES !== '1') return;
    const existing = await readdir(out).catch(() => [] as string[]);
    if (existing.some((f) => f.endsWith('.bin'))) return;
  }
  const input = arg('input');
  const customUrl = arg('url');
  try {
    const bytes = input ? new Uint8Array(await readFile(path.resolve(input))) : await download(customUrl ?? DEFAULT_URL);
    if (!input && !customUrl) {
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== DEFAULT_SHA256) throw new Error(`SHA-256 mismatch (expected ${DEFAULT_SHA256}, got ${actual})`);
    }
    const packs = unbundlePacks(bytes, MAX_UNPACKED_BYTES);
    await mkdir(out, { recursive: true });
    for (const name of await readdir(out)) if (name.endsWith('.bin')) await rm(path.join(out, name), { force: true });
    for (const [name, pack] of packs) await writeFile(path.join(out, `${name}.bin`), pack);
    console.log(`Control tiles: unpacked ${packs.length} files → ${out}`);
  } catch (err) {
    console.log(`::warning::Control tiles unavailable (${describe(err).replace(/\r?\n/g, ' ')}); stop signs and lights will come from Overpass.`);
  }
}

void main();
