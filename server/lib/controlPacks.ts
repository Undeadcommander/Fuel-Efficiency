/**
 * Our own copy of the US stop signs and traffic lights, as static files: `<latIdx>_<lngIdx>.bin`, one per 0.5° cell,
 * each holding the gzipped 0.1° tiles that controlTiles.ts reads. Built offline by scripts/build-control-tiles.ts and
 * published with the frontend (`/control-tiles/v1/`), so plans do not depend on the public Overpass servers.
 *
 * Packed because one file per 0.1° tile would pass Cloudflare Pages' file limit; the tiles inside stay separately
 * compressed so a short trip through a big city only unpacks the few it needs.
 *
 * Layout: "TCCP1\n", header length (uint32, little endian), JSON header { tiles: { "<0.1° key>": [offset, length] } }
 * with offsets from the end of the header, then the gzipped tiles.
 */
import { keepAlive } from './keepAlive';
import type { ControlsTileReader } from './controlTiles';
import { SharedInflight, TtlLru } from './routingShared';

export const CONTROL_PACKS_VERSION = 1;
/** 0.1° tiles along each side of a pack. */
export const TILES_PER_PACK_SIDE = 5;

const MAGIC = 'TCCP1\n';
const PREFIX_BYTES = MAGIC.length + 4;
const TILE_KEY_RE = /(-?\d+)_(-?\d+)\.json\.gz$/;
const PACK_LOAD_TIMEOUT_MS = 20_000;
const PACK_CACHE_MAX_ENTRIES = 48;
const PACK_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const PACK_CACHE_TTL_MS = 24 * 3600 * 1000;
/** How long a pack that is not there is not asked for again (a deploy may bring it). */
const MISSING_PACK_TTL_MS = 5 * 60 * 1000;
/** A tile a pack does not list was surveyed and has no stop signs or lights: known empty, not missing. */
const EMPTY_TILE = new TextEncoder().encode('{"nodes":[],"ways":[]}');

interface Pack {
  bytes: Uint8Array;
  body: number;
  tiles: Record<string, [number, number]>;
}

/** The pack that holds 0.1° tile (latIdx, lngIdx). */
export function packKeyForTile(latIdx: number, lngIdx: number): string {
  return `${Math.floor(latIdx / TILES_PER_PACK_SIDE)}_${Math.floor(lngIdx / TILES_PER_PACK_SIDE)}`;
}

export function encodePack(tiles: ReadonlyArray<readonly [key: string, gz: Uint8Array]>): Uint8Array {
  const index: Record<string, [number, number]> = {};
  let at = 0;
  for (const [key, gz] of tiles) {
    index[key] = [at, gz.byteLength];
    at += gz.byteLength;
  }
  const header = new TextEncoder().encode(JSON.stringify({ tiles: index }));
  const out = new Uint8Array(PREFIX_BYTES + header.byteLength + at);
  out.set(new TextEncoder().encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(MAGIC.length, header.byteLength, true);
  out.set(header, PREFIX_BYTES);
  let pos = PREFIX_BYTES + header.byteLength;
  for (const [, gz] of tiles) {
    out.set(gz, pos);
    pos += gz.byteLength;
  }
  return out;
}

/** Undefined for anything that is not a pack (e.g. the page a static host answers for a file it does not have). */
export function decodePack(bytes: Uint8Array): Pack | undefined {
  if (bytes.byteLength < PREFIX_BYTES) return undefined;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC.charCodeAt(i)) return undefined;
  const headerLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(MAGIC.length, true);
  const body = PREFIX_BYTES + headerLen;
  if (body > bytes.byteLength) return undefined;
  try {
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(PREFIX_BYTES, body))) as { tiles?: unknown };
    if (!header.tiles || typeof header.tiles !== 'object') return undefined;
    return { bytes, body, tiles: header.tiles as Pack['tiles'] };
  } catch {
    return undefined;
  }
}

/** A tile reader over packs; `load` returns a pack file's bytes, or null when there is no such file. */
export function packTileReader(load: (packKey: string, signal: AbortSignal) => Promise<Uint8Array | null>): ControlsTileReader {
  const packs = new TtlLru<Pack>(PACK_CACHE_MAX_ENTRIES, PACK_CACHE_TTL_MS, PACK_CACHE_MAX_BYTES, (p) => p.bytes.byteLength);
  const missing = new TtlLru<true>(512, MISSING_PACK_TTL_MS);
  const loading = new SharedInflight<Pack | undefined>();
  return {
    async getTile(key) {
      const m = TILE_KEY_RE.exec(key);
      if (!m) return null;
      const packKey = packKeyForTile(Number(m[1]), Number(m[2]));
      let pack = packs.get(packKey);
      if (!pack) {
        if (missing.has(packKey)) return null;
        // Not tied to the request: when that gives up waiting, the download still finishes for the next one.
        const work = loading.run(packKey, AbortSignal.timeout(PACK_LOAD_TIMEOUT_MS), async (shared) => {
          const bytes = await load(packKey, shared);
          const decoded = bytes ? decodePack(bytes) : undefined;
          if (decoded) packs.set(packKey, decoded);
          else missing.set(packKey, true);
          return decoded;
        });
        keepAlive(work.catch(() => undefined));
        pack = await work;
      }
      if (!pack) return null;
      const entry = pack.tiles[`${m[1]}_${m[2]}`];
      if (entry === undefined) return EMPTY_TILE;
      if (!Array.isArray(entry)) return null;
      const [offset, length] = entry;
      const start = pack.body + offset;
      if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0 || start + length > pack.bytes.byteLength) return null;
      return pack.bytes.slice(start, start + length);
    },
  };
}

/** Reads the packs the frontend deploy publishes, e.g. https://throttle-coach.pages.dev/control-tiles/v1. */
export function httpPackTileReader(baseUrl: string, fetchImpl: typeof fetch = (input, init) => fetch(input, init)): ControlsTileReader {
  const base = baseUrl.replace(/\/+$/, '');
  return packTileReader(async (packKey, signal) => {
    const res = await fetchImpl(`${base}/${packKey}.bin`, { signal });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 404) return null;
      throw new Error(`control tiles: HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  });
}
