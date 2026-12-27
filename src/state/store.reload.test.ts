// @vitest-environment jsdom
/** Recovering from a failed code chunk: reload keeping the trip (guarded), then restore it on the next boot. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isChunkLoadError } from '../lazyImport';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../shared/style';
import { keepTripOnLeave, reloadKeepingTrip, restoreTripAfterReload, takeRestoredStart, useAppStore } from './store';

const TRIP_KEY = 'throttle-coach.reload-trip.v1';
const RELOADED_AT_KEY = 'throttle-coach.chunk-reload-at.v1';
const WAYPOINTS = [
  { id: 'a', kind: 'start' as const, label: 'Palo Alto', lat: 37.4419, lng: -122.143 },
  { id: 'b', kind: 'end' as const, label: 'San Mateo', lat: 37.5507, lng: -122.3138 },
];

beforeEach(() => {
  sessionStorage.clear();
  useAppStore.setState({
    step: 'route',
    vehicle: CIVIC_2020,
    style: DEFAULT_STYLE,
    waypoints: WAYPOINTS,
    fixedPath: undefined,
    departAt: undefined,
    routes: { status: 'idle', scored: [], userSelected: false },
    plan: undefined,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isChunkLoadError', () => {
  it('recognizes Chromium, Firefox, Safari and Vite CSS chunk failures but not API errors', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/assets/a.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module: https://x/assets/a.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/a.css'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Failed to fetch'))).toBe(false);
    expect(isChunkLoadError(new Error('TomTom returned HTTP 503'))).toBe(false);
  });
});

describe('reloadKeepingTrip', () => {
  it('does not reload while the site is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    expect(await reloadKeepingTrip({ autoPlan: true })).toBe(false);
    expect(sessionStorage.getItem(TRIP_KEY)).toBeNull();
  });

  it('does not reload again right after a recovery reload (no reload loop on a chunk that is really gone)', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now() - 1_000));
    expect(await reloadKeepingTrip()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('saves the trip and reloads once the site answers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    vi.spyOn(console, 'error').mockImplementation(() => undefined); // jsdom: "navigation not implemented"
    expect(await reloadKeepingTrip({ autoPlan: true })).toBe(true);
    const saved = JSON.parse(sessionStorage.getItem(TRIP_KEY)!);
    expect(saved).toMatchObject({ step: 'route', waypoints: WAYPOINTS, autoPlan: true });
  });
});

describe('reloadKeepingTrip guards', () => {
  it('does not reload when the user moved on while the site was being checked', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    expect(await reloadKeepingTrip({ autoPlan: true, stillValid: () => false })).toBe(false);
    expect(sessionStorage.getItem(TRIP_KEY)).toBeNull();
    expect(sessionStorage.getItem(RELOADED_AT_KEY)).toBeNull();
  });

  it('runs one reachability check at a time', async () => {
    let answer!: (r: Response) => void;
    const fetchSpy = vi.fn(() => new Promise<Response>((r) => (answer = r)));
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = reloadKeepingTrip();
    expect(await reloadKeepingTrip()).toBe(false);
    answer(new Response(null, { status: 200 }));
    expect(await first).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('an explicit reload keeps the trip even right after a recovery reload, without a check', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now() - 1_000));
    useAppStore.setState({ departAt: '2027-01-02T15:00:00.000Z', departTimeZone: 'America/Denver' });
    expect(await reloadKeepingTrip({ force: true })).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.parse(sessionStorage.getItem(TRIP_KEY)!)).toMatchObject({
      waypoints: WAYPOINTS,
      departAt: '2027-01-02T15:00:00.000Z',
      departTimeZone: 'America/Denver',
    });
  });
});

describe('restoreTripAfterReload', () => {
  it('restores the departure time zone with the departure time', () => {
    useAppStore.setState({ step: 'vehicle', waypoints: [], departAt: undefined, departTimeZone: undefined });
    sessionStorage.setItem(
      TRIP_KEY,
      JSON.stringify({ at: Date.now(), step: 'route', waypoints: WAYPOINTS, departAt: '2027-01-02T15:00:00.000Z', departTimeZone: 'America/Denver' }),
    );
    restoreTripAfterReload();
    expect(useAppStore.getState()).toMatchObject({ departAt: '2027-01-02T15:00:00.000Z', departTimeZone: 'America/Denver' });
  });

  it('puts the trip and step back once, and re-plans when asked', () => {
    const planRoutes = vi.fn(async () => undefined);
    useAppStore.setState({ step: 'vehicle', waypoints: [], planRoutes });
    sessionStorage.setItem(TRIP_KEY, JSON.stringify({ at: Date.now(), step: 'plan', waypoints: WAYPOINTS, autoPlan: true }));
    restoreTripAfterReload();
    const s = useAppStore.getState();
    expect(s.waypoints).toEqual(WAYPOINTS);
    expect(s.step).toBe('plan'); // where the user was looking at it
    expect(planRoutes).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(TRIP_KEY)).toBeNull();
  });

  it('keeps a trip filled in before a car was chosen, without planning it', () => {
    const planRoutes = vi.fn(async () => undefined);
    useAppStore.setState({ step: 'route', vehicle: undefined, waypoints: [], planRoutes });
    sessionStorage.setItem(TRIP_KEY, JSON.stringify({ at: Date.now(), step: 'vehicle', waypoints: WAYPOINTS, autoPlan: true }));
    restoreTripAfterReload();
    expect(useAppStore.getState()).toMatchObject({ step: 'vehicle', waypoints: WAYPOINTS });
    expect(planRoutes).not.toHaveBeenCalled();
  });

  it('ignores stale or malformed saves', () => {
    const planRoutes = vi.fn(async () => undefined);
    useAppStore.setState({ step: 'vehicle', waypoints: [], planRoutes });
    sessionStorage.setItem(TRIP_KEY, JSON.stringify({ at: Date.now() - 13 * 3_600_000, step: 'route', waypoints: WAYPOINTS }));
    restoreTripAfterReload();
    sessionStorage.setItem(TRIP_KEY, '{not json');
    restoreTripAfterReload();
    sessionStorage.setItem(TRIP_KEY, JSON.stringify({ at: Date.now(), step: 'route', waypoints: [{ id: 1, lat: 'x' }] }));
    restoreTripAfterReload();
    const s = useAppStore.getState();
    expect(s.waypoints).toEqual([]);
    expect(planRoutes).not.toHaveBeenCalled();
  });
});

describe("the user's own reload", () => {
  beforeEach(restoreTripAfterReload); // a new page
  const reload = () => {
    window.dispatchEvent(new Event('pagehide'));
    useAppStore.setState({ step: 'route', waypoints: [], departAt: undefined });
    restoreTripAfterReload();
  };

  it('keeps the trip and the screen', () => {
    useAppStore.setState({ step: 'vehicle' });
    reload();
    expect(useAppStore.getState()).toMatchObject({ step: 'vehicle', waypoints: WAYPOINTS });
  });

  it('keeps a destination picked before the start in its place', () => {
    const empty = { id: 'a', kind: 'start' as const, label: '', lat: NaN, lng: NaN };
    useAppStore.setState({ waypoints: [empty, WAYPOINTS[1]!] });
    reload();
    expect(useAppStore.getState().waypoints).toEqual([empty, WAYPOINTS[1]]);
  });

  it('lets the start be located again, but not under a plan', () => {
    reload();
    expect(takeRestoredStart('a')).toBe(true);
    expect(takeRestoredStart('a')).toBe(false); // once
    useAppStore.setState({ step: 'plan', planRoutes: vi.fn(async () => undefined) });
    reload();
    expect(takeRestoredStart('a')).toBe(false);
  });

  it('goes on with a plan that was being made, and does not plan a trip nobody asked to', () => {
    const planRoutes = vi.fn(async () => undefined);
    useAppStore.setState({ planRoutes });
    reload();
    expect(planRoutes).not.toHaveBeenCalled();
    useAppStore.setState({ routes: { status: 'loading', scored: [], userSelected: false } });
    reload();
    expect(planRoutes).toHaveBeenCalledTimes(1);
  });

  it('leaves nothing behind for an empty start screen, not even an older trip', () => {
    keepTripOnLeave();
    expect(sessionStorage.getItem(TRIP_KEY)).not.toBeNull();
    useAppStore.setState({ waypoints: [{ id: 'a', kind: 'start', label: '', lat: NaN, lng: NaN }] });
    keepTripOnLeave();
    expect(sessionStorage.getItem(TRIP_KEY)).toBeNull(); // so skip.js shows the opening map's picture
  });

  it('leaves now when the departure has passed', () => {
    useAppStore.setState({ departAt: new Date(Date.now() - 60_000).toISOString() });
    reload();
    expect(useAppStore.getState()).toMatchObject({ waypoints: WAYPOINTS, departAt: undefined });
  });
});
