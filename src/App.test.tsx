// @vitest-environment jsdom
/**
 * Traffic auto-refresh spends TomTom calls (2-3 per re-plan) from a shared daily budget:
 * a hidden tab must make none, and coming back re-plans only when the traffic is stale.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from './shared/fixtures/routes';
import { CIVIC_2020 } from './shared/fixtures/vehicles';
import type { RouteResponse } from './shared/types';

const routesMock = vi.fn<(...args: unknown[]) => Promise<RouteResponse>>();
vi.mock('./api/client', () => ({
  api: {
    routes: (...args: unknown[]) => routesMock(...args),
    health: () => new Promise(() => {}),
  },
  getHealth: () => new Promise(() => {}),
}));

const { useTrafficAutoRefresh } = await import('./App');
const { TRAFFIC_REFRESH_MS, useAppStore, clearSessionRouteCache, clearEnrichmentCache } = await import('./state/store');
const { DEFAULT_STYLE } = await import('./shared/style');

const MIN = 60_000;
let visibility: DocumentVisibilityState = 'visible';

function setVisibility(v: DocumentVisibilityState) {
  visibility = v;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

/** A route response stamped with the (fake) current time, like the server's fetchedAt. */
function respondNow() {
  routesMock.mockImplementation(async () => ({ ...structuredClone(SAMPLE_ROUTE_RESPONSE), fetchedAt: new Date().toISOString() }));
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-04T15:00:00Z') });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  visibility = 'visible';
  routesMock.mockReset();
  // Each test starts from a cold browser cache (a cached answer would carry another test's fake-clock fetch time).
  clearSessionRouteCache();
  clearEnrichmentCache();
  respondNow();
  useAppStore.setState({
    step: 'route',
    vehicle: CIVIC_2020,
    style: DEFAULT_STYLE,
    waypoints: [
      { id: 'a', kind: 'start', label: 'Palo Alto', lat: 37.4419, lng: -122.143 },
      { id: 'b', kind: 'end', label: 'San Mateo', lat: 37.5507, lng: -122.3138 },
    ],
    fixedPath: undefined,
    departAt: undefined,
    trafficAutoRefresh: true,
    routes: { status: 'idle', scored: [], userSelected: false },
    plan: undefined,
    trafficNotice: undefined,
  });
  // The initial plan (not counted below): lands on the plan step with fresh traffic.
  await useAppStore.getState().planRoutes();
  expect(useAppStore.getState().step).toBe('plan');
  routesMock.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('traffic auto-refresh', () => {
  it('refreshes every TRAFFIC_REFRESH_MS (15 min) while the tab is visible', async () => {
    expect(TRAFFIC_REFRESH_MS).toBe(15 * MIN);
    const hook = renderHook(() => useTrafficAutoRefresh());
    await advance(TRAFFIC_REFRESH_MS - 1);
    expect(routesMock).toHaveBeenCalledTimes(0);
    await advance(1);
    expect(routesMock).toHaveBeenCalledTimes(1);
    await advance(TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(2);
    hook.unmount();
    await advance(5 * TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(2);
  });

  it('makes zero route calls across many intervals while hidden, and re-plans at once when visible and stale', async () => {
    const hook = renderHook(() => useTrafficAutoRefresh());
    await advance(5 * MIN);
    setVisibility('hidden');
    await advance(6 * TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(0);
    // The timer is really gone, not just skipping: nothing is scheduled while hidden.
    expect(vi.getTimerCount()).toBe(0);

    setVisibility('visible');
    await advance(0);
    expect(routesMock).toHaveBeenCalledTimes(1);
    expect(routesMock.mock.calls[0][0]).toMatchObject({ style: DEFAULT_STYLE });
    // ...and then resumes the normal cadence.
    await advance(TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it('starts no timer when the tab is hidden from the start', async () => {
    visibility = 'hidden';
    const hook = renderHook(() => useTrafficAutoRefresh());
    expect(vi.getTimerCount()).toBe(0);
    await advance(4 * TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(0);
    setVisibility('visible');
    await advance(0);
    expect(routesMock).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('coming back while the plan is still fresh waits only for the remaining time', async () => {
    const hook = renderHook(() => useTrafficAutoRefresh());
    await advance(2 * MIN);
    setVisibility('hidden');
    await advance(3 * MIN);
    setVisibility('visible');
    await advance(0);
    expect(routesMock).toHaveBeenCalledTimes(0);
    // 5 min old now: the next refresh is due 10 min later, not 15.
    await advance(10 * MIN - 1);
    expect(routesMock).toHaveBeenCalledTimes(0);
    await advance(1);
    expect(routesMock).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('a re-plan in between (e.g. "Refresh traffic now") pushes the next auto-refresh back', async () => {
    const hook = renderHook(() => useTrafficAutoRefresh());
    await advance(10 * MIN);
    await act(() => useAppStore.getState().planRoutes({ isRefresh: true, fresh: true }));
    expect(routesMock).toHaveBeenCalledTimes(1);
    await advance(5 * MIN);
    expect(routesMock).toHaveBeenCalledTimes(1);
    await advance(10 * MIN);
    expect(routesMock).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it('does not run for future departures (predicted traffic) or when switched off', async () => {
    useAppStore.setState({ trafficAutoRefresh: false });
    const hookOff = renderHook(() => useTrafficAutoRefresh());
    await advance(3 * TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(0);
    hookOff.unmount();

    useAppStore.setState({ trafficAutoRefresh: true, departAt: '2026-12-05T12:00:00Z' });
    const hookFuture = renderHook(() => useTrafficAutoRefresh());
    await advance(3 * TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(0);
    hookFuture.unmount();
  });

  it('keeps retrying at the 15-min cadence after a failed refresh and removes the listener on unmount', async () => {
    routesMock.mockRejectedValueOnce(new Error('network blip'));
    const hook = renderHook(() => useTrafficAutoRefresh());
    await advance(TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().routes.refreshError).toBe('network blip');

    respondNow();
    await advance(TRAFFIC_REFRESH_MS);
    expect(routesMock).toHaveBeenCalledTimes(2);

    hook.unmount();
    await advance(2 * TRAFFIC_REFRESH_MS);
    setVisibility('hidden');
    setVisibility('visible');
    await advance(0);
    expect(routesMock).toHaveBeenCalledTimes(2);
  });
});
