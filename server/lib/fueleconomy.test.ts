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
  PERSIST_FRESH_MS,
  setVehicleCacheStore,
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

  it('looks up again when the request that did is gone', async () => {
    const cache = new TtlCache<number>(1000);
    // What Workers do: that promise never settles, and waiting for it from another request throws.
    const dead = { then: () => undefined, catch: (no: (e: Error) => unknown) => Promise.resolve().then(() => no(new Error('a request that has since ended'))) };
    void cache.get('k', () => dead as unknown as Promise<number>);
    await expect(cache.get('k', async () => 2)).resolves.toBe(2);
    await expect(cache.get('k', async () => 3)).resolves.toBe(2);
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
      if (callCount === 2 || callCount === 3) {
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

    // Failed call (500 twice: one attempt + one menu retry) is not cached.
    await expect(getMakes(2022)).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_FAILED' });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Next call for 2022 fetches again and succeeds.
    await expect(getMakes(2022)).resolves.toEqual(['Ford']);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('getOptions label disambiguation', () => {
  const LABEL = 'Auto (S6), 4 cyl, 2.5 L';
  const record = (id: number, extra: Record<string, string> = {}) => ({
    id: String(id),
    year: '2025',
    make: 'Mazda',
    model: '3 5-Door 4WD',
    VClass: 'Compact Cars',
    fuelType: 'Regular Gasoline',
    city08: '25',
    highway08: '33',
    comb08: '28',
    cylinders: '4',
    displ: '2.5',
    trany: 'Automatic (S6)',
    drive: 'All-Wheel Drive',
    ...extra,
  });

  beforeEach(() => {
    clearFueleconomyCaches();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stub(records: Record<number, Record<string, string> | 'fail'>, menuItems: { text: string; value: string }[]) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/menu/options?')) return jsonResponse({ menuItem: menuItems });
      const id = Number(url.split('/').pop());
      const r = records[id];
      if (!r || r === 'fail') return new Response('nope', { status: 404 });
      return jsonResponse(r);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('fetches records only for colliding labels and adds the differing traits', async () => {
    const fetchMock = stub(
      { 1: record(1, { cylDeact: 'Y' }), 2: record(2, { tCharger: 'T' }) },
      [
        { text: LABEL, value: '1' },
        { text: LABEL, value: '2' },
        { text: 'Manual 6-spd, 4 cyl, 2.5 L', value: '3' },
      ],
    );
    const options = await getOptions(2025, 'Mazda', '3 5-Door 4WD');
    expect(options).toEqual([
      { id: 1, label: `${LABEL} · Cylinder deactivation` },
      { id: 2, label: `${LABEL} · Turbo` },
      { id: 3, label: 'Manual 6-spd, 4 cyl, 2.5 L' },
    ]);
    const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => !u.includes('/menu/'));
    expect(recordCalls.sort()).toEqual([`${FUELECONOMY_BASE}/vehicle/1`, `${FUELECONOMY_BASE}/vehicle/2`]);
  });

  it('does not fetch any record when every label is unique', async () => {
    const fetchMock = stub({}, [
      { text: 'A', value: '1' },
      { text: 'B', value: '2' },
    ]);
    await getOptions(2025, 'Mazda', 'X');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the menu working when a record fetch fails (EPA id fallback)', async () => {
    stub({ 1: record(1, { tCharger: 'T' }), 2: 'fail' }, [
      { text: LABEL, value: '1' },
      { text: LABEL, value: '2' },
    ]);
    const options = await getOptions(2025, 'Mazda', 'X');
    expect(options.map((o) => o.id)).toEqual([1, 2]);
    expect(options[1].label).toBe(`${LABEL} · EPA #2`);
    expect(options[0].label).not.toBe(options[1].label);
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

describe('persistent vehicle cache (Worker KV)', () => {
  const memStore = () => {
    const data = new Map<string, Uint8Array>();
    const puts: Array<{ key: string; ttl?: number }> = [];
    return {
      data,
      puts,
      store: {
        get: vi.fn(async (k: string) => data.get(k) ?? null),
        put: vi.fn(async (k: string, v: Uint8Array, ttl?: number) => {
          data.set(k, v);
          puts.push({ key: k, ttl });
        }),
      },
    };
  };
  const makesBody = { menuItem: [{ text: 'Mazda', value: 'Mazda' }] };

  beforeEach(() => clearFueleconomyCaches());
  afterEach(() => {
    setVehicleCacheStore(undefined);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('stores a live menu and serves it after the in-memory cache is gone, with no upstream call', async () => {
    const kv = memStore();
    setVehicleCacheStore(kv.store);
    const fetchMock = vi.fn(async () => jsonResponse(makesBody));
    vi.stubGlobal('fetch', fetchMock);
    expect(await getMakes(2026)).toEqual(['Mazda']);
    await vi.waitFor(() => expect(kv.puts).toHaveLength(1));
    expect(kv.puts[0].key).toBe('fe:v1:menu/make?year=2026');
    expect(kv.puts[0].ttl).toBeGreaterThan(7 * 24 * 3600);

    clearFueleconomyCaches(); // a new Worker isolate
    expect(await getMakes(2026)).toEqual(['Mazda']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serves a stale entry at once and refreshes it in the background', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00Z'), toFake: ['Date'] });
    const kv = memStore();
    setVehicleCacheStore(kv.store);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(makesBody)));
    await getMakes(2026);
    await vi.waitFor(() => expect(kv.puts).toHaveLength(1));

    vi.setSystemTime(Date.now() + PERSIST_FRESH_MS + 60_000);
    clearFueleconomyCaches();
    const fetchMock = vi.fn(async () => jsonResponse({ menuItem: [{ text: 'Honda', value: 'Honda' }, { text: 'Mazda', value: 'Mazda' }] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await getMakes(2026)).toEqual(['Mazda']); // stale, immediately
    await vi.waitFor(() => expect(kv.puts).toHaveLength(2));
    // The same warm isolate picks up the refreshed menu (it must not pin the stale one for a day)...
    await vi.waitFor(async () => expect(await getMakes(2026)).toEqual(['Honda', 'Mazda']));
    // ...and so does a new one, from the store.
    clearFueleconomyCaches();
    expect(await getMakes(2026)).toEqual(['Honda', 'Mazda']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps serving the stored copy when fueleconomy.gov is down', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00Z'), toFake: ['Date'] });
    const kv = memStore();
    setVehicleCacheStore(kv.store);
    const raw = samples[0].raw as Record<string, unknown>;
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(raw)));
    const first = await getVehicle(Number(raw.id));
    await vi.waitFor(() => expect(kv.puts).toHaveLength(1));

    vi.setSystemTime(Date.now() + 5 * PERSIST_FRESH_MS);
    clearFueleconomyCaches();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connection reset'); }));
    expect(await getVehicle(Number(raw.id))).toEqual(first);
  });

  it('does not store empty menus, and works when the store throws', async () => {
    const kv = memStore();
    kv.store.get.mockRejectedValue(new Error('KV unavailable'));
    setVehicleCacheStore(kv.store);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(null)));
    expect(await getMakes(2030)).toEqual([]);
    expect(kv.puts).toHaveLength(0);
  });
});
