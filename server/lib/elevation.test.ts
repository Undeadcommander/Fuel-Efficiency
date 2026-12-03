import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../src/shared/fixtures/routes';
import type { LatLng, RouteCandidate } from '../../src/shared/types';
import { addElevation, resetElevationState, sampleDistances, smoothElevations, type ElevationFetcher } from './elevation';

const clone = (r: RouteCandidate): RouteCandidate => ({
  ...r,
  points: r.points.map(({ elevationM: _drop, ...p }) => ({ ...p })),
});

/** Fake DEM: a smooth function of position. */
const dem = (p: LatLng) => 100 + 500 * (p.lat - 37.4) + 300 * Math.sin(p.lng * 50);
const fakeFetcher: ElevationFetcher = async (batch) => batch.map(dem);

describe('elevation', () => {
  beforeEach(() => resetElevationState());

  it('samples both ends', () => {
    const d = sampleDistances(1000, 150);
    expect(d[0]).toBe(0);
    expect(d.at(-1)).toBe(1000);
    expect(d.length).toBe(8);
  });

  it('smooths single-sample spikes', () => {
    const s = smoothElevations([10, 10, 10, 80, 10, 10, 10]);
    expect(Math.max(...s)).toBeLessThan(15);
  });

  it('adds elevation to every point using batches of <= 100', async () => {
    const fetcher = vi.fn(fakeFetcher);
    const routes = [clone(SAMPLE_ECO_ROUTE), clone(SAMPLE_FASTEST_ROUTE)];
    const warning = await addElevation(routes, { fetchers: [fetcher] });
    expect(warning).toBeUndefined();
    for (const r of routes) {
      expect(r.points.every((p) => Number.isFinite(p.elevationM))).toBe(true);
      // Interpolated values track the fake DEM within a few meters (smoothing + 110 m grid).
      const mid = r.points[Math.floor(r.points.length / 2)];
      expect(Math.abs(mid.elevationM! - dem(mid))).toBeLessThan(25);
    }
    for (const call of fetcher.mock.calls) expect(call[0].length).toBeLessThanOrEqual(100);
    const coords = fetcher.mock.calls.reduce((n, c) => n + c[0].length, 0);
    expect(coords).toBeLessThanOrEqual(600);

    // A refresh of the same routes is served from cache.
    fetcher.mockClear();
    await addElevation([clone(SAMPLE_ECO_ROUTE)], { fetchers: [fetcher] });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('falls back to the secondary provider, then warns when everything fails', async () => {
    const failing: ElevationFetcher = async () => {
      throw new Error('429');
    };
    const secondary = vi.fn(fakeFetcher);
    const routes = [clone(SAMPLE_ECO_ROUTE)];
    const warning = await addElevation(routes, { fetchers: [failing, secondary] });
    expect(secondary).toHaveBeenCalled();
    expect(routes[0].points.some((p) => p.elevationM !== undefined)).toBe(true);
    expect(warning === undefined || /incomplete/.test(warning)).toBe(true);

    resetElevationState();
    const none = [clone(SAMPLE_ECO_ROUTE)];
    const w2 = await addElevation(none, { fetchers: [failing, failing] });
    expect(w2).toMatch(/unavailable/);
    expect(none[0].points.every((p) => p.elevationM === undefined)).toBe(true);
  });
});
