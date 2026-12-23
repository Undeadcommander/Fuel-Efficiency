// @vitest-environment jsdom
/** Stop signs and lights arrive after the route: the plan says they are being checked, not that they are unavailable. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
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
