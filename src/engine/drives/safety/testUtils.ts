/** Test helpers for the safety engine: synthetic hourly weather around a point. Not used by the app. */
import type { LatLng } from '../../../shared/types';
import { HOUR_MS, type WeatherData, type WeatherHour } from './weather';

export type HourSpec = Partial<Omit<WeatherHour, 't' | 'spread' | 'models'>> & { spread?: Partial<WeatherHour['spread']>; models?: number };

/**
 * Hourly weather at one location from `from` for `hours` hours; `at(t)` overrides the dry, mild default per hour.
 */
export function syntheticWeather(at: LatLng, from: number, hours: number, spec: (t: number) => HourSpec = () => ({}), elevationM?: number): WeatherData {
  const start = Math.floor(from / HOUR_MS) * HOUR_MS;
  const list: WeatherHour[] = [];
  for (let i = 0; i < hours; i++) {
    const t = start + i * HOUR_MS;
    const s = spec(t);
    list.push({
      t,
      tempC: 18,
      dewPointC: 8,
      precipMm: 0,
      snowCm: 0,
      precipProb: 0,
      condition: 'clear',
      visibilityM: 20_000,
      gustKmh: 15,
      ...s,
      spread: { tempC: 0.5, precipMm: 0, precipProb: 0, ...s.spread },
      models: s.models ?? 3,
    });
  }
  return { timeZone: 'America/Los_Angeles', locations: [{ ...at, ...(elevationM !== undefined ? { elevationM } : {}), hours: list }], models: ['gfs_seamless', 'ecmwf_ifs025', 'icon_seamless'] };
}
