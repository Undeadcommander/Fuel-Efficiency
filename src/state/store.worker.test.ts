/** Planning in the Web Worker: the page stays usable meanwhile, so everything may change before the answer comes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testing, computePlanSync, planWorkerReady, warmPlanWorker, type WorkerLike } from '../engine/planWorker/client';
import { createWorkerState, handleMessage, type WorkerRequest } from '../engine/planWorker/worker-core';
import { SAMPLE_TWISTY_DRIVE } from '../shared/fixtures/drives';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import type { RouteCandidate, RouteRequest, RouteResponse } from '../shared/types';

type RoutesOpts = { onCandidate?: (c: RouteCandidate) => void };
const routesMock = vi.fn<(body: RouteRequest, signal: AbortSignal, opts?: RoutesOpts) => Promise<RouteResponse>>();
const enrichMock = vi.fn<(body: { candidates: RouteCandidate[] }) => Promise<RouteResponse>>();
vi.mock('../api/client', () => ({
  api: {
    routes: (body: RouteRequest, signal: AbortSignal, opts?: RoutesOpts) => routesMock(body, signal, opts),
    enrichRoutes: (body: { candidates: RouteCandidate[] }) => enrichMock(body),
  },
}));

const { useAppStore, clearSessionRouteCache, clearEnrichmentCache, setRoutePrefetchEnabled, DEFAULT_PRICES, loadPlanEngine } = await import('./store');
const { DEFAULT_STYLE } = await import('../shared/style');
const { DEFAULT_SIGNAL_SETTINGS } = await import('../shared/signals');
await loadPlanEngine();

const app = () => useAppStore.getState();
const tick = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** A worker that has loaded and answers only when told to. */
let queue: Array<() => void>;
const answerOne = async () => {
  queue.shift()!();
  await tick();
};
const answerAll = async () => {
  await tick();
  for (let i = 0; queue.length; i++) {
    if (i > 50) throw new Error('planned over and over');
    await answerOne();
  }
};

function useReadyWorker(): void {
  __testing.reset();
  queue = [];
  let w!: WorkerLike;
  __testing.setWorkerFactory(() => {
    const state = createWorkerState();
    w = {
      onmessage: null,
      onerror: null,
      terminate: () => undefined,
      postMessage: (msg: WorkerRequest) => {
        const copy = structuredClone(msg);
        queue.push(() => w.onmessage?.({ data: structuredClone(handleMessage(state, copy)) }));
      },
    };
    return w;
  });
}

/** Whatever happened in between, the plan on screen is the one these routes, car, style, prices and lights give. */
function expectConsistent(): void {
  const { routes, plan, vehicle, style, prices, signals } = app();
  const want = computePlanSync({ candidates: routes.response!.candidates, vehicle: vehicle!, style, prices, signals, preferRouteId: routes.selectedRouteId });
  expect(plan).toEqual(want.plan);
  expect(plan?.routeId).toBe(routes.selectedRouteId);
  expect(routes.scored).toEqual(want.scored);
  for (const s of routes.scored) expect(routes.response!.candidates).toContain(s.route);
}

function bare(suffix = ''): RouteResponse {
  const r = structuredClone(SAMPLE_ROUTE_RESPONSE);
  for (const c of r.candidates) {
    c.id += suffix;
    c.points = c.points.map(({ lat, lng, distanceM }) => ({ lat, lng, distanceM }));
    delete c.trafficControls;
    delete c.trafficControlsUnknownSpans;
  }
  return r;
}
const enriched = (cands: RouteCandidate[]): RouteResponse => ({
  ...structuredClone(SAMPLE_ROUTE_RESPONSE),
  candidates: cands.map((c) => ({ ...structuredClone(c), points: c.points.map((p, i) => ({ ...p, elevationM: 10 + i })), trafficControls: [] })),
  warnings: [],
});

async function planned(): Promise<void> {
  routesMock.mockResolvedValueOnce(bare());
  const done = app().planRoutes();
  await answerAll();
  await done;
  await answerAll();
}

beforeEach(() => {
  routesMock.mockReset();
  routesMock.mockReturnValue(new Promise(() => undefined)); // a livelier style also asks for a livelier route
  enrichMock.mockReset();
  enrichMock.mockImplementation(async (body) => enriched(body.candidates));
  clearSessionRouteCache();
  clearEnrichmentCache();
  setRoutePrefetchEnabled(false);
  useReadyWorker();
  warmPlanWorker();
  __testing.markReady();
  expect(planWorkerReady()).toBe(true);
  useAppStore.setState({
    step: 'route',
    vehicle: CIVIC_2020,
    style: DEFAULT_STYLE,
    prices: DEFAULT_PRICES,
    signals: DEFAULT_SIGNAL_SETTINGS,
    waypoints: [
      { id: 'a', kind: 'start', label: 'Palo Alto', lat: 37.4419, lng: -122.143 },
      { id: 'b', kind: 'end', label: 'San Mateo', lat: 37.5507, lng: -122.3138 },
    ],
    fixedPath: undefined,
    departAt: undefined,
    routes: { status: 'idle', scored: [], userSelected: false },
    plan: undefined,
    trafficNotice: undefined,
  });
});

afterEach(() => {
  __testing.setWorkerFactory(undefined);
  __testing.reset();
});

describe('planning in the worker', () => {
  it('stays "loading" until the plan is there, then opens it', async () => {
    routesMock.mockResolvedValueOnce(bare());
    const done = app().planRoutes();
    await tick();
    expect(app().routes.status).toBe('loading');
    expect(app().plan).toBeUndefined();
    await answerAll();
    await done;
    expect(app().routes.status).toBe('ready');
    expect(app().step).toBe('plan');
    expectConsistent();
  });

  it('plans again with a style changed meanwhile, never showing the old one', async () => {
    routesMock.mockResolvedValueOnce(bare());
    const done = app().planRoutes();
    await tick();
    app().setExhilaration(100);
    const seen: number[] = [];
    const stop = useAppStore.subscribe((s) => s.plan && seen.push(s.plan.style.exhilaration));
    await answerAll();
    await done;
    stop();
    expect(new Set(seen)).toEqual(new Set([100]));
    expectConsistent();
  });

  it('drops the answer when the trip was edited meanwhile, and stops loading', async () => {
    routesMock.mockResolvedValueOnce(bare());
    const done = app().planRoutes();
    await tick();
    app().setWaypoints([app().waypoints[0]!, { id: 'b', kind: 'end', label: 'Redwood City', lat: 37.4852, lng: -122.2364 }]);
    await answerAll();
    await done;
    expect(app().plan).toBeUndefined();
    expect(app().routes.status).toBe('idle');
    expect(app().step).toBe('route');
  });

  it('drops the answer after Cancel', async () => {
    routesMock.mockResolvedValueOnce(bare());
    const done = app().planRoutes();
    await tick();
    app().cancelPlanning();
    await answerAll();
    await done;
    expect(app().plan).toBeUndefined();
    expect(app().routes.status).toBe('idle');
  });

  it('shows streamed routes as they come, one plan at a time, and ends on the full answer', async () => {
    const full = bare();
    let send!: (c: RouteCandidate) => void;
    let finish!: (r: RouteResponse) => void;
    routesMock.mockImplementationOnce((_b, _s, opts) => {
      send = opts!.onCandidate!;
      return new Promise((r) => (finish = r));
    });
    const done = app().planRoutes();
    await tick();
    send(structuredClone(full.candidates[0]!));
    send(structuredClone(full.candidates[1]!));
    await tick();
    expect(queue).toHaveLength(1);
    await answerAll();
    expect(app().routes).toMatchObject({ streaming: true, status: 'ready' });
    expect(app().routes.response?.candidates).toHaveLength(2);
    expectConsistent();
    // Being planned while the full answer arrives: that one counts.
    send(structuredClone(full.candidates[2]!));
    await tick();
    finish(full);
    await answerAll();
    await done;
    await answerAll();
    expect(app().routes.streaming).toBe(false);
    expect(app().routes.response?.candidates).toHaveLength(full.candidates.length);
    expect(app().routes.response?.candidates.every((c) => c.trafficControls)).toBe(true);
    expectConsistent();
  });

  it('answers a recent trip from the cache without staying "loading"', async () => {
    await planned();
    const first = app().waypoints;
    app().setWaypoints([first[0]!, { id: 'b', kind: 'end', label: 'Redwood City', lat: 37.4852, lng: -122.2364 }]);
    await planned();
    app().setWaypoints(first);
    const done = app().planRoutes();
    await tick();
    expect(app().routes.status).toBe('loading');
    await answerAll();
    await done;
    expect(routesMock).toHaveBeenCalledTimes(2);
    expect(app().routes.status).toBe('ready');
    expect(isCurrent()).toBe(true);
    expectConsistent();
  });

  it('keeps an edit made while stop signs and hills are being added', async () => {
    routesMock.mockResolvedValueOnce(bare());
    const done = app().planRoutes();
    await tick();
    await answerOne(); // the plan; its enrichment is now being planned
    await done;
    await tick();
    expect(queue.length).toBeGreaterThan(0);
    app().setPrices({ gasUsdPerGal: 9 });
    await answerAll();
    expect(app().plan).toBeDefined();
    expect(app().routes.response?.candidates.every((c) => c.trafficControls)).toBe(true);
    expectConsistent();
  });
});

const isCurrent = () => app().routes.inputsKey !== undefined && app().routes.response?.candidates.length === SAMPLE_ROUTE_RESPONSE.candidates.length;

describe('one trip after another', () => {
  const to = (label: string, lat: number, lng: number) => app().setWaypoints([app().waypoints[0]!, { id: 'b', kind: 'end', label, lat, lng }]);
  /** The first route of the trip is on screen, the others are still coming. */
  async function streamFirst(): Promise<void> {
    let send!: (c: RouteCandidate) => void;
    routesMock.mockImplementationOnce((_b, _s, opts) => {
      send = opts!.onCandidate!;
      return new Promise(() => undefined);
    });
    void app().planRoutes();
    await tick();
    send(bare().candidates[0]!);
    await answerAll();
    expect(app().routes.streaming).toBe(true);
  }

  it('asks for every route when a livelier style ends a request that was still bringing them', async () => {
    const first = app().waypoints;
    await streamFirst();
    routesMock.mockClear();
    routesMock.mockResolvedValueOnce(bare());
    app().setExhilaration(100);
    await answerAll();
    expect(routesMock).toHaveBeenCalledTimes(1);
    expect(routesMock.mock.calls[0]![0].flavors).toBeUndefined();
    expect(app().routes.partial).toBeUndefined();
    expect(app().routes.response?.candidates).toHaveLength(SAMPLE_ROUTE_RESPONSE.candidates.length);
    expectConsistent();
    // Back on it later, the kept answer is the complete one.
    to('Redwood City', 37.4852, -122.2364);
    await planned();
    app().setWaypoints(first);
    routesMock.mockClear();
    const done = app().planRoutes();
    await answerAll();
    await done;
    expect(routesMock).not.toHaveBeenCalled();
    expect(app().routes.response?.candidates).toHaveLength(SAMPLE_ROUTE_RESPONSE.candidates.length);
  });

  it.each([
    ['outside the US', () => to('Toronto', 43.6532, -79.3832)],
    ['without an end', () => app().setWaypoints([app().waypoints[0]!])],
  ])('keeps the message about a trip %s when the last trip settles', async (_name, edit) => {
    let settle!: (r: RouteResponse) => void;
    let send!: (c: RouteCandidate) => void;
    routesMock.mockImplementationOnce((_b, _s, opts) => {
      send = opts!.onCandidate!;
      return new Promise((r) => (settle = r));
    });
    const last = app().planRoutes();
    await tick();
    send(bare().candidates[0]!);
    await answerAll();
    edit();
    await app().planRoutes();
    const { error } = app().routes;
    expect(error).toBeTruthy();
    settle(bare());
    await answerAll();
    await last;
    expect(app().routes).toMatchObject({ status: 'error', streaming: false, error });
  });

  it.each([true, false])('shows an error when a cached trip can not be planned (worker loaded: %s)', async (ready) => {
    const first = app().waypoints;
    await planned();
    to('Redwood City', 37.4852, -122.2364);
    await planned();
    app().setWaypoints(first);
    if (!ready) __testing.reset();
    useAppStore.setState({ vehicle: { id: app().vehicle!.id } as never });
    const done = app().planRoutes();
    await answerAll();
    await done;
    expect(app().routes).toMatchObject({ status: 'error', streaming: false });
  });

  it('does not look for more routes for ever when a cached trip is left before its plan is made', async () => {
    const first = app().waypoints;
    await planned();
    to('Redwood City', 37.4852, -122.2364);
    await streamFirst();
    app().setWaypoints(first);
    const done = app().planRoutes();
    await tick();
    to('Mountain View', 37.3861, -122.0839);
    await answerAll();
    await done;
    expect(app().routes).toMatchObject({ status: 'ready', streaming: false });
  });

  it('shows the error of a trip planned while the last one was still coming in', async () => {
    await streamFirst();
    enrichMock.mockClear();
    to('Redwood City', 37.4852, -122.2364);
    routesMock.mockRejectedValueOnce(new Error('Server 500'));
    await app().planRoutes();
    expect(app().routes).toMatchObject({ status: 'error', streaming: false, error: 'Server 500' });
    expect(enrichMock).not.toHaveBeenCalled();
  });

  it('never keeps a half-loaded answer as the answer for that trip', async () => {
    const first = app().waypoints;
    let enrich!: () => void;
    enrichMock.mockImplementationOnce((body) => new Promise((r) => (enrich = () => r(enriched(body.candidates)))));
    await streamFirst();
    routesMock.mockRejectedValueOnce(new Error('Server 500'));
    void app().planRoutes({ isRefresh: true });
    enrich();
    await answerAll();
    expect(app().routes).toMatchObject({ status: 'ready', streaming: false });
    to('Redwood City', 37.4852, -122.2364);
    await planned();
    app().setWaypoints(first);
    routesMock.mockClear();
    await planned();
    expect(routesMock).toHaveBeenCalledTimes(1);
    expect(app().routes.response?.candidates).toHaveLength(SAMPLE_ROUTE_RESPONSE.candidates.length);
  });
});

describe('while the worker has not loaded', () => {
  const slow = (on: boolean) =>
    Object.defineProperty(globalThis.navigator, 'connection', { configurable: true, value: on ? { effectiveType: '3g', downlink: 0.05, rtt: 1200 } : undefined });
  afterEach(() => slow(false));

  it('plans a style change at once, and on a very slow link never downloads the worker for it', async () => {
    await planned();
    __testing.reset();
    const made = vi.fn();
    __testing.setWorkerFactory(() => {
      made();
      return { onmessage: null, onerror: null, terminate: () => undefined, postMessage: () => undefined };
    });
    slow(true);
    // A style the same routes serve: nothing to wait for.
    app().setExhilaration(0);
    expect(app().plan?.style.exhilaration).toBe(0);
    expect(made).not.toHaveBeenCalled();
    // The route picked right after a style change stays: nothing is still being planned that would replace it.
    const pick = app().routes.scored[0]!.route.id;
    expect(app().preparePick(pick)).toBeUndefined();
    app().selectRoute(pick);
    await tick();
    expect(app().routes.selectedRouteId).toBe(pick);
    expectConsistent();
    // Elsewhere it is fetched for the next plan, once.
    slow(false);
    app().setPrices({ gasUsdPerGal: 4 });
    app().setPrices({ gasUsdPerGal: 5 });
    expect(made).toHaveBeenCalledTimes(1);
    expect(app().plan).toBeDefined();
    expectConsistent();
  });
});

describe('picking a route', () => {
  it('has the plan ready before the pick, which then shows at once', async () => {
    await planned();
    const other = app().routes.scored[1]!.route.id;
    const before = app();
    const ready = app().preparePick(other)!;
    await tick();
    expect(app()).toBe(before);
    await answerAll();
    expect(await ready).toBe(other);
    app().selectRoute(other);
    expect(app().routes).toMatchObject({ selectedRouteId: other, userSelected: true });
    expect(queue).toHaveLength(0);
    expectConsistent();
  });

  it('follows the same road when a refresh replaced the route meanwhile', async () => {
    await planned();
    const old = app().routes.scored[1]!.route;
    routesMock.mockResolvedValueOnce(bare('-new'));
    const done = app().planRoutes({ isRefresh: true, fresh: true });
    await tick(); // the worker has the refresh first
    const ready = app().preparePick(old.id)!;
    await answerAll();
    await done;
    const id = (await ready)!;
    expect(id).toBe(`${old.id}-new`);
    app().selectRoute(id);
    expect(app().routes.selectedRouteId).toBe(id);
    expectConsistent();
  });

  it('is dropped when another trip arrived meanwhile, though its routes have the same ids', async () => {
    await planned();
    const other = app().routes.scored[1]!.route.id;
    useAppStore.setState({ departAt: '2031-05-01T08:00:00.000Z' });
    routesMock.mockResolvedValueOnce(bare());
    const done = app().planRoutes();
    await tick(); // the worker has the new trip first
    const ready = app().preparePick(other)!;
    await answerAll();
    await done;
    expect(app().routes.scored.some((s) => s.route.id === other)).toBe(true);
    expect(await ready).toBeUndefined();
  });

  it('never shows a prepared plan made for other settings', async () => {
    await planned();
    const other = app().routes.scored[1]!.route.id;
    const ready = app().preparePick(other)!;
    await answerAll();
    await ready;
    app().setExhilaration(100);
    app().selectRoute(other);
    expect(app().plan?.style.exhilaration).toBe(100);
    await answerAll();
    expect(app().routes.selectedRouteId).toBe(other);
    expectConsistent();
  });

  it('keeps a route picked while a style change is being planned', async () => {
    await planned();
    const other = app().routes.scored.at(-1)!.route.id;
    app().setExhilaration(100);
    await tick();
    app().selectRoute(other);
    await answerAll();
    expect(app().routes.selectedRouteId).toBe(other);
    expectConsistent();
  });
});

describe('planning a found drive', () => {
  it('opens the plan once it is made', async () => {
    useAppStore.setState({ step: 'drives' });
    const done = app().planDrive(SAMPLE_TWISTY_DRIVE);
    await tick();
    expect(app().step).toBe('drives');
    app().setExhilaration(100);
    await answerAll();
    expect(await done).toBe(true);
    expect(app().step).toBe('plan');
    expect(app().plan?.style.exhilaration).toBe(100);
    await answerAll();
    expectConsistent();
  });

  it('goes to the route step when the plan can not be made', async () => {
    useAppStore.setState({ step: 'drives' });
    routesMock.mockRejectedValueOnce(new Error('Server 500'));
    const broken = structuredClone(SAMPLE_TWISTY_DRIVE);
    broken.route.maneuvers = null as never;
    broken.route.trafficDelayS = null as never;
    const done = app().planDrive(broken);
    await answerAll();
    expect(await done).toBe(false);
    expect(app().step).toBe('route');
    expect(app().routes.error).toBe('Server 500');
  });

  it('gives way when the user left meanwhile', async () => {
    useAppStore.setState({ step: 'drives' });
    const done = app().planDrive(SAMPLE_TWISTY_DRIVE);
    await tick();
    app().setStep('route');
    await answerAll();
    expect(await done).toBe(false);
    expect(app().step).toBe('route');
    expect(app().plan).toBeUndefined();
  });
});
