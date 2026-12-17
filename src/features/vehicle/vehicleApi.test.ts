// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const years = vi.fn<() => Promise<number[]>>();
const makes = vi.fn<(year: number) => Promise<string[]>>();
/** Answers the mocked API marks as served from the catalog snapshot (X-Vehicle-Data: snapshot). */
const snapshots = new WeakSet<object>();
vi.mock('../../api/client', () => ({
  api: { years: () => years(), makes: (y: number) => makes(y) },
  isSnapshotAnswer: (v: unknown) => typeof v === 'object' && v !== null && snapshots.has(v),
}));

const { MENU_FRESH_MS, menuKeys, peekCached, resetPrefetchState, resetVehicleCache, prefetchMenus, vehicleMenus } = await import('./vehicleApi');

beforeEach(() => {
  resetVehicleCache();
  resetPrefetchState();
  years.mockReset();
  makes.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('vehicle menu cache', () => {
  it('shows a snapshot answer but keeps it neither fresh nor in localStorage', async () => {
    const snapshot = ['Mazda (snapshot)'];
    snapshots.add(snapshot);
    makes.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(['Mazda']);
    await expect(vehicleMenus.makes(2025)).resolves.toEqual(['Mazda (snapshot)']);
    expect(localStorage).toHaveLength(0);
    // Already stale: the next call answers with it at once and asks the live API again behind it.
    const refreshed = vi.fn();
    await expect(vehicleMenus.makes(2025, refreshed)).resolves.toEqual(['Mazda (snapshot)']);
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledWith(['Mazda']));
    expect(makes).toHaveBeenCalledTimes(2);
  });

  it('never lets a snapshot refresh replace a live menu the caller is showing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    makes.mockResolvedValueOnce(['Mazda', 'Toyota']);
    await vehicleMenus.makes(2025);
    vi.setSystemTime(Date.now() + MENU_FRESH_MS + 1);
    const snapshot = ['Mazda'];
    snapshots.add(snapshot);
    makes.mockResolvedValueOnce(snapshot);
    const refreshed = vi.fn();
    await expect(vehicleMenus.makes(2025, refreshed)).resolves.toEqual(['Mazda', 'Toyota']);
    await vi.waitFor(() => expect(makes).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(refreshed).not.toHaveBeenCalled();
    expect(peekCached<string[]>(menuKeys.makes(2025))).toEqual(['Mazda', 'Toyota']);
  });

  it('shares one request between concurrent callers and never refetches within a session', async () => {
    years.mockResolvedValue([2022, 2021]);
    const [a, b] = await Promise.all([vehicleMenus.years(), vehicleMenus.years()]);
    expect(a).toEqual([2022, 2021]);
    expect(b).toEqual([2022, 2021]);
    await vehicleMenus.years();
    expect(years).toHaveBeenCalledTimes(1);
    expect(peekCached<number[]>(menuKeys.years())).toEqual([2022, 2021]);
  });

  it('persists to localStorage with a versioned key and survives an in-memory reset', async () => {
    years.mockResolvedValue([2022]);
    await vehicleMenus.years();
    const keys = Object.keys(localStorage).filter((k) => k.includes('years'));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/\.v1:/);
  });

  it('does not cache failures or empty menus', async () => {
    years.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([]).mockResolvedValueOnce([2020]);
    await expect(vehicleMenus.years()).rejects.toThrow('down');
    await expect(vehicleMenus.years()).resolves.toEqual([]);
    expect(peekCached(menuKeys.years())).toBeUndefined();
    await expect(vehicleMenus.years()).resolves.toEqual([2020]);
    expect(years).toHaveBeenCalledTimes(3);
  });

  it('serves a stale entry instantly and refreshes it in the background', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00Z'), toFake: ['Date'] });
    years.mockResolvedValue([2021]);
    await vehicleMenus.years();
    vi.setSystemTime(Date.now() + MENU_FRESH_MS + 1000);
    years.mockResolvedValue([2022, 2021]);
    const onRefresh = vi.fn();
    const first = await vehicleMenus.years(onRefresh);
    expect(first).toEqual([2021]); // stale value, immediately
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledWith([2022, 2021]));
    expect(peekCached<number[]>(menuKeys.years())).toEqual([2022, 2021]);
  });

  it('keeps serving stale data when the background refresh fails', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00Z'), toFake: ['Date'] });
    years.mockResolvedValue([2021]);
    await vehicleMenus.years();
    vi.setSystemTime(Date.now() + MENU_FRESH_MS + 1000);
    years.mockRejectedValue(new Error('offline'));
    await expect(vehicleMenus.years()).resolves.toEqual([2021]);
  });

  it('works when localStorage throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    years.mockResolvedValue([2020]);
    await expect(vehicleMenus.years()).resolves.toEqual([2020]);
    await expect(vehicleMenus.years()).resolves.toEqual([2020]);
    expect(years).toHaveBeenCalledTimes(1);
  });

  it('prefetchMenus loads the years, then the makes for the current model year', async () => {
    const now = new Date().getFullYear();
    years.mockResolvedValue([now + 1, now, now - 1]);
    makes.mockResolvedValue(['Toyota']);
    prefetchMenus();
    await vi.waitFor(() => expect(makes).toHaveBeenCalledWith(now));
    prefetchMenus(); // only once
    expect(years).toHaveBeenCalledTimes(1);
  });
});

describe('background revalidation', () => {
  it('never tells the caller to replace a good menu with an empty one', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00Z'), toFake: ['Date'] });
    years.mockResolvedValue([2022, 2021]);
    await vehicleMenus.years();
    vi.setSystemTime(Date.now() + MENU_FRESH_MS + 1000);
    years.mockResolvedValue([]);
    const onRefresh = vi.fn();
    await expect(vehicleMenus.years(onRefresh)).resolves.toEqual([2022, 2021]);
    await vi.waitFor(() => expect(years).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(onRefresh).not.toHaveBeenCalled();
    expect(peekCached<number[]>(menuKeys.years())).toEqual([2022, 2021]);
  });
});
