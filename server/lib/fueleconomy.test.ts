import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import samples from '../../src/engine/vehicleData/fixtures/epa-raw-samples.json';
import {
  FUELECONOMY_BASE,
  TtlCache,
  USER_AGENT,
  UpstreamError,
  clearFueleconomyCaches,
  getMakes,
  getModels,
  getOptions,
  getVehicle,
  getYears,
  mapEpaRecord,
  normalizeMenu,
} from './fueleconomy';

function jsonResponse(body: unknown, status = 200): Response {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('normalizeMenu', () => {
  it('handles array, single object, null, empty object, and odd entries', () => {
    expect(
      normalizeMenu({
        menuItem: [
          { text: ' 2022 ', value: ' 2022 ' },
          { text: '2021', value: 2021 },
        ],
      }),
    ).toEqual([
      { text: '2022', value: '2022' },
      { text: '2021', value: '2021' },
    ]);

    expect(normalizeMenu({ menuItem: { text: ' Camry ', value: ' Camry ' } })).toEqual([
      { text: 'Camry', value: 'Camry' },
    ]);

    expect(normalizeMenu(null)).toEqual([]);
    expect(normalizeMenu(undefined)).toEqual([]);
    expect(normalizeMenu('invalid')).toEqual([]);
    expect(normalizeMenu({})).toEqual([]);
    expect(normalizeMenu([])).toEqual([]);

    expect(
      normalizeMenu({
        menuItem: [
          null,
          'bad',
          { text: 'missing-value' },
          { value: 'missing-text' },
          { text: null, value: '1' },
          { text: '1', value: undefined },
          { text: ' Valid ', value: 42, extra: true },
        ],
      }),
    ).toEqual([{ text: 'Valid', value: '42' }]);
  });
});

describe('TtlCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('expires entries after TTL and supports clear()', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00Z'));

    const cache = new TtlCache<number>(1000);
    const load = vi.fn(async () => 1);

    await expect(cache.get('k', load)).resolves.toBe(1);
    expect(load).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(999);
    await expect(cache.get('k', load)).resolves.toBe(1);
    expect(load).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    const load2 = vi.fn(async () => 2);
    await expect(cache.get('k', load2)).resolves.toBe(2);
    expect(load2).toHaveBeenCalledTimes(1);

    cache.clear();
    expect(cache.size).toBe(0);
    await expect(cache.get('k', load2)).resolves.toBe(2);
    expect(load2).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest entry when exceeding maxEntries', async () => {
    const cache = new TtlCache<string>(60_000, 3);
    const makeLoader = (val: string) => vi.fn(async () => val);

    const l1 = makeLoader('v1');
    const l2 = makeLoader('v2');
    const l3 = makeLoader('v3');
    const l4 = makeLoader('v4');

    await cache.get('k1', l1);
    await cache.get('k2', l2);
    await cache.get('k3', l3);
    await cache.get('k4', l4);

    expect(cache.size).toBe(3);

    // k2, k3, k4 are still cached.
    await expect(cache.get('k2', makeLoader('miss'))).resolves.toBe('v2');
    await expect(cache.get('k3', makeLoader('miss'))).resolves.toBe('v3');
    await expect(cache.get('k4', makeLoader('miss'))).resolves.toBe('v4');

    // k1 was evicted.
    const l1Reload = makeLoader('v1-reloaded');
    await expect(cache.get('k1', l1Reload)).resolves.toBe('v1-reloaded');
    expect(l1Reload).toHaveBeenCalledTimes(1);
  });
});

describe('fueleconomy menu endpoints and caching', () => {
  beforeEach(() => {
    clearFueleconomyCaches();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('getYears returns deduped years sorted newest first and sends proper headers', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        menuItem: [
          { text: '2020', value: '2020' },
          { text: '2022', value: '2022' },
          { text: '2020', value: '2020' },
          { text: '1900', value: '1900' },
          { text: 'bad', value: 'abc' },
          { text: '2021', value: '2021' },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const years = await getYears();
    expect(years).toEqual([2022, 2021, 2020]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${FUELECONOMY_BASE}/vehicle/menu/year`);
    const headers = init.headers as Record<string, string>;
    expect(headers.Accept).toBe('application/json');
    expect(headers['User-Agent']).toBe(USER_AGENT);
    expect(headers['User-Agent']).not.toMatch(/[^\s@]+@[^\s@]+\.[^\s@]+/);
  });

  it('getMakes and getModels sort, dedupe, and encode query parameters', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/menu/make?')) {
        return jsonResponse({
          menuItem: [
            { text: 'Toyota', value: 'Toyota' },
            { text: 'Ford', value: 'Ford' },
            { text: 'Toyota', value: 'Toyota' },
            { text: '', value: '' },
            { text: 'BMW', value: 'BMW' },
          ],
        });
      }
      return jsonResponse({
        menuItem: [
          { text: 'RAV4 Hybrid  AWD', value: 'RAV4 Hybrid  AWD' },
          { text: 'Camry LE/SE', value: 'Camry LE/SE' },
          { text: 'Camry', value: 'Camry' },
          { text: 'Camry', value: 'Camry' },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const makes = await getMakes(2021);
    expect(makes).toEqual(['BMW', 'Ford', 'Toyota']);
    expect(fetchMock.mock.calls[0][0]).toBe(`${FUELECONOMY_BASE}/vehicle/menu/make?year=2021`);

    const models = await getModels(2021, 'A & B/C');
    expect(models).toEqual(['Camry', 'Camry LE/SE', 'RAV4 Hybrid  AWD']);
    expect(fetchMock.mock.calls[1][0]).toBe(`${FUELECONOMY_BASE}/vehicle/menu/model?year=2021&make=A+%26+B%2FC`);
  });

  it('getOptions maps numeric ids, drops invalid ids/labels, and encodes model names', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
      jsonResponse({
        menuItem: [
          { text: 'Auto (S8), 4 cyl, 2.5 L', value: '43305' },
          { text: 'Bad zero id', value: '0' },
          { text: 'Bad negative id', value: '-5' },
          { text: 'Bad float id', value: '12.5' },
          { text: 'Bad alpha id', value: 'abc' },
          { text: '', value: '43306' },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const options = await getOptions(2021, 'Toyota', 'Camry LE/SE & Hybrid');
    expect(options).toEqual([{ id: 43305, label: 'Auto (S8), 4 cyl, 2.5 L' }]);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${FUELECONOMY_BASE}/vehicle/menu/options?year=2021&make=Toyota&model=Camry+LE%2FSE+%26+Hybrid`,
    );
  });

  it('caches hits, deduplicates concurrent calls, and does not cache failures', async () => {
    let callCount = 0;
    let resolvePending!: (res: Response) => void;
    const fetchMock = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolvePending = resolve;
        });
      }
      if (callCount === 2) {
        return Promise.resolve(jsonResponse({ error: 'boom' }, 500));
      }
      if (callCount === 3 || callCount === 4) {
        return Promise.resolve(jsonResponse({ error: 'boom' }, 500));
      }
      return Promise.resolve(jsonResponse({ menuItem: { text: 'Ford', value: 'Ford' } }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // Concurrent calls share one fetch.
    const p1 = getMakes(2021);
    const p2 = getMakes(2021);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolvePending(jsonResponse({ menuItem: [{ text: 'Toyota', value: 'Toyota' }] }));
    await expect(Promise.all([p1, p2])).resolves.toEqual([['Toyota'], ['Toyota']]);

    // Cached second sequential call does not fetch again.
    await expect(getMakes(2021)).resolves.toEqual(['Toyota']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Failed call (500 three times with 2 retries) is not cached.
    await expect(getMakes(2022)).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_FAILED' });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Next call for 2022 fetches again and succeeds.
    await expect(getMakes(2022)).resolves.toEqual(['Ford']);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe('mapEpaRecord', () => {
  it('maps every sample in epa-raw-samples.json accurately', () => {
    expect(samples.length).toBeGreaterThan(20);

    for (const sample of samples) {
      const raw = sample.raw;
      const mapped = mapEpaRecord(raw);

      expect(mapped.id).toBe(Number(raw.id));
      expect(mapped.year).toBe(Number(raw.year));
      expect(mapped.make).toBe(raw.make);
      expect(mapped.model).toBe(raw.model.trim());
      expect(mapped.cityMpg).toBe(Number(raw.city08));
      expect(mapped.highwayMpg).toBe(Number(raw.highway08));
      expect(mapped.combinedMpg).toBe(Number(raw.comb08));
      expect(mapped.turbo).toBe(raw.tCharger === 'T');
      expect(mapped.supercharged).toBe(raw.sCharger === 'S');
      expect(mapped.startStop).toBe(raw.startStop === 'Y');

      if (raw.cylinders === '') {
        expect(mapped.cylinders).toBeUndefined();
      } else {
        expect(mapped.cylinders).toBe(Number(raw.cylinders));
      }

      if (raw.displ === '') {
        expect(mapped.displacementL).toBeUndefined();
      } else {
        expect(mapped.displacementL).toBe(Number(raw.displ));
      }
    }
  });

  it('handles PHEV, EV, hydrogen FCV, FFV, and cylinder deactivation specifics', () => {
    const byCategory = new Map(samples.map((s) => [s.category, s.raw]));

    const phev = mapEpaRecord(byCategory.get('phev-car')!);
    expect(phev.evRangeMi).toBe(25);
    expect(phev.kwhPer100Mi).toBe(25);
    expect(phev.electricMpge).toEqual({ city: 145, highway: 121, combined: 133 });
    expect(phev.phevBlended).toBe(true);
    expect(phev.cityMpg).toBe(55);
    expect(phev.highwayMpg).toBe(53);
    expect(phev.combinedMpg).toBe(54);

    const ev = mapEpaRecord(byCategory.get('ev-sedan')!);
    expect(ev.evRangeMi).toBe(358);
    expect(ev.kwhPer100Mi).toBeCloseTo(25.8238, 4);
    expect(ev.co2GramsPerMile).toBe(0);
    expect(ev.cylinders).toBeUndefined();
    expect(ev.displacementL).toBeUndefined();
    expect(ev.electricMpge).toBeUndefined();
    expect(ev.phevBlended).toBeUndefined();

    const mirai = mapEpaRecord(byCategory.get('hydrogen')!);
    expect(mirai.kwhPer100Mi).toBeUndefined();
    expect(mirai.electricMpge).toBeUndefined();
    expect(mirai.evRangeMi).toBeUndefined();

    const ffv = mapEpaRecord(byCategory.get('ffv-or-cng')!);
    expect(ffv.evRangeMi).toBeUndefined();
    expect(ffv.electricMpge).toBeUndefined();

    const silverado = mapEpaRecord(byCategory.get('gas-pickup-v8')!);
    expect(silverado.cylinderDeactivation).toBe(true);

    const hellcat = mapEpaRecord(byCategory.get('supercharged')!);
    expect(hellcat.supercharged).toBe(true);
    expect(hellcat.turbo).toBe(false);
  });

  it('throws UpstreamError(502) for an incomplete record without id or year', () => {
    expect(() => mapEpaRecord({ year: '2021', make: 'Toyota' })).toThrow(UpstreamError);
    try {
      mapEpaRecord({ year: '2021', make: 'Toyota' });
    } catch (err) {
      expect(err).toBeInstanceOf(UpstreamError);
      expect((err as UpstreamError).status).toBe(502);
      expect((err as UpstreamError).code).toBe('UPSTREAM_FAILED');
    }

    expect(() => mapEpaRecord({ id: '43305' })).toThrow(UpstreamError);
  });
});

describe('getVehicle', () => {
  const camryRaw = samples.find((s) => s.category === 'gas-midsize-8at')!.raw;

  beforeEach(() => {
    clearFueleconomyCaches();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fetches and maps a vehicle record, then caches it', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
      jsonResponse(camryRaw),
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = await getVehicle(43305);
    const second = await getVehicle(43305);

    expect(first.id).toBe(43305);
    expect(first.model).toBe('Camry LE/SE');
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${FUELECONOMY_BASE}/vehicle/43305`);
  });

  it('maps 404 and literal null body to UpstreamError(404, NOT_FOUND) without retrying', async () => {
    const fetch404 = vi.fn(async () => new Response('<html>Not Found</html>', { status: 404 }));
    vi.stubGlobal('fetch', fetch404);
    await expect(getVehicle(999999)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(fetch404).toHaveBeenCalledTimes(1);

    clearFueleconomyCaches();
    const fetchNull = vi.fn(async () => new Response('null', { status: 200 }));
    vi.stubGlobal('fetch', fetchNull);
    await expect(getVehicle(999998)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(fetchNull).toHaveBeenCalledTimes(1);
  });

  it('maps HTML/garbage 200 body to 502 UPSTREAM_FAILED', async () => {
    const fetchMock = vi.fn(async () => new Response('<html>Maintenance</html>', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getVehicle(43305)).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_FAILED',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries once on 500 and succeeds if the retry returns 200', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Server Error', { status: 500 }))
      .mockResolvedValueOnce(jsonResponse(camryRaw));
    vi.stubGlobal('fetch', fetchMock);

    const vehicle = await getVehicle(43305);
    expect(vehicle.id).toBe(43305);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('succeeds on the third attempt after two 500 responses', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Server Error', { status: 500 }))
      .mockResolvedValueOnce(new Response('Server Error', { status: 500 }))
      .mockResolvedValueOnce(jsonResponse(camryRaw));
    vi.stubGlobal('fetch', fetchMock);

    const vehicle = await getVehicle(43305);
    expect(vehicle.id).toBe(43305);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('fails with 502 after three 500 responses', async () => {
    const fetchMock = vi.fn(async () => new Response('Server Error', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getVehicle(43305)).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_FAILED',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries thrown network errors and fails with 502 after three attempts', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('network down');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(getVehicle(43305)).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_FAILED',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry on 403 and rejects with 502 UPSTREAM_FAILED', async () => {
    const fetchMock = vi.fn(async () => new Response('Forbidden', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getVehicle(43305)).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_FAILED',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('times out stalled requests after 8s per attempt and retries twice', async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const promise = getVehicle(43305);
    const assertion = expect(promise).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_FAILED',
      message: expect.stringContaining('did not respond in time'),
    });

    // Attempt 1 starts immediately, aborts at 8000ms.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    // Attempt 2 starts after attempt 1 aborts.
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(8000);
    // Attempt 3 starts after attempt 2 aborts.
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(8000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
