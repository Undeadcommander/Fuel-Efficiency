/**
 * Conditions for the drives on screen: weather (Open-Meteo, browser), NWS alerts (browser) and traffic
 * (POST /api/drives/conditions). Each source loads and fails on its own, so one outage never blanks the others.
 * Results are kept for 10 minutes per set of drives; "Refresh" forces a new load.
 *
 * Nothing waits on the drives if it doesn't have to: weather and alerts belong to the search area (loaded when the
 * search starts, see areaWeather.ts), and discovery sends the area's incidents and busyness with the drives
 * (`DriveDiscoveryResponse.conditions`). So a new result set usually scores at once; only the live delay on each drive
 * is fetched afterwards (`liveOnly`), and the score refines when it lands.
 */
import { create } from 'zustand';
import { api } from '../../../api/client';
import { MAX_CONDITIONS_DRIVES, MAX_CONDITIONS_PATH_POINTS } from '../../../shared/api';
import type { DriveArea, DriveConditionsDrive, DriveConditionsResponse, SpiritedDrive } from '../../../shared/types';
import type { WeatherData } from '../../../engine/drives/safety/weather';
import { downsamplePath } from '../../../shared/path';
import { areaAlerts, areaWeather, resetAreaWeather, type AreaFetch } from './areaWeather';
import type { AlertsResult } from './weatherApi';

export const CONDITIONS_TTL_MS = 10 * 60_000;
const MAX_CACHE = 6;

export interface SourceState<T> {
  status: 'idle' | 'loading' | 'ready' | 'error';
  data?: T;
  error?: string;
  /** When `data` was loaded, ms. */
  at?: number;
}

interface Entry {
  weather: SourceState<WeatherData>;
  alerts: SourceState<AlertsResult>;
  traffic: SourceState<DriveConditionsResponse>;
  /** When this entry's last load started, ms (0 = never). */
  startedAt: number;
}

interface ConditionsState extends Entry {
  key?: string;
  /**
   * Loads conditions for these drives unless fresh ones are already cached (`force` reloads). `seed` is the conditions
   * discovery sent with the drives: used while fresh, so only the live per-drive delay is fetched.
   */
  load: (key: string, area: DriveArea | undefined, drives: SpiritedDrive[], force?: boolean, seed?: DriveConditionsResponse) => void;
  clear: () => void;
}

const idle = (): Entry => ({ weather: { status: 'idle' }, alerts: { status: 'idle' }, traffic: { status: 'idle' }, startedAt: 0 });
const cache = new Map<string, Entry>();
let controller: AbortController | undefined;

const message = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);
const isAbort = (err: unknown) => err instanceof DOMException && err.name === 'AbortError';
const loading = (e: Entry) => e.weather.status === 'loading' || e.alerts.status === 'loading' || e.traffic.status === 'loading';

/** A stable key for a set of drives (one discovery result). */
export function conditionsKey(fetchedAt: string, drives: SpiritedDrive[]): string {
  return `${fetchedAt}|${drives.map((d) => d.id).join(',')}`;
}

/** Discovery's conditions with the live per-drive check: incidents (and their warnings) from discovery, the rest live. */
export function withLiveTraffic(seed: DriveConditionsResponse, live: DriveConditionsResponse): DriveConditionsResponse {
  return {
    ...live,
    trafficSource: live.trafficSource === 'tomtom-live' || seed.trafficSource === 'tomtom-live' ? 'tomtom-live' : 'simulated',
    incidents: seed.incidents,
    warnings: [...seed.warnings, ...live.warnings.filter((w) => !seed.warnings.includes(w))],
  };
}

/** No area (an old result): the first drive's start, with a typical radius. */
const areaOf = (area: DriveArea | undefined, drives: SpiritedDrive[]): DriveArea | undefined => {
  if (area) return area;
  const p = drives[0]?.route.points[0];
  return p ? { lat: p.lat, lng: p.lng, radiusM: 30_000 } : undefined;
};

const readyState = <T,>(f: AreaFetch<T> | undefined): SourceState<T> | undefined =>
  f?.data !== undefined ? { status: 'ready', data: f.data, at: f.at } : undefined;

export function conditionsRequestDrives(drives: SpiritedDrive[]): DriveConditionsDrive[] {
  return drives.slice(0, MAX_CONDITIONS_DRIVES).map((d) => ({
    id: d.id,
    path: downsamplePath(
      d.route.points.map((p) => ({ lat: p.lat, lng: p.lng })),
      Math.min(MAX_CONDITIONS_PATH_POINTS, 300),
    ),
    lengthM: d.route.lengthM,
    travelTimeS: d.route.travelTimeS,
    motorwayShare: d.character.motorwayShare,
    urbanShare: d.character.urbanShare,
  }));
}

export const useConditionsStore = create<ConditionsState>()((set, get) => ({
  ...idle(),
  key: undefined,
  load: (key, area, drives, force = false, seed) => {
    const now = Date.now();
    const cached = cache.get(key);
    // A finished load (ready or failed) is reused for 10 minutes: failures are not retried on a timer (each check
    // costs TomTom calls); "Retry"/"Refresh" force a new load. An entry left loading by an aborted load is reloaded.
    if (!force && cached && !loading(cached) && now - cached.startedAt < CONDITIONS_TTL_MS) {
      if (get().key !== key) set({ key, ...cached });
      return;
    }
    if (!force && get().key === key && loading(get())) return;
    controller?.abort();
    const ac = new AbortController();
    controller = ac;
    const prev = cached ?? (get().key === key ? { weather: get().weather, alerts: get().alerts, traffic: get().traffic } : idle());
    const where = areaOf(area, drives);
    const wx = where ? areaWeather(where, force) : undefined;
    const al = where ? areaAlerts(where, force) : undefined;
    // Discovery's conditions while fresh (a result from the search cache may not be): shown at once, still loading
    // while the live delay on each drive is checked.
    const parsed = seed ? Date.parse(seed.fetchedAt) : NaN;
    const seedAt = Number.isFinite(parsed) ? Math.min(now, parsed) : now;
    const seeded = !force && seed && now - seedAt < CONDITIONS_TTL_MS ? seed : undefined;
    // Keep showing what we had while the rest loads.
    const entry: Entry = {
      weather: readyState(wx) ?? { ...prev.weather, status: 'loading', error: undefined },
      alerts: readyState(al) ?? { ...prev.alerts, status: 'loading', error: undefined },
      traffic: seeded
        ? { status: seeded.pendingLive ? 'loading' : 'ready', data: seeded, at: seedAt }
        : { ...prev.traffic, status: 'loading', error: undefined },
      // The age of the oldest data used, so it is all refreshed within 10 minutes.
      startedAt: Math.min(now, wx?.data ? wx.at : now, al?.data ? al.at : now, seeded ? seedAt : now),
    };
    cache.set(key, entry);
    while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value as string);
    set({ key, ...entry });

    const update = <K extends keyof Entry>(k: K, s: Entry[K]) => {
      // A superseded request must not write into the entry a newer load put in the cache for this key.
      const e = cache.get(key);
      if (e === entry) e[k] = s;
      if (get().key === key && !ac.signal.aborted) set({ [k]: s } as Partial<ConditionsState>);
    };
    const failed = (err: unknown) => !isAbort(err) && !ac.signal.aborted;

    if (entry.weather.status === 'loading') {
      if (!wx) update('weather', { status: 'error', error: 'No place to get weather for.' });
      else
        void wx.promise.then(
          (data) => update('weather', { status: 'ready', data, at: Date.now() }),
          (err) => failed(err) && update('weather', { ...entry.weather, status: 'error', error: message(err, "Couldn't load the weather.") }),
        );
    }
    if (entry.alerts.status === 'loading') {
      if (!al) update('alerts', { status: 'error', error: "Couldn't load weather alerts." });
      else
        void al.promise.then(
          (data) => update('alerts', { status: 'ready', data, at: Date.now() }),
          (err) => failed(err) && update('alerts', { ...entry.alerts, status: 'error', error: message(err, "Couldn't load weather alerts.") }),
        );
    }
    if (entry.traffic.status === 'loading') {
      const liveOnly = Boolean(seeded?.pendingLive);
      void api.driveConditions({ drives: conditionsRequestDrives(drives), ...(liveOnly ? { liveOnly } : {}) }, ac.signal).then(
        (data) => update('traffic', { status: 'ready', data: seeded && liveOnly ? withLiveTraffic(seeded, data) : data, at: Date.now() }),
        (err) => failed(err) && update('traffic', { ...entry.traffic, status: 'error', error: message(err, "Couldn't load traffic.") }),
      );
    }
  },
  clear: () => {
    controller?.abort();
    set({ key: undefined, ...idle() });
  },
}));

/** Test hook. */
export function resetConditionsCache(): void {
  controller?.abort();
  cache.clear();
  resetAreaWeather();
  useConditionsStore.setState({ key: undefined, ...idle() });
}
