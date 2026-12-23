/** Overpass chunks persisted in the shared edge cache: a hit skips Overpass, a success writes the cache, a slow cache never blocks. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destination, withCumulativeDistance } from '../../src/shared/geo';
import type { LatLng, RouteCandidate } from '../../src/shared/types';
import { setEdgeCacheStore, type EdgeCacheStore } from './edgeCache';
import { addTrafficControls, resetTrafficControlsState, type OverpassFetcher, type OverpassNode, type OverpassWay } from './trafficControls';

const ORIGIN: LatLng = { lat: 37.4419, lng: -122.143 };
const atRoute = (distanceM: number): LatLng => (distanceM === 0 ? ORIGIN : destination(ORIGIN, 0, distanceM));

function makeRoute(): RouteCandidate {
  const points = withCumulativeDistance([atRoute(0), atRoute(500), atRoute(1000)]);
  const lengthM = points.at(-1)!.distanceM;
  return {
    id: 'edge-test',
    flavor: 'eco',
    label: 'Edge test',
    points,
    lengthM,
    travelTimeS: 75,
    noTrafficTravelTimeS: 75,
    trafficDelayS: 0,
    departureTime: '2026-12-03T10:00:00Z',
    arrivalTime: '2026-12-03T10:15:00Z',
    traffic: [],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: 15.6 }],
    maneuvers: [],
    roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'urban' }],
    dataSource: 'tomtom',
  };
}

const stopNode: OverpassNode = { type: 'node', id: 2, lat: atRoute(300).lat, lon: atRoute(300).lng, tags: { highway: 'stop' } };
const mainWay: OverpassWay = {
  type: 'way',
  id: 100,
  nodes: [1, 2, 3],
  geometry: [atRoute(0), atRoute(300), atRoute(600)].map((c) => ({ lat: c.lat, lon: c.lng })),
  tags: { highway: 'secondary', name: 'Middlefield Road' },
};

function memoryStore() {
  const data = new Map<string, Uint8Array>();
  const store: EdgeCacheStore & { data: Map<string, Uint8Array> } = {
    data,
    get: vi.fn(async (key: string) => data.get(key) ?? null),
    put: vi.fn(async (key: string, value: Uint8Array) => {
      data.set(key, value);
    }),
  };
  return store;
}

describe('trafficControls edge cache', () => {
  beforeEach(() => {
    resetTrafficControlsState();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new TypeError('network disabled in tests');
    });
  });
  afterEach(() => {
    setEdgeCacheStore(undefined);
    resetTrafficControlsState();
    vi.restoreAllMocks();
  });

  it('writes a successful Overpass chunk to the edge cache, and another isolate then skips Overpass', async () => {
    const store = memoryStore();
    setEdgeCacheStore(store);

    const first = makeRoute();
    const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [stopNode, mainWay] }));
    expect(await addTrafficControls([first], { fetcher })).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.put).toHaveBeenCalledTimes(1);
    const [key, bytes, ttl] = vi.mocked(store.put).mock.calls[0];
    expect(key).toMatch(/^ovp:v1:tc:/);
    expect(ttl).toBe(7 * 24 * 3600);
    const stored = JSON.parse(new TextDecoder().decode(bytes));
    expect(stored.nodes).toHaveLength(1);
    expect(stored.ways).toHaveLength(1);
    expect(first.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);

    // A new isolate: empty memory cache, same shared edge cache.
    resetTrafficControlsState();
    const second = makeRoute();
    const fetcher2 = vi.fn<OverpassFetcher>(async () => {
      throw new Error('Overpass must not be called on an edge-cache hit');
    });
    expect(await addTrafficControls([second], { fetcher: fetcher2 })).toBeUndefined();
    expect(fetcher2).not.toHaveBeenCalled();
    expect(store.put).toHaveBeenCalledTimes(1); // a hit is not written back
    expect(second.trafficControls).toEqual(first.trafficControls);
  });

  it('ignores a corrupt edge entry and fetches from Overpass', async () => {
    const store = memoryStore();
    setEdgeCacheStore(store);
    const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [stopNode, mainWay] }));
    await addTrafficControls([makeRoute()], { fetcher });
    for (const k of store.data.keys()) store.data.set(k, new TextEncoder().encode('{"v":1,"nodes":[{"type":"node"}],"ways":[]}'));

    resetTrafficControlsState();
    const route = makeRoute();
    const fetcher2 = vi.fn<OverpassFetcher>(async () => ({ elements: [stopNode, mainWay] }));
    await addTrafficControls([route], { fetcher: fetcher2 });
    expect(fetcher2).toHaveBeenCalledTimes(1);
    expect(route.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);
  });

  it('a slow edge cache never holds Overpass back for more than its short budget', async () => {
    const store = memoryStore();
    store.get = vi.fn(() => new Promise<Uint8Array | null>(() => {})); // never answers
    setEdgeCacheStore(store);
    const route = makeRoute();
    const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [stopNode, mainWay] }));
    // Fake clock: the budget (EDGE_LOOKUP_BUDGET_MS, 600 ms) is checked exactly, however slow the machine is.
    vi.useFakeTimers();
    try {
      const t0 = Date.now();
      const done = addTrafficControls([route], { fetcher });
      await vi.advanceTimersByTimeAsync(599);
      expect(store.get).toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await done; // no later timer holds the result back: the clock has not moved since
      expect(Date.now() - t0).toBe(600);
    } finally {
      vi.useRealTimers();
    }
    expect(route.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);
  });
});
