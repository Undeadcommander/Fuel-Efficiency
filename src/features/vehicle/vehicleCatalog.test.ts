// @vitest-environment jsdom
/** Static catalog + live API split: settled years never touch the API; newer years fall back to the snapshot. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EpaVehicleRecord } from '../../shared/types';
import type { VehicleCatalogIndex, VehicleCatalogYear } from '../../shared/vehicleCatalog';

const api = {
  years: vi.fn<() => Promise<number[]>>(),
  makes: vi.fn<(year: number) => Promise<string[]>>(),
  models: vi.fn<(year: number, make: string) => Promise<string[]>>(),
  options: vi.fn<(year: number, make: string, model: string) => Promise<Array<{ id: number; label: string }>>>(),
  vehicle: vi.fn<(id: number) => Promise<EpaVehicleRecord>>(),
};
vi.mock('../../api/client', () => ({ api, isSnapshotAnswer: () => false }));

const { resetVehicleCache, resetPrefetchState, vehicleMenus, peekCached, menuKeys } = await import('./vehicleApi');
const { resetVehicleCatalog } = await import('./vehicleCatalog');

const record = (id: number, year: number, model: string): EpaVehicleRecord => ({
  id,
  year,
  make: 'Mazda',
  model,
  vehicleClass: 'Midsize Cars',
  fuelType: 'Regular',
  cityMpg: 27,
  highwayMpg: 35,
  combinedMpg: 30,
  transmission: 'Automatic (S6)',
  drive: 'Front-Wheel Drive',
  turbo: false,
  supercharged: false,
  startStop: false,
});

const yearFile = (year: number, id: number): VehicleCatalogYear => ({
  v: 1,
  year,
  makes: { Mazda: { '3 5-Door 2WD': { c: 'Midsize Cars', o: [[id, 'Auto (S6), 4 cyl, 2.5 L']] }, 'CX-5 4WD': { c: 'Small Sport Utility Vehicle 4WD', o: [] } } },
  records: { [String(id)]: record(id, year, '3 5-Door 2WD') },
});

const INDEX: VehicleCatalogIndex = { v: 1, builtAt: '2026-12-08T00:00:00.000Z', settledThrough: 2024, years: [2027, 2026, 2025, 2024, 2023] };
const files: Record<string, unknown> = {
  'index.json': INDEX,
  '2024.json': yearFile(2024, 44000),
  '2026.json': yearFile(2026, 47000),
};
const fetchMock = vi.fn(async (url: string) => {
  const name = url.split('/').pop()!;
  if (!(name in files)) return new Response('not found', { status: 404 });
  return new Response(JSON.stringify(files[name]), { headers: { 'content-type': 'application/json' } });
});

beforeEach(() => {
  resetVehicleCache();
  resetPrefetchState();
  resetVehicleCatalog();
  for (const f of Object.values(api)) f.mockReset();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('static catalog', () => {
  it('serves a settled year entirely from the catalog, with no API calls', async () => {
    expect(await vehicleMenus.makes(2024)).toEqual(['Mazda']);
    expect(await vehicleMenus.models(2024, 'Mazda')).toEqual(['3 5-Door 2WD', 'CX-5 4WD']);
    expect(await vehicleMenus.options(2024, 'Mazda', '3 5-Door 2WD')).toEqual([{ id: 44000, label: 'Auto (S6), 4 cyl, 2.5 L' }]);
    expect((await vehicleMenus.vehicle(44000)).model).toBe('3 5-Door 2WD');
    expect(vehicleMenus.modelClasses(2024, 'Mazda')).toEqual({ '3 5-Door 2WD': 'Midsize Cars', 'CX-5 4WD': 'Small Sport Utility Vehicle 4WD' });
    // Served values are readable synchronously for instant re-renders.
    expect(peekCached(menuKeys.makes(2024))).toEqual(['Mazda']);
    for (const f of Object.values(api)) expect(f).not.toHaveBeenCalled();
    // index + one year file
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses the live API for years after settledThrough', async () => {
    api.makes.mockResolvedValue(['Mazda', 'Honda']);
    expect(await vehicleMenus.makes(2026)).toEqual(['Mazda', 'Honda']);
    expect(api.makes).toHaveBeenCalledWith(2026);
    expect(fetchMock.mock.calls.map(([u]) => String(u).split('/').pop())).toEqual(['index.json']);
  });

  it('falls back to the snapshot of a newer year when the live API fails', async () => {
    api.models.mockRejectedValue(new Error('fueleconomy.gov did not respond in time'));
    expect(await vehicleMenus.models(2026, 'Mazda')).toEqual(['3 5-Door 2WD', 'CX-5 4WD']);
    api.vehicle.mockRejectedValue(new Error('down'));
    expect((await vehicleMenus.vehicle(47000, undefined, 2026)).id).toBe(47000);
  });

  it('does not let a fallback snapshot replace live records once the API is back', async () => {
    api.models.mockRejectedValueOnce(new Error('down'));
    await vehicleMenus.models(2026, 'Mazda'); // loads the 2026 snapshot as a fallback
    const live = { ...record(47000, 2026, '3 5-Door 2WD'), combinedMpg: 31 };
    api.vehicle.mockResolvedValue(live);
    expect((await vehicleMenus.vehicle(47000, undefined, 2026)).combinedMpg).toBe(31);
    expect(api.vehicle).toHaveBeenCalledWith(47000, undefined, 2026);
  });

  it('shows a newly listed year even when the cached year list was stale', async () => {
    localStorage.setItem('tc.vm.v1:years', JSON.stringify({ t: 1, d: [2027, 2026] }));
    api.years.mockResolvedValue([2028, 2027, 2026]);
    const onRefresh = vi.fn();
    expect(await vehicleMenus.years(onRefresh)).toEqual([2027, 2026, 2025, 2024, 2023]);
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledWith([2028, 2027, 2026, 2025, 2024, 2023]));
  });

  it('still surfaces the error when the live API fails and the catalog has no such year', async () => {
    api.makes.mockRejectedValue(new Error('down'));
    await expect(vehicleMenus.makes(2028)).rejects.toThrow('down');
  });

  it('lists catalog years at once and adds newer live years in the background', async () => {
    api.years.mockResolvedValue([2028, 2027, 2026]);
    const onRefresh = vi.fn();
    expect(await vehicleMenus.years(onRefresh)).toEqual([2027, 2026, 2025, 2024, 2023]);
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledWith([2028, 2027, 2026, 2025, 2024, 2023]));
  });

  it('uses the live API for everything when the deployment has no catalog', async () => {
    fetchMock.mockImplementation(async () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }));
    api.years.mockResolvedValue([2026, 2025]);
    api.makes.mockResolvedValue(['Mazda']);
    expect(await vehicleMenus.years()).toEqual([2026, 2025]);
    expect(await vehicleMenus.makes(2010)).toEqual(['Mazda']);
    expect(api.makes).toHaveBeenCalledWith(2010);
  });

  it('falls back to the live API when a settled year file fails to load', async () => {
    api.makes.mockResolvedValue(['Toyota']);
    expect(await vehicleMenus.makes(2023)).toEqual(['Toyota']); // 2023.json is missing (404)
    expect(api.makes).toHaveBeenCalledWith(2023);
  });
});
