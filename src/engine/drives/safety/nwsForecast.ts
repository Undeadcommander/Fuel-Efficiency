/**
 * The National Weather Service's gridded forecast as hourly rows: the stand-in for when Open-Meteo can't answer. One
 * forecast instead of three models, and it starts only a few hours back, so rain from earlier in the day can be missing
 * (`models` is `['nws']`, which the panel says). Pure: the fetch lives in src/features/drives/conditions/weatherApi.ts.
 */
import type { LatLng } from '../../../shared/types';
import { FORECAST_HOURS, HOUR_MS, type Condition, type WeatherHour, type WeatherLocation } from './weather';

export const NWS_MODEL = 'nws';

interface Span {
  from: number;
  to: number;
  value: unknown;
}

/** "2026-12-23T08:00:00+00:00/P1DT6H" as a time span, ms. */
function parseValidTime(s: unknown): { from: number; to: number } | undefined {
  const m = typeof s === 'string' ? /^([^/]+)\/P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(s) : null;
  const from = m ? Date.parse(m[1]) : NaN;
  if (!m || !Number.isFinite(from)) return undefined;
  const ms = (Number(m[2] ?? 0) * 24 + Number(m[3] ?? 0)) * HOUR_MS + Number(m[4] ?? 0) * 60_000;
  return ms > 0 ? { from, to: from + ms } : undefined;
}

/** One layer's spans in time order; none when it comes in another unit than the one expected. */
function layer(props: Record<string, unknown>, name: string, unit?: string): Span[] {
  const l = props[name] as { uom?: unknown; values?: unknown } | undefined;
  if (!l || !Array.isArray(l.values) || (unit && l.uom !== `wmoUnit:${unit}`)) return [];
  return (l.values as Array<{ validTime?: unknown; value?: unknown } | null>)
    .flatMap((v) => {
      const t = parseValidTime(v?.validTime);
      return t && v?.value !== null && v?.value !== undefined ? [{ ...t, value: v.value }] : [];
    })
    .sort((a, b) => a.from - b.from);
}

const spanAt = (spans: Span[], t: number) => spans.find((s) => t >= s.from && t < s.to);
const numberAt = (spans: Span[], t: number) => {
  const v = spanAt(spans, t)?.value;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
};
/** An amount given for a whole span (rain over 6 h), as this hour's even share of it. */
const hourShare = (spans: Span[], t: number) => {
  const s = spanAt(spans, t);
  const v = numberAt(spans, t);
  return s && v !== undefined ? (v * HOUR_MS) / Math.max(HOUR_MS, s.to - s.from) : undefined;
};

/** Too unlikely or too local to plan the drive around. */
const UNLIKELY = new Set(['slight_chance', 'isolated']);
/** Counted only for the dangerous kinds, where a real chance is enough to say so. */
const POSSIBLE = new Set(['chance', 'scattered', 'patchy']);

/** The worst weather in force; ordinary rain, snow and fog count from "likely" up (the amounts cover the rest). */
function conditionAt(spans: Span[], t: number): Condition | undefined {
  const list = spanAt(spans, t)?.value;
  let rain: Condition | undefined;
  let snow = false;
  let fog = false;
  let ice = false;
  let thunder = false;
  for (const w of Array.isArray(list) ? (list as Array<{ weather?: unknown; coverage?: unknown } | null>) : []) {
    const kind = typeof w?.weather === 'string' ? w.weather : '';
    const coverage = typeof w?.coverage === 'string' ? w.coverage : '';
    if (!kind || UNLIKELY.has(coverage)) continue;
    if (kind === 'thunderstorms') thunder = true;
    else if (kind === 'freezing_rain' || kind === 'freezing_drizzle') ice = true;
    else if (POSSIBLE.has(coverage)) continue;
    else if (/snow|sleet|ice_pellets|blizzard/.test(kind)) snow = true;
    else if (/fog/.test(kind)) fog = true;
    else if (/rain/.test(kind)) rain = 'rain';
    else if (kind === 'drizzle') rain ??= 'drizzle';
  }
  return thunder ? 'thunder' : ice ? 'freezing-rain' : snow ? 'snow' : rain === 'rain' ? rain : fog ? 'fog' : rain;
}

/** Normalizes an api.weather.gov /gridpoints answer; undefined when it holds no usable forecast. */
export function normalizeNwsGrid(json: unknown, point: LatLng, now: number): WeatherLocation | undefined {
  const props = (json as { properties?: Record<string, unknown> } | null | undefined)?.properties;
  if (!props || typeof props !== 'object') return undefined;
  const temp = layer(props, 'temperature', 'degC');
  const rain = layer(props, 'quantitativePrecipitation', 'mm');
  // Without these two, ice and wet roads can't be judged: better no forecast than one that reads as safe.
  if (!temp.length || !rain.length) return undefined;
  const dew = layer(props, 'dewpoint', 'degC');
  const snow = layer(props, 'snowfallAmount', 'mm');
  const glaze = layer(props, 'iceAccumulation', 'mm');
  const chance = layer(props, 'probabilityOfPrecipitation', 'percent');
  const gust = layer(props, 'windGust', 'km_h-1');
  const visibility = layer(props, 'visibility', 'm');
  const sky = layer(props, 'skyCover', 'percent');
  const weather = layer(props, 'weather');

  const round = (x: number | undefined, digits: number) => (x === undefined ? undefined : Math.round(x * 10 ** digits) / 10 ** digits);
  const hours: WeatherHour[] = [];
  const end = Math.min(temp[temp.length - 1].to, now + FORECAST_HOURS * HOUR_MS);
  for (let t = Math.ceil(temp[0].from / HOUR_MS) * HOUR_MS; t < end; t += HOUR_MS) {
    const tempC = round(numberAt(temp, t), 1);
    const precipMm = round(hourShare(rain, t), 2);
    if (tempC === undefined || precipMm === undefined) continue;
    const snowMm = hourShare(snow, t);
    const cover = numberAt(sky, t);
    const clouds: Condition | undefined = cover === undefined ? undefined : cover < 13 ? 'clear' : cover < 63 ? 'partly-cloudy' : 'cloudy';
    hours.push({
      t,
      tempC,
      dewPointC: round(numberAt(dew, t), 1),
      precipMm,
      snowCm: snowMm === undefined ? undefined : round(snowMm / 10, 2),
      precipProb: round(numberAt(chance, t), 0),
      condition: (hourShare(glaze, t) ?? 0) >= 0.02 ? 'freezing-rain' : (conditionAt(weather, t) ?? clouds),
      visibilityM: round(numberAt(visibility, t), 0),
      gustKmh: round(numberAt(gust, t), 0),
      spread: { tempC: 0, precipMm: 0, precipProb: 0 },
      models: 1,
    });
  }
  // It has to cover now, or every "right now" would silently lack its weather.
  if (!hours.some((h) => now >= h.t && now < h.t + HOUR_MS)) return undefined;
  const el = props.elevation as { unitCode?: unknown; value?: unknown } | undefined;
  const elevationM = el?.unitCode === 'wmoUnit:m' && typeof el.value === 'number' && Number.isFinite(el.value) ? el.value : undefined;
  return { lat: point.lat, lng: point.lng, ...(elevationM !== undefined ? { elevationM } : {}), hours };
}
