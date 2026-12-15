/**
 * Builds the road tiles (src/shared/roadTiles.ts) from OpenStreetMap extracts. Offline, run by hand when the data
 * should be refreshed (a few times a year is plenty); the result is published as a GitHub Release asset that the
 * Pages build downloads with `npm run road-tiles` (scripts/fetch-road-tiles.ts).
 *
 *   1. Download US state extracts (.osm.pbf) from https://download.geofabrik.de/north-america/us.html
 *   2. npx tsx scripts/build-road-tiles.ts extract <state.osm.pbf ...> --work <dir>
 *        Per extract: curvy stretches and scenic stops → <dir>/<name>.json (skips extracts already done)
 *   3. npx tsx scripts/build-road-tiles.ts tiles --work <dir> --out <dir>
 *        Merges every extract (roads crossing a state line are kept once) → <out>/v1/<key>.json tiles and
 *        <out>/road-tiles-v1.tsv.gz (all tiles in one file: "<key>\t<json>" lines) for the release.
 *   4. gh release create road-tiles-v1 <out>/road-tiles-v1.tsv.gz (or `gh release upload --clobber` to refresh)
 *
 * Data © OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright). The tiles are a derived
 * database under the same license.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { encodeRoadTile } from '../src/shared/roadTiles';
import { extract, mergeExtracts, type ExtractResult } from './lib/roadTiles/build';

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function main(argv: string[]): void {
  const [cmd, ...args] = argv;
  const work = argValue(args, '--work');
  if (cmd === 'extract' && work) {
    fs.mkdirSync(work, { recursive: true });
    const files = args.filter((a, i) => a.endsWith('.pbf') && args[i - 1] !== '--work');
    for (const f of files) {
      const out = path.join(work, `${path.basename(f).replace(/\.osm\.pbf$/, '')}.json`);
      if (fs.existsSync(out)) {
        console.log(`  ${path.basename(f)}: already extracted`);
        continue;
      }
      const r = extract(f);
      fs.writeFileSync(`${out}.tmp`, JSON.stringify(r));
      fs.renameSync(`${out}.tmp`, out);
    }
    return;
  }
  const outDir = argValue(args, '--out');
  if (cmd === 'tiles' && work && outDir) {
    const results = fs
      .readdirSync(work)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(work, f), 'utf8')) as ExtractResult);
    const tiles = mergeExtracts(results);
    const dir = path.join(outDir, 'v1');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    let stretches = 0;
    let scenic = 0;
    for (const [key, t] of [...tiles].sort((a, b) => a[0].localeCompare(b[0]))) {
      const json = JSON.stringify(encodeRoadTile(t));
      fs.writeFileSync(path.join(dir, `${key}.json`), json);
      lines.push(`${key}\t${json}`);
      stretches += t.stretches.length;
      scenic += t.scenic.length;
    }
    const bundle = path.join(outDir, 'road-tiles-v1.tsv.gz');
    fs.writeFileSync(bundle, zlib.gzipSync(lines.join('\n') + '\n', { level: 9 }));
    console.log(
      `${tiles.size} tiles, ${stretches} stretches, ${scenic} scenic stops from ${results.length} extracts → ${dir}, ${bundle} (${(fs.statSync(bundle).size / 1e6).toFixed(1)} MB)`,
    );
    return;
  }
  console.error('Usage:\n  tsx scripts/build-road-tiles.ts extract <file.osm.pbf ...> --work <dir>\n  tsx scripts/build-road-tiles.ts tiles --work <dir> --out <dir>');
  process.exit(1);
}

main(process.argv.slice(2));
