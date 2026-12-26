/**
 * Builds our own copy of the US stop signs and traffic lights (server/lib/controlPacks.ts) from OpenStreetMap extracts.
 * Offline, run by hand when the data should be refreshed (a few times a year is plenty); the result is published as a
 * GitHub Release asset that the Pages build unpacks (scripts/fetch-control-tiles.ts), and the API reads it from there.
 *
 *   1. Download every US state extract (.osm.pbf) from https://download.geofabrik.de/north-america/us.html
 *   2. npx tsx scripts/build-control-tiles.ts extract <state.osm.pbf ...> --work <dir>
 *        Per extract → <dir>/<name>/<0.5° cell>.json (skips extracts already done). Large states need memory:
 *        NODE_OPTIONS=--max-old-space-size=8192
 *   3. npx tsx scripts/build-control-tiles.ts packs --work <dir> --out <dir> [--complete]
 *        Merges the extracts → <out>/v1/<cell>.bin and <out>/control-tiles-v1.bin.gz (all of them, for the release).
 *        --complete: every state is in, so cells inside the US without any control are written as known empty.
 *   4. Upload it to the release `control-tiles-v1` under a new dated name (keep the old files) and set that name and its
 *      SHA-256 in fetch-control-tiles.ts. Puerto Rico's extract is part of the set.
 *
 * Data © OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright). The files are a derived
 * database under the same license.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { encodePack, packKeyForTile } from '../server/lib/controlPacks';
import { compactTile } from '../server/lib/controlTileCodec';
import { isInUnitedStates } from '../src/shared/usBoundary';
import { bundlePacks } from './lib/controlTiles/bundle';
import { extractControlTiles, mergeControlTiles } from './lib/controlTiles/extract';
import type { ControlTile } from './lib/controlTiles/tiles';

type CellFile = Record<string, ControlTile>;

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function runExtract(files: string[], work: string): void {
  for (const f of files) {
    const dir = path.join(work, path.basename(f).replace(/\.osm\.pbf$/, ''));
    if (fs.existsSync(dir)) {
      console.log(`  ${path.basename(f)}: already extracted`);
      continue;
    }
    const cells = new Map<string, CellFile>();
    for (const [key, tile] of extractControlTiles(f)) {
      const [lat, lng] = key.split('_').map(Number);
      const cell = packKeyForTile(lat!, lng!);
      let c = cells.get(cell);
      if (!c) cells.set(cell, (c = {}));
      c[key] = tile;
    }
    const tmp = `${dir}.tmp`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const [cell, c] of cells) fs.writeFileSync(path.join(tmp, `${cell}.json`), JSON.stringify(c));
    fs.renameSync(tmp, dir);
  }
}

/** Every 0.5° cell with some US land in it (sampled on a 0.1° grid). */
function usCells(): Set<string> {
  const out = new Set<string>();
  const areas = [
    [24, 50, -125, -66],
    [51, 72, -180, -129],
    [18, 23, -161, -154],
    [17, 19, -68, -65],
  ] as const;
  for (const [s, n, w, e] of areas) {
    for (let la = s * 10; la < n * 10; la++) {
      for (let lo = w * 10; lo < e * 10; lo++) {
        const cell = packKeyForTile(la, lo);
        if (!out.has(cell) && isInUnitedStates({ lat: (la + 0.5) / 10, lng: (lo + 0.5) / 10 })) out.add(cell);
      }
    }
  }
  return out;
}

function runPacks(work: string, outDir: string, complete: boolean): void {
  const states = fs.readdirSync(work, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.endsWith('.tmp'));
  const sources = new Map<string, string[]>();
  for (const s of states) {
    for (const f of fs.readdirSync(path.join(work, s.name))) {
      const cell = f.replace(/\.json$/, '');
      sources.set(cell, [...(sources.get(cell) ?? []), path.join(work, s.name, f)]);
    }
  }
  if (complete) for (const cell of usCells()) if (!sources.has(cell)) sources.set(cell, []);

  const dir = path.join(outDir, 'v1');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const packs: Array<[string, Uint8Array]> = [];
  let tiles = 0;
  let controls = 0;
  let largest = 0;
  for (const cell of [...sources.keys()].sort()) {
    const parts = sources.get(cell)!.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')) as CellFile);
    const keys = [...new Set(parts.flatMap((p) => Object.keys(p)))].sort();
    const pack = encodePack(
      keys.map((key) => {
        const tile = mergeControlTiles(parts.flatMap((p) => (p[key] ? [p[key]] : [])));
        tiles++;
        controls += tile.nodes.length;
        return [key, zlib.gzipSync(JSON.stringify(compactTile(tile)), { level: 9 })] as const;
      }),
    );
    largest = Math.max(largest, pack.byteLength);
    fs.writeFileSync(path.join(dir, `${cell}.bin`), pack);
    packs.push([cell, pack]);
  }
  const bundle = bundlePacks(packs);
  const file = path.join(outDir, 'control-tiles-v1.bin.gz');
  fs.writeFileSync(file, bundle);
  console.log(
    `${packs.length} files (${tiles} tiles, ${controls} stop signs and lights, largest ${(largest / 1e6).toFixed(2)} MB) from ${states.length} extracts\n` +
      `${file}: ${(bundle.byteLength / 1e6).toFixed(1)} MB, SHA-256 ${createHash('sha256').update(bundle).digest('hex')}`,
  );
}

function main(argv: string[]): void {
  const [cmd, ...args] = argv;
  const work = argValue(args, '--work');
  const out = argValue(args, '--out');
  if (cmd === 'extract' && work) return runExtract(args.filter((a) => a.endsWith('.pbf')), work);
  if (cmd === 'packs' && work && out) return runPacks(work, out, args.includes('--complete'));
  console.error('Usage:\n  tsx scripts/build-control-tiles.ts extract <file.osm.pbf ...> --work <dir>\n  tsx scripts/build-control-tiles.ts packs --work <dir> --out <dir> [--complete]');
  process.exit(1);
}

main(process.argv.slice(2));
