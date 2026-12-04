/** TomTom routing dispatch: a 2-3 call plan goes out as one burst under the 5 QPS free-tier limit. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBreakers } from './routingShared';
import { calculateRoute, resetTomTomPacer, ROUTE_QPS_LIMIT } from './tomtom';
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

function mockTomTom(status: (n: number) => number = () => 200) {
  let n = 0;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    sentAt.push(Date.now() - t0);
    const s = status(++n);
    return new Response(JSON.stringify(s === 200 ? { routes: [] } : { error: 'x' }), {
      status: s,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

describe('TomTom routing pacer', () => {
  it('sends a 3-call plan within ~50 ms (was 0/220/440 ms)', async () => {
    mockTomTom();
    const q = new URLSearchParams();
    const all = Promise.all([calculateRoute([A, B], q), calculateRoute([A, B], q), calculateRoute([A, B], q)]);
    await vi.advanceTimersByTimeAsync(100);
    await all;
    expect(sentAt).toHaveLength(3);
    expect(Math.max(...sentAt)).toBeLessThanOrEqual(50);
  });

  it('two plans back to back never exceed the per-second limit', async () => {
    mockTomTom();
    const q = new URLSearchParams();
    const all = Promise.all(Array.from({ length: 6 }, () => calculateRoute([A, B], q)));
    await vi.advanceTimersByTimeAsync(2_000);
    await all;
    expect(sentAt).toHaveLength(6);
    for (const t of sentAt) expect(sentAt.filter((u) => u >= t && u < t + 1_000).length).toBeLessThanOrEqual(ROUTE_QPS_LIMIT);
    expect(ROUTE_QPS_LIMIT).toBeLessThan(5); // under TomTom's 5 QPS free tier
  });

  it('still retries a 429 once after a pause', async () => {
    mockTomTom((n) => (n === 1 ? 429 : 200));
    const p = calculateRoute([A, B], new URLSearchParams());
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(p).resolves.toEqual({ routes: [] });
    expect(sentAt).toHaveLength(2);
    expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(1_000);
  });
});
