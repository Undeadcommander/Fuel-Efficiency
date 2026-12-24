/**
 * Relief shading: turns an elevation tile into a see-through picture of light and shadow, lit from the northwest
 * like a printed map. Flat land and water stay fully clear, so the basemap shows through unchanged there.
 */
import { decodeScanlines, inflateStream, parsePng, TERRARIUM_ELEV_OFFSET_M, type DecodedTerrariumTile } from '../../shared/terrariumPng';

/** Light from the northwest, about 37 degrees above the horizon (x east, y south, z up). */
const LIGHT = normalize(-0.55, -0.6, 0.62);

interface ReliefTone {
  shadow: readonly [number, number, number];
  light: readonly [number, number, number];
  /** How fast each side gets opaque, and the most it can cover. Both stay low: place names are part of the basemap picture. */
  shadowGain: number;
  shadowMax: number;
  lightGain: number;
  lightMax: number;
}

const DAY: ReliefTone = { shadow: [38, 62, 48], light: [255, 255, 250], shadowGain: 0.6, shadowMax: 0.4, lightGain: 0.3, lightMax: 0.14 };
const NIGHT: ReliefTone = { shadow: [0, 4, 6], light: [190, 222, 208], shadowGain: 0.7, shadowMax: 0.46, lightGain: 0.26, lightMax: 0.13 };

function normalize(x: number, y: number, z: number): [number, number, number] {
  const n = Math.hypot(x, y, z);
  return [x / n, y / n, z / n];
}

/** Rises with the slope and levels off gently at `max`, so steep hillsides keep their shape instead of one flat tone. */
const ease = (amount: number, gain: number, max: number) => max * (1 - Math.exp((-amount * gain) / max));

/** Ground size (m) of one pixel at the middle of a tile. */
export function tilePixelM(z: number, y: number, size = 256): number {
  const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / 2 ** z)));
  return (40_075_016.7 * Math.cos(lat)) / (size * 2 ** z);
}

/** Zoomed-out tiles average the slopes away, so hills are exaggerated more the further out the map is. */
export function reliefExaggeration(z: number): number {
  return 1.25 * 1.3 ** Math.max(0, 12 - z);
}

/** RGBA pixels (same size as the tile) to lay over the basemap. */
export function shadeRelief(tile: DecodedTerrariumTile, pixelM: number, exaggeration: number, dark: boolean): Uint8ClampedArray<ArrayBuffer> {
  const { width: w, height: h, elevDm } = tile;
  const tone = dark ? NIGHT : DAY;
  const out = new Uint8ClampedArray(w * h * 4);
  // The sea floor is in the data too: everything below sea level counts as flat.
  const sea = TERRARIUM_ELEV_OFFSET_M * 10;
  const at = (x: number, y: number) => Math.max(sea, elevDm[y * w + x]);
  const k = exaggeration / (10 * pixelM); // decimeters per pixel -> slope
  for (let y = 0; y < h; y++) {
    const up = Math.max(0, y - 1);
    const down = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const left = Math.max(0, x - 1);
      const right = Math.min(w - 1, x + 1);
      const dx = ((at(right, y) - at(left, y)) / (right - left)) * k;
      const dy = ((at(x, down) - at(x, up)) / (down - up)) * k;
      if (dx === 0 && dy === 0) continue;
      // 1 on flat ground, more on slopes facing the light, less on slopes facing away.
      const lit = (-dx * LIGHT[0] - dy * LIGHT[1] + LIGHT[2]) / Math.sqrt(dx * dx + dy * dy + 1) / LIGHT[2] - 1;
      const color = lit < 0 ? tone.shadow : tone.light;
      const alpha = lit < 0 ? ease(-lit, tone.shadowGain, tone.shadowMax) : ease(lit, tone.lightGain, tone.lightMax);
      const i = (y * w + x) * 4;
      out[i] = color[0];
      out[i + 1] = color[1];
      out[i + 2] = color[2];
      out[i + 3] = alpha * 255;
    }
  }
  return out;
}

export interface ReliefRequest {
  url: string;
  z: number;
  y: number;
  dark: boolean;
}
export interface ReliefPicture {
  width: number;
  height: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
}

/** Downloads one elevation tile and shades it. */
export async function fetchRelief({ url, z, y, dark }: ReliefRequest, signal: AbortSignal): Promise<ReliefPicture> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Terrain tile: HTTP ${res.status}`);
  const png = parsePng(new Uint8Array(await res.arrayBuffer()));
  const raw = await inflateStream(png.idat);
  // Moved away while it downloaded: skip the slow part.
  signal.throwIfAborted();
  const tile = decodeScanlines(png, raw);
  return { width: tile.width, height: tile.height, pixels: shadeRelief(tile, tilePixelM(z, y, tile.width), reliefExaggeration(z), dark) };
}
