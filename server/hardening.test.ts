/** Regression tests for the server review round (caches, pacing, de-dupe, validation, error shape). */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app';
import { rateLimit } from './lib/rateLimit';
import { breakerOpen, MinInterval, resetBreakers, SharedInflight, TtlLru } from './lib/routingShared';
import { leavesUnitedStates, parseLatLng, validateRouteRequest, vehicleProblem } from './routes/routing';
import { makeSyntheticRoute } from '../src/shared/fixtures/routes';
import { CIVIC_2020 } from '../src/shared/fixtures/vehicles';

describe('TtlLru', () => {
  it('purges expired entries on later writes and honours the byte budget', () => {
    const lru = new TtlLru<string>(100, 1_000, 10, (v) => v.length);
    vi.useFakeTimers();
    try {
      lru.set('a', 'xxxx');
      lru.set('b', 'yyyy');
      vi.advanceTimersByTime(6_000);
      lru.set('c', 'z');
      expect(lru.size).toBe(1);
      lru.set('d', 'zzzzzzzzz'); // 1 + 9 = 10 bytes: fits
      lru.set('e', 'q'); // over budget: evicts the oldest
      expect(lru.byteSize).toBeLessThanOrEqual(10);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('MinInterval', () => {
  it('rejects immediately when the backlog is full', async () => {
    const pace = new MinInterval(1_000, 2);
    await pace.wait();
    const second = pace.wait();
    await expect(pace.wait()).rejects.toThrow(/busy/);
    const c = new AbortController();
    c.abort();
    await expect(pace.wait(c.signal)).rejects.toThrow(/cancelled/);
    second.catch(() => undefined);
  });

  it('gives an aborted slot back so the next caller is not delayed by it', async () => {
    vi.useFakeTimers();
    try {
      const pace = new MinInterval(200, 5);
      await pace.wait();
      const c = new AbortController();
      const waiting = pace.wait(c.signal);
      c.abort();
      await expect(waiting).rejects.toThrow(/cancelled/);
      const t0 = Date.now();
      const next = pace.wait();
      await vi.advanceTimersByTimeAsync(200);
      await next;
      expect(Date.now() - t0).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SharedInflight', () => {
  it('runs identical concurrent work once and only aborts when every client left (a leaving client stops waiting at once)', async () => {
    const inflight = new SharedInflight<number>();
    let calls = 0;
    let sharedSignal: AbortSignal | undefined;
    const task = (s: AbortSignal) => {
      calls++;
      sharedSignal = s;
      return new Promise<number>((resolve) => setTimeout(() => resolve(42), 30));
    };
    const a = new AbortController();
    const b = new AbortController();
    const pa = inflight.run('k', a.signal, task);
    const pb = inflight.run('k', b.signal, task);
    a.abort();
    expect(sharedSignal?.aborted).toBe(false);
    await expect(pa).rejects.toMatchObject({ name: 'UpstreamError', provider: 'shared' });
    await expect(pb).resolves.toBe(42);
    expect(calls).toBe(1);
    expect(inflight.size).toBe(0);
  });
});

describe('validation helpers', () => {
  it('parses coordinates strictly', () => {
    expect(parseLatLng({ lat: ' ', lng: ' ' })).toBeUndefined();
    expect(parseLatLng({ lat: true, lng: false })).toBeUndefined();
    expect(parseLatLng({ lat: [1], lng: [2] })).toBeUndefined();
    expect(parseLatLng({ lat: '37.5', lng: '-122.1' })).toEqual({ lat: 37.5, lng: -122.1 });
    expect(parseLatLng({ lat: 37.5, lng: -122.1 })).toEqual({ lat: 37.5, lng: -122.1 });
  });

  it('rejects vehicles TomTom would choke on', () => {
    expect(vehicleProblem(CIVIC_2020)).toBeUndefined();
    expect(vehicleProblem({ ...CIVIC_2020, massKg: -800 })).toBe('mass');
    expect(vehicleProblem({ ...CIVIC_2020, constantSpeedConsumption: [null] })).toBe('consumption curve');
    expect(vehicleProblem({ ...CIVIC_2020, fuel: { kind: 'gasoline', unit: 'L', energyMjPerUnit: Infinity } })).toBe('fuel');
  });
});

describe('rateLimit', () => {
  it('returns 429 with Retry-After once the bucket is empty', () => {
    let t = 0;
    const limiter = rateLimit('test', { perMinute: 60, burst: 2 }, () => t);
    const statuses: number[] = [];
    const res = {
      status(code: number) {
        statusesCode = code;
        return this;
      },
      set() {
        return this;
      },
      json() {
        statuses.push(statusesCode);
        return this;
      },
    } as never;
    let statusesCode = 0;
    const req = { ip: '1.2.3.4', socket: {} } as never;
    let passed = 0;
    for (let i = 0; i < 3; i++) limiter(req, res, () => passed++);
    expect(passed).toBe(2);
    expect(statuses).toEqual([429]);
    t += 1_000; // refills one token per second at 60/min
    limiter(req, res, () => passed++);
    expect(passed).toBe(3);
    limiter.stop();
  });
  it('ignores a spoofed cf-connecting-ip unless running behind Cloudflare', () => {
    const limiter = rateLimit('test', { perMinute: 60, burst: 1 }, () => 0);
    const res = { status: () => res, set: () => res, json: () => res } as never;
    let passed = 0;
    const prev = process.env.TRUST_CF_CONNECTING_IP;
    try {
      delete process.env.TRUST_CF_CONNECTING_IP;
      for (let i = 0; i < 5; i++) limiter({ ip: '9.9.9.9', socket: {}, headers: { 'cf-connecting-ip': `10.0.0.${i}` } } as never, res, () => passed++);
      expect(passed).toBe(1);
      process.env.TRUST_CF_CONNECTING_IP = '1';
      for (let i = 0; i < 3; i++) limiter({ ip: '9.9.9.9', socket: {}, headers: { 'cf-connecting-ip': `10.0.1.${i}` } } as never, res, () => passed++);
      expect(passed).toBe(4);
    } finally {
      if (prev === undefined) delete process.env.TRUST_CF_CONNECTING_IP;
      else process.env.TRUST_CF_CONNECTING_IP = prev;
      limiter.stop();
    }
  });
});

describe('circuit breaker', () => {
  it('opens for TomTom after a second 429 (a single per-second blip does not pause everyone)', async () => {
    resetBreakers();
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response('{"error":"quota"}', { status: 429 })) as typeof fetch;
    try {
      const { fetchJson } = await import('./lib/routingShared');
      await expect(fetchJson('https://example.invalid/x', { provider: 'TomTom routing', timeoutMs: 1_000 })).rejects.toThrow();
      expect(breakerOpen('tomtom')).toBe(false);
      await expect(fetchJson('https://example.invalid/x', { provider: 'TomTom routing', timeoutMs: 1_000 })).rejects.toThrow();
      expect(breakerOpen('tomtom')).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      resetBreakers();
    }
  });

  it('TomTom routing retries a single 429 and succeeds without pausing', async () => {
    resetBreakers();
    const realFetch = globalThis.fetch;
    const prevKey = process.env.TOMTOM_API_KEY;
    process.env.TOMTOM_API_KEY = 'test-key';
    let n = 0;
    globalThis.fetch = vi.fn(async () =>
      ++n === 1 ? new Response('{"error":"rate"}', { status: 429 }) : new Response('{"routes":[]}', { status: 200 }),
    ) as typeof fetch;
    try {
      const { calculateRoute } = await import('./lib/tomtom');
      const out = await calculateRoute([{ lat: 30.27, lng: -97.74 }, { lat: 30.28, lng: -97.73 }], new URLSearchParams());
      expect(out.routes).toEqual([]);
      expect(n).toBe(2);
      expect(breakerOpen('tomtom')).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      if (prevKey === undefined) delete process.env.TOMTOM_API_KEY;
      else process.env.TOMTOM_API_KEY = prevKey;
      resetBreakers();
    }
  });
});

describe('HTTP error shape', () => {
  let base = '';
  let close = () => {};
  beforeAll(async () => {
    const server = createApp().listen(0);
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close());

  it('answers malformed JSON with ApiError JSON, no stack trace', async () => {
    const res = await fetch(`${base}/api/routes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/json/);
    const body = await res.text();
    expect(JSON.parse(body).code).toBe('BAD_REQUEST');
    expect(body).not.toMatch(/node_modules|\bat \S+ \(/);
  });

  it('answers a broken VIN encoding with 400', async () => {
    const res = await fetch(`${base}/api/vehicles/vin/%ZZ`);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('BAD_REQUEST');
  });

  it('rejects an invalid vehicle on /api/routes', async () => {
    const res = await fetch(`${base}/api/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        waypoints: [
          { lat: 37.44, lng: -122.14 },
          { lat: 37.55, lng: -122.31 },
        ],
        vehicle: { ...CIVIC_2020, massKg: '1e999' },
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Vehicle data is invalid/);
  });
});

describe('US-only geometry', () => {
  const route = (anchors: Array<[number, number]>) =>
    makeSyntheticRoute({
      id: 't',
      flavor: 'fastest',
      label: 't',
      anchors: anchors.map(([lat, lng]) => ({ lat, lng })),
      hills: [],
      baseElevationM: 0,
      speedLimitsMph: [{ untilM: 1e9, mph: 65 }],
      roads: [{ untilM: 1e9, kind: 'motorway' }],
      traffic: [],
      maneuvers: [{ distanceM: 1e9, type: 'arrive', likelyStop: true }],
      spacingM: 200,
    });

  it('flags Detroit -> Buffalo through Ontario', () => {
    expect(leavesUnitedStates(route([[42.3314, -83.0458], [42.30, -83.0], [42.55, -81.5], [42.9, -79.2], [42.8864, -78.8784]]))).toBe(true);
  });

  it('does not flag an inland US route (Detroit -> Toledo -> Columbus)', () => {
    expect(leavesUnitedStates(route([[42.3314, -83.0458], [41.6528, -83.5379], [39.9612, -82.9988]]))).toBe(false);
  });

  it('does not flag long bridges/causeways over water (Lake Pontchartrain Causeway, ~38 km)', () => {
    expect(leavesUnitedStates(route([[30.36, -90.09], [30.03, -90.15]]))).toBe(false);
  });

  it('rejects identical start and destination', async () => {
    const v = validateRouteRequest({ waypoints: [{ lat: 37.44, lng: -122.14 }, { lat: 37.44, lng: -122.14 }] });
    expect(v.ok).toBe(false);
  });
});
