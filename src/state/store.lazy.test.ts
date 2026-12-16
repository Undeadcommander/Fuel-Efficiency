// @vitest-environment jsdom
/** Verifies lazy planEngine chunk failures are user-friendly, never leave the store wedged, and succeed on retry. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_TWISTY_DRIVE } from '../shared/fixtures/drives';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../shared/style';

let failEngineLoads = 0;

vi.mock('./planEngine', async () => {
  if (failEngineLoads > 0) {
    failEngineLoads -= 1;
    throw new TypeError('Failed to fetch dynamically imported module');
  }
  return await vi.importActual<typeof import('./planEngine')>('./planEngine');
});

vi.mock('../api/client', () => ({
  api: {
    routes: vi.fn(async () => structuredClone(SAMPLE_ROUTE_RESPONSE)),
  },
}));

const { useAppStore, clearSessionRouteCache, clearEnrichmentCache } = await import('./store');

beforeEach(() => {
  // A chunk failure checks whether the site is reachable before a recovery reload: keep that off the network.
  vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
  clearSessionRouteCache();
  clearEnrichmentCache();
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
    routes: { status: 'idle', scored: [], userSelected: false },
    plan: undefined,
  });
});

describe('lazy planEngine failure and retry', () => {
  it('planDrive shows the error on the route step (not silently on the drives step) when the engine stays unreachable', async () => {
    useAppStore.setState({ step: 'drives' });
    failEngineLoads = 2; // planDrive's load and the route step's own planRoutes retry
    const ok = await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE);
    const s = useAppStore.getState();
    expect(ok).toBe(false);
    expect(s.step).toBe('route');
    expect(s.fixedPath?.length).toBeGreaterThanOrEqual(2);
    expect(s.routes.status).toBe('error');
    expect(s.routes.error).toMatch(/Could not load the route planner/i);
  });

  it('planRoutes shows a friendly error on transient chunk load failure and recovers on retry', async () => {
    failEngineLoads = 1;
    await useAppStore.getState().planRoutes();
    const afterFail = useAppStore.getState();
    expect(afterFail.routes.status).toBe('error');
    expect(afterFail.routes.error).toMatch(/Could not load the route planner/i);
    expect(afterFail.routes.error).not.toMatch(/dynamically imported module/i);

    // Retry succeeds because the rejected promise was cleared.
    await useAppStore.getState().planRoutes();
    const afterRetry = useAppStore.getState();
    expect(afterRetry.routes.status).toBe('ready');
    expect(afterRetry.plan).toBeDefined();
  });

  it('planDrive recovers through the route step when only its own engine load fails', async () => {
    // A fresh store module: the earlier tests' successful load is cached in the shared one.
    vi.resetModules();
    const { useAppStore: store } = await import('./store');
    store.setState({
      step: 'drives',
      vehicle: CIVIC_2020,
      style: DEFAULT_STYLE,
      waypoints: [],
      fixedPath: undefined,
      departAt: undefined,
      routes: { status: 'idle', scored: [], userSelected: false },
      plan: undefined,
    });
    failEngineLoads = 1;
    const ok = await store.getState().planDrive(SAMPLE_TWISTY_DRIVE);
    const s = store.getState();
    expect(s.fixedPath?.length).toBeGreaterThanOrEqual(2);
    expect(s.routes.status).toBe('ready');
    expect(ok).toBe(true);
  });
});
