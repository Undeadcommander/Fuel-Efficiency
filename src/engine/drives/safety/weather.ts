/**
 * Weather for the spirited-drive risk score: Open-Meteo hourly data from several models (past 48 h + next ~48 h) and
 * NWS active alerts, normalized into plain hourly rows. The WMO-code mapping and the "next timestamp" rule for
 * per-hour sums follow Skylens (github.com/Undeadcommander/weather). Model disagreement becomes forecast confidence.
 * Pure: the fetches live in src/features/drives/conditions/weatherApi.ts.
 */
import type { LatLng } from '../../../shared/types';

export const HOUR_MS = 3_600_000;

/** Models asked for in one request: GFS (with HRRR over the US), ECMWF and ICON. */
export const WEATHER_MODELS = ['gfs_seamless', 'ecmwf_ifs025', 'icon_seamless'] as const;
export const MODEL_LABEL: Record<string, string> = { gfs_seamless: 'GFS/HRRR', ecmwf_ifs025: 'ECMWF', icon_seamless: 'ICON', nws: 'National Weather Service' };
export const HOURLY_VARS = [
  'temperature_2m',
  'dew_point_2m',
  'precipitation',
  'snowfall',
  'precipitation_probability',
  'weather_code',
  'visibility',
  'wind_gusts_10m',
] as const;
export const PAST_HOURS = 48;
/** Forecast hours requested: 48 h ahead plus one, because per-hour sums sit on the next timestamp. */
export const FORECAST_HOURS = 50;

export type Condition = 'clear' | 'partly-cloudy' | 'cloudy' | 'fog' | 'drizzle' | 'rain' | 'snow' | 'freezing-rain' | 'thunder' | 'hail';

/** WMO weather code -> condition (Skylens' mapping). */
export function wmoCondition(code: number | null | undefined): Condition | undefined {
  if (code === null || code === undefined || !Number.isFinite(code)) return undefined;
  if (code === 0) return 'clear';
  if (code === 1 || code === 2) return 'partly-cloudy';
  if (code === 3) return 'cloudy';
  if (code === 45 || code === 48) return 'fog';
  if (code === 51 || code === 53 || code === 55) return 'drizzle';
  if (code === 56 || code === 57 || code === 66 || code === 67) return 'freezing-rain';
  if ([61, 63, 65, 80, 81, 82].includes(code)) return 'rain';
  if ([71, 73, 75, 77, 85, 86].includes(code)) return 'snow';
  if (code === 95) return 'thunder';
  if (code === 96 || code === 99) return 'hail';
  return undefined;
}

const CONDITION_RANK: Record<Condition, number> = {
  clear: 0,
  'partly-cloudy': 1,
  cloudy: 2,
  drizzle: 3,
  fog: 4,
  rain: 5,
  snow: 6,
  'freezing-rain': 7,
  thunder: 8,
  hail: 9,
};

export const CONDITION_TEXT: Record<Condition, string> = {
  clear: 'Clear',
  'partly-cloudy': 'Partly cloudy',
  cloudy: 'Cloudy',
  fog: 'Fog',
  drizzle: 'Drizzle',
  rain: 'Rain',
  snow: 'Snow',
  'freezing-rain': 'Freezing rain',
  thunder: 'Thunderstorms',
  hail: 'Thunderstorms with hail',
};

/** One hour [t, t + 1 h) at one place, the models combined (median), with their spread. */
export interface WeatherHour {
  t: number;
  tempC?: number;
  dewPointC?: number;
  /** Precipitation during the hour, mm (liquid equivalent). */
  precipMm?: number;
  /** Snowfall during the hour, cm. */
  snowCm?: number;
  /** Chance of precipitation, % (models that publish it). */
  precipProb?: number;
  condition?: Condition;
  visibilityM?: number;
  gustKmh?: number;
  /** How far the models disagree (max - min) for this hour. */
  spread: { tempC: number; precipMm: number; precipProb: number };
  /** Models with data for this hour. */
  models: number;
}

export interface WeatherLocation extends LatLng {
  /** Elevation of the weather grid point Open-Meteo used, m. */
  elevationM?: number;
  hours: WeatherHour[];
}

export interface WeatherData {
  /** IANA zone of the first location (Open-Meteo timezone=auto). */
  timeZone?: string;
  locations: WeatherLocation[];
  /** Models that returned data. */
  models: string[];
}

const median = (xs: number[]): number | undefined => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const spreadOf = (xs: number[]) => (xs.length > 1 ? Math.max(...xs) - Math.min(...xs) : 0);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

interface RawLocation {
  latitude?: number;
  longitude?: number;
  elevation?: number;
  timezone?: string;
  hourly?: Record<string, unknown>;
}

/** The value array for a variable from one model (suffixed key when several models were asked for). */
function series(hourly: Record<string, unknown>, v: string, model: string, single: boolean): unknown[] | undefined {
  const a = hourly[`${v}_${model}`] ?? (single ? hourly[v] : undefined);
  return Array.isArray(a) ? a : undefined;
}

/**
 * Normalizes an Open-Meteo forecast response (one location object, or a list for several coordinates).
 * Instantaneous values (temperature, dew point, visibility) come from the hour's own timestamp; per-hour sums and
 * the weather code (which cover the hour ending at each timestamp) come from the next one.
 */
export function normalizeOpenMeteo(json: unknown, points: LatLng[], models: readonly string[] = WEATHER_MODELS): WeatherData {
  const list: RawLocation[] = Array.isArray(json) ? (json as RawLocation[]) : json && typeof json === 'object' ? [json as RawLocation] : [];
  const single = models.length === 1;
  const usedModels = new Set<string>();
  const locations: WeatherLocation[] = list.map((loc, li) => {
    const hourly = (loc.hourly ?? {}) as Record<string, unknown>;
    const time = Array.isArray(hourly.time) ? (hourly.time as unknown[]) : [];
    const hours: WeatherHour[] = [];
    for (let i = 0; i < time.length; i++) {
      const ts = num(time[i]);
      if (ts === undefined) continue;
      const t = ts * 1000;
      const next = num(time[i + 1]) === ts + 3600 ? i + 1 : undefined;
      const vals: Record<string, number[]> = {};
      const codes: Condition[] = [];
      let present = 0;
      for (const m of models) {
        let any = false;
        const take = (v: string, idx: number | undefined) => {
          if (idx === undefined) return undefined;
          const x = num(series(hourly, v, m, single)?.[idx]);
          if (x !== undefined) any = true;
          return x;
        };
        const put = (k: string, x: number | undefined) => {
          if (x !== undefined) (vals[k] ??= []).push(x);
        };
        put('tempC', take('temperature_2m', i));
        put('dewPointC', take('dew_point_2m', i));
        put('visibilityM', take('visibility', i));
        put('precipMm', take('precipitation', next));
        put('snowCm', take('snowfall', next));
        put('precipProb', take('precipitation_probability', next));
        put('gustKmh', take('wind_gusts_10m', next));
        const c = wmoCondition(take('weather_code', next));
        if (c) codes.push(c);
        if (any) {
          present++;
          usedModels.add(m);
        }
      }
      if (!present) continue;
      const byRank = [...codes].sort((a, b) => CONDITION_RANK[a] - CONDITION_RANK[b]);
      const r = (k: string, digits = 1) => {
        const x = median(vals[k] ?? []);
        return x === undefined ? undefined : Math.round(x * 10 ** digits) / 10 ** digits;
      };
      hours.push({
        t,
        tempC: r('tempC'),
        dewPointC: r('dewPointC'),
        precipMm: r('precipMm', 2),
        snowCm: r('snowCm', 2),
        precipProb: r('precipProb', 0),
        // Median condition: half the models agree it is at least this bad.
        condition: byRank.length ? byRank[Math.floor((byRank.length - 1) / 2)] : undefined,
        visibilityM: r('visibilityM', 0),
        gustKmh: r('gustKmh', 0),
        spread: {
          tempC: Math.round(spreadOf(vals.tempC ?? []) * 10) / 10,
          precipMm: Math.round(spreadOf(vals.precipMm ?? []) * 100) / 100,
          precipProb: Math.round(spreadOf(vals.precipProb ?? [])),
        },
        models: present,
      });
    }
    const p = points[li];
    return {
      lat: p?.lat ?? num(loc.latitude) ?? 0,
      lng: p?.lng ?? num(loc.longitude) ?? 0,
      ...(num(loc.elevation) !== undefined ? { elevationM: num(loc.elevation) } : {}),
      hours,
    };
  });
  const timeZone = list.find((l) => typeof l.timezone === 'string' && l.timezone && l.timezone !== 'GMT')?.timezone;
  return { ...(timeZone ? { timeZone } : {}), locations, models: models.filter((m) => usedModels.has(m)) };
}

/** The hour covering instant t at a location (undefined outside the data). */
export function hourAt(loc: WeatherLocation | undefined, t: number): WeatherHour | undefined {
  if (!loc || !loc.hours.length) return undefined;
  const first = loc.hours[0].t;
  const i = Math.floor((t - first) / HOUR_MS);
  const h = loc.hours[i];
  return h && t >= h.t && t < h.t + HOUR_MS ? h : loc.hours.find((x) => t >= x.t && t < x.t + HOUR_MS);
}

/** Hours that end after `from` and start before `to` (hours are in time order, so this is a binary search). */
export function hoursBetween(loc: WeatherLocation | undefined, from: number, to: number): WeatherHour[] {
  if (!loc) return [];
  const hours = loc.hours;
  let lo = 0;
  let hi = hours.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (hours[mid].t + HOUR_MS > from) hi = mid;
    else lo = mid + 1;
  }
  let end = lo;
  while (end < hours.length && hours[end].t < to) end++;
  return hours.slice(lo, end);
}

export type ForecastConfidence = 'high' | 'medium' | 'low';

/** How much the models agree about an hour (single-model hours are 'medium': nothing to compare). */
export function confidenceOf(h: WeatherHour | undefined): ForecastConfidence {
  if (!h) return 'low';
  if (h.models < 2) return 'medium';
  const { tempC, precipMm, precipProb } = h.spread;
  if (precipMm > 1.5 || precipProb > 50 || tempC > 4) return 'low';
  if (precipMm > 0.5 || precipProb > 25 || tempC > 2) return 'medium';
  return 'high';
}

/** The location nearest a point. */
export function nearestLocation(data: WeatherData | undefined, p: LatLng): WeatherLocation | undefined {
  if (!data?.locations.length) return undefined;
  let best = data.locations[0];
  let bestD = Infinity;
  for (const l of data.locations) {
    const d = (l.lat - p.lat) ** 2 + ((l.lng - p.lng) * Math.cos((p.lat * Math.PI) / 180)) ** 2;
    if (d < bestD) {
      bestD = d;
      best = l;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// NWS alerts
// ---------------------------------------------------------------------------

export interface WeatherAlert {
  id: string;
  event: string;
  headline: string;
  severity: 'Extreme' | 'Severe' | 'Moderate' | 'Minor' | 'Unknown';
  /** Start and end of the alert, ms (end undefined = until further notice). */
  onset: number;
  ends?: number;
  /** A warning about something that makes driving dangerous (forces "High risk" while it is in effect). */
  drivingWarning: boolean;
}

/** Hazards that make the roads themselves dangerous: ice, snow, flooding, wind, storms, dense fog, dust. */
const DRIVING_HAZARD = /(winter storm|ice storm|blizzard|freezing|snow squall|lake effect snow|heavy snow|flood|high wind|extreme wind|hurricane|tropical storm|tornado|severe thunderstorm|dust storm|dense fog|avalanche)/i;

export function isDrivingWarning(event: string, severity: WeatherAlert['severity']): boolean {
  return DRIVING_HAZARD.test(event) && (/warning/i.test(event) || severity === 'Extreme');
}

const SEVERITY_RANK: Record<WeatherAlert['severity'], number> = { Unknown: 0, Minor: 1, Moderate: 2, Severe: 3, Extreme: 4 };

/** Normalizes an api.weather.gov /alerts/active GeoJSON answer. Cancelled and expired alerts are dropped. */
export function normalizeNwsAlerts(json: unknown, now: number): WeatherAlert[] {
  const features = json && typeof json === 'object' && Array.isArray((json as { features?: unknown }).features) ? (json as { features: unknown[] }).features : [];
  const out: WeatherAlert[] = [];
  // Merge in onset order so a chain of overlapping issuances collapses into one alert.
  const props = (f: unknown) => (f && typeof f === 'object' ? (f as { properties?: Record<string, unknown> }).properties : undefined) ?? {};
  const onsetOf = (f: unknown) => {
    const p = props(f);
    const t = Date.parse(typeof p.onset === 'string' ? p.onset : typeof p.effective === 'string' ? p.effective : '');
    return Number.isFinite(t) ? t : now;
  };
  const ordered = features.map((f) => ({ f, t: onsetOf(f) })).sort((a, b) => a.t - b.t).map((x) => x.f);
  for (const f of ordered) {
    const p = props(f);
    const event = typeof p.event === 'string' ? p.event.trim().slice(0, 80) : '';
    if (!event || p.messageType === 'Cancel' || p.status === 'Test' || p.status === 'Exercise') continue;
    const sev = typeof p.severity === 'string' && ['Extreme', 'Severe', 'Moderate', 'Minor'].includes(p.severity) ? (p.severity as WeatherAlert['severity']) : 'Unknown';
    const time = (v: unknown) => (typeof v === 'string' ? Date.parse(v) : NaN);
    const onset = [time(p.onset), time(p.effective)].find(Number.isFinite) ?? now;
    const endRaw = [time(p.ends), time(p.expires)].find(Number.isFinite);
    if (endRaw !== undefined && endRaw <= now) continue;
    const id = typeof p.id === 'string' ? p.id : `${event}-${onset}`;
    if (out.some((a) => a.id === id)) continue;
    // NWS often has two issuances of one event in force (an update beside the original). Merge overlapping ones of
    // the same event into one alert covering both, so the list doesn't repeat itself and coverage stays the same.
    const same = out.find(
      (a) => a.event === event && a.onset <= (endRaw ?? Infinity) && onset <= (a.ends ?? Infinity),
    );
    if (same) {
      const ends = same.ends === undefined || endRaw === undefined ? undefined : Math.max(same.ends, endRaw);
      if (ends === undefined) delete same.ends;
      else {
        if (ends !== same.ends && typeof p.headline === 'string') same.headline = p.headline.trim().slice(0, 240);
        same.ends = ends;
      }
      same.onset = Math.min(same.onset, onset);
      if (SEVERITY_RANK[sev] > SEVERITY_RANK[same.severity]) same.severity = sev;
      same.drivingWarning = isDrivingWarning(event, same.severity);
      continue;
    }
    out.push({
      id,
      event,
      headline: typeof p.headline === 'string' ? p.headline.trim().slice(0, 240) : event,
      severity: sev,
      onset,
      ...(endRaw !== undefined ? { ends: endRaw } : {}),
      drivingWarning: isDrivingWarning(event, sev),
    });
  }
  return out;
}

export const alertActiveAt = (a: WeatherAlert, from: number, to: number) => a.onset < to && (a.ends === undefined || a.ends > from);
