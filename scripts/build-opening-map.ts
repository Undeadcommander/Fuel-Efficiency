/**
 * Draws the picture of the opening map that index.html shows until the real one has loaded (src/bootMap.ts): the US from
 * open data, light and dark, in five crops. Run by hand; the pictures in src/opening-map/ are committed.
 *
 *   npx tsx scripts/build-opening-map.ts [--data <dir with the downloaded sources>]
 *
 * Sources, all free to use without asking: Natural Earth (public domain) and the elevation tiles the map's hills are
 * shaded from. Never TomTom's map: its terms (11.4) forbid keeping copies. `sharp` comes with wrangler.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp, { type OverlayOptions } from 'sharp';
import { reliefExaggeration, shadeRelief, tilePixelM } from '../src/features/map/relief';
import { decodeScanlines, inflateStream, parsePng } from '../src/shared/terrariumPng';

const at = process.argv.indexOf('--data');
const DATA = at > 0 ? process.argv[at + 1]! : path.join(tmpdir(), 'opening-map');
const OUT = path.resolve('src/opening-map');
const VECTORS = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson';
const COVER = 'https://naciscdn.org/naturalearth/50m/raster/NE1_50M_SR_W.zip';
const TERRAIN = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';

/** The whole world at zoom 4, px: the pictures are drawn at that zoom, the opening map's on a desktop. */
const WORLD = 4096;
/** What is drawn, in those pixels; the crops are parts of it. App.css knows their corners and sizes. */
const ALL = { x: -400, y: 130, w: 2700, h: 2700 };
const CROPS = {
  phone: { x: 590, y: 980, w: 680, h: 1550 },
  tablet: { x: -400, y: 130, w: 1680, h: 2370 },
  desktop: { x: 200, y: 1090, w: 1460, h: 936 },
  tall: ALL,
  wide: { x: -400, y: 830, w: 2700, h: 1460 },
};

type Rgb = [number, number, number];
const THEMES: Record<'light' | 'dark', { water: Rgb; dry: Rgb; green: Rgb; river: string; state: string; border: string }> = {
  light: { water: [178, 212, 233], dry: [246, 241, 224], green: [217, 231, 203], river: '#b7d5e7', state: '#d0cdbf', border: '#8f8f8f' },
  dark: { water: [54, 73, 98], dry: [46, 54, 63], green: [46, 54, 63], river: '#3a4960', state: '#46505a', border: '#7d858d' },
};

const mx = (lng: number) => ((lng + 180) / 360) * WORLD - ALL.x;
const my = (lat: number) => {
  const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * WORLD - ALL.y;
};

interface Feature {
  properties: Record<string, unknown>;
  geometry: { type: string; coordinates: unknown } | null;
}

async function vectors(name: string): Promise<Feature[]> {
  const file = path.join(DATA, `${name}.json`);
  if (!existsSync(file)) {
    const res = await fetch(`${VECTORS}/${name}.geojson`);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
  }
  return (JSON.parse(await readFile(file, 'utf8')) as { features: Feature[] }).features;
}

/** SVG path of the lines or rings, also those of the next world over (the view crosses the 180th meridian). */
function shape(features: Feature[], closed: boolean): string {
  let d = '';
  const line = (pts: number[][]) => {
    for (const shift of [-WORLD, 0]) {
      const xy = pts.map(([lng, lat]) => [mx(lng!) + shift, my(lat!)] as const);
      if (xy.every(([x]) => x < -20) || xy.every(([x]) => x > ALL.w + 20) || xy.every(([, y]) => y < -20) || xy.every(([, y]) => y > ALL.h + 20)) continue;
      d += `M${xy.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}${closed ? 'Z' : ''}`;
    }
  };
  const walk = (c: unknown): void => {
    const list = c as unknown[][];
    if (typeof list[0]?.[0] === 'number') line(list as number[][]);
    else for (const inner of list) walk(inner);
  };
  for (const f of features) if (f.geometry) walk(f.geometry.coordinates);
  return d;
}

const svg = (body: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${ALL.w}" height="${ALL.h}">${body}</svg>`);

/** 0 (dry) to 1 (green) for each pixel, from Natural Earth's land cover picture. */
async function greenery(): Promise<Float32Array> {
  const tif = path.join(DATA, 'NE1_50M_SR_W', 'NE1_50M_SR_W.tif');
  if (!existsSync(tif)) {
    const zip = path.join(DATA, 'NE1_50M_SR_W.zip');
    const res = await fetch(COVER);
    if (!res.ok) throw new Error(`Land cover: HTTP ${res.status}`);
    await writeFile(zip, Buffer.from(await res.arrayBuffer()));
    execFileSync('tar', ['-xf', path.basename(zip)], { cwd: DATA }); // Windows' and macOS' tar read zip files
  }
  const { data, info } = await sharp(tif, { limitInputPixels: false }).removeAlpha().blur(1.5).raw().toBuffer({ resolveWithObject: true });
  const out = new Float32Array(ALL.w * ALL.h);
  for (let y = 0; y < ALL.h; y++) {
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + ALL.y + 0.5)) / WORLD))) * 180) / Math.PI;
    const row = Math.min(info.height - 1, Math.floor(((90 - lat) / 180) * info.height));
    for (let x = 0; x < ALL.w; x++) {
      const turn = (((x + ALL.x + 0.5) / WORLD) % 1 + 1) % 1;
      const i = (row * info.width + Math.floor(turn * info.width)) * info.channels;
      const t = Math.max(0, Math.min(1, (data[i + 1]! - data[i]! + 5) / 20));
      out[y * ALL.w + x] = t * t * (3 - 2 * t);
    }
  }
  return out;
}

/** The hills as the app shades them at zoom 4: from the elevation tiles of zoom 3, twice their size. */
async function relief(dark: boolean): Promise<OverlayOptions[]> {
  const z = 3;
  const size = WORLD / 2 ** z;
  const jobs: Array<Promise<OverlayOptions>> = [];
  const [x0, y0] = [Math.floor(ALL.x / size), Math.floor(ALL.y / size)];
  for (let x = x0; x * size < ALL.x + ALL.w; x++) {
    for (let y = y0; y * size < ALL.y + ALL.h; y++) {
      jobs.push(
        (async () => {
          const res = await fetch(`${TERRAIN}/${z}/${(x + 2 ** z) % 2 ** z}/${y}.png`);
          if (!res.ok) throw new Error(`Elevation: HTTP ${res.status}`);
          const png = parsePng(new Uint8Array(await res.arrayBuffer()));
          const tile = decodeScanlines(png, await inflateStream(png.idat));
          const pixels = shadeRelief(tile, tilePixelM(z, y, tile.width), reliefExaggeration(z), dark);
          const input = await sharp(Buffer.from(pixels.buffer), { raw: { width: tile.width, height: tile.height, channels: 4 } }).resize(size, size, { kernel: 'cubic' }).png().toBuffer();
          return { input, left: (x - x0) * size, top: (y - y0) * size };
        })(),
      );
    }
  }
  const tiles = await Promise.all(jobs);
  const w = Math.max(...tiles.map((t) => t.left!)) + size;
  const h = Math.max(...tiles.map((t) => t.top!)) + size;
  const sheet = await sharp({ create: { width: w, height: h, channels: 4, background: '#0000' } }).composite(tiles).png().toBuffer();
  const input = await sharp(sheet).extract({ left: ALL.x - x0 * size, top: ALL.y - y0 * size, width: ALL.w, height: ALL.h }).png().toBuffer();
  return [{ input, left: 0, top: 0 }];
}

await mkdir(DATA, { recursive: true });
await mkdir(OUT, { recursive: true });
const [land, lakes, rivers, states, borders, green] = await Promise.all([
  vectors('ne_50m_land'),
  vectors('ne_50m_lakes'),
  vectors('ne_50m_rivers_lake_centerlines'),
  vectors('ne_50m_admin_1_states_provinces_lines'),
  vectors('ne_50m_admin_0_boundary_lines_land'),
  greenery(),
]);
const mask = await sharp(svg(`<rect width="100%" height="100%"/><path d="${shape(land, true)}" fill="#fff" fill-rule="evenodd"/><path d="${shape(lakes, true)}" fill="#000" fill-rule="evenodd"/>`))
  .extractChannel(0)
  .raw()
  .toBuffer();

for (const [theme, c] of Object.entries(THEMES)) {
  const px = Buffer.alloc(ALL.w * ALL.h * 3);
  for (let i = 0; i < ALL.w * ALL.h; i++) {
    const on = mask[i]! / 255;
    for (let k = 0; k < 3; k++) px[i * 3 + k] = Math.round(c.water[k]! * (1 - on) + (c.dry[k]! + (c.green[k]! - c.dry[k]!) * green[i]!) * on);
  }
  const line = (f: Feature[], color: string, width: number) => `<path d="${shape(f, false)}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round"/>`;
  const lines = svg(line(rivers, c.river, 0.7) + line(states, c.state, 0.8) + line(borders, c.border, 1));
  const picture = await sharp(px, { raw: { width: ALL.w, height: ALL.h, channels: 3 } })
    .composite([{ input: lines, left: 0, top: 0 }, ...(await relief(theme === 'dark'))])
    .png()
    .toBuffer();
  for (const [name, crop] of Object.entries(CROPS)) {
    const file = path.join(OUT, `${name}-${theme}.webp`);
    const { size } = await sharp(picture)
      .extract({ left: crop.x - ALL.x, top: crop.y - ALL.y, width: crop.w, height: crop.h })
      .webp({ quality: crop.w * crop.h > 2e6 ? 50 : 60, effort: 6 })
      .toFile(file);
    console.log(`${path.basename(file)} ${crop.w}x${crop.h} ${(size / 1000).toFixed(1)} kB`);
  }
}
