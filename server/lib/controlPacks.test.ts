import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { bundlePacks, unbundlePacks } from '../../scripts/lib/controlTiles/bundle';
import { readControlsTiles, setControlsTileReader } from './controlTiles';
import { decodePack, encodePack, httpPackTileReader, packKeyForTile, packTileReader } from './controlPacks';

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array | ArrayBuffer | null) => (b ? new TextDecoder().decode(b) : null);
const key = (tile: string) => `controls/v1/${tile}.json.gz`;

describe('control packs', () => {
  it('puts tiles in 0.5° cells, also west and south of zero', () => {
    expect(packKeyForTile(397, -757)).toBe('79_-152');
    expect(packKeyForTile(395, -755)).toBe('79_-151');
    expect(packKeyForTile(-1, -1)).toBe('-1_-1');
  });

  it('gives back each tile, and an empty one where the survey found nothing', async () => {
    const load = vi.fn(async (pack: string) => (pack === '79_-152' ? encodePack([['397_-757', bytes('first')], ['398_-756', bytes('second')]]) : null));
    const reader = packTileReader(load);
    expect(text(await reader.getTile(key('398_-756')))).toBe('second');
    expect(text(await reader.getTile(key('397_-757')))).toBe('first');
    expect(JSON.parse(text(await reader.getTile(key('396_-756')))!)).toEqual({ nodes: [], ways: [] });
    expect(load).toHaveBeenCalledTimes(1);
    // No file for the area at all is unknown, not empty.
    expect(await reader.getTile(key('300_-900'))).toBeNull();
  });

  it('asks for a missing pack once, then again after a few minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const load = vi.fn(async (): Promise<Uint8Array | null> => null);
      const reader = packTileReader(load);
      for (const tile of ['397_-757', '398_-757', '399_-756']) expect(await reader.getTile(key(tile))).toBeNull();
      expect(load).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      load.mockResolvedValue(encodePack([['397_-757', bytes('first')]]));
      expect(text(await reader.getTile(key('397_-757')))).toBe('first');
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls a damaged index entry unknown, not empty', async () => {
    const header = bytes(JSON.stringify({ tiles: { '397_-757': null, '398_-757': 7 } }));
    const pack = new Uint8Array(10 + header.byteLength);
    pack.set(bytes('TCCP1\n'));
    new DataView(pack.buffer).setUint32(6, header.byteLength, true);
    pack.set(header, 10);
    const reader = packTileReader(async () => pack);
    expect(await reader.getTile(key('397_-757'))).toBeNull();
    expect(await reader.getTile(key('398_-757'))).toBeNull();
    expect(text(await reader.getTile(key('399_-757')))).toContain('"nodes":[]');
  });

  it('rejects a web page, a cut-off file and a damaged index', async () => {
    const good = encodePack([['397_-757', bytes('first')]]);
    expect(decodePack(bytes('<!doctype html><title>Not found</title>'))).toBeUndefined();
    expect(decodePack(good.slice(0, 12))).toBeUndefined();
    expect(await packTileReader(async () => good.slice(0, good.length - 2)).getTile(key('397_-757'))).toBeNull();
  });

  it('reads over HTTP: a missing file is unknown, a server error is retried next time', async () => {
    const answers = [new Response(null, { status: 503 }), new Response(encodePack([['397_-757', bytes('first')]]) as BodyInit), new Response(null, { status: 404 })];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answers.shift()!);
    const reader = httpPackTileReader('https://example.test/control-tiles/v1/', fetchImpl);
    await expect(reader.getTile(key('397_-757'))).rejects.toThrow('503');
    expect(text(await reader.getTile(key('397_-757')))).toBe('first');
    expect(await reader.getTile(key('300_-900'))).toBeNull();
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://example.test/control-tiles/v1/79_-152.bin');
  });

  it('finishes a slow download after the request gave up, so the retry has it', async () => {
    let arrive!: (b: Uint8Array) => void;
    const load = vi.fn(() => new Promise<Uint8Array>((resolve) => (arrive = resolve)));
    setControlsTileReader(packTileReader(load));
    const ac = new AbortController();
    const first = readControlsTiles([{ key: key('397_-757') }], ac.signal);
    ac.abort();
    expect((await first).size).toBe(0);
    arrive(encodePack([]));
    await new Promise((r) => setTimeout(r, 0));
    expect((await readControlsTiles([{ key: key('397_-757') }])).get(key('397_-757'))?.nodes).toEqual([]);
    expect(load).toHaveBeenCalledTimes(1);
    setControlsTileReader(undefined);
  });

  it('survives the release bundle', () => {
    const packs: Array<[string, Uint8Array]> = [
      ['79_-152', encodePack([['397_-757', gzipSync('{}')]])],
      ['80_-152', encodePack([])],
    ];
    const back = unbundlePacks(bundlePacks(packs), 1e6);
    expect(back.map(([n, b]) => [n, [...b]])).toEqual(packs.map(([n, b]) => [n, [...b]]));
    expect(() => unbundlePacks(gzipSync('[["../x",1]]\nA'), 1e6)).toThrow('damaged');
  });
});
