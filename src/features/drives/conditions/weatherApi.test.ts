/** The forecast falls back to the National Weather Service, and says the first reason when both fail. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOUR_MS } from '../../../engine/drives/safety/weather';
import { fetchWeather, resetWeatherRest } from './weatherApi';

const NEAR = [{ lat: 39.7, lng: -75.8 }, { lat: 39.71, lng: -75.81 }];
const FAR = { lat: 40.4, lng: -75.8 };
const GRID = 'https://api.weather.gov/gridpoints/LWX/1,2';
const span = (h: number) => `${new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 6 * HOUR_MS).toISOString()}/PT${h}H`;
const grid = () => ({
  properties: {
    temperature: { uom: 'wmoUnit:degC', values: [{ validTime: span(80), value: 4 }] },
    quantitativePrecipitation: { uom: 'wmoUnit:mm', values: [{ validTime: span(80), value: 0 }] },
  },
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let openMeteo: (signal?: AbortSignal) => Promise<Response>;
let nws: (url: string) => Response;
const asked: string[] = [];
beforeEach(() => {
  asked.length = 0;
  resetWeatherRest();
  openMeteo = async () => json({ error: true, reason: 'Daily API request limit exceeded. Please try again tomorrow.' }, 429);
  nws = (url) => (url.includes('/points/') ? json({ properties: { forecastGridData: GRID, timeZone: 'America/New_York' } }) : json(grid()));
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    asked.push(input);
    return input.startsWith('https://api.weather.gov/') ? nws(input) : openMeteo(init?.signal ?? undefined);
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('fetchWeather', () => {
  it('uses the National Weather Service when Open-Meteo is over its limit or unreachable', async () => {
    const data = await fetchWeather([...NEAR, FAR]);
    expect(data).toMatchObject({ models: ['nws'], timeZone: 'America/New_York' });
    // Neighbouring points share a forecast.
    expect(data.locations.map((l) => l.lat)).toEqual([39.7, 40.4]);
    expect(asked).toContain('https://api.weather.gov/points/39.7,-75.8');
    resetWeatherRest();
    openMeteo = async () => {
      throw new TypeError('offline');
    };
    expect((await fetchWeather(NEAR)).models).toEqual(['nws']);
  });

  it('keeps the places that answered', async () => {
    const all = nws;
    nws = (url) => (url.includes('/points/40.4') ? json({}, 500) : all(url));
    expect((await fetchWeather([...NEAR, FAR])).locations).toHaveLength(1);
  });

  it('never follows a forecast link to another site', async () => {
    nws = () => json({ properties: { forecastGridData: 'https://example.com/x' } });
    await expect(fetchWeather(NEAR)).rejects.toThrow();
    expect(asked.some((u) => u.includes('example.com'))).toBe(false);
  });

  it('says why when both fail', async () => {
    nws = () => json({}, 500);
    await expect(fetchWeather(NEAR)).rejects.toThrow('reached its daily limit for your connection');
    resetWeatherRest();
    openMeteo = async () => json({ reason: 'Minutely API request limit exceeded.' }, 429);
    await expect(fetchWeather(NEAR)).rejects.toThrow('Try again in a minute.');
  });

  describe('timing', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());
    const askedOpenMeteo = () => asked.filter((u) => u.startsWith('https://api.open-meteo.com/')).length;

    it('leaves Open-Meteo alone for a while after it hit its limit', async () => {
      openMeteo = async () => json({ reason: 'Minutely API request limit exceeded.' }, 429);
      await fetchWeather(NEAR);
      vi.advanceTimersByTime(30_000);
      expect((await fetchWeather([FAR])).models).toEqual(['nws']);
      expect(askedOpenMeteo()).toBe(1);
      vi.advanceTimersByTime(31_000);
      await fetchWeather(NEAR);
      expect(askedOpenMeteo()).toBe(2);
    });

    it('asks the National Weather Service as well when Open-Meteo is slow, and calls the slower one off', async () => {
      let signal: AbortSignal | undefined;
      openMeteo = (s) => {
        signal = s;
        return new Promise((_, reject) => s!.addEventListener('abort', () => reject(s!.reason)));
      };
      const load = fetchWeather(NEAR);
      await vi.advanceTimersByTimeAsync(2_900);
      expect(asked).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200);
      expect((await load).models).toEqual(['nws']);
      expect(signal!.aborted).toBe(true);
    });

    it('does not start a second download while the first is coming in', async () => {
      openMeteo = async () => new Response(new ReadableStream({ start: (c) => void setTimeout(() => (c.enqueue(new TextEncoder().encode('[]')), c.close()), 8_000) }));
      const load = fetchWeather(NEAR);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(asked).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      // It held no forecast after all: now the backup is asked.
      expect((await load).models).toEqual(['nws']);
    });
  });

  it('does not ask anyone else once the load was called off', async () => {
    const ac = new AbortController();
    openMeteo = async () => {
      ac.abort();
      throw new DOMException('Aborted', 'AbortError');
    };
    await expect(fetchWeather(NEAR, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(asked).toHaveLength(1);
  });

  it('reports a load called off during the backup as called off, not as a weather error', async () => {
    const ac = new AbortController();
    nws = () => {
      ac.abort();
      throw new DOMException('Aborted', 'AbortError');
    };
    await expect(fetchWeather(NEAR, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
