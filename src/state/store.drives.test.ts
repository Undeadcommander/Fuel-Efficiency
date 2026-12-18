/** Spirited drives → trip: planDrive() loads a discovered drive's exact path and plans it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_TWISTY_DRIVE } from '../shared/fixtures/drives';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { MX5_2020 } from '../shared/fixtures/vehicles';
import type { LatLng, RouteRequest, RouteResponse, SpiritedDrive } from '../shared/types';

const routesMock = vi.fn<(body: RouteRequest, ...rest: unknown[]) => Promise<RouteResponse>>();
const enrichMock = vi.fn<(...args: unknown[]) => Promise<RouteResponse>>();
vi.mock('../api/client', () => ({
  api: {
    routes: (body: RouteRequest, ...rest: unknown[]) => routesMock(body, ...rest),
    enrichRoutes: (...args: unknown[]) => enrichMock(...args),
  },
}));

const { useAppStore, thinPath, MAX_DRIVE_PATH_POINTS, DEFAULT_PRICES, clearEnrichmentCache, setRoutePrefetchEnabled } = await import('./store');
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

describe('prefetchDriveEnrichment', () => {
  const controlsFor = (drive: SpiritedDrive): RouteResponse => ({
    candidates: [
      {
        ...drive.route,
        id: drive.route.id || `drive-${drive.id}`,
        flavor: 'fixed',
        trafficControls: [{ lat: 37.3, lng: -122.2, distanceM: 500, kind: 'stop-sign', crossStreet: 'Main St' }],
      },
    ],
    fetchedAt: '2026-12-07T12:00:00.000Z',
    trafficSource: 'tomtom-live',
    warnings: [],
  });
  /** Another drive on different roads (shifted), so its geometry has its own cache entry. */
  const shifted = (id: string, dLat: number): SpiritedDrive => ({
    ...SAMPLE_TWISTY_DRIVE,
    id,
    route: { ...SAMPLE_TWISTY_DRIVE.route, id: `r-${id}`, points: SAMPLE_TWISTY_DRIVE.route.points.map((p) => ({ ...p, lat: p.lat + dLat })) },
  });
  const deferred = () => {
    let resolve!: (v: RouteResponse) => void;
    const promise = new Promise<RouteResponse>((r) => (resolve = r));
    return { promise, resolve };
  };
  const controlsOnScreen = () => useAppStore.getState().routes.response?.candidates[0].trafficControls;

  beforeEach(() => {
    clearEnrichmentCache();
    setRoutePrefetchEnabled(true);
  });
  afterEach(() => {
    setRoutePrefetchEnabled(false);
    vi.unstubAllGlobals();
  });

  it('a finished prefetch makes "Plan this drive" open a complete plan with no second request', async () => {
    enrichMock.mockResolvedValueOnce(controlsFor(SAMPLE_TWISTY_DRIVE));
    useAppStore.getState().prefetchDriveEnrichment(SAMPLE_TWISTY_DRIVE);
    await vi.waitFor(() => expect(enrichMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));

    expect(await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE)).toBe(true);
    expect(controlsOnScreen()).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(enrichMock).toHaveBeenCalledTimes(1);
  });

  it('planning the drive while its prefetch is still loading joins it instead of aborting or repeating it', async () => {
    const d = deferred();
    enrichMock.mockReturnValueOnce(d.promise);
    useAppStore.getState().prefetchDriveEnrichment(SAMPLE_TWISTY_DRIVE);
    expect(enrichMock).toHaveBeenCalledTimes(1);
    const signal = enrichMock.mock.calls[0][1] as AbortSignal;

    expect(await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE)).toBe(true);
    expect(signal.aborted).toBe(false);
    expect(enrichMock).toHaveBeenCalledTimes(1);
    expect(controlsOnScreen()).toBeUndefined();

    d.resolve(controlsFor(SAMPLE_TWISTY_DRIVE));
    await vi.waitFor(() => expect(controlsOnScreen()).toHaveLength(1));
    expect(enrichMock).toHaveBeenCalledTimes(1);
  });

  it('an aborted prefetch frees its drive at once, so planning it right after still enriches', async () => {
    enrichMock.mockReturnValueOnce(new Promise<RouteResponse>(() => undefined)); // never settles, even when aborted
    useAppStore.getState().prefetchDriveEnrichment(SAMPLE_TWISTY_DRIVE);
    expect(enrichMock).toHaveBeenCalledTimes(1);
    useAppStore.getState().cancelPlanning(); // aborts every enrichment request
    enrichMock.mockResolvedValueOnce(controlsFor(SAMPLE_TWISTY_DRIVE));

    expect(await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE)).toBe(true);
    expect(enrichMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(controlsOnScreen()).toHaveLength(1));
  });

  it('runs one prefetch at a time and then only the latest drive asked for', async () => {
    const a = shifted('a', 0.01);
    const b = shifted('b', 0.02);
    const c = shifted('c', 0.03);
    const first = deferred();
    enrichMock.mockReturnValueOnce(first.promise);
    useAppStore.getState().prefetchDriveEnrichment(a);
    useAppStore.getState().prefetchDriveEnrichment(b);
    useAppStore.getState().prefetchDriveEnrichment(c);
    expect(enrichMock).toHaveBeenCalledTimes(1);

    first.resolve(controlsFor(a));
    await vi.waitFor(() => expect(enrichMock).toHaveBeenCalledTimes(2));
    const sent = enrichMock.mock.calls[1][0] as { candidates: Array<{ id: string }> };
    expect(sent.candidates.map((x) => x.id)).toEqual(['r-c']);
  });

  it('skips hidden tabs, and a drive queued when the tab is hidden runs once it is shown again', async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal('document', doc);
    const a = shifted('a', 0.01);
    const b = shifted('b', 0.02);
    const first = deferred();
    enrichMock.mockReturnValueOnce(first.promise);
    useAppStore.getState().prefetchDriveEnrichment(a);
    useAppStore.getState().prefetchDriveEnrichment(b); // queued

    doc.hidden = true;
    first.resolve(controlsFor(a));
    await new Promise((r) => setTimeout(r, 10));
    useAppStore.getState().prefetchDriveEnrichment(shifted('z', 0.07)); // hidden: skipped, not queued
    expect(enrichMock).toHaveBeenCalledTimes(1);

    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(enrichMock).toHaveBeenCalledTimes(2));
    const sent = enrichMock.mock.calls[1][0] as { candidates: Array<{ id: string }> };
    expect(sent.candidates.map((x) => x.id)).toEqual(['r-b']);
  });

  it('drops a queued drive once the user plans another one, and prefetches nothing off the drives step', async () => {
    const a = shifted('a', 0.01);
    const b = shifted('b', 0.02);
    const first = deferred();
    enrichMock.mockReturnValueOnce(first.promise);
    useAppStore.getState().prefetchDriveEnrichment(a);
    useAppStore.getState().prefetchDriveEnrichment(b); // queued

    enrichMock.mockResolvedValueOnce(controlsFor(SAMPLE_TWISTY_DRIVE));
    expect(await useAppStore.getState().planDrive(SAMPLE_TWISTY_DRIVE)).toBe(true); // aborts a, leaves the step
    expect(enrichMock).toHaveBeenCalledTimes(2);
    first.resolve(controlsFor(a));
    await new Promise((r) => setTimeout(r, 10));
    expect(enrichMock).toHaveBeenCalledTimes(2); // b never ran

    useAppStore.getState().prefetchDriveEnrichment(shifted('c', 0.03));
    expect(enrichMock).toHaveBeenCalledTimes(2);
  });

  it('a request that throws before returning a promise still frees its drive', async () => {
    enrichMock.mockImplementationOnce(() => {
      throw new Error('bad request');
    });
    expect(() => useAppStore.getState().prefetchDriveEnrichment(SAMPLE_TWISTY_DRIVE)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    enrichMock.mockResolvedValueOnce(controlsFor(SAMPLE_TWISTY_DRIVE));
    useAppStore.getState().prefetchDriveEnrichment(SAMPLE_TWISTY_DRIVE);
    expect(enrichMock).toHaveBeenCalledTimes(2);
  });

  it('a request from before a reset neither frees nor drains the queue that came after it', async () => {
    const old = deferred();
    enrichMock.mockReturnValueOnce(old.promise);
    useAppStore.getState().prefetchDriveEnrichment(shifted('a', 0.01));
    clearEnrichmentCache();
    const current = deferred();
    enrichMock.mockReturnValueOnce(current.promise);
    useAppStore.getState().prefetchDriveEnrichment(shifted('b', 0.02));
    useAppStore.getState().prefetchDriveEnrichment(shifted('c', 0.03)); // queued behind b

    old.resolve(controlsFor(shifted('a', 0.01)));
    await new Promise((r) => setTimeout(r, 10));
    expect(enrichMock).toHaveBeenCalledTimes(2);

    current.resolve(controlsFor(shifted('b', 0.02)));
    await vi.waitFor(() => expect(enrichMock).toHaveBeenCalledTimes(3));
  });

  it('skips cached drives, Save-Data, and builds with prefetch turned off', async () => {
    enrichMock.mockResolvedValueOnce(controlsFor(SAMPLE_TWISTY_DRIVE));
    useAppStore.getState().prefetchDriveEnrichment(SAMPLE_TWISTY_DRIVE);
    await vi.waitFor(() => expect(enrichMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    useAppStore.getState().prefetchDriveEnrichment(SAMPLE_TWISTY_DRIVE);
    expect(enrichMock).toHaveBeenCalledTimes(1);

    vi.stubGlobal('navigator', { ...navigator, onLine: true, connection: { saveData: true } });
    useAppStore.getState().prefetchDriveEnrichment(shifted('x', 0.05));
    vi.unstubAllGlobals();
    setRoutePrefetchEnabled(false);
    useAppStore.getState().prefetchDriveEnrichment(shifted('y', 0.06));
    expect(enrichMock).toHaveBeenCalledTimes(1);
  });
});
