import { describe, expect, it } from 'vitest';
import { normalizeNwsGrid } from './nwsForecast';
import { HOUR_MS } from './weather';

const NOW = Date.UTC(2026, 11, 23, 15, 30);
const P = { lat: 39.7, lng: -75.8 };
const at = (h: number, dur = 'PT1H') => `${new Date(Date.UTC(2026, 11, 23, h)).toISOString().replace('.000Z', '+00:00')}/${dur}`;
const w = (weather: string, coverage: string | null) => ({ weather, coverage });
const grid = (over: Record<string, unknown> = {}) => ({
  properties: {
    elevation: { unitCode: 'wmoUnit:m', value: 91.1 },
    temperature: { uom: 'wmoUnit:degC', values: [{ validTime: at(8, 'P1DT4H'), value: 3.89 }, { validTime: at(36, 'P5D'), value: -2 }] },
    quantitativePrecipitation: { uom: 'wmoUnit:mm', values: [{ validTime: at(8, 'PT10H'), value: 0 }, { validTime: at(18, 'PT6H'), value: 12 }, { validTime: at(24, 'P6D'), value: 0 }] },
    ...over,
  },
});
const hour = (g: unknown, h: number) => normalizeNwsGrid(g, P, NOW)!.hours.find((x) => x.t === Date.UTC(2026, 11, 23, h))!;

describe('normalizeNwsGrid', () => {
  it('spreads spans over their hours, up to two days ahead', () => {
    const loc = normalizeNwsGrid(grid({ snowfallAmount: { uom: 'wmoUnit:mm', values: [{ validTime: at(18, 'PT6H'), value: 60 }] } }), P, NOW)!;
    expect(loc).toMatchObject({ ...P, elevationM: 91.1 });
    expect(loc.hours[0].t).toBe(Date.UTC(2026, 11, 23, 8));
    expect(loc.hours[loc.hours.length - 1].t).toBeLessThan(NOW + 50 * HOUR_MS);
    expect(loc.hours.length).toBe(58);
    expect(hour(grid(), 17)).toMatchObject({ tempC: 3.9, precipMm: 0, models: 1 });
    expect(hour(grid(), 20).precipMm).toBe(2);
    expect(loc.hours.find((x) => x.t === Date.UTC(2026, 11, 23, 20))!.snowCm).toBe(1);
    expect(hour(grid(), 40).tempC).toBe(-2);
  });

  it('counts a real chance of storms or ice, and other weather once it is likely', () => {
    const c = (...list: unknown[]) => hour(grid({ skyCover: { uom: 'wmoUnit:percent', values: [{ validTime: at(8, 'P1D'), value: 90 }] }, weather: { values: [{ validTime: at(14, 'PT6H'), value: list }] } }), 15).condition;
    expect(c(w('thunderstorms', 'chance'), w('rain_showers', 'likely'))).toBe('thunder');
    expect(c(w('thunderstorms', 'slight_chance'), w('rain_showers', 'likely'))).toBe('rain');
    expect(c(w('freezing_rain', 'chance'))).toBe('freezing-rain');
    expect(c(w('rain', 'chance'))).toBe('cloudy');
    expect(c(w('snow_showers', 'definite'), w('rain', 'likely'))).toBe('snow');
    expect(c(w('fog', 'areas'))).toBe('fog');
    expect(c({ weather: null, coverage: null })).toBe('cloudy');
    expect(hour(grid({ iceAccumulation: { uom: 'wmoUnit:mm', values: [{ validTime: at(14, 'PT6H'), value: 1 }] } }), 15).condition).toBe('freezing-rain');
  });

  it('gives no forecast rather than one that reads as safe', () => {
    expect(normalizeNwsGrid(null, P, NOW)).toBeUndefined();
    expect(normalizeNwsGrid({ properties: {} }, P, NOW)).toBeUndefined();
    expect(normalizeNwsGrid(grid({ quantitativePrecipitation: { uom: 'wmoUnit:mm', values: [] } }), P, NOW)).toBeUndefined();
    // Another unit than expected.
    expect(normalizeNwsGrid(grid({ temperature: { uom: 'wmoUnit:degF', values: [{ validTime: at(8, 'P2D'), value: 39 }] } }), P, NOW)).toBeUndefined();
    // Nothing for the current hour.
    expect(normalizeNwsGrid(grid({ temperature: { uom: 'wmoUnit:degC', values: [{ validTime: at(8, 'PT3H'), value: 4 }] } }), P, NOW)).toBeUndefined();
    expect(normalizeNwsGrid(grid({ temperature: { uom: 'wmoUnit:degC', values: [{ validTime: 'soon', value: 4 }, null] } }), P, NOW)).toBeUndefined();
  });
});
