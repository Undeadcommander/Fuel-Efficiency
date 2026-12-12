/**
 * Weather and NWS alerts for a search area, shared and kept for 10 minutes. They depend only on the area, so the search
 * starts them (`prefetchAreaWeather`) and they are usually ready before the drives arrive; a repeat search, a
 * preference switch or the conditions store reuse the same request. A failed load is dropped, so the next ask retries.
 */
import type { DriveArea } from '../../../shared/types';
import type { WeatherData } from '../../../engine/drives/safety/weather';
import { areaAlertPoints, areaWeatherPoints, fetchAlerts, fetchWeather, type AlertsResult } from './weatherApi';

export const AREA_WEATHER_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 6;

export interface AreaFetch<T> {
  promise: Promise<T>;
  /** Set once loaded. */
  data?: T;
  /** When the load started, then when it finished, ms. */
  at: number;
}

const weatherCache = new Map<string, AreaFetch<WeatherData>>();
const alertsCache = new Map<string, AreaFetch<AlertsResult>>();

const keyOf = (points: Array<{ lat: number; lng: number }>) => points.map((p) => `${p.lat},${p.lng}`).join(';');

function cached<T>(map: Map<string, AreaFetch<T>>, key: string, load: () => Promise<T>, force: boolean): AreaFetch<T> {
  const hit = map.get(key);
  if (!force && hit && Date.now() - hit.at < AREA_WEATHER_TTL_MS) return hit;
  const entry: AreaFetch<T> = { promise: load(), at: Date.now() };
  entry.promise.then(
    (data) => {
      entry.data = data;
      entry.at = Date.now();
    },
    () => {
      if (map.get(key) === entry) map.delete(key);
    },
  );
  map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value as string);
  return entry;
}

/** The area's forecast: the cached request (loaded or in flight) unless it is older than 10 minutes or `force`. */
export function areaWeather(area: DriveArea, force = false): AreaFetch<WeatherData> {
  const points = areaWeatherPoints(area);
  return cached(weatherCache, keyOf(points), () => fetchWeather(points), force);
}

/** The area's NWS alerts, cached like `areaWeather`. */
export function areaAlerts(area: DriveArea, force = false): AreaFetch<AlertsResult> {
  const points = areaAlertPoints(area);
  return cached(alertsCache, keyOf(points), () => fetchAlerts(points), force);
}

/** Starts both loads for an area (no-op when they are cached). Call when a search starts. */
export function prefetchAreaWeather(area: DriveArea): void {
  areaWeather(area);
  areaAlerts(area);
}

/** Test hook. */
export function resetAreaWeather(): void {
  weatherCache.clear();
  alertsCache.clear();
}
