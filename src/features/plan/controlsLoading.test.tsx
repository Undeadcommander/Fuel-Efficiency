// @vitest-environment jsdom
/** Stop signs and lights arrive after the route: the plan says they are being checked, not that they are unavailable. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { TRAFFIC_CONTROLS_WARNING } from '../../shared/trafficWarnings';
import type { RouteCandidate, RouteResponse } from '../../shared/types';

const enrichMock = vi.fn<(body: { candidates: RouteCandidate[] }) => Promise<RouteResponse>>();
const routesMock = vi.fn<() => Promise<RouteResponse>>();
vi.mock('../../api/client', () => ({
  api: { routes: () => routesMock(), enrichRoutes: (body: { candidates: RouteCandidate[] }) => enrichMock(body) },
}));

const { clearEnrichmentCache, clearSessionRouteCache, useAppStore } = await import('../../state/store');
const { useControlsLoading } = await import('./useControlsLoading');

const bare = (): RouteResponse => {
  const r = structuredClone(SAMPLE_ROUTE_RESPONSE);
  for (const c of r.candidates) delete c.trafficControls;
  return r;
};
const selected = () => {
  const { scored, selectedRouteId } = useAppStore.getState().routes;
  return scored.find((s) => s.route.id === selectedRouteId)?.route;
};
const useSelectedLoading = () => {
  useAppStore((s) => s.routes);
  return useControlsLoading(selected());
};

beforeEach(() => {
  clearSessionRouteCache();
  clearEnrichmentCache();
  routesMock.mockResolvedValue(bare());
  useAppStore.setState({
    step: 'route',
    vehicle: CIVIC_2020,
    waypoints: [
      { id: 'a', kind: 'start', label: 'Palo Alto', lat: 37.4419, lng: -122.143 },
      { id: 'b', kind: 'end', label: 'San Mateo', lat: 37.5507, lng: -122.3138 },
    ],
    fixedPath: undefined,
    departAt: undefined,
    routes: { status: 'idle', scored: [], userSelected: false },
    plan: undefined,
  });
});
afterEach(cleanup);

/** Plans the trip while the lookup is held open; returns its pending answers. */
async function planWithLookupOpen() {
  const calls: Array<{ body: { candidates: RouteCandidate[] }; resolve: (r: RouteResponse) => void; reject: (e: Error) => void }> = [];
  enrichMock.mockImplementation((body) => new Promise((resolve, reject) => void calls.push({ body, resolve, reject })));
  const hook = renderHook(useSelectedLoading);
  expect(hook.result.current).toBe(false);
  await act(() => useAppStore.getState().planRoutes());
  expect(selected()).toBeDefined();
  expect(hook.result.current).toBe(true);
  return { hook, calls };
}

describe('useControlsLoading', () => {
  it('is true until the lookup answers', async () => {
    const { hook, calls } = await planWithLookupOpen();
    await act(async () => {
      for (const c of calls) c.resolve({ ...bare(), candidates: c.body.candidates.map((x) => ({ ...x, trafficControls: [] })) });
    });
    expect(selected()?.trafficControls).toEqual([]);
    expect(hook.result.current).toBe(false);
  });

  it('ends when the lookup answers without stop signs and lights', async () => {
    const { hook, calls } = await planWithLookupOpen();
    await act(async () => {
      for (const c of calls) c.resolve({ ...bare(), candidates: c.body.candidates });
    });
    expect(selected()?.trafficControls).toBeUndefined();
    expect(hook.result.current).toBe(false);
  });

  it('ends when the lookup fails or is cancelled', async () => {
    const failed = await planWithLookupOpen();
    await act(async () => {
      for (const c of failed.calls) c.reject(new Error('down'));
    });
    expect(failed.hook.result.current).toBe(false);
    failed.hook.unmount();

    clearSessionRouteCache();
    useAppStore.setState({ routes: { status: 'idle', scored: [], userSelected: false }, plan: undefined });
    const cancelled = await planWithLookupOpen();
    act(() => useAppStore.getState().cancelPlanning());
    expect(cancelled.hook.result.current).toBe(false);
  });
});

describe('missing stop signs and lights', () => {
  const FAILED = TRAFFIC_CONTROLS_WARNING;
  const answer = (cands: RouteCandidate[], found: boolean): RouteResponse => ({
    ...bare(),
    candidates: cands.map((c) => ({ ...c, points: c.points.map((p) => ({ ...p, elevationM: 5 })), ...(found ? { trafficControls: [] } : {}) })),
    warnings: found ? [] : [FAILED],
  });
  beforeEach(() => {
    vi.useFakeTimers();
    enrichMock.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('are asked for again on their own, and the warning goes once they arrive', async () => {
    enrichMock.mockImplementation(async (b) => answer(b.candidates, false));
    await act(() => useAppStore.getState().planRoutes());
    await act(() => vi.advanceTimersByTimeAsync(0));
    const before = enrichMock.mock.calls.length;
    expect(selected()?.trafficControls).toBeUndefined();
    expect(useAppStore.getState().routes.response?.warnings).toContain(FAILED);

    enrichMock.mockImplementation(async (b) => answer(b.candidates, true));
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    // One request for every route, not one per earlier failure.
    expect(enrichMock.mock.calls.length).toBe(before + 1);
    expect(selected()?.trafficControls).toEqual([]);
    expect(useAppStore.getState().routes.response?.warnings).not.toContain(FAILED);
  });

  it('stop being asked for after three tries, or when the plan is left', async () => {
    enrichMock.mockImplementation(async (b) => answer(b.candidates, false));
    await act(() => useAppStore.getState().planRoutes());
    await act(() => vi.advanceTimersByTimeAsync(0));
    const before = enrichMock.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(30 * 60_000));
    expect(enrichMock.mock.calls.length).toBe(before + 3);

    act(() => useAppStore.getState().retryControls());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(enrichMock.mock.calls.length).toBe(before + 4);
    act(() => useAppStore.setState({ step: 'route' }));
    await act(() => vi.advanceTimersByTimeAsync(30 * 60_000));
    expect(enrichMock.mock.calls.length).toBe(before + 4);
  });
});
