/** TomTom routing resilience: jittered single retry, recognizable "unavailable" error, and error classifiers. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBreakers, UpstreamError } from './routingShared';
import {
  calculateRoute,
  describeRoutingError,
  isNoRouteError,
  isTomTomUnavailable,
  resetTomTomPacer,
  TomTomUnavailableError,
} from './tomtom';
import { resetTomTomUsage } from './tomtomUsage';

const A = { lat: 37.44, lng: -122.14 };
const B = { lat: 37.55, lng: -122.31 };

let sentAt: number[] = [];
let t0 = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1_800_000_000_000 });
  t0 = Date.now();
  sentAt = [];
  process.env.TOMTOM_API_KEY = 'test-key';
  resetBreakers();
  resetTomTomUsage();
  resetTomTomPacer();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete process.env.TOMTOM_API_KEY;
  resetTomTomPacer();
});

function reply(s: number, body?: unknown): Response {
  return new Response(JSON.stringify(body ?? (s === 200 ? { routes: [] } : { error: 'x' })), {
    status: s,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockStatuses(status: (n: number) => number | Response) {
  let n = 0;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    sentAt.push(Date.now() - t0);
    const s = status(++n);
    return typeof s === 'number' ? reply(s) : s;
  });
}

const route = (signal?: AbortSignal) => calculateRoute([A, B], new URLSearchParams(), { signal });

describe('calculateRoute retry', () => {
  it('retries a 429 once after 1100 ms plus jitter (0..700)', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchSpy = mockStatuses((n) => (n === 1 ? 429 : 200));
    const p = route();
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(p).resolves.toEqual({ routes: [] });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(1_100 + 350);
    expect(sentAt[1] - sentAt[0]).toBeLessThan(1_100 + 350 + 100);
  });

  it('spreads concurrent retries apart with jitter', async () => {
    const rolls = [0, 0.99];
    let r = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => rolls[r++ % rolls.length]);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      sentAt.push(Date.now() - t0);
      // 503 rather than 429: two 429s inside 15 s open the breaker (covered below), which would mask the jitter.
      return reply(sentAt.length <= 2 ? 503 : 200);
    });
    const all = Promise.allSettled([route(), route()]);
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await all;
    expect(res.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled']);
    const retries = sentAt.slice(2).sort((a, b) => a - b);
    expect(retries[1] - retries[0]).toBeGreaterThan(300);
  });

  it('retries a 503 once after 400 ms plus jitter (0..400)', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchSpy = mockStatuses((n) => (n === 1 ? 503 : 200));
    const p = route();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(p).resolves.toEqual({ routes: [] });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const gap = sentAt[1] - sentAt[0];
    expect(gap).toBeGreaterThanOrEqual(600);
    expect(gap).toBeLessThan(700);
  });

  it('gives up after one retry (503 twice -> the 503 is thrown)', async () => {
    const fetchSpy = mockStatuses(() => 503);
    const p = route();
    const settled = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(3_000);
    const err = await settled;
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(503);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('retries a network time-out (UpstreamError without status) once', async () => {
    let n = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      sentAt.push(Date.now() - t0);
      if (++n === 1) throw new TypeError('fetch failed');
      return reply(200);
    });
    const p = route();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(p).resolves.toEqual({ routes: [] });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it.each([400, 403, 404])('does not retry a %i', async (status) => {
    const fetchSpy = mockStatuses(() => status);
    const settled = route().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(3_000);
    const err = await settled;
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(status);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not retry when the signal is already aborted after a failed call', async () => {
    const ac = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      ac.abort();
      return reply(429);
    });
    const settled = route(ac.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(3_000);
    const err = await settled;
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(429);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('stops waiting (and never re-sends) when aborted during the retry pause', async () => {
    const ac = new AbortController();
    const fetchSpy = mockStatuses(() => 429);
    const settled = route(ac.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(200);
    ac.abort();
    await vi.advanceTimersByTimeAsync(3_000);
    const err = await settled;
    expect(err).toBeInstanceOf(UpstreamError);
    expect(describeRoutingError(err)).toBe('aborted');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not retry a request that timed out (a hung upstream would only hang again)', async () => {
    vi.useRealTimers(); // fetchJson's AbortSignal.timeout runs on the real clock
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const s = init?.signal as AbortSignal;
          s.addEventListener('abort', () => reject(s.reason), { once: true });
        }),
    );
    const err = await calculateRoute([A, B], new URLSearchParams(), { timeoutMs: 40 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).message).toMatch(/did not answer within/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not retry a cancelled request (aborted mid-flight)', async () => {
    const ac = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      ac.abort();
      throw (init?.signal as AbortSignal).reason ?? new Error('aborted');
    });
    const settled = route(ac.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(3_000);
    const err = await settled;
    expect(describeRoutingError(err)).toBe('aborted');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('TomTomUnavailableError', () => {
  it('is thrown (not a plain Error) when the key is missing, without calling fetch', async () => {
    delete process.env.TOMTOM_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const err = await route().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TomTomUnavailableError);
    expect((err as Error).name).toBe('TomTomUnavailableError');
    expect((err as Error).message).toBe('TomTom is not configured');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is thrown when the breaker is open after two 429s', async () => {
    mockStatuses(() => 429);
    const settled = route().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await settled).toBeInstanceOf(UpstreamError); // first 429 + retry 429 opens the breaker
    const err = await route().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TomTomUnavailableError);
  });
});

describe('error classifiers', () => {
  const up = (status?: number, code?: string, message = 'x') => new UpstreamError(message, 'TomTom routing', status, code);

  it('isTomTomUnavailable: unavailable error, 403 and 429 only', () => {
    expect(isTomTomUnavailable(new TomTomUnavailableError())).toBe(true);
    expect(isTomTomUnavailable(up(403))).toBe(true);
    expect(isTomTomUnavailable(up(429))).toBe(true);
    expect(isTomTomUnavailable(up(400, 'MAP_MATCHING_FAILURE'))).toBe(false);
    expect(isTomTomUnavailable(up(503))).toBe(false);
    expect(isTomTomUnavailable(up())).toBe(false);
    expect(isTomTomUnavailable(new Error('TomTom is not configured'))).toBe(false);
    expect(isTomTomUnavailable(undefined)).toBe(false);
  });

  it('isNoRouteError: HTTP 400 and known no-route provider codes', () => {
    expect(isNoRouteError(up(400))).toBe(true);
    expect(isNoRouteError(up(400, 'MAP_MATCHING_FAILURE'))).toBe(true);
    expect(isNoRouteError(up(404, 'NO_ROUTE_FOUND'))).toBe(true);
    expect(isNoRouteError(up(500, 'CANNOT_RESTORE_BASEROUTE'))).toBe(true);
    expect(isNoRouteError(up(429, 'NO_ROUTE_FOUND'))).toBe(false);
    expect(isNoRouteError(up(503))).toBe(false);
    expect(isNoRouteError(up())).toBe(false);
    expect(isNoRouteError(new TomTomUnavailableError())).toBe(false);
    expect(isNoRouteError(new Error('boom'))).toBe(false);
  });

  it('describeRoutingError: short, log-safe summaries', () => {
    expect(describeRoutingError(up(429))).toBe('429');
    expect(describeRoutingError(up(400, 'MAP_MATCHING_FAILURE'))).toBe('400 MAP_MATCHING_FAILURE');
    expect(describeRoutingError(up(undefined, undefined, 'TomTom routing did not answer within 15 s'))).toBe('timeout');
    expect(describeRoutingError(up(undefined, undefined, 'TomTom routing request was cancelled'))).toBe('aborted');
    expect(describeRoutingError(up(undefined, undefined, 'TomTom routing is unreachable ([url])'))).toBe('unreachable');
    expect(describeRoutingError(new TomTomUnavailableError())).toBe('unavailable');
    expect(describeRoutingError(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe('aborted');
    expect(describeRoutingError('weird')).toBe('error');
  });

  it('describeRoutingError never leaks a URL or key (even from a hostile provider code)', () => {
    const out = describeRoutingError(up(400, 'https://api.tomtom.com/x?key=SECRET', 'https://api.tomtom.com/x?key=SECRET'));
    expect(out).toBe('400');
    expect(out).not.toMatch(/SECRET|key=|https?:/);
  });
});
