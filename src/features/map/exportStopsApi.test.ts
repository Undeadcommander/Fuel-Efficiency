import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_EXPORT_POINTS } from '../../shared/api';
import type { ExportStopsResponseBody } from '../../shared/api';
import type { RouteCandidate } from '../../shared/types';
import {
  __resetExportStopsCache,
  buildExportStopsBody,
  checkedStopsFor,
  fetchExportStops,
  peekCheckedStops,
  promoteCheckedStops,
  routeExportKey,
} from './exportStopsApi';

type R = Pick<RouteCandidate, 'points' | 'maneuvers' | 'lengthM'>;

/** A straight route along a meridian with a point every `stepM` meters. */
function makeRoute(n: number, stepM: number): R {
  const points = Array.from({ length: n }, (_, i) => ({ lat: 40 + (i * stepM) / 111_320, lng: -100, distanceM: i * stepM, elevationM: 0 }));
  return { points, maneuvers: [], lengthM: (n - 1) * stepM } as unknown as R;
}

const RESPONSE: ExportStopsResponseBody = {
  origin: { lat: 1, lng: 2 },
  destination: { lat: 3, lng: 4 },
  waypoints: [{ lat: 2, lng: 3 }],
  verified: true,
  offRouteM: 0,
  checks: 1,
};

const ok = (body: unknown = RESPONSE) => ({ ok: true, status: 200, json: async () => body }) as Response;

/** A fetch whose responses the test resolves by hand, in call order. */
function deferredFetch() {
  const calls: { resolve: (r: Response) => void; reject: (e: unknown) => void; signal?: AbortSignal | null }[] = [];
  const mock = vi.fn((_url: unknown, init?: RequestInit) => {
    return new Promise<Response>((resolve, reject) => {
      calls.push({ resolve, reject, signal: init?.signal });
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  });
  vi.stubGlobal('fetch', mock);
  return { mock, calls };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => __resetExportStopsCache());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('buildExportStopsBody', () => {
  it('keeps the first and last point and thins to at least 15 m spacing', () => {
    const route = makeRoute(101, 5); // 0..500 m every 5 m
    const body = buildExportStopsBody(route);
    expect(body.points[0]).toEqual({ lat: route.points[0].lat, lng: route.points[0].lng });
    expect(body.points[body.points.length - 1]).toEqual({ lat: route.points[100].lat, lng: route.points[100].lng });
    expect(body.points.length).toBe(35); // 0, 15, 30 … 495, plus the last point at 500
    expect(Object.keys(body.points[0]).sort()).toEqual(['lat', 'lng']);
    const kept = route.points.filter((p) => body.points.some((k) => k.lat === p.lat));
    for (let i = 1; i < kept.length - 1; i++) expect(kept[i].distanceM - kept[i - 1].distanceM).toBeGreaterThanOrEqual(15);
  });

  it('keeps every point that is already sparse, and always the last', () => {
    expect(buildExportStopsBody(makeRoute(10, 100)).points).toHaveLength(10);
    expect(buildExportStopsBody(makeRoute(3, 4)).points).toHaveLength(2); // 0 and the last (8 m < 15 m from 0 still kept as the end)
  });

  it('raises the spacing to fit MAX_EXPORT_POINTS', () => {
    const route = makeRoute(MAX_EXPORT_POINTS * 3, 20);
    const body = buildExportStopsBody(route);
    expect(body.points.length).toBeLessThanOrEqual(MAX_EXPORT_POINTS);
    expect(body.points.length).toBeGreaterThan(100);
    expect(body.points[body.points.length - 1].lat).toBe(route.points[route.points.length - 1].lat);
  });

  it('passes the junction turn distances', () => {
    const route = { ...makeRoute(5, 100), maneuvers: [{ type: 'turn', distanceM: 200 }, { type: 'straight', distanceM: 300 }, { type: 'arrive', distanceM: 400 }] } as unknown as R;
    expect(buildExportStopsBody(route).turnsM).toEqual([200]);
  });

  it('memoizes body and key per route object across repeated calls', () => {
    const route = makeRoute(20, 10);
    const body1 = buildExportStopsBody(route);
    const body2 = buildExportStopsBody(route);
    expect(body1).toBe(body2);
    expect(routeExportKey(route)).toBe(routeExportKey(route));
  });
});

describe('fetchExportStops', () => {
  it('posts the body and returns the validated response', async () => {
    const f = vi.fn().mockResolvedValue(ok());
    vi.stubGlobal('fetch', f);
    const route = makeRoute(50, 100);
    expect(await fetchExportStops(route)).toEqual(RESPONSE);
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/export-stops$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(buildExportStopsBody(route));
  });

  it('throws on a non-2xx status and on a malformed body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) }));
    await expect(fetchExportStops(makeRoute(5, 100))).rejects.toThrow();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(ok({ ...RESPONSE, verified: 'yes' })));
    await expect(fetchExportStops(makeRoute(5, 100))).rejects.toThrow(/Malformed/);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(ok({ ...RESPONSE, waypoints: 'x' })));
    await expect(fetchExportStops(makeRoute(5, 100))).rejects.toThrow(/Malformed/);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(ok({ ...RESPONSE, origin: { lat: 'a', lng: 1 } })));
    await expect(fetchExportStops(makeRoute(5, 100))).rejects.toThrow(/Malformed/);
  });

  it('times out after 30 s', async () => {
    vi.useFakeTimers();
    deferredFetch();
    const p = fetchExportStops(makeRoute(5, 100));
    const assertion = expect(p).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(30_001);
    await assertion;
  });
});

describe('checkedStopsFor', () => {
  it('runs one request at a time, in order', async () => {
    const { mock, calls } = deferredFetch();
    const a = makeRoute(5, 100);
    const b = makeRoute(6, 100);
    const pa = checkedStopsFor(a);
    const pb = checkedStopsFor(b);
    await flush();
    expect(mock).toHaveBeenCalledTimes(1);
    calls[0].resolve(ok());
    await pa;
    await flush();
    expect(mock).toHaveBeenCalledTimes(2);
    calls[1].resolve(ok());
    await pb;
  });

  it('keeps going after a failed request', async () => {
    const { mock, calls } = deferredFetch();
    const pa = checkedStopsFor(makeRoute(5, 100));
    const pb = checkedStopsFor(makeRoute(6, 100));
    const failed = expect(pa).rejects.toThrow();
    await flush();
    calls[0].resolve({ ok: false, status: 502, json: async () => ({}) } as Response);
    await failed;
    await flush();
    expect(mock).toHaveBeenCalledTimes(2);
    calls[1].resolve(ok());
    await pb;
  });

  it('serves repeats with identical geometry from the cache, even across fresh objects', async () => {
    const f = vi.fn().mockResolvedValue(ok());
    vi.stubGlobal('fetch', f);
    const route = makeRoute(5, 100);
    expect(peekCheckedStops(route)).toBeUndefined();
    const first = await checkedStopsFor(route);
    const second = await checkedStopsFor(route);
    expect(second).toEqual(first);
    expect(f).toHaveBeenCalledTimes(1);
    // Fresh object with identical geometry (e.g. "Plan this drive" or traffic auto-refresh): cache hit.
    const twin = makeRoute(5, 100);
    expect(routeExportKey(twin)).toBe(routeExportKey(route));
    expect(peekCheckedStops(twin)).toEqual(first);
    expect(await checkedStopsFor(twin)).toEqual(first);
    expect(f).toHaveBeenCalledTimes(1);
    // Different geometry or turns: cache miss.
    await checkedStopsFor(makeRoute(6, 100));
    expect(f).toHaveBeenCalledTimes(2);
    await checkedStopsFor({ ...makeRoute(5, 100), maneuvers: [{ type: 'turn-right', distanceM: 200 }] } as unknown as R);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('shares one in-flight request between callers of the same route geometry', async () => {
    const { mock, calls } = deferredFetch();
    const p1 = checkedStopsFor(makeRoute(5, 100));
    const p2 = checkedStopsFor(makeRoute(5, 100));
    await flush();
    expect(mock).toHaveBeenCalledTimes(1);
    calls[0].resolve(ok());
    await expect(Promise.all([p1, p2])).resolves.toHaveLength(2);
  });

  it('runs high-priority requests ahead of queued normal requests and promotes existing queued entries', async () => {
    const { calls } = deferredFetch();
    const seen: number[] = [];
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { points: unknown[] };
        seen.push(body.points.length);
        return origFetch(url as string, init);
      }),
    );

    const a = makeRoute(5, 100);
    const b = makeRoute(6, 100);
    const c = makeRoute(7, 100);
    const d = makeRoute(8, 100);

    // Start `a` first so it occupies the single in-flight slot.
    const pa = checkedStopsFor(a);
    await flush();
    expect(seen).toEqual([5]);

    // Queue normal `b`, normal `c`, then high `d`, and promote `c` to high.
    const pb = checkedStopsFor(b);
    const pc1 = checkedStopsFor(c);
    const pd = checkedStopsFor(d, undefined, { priority: 'high' });
    const pc2 = checkedStopsFor(c, undefined, { priority: 'high' });

    // `c` was queued before `d` and promoted to high -> runs before `d`, both before `b`.
    calls[0].resolve(ok());
    await pa;
    await flush();
    expect(seen).toEqual([5, 7]);

    calls[1].resolve(ok());
    await Promise.all([pc1, pc2]);
    await flush();
    expect(seen).toEqual([5, 7, 8]);

    calls[2].resolve(ok());
    await pd;
    await flush();
    expect(seen).toEqual([5, 7, 8, 6]);

    calls[3].resolve(ok());
    await pb;
  });

  it('promoteCheckedStops moves a queued normal request ahead of earlier normal entries', async () => {
    const { calls } = deferredFetch();
    const seen: number[] = [];
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { points: unknown[] };
        seen.push(body.points.length);
        return origFetch(url as string, init);
      }),
    );

    const a = makeRoute(5, 100);
    const b = makeRoute(6, 100);
    const c = makeRoute(7, 100);
    const pa = checkedStopsFor(a);
    await flush();
    const pb = checkedStopsFor(b);
    const pc = checkedStopsFor(c);
    promoteCheckedStops(c);

    calls[0].resolve(ok());
    await pa;
    await flush();
    expect(seen).toEqual([5, 7]);
    calls[1].resolve(ok());
    await pc;
    await flush();
    expect(seen).toEqual([5, 7, 6]);
    calls[2].resolve(ok());
    await pb;
  });

  it('does not cache failures', async () => {
    const f = vi.fn().mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) }).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', f);
    const route = makeRoute(5, 100);
    await expect(checkedStopsFor(route)).rejects.toThrow();
    await expect(checkedStopsFor(route)).resolves.toEqual(RESPONSE);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('skips a queued request that was aborted before its turn, and does not cache it', async () => {
    const { mock, calls } = deferredFetch();
    const a = makeRoute(5, 100);
    const b = makeRoute(6, 100);
    const ctrl = new AbortController();
    const pa = checkedStopsFor(a);
    const pb = checkedStopsFor(b, ctrl.signal);
    const aborted = expect(pb).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    ctrl.abort();
    await aborted;
    calls[0].resolve(ok());
    await pa;
    await flush();
    expect(mock).toHaveBeenCalledTimes(1); // b never hit the network
    // b is not cached: asking again fetches
    const again = checkedStopsFor(b);
    await flush();
    expect(mock).toHaveBeenCalledTimes(2);
    calls[1].resolve(ok());
    await again;
  });

  it('aborts the fetch in flight when its only caller aborts', async () => {
    const { calls } = deferredFetch();
    const ctrl = new AbortController();
    const p = checkedStopsFor(makeRoute(5, 100), ctrl.signal);
    const aborted = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    ctrl.abort();
    await aborted;
    expect(calls[0].signal?.aborted).toBe(true);
  });

  it('rejects at once for an already-aborted signal', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(checkedStopsFor(makeRoute(5, 100), ctrl.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(f).not.toHaveBeenCalled();
  });
});
