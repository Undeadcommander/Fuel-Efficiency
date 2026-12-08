import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import { CIVIC_2020, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { Prices, RouteCandidate } from '../../shared/types';
import { buildDrivePlan } from '../routePlan';
import { scoreRoutes } from '../routeScoring';
import { __testing, computePlan, computePlanSync, planWorkerAvailable, type PlanComputeInput, type WorkerLike } from './client';
import { createWorkerState, handleMessage, WORKER_CACHE_KEYS, type WorkerRequest } from './worker-core';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };
const candidates = SAMPLE_ROUTE_RESPONSE.candidates;

function input(over: Partial<PlanComputeInput> = {}): PlanComputeInput {
  return { candidates, vehicle: CIVIC_2020, style: DEFAULT_STYLE, prices: PRICES, signals: DEFAULT_SIGNAL_SETTINGS, ...over };
}

/** In-process fake worker running the real handleMessage; structured-clones messages like a real worker. */
function fakeWorker(opts: { log?: WorkerRequest[]; respond?: boolean; throwOnPost?: boolean } = {}): WorkerLike & { state: ReturnType<typeof createWorkerState> } {
  const state = createWorkerState();
  const w: WorkerLike & { state: typeof state } = {
    state,
    onmessage: null,
    onerror: null,
    terminate: vi.fn(),
    postMessage(msg) {
      if (opts.throwOnPost) throw new Error('boom');
      const cloned = structuredClone(msg);
      opts.log?.push(msg);
      if (opts.respond === false) return;
      const res = handleMessage(state, cloned);
      queueMicrotask(() => w.onmessage?.({ data: structuredClone(res) }));
    },
  };
  return w;
}

describe('computePlanSync', () => {
  it('matches scoreRoutes + buildDrivePlan', () => {
    const style = withExhilaration(DEFAULT_STYLE, 70);
    const r = computePlanSync(input({ style, vehicle: PRIUS_2021 }));
    const scored = scoreRoutes(candidates, PRIUS_2021, style, PRICES, DEFAULT_SIGNAL_SETTINGS);
    expect(r.scored).toEqual(scored);
    expect(r.selectedRouteId).toBe(scored[0].route.id);
    expect(r.plan).toEqual(buildDrivePlan(scored[0].route, PRIUS_2021, style, PRICES, DEFAULT_SIGNAL_SETTINGS));
  });

  it('honours preferRouteId when present, else falls back to the best', () => {
    const best = scoreRoutes(candidates, CIVIC_2020, DEFAULT_STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    const other = best[best.length - 1].route.id;
    expect(computePlanSync(input({ preferRouteId: other })).selectedRouteId).toBe(other);
    expect(computePlanSync(input({ preferRouteId: 'nope' })).selectedRouteId).toBe(best[0].route.id);
  });

  it('handles empty candidates', () => {
    expect(computePlanSync(input({ candidates: [] }))).toEqual({ scored: [], selectedRouteId: undefined, plan: undefined });
  });
});

describe('handleMessage', () => {
  const base = (over: Partial<WorkerRequest> = {}): WorkerRequest => ({
    type: 'compute', id: 1, key: 1, candidates, vehicle: CIVIC_2020, style: DEFAULT_STYLE, prices: PRICES, signals: DEFAULT_SIGNAL_SETTINGS, ...over,
  });

  it('computes, strips routes and indexes into candidates', () => {
    const res = handleMessage(createWorkerState(), base());
    expect(res.type).toBe('result');
    if (res.type !== 'result') return;
    const sync = computePlanSync(input());
    expect(res.scored.map((s) => candidates[s.routeIndex].id)).toEqual(sync.scored.map((s) => s.route.id));
    expect(res.scored.every((s) => !('route' in s))).toBe(true);
    expect(res.plan).toEqual(sync.plan);
  });

  it('reports missing keys and reuses cached candidates', () => {
    const st = createWorkerState();
    expect(handleMessage(st, base({ candidates: undefined }))).toEqual({ type: 'missing', id: 1, key: 1 });
    expect(handleMessage(st, base()).type).toBe('result');
    expect(handleMessage(st, base({ id: 2, candidates: undefined })).type).toBe('result');
  });

  it('keeps only the last few keys (LRU)', () => {
    const st = createWorkerState();
    for (let k = 1; k <= WORKER_CACHE_KEYS + 1; k++) handleMessage(st, base({ id: k, key: k, candidates: [candidates[0]] }));
    expect([...st.cache.keys()]).toEqual([2, 3, 4]);
    handleMessage(st, base({ id: 9, key: 2, candidates: undefined })); // touch 2
    handleMessage(st, base({ id: 10, key: 5, candidates: [candidates[0]] }));
    expect([...st.cache.keys()]).toEqual([4, 2, 5]);
  });

  it('returns an error response instead of throwing', () => {
    const bad = base({ vehicle: undefined as never });
    const res = handleMessage(createWorkerState(), bad);
    expect(res.type).toBe('error');
  });
});

describe('computePlan', () => {
  beforeEach(() => __testing.reset());
  afterEach(() => {
    __testing.setWorkerFactory(undefined);
    __testing.reset();
    vi.useRealTimers();
  });

  it('falls back to sync when Worker is undefined', async () => {
    expect(typeof Worker).toBe('undefined');
    expect(planWorkerAvailable()).toBe(false);
    const r = await computePlan(input());
    expect(r).toEqual(computePlanSync(input()));
  });

  it('uses the worker, re-attaches original route objects, sends candidates once', async () => {
    const log: WorkerRequest[] = [];
    __testing.setWorkerFactory(() => fakeWorker({ log }));
    expect(planWorkerAvailable()).toBe(true);
    const cands: RouteCandidate[] = [...candidates];
    const a = await computePlan(input({ candidates: cands }));
    const b = await computePlan(input({ candidates: cands, style: withExhilaration(DEFAULT_STYLE, 80) }));
    expect(log).toHaveLength(2);
    expect(log[0].candidates).toBe(cands);
    expect(log[1].candidates).toBeUndefined();
    expect(a.scored.length).toBe(candidates.length);
    for (const s of [...a.scored, ...b.scored]) expect(cands).toContain(s.route);
    expect(a.scored.map((s) => s.route.id)).toEqual(computePlanSync(input({ candidates: cands })).scored.map((s) => s.route.id));
    expect(a.plan).toEqual(computePlanSync(input({ candidates: cands })).plan);
  });

  it('sends a new candidates array again', async () => {
    const log: WorkerRequest[] = [];
    __testing.setWorkerFactory(() => fakeWorker({ log }));
    await computePlan(input({ candidates: [...candidates] }));
    await computePlan(input({ candidates: [...candidates] }));
    expect(log.map((m) => !!m.candidates)).toEqual([true, true]);
  });

  it('resends candidates when the worker reports a missing key', async () => {
    const log: WorkerRequest[] = [];
    let w!: ReturnType<typeof fakeWorker>;
    __testing.setWorkerFactory(() => (w = fakeWorker({ log })));
    const cands = [...candidates];
    await computePlan(input({ candidates: cands }));
    w.state.cache.clear(); // worker lost its cache
    const r = await computePlan(input({ candidates: cands }));
    expect(log.map((m) => !!m.candidates)).toEqual([true, false, true]);
    expect(r.scored[0].route).toBe(candidates.find((c) => c.id === r.scored[0].route.id));
  });

  it('falls back when the worker errors, and disables after repeated failures', async () => {
    __testing.setWorkerFactory(() => fakeWorker({ throwOnPost: true }));
    for (let i = 0; i < 3; i++) expect(await computePlan(input())).toEqual(computePlanSync(input()));
    expect(__testing.isDisabled()).toBe(true);
    expect(planWorkerAvailable()).toBe(false);
  });

  it('falls back on an onerror event', async () => {
    let w!: ReturnType<typeof fakeWorker>;
    __testing.setWorkerFactory(() => (w = fakeWorker({ respond: false })));
    const p = computePlan(input());
    w.onerror?.(new Error('x'));
    expect(await p).toEqual(computePlanSync(input()));
  });

  it('falls back after the 5 s timeout and ignores the late answer', async () => {
    vi.useFakeTimers();
    __testing.setWorkerFactory(() => fakeWorker({ respond: false }));
    const p = computePlan(input());
    await vi.advanceTimersByTimeAsync(5001);
    expect(await p).toEqual(computePlanSync(input()));
  });

  it('rejects like computePlanSync when the input itself is broken', async () => {
    await expect(computePlan(input({ vehicle: undefined as never }))).rejects.toBeTruthy();
  });
});
