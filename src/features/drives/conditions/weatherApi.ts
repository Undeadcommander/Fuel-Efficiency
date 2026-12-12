/**
 * Browser-side weather fetches for the spirited-drive risk score. Open-Meteo is called from the browser on purpose:
 * from the Worker every user would share Cloudflare's egress IPs and its rate limit (a Skylens lesson). Both
 * services are keyless and allow CORS; both origins are in the CSP (public/_headers).
 */
import { boundsCenter, destination, haversineM } from '../../../shared/geo';
import type { DriveArea, LatLng, SpiritedDrive } from '../../../shared/types';
import {
  FORECAST_HOURS,
  HOURLY_VARS,
  normalizeNwsAlerts,
  normalizeOpenMeteo,
  PAST_HOURS,
  WEATHER_MODELS,
  type WeatherAlert,
  type WeatherData,
} from '../../../engine/drives/safety/weather';

export const OPEN_METEO_ORIGIN = 'https://api.open-meteo.com';
export const NWS_ORIGIN = 'https://api.weather.gov';
const WEATHER_TIMEOUT_MS = 20_000;
/** Weather points closer than this to one already chosen are skipped. */
const MIN_POINT_GAP_M = 4_000;
const MAX_WEATHER_POINTS = 13;
const MAX_ALERT_POINTS = 4;
/** Alert points closer than this to one already chosen are skipped. */
const ALERT_POINT_GAP_M = 25_000;

const signalWithTimeout = (signal: AbortSignal | undefined, ms: number) => {
  const t = AbortSignal.timeout(ms);
  return signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, t]) : (signal ?? t);
};

const round = (x: number) => Math.round(x * 1e4) / 1e4;

/**
 * Where to ask for weather in a search area: its center and two rings (a grid over a drawn box). It depends only on
 * the area, so the forecast can load while the drives are still being searched. Drives stay inside their area, and
 * each sample uses the nearest point (temperatures are corrected for altitude).
 */
export function areaWeatherPoints(area: DriveArea): LatLng[] {
  const out: LatLng[] = [];
  const add = (p: LatLng) => {
    if (out.length >= MAX_WEATHER_POINTS) return;
    if (out.some((q) => haversineM(p, q) < MIN_POINT_GAP_M)) return;
    out.push({ lat: round(p.lat), lng: round(p.lng) });
  };
  if (area.bounds) {
    const b = area.bounds;
    const at = (fy: number, fx: number) => ({ lat: b.south + (b.north - b.south) * fy, lng: b.west + (b.east - b.west) * fx });
    for (const [fy, fx] of BOX_GRID) add(at(fy, fx));
  } else {
    add(area);
    for (let k = 0; k < 6; k++) add(destination(area, k * 60, 0.45 * area.radiusM));
    for (let k = 0; k < 6; k++) add(destination(area, 30 + k * 60, 0.85 * area.radiusM));
  }
  return out;
}

/** A drawn box: its center, then corners, edge midpoints and the inner ring (fractions of height, width). */
const BOX_GRID: ReadonlyArray<[number, number]> = [
  [0.5, 0.5],
  [0.1, 0.1],
  [0.1, 0.9],
  [0.9, 0.1],
  [0.9, 0.9],
  [0.5, 0.1],
  [0.5, 0.9],
  [0.1, 0.5],
  [0.9, 0.5],
  [0.3, 0.3],
  [0.3, 0.7],
  [0.7, 0.3],
  [0.7, 0.7],
];

const BOX_ALERT_GRID: ReadonlyArray<[number, number]> = [
  [0.5, 0.15],
  [0.5, 0.85],
  [0.15, 0.5],
  [0.85, 0.5],
  [0.2, 0.2],
  [0.8, 0.8],
  [0.2, 0.8],
  [0.8, 0.2],
];

/** Where to ask for NWS alerts in a search area: its center, plus a ring when the area spans several counties. */
export function areaAlertPoints(area: DriveArea): LatLng[] {
  const out: LatLng[] = [];
  const add = (p: LatLng) => {
    if (out.length >= MAX_ALERT_POINTS) return;
    if (out.some((q) => haversineM(p, q) < ALERT_POINT_GAP_M)) return;
    out.push({ lat: round(p.lat), lng: round(p.lng) });
  };
  if (area.bounds) {
    // Inside the box: its center, then points toward the corners (a long, thin box is covered end to end).
    const b = area.bounds;
    const at = (fy: number, fx: number) => ({ lat: b.south + (b.north - b.south) * fy, lng: b.west + (b.east - b.west) * fx });
    add(boundsCenter(b));
    for (const [fy, fx] of BOX_ALERT_GRID) add(at(fy, fx));
    return out;
  }
  add(area);
  for (let k = 0; k < 3; k++) add(destination(area, k * 120, 0.65 * area.radiusM));
  return out;
}

export function openMeteoUrl(points: LatLng[]): string {
  const q = new URLSearchParams({
    latitude: points.map((p) => p.lat.toFixed(4)).join(','),
    longitude: points.map((p) => p.lng.toFixed(4)).join(','),
    hourly: HOURLY_VARS.join(','),
    models: WEATHER_MODELS.join(','),
    past_hours: String(PAST_HOURS),
    forecast_hours: String(FORECAST_HOURS),
    timezone: 'auto',
    timeformat: 'unixtime',
  });
  return `${OPEN_METEO_ORIGIN}/v1/forecast?${q}`;
}

export class WeatherFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WeatherFetchError';
  }
}

export async function fetchWeather(points: LatLng[], signal?: AbortSignal): Promise<WeatherData> {
  if (!points.length) throw new WeatherFetchError('No place to get weather for.');
  let res: Response;
  try {
    res = await fetch(openMeteoUrl(points), { signal: signalWithTimeout(signal, WEATHER_TIMEOUT_MS), headers: { Accept: 'application/json' } });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new WeatherFetchError("Couldn't reach the weather service.");
  }
  if (res.status === 429) throw new WeatherFetchError('The weather service is busy. Try again in a minute.');
  if (!res.ok) throw new WeatherFetchError(`The weather service answered with an error (${res.status}).`);
  const data = normalizeOpenMeteo(await res.json(), points);
  if (!data.locations.some((l) => l.hours.length)) throw new WeatherFetchError('The weather service sent no forecast for this area.');
  return data;
}

export interface AlertsResult {
  points: LatLng[];
  /** Alerts for each point (same order). */
  byPoint: WeatherAlert[][];
}

/** Active NWS alerts at each point. Fails only when every lookup fails. */
export async function fetchAlerts(points: LatLng[], signal?: AbortSignal, now = Date.now()): Promise<AlertsResult> {
  const results = await Promise.allSettled(
    points.map(async (p) => {
      const res = await fetch(`${NWS_ORIGIN}/alerts/active?point=${p.lat.toFixed(4)},${p.lng.toFixed(4)}`, {
        signal: signalWithTimeout(signal, WEATHER_TIMEOUT_MS),
        headers: { Accept: 'application/geo+json' },
      });
      if (!res.ok) throw new WeatherFetchError(`NWS alerts failed (${res.status}).`);
      return normalizeNwsAlerts(await res.json(), now);
    }),
  );
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (results.every((r) => r.status === 'rejected')) throw new WeatherFetchError("Couldn't load National Weather Service alerts.");
  return { points, byPoint: results.map((r) => (r.status === 'fulfilled' ? r.value : [])) };
}

/** The alerts that apply to a drive: those at the alert point nearest its start. */
export function alertsForDrive(result: AlertsResult | undefined, drive: SpiritedDrive): WeatherAlert[] | undefined {
  if (!result || !result.points.length) return undefined;
  const start = drive.route.points[0];
  if (!start) return result.byPoint[0];
  let best = 0;
  for (let i = 1; i < result.points.length; i++) {
    if (haversineM(start, result.points[i]) < haversineM(start, result.points[best])) best = i;
  }
  return result.byPoint[best];
}
