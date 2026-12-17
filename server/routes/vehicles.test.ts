import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import samples from '../../src/engine/vehicleData/fixtures/epa-raw-samples.json';
import type { ApiError, VehicleOption, VehicleRecordResponse, VinDecodeResult } from '../../src/shared/api';
import { createApp } from '../app';
import { clearFueleconomyCaches } from '../lib/fueleconomy';
import { setVehicleCatalogReader } from '../lib/vehicleCatalogSource';
import { clearVpicCaches } from '../lib/vpic';

const realFetch = globalThis.fetch;

type UpstreamHandler = (url: string) => Response | Promise<Response>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function expectExactApiError(body: unknown, expectedCode: string) {
  expect(body).toBeTypeOf('object');
  expect(body).not.toBeNull();
  const obj = body as Record<string, unknown>;
  expect(Object.keys(obj).sort()).toEqual(['code', 'error']);
  expect(typeof obj.error).toBe('string');
  expect((obj.error as string).length).toBeGreaterThan(0);
  expect(obj.code).toBe(expectedCode);
  const typed: ApiError = { error: obj.error as string, code: obj.code as string };
  expect(typed.code).toBe(expectedCode);
}

describe('/api/vehicles HTTP routes', () => {
  let server: Server;
  let baseUrl: string;
  let upstreamHandler: UpstreamHandler;

  const camryRaw = samples.find((s) => s.category === 'gas-midsize-8at')!.raw;

  const defaultUpstream: UpstreamHandler = (url) => {
    if (url.endsWith('/vehicle/menu/year')) {
      return jsonResponse({
        menuItem: [
          { text: '2020', value: '2020' },
          { text: '2022', value: '2022' },
          { text: '2021', value: '2021' },
        ],
      });
    }
    if (url.includes('/vehicle/menu/make?')) {
      return jsonResponse({
        menuItem: [
          { text: 'Toyota', value: 'Toyota' },
          { text: 'Ford', value: 'Ford' },
        ],
      });
    }
    if (url.includes('/vehicle/menu/model?')) {
      return jsonResponse({
        menuItem: [
          { text: 'Camry', value: 'Camry' },
          { text: 'Camry LE/SE', value: 'Camry LE/SE' },
          { text: 'RAV4 Hybrid  AWD', value: 'RAV4 Hybrid  AWD' },
        ],
      });
    }
    if (url.includes('/vehicle/menu/options?')) {
      return jsonResponse({
        menuItem: [
          { text: 'Auto (S8), 4 cyl, 2.5 L', value: '43305' },
          { text: 'Auto (S8), 6 cyl, 3.5 L', value: '43302' },
        ],
      });
    }
    if (url.endsWith('/vehicle/43305')) {
      return jsonResponse(camryRaw);
    }
    if (url.endsWith('/vehicle/999999')) {
      return new Response('<html>Not Found</html>', { status: 404 });
    }
    if (url.includes('vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/1HGCM82633A004352')) {
      return jsonResponse({
        Results: [
          {
            ModelYear: '2021',
            Make: 'TOYOTA',
            Model: 'Camry',
            Trim: 'LE',
            DisplacementL: '2.5',
            EngineCylinders: '4',
            FuelTypePrimary: 'Gasoline',
            TransmissionStyle: 'Automatic',
            TransmissionSpeeds: '8',
          },
        ],
      });
    }
    if (url.includes('vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/11111111111111111')) {
      return jsonResponse({
        Results: [{ ModelYear: '', Make: '', Model: '', ErrorCode: '6' }],
      });
    }
    throw new Error(`Unexpected upstream URL in test: ${url}`);
  };

  beforeAll(async () => {
    const app = createApp();
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    clearFueleconomyCaches();
    clearVpicCaches();
    upstreamHandler = defaultUpstream;

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(`${baseUrl}/`) || url.startsWith(`http://localhost:${(server.address() as AddressInfo).port}/`)) {
        return realFetch(input, init);
      }
      if (url.startsWith('https://www.fueleconomy.gov/') || url.startsWith('https://vpic.nhtsa.dot.gov/')) {
        return upstreamHandler(url);
      }
      throw new Error(`Blocked unexpected network request: ${url}`);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function apiGet(path: string) {
    const res = await realFetch(`${baseUrl}${path}`);
    const body = (await res.json()) as unknown;
    return { status: res.status, headers: res.headers, body };
  }

  it('serves GET /api/vehicles/years with max-age Cache-Control', async () => {
    const { status, headers, body } = await apiGet('/api/vehicles/years');
    expect(status).toBe(200);
    expect(headers.get('cache-control')).toBe('public, max-age=86400, stale-while-revalidate=604800');
    expect(body).toEqual([2022, 2021, 2020]);
  });

  it('serves GET /api/vehicles/makes, /models, and /options matching src/shared/api.ts', async () => {
    const makes = await apiGet('/api/vehicles/makes?year=2021');
    expect(makes.status).toBe(200);
    expect(makes.headers.get('cache-control')).toMatch(/max-age=\d+/);
    expect(makes.body).toEqual(['Ford', 'Toyota']);

    const models = await apiGet('/api/vehicles/models?year=2021&make=Toyota');
    expect(models.status).toBe(200);
    expect(models.headers.get('cache-control')).toMatch(/max-age=\d+/);
    expect(models.body).toEqual(['Camry', 'Camry LE/SE', 'RAV4 Hybrid  AWD']);

    const options = await apiGet('/api/vehicles/options?year=2021&make=Toyota&model=Camry');
    expect(options.status).toBe(200);
    expect(options.headers.get('cache-control')).toMatch(/max-age=\d+/);
    const typedOptions = options.body as VehicleOption[];
    expect(typedOptions).toEqual([
      { id: 43305, label: 'Auto (S8), 4 cyl, 2.5 L' },
      { id: 43302, label: 'Auto (S8), 6 cyl, 3.5 L' },
    ]);
  });

  it('serves GET /api/vehicles/:id and GET /api/vehicles/vin/:vin', async () => {
    const vehicleRes = await apiGet('/api/vehicles/43305');
    expect(vehicleRes.status).toBe(200);
    expect(vehicleRes.headers.get('cache-control')).toMatch(/max-age=\d+/);
    const vehicle = vehicleRes.body as VehicleRecordResponse;
    expect(vehicle.id).toBe(43305);
    expect(vehicle.make).toBe('Toyota');
    expect(vehicle.model).toBe('Camry LE/SE');
    expect(vehicle.combinedMpg).toBe(32);

    const vinRes = await apiGet('/api/vehicles/vin/1hgcm-8263-3a004352');
    expect(vinRes.status).toBe(200);
    expect(vinRes.headers.get('cache-control')).toMatch(/max-age=\d+/);
    const decoded = vinRes.body as VinDecodeResult;
    expect(decoded.vin).toBe('1HGCM82633A004352');
    expect(decoded.year).toBe(2021);
    expect(decoded.make).toBe('Toyota');
    expect(decoded.model).toBe('Camry');
    expect(decoded.options[0].id).toBe(43305);
  });

  it('accepts boundary model years (1984 and currentYear + 2)', async () => {
    const maxYear = new Date().getFullYear() + 2;
    const minRes = await apiGet('/api/vehicles/makes?year=1984');
    expect(minRes.status).toBe(200);
    const maxRes = await apiGet(`/api/vehicles/makes?year=${maxYear}`);
    expect(maxRes.status).toBe(200);
  });

  it('returns 400 BAD_REQUEST with no-store for invalid query parameters, id, and VINs', async () => {
    const tooNewYear = new Date().getFullYear() + 3;
    const longMake = 'A'.repeat(101);

    const badPaths = [
      '/api/vehicles/makes',
      '/api/vehicles/makes?year=abc',
      '/api/vehicles/makes?year=1983',
      `/api/vehicles/makes?year=${tooNewYear}`,
      '/api/vehicles/models?year=2021',
      '/api/vehicles/models?year=2021&make=%20%20',
      `/api/vehicles/models?year=2021&make=${longMake}`,
      '/api/vehicles/models?year=2021&make=Toyota%00',
      '/api/vehicles/options?year=2021&make=Toyota',
      '/api/vehicles/abc',
      '/api/vehicles/0',
      '/api/vehicles/1234567890',
      '/api/vehicles/vin/1HGCM82633A00435',
      '/api/vehicles/vin/1HGCM82633A0043520',
      '/api/vehicles/vin/1HGCM82633O004352',
    ];

    for (const path of badPaths) {
      const res = await apiGet(path);
      expect(res.status, `expected 400 for ${path}`).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expectExactApiError(res.body, 'BAD_REQUEST');
    }
  });

  it('returns 404 NOT_FOUND with no-store for an unknown vehicle id', async () => {
    const res = await apiGet('/api/vehicles/999999');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectExactApiError(res.body, 'NOT_FOUND');
  });

  it('returns 404 VIN_NOT_DECODED with no-store when vPIC cannot decode the VIN', async () => {
    const res = await apiGet('/api/vehicles/vin/11111111111111111');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectExactApiError(res.body, 'VIN_NOT_DECODED');
  });

  it('returns 502 UPSTREAM_FAILED with no-store when every upstream attempt returns 500', async () => {
    let calls = 0;
    upstreamHandler = () => {
      calls += 1;
      return new Response('Upstream Error', { status: 500 });
    };

    const res = await apiGet('/api/vehicles/years');
    expect(res.status).toBe(502);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectExactApiError(res.body, 'UPSTREAM_FAILED');
    expect(calls).toBe(2); // first try + 1 menu retry
  });

  describe('when fueleconomy.gov is down for maintenance', () => {
    const maintenance = () =>
      new Response('<html><h1>Site Down for Maintenance</h1><p>fueleconomy.gov is currently down for maintenance.</p></html>', {
        status: 503,
        headers: { 'content-type': 'text/html' },
      });
    afterEach(() => setVehicleCatalogReader(null));

    it('answers 503 UPSTREAM_MAINTENANCE with Retry-After at once, without retrying', async () => {
      let calls = 0;
      upstreamHandler = () => {
        calls += 1;
        return maintenance();
      };
      setVehicleCatalogReader(null);

      const res = await apiGet('/api/vehicles/options?year=2025&make=Mazda&model=3%204-Door%202WD');
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('retry-after')).toBe('60');
      expectExactApiError(res.body, 'UPSTREAM_MAINTENANCE');
      expect((res.body as ApiError).error).toMatch(/down for maintenance/);
      expect(calls).toBe(1);
    });

    it('serves menus and year-hinted records from the static catalog', async () => {
      upstreamHandler = maintenance;
      const record = { ...sampleRecord(), id: 47989, year: 2025, make: 'Mazda', model: '3 4-Door 2WD' };
      const files: Record<string, unknown> = {
        'index.json': { v: 1, builtAt: '2026-12-10T00:00:00Z', settledThrough: 2024, years: [2025] },
        '2025.json': {
          v: 1,
          year: 2025,
          makes: { Mazda: { '3 4-Door 2WD': { c: 'Compact Cars', o: [[47989, 'Auto (S6), 4 cyl, 2.5 L']] } } },
          records: { '47989': record },
        },
      };
      setVehicleCatalogReader(async (file) => files[file] ?? null);

      const options = await apiGet('/api/vehicles/options?year=2025&make=Mazda&model=3%204-Door%202WD');
      expect(options.status).toBe(200);
      expect(options.body).toEqual([{ id: 47989, label: 'Auto (S6), 4 cyl, 2.5 L' }]);
      // A snapshot answer must not be cached as if it were live.
      expect(options.headers.get('cache-control')).toBe('no-store');
      expect(options.headers.get('x-vehicle-data')).toBe('snapshot');

      const rec = await apiGet('/api/vehicles/47989?year=2025');
      expect(rec.status).toBe(200);
      expect((rec.body as VehicleRecordResponse).model).toBe('3 4-Door 2WD');
      expect(rec.headers.get('x-vehicle-data')).toBe('snapshot');

      // The year is only a hint: an unusable one is ignored (the record is still found in the year file held).
      const badYear = await apiGet('/api/vehicles/47989?year=abc');
      expect(badYear.status).toBe(200);
    });

    it('does not cache a VIN match built from the catalog', async () => {
      upstreamHandler = (url) => (url.includes('vpic.nhtsa.dot.gov') ? defaultUpstream(url) : maintenance());
      const files: Record<string, unknown> = {
        'index.json': { v: 1, builtAt: '2026-12-10T00:00:00Z', settledThrough: 2024, years: [2021] },
        '2021.json': {
          v: 1,
          year: 2021,
          makes: { Toyota: { Camry: { c: 'Midsize Cars', o: [[43305, 'Auto (S8), 4 cyl, 2.5 L']] } } },
          records: {},
        },
      };
      setVehicleCatalogReader(async (file) => files[file] ?? null);

      const res = await apiGet('/api/vehicles/vin/1HGCM82633A004352');
      expect(res.status).toBe(200);
      expect((res.body as VinDecodeResult).options.map((o) => o.id)).toEqual([43305]);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-vehicle-data')).toBe('snapshot');
    });
  });

  function sampleRecord() {
    return { id: 1, year: 2021, make: 'Toyota', model: 'Camry', vehicleClass: 'Midsize Cars', fuelType: 'Regular Gasoline', cityMpg: 28, highwayMpg: 39, combinedMpg: 32, transmission: 'Automatic (S8)', drive: 'Front-Wheel Drive', turbo: false, supercharged: false, startStop: true };
  }
});
