/** Regression tests for the client review round: races, failed refreshes, stale notices, saved data. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import type { RouteResponse } from '../shared/types';

const routesMock = vi.fn<(...args: unknown[]) => Promise<RouteResponse>>();
vi.mock('../api/client', () => ({ api: { routes: (...args: unknown[]) => routesMock(...args) } }));

const { useAppStore, clearSessionRouteCache, isUsableVehicle, isPlanStale, requestThrillLevel, DEFAULT_PRICES } = await import('./store');
const { pickedScreen } = await import('./store');
const { DEFAULT_STYLE } = await import('../shared/style');
const { DEFAULT_SIGNAL_SETTINGS, sanitizeSignalSettings, signalKey, stopChance, stopWaitS } = await import('../shared/signals');

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const fresh = () => structuredClone(SAMPLE_ROUTE_RESPONSE);

beforeEach(() => {
  routesMock.mockReset();
  clearSessionRouteCache();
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
    tripUndo: undefined,
  });
});

async function planOnce() {
  routesMock.mockResolvedValueOnce(fresh());
  await useAppStore.getState().planRoutes();
}

describe('planRoutes races', () => {
  it('builds the plan with the style the user picked while the request was in flight', async () => {
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    const pending = useAppStore.getState().planRoutes();
    useAppStore.getState().setExhilaration(100);
    d.resolve(fresh());
    await pending;
    expect(useAppStore.getState().plan?.style.exhilaration).toBe(100);
  });

  it('keeps a route the user picked during a refresh', async () => {
    await planOnce();
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    const pending = useAppStore.getState().planRoutes({ isRefresh: true });
    const notBest = useAppStore.getState().routes.scored[1].route.id;
    useAppStore.getState().selectRoute(notBest);
    d.resolve(fresh());
    await pending;
    expect(useAppStore.getState().routes.selectedRouteId).toBe(notBest);
  });
});

describe('a second change of style while the first one is fetched', () => {
  it('fetches every route again, so none stays from before "Avoid highways"', async () => {
    await planOnce();
    const app = () => useAppStore.getState();
    app().setStep('plan');
    routesMock.mockReturnValueOnce(deferred<RouteResponse>().promise);
    app().setStylePreferences({ avoidHighways: true });
    routesMock.mockResolvedValueOnce(fresh());
    app().setExhilaration(100);
    expect(routesMock).toHaveBeenCalledTimes(3);
    const { flavors, style } = routesMock.mock.calls[2][0] as { flavors?: string[]; style: { preferences: { avoidHighways: boolean } } };
    expect(style.preferences.avoidHighways).toBe(true);
    expect(flavors).toBeUndefined();
    await vi.waitFor(() => expect(app().routes.fetchedFor).toEqual({ avoidHighways: true, avoidTolls: false, thrill: 'high' }));
  });
});

describe('trip edited while a plan is in flight (audit regressions)', () => {
  const moveEnd = () =>
    useAppStore.getState().setWaypoints([
      useAppStore.getState().waypoints[0],
      { id: 'b', kind: 'end', label: 'Redwood City', lat: 37.4852, lng: -122.2364 },
    ]);

  it('leaves "loading" when the late answer is dropped, so the user can plan again', async () => {
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    const pending = useAppStore.getState().planRoutes();
    expect(useAppStore.getState().routes.status).toBe('loading');
    moveEnd();
    d.resolve(fresh());
    await pending;
    expect(useAppStore.getState().routes.status).toBe('idle');
    expect(useAppStore.getState().routes.response).toBeUndefined();
  });

  it('leaves "loading" when the dropped request fails, keeping the previous plan usable', async () => {
    await planOnce();
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    const pending = useAppStore.getState().planRoutes({ fresh: true });
    moveEnd();
    d.reject(new Error('boom'));
    await pending;
    const s = useAppStore.getState();
    expect(s.routes.status).toBe('ready');
    expect(s.routes.error).toBeUndefined();
    expect(isPlanStale(s)).toBe(true);
  });
});

describe('taking a point away', () => {
  it('clears the plan and its routes, while a moved point keeps them as the old plan', async () => {
    await planOnce();
    const [a, b] = useAppStore.getState().waypoints;
    useAppStore.getState().setWaypoints([a, { ...b, lat: b.lat + 0.1 }]);
    expect(useAppStore.getState().plan).toBeDefined();
    useAppStore.getState().setWaypoints([a, { ...b, lat: NaN, lng: NaN, label: '' }]);
    const s = useAppStore.getState();
    expect(s.plan).toBeUndefined();
    expect(s.routes).toEqual({ status: 'idle', scored: [], userSelected: false });
    expect(s.waypoints[0]).toEqual(a);
  });
});

describe('undoing a change to the points', () => {
  const app = () => useAppStore.getState();
  const undo = { note: 'Destination cleared.', from: 'list' as const };
  const clearEnd = () => app().setWaypoints([app().waypoints[0], { ...app().waypoints[1], lat: NaN, lng: NaN, label: '' }], undo);

  it('puts the point back with the plan it cleared, without asking for routes again', async () => {
    await planOnce();
    const { waypoints, routes } = app();
    const second = routes.scored[1].route.id;
    app().selectRoute(second);
    clearEnd();
    expect(app().plan).toBeUndefined();
    app().undoTrip();
    expect(app().waypoints).toEqual(waypoints);
    expect(app().plan?.routeId).toBe(second);
    expect(app().routes).toMatchObject({ status: 'ready', selectedRouteId: second, userSelected: true });
    expect(isPlanStale(app())).toBe(false);
    expect(app().tripUndo).toBeUndefined();
    expect(routesMock).toHaveBeenCalledTimes(1);
  });

  it('puts back only the point once a setting changed', async () => {
    await planOnce();
    const { waypoints } = app();
    clearEnd();
    app().setPrices({ gasUsdPerGal: 9 });
    app().undoTrip();
    expect(app().waypoints).toEqual(waypoints);
    expect(app().plan).toBeUndefined();
    expect(app().routes.status).toBe('idle');
  });

  it('drops the answer of a refresh that was running when the point went', async () => {
    await planOnce();
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    const pending = app().planRoutes({ isRefresh: true });
    clearEnd();
    app().undoTrip();
    expect(app().routes.status).toBe('ready');
    const { response } = app().routes;
    d.resolve(fresh());
    await pending;
    expect(app().routes.response).toBe(response);
    expect(app().routes.status).toBe('ready');
  });

  it('asks again for the routes of a new style that were on their way when the point went', async () => {
    await planOnce();
    app().setStep('plan');
    routesMock.mockReturnValueOnce(deferred<RouteResponse>().promise);
    app().setStylePreferences({ avoidHighways: true });
    expect(routesMock).toHaveBeenCalledTimes(2);
    clearEnd();
    routesMock.mockResolvedValueOnce(fresh());
    app().undoTrip();
    expect(app().plan).toBeDefined();
    expect(routesMock).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(app().routes.fetchedFor?.avoidHighways).toBe(true));
    expect(app().routes.status).toBe('ready');
  });

  it('asks again for the rest of the routes when only some had arrived', async () => {
    await planOnce();
    app().setStep('plan');
    useAppStore.setState({ routes: { ...app().routes, partial: true } });
    clearEnd();
    routesMock.mockResolvedValueOnce(fresh());
    app().undoTrip();
    expect(routesMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(app().routes.partial).toBeFalsy());
  });

  it('stays on the road on screen when the rest of the routes arrive after an undo', async () => {
    await planOnce();
    app().setStep('plan');
    const second = app().routes.scored[1].route;
    app().selectRoute(second.id);
    useAppStore.setState({ routes: { ...app().routes, partial: true, userSelected: false } });
    clearEnd();
    routesMock.mockResolvedValueOnce(fresh());
    app().undoTrip();
    await vi.waitFor(() => expect(app().routes.partial).toBeFalsy());
    expect(app().plan?.routeId).toBe(second.id);
  });

  it('asks for the rest of the routes on the way back to the plan after an undo on the start screen', async () => {
    await planOnce();
    app().setStep('route');
    useAppStore.setState({ routes: { ...app().routes, partial: true } });
    clearEnd();
    app().undoTrip();
    expect(routesMock).toHaveBeenCalledTimes(1);
    routesMock.mockResolvedValueOnce(fresh());
    app().setStep('plan');
    expect(routesMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(app().routes.partial).toBeFalsy());
  });

  it('ends the offer when a refresh plans the changed trip, not when it only updates the traffic', async () => {
    await planOnce();
    app().setWaypoints([...app().waypoints], undo);
    routesMock.mockResolvedValueOnce(fresh());
    await app().planRoutes({ isRefresh: true, fresh: true });
    expect(app().tripUndo).toBeDefined();
    app().setWaypoints([app().waypoints[0], { ...app().waypoints[1], lat: 37.6 }], undo);
    routesMock.mockResolvedValueOnce(fresh());
    await app().planRoutes({ isRefresh: true, fresh: true });
    expect(app().tripUndo).toBeUndefined();
  });

  it('asks for the routes of a style picked while the trip was changed, once the change is undone', async () => {
    await planOnce();
    app().setStep('plan');
    app().setWaypoints([...app().waypoints].reverse(), undo);
    app().setStylePreferences({ avoidHighways: true });
    expect(routesMock).toHaveBeenCalledTimes(1);
    routesMock.mockResolvedValueOnce(fresh());
    app().undoTrip();
    expect(isPlanStale(app())).toBe(false);
    expect(routesMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(app().routes.fetchedFor?.avoidHighways).toBe(true));
  });

  it('keeps the offer when a label is refined, and the refined label when undone', () => {
    const [a, b] = app().waypoints;
    app().setWaypoints([a, { ...b, lat: 37.6, label: 'Dropped pin' }], undo);
    app().setWaypoints([{ ...a, label: 'Palo Alto, CA' }, app().waypoints[1]]);
    expect(app().tripUndo).toBeDefined();
    app().undoTrip();
    expect(app().waypoints).toEqual([{ ...a, label: 'Palo Alto, CA' }, b]);
  });

  it('ends the offer with another change, a new plan or another screen', async () => {
    const moved = () => app().setWaypoints([app().waypoints[0], { ...app().waypoints[1], lat: app().waypoints[1].lat + 0.01 }], undo);
    moved();
    app().setWaypoints([...app().waypoints].reverse());
    expect(app().tripUndo).toBeUndefined();
    moved();
    app().setStep('route');
    expect(app().tripUndo).toBeDefined();
    app().setStep('drives');
    expect(app().tripUndo).toBeUndefined();
    moved();
    await planOnce();
    expect(app().tripUndo).toBeUndefined();
  });
});

describe('planInputsKey with fixed paths', () => {
  it('tells apart two paths with the same length, start and end', async () => {
    const { planInputsKey } = await import('./store');
    const start = { lat: 37.44, lng: -122.14 };
    const a = [start, { lat: 37.45, lng: -122.15 }, { lat: 37.46, lng: -122.13 }, start];
    const b = [start, { lat: 37.43, lng: -122.12 }, { lat: 37.42, lng: -122.16 }, start];
    const base = { waypoints: [], departAt: undefined };
    expect(planInputsKey({ ...base, fixedPath: a })).not.toBe(planInputsKey({ ...base, fixedPath: b }));
    expect(planInputsKey({ ...base, fixedPath: a })).toBe(planInputsKey({ ...base, fixedPath: a.map((p) => ({ ...p })) }));
  });
});

describe('failed refresh', () => {
  it('keeps the last plan usable and flags the error separately', async () => {
    await planOnce();
    routesMock.mockRejectedValueOnce(new Error('Route planning failed'));
    await useAppStore.getState().planRoutes({ isRefresh: true });
    const s = useAppStore.getState();
    expect(s.routes.status).toBe('ready');
    expect(s.routes.refreshError).toMatch(/failed/);
    expect(s.plan).toBeDefined();
  });

  it('a new plan clears the refresh error and old traffic notice', async () => {
    await planOnce();
    useAppStore.setState({ trafficNotice: { at: 'x', kind: 'route-changed', message: 'old' } });
    routesMock.mockRejectedValueOnce(new Error('boom'));
    await useAppStore.getState().planRoutes({ isRefresh: true });
    await planOnce();
    const s = useAppStore.getState();
    expect(s.routes.refreshError).toBeUndefined();
    expect(s.trafficNotice).toBeUndefined();
  });
});

describe('navigation', () => {
  it('does not open the plan just before a screen the user has already picked', async () => {
    pickedScreen.waiting = true;
    await planOnce();
    pickedScreen.waiting = false;
    expect(useAppStore.getState().step).toBe('route');
    expect(useAppStore.getState().plan).toBeDefined();
  });

  it('only jumps to the plan if the user is still on the route step', async () => {
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    const pending = useAppStore.getState().planRoutes();
    useAppStore.getState().setStep('style');
    d.resolve(fresh());
    await pending;
    expect(useAppStore.getState().step).toBe('style');
    await planOnce();
    useAppStore.getState().setStep('route');
    await planOnce();
    expect(useAppStore.getState().step).toBe('plan');
  });

  it('cancel restores the previous state instead of leaving it loading', async () => {
    await planOnce();
    routesMock.mockReturnValueOnce(new Promise(() => {}));
    void useAppStore.getState().planRoutes();
    expect(useAppStore.getState().routes.status).toBe('loading');
    useAppStore.getState().cancelPlanning();
    expect(useAppStore.getState().routes.status).toBe('ready');
  });
});

describe('settings that change the server request', () => {
  it('re-fetch silently when avoid-highways changes', async () => {
    await planOnce();
    routesMock.mockResolvedValueOnce(fresh());
    useAppStore.getState().setStylePreferences({ avoidHighways: true });
    await vi.waitFor(() => expect(routesMock).toHaveBeenCalledTimes(2));
    const body = routesMock.mock.calls[1][0] as { style: { preferences: { avoidHighways: boolean } } };
    expect(body.style.preferences.avoidHighways).toBe(true);
  });

  it('do not re-fetch for a style change inside the same thrill bucket', async () => {
    await planOnce();
    useAppStore.getState().setExhilaration(40);
    expect(routesMock).toHaveBeenCalledTimes(1);
  });

  it('re-fetch when the slider moves into a style that needs the thrilling route, not when it leaves one', async () => {
    // Eco (default) plans skip the thrilling TomTom call; Balanced and up need it.
    await planOnce();
    expect(useAppStore.getState().routes.fetchedFor).toEqual({ avoidHighways: false, avoidTolls: false, thrill: 'off' });
    routesMock.mockResolvedValue(fresh());
    useAppStore.getState().setExhilaration(50);
    await vi.waitFor(() => expect(routesMock).toHaveBeenCalledTimes(2));
    expect((routesMock.mock.calls[1][0] as { style: { exhilaration: number } }).style.exhilaration).toBe(50);
    await vi.waitFor(() => expect(useAppStore.getState().routes.fetchedFor?.thrill).toBe('normal'));
    // Back to Eco: the plan already has every candidate an Eco request returns, so no new TomTom calls.
    useAppStore.getState().setExhilaration(25);
    // ...and returning to Balanced reuses the thrilling route the plan was fetched with.
    useAppStore.getState().setExhilaration(60);
    expect(routesMock).toHaveBeenCalledTimes(2);
    // Spirited asks TomTom for a hillier, curvier thrilling route (incremental single-flavor fetch!).
    useAppStore.getState().setExhilaration(80);
    await vi.waitFor(() => expect(routesMock).toHaveBeenCalledTimes(3));
    expect((routesMock.mock.calls[2][0] as { flavors?: string[] }).flavors).toEqual(['thrilling']);
  });

  it('keeps the road on screen until the routes for a new style arrive, so it changes once', async () => {
    await planOnce();
    const state = () => useAppStore.getState();
    const before = state().routes.selectedRouteId;
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    state().setExhilaration(100);
    expect(state().style.exhilaration).toBe(100);
    const seen: unknown[] = [];
    const stop = useAppStore.subscribe((s, old) => void (s.plan !== old.plan && seen.push(s.plan?.style.exhilaration)));
    expect(state().plan?.routeId).toBe(before);
    d.resolve(fresh());
    await vi.waitFor(() => expect(state().plan?.routeId).not.toBe(before));
    stop();
    expect(seen).toEqual([100]);
  });

  it('shows the best route it has when the routes for a new style are slow or fail', async () => {
    await planOnce();
    const state = () => useAppStore.getState();
    const followed = () => state().plan?.style.exhilaration === 100 && state().plan?.routeId === state().routes.scored[0].route.id;
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise);
    vi.useFakeTimers();
    try {
      state().setExhilaration(100);
      expect(followed()).toBe(false);
      vi.advanceTimersByTime(3000);
      expect(followed()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    d.reject(new Error('offline'));
    await vi.waitFor(() => expect(state().routes.refreshError).toBe('offline'));
    state().setExhilaration(25);
    routesMock.mockRejectedValueOnce(new Error('offline'));
    state().setExhilaration(100);
    expect(followed()).toBe(false);
    await vi.waitFor(() => expect(followed()).toBe(true));
  });

  it('re-fetch when "prefer twisty roads" is switched on at an Eco level', async () => {
    await planOnce();
    routesMock.mockResolvedValueOnce(fresh());
    useAppStore.getState().setStylePreferences({ preferTwistyRoads: true });
    await vi.waitFor(() => expect(routesMock).toHaveBeenCalledTimes(2));
  });

  it('do not re-fetch when the user is not on the plan step; the next explicit plan uses the new style', async () => {
    await planOnce();
    for (const step of ['route', 'style', 'vehicle'] as const) {
      useAppStore.setState({ step });
      useAppStore.getState().setStylePreferences({ avoidHighways: true });
      useAppStore.getState().setStylePreferences({ avoidHighways: false });
      useAppStore.getState().setExhilaration(100);
      useAppStore.getState().setExhilaration(0);
    }
    expect(routesMock).toHaveBeenCalledTimes(1);
    useAppStore.getState().setStylePreferences({ avoidTolls: true });
    routesMock.mockResolvedValueOnce(fresh());
    await useAppStore.getState().planRoutes();
    expect((routesMock.mock.calls[1][0] as { style: { preferences: { avoidTolls: boolean } } }).style.preferences.avoidTolls).toBe(true);
  });

  it('do not re-fetch when the trip was edited after planning (stale plan)', async () => {
    await planOnce();
    expect(useAppStore.getState().step).toBe('plan');
    const [a] = useAppStore.getState().waypoints;
    useAppStore.getState().setWaypoints([a, { id: 'c', kind: 'end', label: 'Philadelphia', lat: 39.9526, lng: -75.1652 }]);
    expect(isPlanStale(useAppStore.getState())).toBe(true);
    useAppStore.getState().setStylePreferences({ avoidHighways: true });
    useAppStore.getState().setExhilaration(100);
    expect(routesMock).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().style.preferences.avoidHighways).toBe(true);
    expect(useAppStore.getState().style.exhilaration).toBe(100);
  });

  it('catches up with one silent re-fetch when the user returns to the plan step after changing avoid settings elsewhere', async () => {
    await planOnce();
    useAppStore.getState().setStep('style');
    useAppStore.getState().setStylePreferences({ avoidTolls: true });
    expect(routesMock).toHaveBeenCalledTimes(1);
    routesMock.mockResolvedValueOnce(fresh());
    useAppStore.getState().setStep('plan');
    await vi.waitFor(() => expect(routesMock).toHaveBeenCalledTimes(2));
    expect((routesMock.mock.calls[1][0] as { style: { preferences: { avoidTolls: boolean } } }).style.preferences.avoidTolls).toBe(true);
    // Back and forth with nothing request-relevant changed: no further fetch.
    useAppStore.getState().setStep('style');
    useAppStore.getState().setStep('plan');
    await new Promise((r) => setTimeout(r, 10));
    expect(routesMock).toHaveBeenCalledTimes(2);
  });

  it('still re-fetches on a fresh plan step', async () => {
    await planOnce();
    expect(useAppStore.getState().step).toBe('plan');
    expect(isPlanStale(useAppStore.getState())).toBe(false);
    routesMock.mockResolvedValueOnce(fresh());
    useAppStore.getState().setStylePreferences({ avoidTolls: true });
    await vi.waitFor(() => expect(routesMock).toHaveBeenCalledTimes(2));
  });

  it('an imported route has no thrilling option, so the slider never re-fetches it', async () => {
    useAppStore.setState({ fixedPath: [{ lat: 37.4419, lng: -122.143 }, { lat: 37.5, lng: -122.2 }, { lat: 37.5507, lng: -122.3138 }] });
    await planOnce();
    useAppStore.getState().setExhilaration(100);
    expect(routesMock).toHaveBeenCalledTimes(1);
  });

  it('requestThrillLevel mirrors the server thrillLevel (which decides the thrilling TomTom call)', async () => {
    const { thrillLevel } = await import('../../server/lib/tomtom');
    for (const preferTwistyRoads of [false, true]) {
      for (let exhilaration = 0; exhilaration <= 100; exhilaration++) {
        const style = { ...DEFAULT_STYLE, exhilaration, preferences: { ...DEFAULT_STYLE.preferences, preferTwistyRoads } };
        expect(requestThrillLevel(style)).toBe(thrillLevel(style));
      }
    }
  });
});

describe('saved data', () => {
  it('rejects vehicles whose physics would break the engines', () => {
    expect(isUsableVehicle(CIVIC_2020)).toBe(true);
    expect(isUsableVehicle({ ...CIVIC_2020, massKg: -827 })).toBe(false);
    expect(isUsableVehicle({ ...CIVIC_2020, selection: undefined })).toBe(false);
    expect(isUsableVehicle(null)).toBe(false);
  });
});

describe('editing the trip after planning', () => {
  it('marks the plan stale and clears the old traffic notice', async () => {
    await planOnce();
    useAppStore.setState({ trafficNotice: { at: 'x', kind: 'route-changed', message: 'old' } });
    expect(isPlanStale(useAppStore.getState())).toBe(false);
    const [a] = useAppStore.getState().waypoints;
    useAppStore.getState().setWaypoints([a, { id: 'c', kind: 'end', label: 'Philadelphia', lat: 39.9526, lng: -75.1652 }]);
    expect(isPlanStale(useAppStore.getState())).toBe(true);
    expect(useAppStore.getState().trafficNotice).toBeUndefined();
    await planOnce();
    expect(isPlanStale(useAppStore.getState())).toBe(false);
  });

  it('refuses identical start and destination', async () => {
    const [a] = useAppStore.getState().waypoints;
    useAppStore.getState().setWaypoints([a, { ...a, id: 'z', kind: 'end' }]);
    await useAppStore.getState().planRoutes();
    expect(useAppStore.getState().routes.error).toMatch(/same place/);
    expect(routesMock).not.toHaveBeenCalled();
  });
});

describe('red-light settings', () => {
  it('re-plans locally (no fetch) when the user changes how often lights are red', async () => {
    routesMock.mockResolvedValueOnce(fresh());
    await useAppStore.getState().planRoutes();
    const before = useAppStore.getState().plan;
    useAppStore.getState().setSignalChances({ redChance: 0.9 });
    expect(useAppStore.getState().signals.redChance).toBe(0.9);
    expect(useAppStore.getState().plan).not.toBe(before);
    expect(routesMock).toHaveBeenCalledTimes(1);
  });

  it('sets and clears a per-light override, rejecting out-of-range values', () => {
    const key = signalKey({ lat: 37.44191, lng: -122.14301 });
    useAppStore.getState().setSignalOverride(key, 0.2);
    expect(useAppStore.getState().signals.overrides[key]).toBe(0.2);
    useAppStore.getState().setSignalOverride(key, 7);
    expect(useAppStore.getState().signals.overrides[key]).toBe(1);
    useAppStore.getState().setSignalOverride(key, 0.6);
    useAppStore.getState().setSignalOverride(key, undefined);
    expect(useAppStore.getState().signals.overrides).toEqual({});
    useAppStore.getState().setSignalOverride(key, 0.6);
    useAppStore.getState().clearSignalOverrides();
    expect(useAppStore.getState().signals.overrides).toEqual({});
  });

  it('sanitizes saved settings and computes stop chances', () => {
    expect(sanitizeSignalSettings({ redChance: 'x', overrides: { bad: 0.5, '1.0000,2.0000': 2, '1.0000,-2.0000': 0.3, '3.0000,4.0000': NaN } })).toEqual({
      ...DEFAULT_SIGNAL_SETTINGS,
      overrides: { '1.0000,2.0000': 1, '1.0000,-2.0000': 0.3 },
    });
    expect(sanitizeSignalSettings({ redChance: 1.0000001, pedestrianRedChance: -0.2 })).toMatchObject({ redChance: 1, pedestrianRedChance: 0 });
    expect(sanitizeSignalSettings({ redWaitS: 9999, waitOverrides: { '1.0000,-2.0000': 45, '1.0000,2.0000': -1 } })).toMatchObject({
      redWaitS: 300,
      waitOverrides: { '1.0000,-2.0000': 45, '1.0000,2.0000': 0 },
    });
    const light = { kind: 'signal' as const, lat: 1, lng: -2 };
    const s = { ...DEFAULT_SIGNAL_SETTINGS, overrides: { '1.0000,-2.0000': 0.3 } };
    expect(stopChance(light, s)).toBe(0.3);
    expect(stopChance({ ...light, lat: 5 }, s)).toBe(DEFAULT_SIGNAL_SETTINGS.redChance);
    expect(stopChance({ ...light, kind: 'stop-sign' }, s)).toBe(1);
    expect(stopChance({ ...light, kind: 'all-way-stop' }, s)).toBe(1);
  });
});

describe('per-light edits', () => {
  it('keep the route on screen even when the edit makes another route score higher', async () => {
    routesMock.mockResolvedValueOnce(fresh());
    await useAppStore.getState().planRoutes();
    const shown = useAppStore.getState().routes.selectedRouteId!;
    const route = useAppStore.getState().routes.scored.find((s) => s.route.id === shown)!.route;
    for (const c of route.trafficControls ?? []) useAppStore.getState().setSignalOverride(signalKey(c), 1);
    useAppStore.getState().setSignalWaitOverride(signalKey(route.trafficControls?.[0] ?? { lat: 0, lng: 0 }), 300);
    expect(useAppStore.getState().routes.selectedRouteId).toBe(shown);
    expect(useAppStore.getState().plan?.routeId).toBe(shown);
  });
});

describe('refresh where only stop-sign/light data changed', () => {
  it('does not claim traffic changed', async () => {
    const first = fresh();
    for (const c of first.candidates) delete c.trafficControls;
    routesMock.mockResolvedValueOnce(first);
    await useAppStore.getState().planRoutes();
    const second = fresh(); // same traffic, now with controls on some routes
    routesMock.mockResolvedValueOnce(second);
    await useAppStore.getState().planRoutes({ isRefresh: true });
    const n = useAppStore.getState().trafficNotice;
    if (n) expect(n.message).not.toMatch(/^Traffic changed/);
  });
});

describe('smart per-light estimates', () => {
  const light = { kind: 'signal' as const, lat: 1, lng: -2, estimate: { redChance: 0.7, waitS: 38, basis: ['minor street onto a major road'] } };
  it('use the light’s estimate when on, the global default when off, and overrides always win', () => {
    expect(stopChance(light, DEFAULT_SIGNAL_SETTINGS)).toBe(0.7);
    expect(stopWaitS(light, DEFAULT_SIGNAL_SETTINGS)).toBe(38);
    const off = { ...DEFAULT_SIGNAL_SETTINGS, smartDefaults: false };
    expect(stopChance(light, off)).toBe(DEFAULT_SIGNAL_SETTINGS.redChance);
    expect(stopWaitS(light, off)).toBe(DEFAULT_SIGNAL_SETTINGS.redWaitS);
    const ov = { ...DEFAULT_SIGNAL_SETTINGS, overrides: { '1.0000,-2.0000': 0.1 }, waitOverrides: { '1.0000,-2.0000': 12 } };
    expect(stopChance(light, ov)).toBe(0.1);
    expect(stopWaitS(light, ov)).toBe(12);
    expect(stopChance({ ...light, kind: 'stop-sign' }, DEFAULT_SIGNAL_SETTINGS)).toBe(1);
  });
  it('keeps at most 2,000 lights, and hands settings it has checked back as they are', () => {
    const overrides = Object.fromEntries(Array.from({ length: 2_500 }, (_, i) => [`${(30 + i / 1e4).toFixed(4)},-90.0000`, 0.5]));
    const clean = sanitizeSignalSettings({ overrides, waitOverrides: overrides });
    expect(Object.keys(clean.overrides)).toHaveLength(2_000);
    expect(sanitizeSignalSettings(clean)).toBe(clean);
    expect(sanitizeSignalSettings({ ...clean, redChance: 7 }).redChance).toBe(1);
  });
  it('the setting persists through sanitizing and defaults to on', () => {
    expect(sanitizeSignalSettings({}).smartDefaults).toBe(true);
    expect(sanitizeSignalSettings({ smartDefaults: false }).smartDefaults).toBe(false);
    useAppStore.getState().setSignalChances({ smartDefaults: false });
    expect(useAppStore.getState().signals.smartDefaults).toBe(false);
  });
});
