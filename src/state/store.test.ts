/** Regression tests for the client review round: races, failed refreshes, stale notices, saved data. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import type { RouteResponse } from '../shared/types';

const routesMock = vi.fn<(...args: unknown[]) => Promise<RouteResponse>>();
vi.mock('../api/client', () => ({ api: { routes: (...args: unknown[]) => routesMock(...args) } }));

const { useAppStore, isUsableVehicle, isPlanStale, DEFAULT_PRICES } = await import('./store');
const { DEFAULT_STYLE } = await import('../shared/style');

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
  useAppStore.setState({
    step: 'route',
    vehicle: CIVIC_2020,
    style: DEFAULT_STYLE,
    prices: DEFAULT_PRICES,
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
