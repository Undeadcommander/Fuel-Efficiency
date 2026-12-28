// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destination } from '../../shared/geo';
import { encodeRoadTile, roadTileKey, type RoadTile } from '../../shared/roadTiles';
import type { DriveArea } from '../../shared/types';
import {
  getAreaRoadTiles,
  peekAreaRoadTiles,
  prefetchAreaRoadTiles,
  resetRoadTilesCache,
  setRoadTileWaitMs,
} from './roadTilesClient';

const AREA: DriveArea = { lat: 37.23, lng: -121.97, radiusM: 12_000 };

const SAMPLE_TILE: RoadTile = {
  stretches: [
    {
      name: 'Hicks Rd',
      cls: 's',
      curvature: 1400,
      lengthM: 6_000,
      tightPct: 55,
      unpaved: false,
      points: Array.from({ length: 7 }, (_, i) => destination({ lat: AREA.lat, lng: AREA.lng }, 30, 1_000 + i * 700)),
    },
  ],
  scenic: [{ kind: 'viewpoint', name: 'Mt Umunhum View', lat: AREA.lat + 0.02, lng: AREA.lng + 0.01 }],
};

beforeEach(() => {
  resetRoadTilesCache();
  setRoadTileWaitMs();
});

afterEach(() => {
  resetRoadTilesCache();
  setRoadTileWaitMs();
  vi.restoreAllMocks();
});

describe('roadTilesClient', () => {
  it('fetches, decodes, and caches valid road tiles and negative-caches 404s', async () => {
    const targetKey = roadTileKey(AREA);
    const wire = encodeRoadTile(SAMPLE_TILE);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith(`/${targetKey}.json`)) {
        return new Response(JSON.stringify(wire), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    });

    const tiles = await getAreaRoadTiles(AREA);
    expect(tiles).toHaveLength(1);
    expect(tiles[0].stretches[0].name).toBe('Hicks Rd');
    expect(peekAreaRoadTiles(AREA)).toHaveLength(1);

    const callsAfterFirst = fetchSpy.mock.calls.length;
    const again = await getAreaRoadTiles(AREA);
    expect(again).toHaveLength(1);
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
  });

  it('ignores HTML SPA fallbacks that answer 200 for missing tiles', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    const tiles = await getAreaRoadTiles(AREA);
    expect(tiles).toEqual([]);
  });

  it('does not wait past the timeout for slow tiles so discovery has no added latency', async () => {
    vi.useFakeTimers();
    try {
      setRoadTileWaitMs(20);
      vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => undefined));
      prefetchAreaRoadTiles(AREA);
      let settled = false;
      const pending = getAreaRoadTiles(AREA).then((tiles) => {
        settled = true;
        return tiles;
      });
      await vi.advanceTimersByTimeAsync(19);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
