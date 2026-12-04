/** Spirited drives → trip: planDrive() loads a discovered drive's exact path and plans it. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_TWISTY_DRIVE } from '../shared/fixtures/drives';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { MX5_2020 } from '../shared/fixtures/vehicles';
import type { LatLng, RouteRequest, RouteResponse } from '../shared/types';

const routesMock = vi.fn<(body: RouteRequest, ...rest: unknown[]) => Promise<RouteResponse>>();
vi.mock('../api/client', () => ({ api: { routes: (body: RouteRequest, ...rest: unknown[]) => routesMock(body, ...rest) } }));

const { useAppStore, thinPath, MAX_DRIVE_PATH_POINTS, DEFAULT_PRICES } = await import('./store');
const { DEFAULT_STYLE } = await import('../shared/style');
const { DEFAULT_SIGNAL_SETTINGS } = await import('../shared/signals');

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  routesMock.mockReset();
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
  it('sends the drive as a fixed path that starts and ends at the loop start, then lands on the plan', async () => {
    routesMock.mockResolvedValueOnce(structuredClone(SAMPLE_ROUTE_RESPONSE));
    const ok = await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE);
    expect(ok).toBe(true);
    const body = routesMock.mock.calls[0][0];
    const pts = SAMPLE_TWISTY_DRIVE.route.points;
    expect(body.fixedPath?.length).toBe(Math.min(pts.length, MAX_DRIVE_PATH_POINTS));
    expect(body.fixedPath?.[0]).toEqual({ lat: pts[0].lat, lng: pts[0].lng });
    expect(body.waypoints).toHaveLength(2);
    const s = useAppStore.getState();
    expect(s.step).toBe('plan');
    expect(s.plan).toBeDefined();
    expect(s.waypoints.map((w) => w.kind)).toEqual(['start', 'end']);
    expect(s.waypoints[0].label).toContain(SAMPLE_TWISTY_DRIVE.name);
  });

  it('shows the route step while planning and stays there with the error when planning fails', async () => {
    const d = deferred<RouteResponse>();
    routesMock.mockReturnValueOnce(d.promise.then(() => Promise.reject(new Error('Routing service is down.'))));
    const pending = useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE);
    expect(useAppStore.getState().step).toBe('route');
    expect(useAppStore.getState().routes.status).toBe('loading');
    d.resolve(structuredClone(SAMPLE_ROUTE_RESPONSE));
    expect(await pending).toBe(false);
    const s = useAppStore.getState();
    expect(s.step).toBe('route');
    expect(s.routes.status).toBe('error');
    expect(s.routes.error).toBe('Routing service is down.');
  });

  it('resolves false when the user cancels planning', async () => {
    // Like fetch, the request rejects once its signal aborts.
    routesMock.mockImplementationOnce(
      (_body, signal) =>
        new Promise((_res, rej) => (signal as AbortSignal).addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))),
    );
    const pending = useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE);
    useAppStore.getState().cancelPlanning();
    expect(await pending).toBe(false);
    expect(useAppStore.getState().routes.status).toBe('idle');
    expect(useAppStore.getState().step).toBe('route');
  });

  it('refuses a drive without a usable path', async () => {
    const broken = { ...SAMPLE_TWISTY_DRIVE, route: { ...SAMPLE_TWISTY_DRIVE.route, points: [] } };
    expect(await useAppStore.getState().planDrive(broken)).toBe(false);
    expect(routesMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().step).toBe('drives');
  });
});
