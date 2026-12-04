/** WindowPacer / MinInterval: FIFO sliding-window pacing without slot leaks on abort. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MinInterval, UpstreamError, WindowPacer } from './routingShared';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1_800_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Records the fake time each wait() resolves at (relative to t0). */
function track(pace: WindowPacer, n: number, signals: Array<AbortSignal | undefined> = []) {
  const t0 = Date.now();
  const at: Array<number | 'rejected'> = Array.from({ length: n }, () => -1);
  const all = Array.from({ length: n }, (_, i) =>
    pace.wait(signals[i]).then(
      () => (at[i] = Date.now() - t0),
      () => (at[i] = 'rejected'),
    ),
  );
  return { at, all: Promise.all(all) };
}

describe('MinInterval (queue-based)', () => {
  it('serves callers FIFO, one interval apart', async () => {
    const pace = new MinInterval(1_000, 8);
    const { at, all } = track(pace, 3);
    await vi.advanceTimersByTimeAsync(2_500);
    await all;
    expect(at).toEqual([0, 1_000, 2_000]);
  });

  it('an aborted waiter in the MIDDLE of the queue gives its slot back (no leaked interval)', async () => {
    const pace = new MinInterval(1_000, 8);
    const middle = new AbortController();
    const { at, all } = track(pace, 4, [undefined, undefined, middle.signal, undefined]);
    await vi.advanceTimersByTimeAsync(10);
    middle.abort(); // a cancelled hedge that was still pacing
    await vi.advanceTimersByTimeAsync(3_000);
    await all;
    // The old pacer only returned the LAST reserved slot, so the 4th caller started at 3 s.
    expect(at).toEqual([0, 1_000, 'rejected', 2_000]);
  });

  it('every waiter aborted leaves the pacer idle: the next caller only waits out the current interval', async () => {
    const pace = new MinInterval(1_000, 8);
    await pace.wait();
    const ac = new AbortController();
    const waits = Array.from({ length: 5 }, () => pace.wait(ac.signal).catch((e: unknown) => e));
    ac.abort();
    for (const e of await Promise.all(waits)) expect(e).toBeInstanceOf(UpstreamError);
    expect(pace.queued).toBe(0);
    const { at, all } = track(pace, 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await all;
    expect(at[0]).toBeLessThanOrEqual(1_000);
  });

  it('caps the backlog with a pacer (503) rejection', async () => {
    const pace = new MinInterval(1_000, 2);
    await pace.wait();
    const second = pace.wait();
    await expect(pace.wait()).rejects.toMatchObject({ provider: 'pacer', status: 503 });
    await vi.advanceTimersByTimeAsync(1_000);
    await second;
  });
});

describe('WindowPacer (sliding window burst)', () => {
  it('lets a burst of `limit` calls go at once (min gap apart), then holds the rest to the window', async () => {
    const pace = new WindowPacer(4, 1_000, 24, 25);
    const { at, all } = track(pace, 6);
    await vi.advanceTimersByTimeAsync(1_200);
    await all;
    expect(at).toEqual([0, 25, 50, 75, 1_000, 1_025]);
  });

  it('never starts more than `limit` calls in any window, even under a steady stream', async () => {
    const pace = new WindowPacer(4, 1_000, 100, 25);
    const { at, all } = track(pace, 20);
    await vi.advanceTimersByTimeAsync(6_000);
    await all;
    const times = at as number[];
    for (const t of times) expect(times.filter((u) => u >= t && u < t + 1_000).length).toBeLessThanOrEqual(4);
  });

  it('an aborted queued caller does not use a window slot', async () => {
    const pace = new WindowPacer(2, 1_000, 10);
    const ac = new AbortController();
    const { at, all } = track(pace, 4, [undefined, undefined, ac.signal, undefined]);
    await vi.advanceTimersByTimeAsync(10);
    ac.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    await all;
    expect(at).toEqual([0, 0, 'rejected', 1_000]);
  });
});
