/** Spirited drives → trip: planDrive() loads a discovered drive's exact path and plans it. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_TWISTY_DRIVE } from '../shared/fixtures/drives';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { MX5_2020 } from '../shared/fixtures/vehicles';
import type { LatLng, RouteRequest, RouteResponse } from '../shared/types';

const routesMock = vi.fn<(body: RouteRequest, ...rest: unknown[]) => Promise<RouteResponse>>();
const enrichMock = vi.fn<(...args: unknown[]) => Promise<RouteResponse>>();
vi.mock('../api/client', () => ({
  api: {
    routes: (body: RouteRequest, ...rest: unknown[]) => routesMock(body, ...rest),
    enrichRoutes: (...args: unknown[]) => enrichMock(...args),
  },
}));

const { useAppStore, thinPath, MAX_DRIVE_PATH_POINTS, DEFAULT_PRICES } = await import('./store');
const { DEFAULT_STYLE } = await import('../shared/style');
const { DEFAULT_SIGNAL_SETTINGS } = await import('../shared/signals');

beforeEach(() => {
  routesMock.mockReset();
  enrichMock.mockReset();
  enrichMock.mockResolvedValue(structuredClone(SAMPLE_ROUTE_RESPONSE));
  useAppStore.setState({
    step: 'drives',
    vehicle: MX5_2020,
    style: DEFAULT_STYLE,
    prices: DEFAULT_PRICES,
    signals: DEFAULT_SIGNAL_SETTINGS,
    waypoints: [],
    fixedPath: undefined,
    departAt: undefined,
    routes: { status: 'idle', scored: [], userSelected: false },
    plan: undefined,
    trafficNotice: undefined,
  });
});

describe('thinPath', () => {
  const line = (n: number): LatLng[] => Array.from({ length: n }, (_, i) => ({ lat: 37 + i * 1e-4, lng: -122 }));

  it('keeps short paths as plain lat/lng copies', () => {
    const pts = [{ lat: 1, lng: 2, distanceM: 0 } as LatLng, { lat: 3, lng: 4 }];
    expect(thinPath(pts)).toEqual([
      { lat: 1, lng: 2 },
      { lat: 3, lng: 4 },
    ]);
  });

  it('thins long paths to the cap and keeps both ends', () => {
    const pts = line(10_001);
    const out = thinPath(pts);
    expect(out).toHaveLength(MAX_DRIVE_PATH_POINTS);
    expect(out[0]).toEqual(pts[0]);
    expect(out.at(-1)).toEqual(pts.at(-1));
  });
});

describe('planDrive', () => {
  it('reuses the already-acquired drive route immediately without re-routing and enriches controls in the background', async () => {
    const enrichedResp: RouteResponse = {
      candidates: [
        {
          ...SAMPLE_TWISTY_DRIVE.route,
          flavor: 'fixed',
          trafficControls: [{ lat: 37.3, lng: -122.2, distanceM: 500, kind: 'stop-sign', crossStreet: 'Main St' }],
        },
      ],
      fetchedAt: '2026-12-07T12:00:00.000Z',
      trafficSource: 'tomtom-live',
      warnings: [],
    };
    enrichMock.mockResolvedValueOnce(enrichedResp);
    const ok = await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE);
    expect(ok).toBe(true);
    // Zero redundant POST /api/routes re-routing calls!
    expect(routesMock).not.toHaveBeenCalled();
    const s = useAppStore.getState();
    expect(s.step).toBe('plan');
    expect(s.plan).toBeDefined();
    expect(s.routes.status).toBe('ready');
    expect(s.fixedPath?.length).toBe(Math.min(SAMPLE_TWISTY_DRIVE.route.points.length, MAX_DRIVE_PATH_POINTS));
    expect(s.waypoints.map((w) => w.kind)).toEqual(['start', 'end']);
    expect(s.waypoints[0].label).toContain(SAMPLE_TWISTY_DRIVE.name);
    // Background enrichment patches trafficControls onto the plan seamlessly.
    await vi.waitFor(() => expect(enrichMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(useAppStore.getState().routes.response?.candidates[0].trafficControls).toHaveLength(1));
  });

  it('keeps the immediate drive plan usable even if background enrichment fails', async () => {
    enrichMock.mockRejectedValueOnce(new Error('Overpass busy'));
    const ok = await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE);
    expect(ok).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    const s = useAppStore.getState();
    expect(s.step).toBe('plan');
    expect(s.routes.status).toBe('ready');
    expect(s.plan).toBeDefined();
  });

  it('falls back to the route step with an error when no vehicle is selected', async () => {
    useAppStore.setState({ vehicle: undefined });
    const ok = await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE);
    expect(ok).toBe(false);
    const s = useAppStore.getState();
    expect(s.step).toBe('route');
    expect(s.routes.status).toBe('error');
  });

  it('refuses a drive without a usable path', async () => {
    const broken = { ...SAMPLE_TWISTY_DRIVE, route: { ...SAMPLE_TWISTY_DRIVE.route, points: [] } };
    expect(await useAppStore.getState().planDrive(broken)).toBe(false);
    expect(routesMock).not.toHaveBeenCalled();
    expect(enrichMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().step).toBe('drives');
  });
});
