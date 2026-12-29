/** Latency features: streamed candidates, speculative prefetch, enrichment reuse by geometry, two-phase refresh. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import type { RouteCandidate, RouteRequest, RouteResponse } from '../shared/types';

type RoutesOpts = { fresh?: boolean; enrich?: 'none'; onCandidate?: (c: RouteCandidate) => void };
const routesMock = vi.fn<(body: RouteRequest, signal: AbortSignal, opts?: RoutesOpts) => Promise<RouteResponse>>();
const enrichMock = vi.fn<(body: { candidates: RouteCandidate[] }, signal?: AbortSignal) => Promise<RouteResponse>>();
vi.mock('../api/client', () => ({
  api: {
    routes: (body: RouteRequest, signal: AbortSignal, opts?: RoutesOpts) => routesMock(body, signal, opts),
    enrichRoutes: (body: { candidates: RouteCandidate[] }, signal?: AbortSignal) => enrichMock(body, signal),
  },
}));

const { useAppStore, clearSessionRouteCache, clearEnrichmentCache, setRoutePrefetchEnabled, geometryKey, DEFAULT_PRICES, loadPlanEngine, keepTripOnLeave, restoreTripAfterReload } = await import('./store');
const { DEFAULT_STYLE } = await import('../shared/style');
const { DEFAULT_SIGNAL_SETTINGS } = await import('../shared/signals');
const { loadDrivePlanView } = await import('../lazyScreens');
// In the app, entering the Route step preloads the plan engine and the plan's screen before the user clicks Plan.
await Promise.all([loadPlanEngine(), loadDrivePlanView()]);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Phase-1 answer: no elevation, no traffic controls. */
function bare(): RouteResponse {
  const r = structuredClone(SAMPLE_ROUTE_RESPONSE);
  for (const c of r.candidates) {
    c.points = c.points.map(({ lat, lng, distanceM }) => ({ lat, lng, distanceM }));
    delete c.trafficControls;
    delete c.trafficControlsUnknownSpans;
  }
  return r;
}

/** Phase-2 answer for the given candidates: elevation + an empty (known) control list. */
function enrichedFor(cands: RouteCandidate[]): RouteResponse {
  return {
    ...structuredClone(SAMPLE_ROUTE_RESPONSE),
    candidates: cands.map((c) => ({
      ...structuredClone(c),
      points: c.points.map((p, i) => ({ ...p, elevationM: 10 + i })),
      trafficControls: [],
    })),
    warnings: [],
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  routesMock.mockReset();
  enrichMock.mockReset();
  enrichMock.mockImplementation(async (body) => enrichedFor(body.candidates));
  clearSessionRouteCache();
  clearEnrichmentCache();
  setRoutePrefetchEnabled(false);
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
  vi.useRealTimers();
  setRoutePrefetchEnabled(false);
});

describe('streamed candidates', () => {
  it('shows the first streamed route as a plan before the full answer arrives', async () => {
    const full = bare();
    const d = deferred<RouteResponse>();
    routesMock.mockImplementationOnce((_b, _s, opts) => {
      expect(opts?.onCandidate).toBeTypeOf('function');
      queueMicrotask(() => opts!.onCandidate!(structuredClone(full.candidates[0])));
      return d.promise;
    });
    const pending = useAppStore.getState().planRoutes();
    await flush();
    let s = useAppStore.getState();
    expect(s.routes.status).toBe('ready');
    expect(s.routes.streaming).toBe(true);
    expect(s.routes.response?.candidates).toHaveLength(1);
    expect(s.plan).toBeDefined();
    expect(s.step).toBe('plan');

    d.resolve(full);
    await pending;
    s = useAppStore.getState();
    expect(s.routes.streaming).toBe(false);
    expect(s.routes.response?.candidates).toHaveLength(full.candidates.length);
  });

  it('starts the move to the plan once, however many routes arrive before it runs', async () => {
    const full = bare();
    const updates: Array<() => void> = [];
    const start = vi.fn((cb: () => void) => {
      updates.push(cb);
      return { ready: Promise.resolve(), finished: Promise.resolve() };
    });
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', { startViewTransition: start, documentElement: { dataset: {} }, querySelectorAll: () => [] });
    try {
      routesMock.mockImplementationOnce(async (_b, _s, opts) => {
        for (const c of full.candidates.slice(0, 2)) opts!.onCandidate!(structuredClone(c));
        return full;
      });
      await useAppStore.getState().planRoutes();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      updates[0]();
      expect(useAppStore.getState().step).toBe('plan');
      // The next plan moves again.
      useAppStore.setState({ step: 'route' });
      routesMock.mockResolvedValueOnce(full);
      await useAppStore.getState().planRoutes({ fresh: true });
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      updates[1]();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('stays on the form when Cancel or another place is picked while the plan is about to open', async () => {
    const start = vi.fn((cb: () => void) => {
      cb();
      return { ready: Promise.resolve(), finished: Promise.resolve() };
    });
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', { startViewTransition: start, documentElement: { dataset: {} }, querySelectorAll: () => [] });
    const settle = () => new Promise((r) => setTimeout(r, 20));
    /** A plan arrives; `then` happens before its screen opens. */
    const plan = async (then: () => void) => {
      let had = false;
      const stop = useAppStore.subscribe((s) => {
        if (had || !s.plan || s.routes.status !== 'ready') return;
        had = true;
        queueMicrotask(then);
      });
      useAppStore.setState({ step: 'route', plan: undefined });
      routesMock.mockResolvedValueOnce(bare());
      await useAppStore.getState().planRoutes({ fresh: true });
      await settle();
      stop();
      expect(had).toBe(true);
    };
    try {
      await plan(() => useAppStore.getState().cancelPlanning());
      expect(useAppStore.getState().step).toBe('route');
      await plan(() => useAppStore.setState({ step: 'drives' }));
      expect(useAppStore.getState().step).toBe('drives');
      await plan(() => {
        useAppStore.getState().setStep('drives');
        useAppStore.getState().setStep('route');
      });
      expect(useAppStore.getState().step).toBe('route'); // there and back
      expect(start).not.toHaveBeenCalled(); // it would cut the other screen's animation short
      await plan(() => undefined);
      expect(useAppStore.getState().step).toBe('plan');
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('starts enriching the first streamed route right away and reuses it for the final answer', async () => {
    const full = bare();
    const d = deferred<RouteResponse>();
    routesMock.mockImplementationOnce((_b, _s, opts) => {
      queueMicrotask(() => opts!.onCandidate!(structuredClone(full.candidates[0])));
      return d.promise;
    });
    const pending = useAppStore.getState().planRoutes();
    await flush();
    expect(enrichMock).toHaveBeenCalledTimes(1);
    expect(enrichMock.mock.calls[0][0].candidates.map((c) => c.id)).toEqual([full.candidates[0].id]);
    await flush();
    d.resolve(full);
    await pending;
    await flush();
    // The streamed route's enrichment is reused; only the others are requested.
    const requested = enrichMock.mock.calls.flatMap((c) => c[0].candidates.map((x) => x.id));
    expect(requested.filter((id) => id === full.candidates[0].id)).toHaveLength(1);
    const first = useAppStore.getState().routes.response!.candidates.find((c) => c.id === full.candidates[0].id)!;
    expect(first.trafficControls).toEqual([]);
    expect(first.points[0].elevationM).toBe(10);
  });

  it('keeps the streamed plan on screen when the rest of the answer fails', async () => {
    const full = bare();
    routesMock.mockImplementationOnce(async (_b, _s, opts) => {
      opts!.onCandidate!(structuredClone(full.candidates[0]));
      throw new Error('Route planning failed. Please try again.');
    });
    await useAppStore.getState().planRoutes();
    const s = useAppStore.getState();
    expect(s.routes.status).toBe('ready');
    expect(s.routes.refreshError).toMatch(/failed/);
    expect(s.plan).toBeDefined();
  });

  it('does not stream refreshes (the finished answer replaces the plan in one step)', async () => {
    routesMock.mockResolvedValueOnce(bare());
    await useAppStore.getState().planRoutes();
    routesMock.mockResolvedValueOnce(bare());
    await useAppStore.getState().planRoutes({ isRefresh: true, fresh: true });
    expect(routesMock.mock.calls[1][2]?.onCandidate).toBeUndefined();
    // Two-phase refresh: phase 1 only (enrich happens separately).
    expect(routesMock.mock.calls[1][2]?.enrich).toBe('none');
  });
});

describe('the route on screen stays', () => {
  const app = () => useAppStore.getState();
  /** Streams the routes one by one with the plan open, the one that suits the style least first. */
  async function streamed() {
    const full = bare();
    routesMock.mockResolvedValueOnce(structuredClone(full));
    await app().planRoutes();
    const worst = app().routes.scored.at(-1)!.route.id;
    clearSessionRouteCache();
    useAppStore.setState({ step: 'plan', plan: undefined, routes: { status: 'idle', scored: [], userSelected: false } });
    const d = deferred<RouteResponse>();
    let send!: (c: RouteCandidate) => void;
    routesMock.mockImplementationOnce((_b, _s, opts) => ((send = opts!.onCandidate!), d.promise));
    const done = app().planRoutes();
    await flush();
    const first = full.candidates.find((c) => c.id === worst)!;
    return { full, first, send: (c: RouteCandidate) => send(structuredClone(c)), finish: async (r = full) => (d.resolve(structuredClone(r)), await done, await flush()) };
  }

  it('when better ones and their stop signs arrive, and through a refresh', async () => {
    const { full, first, send, finish } = await streamed();
    send(first);
    await flush();
    for (const c of full.candidates) if (c !== first) send(c);
    await finish();
    expect(app().routes.scored[0]!.route.id).not.toBe(first.id);
    expect(app().plan?.routeId).toBe(first.id);
    expect(app().routes.userSelected).toBe(false);
    routesMock.mockResolvedValueOnce(bare());
    await app().planRoutes({ isRefresh: true });
    expect(app().plan?.routeId).toBe(first.id);
    // Another style is a new question.
    app().restyle();
    await flush();
    expect(app().plan?.routeId).toBe(app().routes.scored[0]!.route.id);
  });

  it('for good once touched, picked or refreshed; until then the plan may still move', async () => {
    const { full, first, send, finish } = await streamed();
    send(first);
    await flush();
    expect(app().routes.unsettled).toBe(true);
    send(full.candidates.find((c) => c !== first)!);
    await flush();
    expect(app().routes.unsettled).toBe(true);
    app().settleRoute();
    await finish();
    expect(app().routes.unsettled).toBe(false);

    const again = await streamed();
    again.send(again.first);
    await flush();
    await again.finish();
    expect(app().routes.unsettled).toBe(true);
    routesMock.mockResolvedValueOnce(bare());
    await app().planRoutes({ isRefresh: true });
    expect(app().routes.unsettled).toBeFalsy();
    expect(app().plan?.routeId).toBe(again.first.id);
  });

  it('when planning is cancelled, or a refresh fails', async () => {
    const { first, send } = await streamed();
    send(first);
    await flush();
    app().cancelPlanning();
    expect(app().routes).toMatchObject({ status: 'ready', unsettled: false });

    const again = await streamed();
    again.send(again.first);
    await flush();
    await again.finish();
    expect(app().routes.unsettled).toBe(true);
    routesMock.mockRejectedValueOnce(new Error('offline'));
    await app().planRoutes({ isRefresh: true });
    expect(app().routes).toMatchObject({ status: 'ready', unsettled: false, refreshError: 'offline' });
  });

  it('when the full answer has it under another name', async () => {
    const { full, first, send, finish } = await streamed();
    send(first);
    await flush();
    const renamed = { ...full, candidates: full.candidates.map((c) => (c === first ? { ...c, id: 'copy', label: 'Via another road' } : c)) };
    await finish(renamed);
    expect(app().plan?.routeId).toBe('copy');
  });

  it('after a reload: the plan opens on it, not on the first to arrive', async () => {
    const { full, first, send, finish } = await streamed();
    send(first);
    await finish();
    app().selectRoute(first.id);
    const store = new Map<string, string>();
    vi.stubGlobal('window', { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
    keepTripOnLeave();
    clearSessionRouteCache();
    useAppStore.setState({ step: 'route', waypoints: [], plan: undefined, routes: { status: 'idle', scored: [], userSelected: false } });
    const d = deferred<RouteResponse>();
    let again!: (c: RouteCandidate) => void;
    routesMock.mockImplementationOnce((_b, _s, opts) => ((again = opts!.onCandidate!), d.promise));
    restoreTripAfterReload();
    vi.unstubAllGlobals();
    await flush();
    expect(app().step).toBe('plan');
    again(structuredClone(full.candidates.find((c) => c !== first)!));
    await flush();
    expect(app().plan).toBeUndefined();
    again(structuredClone(first));
    await flush();
    expect(app().plan?.routeId).toBe(first.id);
    expect(app().routes.unsettled).toBe(false);
    d.resolve(structuredClone(full));
    await flush();
    await vi.waitFor(() => expect(app().routes.streaming).toBe(false));
    expect(app().plan?.routeId).toBe(first.id);
    expect(app().routes.userSelected).toBe(true);
  });

  it('after a reload: routes held back for it are shown when the rest of the answer fails', async () => {
    const { full, first, send, finish } = await streamed();
    send(first);
    await finish();
    const store = new Map<string, string>();
    vi.stubGlobal('window', { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
    keepTripOnLeave();
    clearSessionRouteCache();
    useAppStore.setState({ step: 'route', waypoints: [], plan: undefined, routes: { status: 'idle', scored: [], userSelected: false } });
    const other = full.candidates.find((c) => c !== first)!;
    routesMock.mockImplementationOnce(async (_b, _s, opts) => {
      opts!.onCandidate!(structuredClone(other));
      throw new Error('Route planning failed. Please try again.');
    });
    restoreTripAfterReload();
    vi.unstubAllGlobals();
    await vi.waitFor(() => expect(app().routes.status).toBe('ready'));
    await vi.waitFor(() => expect(app().routes.streaming).toBe(false));
    expect(app().plan?.routeId).toBe(other.id);
    expect(app().routes.refreshError).toMatch(/failed/);
  });

  it('after a reload: also from an answer already at hand, and only until another is picked', async () => {
    const { first, send, finish } = await streamed();
    send(first);
    await finish();
    app().selectRoute(first.id);
    const store = new Map<string, string>();
    vi.stubGlobal('window', { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
    keepTripOnLeave();
    const blank = { step: 'plan' as const, plan: undefined, routes: { status: 'idle' as const, scored: [], userSelected: false } };
    useAppStore.setState({ ...blank, waypoints: [] });
    restoreTripAfterReload();
    vi.unstubAllGlobals();
    await vi.waitFor(() => expect(app().routes.status).toBe('ready'));
    expect(routesMock).toHaveBeenCalledTimes(2); // none for the reload
    expect(app().plan?.routeId).toBe(first.id);
    expect(app().routes.userSelected).toBe(true);
    useAppStore.setState(blank);
    await app().planRoutes();
    expect(app().plan?.routeId).toBe(app().routes.scored[0]!.route.id);
    expect(app().routes.userSelected).toBe(false);
  });

  it('after a reload: with the routes it had, without asking the server', async () => {
    const { first, send, finish } = await streamed();
    send(first);
    await finish();
    const store = new Map<string, string>();
    vi.stubGlobal('window', { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
    vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => '/assets/index-1.js' }) });
    const fetched = (minutesAgo: number) => {
      const fetchedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      const { routes } = app();
      useAppStore.setState({ routes: { ...routes, response: { ...routes.response!, fetchedAt }, lastFetchedAt: fetchedAt } });
    };
    const reload = async () => {
      clearSessionRouteCache();
      useAppStore.setState({ step: 'route', waypoints: [], plan: undefined, routes: { status: 'idle', scored: [], userSelected: false } });
      restoreTripAfterReload();
      await vi.waitFor(() => expect(app().routes.status).toBe('ready'));
    };
    try {
      fetched(1);
      keepTripOnLeave();
      const asked = routesMock.mock.calls.length;
      const before = app().routes.lastFetchedAt;
      await reload();
      expect(routesMock).toHaveBeenCalledTimes(asked);
      expect(app().plan?.routeId).toBe(first.id);
      expect(app().routes.lastFetchedAt).toBe(before); // so old traffic is fetched again when it is due
      // Another version of the app may not understand them.
      keepTripOnLeave();
      vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => '/assets/index-2.js' }) });
      routesMock.mockResolvedValueOnce(bare());
      await reload();
      expect(routesMock).toHaveBeenCalledTimes(asked + 1);
      // Nor is hours-old traffic brought back, however recently the page was left.
      fetched(61);
      keepTripOnLeave();
      routesMock.mockResolvedValueOnce(bare());
      await reload();
      expect(routesMock).toHaveBeenCalledTimes(asked + 2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('or the plan says that it is gone', async () => {
    const { full, first, send, finish } = await streamed();
    send(first);
    await finish();
    const rest = bare();
    routesMock.mockResolvedValueOnce({ ...rest, candidates: rest.candidates.filter((c) => c.id !== first.id) });
    await app().planRoutes({ isRefresh: true });
    expect(app().plan?.routeId).not.toBe(first.id);
    expect(app().trafficNotice?.message).toContain(`"${full.candidates.find((c) => c.id === first.id)!.label}" is no longer among the routes`);
  });

  it('but not for another trip, when that is refreshed', async () => {
    const { first, send, finish } = await streamed();
    send(first);
    await finish();
    expect(app().plan?.routeId).toBe(first.id);
    useAppStore.setState({ waypoints: app().waypoints.map((w) => (w.id === 'b' ? { ...w, lat: w.lat + 0.01 } : w)) });
    routesMock.mockResolvedValueOnce(bare());
    await app().planRoutes({ isRefresh: true });
    expect(app().plan?.routeId).toBe(app().routes.scored[0]!.route.id);
    expect(app().plan?.routeId).not.toBe(first.id);
  });
});

describe('enrichment reuse by geometry', () => {
  it('keys differ for two roads with the same ends, length, point count and midpoint', () => {
    const a = structuredClone(SAMPLE_ROUTE_RESPONSE.candidates[0]);
    const b = structuredClone(a);
    const i = Math.max(1, (a.points.length >> 2));
    b.points[i] = { ...b.points[i], lat: b.points[i].lat + 0.001 };
    expect(geometryKey(a, undefined)).not.toBe(geometryKey(b, undefined));
    expect(geometryKey(a, undefined)).toBe(geometryKey(structuredClone(a), undefined));
    expect(geometryKey(a, undefined)).not.toBe(geometryKey(a, '2026-12-09T08:00:00Z'));
  });

  it('a refresh that returns the same roads gets stop signs and elevation back without a new enrich call', async () => {
    routesMock.mockResolvedValueOnce(bare());
    await useAppStore.getState().planRoutes();
    await flush();
    const callsAfterFirst = enrichMock.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    routesMock.mockResolvedValueOnce(bare());
    await useAppStore.getState().planRoutes({ isRefresh: true, silent: true, fresh: true });
    await flush();
    expect(enrichMock.mock.calls.length).toBe(callsAfterFirst);
    for (const c of useAppStore.getState().routes.response!.candidates) {
      expect(c.trafficControls).toEqual([]);
    }
  });

  it('enriches the selected route on its own first', async () => {
    // Hold enrichment open: once it lands, re-scoring may (correctly) pick another best route.
    enrichMock.mockImplementation(() => new Promise<RouteResponse>(() => undefined));
    routesMock.mockResolvedValueOnce(bare());
    await useAppStore.getState().planRoutes();
    const selectedId = useAppStore.getState().routes.selectedRouteId;
    expect(enrichMock.mock.calls[0][0].candidates.map((c) => c.id)).toEqual([selectedId]);
  });
});

describe('speculative prefetch', () => {
  it('fetches as soon as the trip is complete; pressing Plan joins the in-flight request', async () => {
    vi.useFakeTimers();
    setRoutePrefetchEnabled(true);
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    const s0 = useAppStore.getState();
    s0.setWaypoints([...s0.waypoints]);
    await vi.advanceTimersByTimeAsync(400);
    expect(routesMock).toHaveBeenCalledTimes(1);

    const pending = useAppStore.getState().planRoutes();
    d.resolve(bare());
    await pending;
    expect(routesMock).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().routes.status).toBe('ready');
    expect(useAppStore.getState().step).toBe('plan');
  });

  it('a finished prefetch answers Plan instantly from the cache', async () => {
    vi.useFakeTimers();
    setRoutePrefetchEnabled(true);
    routesMock.mockResolvedValueOnce(bare());
    const s0 = useAppStore.getState();
    s0.setWaypoints([...s0.waypoints]);
    await vi.advanceTimersByTimeAsync(400);
    await useAppStore.getState().planRoutes();
    expect(routesMock).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().plan).toBeDefined();
  });

  it('an edit before the prefetch finishes aborts it and prefetches the new trip', async () => {
    vi.useFakeTimers();
    setRoutePrefetchEnabled(true);
    const signals: AbortSignal[] = [];
    routesMock.mockImplementation((_b, signal) => {
      signals.push(signal);
      return new Promise(() => undefined);
    });
    const s0 = useAppStore.getState();
    s0.setWaypoints([...s0.waypoints]);
    await vi.advanceTimersByTimeAsync(400);
    useAppStore.getState().setWaypoints([
      s0.waypoints[0],
      { id: 'c', kind: 'end', label: 'Redwood City', lat: 37.4852, lng: -122.2364 },
    ]);
    await vi.advanceTimersByTimeAsync(400);
    expect(routesMock).toHaveBeenCalledTimes(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
  });

  it.each([
    ['nothing with Save-Data', { saveData: true }, 0],
    ['only the routes on a very slow link', { effectiveType: '3g', downlink: 0.05, rtt: 1200 }, 1],
  ])('fetches %s', async (_name, connection, requests) => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { ...navigator, onLine: true, connection });
    try {
      setRoutePrefetchEnabled(true);
      routesMock.mockResolvedValue(bare());
      const s0 = useAppStore.getState();
      s0.setWaypoints([...s0.waypoints]);
      await vi.advanceTimersByTimeAsync(400);
      expect(routesMock).toHaveBeenCalledTimes(requests);
      expect(enrichMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not prefetch an incomplete or invalid trip', async () => {
    vi.useFakeTimers();
    setRoutePrefetchEnabled(true);
    useAppStore.getState().setWaypoints([{ id: 'a', kind: 'start', label: 'Palo Alto', lat: 37.4419, lng: -122.143 }]);
    await vi.advanceTimersByTimeAsync(400);
    useAppStore.getState().setWaypoints([
      { id: 'a', kind: 'start', label: 'Toronto', lat: 43.65, lng: -79.38 },
      { id: 'b', kind: 'end', label: 'Buffalo', lat: 42.88, lng: -78.87 },
    ]);
    await vi.advanceTimersByTimeAsync(400);
    expect(routesMock).not.toHaveBeenCalled();
  });
});
