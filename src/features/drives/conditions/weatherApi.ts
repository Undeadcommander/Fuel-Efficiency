/**
 * Browser-side weather fetches for the spirited-drive risk score. Open-Meteo is called from the browser on purpose:
 * from the Worker every user would share Cloudflare's egress IPs and its rate limit (a Skylens lesson). When it can't
 * answer (its free limit counts per connection), the National Weather Service's forecast stands in. Both services are
 * keyless and allow CORS; both origins are in the CSP (public/_headers).
 */
import { prefetchDisallowed } from '../../../lazyImport';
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
import { normalizeNwsGrid, NWS_MODEL } from '../../../engine/drives/safety/nwsForecast';

export const OPEN_METEO_ORIGIN = 'https://api.open-meteo.com';
export const NWS_ORIGIN = 'https://api.weather.gov';
const WEATHER_TIMEOUT_MS = 20_000;
const OPEN_METEO_TIMEOUT_MS = 10_000;
/** Open-Meteo usually answers within a second: past this, the National Weather Service is asked as well. */
const BACKUP_AFTER_MS = 3_000;
/** How long Open-Meteo is left alone after it said its limit was reached (its daily limit may end sooner than a day). */
const REST_MS = { minute: 60_000, hour: 20 * 60_000, day: 60 * 60_000 } as const;
/** Weather points closer than this to one already chosen are skipped. */
const MIN_POINT_GAP_M = 4_000;
const MAX_WEATHER_POINTS = 13;
const MAX_ALERT_POINTS = 4;
/** The stand-in forecast takes two requests a place, so it covers fewer of them. */
const MAX_NWS_POINTS = 4;
/** Alert points closer than this to one already chosen are skipped. */
const ALERT_POINT_GAP_M = 25_000;

/** Aborts with whichever of the signals aborts first. */
function anySignal(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const given = signals.filter((s) => s !== undefined);
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(given);
  const both = new AbortController();
  for (const s of given) {
    if (s.aborted) both.abort(s.reason);
    else s.addEventListener('abort', () => both.abort(s.reason), { once: true });
  }
  return both.signal;
}
const signalWithTimeout = (signal: AbortSignal | undefined, ms: number) => anySignal(signal, AbortSignal.timeout(ms));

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

/** Open-Meteo is over its limit: until then it is not asked again, and this is why. */
let resting: { until: number; error: WeatherFetchError } | undefined;

/** For tests. */
export function resetWeatherRest(): void {
  resting = undefined;
}

/** Open-Meteo says which of its limits was hit: only a short one is worth retrying soon. */
async function overLimit(res: Response): Promise<WeatherFetchError> {
  const reason = await res.json().then((b: unknown) => String((b as { reason?: unknown } | null)?.reason ?? ''), () => '');
  const limit = /daily|monthly/i.test(reason) ? 'day' : /hourly/i.test(reason) ? 'hour' : 'minute';
  const error = new WeatherFetchError(
    limit === 'day'
      ? 'The weather service has reached its daily limit for your connection.'
      : `The weather service is busy. Try again in ${limit === 'hour' ? 'an hour' : 'a minute'}.`,
  );
  resting = { until: Date.now() + REST_MS[limit], error };
  return error;
}

/** `onAnswer`: the service has answered and the forecast is coming in, however slow the connection is. */
async function fetchOpenMeteo(points: LatLng[], signal: AbortSignal, onAnswer: () => void): Promise<WeatherData> {
  if (resting && Date.now() < resting.until) throw resting.error;
  const tooSlow = new AbortController();
  let timer = setTimeout(() => tooSlow.abort(), OPEN_METEO_TIMEOUT_MS);
  try {
    const res = await fetch(openMeteoUrl(points), { signal: anySignal(signal, tooSlow.signal), headers: { Accept: 'application/json' } });
    if (res.status === 429) throw await overLimit(res);
    if (!res.ok) throw new WeatherFetchError(`The weather service answered with an error (${res.status}).`);
    onAnswer();
    clearTimeout(timer);
    timer = setTimeout(() => tooSlow.abort(), WEATHER_TIMEOUT_MS);
    const data = normalizeOpenMeteo(await res.json(), points);
    if (!data.locations.some((l) => l.hours.length)) throw new WeatherFetchError('The weather service sent no forecast for this area.');
    return data;
  } catch (err) {
    if (signal.aborted || err instanceof WeatherFetchError) throw err;
    throw new WeatherFetchError("Couldn't reach the weather service.");
  } finally {
    clearTimeout(timer);
  }
}

/** The National Weather Service's forecast at a few of the points, spread over the area. */
async function fetchNwsWeather(points: LatLng[], signal?: AbortSignal, now = Date.now()): Promise<WeatherData> {
  const places: LatLng[] = [];
  for (const p of points) {
    if (places.length < MAX_NWS_POINTS && places.every((q) => haversineM(p, q) >= ALERT_POINT_GAP_M)) places.push(p);
  }
  const timed = signalWithTimeout(signal, WEATHER_TIMEOUT_MS);
  const get = async (url: string) => {
    const res = await fetch(url, { signal: timed, headers: { Accept: 'application/geo+json' } });
    if (!res.ok) throw new WeatherFetchError(`The National Weather Service answered with an error (${res.status}).`);
    return (await res.json()) as { properties?: { forecastGridData?: unknown; timeZone?: unknown } };
  };
  const results = await Promise.allSettled(
    places.map(async (p) => {
      // Plain numbers: it redirects coordinates with trailing zeros.
      const place = (await get(`${NWS_ORIGIN}/points/${round(p.lat)},${round(p.lng)}`)).properties;
      const grid = place?.forecastGridData;
      if (typeof grid !== 'string' || !grid.startsWith(`${NWS_ORIGIN}/`)) throw new WeatherFetchError('No forecast for this place.');
      const location = normalizeNwsGrid(await get(grid), p, now);
      if (!location) throw new WeatherFetchError('No forecast for this place.');
      return { location, timeZone: typeof place?.timeZone === 'string' ? place.timeZone : undefined };
    }),
  );
  const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  if (!ok.length) throw new WeatherFetchError("Couldn't load the National Weather Service forecast.");
  const timeZone = ok.find((r) => r.timeZone)?.timeZone;
  return { ...(timeZone ? { timeZone } : {}), locations: ok.map((r) => r.location), models: [NWS_MODEL] };
}

/**
 * The forecast for the points: Open-Meteo's, or the National Weather Service's when Open-Meteo fails or is slow. The
 * first to answer wins; whichever is still loading then is called off.
 */
export async function fetchWeather(points: LatLng[], signal?: AbortSignal): Promise<WeatherData> {
  if (!points.length) throw new WeatherFetchError('No place to get weather for.');
  const over = new AbortController();
  const until = anySignal(signal, over.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const main = fetchOpenMeteo(points, until, () => clearTimeout(timer));
    const slowOrFailed = new Promise<void>((resolve) => {
      // On a very slow connection a second download would only hold up the first.
      if (!prefetchDisallowed()) timer = setTimeout(resolve, BACKUP_AFTER_MS);
      main.catch(() => resolve());
    });
    const backup = slowOrFailed.then(() => {
      until.throwIfAborted();
      return fetchNwsWeather(points, until);
    });
    return await Promise.any([main, backup]).catch(async () => {
      signal?.throwIfAborted();
      // Both failed: the main service's reason is the one to tell.
      return main;
    });
  } finally {
    clearTimeout(timer);
    over.abort();
  }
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
