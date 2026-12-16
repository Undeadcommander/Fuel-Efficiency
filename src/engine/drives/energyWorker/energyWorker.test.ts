import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../../shared/fixtures/drives';
import { MODEL3_2022, MX5_2020 } from '../../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../../shared/style';
import type { Prices, RouteCandidate, SpiritedDrive } from '../../../shared/types';
import * as routeScoring from '../../routeScoring';
import { computeDriveEnergy, driveEnergyKey, hasDriveEnergy } from '../energy';
import { personalizeDrives } from '../personalize';
import { __testing, primeDriveEnergies, type EnergyWorkerLike } from './client';
import { handleEnergyRequest, type EnergyRequest, type EnergyResponse } from './core';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };
const STYLE = withExhilaration(DEFAULT_STYLE, 60);

/** Fresh copies, as a new discovery response would give (the energy cache is keyed by route object). */
const freshDrives = (): SpiritedDrive[] => structuredClone([SAMPLE_TWISTY_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_OPEN_ROAD_DRIVE]);
const routesOf = (drives: SpiritedDrive[]): RouteCandidate[] => drives.map((d) => d.route);

/** A worker that runs the real handler in-process, on a structured clone like postMessage would. */
function inProcessWorker(opts: { hold?: boolean } = {}) {
  const sent: EnergyRequest[] = [];
  const held: Array<() => void> = [];
  const w: EnergyWorkerLike = {
    onmessage: null,
    onerror: null,
    terminate: vi.fn(),
    postMessage(msg) {
      sent.push(msg);
      const reply = () => w.onmessage?.({ data: handleEnergyRequest(structuredClone(msg)) });
      if (opts.hold) held.push(reply);
      else queueMicrotask(reply);
    },
  };
  return { w, sent, release: () => held.splice(0).forEach((f) => f()) };
}

afterEach(() => {
  __testing.reset();
  __testing.setWorkerFactory(undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('drive energy worker core', () => {
  it('gives the same fuel and time from cloned inputs as the engine on the main thread', () => {
    for (const vehicle of [MX5_2020, MODEL3_2022]) {
      const routes = routesOf(freshDrives());
      const res = handleEnergyRequest(
        structuredClone({ id: 7, routes, vehicle, style: STYLE, prices: PRICES, signals: DEFAULT_SIGNAL_SETTINGS }),
      );
      expect(res).toEqual({
        id: 7,
        energies: routes.map((r) => computeDriveEnergy(r, vehicle, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS)),
      });
    }
  });

  it('answers with an error instead of throwing', () => {
    const res = handleEnergyRequest({ id: 3, routes: [null as unknown as RouteCandidate], vehicle: MX5_2020, style: STYLE, prices: PRICES, signals: DEFAULT_SIGNAL_SETTINGS });
    expect(res).toMatchObject({ id: 3, error: expect.any(String) });
  });
});

describe('primeDriveEnergies', () => {
  const key = () => driveEnergyKey(MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);

  it('has nothing to wait for without a Worker (tests, old browsers)', () => {
    __testing.setWorkerFactory(undefined);
    expect(primeDriveEnergies(routesOf(freshDrives()), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS)).toBeUndefined();
  });

  it('primes the cache so personalizeDrives does not run the route engine on the main thread', async () => {
    const { w, sent } = inProcessWorker();
    __testing.setWorkerFactory(() => w);
    const drives = freshDrives();
    await primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    expect(sent).toHaveLength(1);
    expect(drives.every((d) => hasDriveEnergy(d.route, key()))).toBe(true);

    const spy = vi.spyOn(routeScoring, 'scoreRoutes');
    const fits = personalizeDrives(drives, MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    // Same numbers as computing them here.
    const direct = personalizeDrives(freshDrives(), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    expect(fits).toEqual(direct);
  });

  it('sends only the routes that are not cached yet, and nothing when all are', async () => {
    const { w, sent } = inProcessWorker();
    __testing.setWorkerFactory(() => w);
    const drives = freshDrives();
    await primeDriveEnergies(routesOf(drives).slice(0, 1), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    await primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    expect(sent.map((m) => m.routes.length)).toEqual([1, 2]);
    expect(primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS)).toBeUndefined();
  });

  it('gives up waiting after the timeout, and a late answer still primes the cache', async () => {
    vi.useFakeTimers();
    const { w, release } = inProcessWorker({ hold: true });
    __testing.setWorkerFactory(() => w);
    const drives = freshDrives();
    const done = vi.fn();
    void primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS, 1000)!.then(done);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalled();
    expect(hasDriveEnergy(drives[0].route, key())).toBe(false);
    release();
    expect(drives.every((d) => hasDriveEnergy(d.route, key()))).toBe(true);
  });

  it('resolves without priming when the worker fails, and stops using a worker that keeps failing', async () => {
    const make = vi.fn((): EnergyWorkerLike => {
      const w: EnergyWorkerLike = {
        onmessage: null,
        onerror: null,
        terminate: vi.fn(),
        postMessage: () => queueMicrotask(() => w.onerror?.(new Error('boom'))),
      };
      return w;
    });
    __testing.setWorkerFactory(make);
    const drives = freshDrives();
    await primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    await primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    expect(make).toHaveBeenCalledTimes(2);
    expect(hasDriveEnergy(drives[0].route, key())).toBe(false);
    expect(primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS)).toBeUndefined();
  });

  it('does not prime from an error answer', async () => {
    const w: EnergyWorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: vi.fn(),
      postMessage: (msg) => queueMicrotask(() => w.onmessage?.({ data: { id: msg.id, error: 'nope' } satisfies EnergyResponse })),
    };
    __testing.setWorkerFactory(() => w);
    const drives = freshDrives();
    await primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    expect(hasDriveEnergy(drives[0].route, key())).toBe(false);
    // Repeated error answers retire the worker: the main thread computes instead.
    await primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
    expect(w.terminate).toHaveBeenCalled();
    expect(primeDriveEnergies(routesOf(drives), MX5_2020, STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS)).toBeUndefined();
  });
});
