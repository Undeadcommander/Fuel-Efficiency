import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EpaVehicleRecord } from '../../src/shared/types';
import {
  CircuitBreaker,
  UpstreamError,
  clearFueleconomyCaches,
  getMakes,
  getModels,
  getOptions,
  getVehicle,
  getYears,
} from './fueleconomy';
import { catalogIndex, catalogYear, setVehicleCatalogReader, urlCatalogReader } from './vehicleCatalogSource';

const maintenancePage = () =>
  new Response(
    '<!DOCTYPE html><html><title>Site Down for Maintenance - fueleconomy.gov</title><h1>Site Down for Maintenance</h1></html>',
    { status: 503, headers: { 'content-type': 'text/html' } },
  );

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function record(id: number, year: number, model: string): EpaVehicleRecord {
  return {
    id,
    year,
    make: 'Mazda',
    model,
    vehicleClass: 'Compact Cars',
    fuelType: 'Regular Gasoline',
    cityMpg: 28,
    highwayMpg: 37,
    combinedMpg: 31,
    transmission: 'Automatic (S6)',
    drive: 'Front-Wheel Drive',
    turbo: false,
    supercharged: false,
    startStop: false,
  };
}

const catalogFiles: Record<string, unknown> = {
  'index.json': { v: 1, builtAt: '2026-12-10T23:21:19Z', settledThrough: 2024, years: [2025, 2024] },
  '2025.json': {
    v: 1,
    year: 2025,
    makes: {
      Mazda: {
        '3 4-Door 2WD': { c: 'Compact Cars', o: [[47989, 'Auto (S6), 4 cyl, 2.5 L']] },
        '3 4-Door 4WD': { c: 'Compact Cars', o: [[47990, 'Auto (S6), 4 cyl, 2.5 L'], [47991, 'Auto (S6), 4 cyl, 2.5 L, Turbo']] },
      },
      Toyota: { Camry: { c: 'Midsize Cars', o: [[48100, 'Auto (S8), 4 cyl, 2.5 L']] } },
    },
    records: { '47989': record(47989, 2025, '3 4-Door 2WD') },
  },
};

describe('fueleconomy.gov down for maintenance', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearFueleconomyCaches();
    setVehicleCatalogReader(null);
    fetchMock = vi.fn(async () => maintenancePage());
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    setVehicleCatalogReader(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('answers the maintenance page with a 503 at once, without retrying', async () => {
    const err = await getVehicle(47989).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 503, code: 'UPSTREAM_MAINTENANCE' });
    expect((err as Error).message).toMatch(/down for maintenance/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the record call normally retries twice
  });

  it('then pauses calls for a minute and tries again after', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T20:00:00Z'));
    await expect(getMakes(2025)).rejects.toMatchObject({ code: 'UPSTREAM_MAINTENANCE' });
    await expect(getModels(2025, 'Mazda')).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_MAINTENANCE' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-17T20:01:01Z'));
    fetchMock.mockImplementation(async () => json({ menuItem: [{ text: 'Mazda', value: 'Mazda' }] }));
    await expect(getMakes(2025)).resolves.toEqual(['Mazda']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves menus and records from the static catalog', async () => {
    setVehicleCatalogReader(async (file) => catalogFiles[file] ?? null);

    await expect(getYears()).resolves.toEqual([2025, 2024]);
    await expect(getMakes(2025)).resolves.toEqual(['Mazda', 'Toyota']);
    await expect(getModels(2025, 'Mazda')).resolves.toEqual(['3 4-Door 2WD', '3 4-Door 4WD']);
    await expect(getOptions(2025, 'Mazda', '3 4-Door 2WD')).resolves.toEqual([{ id: 47989, label: 'Auto (S6), 4 cyl, 2.5 L' }]);
    await expect(getVehicle(47989, 2025)).resolves.toMatchObject({ id: 47989, model: '3 4-Door 2WD' });
    // Without a year: found in a year file this isolate already holds.
    await expect(getVehicle(47989)).resolves.toMatchObject({ id: 47989 });
  });

  it('keeps the original error when the catalog has no answer', async () => {
    setVehicleCatalogReader(async (file) => catalogFiles[file] ?? null);
    await expect(getOptions(2025, 'Mazda', 'CX-5 4WD')).rejects.toMatchObject({ code: 'UPSTREAM_MAINTENANCE' });
    await expect(getMakes(1999)).rejects.toMatchObject({ code: 'UPSTREAM_MAINTENANCE' });
    await expect(getVehicle(12345)).rejects.toMatchObject({ code: 'UPSTREAM_MAINTENANCE' });
  });

  it('does not use the catalog for an id fueleconomy.gov says does not exist', async () => {
    setVehicleCatalogReader(async (file) => catalogFiles[file] ?? null);
    fetchMock.mockImplementation(async () => new Response('Not Found', { status: 404 }));
    await expect(getVehicle(47989, 2025)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('prefers the live answer when fueleconomy.gov works', async () => {
    const reader = vi.fn(async (file: string) => catalogFiles[file] ?? null);
    setVehicleCatalogReader(reader);
    fetchMock.mockImplementation(async () => json({ menuItem: [{ text: 'Mazda', value: 'Mazda' }] }));
    await expect(getMakes(2025)).resolves.toEqual(['Mazda']);
    expect(reader).not.toHaveBeenCalled();
  });
});

describe('CircuitBreaker', () => {
  afterEach(() => vi.useRealTimers());

  it('opens after repeated failures, counts "not found" as reachable, and lets one probe through after the pause', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T20:00:00Z'));
    const breaker = new CircuitBreaker('fueleconomy.gov', 3, 60_000);
    const failed = new UpstreamError('fueleconomy.gov is having trouble right now (HTTP 500)', 502, 'UPSTREAM_FAILED');

    breaker.failure(failed);
    breaker.failure(failed);
    breaker.failure(new UpstreamError('no such record', 404, 'NOT_FOUND')); // answered: the count starts over
    breaker.failure(failed);
    breaker.failure(failed);
    expect(breaker.isOpen).toBe(false);
    breaker.failure(failed);
    expect(breaker.isOpen).toBe(true);
    expect(() => breaker.check()).toThrow(/not responding right now/);

    vi.setSystemTime(new Date('2026-12-17T20:01:00Z'));
    expect(() => breaker.check()).not.toThrow(); // the probe
    expect(() => breaker.check()).toThrow(); // others wait for it
    breaker.failure(failed); // probe failed: paused again
    expect(() => breaker.check()).toThrow();

    vi.setSystemTime(new Date('2026-12-17T20:02:00Z'));
    expect(() => breaker.check()).not.toThrow();
    breaker.failure(new UpstreamError('no such record', 404, 'NOT_FOUND')); // reachable: closes
    expect(breaker.isOpen).toBe(false);
    breaker.failure(failed);
    expect(breaker.isOpen).toBe(false);
  });

  it('sends another probe when one never reports back', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const breaker = new CircuitBreaker('fueleconomy.gov', 1, 60_000);
    breaker.failure(new UpstreamError('HTTP 500', 502, 'UPSTREAM_FAILED'));
    vi.setSystemTime(Date.now() + 60_000);
    breaker.check();
    expect(() => breaker.check()).toThrow();
    vi.setSystemTime(Date.now() + 60_000);
    expect(() => breaker.check()).not.toThrow();
  });
});

describe('CircuitBreaker after maintenance', () => {
  afterEach(() => vi.useRealTimers());

  it('pauses again when the probe fails, even below the failure threshold', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T20:00:00Z'));
    const breaker = new CircuitBreaker('fueleconomy.gov', 3, 60_000);
    breaker.failure(new UpstreamError('fueleconomy.gov is down for maintenance right now. Try again later.', 503, 'UPSTREAM_MAINTENANCE'));
    vi.setSystemTime(new Date('2026-12-17T20:01:01Z'));
    expect(() => breaker.check()).not.toThrow(); // probe
    breaker.failure(new UpstreamError('fueleconomy.gov is having trouble right now (HTTP 502)', 502, 'UPSTREAM_FAILED'));
    expect(() => breaker.check()).toThrow(/down for maintenance/);
    expect(breaker.isOpen).toBe(true);
  });
});

describe('vehicleCatalogSource', () => {
  afterEach(() => setVehicleCatalogReader(null));

  it('treats an empty catalog as none and remembers a missing file for a while', async () => {
    const reader = vi.fn(async (file: string) =>
      file === 'index.json' ? { v: 1, builtAt: 'x', settledThrough: 0, years: [] } : null,
    );
    setVehicleCatalogReader(reader);
    await expect(catalogIndex()).resolves.toBeNull();
    await expect(catalogIndex()).resolves.toBeNull();
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('only reads year files the index lists, and keeps them', async () => {
    const reader = vi.fn(async (file: string) => catalogFiles[file] ?? null);
    setVehicleCatalogReader(reader);
    await expect(catalogYear(2010)).resolves.toBeNull();
    expect((await catalogYear(2025))?.year).toBe(2025);
    expect((await catalogYear(2025))?.year).toBe(2025);
    expect(reader.mock.calls.map(([f]) => f)).toEqual(['index.json', '2025.json']);
  });

  it('shares one read between concurrent first requests, and junk years never evict real ones', async () => {
    const reader = vi.fn(async (file: string) => catalogFiles[file] ?? null);
    setVehicleCatalogReader(reader);
    const [a, b] = await Promise.all([catalogYear(2025), catalogYear(2025)]);
    expect(a?.year).toBe(2025);
    expect(b).toBe(a);
    for (const junk of [1000, 1001, 1002, 1003]) await expect(catalogYear(junk)).resolves.toBeNull();
    await catalogYear(2025);
    expect(reader.mock.calls.filter(([f]) => f === '2025.json')).toHaveLength(1);
  });

  it('urlCatalogReader rejects non-JSON answers (an HTML fallback page)', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      String(url).endsWith('index.json') ? json({ ok: true }) : new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    );
    const read = urlCatalogReader('https://example.test/vehicles/v1/', fetchImpl as unknown as typeof fetch);
    await expect(read('index.json')).resolves.toEqual({ ok: true });
    await expect(read('2025.json')).resolves.toBeNull();
    expect(String(fetchImpl.mock.calls[0][0])).toBe('https://example.test/vehicles/v1/index.json');
  });
});
