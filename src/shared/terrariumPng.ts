/**
 * Zero-dependency decoder for Terrarium elevation tiles (256x256 PNGs; elevation in meters is
 * `(R * 256 + G + B / 256) - 32768`), shared by the server (route elevation) and the map (relief shading).
 *
 * The map decodes the bytes itself instead of reading pixels back from a canvas: browsers with fingerprinting
 * protection (Brave, Firefox) alter canvas readback, and one step in the red channel is a 256 m spike.
 */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Bias applied before storing decimeters in `Uint16Array` (covers -500.0 m to +6,053.5 m). */
export const TERRARIUM_ELEV_OFFSET_M = 500;

export interface DecodedTerrariumTile {
  width: number;
  height: number;
  /** Biased elevation in decimeters: `Math.round((elevM + TERRARIUM_ELEV_OFFSET_M) * 10)`, clamped `0..65535`. */
  elevDm: Uint16Array;
}

export interface ParsedPng {
  width: number;
  height: number;
  bpp: 3 | 4;
  idat: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Reads the header and the compressed pixel data of an 8-bit RGB(A) PNG. */
export function parsePng(bytes: Uint8Array): ParsedPng {
  if (bytes.length < 33) throw new Error('Invalid PNG: too short');
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('Invalid PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bpp: 3 | 4 | 0 = 0;
  let sawIhdr = false;
  const idatChunks: Uint8Array[] = [];
  let totalIdatBytes = 0;

  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset, false);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) throw new Error('Invalid PNG: truncated chunk');
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);

    if (type === 'IHDR') {
      if (sawIhdr || len !== 13) throw new Error('Invalid PNG: malformed IHDR');
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (!width || !height || width > 4096 || height > 4096) throw new Error('Unsupported PNG dimensions');
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || compression !== 0 || filter !== 0 || interlace !== 0) {
        throw new Error(`Unsupported PNG format: depth=${bitDepth} color=${colorType} interlace=${interlace}`);
      }
      bpp = colorType === 6 ? 4 : 3;
      sawIhdr = true;
    } else if (type === 'IDAT') {
      if (!sawIhdr) throw new Error('Invalid PNG: IDAT before IHDR');
      const chunk = bytes.subarray(dataStart, dataEnd);
      idatChunks.push(chunk);
      totalIdatBytes += chunk.length;
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !bpp || !idatChunks.length) throw new Error('Invalid PNG: missing IHDR or IDAT');
  const idat = new Uint8Array(totalIdatBytes);
  let pos = 0;
  for (const c of idatChunks) {
    idat.set(c, pos);
    pos += c.length;
  }
  return { width, height, bpp, idat };
}

/** Undoes the PNG row filters and turns the colors into elevations. */
export function decodeScanlines({ width, height, bpp }: ParsedPng, raw: Uint8Array): DecodedTerrariumTile {
  const stride = width * bpp;
  const expected = height * (1 + stride);
  if (raw.length < expected) throw new Error('Invalid PNG: truncated image data');

  let prev = new Uint8Array(stride);
  let curr = new Uint8Array(stride);
  const elevDm = new Uint16Array(width * height);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filterType = raw[rowStart];
    for (let x = 0; x < stride; x++) {
      const sample = raw[rowStart + 1 + x];
      const a = x >= bpp ? curr[x - bpp] : 0;
      const b = y > 0 ? prev[x] : 0;
      const c = x >= bpp && y > 0 ? prev[x - bpp] : 0;
      switch (filterType) {
        case 0:
          curr[x] = sample;
          break;
        case 1:
          curr[x] = (sample + a) & 0xff;
          break;
        case 2:
          curr[x] = (sample + b) & 0xff;
          break;
        case 3:
          curr[x] = (sample + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          curr[x] = (sample + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG scanline filter: ${filterType}`);
      }
    }
    const rowOffset = y * width;
    for (let px = 0; px < width; px++) {
      const base = px * bpp;
      const elevM = curr[base] * 256 + curr[base + 1] + curr[base + 2] / 256 - 32768;
      const dm = Math.round((elevM + TERRARIUM_ELEV_OFFSET_M) * 10);
      elevDm[rowOffset + px] = dm < 0 ? 0 : dm > 65535 ? 65535 : dm;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return { width, height, elevDm };
}

/** Inflates zlib data with the platform's DecompressionStream (browsers, Workers, Node 18+). */
export async function inflateStream(idat: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(idat.byteLength);
  copy.set(idat);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
