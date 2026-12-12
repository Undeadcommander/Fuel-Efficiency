/** Conditions store: a superseded request never overwrites a newer load; data already at hand shows at once. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../api/client';
import { SAMPLE_DRIVE_CENTER, SAMPLE_TWISTY_DRIVE } from '../../../shared/fixtures/drives';
import type { WeatherData } from '../../../engine/drives/safety/weather';
import type { DriveConditionsResponse } from '../../../shared/types';
import { prefetchAreaWeather } from './areaWeather';
import { CONDITIONS_TTL_MS, resetConditionsCache, useConditionsStore } from './conditionsStore';
import * as weatherApi from './weatherApi';

vi.mock('./weatherApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./weatherApi')>()),
  fetchWeather: vi.fn(),
  fetchAlerts: vi.fn(async () => ({ points: [], byPoint: [] })),
}));

const data = (tag: string): WeatherData => ({ locations: [], models: [tag] }) as unknown as WeatherData;
const AREA = { ...SAMPLE_DRIVE_CENTER, radiusM: 30_000 };
const conditions = (over: Partial<DriveConditionsResponse> = {}): DriveConditionsResponse => ({
  trafficSource: 'tomtom-live',
  fetchedAt: new Date().toISOString(),
  hourStart: new Date().toISOString(),
  busyness: {},
  traffic: [],
  incidents: [],
  warnings: [],
  ...over,
});

describe('useConditionsStore', () => {
  beforeEach(() => {
    resetConditionsCache();
    vi.spyOn(api, 'driveConditions').mockImplementation(() => new Promise(() => {}));
  });
  afterEach(() => vi.restoreAllMocks());

  it('ignores a forced-out request that resolves after the newer one started', async () => {
    const resolvers: Array<(d: WeatherData) => void> = [];
    vi.mocked(weatherApi.fetchWeather).mockImplementation(() => new Promise((r) => resolvers.push(r)));
    const { load } = useConditionsStore.getState();
    load('k', AREA, [SAMPLE_TWISTY_DRIVE]);
    load('k', AREA, [SAMPLE_TWISTY_DRIVE], true);
    expect(resolvers).toHaveLength(2);

    resolvers[1](data('new'));
    await Promise.resolve();
    expect(useConditionsStore.getState().weather).toMatchObject({ status: 'ready', data: { models: ['new'] } });

    // The superseded request finishes last.
    resolvers[0](data('old'));
    await Promise.resolve();
    expect(useConditionsStore.getState().weather.data?.models).toEqual(['new']);

    // The cache holds the newer result too: switching away and back serves "new", not "old".
    useConditionsStore.setState({ key: 'other' });
    load('k', AREA, [SAMPLE_TWISTY_DRIVE]);
    expect(useConditionsStore.getState().weather.data?.models).toEqual(['new']);
  });

  it('does not retry a failed load on its own until the cache expires, but Retry forces it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.mocked(weatherApi.fetchWeather).mockRejectedValue(new weatherApi.WeatherFetchError('down'));
      vi.mocked(api.driveConditions).mockRejectedValue(new Error('down'));
      const { load } = useConditionsStore.getState();
      load('k', AREA, [SAMPLE_TWISTY_DRIVE]);
      await vi.waitFor(() => expect(useConditionsStore.getState().weather.status).toBe('error'));
      await vi.waitFor(() => expect(useConditionsStore.getState().traffic.status).toBe('error'));
      expect(weatherApi.fetchWeather).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 60_000);
      load('k', AREA, [SAMPLE_TWISTY_DRIVE]);
      expect(weatherApi.fetchWeather).toHaveBeenCalledTimes(1);

      load('k', AREA, [SAMPLE_TWISTY_DRIVE], true);
      expect(weatherApi.fetchWeather).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(useConditionsStore.getState().weather.status).toBe('error'));
      await vi.waitFor(() => expect(useConditionsStore.getState().traffic.status).toBe('error'));

      vi.setSystemTime(Date.now() + CONDITIONS_TTL_MS + 1000);
      load('k', AREA, [SAMPLE_TWISTY_DRIVE]);
      expect(weatherApi.fetchWeather).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses weather loaded with the search and the incidents sent with the drives, then adds only the live delay', async () => {
    vi.mocked(weatherApi.fetchWeather).mockResolvedValue(data('area'));
    prefetchAreaWeather(AREA);
    await Promise.resolve();
    await Promise.resolve();
    expect(weatherApi.fetchWeather).toHaveBeenCalledTimes(1);

    let resolveLive: (r: DriveConditionsResponse) => void = () => {};
    vi.mocked(api.driveConditions).mockImplementation(() => new Promise((r) => (resolveLive = r)));
    const incident = { id: 'i1', lat: 37.2, lng: -122, category: 'accident' as const, description: 'Crash', magnitude: 'major' as const, onDrives: [] };
    const seed = conditions({ incidents: [incident], warnings: ['Live incidents were checked for only part of the area.'], pendingLive: true });
    useConditionsStore.getState().load('k', AREA, [SAMPLE_TWISTY_DRIVE], false, seed);

    // At once, with no network wait: the area's weather and discovery's incidents (live delay still loading).
    const now = useConditionsStore.getState();
    expect(now.weather).toMatchObject({ status: 'ready', data: { models: ['area'] } });
    expect(now.traffic).toMatchObject({ status: 'loading', data: { incidents: [incident] } });
    expect(weatherApi.fetchWeather).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.driveConditions).mock.calls[0][0]).toMatchObject({ liveOnly: true });

    resolveLive(conditions({ traffic: [{ driveId: SAMPLE_TWISTY_DRIVE.id, closed: false, liveDelayS: 300 }], warnings: ["Couldn't check live traffic on every drive."] }));
    await vi.waitFor(() => expect(useConditionsStore.getState().traffic.status).toBe('ready'));
    const merged = useConditionsStore.getState().traffic.data!;
    expect(merged.incidents).toEqual([incident]);
    expect(merged.traffic[0].liveDelayS).toBe(300);
    expect(merged.warnings).toEqual(['Live incidents were checked for only part of the area.', "Couldn't check live traffic on every drive."]);
    expect(merged.pendingLive).toBeUndefined();
  });

  it('asks for alerts inside a drawn box, end to end even when it is long and thin', () => {
    const bounds = { south: 37.0, north: 37.18, west: -122.7, east: -121.3 }; // ~124 x 20 km
    const pts = weatherApi.areaAlertPoints({ lat: 37.09, lng: -122.0, radiusM: 63_000, bounds });
    expect(pts.length).toBeGreaterThanOrEqual(3);
    for (const p of pts) {
      expect(p.lat).toBeGreaterThanOrEqual(bounds.south);
      expect(p.lat).toBeLessThanOrEqual(bounds.north);
      expect(p.lng).toBeGreaterThanOrEqual(bounds.west);
      expect(p.lng).toBeLessThanOrEqual(bounds.east);
    }
    expect(Math.min(...pts.map((p) => p.lng))).toBeLessThan(-122.4);
    expect(Math.max(...pts.map((p) => p.lng))).toBeGreaterThan(-121.6);
  });

  it('does a full check when the conditions sent with the drives are old, and none when there is nothing live to add', () => {
    vi.mocked(weatherApi.fetchWeather).mockImplementation(() => new Promise(() => {}));
    const old = conditions({ fetchedAt: new Date(Date.now() - CONDITIONS_TTL_MS - 60_000).toISOString(), pendingLive: true });
    useConditionsStore.getState().load('old', AREA, [SAMPLE_TWISTY_DRIVE], false, old);
    expect(vi.mocked(api.driveConditions).mock.calls[0][0].liveOnly).toBeUndefined();

    // Without a TomTom key discovery sends the time-of-day model only: nothing to fetch.
    const simulated = conditions({ trafficSource: 'simulated' });
    useConditionsStore.getState().load('sim', AREA, [SAMPLE_TWISTY_DRIVE], false, simulated);
    expect(api.driveConditions).toHaveBeenCalledTimes(1);
    expect(useConditionsStore.getState().traffic).toMatchObject({ status: 'ready', data: simulated });
  });
});
