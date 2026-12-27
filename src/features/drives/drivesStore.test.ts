// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { api } from '../../api/client';
import { SAMPLE_DRIVE_CENTER, SAMPLE_DRIVE_RESPONSE } from '../../shared/fixtures/drives';
import { MX5_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { DriveDiscoveryRequest, DriveDiscoveryResponse } from '../../shared/types';
import { BACKGROUND_PREFETCH_DELAY_MS, keepDrivesOnLeave, restoreDrivesAfterReload, setBackgroundPrefetchDelayMs, useDrivesStore } from './drivesStore';
import { clearDiscoveryCache, DISCOVERY_CACHE_TTL_MS, setDiscoveryCacheClock } from './discoveryCache';
import { usePreferencesStore } from './preferencesStore';
import { getAreaRoadTiles, resetRoadTilesCache } from './roadTilesClient';
import { encodeRoadTile, roadTileKey } from '../../shared/roadTiles';
import { destination } from '../../shared/geo';
import { __testing as energyTesting, type EnergyWorkerLike } from '../../engine/drives/energyWorker/client';
import { handleEnergyRequest } from '../../engine/drives/energyWorker/core';
import { driveEnergyKey, hasDriveEnergy } from '../../engine/drives/energy';
import { bringingBack, useAppStore } from '../../state/store';

const ALL_RES: DriveDiscoveryResponse = { ...SAMPLE_DRIVE_RESPONSE, drives: SAMPLE_DRIVE_RESPONSE.drives.slice(0, 2) };
const QUIET_RES: DriveDiscoveryResponse = { ...SAMPLE_DRIVE_RESPONSE, drives: SAMPLE_DRIVE_RESPONSE.drives.slice(2) };

const bgCalls = (spy: MockInstance<typeof api.discoverDrives>) => spy.mock.calls.filter((c) => c[2]?.priority === 'background');
const primaryCalls = (spy: MockInstance<typeof api.discoverDrives>) => spy.mock.calls.filter((c) => c[2]?.priority !== 'background');

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Like the server: the answer echoes the area that was asked about. */
const answer = (body: DriveDiscoveryRequest): DriveDiscoveryResponse => ({ ...(body.avoidPopulated ? QUIET_RES : ALL_RES), area: body.area });

let discover: MockInstance<typeof api.discoverDrives>;
let clock = 5_000_000;
const search = () => useDrivesStore.getState().search(MX5_2020, DEFAULT_STYLE);
const setCenter = (lat = SAMPLE_DRIVE_CENTER.lat) => useDrivesStore.getState().setCenter({ lat, lng: SAMPLE_DRIVE_CENTER.lng, label: 'Here' });

beforeEach(() => {
  clock = 5_000_000;
  setDiscoveryCacheClock(() => clock);
  resetRoadTilesCache();
  useDrivesStore.getState().reset();
  usePreferencesStore.getState().setPreset('balanced'); // allowPopulated: the primary search is the "all" variant
  setBackgroundPrefetchDelayMs(0);
  discover = vi.spyOn(api, 'discoverDrives').mockImplementation(async (body) => answer(body));
  setCenter();
});
afterEach(() => {
  vi.useRealTimers();
  setDiscoveryCacheClock(undefined);
  setBackgroundPrefetchDelayMs();
  useDrivesStore.getState().reset();
  vi.restoreAllMocks();
});

describe('drivesStore result cache', () => {
  it('serves a repeat search from the cache with no network call and no loading state', async () => {
    await search();
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('ready'));
    expect(discover).toHaveBeenCalledTimes(2); // primary + background variant
    discover.mockClear();

    const states: string[] = [];
    const unsub = useDrivesStore.subscribe((s) => states.push(s.status));
    await search();
    unsub();
    expect(discover).not.toHaveBeenCalled();
    expect(states).not.toContain('loading');
    const s = useDrivesStore.getState();
    expect(s.status).toBe('ready');
    expect(s.response?.drives).toHaveLength(ALL_RES.drives.length);
    expect(s.responsesByPopulated.quiet?.drives).toHaveLength(QUIET_RES.drives.length);
    expect(s.prefetchStatus).toBe('ready');
  });

  it('serves a repeat after switching away and back, including the other variant, with zero calls', async () => {
    await search();
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('ready'));
    // Look somewhere else, then return to the first place.
    setCenter(SAMPLE_DRIVE_CENTER.lat + 0.2);
    await search();
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('ready'));
    discover.mockClear();
    setCenter();
    await search();
    expect(discover).not.toHaveBeenCalled();
    expect(useDrivesStore.getState().response?.area.lat).toBe(SAMPLE_DRIVE_CENTER.lat);
  });

  it('misses when any key input changes (radius, unpaved filter, start at center)', async () => {
    await search();
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('ready'));
    const calls = () => primaryCalls(discover).length;
    expect(calls()).toBe(1);
    useDrivesStore.getState().setRadiusMi(35);
    await search();
    expect(calls()).toBe(2);
    useDrivesStore.getState().setAvoidUnpaved(false);
    await search();
    expect(calls()).toBe(3);
    useDrivesStore.getState().setStartAtCenter(true);
    await search();
    expect(calls()).toBe(4);
  });

  it('expires after the 30-minute TTL and fetches again', async () => {
    await search();
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('ready'));
    discover.mockClear();
    clock += DISCOVERY_CACHE_TTL_MS + 1;
    await search();
    expect(primaryCalls(discover)).toHaveLength(1);
  });

  it('does not cache failures or empty answers', async () => {
    discover.mockResolvedValue({ ...ALL_RES, drives: [], warnings: ['Nothing here.'] });
    await search();
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('ready'));
    discover.mockClear();
    await search();
    expect(primaryCalls(discover)).toHaveLength(1);
  });

  it('keeps earlier results in state while a new search loads, then replaces them', async () => {
    await search();
    const first = useDrivesStore.getState().response;
    setCenter(SAMPLE_DRIVE_CENTER.lat + 0.3);
    const next = deferred<DriveDiscoveryResponse>();
    discover.mockImplementation(() => next.promise);
    const p = search();
    expect(useDrivesStore.getState().status).toBe('loading');
    expect(useDrivesStore.getState().response).toBe(first);
    next.resolve({ ...ALL_RES, drives: ALL_RES.drives.slice(0, 1) });
    await p;
    expect(useDrivesStore.getState().status).toBe('ready');
    expect(useDrivesStore.getState().response?.drives).toHaveLength(1);
  });
});

describe('drivesStore prefetch ordering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setBackgroundPrefetchDelayMs(BACKGROUND_PREFETCH_DELAY_MS);
  });

  it('starts the background prefetch only after the foreground result rendered and the delay elapsed', async () => {
    await search();
    expect(useDrivesStore.getState().status).toBe('ready');
    expect(bgCalls(discover)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(BACKGROUND_PREFETCH_DELAY_MS - 100);
    expect(bgCalls(discover)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(bgCalls(discover)).toHaveLength(1);
    expect(bgCalls(discover)[0][0].avoidPopulated).toBe(true);
  });

  it('a new foreground search cancels the pending prefetch and aborts a running one', async () => {
    await search();
    await vi.advanceTimersByTimeAsync(100);
    // New search before the delay: the first prefetch never starts.
    setCenter(SAMPLE_DRIVE_CENTER.lat + 0.4);
    await search();
    await vi.advanceTimersByTimeAsync(BACKGROUND_PREFETCH_DELAY_MS - 100);
    expect(bgCalls(discover)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(bgCalls(discover)).toHaveLength(1);

    // A running background prefetch is aborted when the next foreground search starts.
    const signals: AbortSignal[] = [];
    discover.mockImplementation((body, sig, opts) => {
      if (opts?.priority === 'background') {
        if (sig) signals.push(sig);
        return new Promise<DriveDiscoveryResponse>(() => undefined);
      }
      return Promise.resolve(answer(body));
    });
    setCenter(SAMPLE_DRIVE_CENTER.lat + 0.8);
    await search();
    await vi.advanceTimersByTimeAsync(BACKGROUND_PREFETCH_DELAY_MS + 10);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    setCenter(SAMPLE_DRIVE_CENTER.lat + 1.2);
    void search();
    expect(signals[0].aborted).toBe(true);
  });

  it('never starts a background prefetch while a foreground search is in flight', async () => {
    await search();
    const slow = deferred<DriveDiscoveryResponse>();
    discover.mockImplementation((body, _sig, opts) => (opts?.priority === 'background' || body.avoidPopulated ? Promise.resolve(answer(body)) : slow.promise.then((r) => ({ ...r, area: body.area }))));
    setCenter(SAMPLE_DRIVE_CENTER.lat + 0.5);
    const p = search();
    await vi.advanceTimersByTimeAsync(BACKGROUND_PREFETCH_DELAY_MS * 3);
    expect(bgCalls(discover)).toHaveLength(0);
    slow.resolve(ALL_RES);
    await p;
    await vi.advanceTimersByTimeAsync(BACKGROUND_PREFETCH_DELAY_MS + 10);
    expect(bgCalls(discover)).toHaveLength(1);
  });
});

describe('drivesStore road-tile seeding', () => {
  it('sends curvy-road seeds when road tiles exist for the search area', async () => {
    const key = roadTileKey(SAMPLE_DRIVE_CENTER);
    const tile = encodeRoadTile({
      stretches: [
        {
          name: 'Skyline Blvd',
          cls: 's',
          curvature: 1600,
          lengthM: 6_500,
          tightPct: 50,
          unpaved: false,
          points: Array.from({ length: 7 }, (_, i) => destination(SAMPLE_DRIVE_CENTER, 40, 2_000 + i * 900)),
        },
      ],
      scenic: [],
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith(`/${key}.json`)) {
        return new Response(JSON.stringify(tile), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    });

    // Tiles prefetch when the area is set; wait for the prefetch to finish before pressing Find.
    await getAreaRoadTiles({ ...SAMPLE_DRIVE_CENTER, radiusM: 32_187 });
    await search();
    const sent = primaryCalls(discover)[0][0];
    expect(sent.seeds).toHaveLength(1);
    expect(sent.seeds?.[0].name).toBe('Skyline Blvd');
  });
});

describe('drivesStore drive energy', () => {
  /** An in-process stand-in for the energy Web Worker that answers only when released. */
  function heldWorker() {
    const held: Array<() => void> = [];
    const w: EnergyWorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: () => undefined,
      postMessage(msg) {
        held.push(() => w.onmessage?.({ data: handleEnergyRequest(structuredClone(msg)) }));
      },
    };
    return { w, release: () => held.splice(0).forEach((f) => f()), pending: () => held.length };
  }
  afterEach(() => {
    energyTesting.reset();
    energyTesting.setWorkerFactory(undefined);
  });

  it('keeps the search loading until the worker has the fuel estimates, then shows them ready-made', async () => {
    const { w, release, pending } = heldWorker();
    energyTesting.setWorkerFactory(() => w);
    // New route objects, as a fresh response has (the energy cache is per route object).
    discover.mockImplementation(async (body) => structuredClone(answer(body)));
    const done = search();
    await vi.waitFor(() => expect(pending()).toBe(1));
    expect(useDrivesStore.getState().status).toBe('loading');
    expect(useDrivesStore.getState().response).toBeUndefined();

    release();
    await done;
    const s = useDrivesStore.getState();
    expect(s.status).toBe('ready');
    const { prices, signals } = useAppStore.getState();
    const key = driveEnergyKey(MX5_2020, DEFAULT_STYLE, prices, signals);
    expect(s.response!.drives.every((d) => hasDriveEnergy(d.route, key))).toBe(true);
  });

  it('a cached repeat whose fuel estimates are not ready loads until they are (after a reload or a new style)', async () => {
    await search();
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('ready'));
    discover.mockClear();
    const { w, release, pending } = heldWorker();
    energyTesting.setWorkerFactory(() => w);
    const done = useDrivesStore.getState().search(MX5_2020, { ...DEFAULT_STYLE, exhilaration: DEFAULT_STYLE.exhilaration + 7 });
    expect(useDrivesStore.getState().status).toBe('loading');
    await vi.waitFor(() => expect(pending()).toBeGreaterThan(0));
    release();
    await done;
    expect(discover).not.toHaveBeenCalled();
    expect(useDrivesStore.getState().status).toBe('ready');
  });

  it('Cancel stops a cached variant that is still waiting for its fuel estimates', async () => {
    await search();
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('ready'));
    // Back to the same area with a new style: both variants are cached, neither has fuel estimates for it.
    const style = { ...DEFAULT_STYLE, exhilaration: DEFAULT_STYLE.exhilaration + 9 };
    const { w, release, pending } = heldWorker();
    energyTesting.setWorkerFactory(() => w);
    const primary = useDrivesStore.getState().search(MX5_2020, style);
    await vi.waitFor(() => expect(pending()).toBe(1));
    release();
    await primary;
    await vi.waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('loading'));
    expect(useDrivesStore.getState().responsesByPopulated.quiet).toBeUndefined();
    useDrivesStore.getState().cancel();
    expect(useDrivesStore.getState().prefetchCancelled).toBe(true);
    release();
    await vi.waitFor(() => expect(pending()).toBe(0));
    await new Promise((r) => setTimeout(r, 0));
    expect(useDrivesStore.getState().responsesByPopulated.quiet).toBeUndefined();
    expect(useDrivesStore.getState().prefetchStatus).toBe('idle');
  });

  it('a newer search wins over one still waiting for its fuel estimates', async () => {
    const { w, release, pending } = heldWorker();
    energyTesting.setWorkerFactory(() => w);
    discover.mockImplementation(async (body) => structuredClone(answer(body)));
    const first = search();
    await vi.waitFor(() => expect(pending()).toBe(1));
    setCenter(SAMPLE_DRIVE_CENTER.lat + 0.3);
    const second = search();
    await vi.waitFor(() => expect(pending()).toBe(2));
    release();
    await Promise.all([first, second]);
    expect(useDrivesStore.getState().response?.area.lat).toBeCloseTo(SAMPLE_DRIVE_CENTER.lat + 0.3, 5);
  });
});

describe('drivesStore across a reload', () => {
  const HERE = { ...SAMPLE_DRIVE_CENTER, label: 'Here' };
  const app = () => useAppStore.getState();
  const found = async () => {
    useAppStore.setState({ step: 'drives', vehicle: MX5_2020, style: DEFAULT_STYLE });
    useDrivesStore.getState().setCenter(HERE);
    await useDrivesStore.getState().search(MX5_2020, DEFAULT_STYLE);
    const { response } = useDrivesStore.getState();
    useDrivesStore.getState().select(response!.drives[0].id);
    return response!;
  };
  /** The page is left and loaded again: only the tab's storage stays. */
  const reload = async () => {
    keepDrivesOnLeave();
    useDrivesStore.setState(useDrivesStore.getInitialState());
    restoreDrivesAfterReload();
    await vi.waitFor(() => expect(bringingBack.size).toBe(0));
  };

  afterEach(() => useAppStore.setState({ step: 'route', vehicle: undefined }));

  it('shows the same drives and the picked one, without asking the server', async () => {
    const before = await found();
    const asked = primaryCalls(discover).length;
    await reload();
    const now = useDrivesStore.getState();
    expect(now.status).toBe('ready');
    expect(now.response?.drives.map((d) => d.id)).toEqual(before.drives.map((d) => d.id));
    expect(now.selectedDriveId).toBe(before.drives[0].id);
    expect(now.center).toEqual(HERE);
    expect(primaryCalls(discover)).toHaveLength(asked);
  });

  it('keeps a changed form beside the drives of the last search, and asks the server for neither', async () => {
    const before = await found();
    const asked = primaryCalls(discover).length;
    useDrivesStore.getState().setAvoidUnpaved(false);
    useDrivesStore.getState().setRadiusMi(33);
    await reload();
    const now = useDrivesStore.getState();
    expect(now.response?.drives.map((d) => d.id)).toEqual(before.drives.map((d) => d.id));
    expect([now.avoidUnpaved, now.searchedAvoidUnpaved, now.radiusMi]).toEqual([false, true, 33]);
    expect(primaryCalls(discover)).toHaveLength(asked);
  });

  it('brings back drives that have been on screen for longer than a new search would take from the cache', async () => {
    await found();
    const asked = primaryCalls(discover).length;
    setDiscoveryCacheClock(() => Date.now() + 40 * 60_000);
    await reload();
    setDiscoveryCacheClock(undefined);
    expect(useDrivesStore.getState().status).toBe('ready');
    expect(primaryCalls(discover)).toHaveLength(asked);
  });

  it('never searches on its own: not on another screen, nor for an area that was not searched', async () => {
    await found();
    const asked = primaryCalls(discover).length;
    useAppStore.setState({ step: 'route' });
    await reload();
    expect(useDrivesStore.getState().center).toEqual(HERE);
    expect(useDrivesStore.getState().status).toBe('idle');
    useAppStore.setState({ step: 'drives' });
    await found();
    useDrivesStore.getState().setCenter({ ...HERE, lat: HERE.lat + 0.5 });
    clearDiscoveryCache();
    await reload();
    expect(useDrivesStore.getState().status).toBe('idle');
    expect(primaryCalls(discover)).toHaveLength(asked);
    expect(app().step).toBe('drives');
  });
});
