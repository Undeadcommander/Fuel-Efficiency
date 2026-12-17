// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const makes = vi.fn<(year: number) => Promise<string[]>>();
vi.mock('../../api/client', () => ({ api: { years: vi.fn(), makes: (y: number) => makes(y) }, isSnapshotAnswer: () => false }));
// Year 2026 is "unsettled" (live API first) but the catalog still has a snapshot of it.
vi.mock('./vehicleCatalog', async () => {
  const actual = await vi.importActual<typeof import('./vehicleCatalog')>('./vehicleCatalog');
  return {
    ...actual,
    peekCatalogIndex: () => ({ years: [2026] }),
    loadCatalogIndex: async () => ({ years: [2026] }),
    isSettledYear: () => false,
    hasCatalogYear: () => true,
    loadCatalogYear: async () => ({ year: 2026 }),
    catalogMakes: () => ['Snapshot Make'],
  };
});

const { resetVehicleCache, vehicleMenus } = await import('./vehicleApi');

beforeEach(() => {
  resetVehicleCache();
  makes.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('live API failure with a catalog snapshot', () => {
  it('answers from the snapshot but retries the live API on the next call', async () => {
    makes.mockRejectedValueOnce(new Error('down')).mockResolvedValue(['Live Make']);
    await expect(vehicleMenus.makes(2026)).resolves.toEqual(['Snapshot Make']);
    const onRefresh = vi.fn();
    // Not remembered as fresh: this call still goes to the network and reports the live list when it lands.
    await expect(vehicleMenus.makes(2026, onRefresh)).resolves.toEqual(['Snapshot Make']);
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledWith(['Live Make']));
    expect(makes).toHaveBeenCalledTimes(2);
  });
});
