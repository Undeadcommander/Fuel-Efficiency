import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destination, withCumulativeDistance } from '../../src/shared/geo';
import type { LatLng, RoadSection, RouteCandidate } from '../../src/shared/types';
import { buildTilesFromElements } from '../../scripts/lib/controlTiles/tiles';
import { encodePack, packTileReader } from './controlPacks';
import { compactTile } from './controlTileCodec';
import {
  controlsTileKey,
  NearRoutes,
  getControlsTileReader,
  r2ControlsCacheStats,
  readControlsTiles,
  resetR2ControlsCache,
  setControlsTileReader,
  tilesForSpans,
  type ControlsTileReader,
} from './controlTiles';
import {
  addTrafficControls,
  resetTrafficControlsState,
  type OverpassNode,
  type OverpassWay,
} from './trafficControls';

const ORIGIN: LatLng = { lat: 37.4419, lng: -122.143 }; // inside tile 374_-1222

function atRoute(distanceM: number, bearing = 0, origin = ORIGIN): LatLng {
  return distanceM === 0 ? origin : destination(origin, bearing, distanceM);
}

function makeRoute(
  coords: LatLng[],
  opts: { id?: string; roadSections?: RoadSection[] } = {},
): RouteCandidate {
  const points = withCumulativeDistance(coords);
  const lengthM = points.at(-1)?.distanceM ?? 0;
  return {
    id: opts.id ?? 'control-tiles-test',
    flavor: 'eco',
    label: 'Control Tiles Test Route',
    points,
    lengthM,
    travelTimeS: Math.round(lengthM / 13.4),
    noTrafficTravelTimeS: Math.round(lengthM / 13.4),
    trafficDelayS: 0,
    departureTime: '2026-12-03T10:00:00Z',
    arrivalTime: '2026-12-03T10:15:00Z',
    traffic: [],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: 15.6 }],
    maneuvers: [],
    roadSections: opts.roadSections ?? [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'urban' }],
    dataSource: 'tomtom',
  };
}

function makeNode(id: number, p: LatLng, tags: Record<string, string>): OverpassNode {
  return { type: 'node', id, lat: p.lat, lon: p.lng, tags };
}

function makeWay(id: number, nodeIds: number[], coords: LatLng[], tags: Record<string, string>): OverpassWay {
  return {
    type: 'way',
    id,
    nodes: nodeIds,
    geometry: coords.map((c) => ({ lat: c.lat, lon: c.lng })),
    tags,
  };
}

function gzJson(payload: unknown): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')));
}

function plainJson(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}

describe('controlTiles', () => {
  beforeEach(() => {
    setControlsTileReader(undefined);
    resetTrafficControlsState();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new TypeError('network disabled in tests');
    });
  });

  afterEach(() => {
    setControlsTileReader(undefined);
    resetTrafficControlsState();
    vi.restoreAllMocks();
  });

  describe('reader registration & tile keys', () => {
    it('registers and unregisters the ControlsTileReader', () => {
      expect(getControlsTileReader()).toBeUndefined();
      const reader: ControlsTileReader = { getTile: async () => null };
      setControlsTileReader(reader);
      expect(getControlsTileReader()).toBe(reader);
      setControlsTileReader(undefined);
      expect(getControlsTileReader()).toBeUndefined();
    });

    it('formats 0.1° tile keys as controls/v1/<latIdx>_<lngIdx>.json.gz', () => {
      expect(controlsTileKey(374, -1222)).toBe('controls/v1/374_-1222.json.gz');
      expect(controlsTileKey(407, -740)).toBe('controls/v1/407_-740.json.gz');
      expect(controlsTileKey(0, 0)).toBe('controls/v1/0_0.json.gz');
    });

    it('computes tilesForSpans including intermediate tiles on long segments, skipping motorway gaps and respecting maxTiles', () => {
      // Straight line from (37.45, -122.15) [374_-1222] north to (37.75, -122.15) [377_-1222] -> 4 tiles
      const north = makeRoute([
        { lat: 37.45, lng: -122.15 },
        { lat: 37.75, lng: -122.15 },
      ]);
      const all = tilesForSpans(north.points, [{ start: 0, end: north.lengthM }]);
      expect(all.map((t) => t.key)).toEqual([
        'controls/v1/374_-1222.json.gz',
        'controls/v1/375_-1222.json.gz',
        'controls/v1/376_-1222.json.gz',
        'controls/v1/377_-1222.json.gz',
      ]);

      // Respects maxTiles cap
      expect(tilesForSpans(north.points, [{ start: 0, end: north.lengthM }], 2)).toHaveLength(2);

      // Skips motorway gap between two disjoint spans
      const twoSpans = tilesForSpans(north.points, [
        { start: 0, end: 1_000 },
        { start: north.lengthM - 1_000, end: north.lengthM },
      ]);
      expect(twoSpans.map((t) => t.key)).toEqual([
        'controls/v1/374_-1222.json.gz',
        'controls/v1/377_-1222.json.gz',
      ]);
    });
  });

  describe('decompression, validation, caching & resilience', () => {
    it('decompresses gzipped tiles and supports plain uncompressed JSON fallback and ArrayBuffer', async () => {
      const stopNode = makeNode(2, atRoute(300), { highway: 'stop' });
      const way = makeWay(100, [1, 2, 3], [atRoute(0), atRoute(300), atRoute(600)], {
        highway: 'residential',
        name: 'Oak Street',
      });

      const gzBytes = gzJson({ nodes: [stopNode], ways: [way] });
      // Slice with non-zero byteOffset to verify ArrayBuffer view handling
      const padded = new Uint8Array(gzBytes.length + 7);
      padded.set(gzBytes, 5);
      const slicedView = padded.subarray(5, 5 + gzBytes.length);

      const plainBytes = plainJson({ nodes: [stopNode], ways: [way] });
      const ab = new Uint8Array(plainBytes).buffer;

      const getTile = vi.fn<ControlsTileReader['getTile']>(async (key) => {
        if (key === 'controls/v1/374_-1222.json.gz') return slicedView;
        if (key === 'controls/v1/375_-1222.json.gz') return ab;
        return null;
      });
      setControlsTileReader({ getTile });

      const map = await readControlsTiles([
        { key: 'controls/v1/374_-1222.json.gz' },
        { key: 'controls/v1/375_-1222.json.gz' },
      ]);
      expect(map.size).toBe(2);
      expect(map.get('controls/v1/374_-1222.json.gz')!.nodes).toHaveLength(1);
      expect(map.get('controls/v1/375_-1222.json.gz')!.ways).toHaveLength(1);

      // Second read hits the LRU cache without invoking reader.getTile again
      const cached = await readControlsTiles([
        { key: 'controls/v1/374_-1222.json.gz' },
        { key: 'controls/v1/375_-1222.json.gz' },
      ]);
      expect(cached.size).toBe(2);
      expect(getTile).toHaveBeenCalledTimes(2);
    });

    it('deduplicates concurrent reads via SharedInflight and bounds concurrency to 12', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const getTile = vi.fn<ControlsTileReader['getTile']>(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return gzJson({ nodes: [], ways: [] });
      });
      setControlsTileReader({ getTile });

      // Concurrent reads for the same tile share one in-flight call
      const [m1, m2] = await Promise.all([
        readControlsTiles([{ key: 'controls/v1/374_-1222.json.gz' }]),
        readControlsTiles([{ key: 'controls/v1/374_-1222.json.gz' }]),
      ]);
      expect(m1.size).toBe(1);
      expect(m2.size).toBe(1);
      expect(getTile).toHaveBeenCalledTimes(1);

      resetR2ControlsCache();
      getTile.mockClear();

      // 30 distinct tiles run at concurrency <= 12
      const many = Array.from({ length: 30 }, (_, i) => ({ key: controlsTileKey(300 + i, -1220) }));
      const res = await readControlsTiles(many);
      expect(res.size).toBe(30);
      expect(maxInFlight).toBeLessThanOrEqual(12);
      expect(maxInFlight).toBeGreaterThanOrEqual(5);
    });

    it('evicts entries when exceeding 128 entries or 8 MB byte budget', async () => {
      const bigNodes = Array.from({ length: 2_000 }, (_, i) =>
        makeNode(i + 1, atRoute(i), { highway: 'traffic_signals' }),
      );
      const bigPayload = gzJson({ nodes: bigNodes, ways: [] }); // ~320 KB decoded estimate each
      setControlsTileReader({ getTile: async () => bigPayload });

      const tiles = Array.from({ length: 40 }, (_, i) => ({ key: controlsTileKey(100 + i, -1000) }));
      await readControlsTiles(tiles);
      const stats = r2ControlsCacheStats();
      expect(stats.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(stats.entries).toBeLessThan(40);
      expect(stats.entries).toBeGreaterThan(10);

      resetR2ControlsCache();
      const emptyPayload = gzJson({ nodes: [], ways: [] });
      setControlsTileReader({ getTile: async () => emptyPayload });
      const over128 = Array.from({ length: 140 }, (_, i) => ({ key: controlsTileKey(200 + i, -1000) }));
      await readControlsTiles(over128);
      expect(r2ControlsCacheStats().entries).toBeLessThanOrEqual(128);
    });

    it('keeps packed tiles in memory and hands out only what lies along the routes', async () => {
      // A long straight segment north, with stops on it, 40 m beside it and 400 m away from it.
      const route = [atRoute(0), atRoute(3_000)];
      const on = atRoute(1_500);
      const stops = [on, atRoute(40, 90, on), atRoute(400, 90, on)];
      const tile = compactTile({
        nodes: stops.map((p, i) => makeNode(i + 1, p, { highway: 'stop' })) as never,
        ways: stops.map((p, i) => makeWay(i + 10, [i + 1, i + 100], [p, atRoute(500, 90, p)], { highway: 'residential' })) as never,
      });
      const getTile = vi.fn<ControlsTileReader['getTile']>(async () => gzJson(tile));
      setControlsTileReader({ getTile });
      const near = new NearRoutes();
      near.add(route);
      const key = controlsTileKey(374, -1222);
      const read = async (n?: NearRoutes) => (await readControlsTiles([{ key }], undefined, n)).get(key)!;
      expect((await read(near)).nodes.map((n) => n.id)).toEqual([1, 2]);
      expect((await read(near)).ways.map((w) => w.id)).toEqual([10, 11]);
      // Another route may need the rest: the kept tile is still whole.
      expect((await read()).nodes).toHaveLength(3);
      expect(getTile).toHaveBeenCalledTimes(1);
    });

    it('handles corrupted gzip, invalid JSON, wrong schema, empty body, and reader errors gracefully', async () => {
      const getTile = vi.fn<ControlsTileReader['getTile']>(async (key) => {
        if (key.includes('0_0')) return new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff]); // corrupt gzip
        if (key.includes('1_0')) return new TextEncoder().encode('{not-json');
        if (key.includes('2_0')) return plainJson({ elements: [] }); // missing nodes/ways arrays
        if (key.includes('3_0')) return new Uint8Array(0);
        if (key.includes('4_0')) throw new Error('R2 transient error');
        if (key.includes('5_0')) return null;
        return gzJson({
          nodes: [makeNode(1, atRoute(100), { highway: 'stop' }), { bad: true }],
          ways: [],
        });
      });
      setControlsTileReader({ getTile });

      const keys = [0, 1, 2, 3, 4, 5, 6].map((i) => ({ key: controlsTileKey(i, 0) }));
      const map = await readControlsTiles(keys);
      expect([...map.keys()]).toEqual([controlsTileKey(6, 0)]);
      expect(map.get(controlsTileKey(6, 0))!.nodes).toHaveLength(1);
    });
  });

  describe('addTrafficControls integration & Overpass fallback', () => {
    it('matches controls directly from control tiles without calling Overpass when spans are covered', async () => {
      const stopNode = makeNode(2, atRoute(300), { highway: 'stop' });
      const way = makeWay(100, [1, 2, 3], [atRoute(0), atRoute(300), atRoute(600)], {
        highway: 'secondary',
        name: 'Middlefield Road',
      });
      const tilePayload = gzJson({ nodes: [stopNode], ways: [way] });

      const getTile = vi.fn<ControlsTileReader['getTile']>(async () => tilePayload);
      setControlsTileReader({ getTile });

      const fetchSpy = vi.mocked(globalThis.fetch);
      const route = makeRoute([atRoute(0), atRoute(600)]);
      const warning = await addTrafficControls([route]);

      expect(warning).toBeUndefined();
      expect(getTile).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled(); // zero Overpass (or Mapillary) calls made
      expect(route.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);
      expect(Math.round(route.trafficControls![0].distanceM)).toBe(300);
      expect(route.trafficControlsUnknownSpans).toBeUndefined();
    });

    it('falls back seamlessly to Overpass for spans with missing or corrupt control tiles (partial tile fallback)', async () => {
      // Span 1: [0, 1000] in tile 374_-1222 (lat ~37.44) -> present in tile reader with stop at 400 m
      // Motorway: [1000, 12000]
      // Span 2: [12000, 13000] in tile 375_-1222 (lat ~37.55) -> MISSING (null) -> Overpass fetches signal at 12500 m
      const p0 = atRoute(0);
      const p1 = atRoute(1_000);
      const p2 = atRoute(12_000);
      const p3 = atRoute(13_000);
      const route = makeRoute([p0, p1, p2, p3], {
        roadSections: [
          { startDistanceM: 0, endDistanceM: 1_000, kind: 'urban' },
          { startDistanceM: 1_000, endDistanceM: 12_000, kind: 'motorway' },
          { startDistanceM: 12_000, endDistanceM: 13_000, kind: 'urban' },
        ],
      });

      const tileKey1 = controlsTileKey(374, -1222);
      const tileKey2 = controlsTileKey(375, -1222);
      const tile1 = gzJson({
        nodes: [makeNode(2, atRoute(400), { highway: 'stop' })],
        ways: [makeWay(100, [1, 2, 3], [p0, atRoute(400), p1], { highway: 'residential', name: 'Tile St' })],
      });

      const getTile = vi.fn<ControlsTileReader['getTile']>(async (key) => (key === tileKey1 ? tile1 : null));
      setControlsTileReader({ getTile });

      const overpassBodies: string[] = [];
      vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
        const params = new URLSearchParams(String(init?.body ?? ''));
        overpassBodies.push(params.get('data') ?? '');
        return new Response(
          JSON.stringify({
            elements: [
              makeNode(20, atRoute(12_500), { highway: 'traffic_signals' }),
              makeWay(200, [19, 20, 21], [p2, atRoute(12_500), p3], { highway: 'secondary', name: 'Overpass Ave' }),
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const warning = await addTrafficControls([route]);
      expect(warning).toBeUndefined();
      expect(getTile).toHaveBeenCalledWith(tileKey1, expect.anything());
      expect(getTile).toHaveBeenCalledWith(tileKey2, expect.anything());
      // Overpass was queried ONLY for Span 2 (not Span 1 which control tiles already covered)
      expect(overpassBodies.length).toBeGreaterThanOrEqual(1);
      expect(overpassBodies[0]).toContain(p2.lat.toFixed(5));
      expect(overpassBodies[0]).not.toContain(p0.lat.toFixed(5));

      expect(route.trafficControls?.map((c) => ({ kind: c.kind, d: Math.round(c.distanceM) }))).toEqual([
        { kind: 'stop-sign', d: 400 },
        { kind: 'signal', d: 12_500 },
      ]);
      expect(route.trafficControlsUnknownSpans).toBeUndefined();
    });

    it('falls back to Overpass for a single span when one of its tiles is corrupted', async () => {
      const pStart = { lat: 37.45, lng: -122.15 }; // tile 374_-1222
      const pEnd = { lat: 37.55, lng: -122.15 }; // tile 375_-1222
      const route = makeRoute([pStart, pEnd]);

      const getTile = vi.fn<ControlsTileReader['getTile']>(async (key) => {
        if (key === controlsTileKey(374, -1222)) return gzJson({ nodes: [], ways: [] });
        return new Uint8Array([0x1f, 0x8b, 0xff, 0xff]); // corrupted tile 375
      });
      setControlsTileReader({ getTile });

      const mid = destination(pStart, 0, route.lengthM / 2);
      vi.mocked(globalThis.fetch).mockImplementation(async () => {
        return new Response(
          JSON.stringify({
            elements: [
              makeNode(5, mid, { highway: 'stop' }),
              makeWay(50, [4, 5, 6], [pStart, mid, pEnd], { highway: 'secondary' }),
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const warning = await addTrafficControls([route]);
      expect(warning).toBeUndefined();
      expect(globalThis.fetch).toHaveBeenCalled();
      expect(route.trafficControls).toHaveLength(1);
      expect(route.trafficControls![0].kind).toBe('stop-sign');
    });

    it('bypasses control tile reader when opts.fetcher is explicitly injected', async () => {
      const getTile = vi.fn<ControlsTileReader['getTile']>(async () => gzJson({ nodes: [], ways: [] }));
      setControlsTileReader({ getTile });

      const fetcher = vi.fn(async () => ({ elements: [] }));
      const route = makeRoute([atRoute(0), atRoute(500)]);
      await addTrafficControls([route], { fetcher });

      expect(getTile).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
  });

  describe('tile builder (scripts/lib/controlTiles)', () => {
    it('trims ways to ±30 m around control nodes and sorts them into 0.1° tiles the matcher can use', async () => {
      const coords = Array.from({ length: 20 }, (_, i) => atRoute(i * 20)); // 0..380 m
      const nodeIds = coords.map((_, i) => 1000 + i);
      const tiles = buildTilesFromElements([
        // Plain vertex nodes (should not become control nodes)
        ...coords.map((c, i) => ({ type: 'node', id: nodeIds[i], lat: c.lat, lon: c.lng })),
        // Control node at index 10 (200 m)
        { type: 'node', id: nodeIds[10], lat: coords[10].lat, lon: coords[10].lng, tags: { highway: 'traffic_signals', source: 'survey' } },
        // Way referencing node IDs without inline geometry
        { type: 'way', id: 777, nodes: nodeIds, tags: { highway: 'primary', name: 'El Camino Real', bridge: 'yes', layer: '1', surface: 'asphalt' } },
      ]);
      expect([...tiles.keys()]).toEqual(['374_-1222']);
      const pack = encodePack([['374_-1222', gzipSync(JSON.stringify(compactTile(tiles.get('374_-1222')!)))]]);
      setControlsTileReader(packTileReader(async (key) => (key === '74_-245' ? pack : null)));

      const decoded = await readControlsTiles([{ key: 'controls/v1/374_-1222.json.gz' }]);
      const payload = decoded.get('controls/v1/374_-1222.json.gz')!;
      expect(payload.nodes).toHaveLength(1);
      expect(payload.nodes[0].tags).toEqual({ highway: 'traffic_signals' });
      expect(payload.ways).toHaveLength(1);
      expect(payload.ways[0].geometry!.length).toBeLessThanOrEqual(6);
      // Keep grade separation for cross-road inference. A directly matched light on a bridge still counts.
      expect(payload.ways[0].tags).toEqual({ highway: 'primary', name: 'El Camino Real', bridge: 'yes', layer: '1' });

      const route = makeRoute([atRoute(0), atRoute(400)]);
      expect(await addTrafficControls([route])).toBeUndefined();
      expect(route.trafficControls).toHaveLength(1);
      expect(route.trafficControls![0].kind).toBe('signal');
    });
  });
});
