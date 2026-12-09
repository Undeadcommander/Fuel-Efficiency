import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../src/shared/fixtures/routes';
import type { LatLng, RouteCandidate } from '../../src/shared/types';
import { addElevation, openTopoFetcher, resetElevationState, sampleDistances, smoothElevations, type ElevationFetcher } from './elevation';

const clone = (r: RouteCandidate): RouteCandidate => ({
  ...r,
  points: r.points.map(({ elevationM: _drop, ...p }) => ({ ...p })),
});

/** Fake DEM: a smooth function of position. */
const dem = (p: LatLng) => 100 + 500 * (p.lat - 37.4) + 300 * Math.sin(p.lng * 50);
const fakeFetcher: ElevationFetcher = async (batch) => batch.map(dem);

describe('elevation', () => {
  beforeEach(() => resetElevationState());

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.ELEVATION_PROVIDER;
  });

  it('supports a 3-fetcher fallback chain and ELEVATION_PROVIDER=terrarium wiring', async () => {
    const fail: ElevationFetcher = async () => {
      throw new Error('provider down');
    };
    const third = vi.fn(fakeFetcher);
    const routes = [clone(SAMPLE_ECO_ROUTE)];
    const w3 = await addElevation(routes, { fetchers: [fail, fail, third] });
    expect(w3).toBeUndefined();
    expect(third).toHaveBeenCalled();
    expect(routes[0].points.every((p) => Number.isFinite(p.elevationM))).toBe(true);

    // When ELEVATION_PROVIDER=terrarium, Terrarium is primary and Open-Meteo is fallback.
    resetElevationState();
    process.env.ELEVATION_PROVIDER = 'terrarium';
    const fetchMock = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes('elevation-tiles-prod')) return new Response('unavailable', { status: 503 });
      if (s.includes('api.open-meteo.com')) {
        const u = new URL(s);
        const count = u.searchParams.get('latitude')!.split(',').length;
        return new Response(JSON.stringify({ elevation: Array.from({ length: count }, () => 222) }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const tRoute = [clone(SAMPLE_ECO_ROUTE)];
    const wt = await addElevation(tRoute);
    expect(wt).toBeUndefined();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('elevation-tiles-prod'))).toBe(true);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('api.open-meteo.com'))).toBe(true);
    expect(tRoute[0].points.every((p) => p.elevationM === 222)).toBe(true);
  });

  it('a route with a non-finite lengthM does not drop elevation for the other routes in the batch', async () => {
    const bad = clone(SAMPLE_ECO_ROUTE);
    (bad as { lengthM: number }).lengthM = Number.NaN;
    const good = clone(SAMPLE_FASTEST_ROUTE);
    const warning = await addElevation([bad, good], { fetchers: [fakeFetcher] });
    expect(warning).toBeUndefined();
    expect(good.points.every((p) => Number.isFinite(p.elevationM))).toBe(true);
    // The bad route falls back to its last point's distance.
    expect(bad.points.every((p) => Number.isFinite(p.elevationM))).toBe(true);
  });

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

  it('runs the OpenTopo fallback batches concurrently (the pacer only spaces their starts)', async () => {
    const failing: ElevationFetcher = async () => {
      throw new Error('primary down');
    };
    const lat = 37.4;
    const mPerDegLng = 111_320 * Math.cos((lat * Math.PI) / 180);
    const route: RouteCandidate = {
      ...clone(SAMPLE_ECO_ROUTE),
      lengthM: 60_000,
      points: Array.from({ length: 121 }, (_, i) => ({ lat, lng: -122.5 + (i * 500) / mPerDegLng, distanceM: i * 500 })),
    };
    let started = 0;
    let active = 0;
    let peak = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    const safety = setTimeout(() => releaseFirst(), 4_000); // a sequential implementation fails by assertion, not by hanging
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        const n = ++started;
        active++;
        peak = Math.max(peak, active);
        // The first call stays open until a second one has started: only concurrent batches can get there.
        if (n === 1) await firstGate;
        else releaseFirst();
        active--;
        const count = decodeURIComponent(String(url)).split('locations=')[1].split('|').length;
        return new Response(JSON.stringify({ results: Array.from({ length: count }, () => ({ elevation: 123 })) }), { status: 200 });
      }),
    );
    try {
      await addElevation([route], { fetchers: [failing, openTopoFetcher], deadlineMs: 10_000 });
    } finally {
      clearTimeout(safety);
    }
    expect(started).toBeGreaterThanOrEqual(2);
    expect(peak).toBeGreaterThanOrEqual(2);
  }, 15_000);

  describe('batching and de-duplication', () => {
    /** A straight east-west route of `km` km with a point every 500 m. */
    const longRoute = (km: number, lat = 37.4, lng0 = -122.5): RouteCandidate => {
      const n = km * 2;
      const mPerDegLng = 111_320 * Math.cos((lat * Math.PI) / 180);
      return {
        ...clone(SAMPLE_ECO_ROUTE),
        lengthM: km * 1000,
        points: Array.from({ length: n + 1 }, (_, i) => ({ lat, lng: lng0 + (i * 500) / mPerDegLng, distanceM: i * 500 })),
      };
    };
    const tick = () => new Promise<void>((r) => setTimeout(r, 5));

    it('runs up to 6 batches at once, so a long route is a single wave', async () => {
      let active = 0;
      let peak = 0;
      let calls = 0;
      const fetcher: ElevationFetcher = async (batch) => {
        calls++;
        active++;
        peak = Math.max(peak, active);
        await tick();
        active--;
        return batch.map(dem);
      };
      const route = longRoute(150);
      await addElevation([route], { fetchers: [fetcher] });
      expect(calls).toBeGreaterThan(2); // more than the old limit of 2 would have allowed at once
      expect(calls).toBeLessThanOrEqual(6);
      expect(peak).toBe(Math.min(calls, 6));
      expect(route.points.every((p) => Number.isFinite(p.elevationM))).toBe(true);
    });

    it('makes one provider call per identical batch for concurrent requests', async () => {
      const single = vi.fn(fakeFetcher);
      await addElevation([longRoute(60)], { fetchers: [single] });
      const batchesPerRequest = single.mock.calls.length;
      expect(batchesPerRequest).toBeGreaterThan(1);

      resetElevationState();
      const gated = vi.fn(async (batch: LatLng[]) => {
        await tick();
        return batch.map(dem);
      });
      const [a, b] = [longRoute(60), longRoute(60)];
      await Promise.all([addElevation([a], { fetchers: [gated] }), addElevation([b], { fetchers: [gated] })]);
      expect(gated).toHaveBeenCalledTimes(batchesPerRequest);
      expect(a.points.every((p) => Number.isFinite(p.elevationM))).toBe(true);
      expect(b.points.map((p) => p.elevationM)).toEqual(a.points.map((p) => p.elevationM));
    });

    it('does not cancel the shared call when only one client aborts', async () => {
      const signals: AbortSignal[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const fetcher: ElevationFetcher = async (batch, signal) => {
        signals.push(signal!);
        await gate;
        return batch.map(dem);
      };
      const ctlA = new AbortController();
      const ctlB = new AbortController();
      const a = longRoute(20);
      const b = longRoute(20);
      const pa = addElevation([a], { fetchers: [fetcher], signal: ctlA.signal });
      const pb = addElevation([b], { fetchers: [fetcher], signal: ctlB.signal });
      await tick();
      ctlA.abort();
      await tick();
      expect(signals.length).toBeGreaterThan(0);
      expect(signals.every((s) => !s.aborted)).toBe(true);
      release();
      await Promise.all([pa, pb]);
      expect(b.points.every((p) => Number.isFinite(p.elevationM))).toBe(true);
    });

    it('cancels the shared call once every client has aborted', async () => {
      const signals: AbortSignal[] = [];
      const fetcher: ElevationFetcher = (_batch, signal) => {
        signals.push(signal!);
        return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))));
      };
      const ctlA = new AbortController();
      const ctlB = new AbortController();
      const pa = addElevation([longRoute(20)], { fetchers: [fetcher], signal: ctlA.signal });
      const pb = addElevation([longRoute(20)], { fetchers: [fetcher], signal: ctlB.signal });
      await tick();
      ctlA.abort();
      ctlB.abort();
      const [wa, wb] = await Promise.all([pa, pb]);
      expect(signals.length).toBeGreaterThan(0);
      expect(signals.every((s) => s.aborted)).toBe(true);
      expect(wa).toMatch(/unavailable/);
      expect(wb).toMatch(/unavailable/);
    });

    it('starts cold-cache sampling at totalLen / maxSamples and keeps denser spacing when cache is warm', async () => {
      // Cold cache: 100 km route with maxSamples=100 starts at 1000 m spacing and completes within budget.
      const coldFetcher = vi.fn(fakeFetcher);
      const coldRoute = longRoute(100);
      const wCold = await addElevation([coldRoute], { fetchers: [coldFetcher], maxSamples: 100 });
      expect(wCold).toBeUndefined();
      const coldCoords = coldFetcher.mock.calls.reduce((n, c) => n + c[0].length, 0);
      expect(coldCoords).toBeLessThanOrEqual(100);
      expect(coldRoute.points.every((p) => Number.isFinite(p.elevationM))).toBe(true);

      // Warm cache: pre-populate a 45 km corridor at 150 m spacing, then add a 5 km route with maxSamples=112.
      // Because cache.size > 0, buildSamplePlans starts at totalLen / (maxSamples * 3) = 150 m rather than 446 m,
      // giving the new 5 km route dense (~150 m) samples instead of ~12 sparse ones.
      resetElevationState();
      const warmFetcher = vi.fn(fakeFetcher);
      const base45 = longRoute(45);
      await addElevation([base45], { fetchers: [warmFetcher], maxSamples: 305 });
      warmFetcher.mockClear();

      const extra5 = longRoute(5, 38.0, -122.0);
      const wWarm = await addElevation([clone(base45), extra5], { fetchers: [warmFetcher], maxSamples: 112 });
      expect(wWarm).toBeUndefined();
      const warmCoords = warmFetcher.mock.calls.reduce((n, c) => n + c[0].length, 0);
      expect(warmCoords).toBeGreaterThanOrEqual(30);
      expect(warmCoords).toBeLessThanOrEqual(40);
    });
  });
});
