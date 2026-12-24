import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import { CIVIC_2020, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { Prices, RouteCandidate } from '../../shared/types';
import { buildDrivePlan } from '../routePlan';
import { scoreRoutes } from '../routeScoring';
import { __testing, computePlan, computePlanSync, planWorkerAvailable, planWorkerReady, warmPlanWorker, type PlanComputeInput, type WorkerLike } from './client';
import { packProfile, unpackProfile } from './packProfile';
import { createWorkerState, handleMessage, trimKeys, WORKER_ROUTES, type WorkerRequest } from './worker-core';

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

describe('packProfile', () => {
  it('brings every point back as it was, also without a limit or a height', () => {
    const profile = [
      { distanceM: 0, speedMs: 0, limitMs: 11.18, elevationM: -3.2, mode: 'accelerate' as const },
      { distanceM: 30.1, speedMs: 11.18, mode: 'cruise' as const },
      { distanceM: 60, speedMs: 4.5, limitMs: 11.18, mode: 'coast' as const },
      { distanceM: 90, speedMs: 1.25, elevationM: 0, mode: 'brake' as const },
      { distanceM: 99.9, speedMs: 0, limitMs: 11.18, elevationM: 12, mode: 'stopped' as const },
    ];
    expect(unpackProfile(structuredClone(packProfile(profile)))).toStrictEqual(profile);
    expect(unpackProfile(packProfile([]))).toEqual([]);
  });
});

describe('handleMessage', () => {
  const base = (over: Partial<WorkerRequest> = {}): WorkerRequest => ({
    type: 'compute', id: 1, routes: candidates.map((route, i) => ({ key: i + 1, route })), vehicle: { key: 101, value: CIVIC_2020 }, style: DEFAULT_STYLE, prices: PRICES, signals: { key: 102, value: DEFAULT_SIGNAL_SETTINGS }, ...over,
  });

  it('computes, strips routes and indexes into candidates', () => {
    const res = handleMessage(createWorkerState(), base());
    expect(res.type).toBe('result');
    if (res.type !== 'result') return;
    const sync = computePlanSync(input());
    expect(res.scored.map((s) => candidates[s.routeIndex].id)).toEqual(sync.scored.map((s) => s.route.id));
    expect(res.scored.every((s) => !('route' in s))).toBe(true);
    expect({ ...res.plan, profile: unpackProfile(res.plan!.profile) }).toEqual(sync.plan);
  });

  it('reports missing keys and reuses cached candidates', () => {
    const st = createWorkerState();
    const keysOnly = candidates.map((_, i) => ({ key: i + 1 }));
    expect(handleMessage(st, base({ routes: keysOnly }))).toEqual({ type: 'missing', id: 1 });
    expect(handleMessage(st, base()).type).toBe('result');
    expect(handleMessage(st, base({ id: 2, routes: keysOnly })).type).toBe('result');
    // A route that joins the ones it has is the only one sent.
    const more = { ...candidates[0]!, id: 'more' };
    const res = handleMessage(st, base({ id: 3, routes: [...keysOnly, { key: 99, route: more }], preferRouteId: 'more' }));
    expect(res).toMatchObject({ type: 'result', selectedRouteId: 'more' });
  });

  it('reports a car or light settings it does not hold', () => {
    const st = createWorkerState();
    expect(handleMessage(st, base({ vehicle: { key: 101 } })).type).toBe('missing');
    handleMessage(st, base());
    expect(handleMessage(st, base({ vehicle: { key: 101 }, signals: { key: 102 } })).type).toBe('result');
    expect(handleMessage(st, base({ signals: { key: 103 } })).type).toBe('missing');
  });

  it('keeps only the last few keys (LRU)', () => {
    const st = createWorkerState();
    const route = candidates[0]!;
    for (let k = 1; k <= WORKER_ROUTES + 1; k++) handleMessage(st, base({ id: k, routes: [{ key: k, route }] }));
    expect([...st.cache.keys()]).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    handleMessage(st, base({ id: 20, routes: [{ key: 2 }] })); // touch 2
    handleMessage(st, base({ id: 21, routes: [{ key: 10, route }] }));
    expect([...st.cache.keys()]).toEqual([4, 5, 6, 7, 8, 9, 2, 10]);
  });

  it('never drops a route the request itself needs', () => {
    const many = Array.from({ length: WORKER_ROUTES + 2 }, (_, i) => i + 1);
    expect(trimKeys([90, 91], many)).toEqual({ order: many, dropped: [90, 91] });
  });

  it('returns an error response instead of throwing', () => {
    const bad = base({ style: undefined as never });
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
    expect(log[0]!.routes.map((r) => r.route)).toEqual(cands);
    expect(log[1]!.routes.map((r) => r.route)).toEqual(cands.map(() => undefined));
    expect(a.scored.length).toBe(candidates.length);
    for (const s of [...a.scored, ...b.scored]) expect(cands).toContain(s.route);
    expect(a.scored.map((s) => s.route.id)).toEqual(computePlanSync(input({ candidates: cands })).scored.map((s) => s.route.id));
    expect(a.plan).toEqual(computePlanSync(input({ candidates: cands })).plan);
  });

  it('sends only the routes the worker does not have yet', async () => {
    const log: WorkerRequest[] = [];
    __testing.setWorkerFactory(() => fakeWorker({ log }));
    const [first, ...rest] = candidates;
    await computePlan(input({ candidates: [first!] }));
    await computePlan(input({ candidates: [...candidates] }));
    await computePlan(input({ candidates: [{ ...first! }, ...rest] }));
    const sent = log.map((m) => m.routes.map((r) => !!r.route));
    expect(sent).toEqual([[true], [false, ...rest.map(() => true)], [true, ...rest.map(() => false)]]);
  });

  it('resends candidates when the worker reports a missing key', async () => {
    const log: WorkerRequest[] = [];
    let w!: ReturnType<typeof fakeWorker>;
    __testing.setWorkerFactory(() => (w = fakeWorker({ log })));
    const cands = [...candidates];
    await computePlan(input({ candidates: cands }));
    w.state.cache.clear(); // worker lost its cache
    const r = await computePlan(input({ candidates: cands }));
    expect(log.map((m) => m.routes.every((r) => r.route))).toEqual([true, false, true]);
    expect(r.scored[0].route).toBe(candidates.find((c) => c.id === r.scored[0].route.id));
  });

  it('sends the car and the light settings once, so the worker keeps the same car and its work on it', async () => {
    const log: WorkerRequest[] = [];
    let w!: ReturnType<typeof fakeWorker>;
    __testing.setWorkerFactory(() => (w = fakeWorker({ log })));
    await computePlan(input());
    const car = w.state.vehicle!.value;
    const lights = w.state.signals!.value;
    const other = candidates.at(-1)!.id;
    const r = await computePlan(input({ prices: { ...PRICES, gasUsdPerGal: 5 }, preferRouteId: other }));
    expect(r).toEqual(computePlanSync(input({ prices: { ...PRICES, gasUsdPerGal: 5 }, preferRouteId: other })));
    expect(w.state.vehicle!.value).toBe(car);
    expect(w.state.signals!.value).toBe(lights);
    // Only what is new goes over again.
    const signals = { ...DEFAULT_SIGNAL_SETTINGS, redChance: 0.9 };
    expect(await computePlan(input({ vehicle: PRIUS_2021, signals }))).toEqual(computePlanSync(input({ vehicle: PRIUS_2021, signals })));
    expect(await computePlan(input({ signals }))).toEqual(computePlanSync(input({ signals })));
    expect(log.map((m) => [!!m.vehicle.value, !!m.signals.value])).toEqual([[true, true], [false, false], [true, true], [true, false]]);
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

  it('is ready once the worker says its code has loaded, and not after it failed', () => {
    let w!: ReturnType<typeof fakeWorker>;
    __testing.setWorkerFactory(() => (w = fakeWorker({ respond: false })));
    expect(planWorkerReady()).toBe(false);
    warmPlanWorker();
    expect(planWorkerReady()).toBe(false);
    w.onmessage?.({ data: { type: 'ready' } });
    expect(planWorkerReady()).toBe(true);
    w.onerror?.(new Error('x'));
    expect(planWorkerReady()).toBe(false);
  });

  it('falls back after the 12 s timeout and ignores the late answer', async () => {
    vi.useFakeTimers();
    __testing.setWorkerFactory(() => fakeWorker({ respond: false }));
    const p = computePlan(input());
    await vi.advanceTimersByTimeAsync(12_001);
    expect(await p).toEqual(computePlanSync(input()));
  });

  it('broken input does not cost a healthy worker', async () => {
    vi.useFakeTimers();
    let w!: ReturnType<typeof fakeWorker>;
    __testing.setWorkerFactory(() => (w = fakeWorker()));
    warmPlanWorker();
    __testing.markReady();
    await expect(computePlan(input({ vehicle: undefined as never }))).rejects.toBeTruthy();
    await vi.advanceTimersByTimeAsync(12_001);
    expect(w.terminate).not.toHaveBeenCalled();
    expect(planWorkerReady()).toBe(true);
  });

  it('rejects like computePlanSync when the input itself is broken', async () => {
    await expect(computePlan(input({ vehicle: undefined as never }))).rejects.toBeTruthy();
  });
});
