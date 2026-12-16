/**
 * Computes the fuel and time of new spirited drives in a Web Worker and primes the energy cache (../energy.ts), so
 * the first personalizeDrives render after a search doesn't run the route engine on the main thread (hundreds of ms
 * on an older phone). Never fails: without a Worker (tests, old browsers), on a worker error or after a timeout it
 * just resolves, and personalizeDrives computes whatever is missing itself, as before.
 */
import type { DrivingStyle, Prices, RouteCandidate, SignalSettings, VehicleProfile } from '../../../shared/types';
import { driveEnergyKey, hasDriveEnergy, primeDriveEnergy } from '../energy';
import type { EnergyRequest, EnergyResponse } from './core';

/** Past this the results show anyway (and compute on the main thread); the worker's late answer still primes the cache. */
export const ENERGY_PRIME_TIMEOUT_MS = 3000;
const MAX_FAILURES = 2;

/** The slice of the Worker API the client uses (lets tests inject a fake). */
export interface EnergyWorkerLike {
  postMessage(msg: EnergyRequest): void;
  terminate(): void;
  onmessage: ((e: { data: EnergyResponse }) => void) | null;
  onerror: ((e: unknown) => void) | null;
}

const defaultFactory = (): EnergyWorkerLike =>
  new Worker(new URL('./energy.worker.ts', import.meta.url), { type: 'module' }) as unknown as EnergyWorkerLike;
let factory: (() => EnergyWorkerLike) | undefined = typeof Worker === 'undefined' ? undefined : defaultFactory;
let worker: EnergyWorkerLike | undefined;
let failures = 0;
let nextId = 1;
const pending = new Map<number, (r: EnergyResponse | undefined) => void>();

function settleAll(): void {
  for (const done of pending.values()) done(undefined);
  pending.clear();
}

function fail(): void {
  failures++;
  const w = worker;
  worker = undefined;
  if (w) {
    w.onmessage = null;
    w.onerror = null;
    try {
      w.terminate();
    } catch {
      /* ignore */
    }
  }
  settleAll();
}

function ensureWorker(): EnergyWorkerLike | undefined {
  if (!factory || failures >= MAX_FAILURES) return undefined;
  if (worker) return worker;
  try {
    const w = factory();
    w.onmessage = (e) => {
      const done = pending.get(e.data.id);
      pending.delete(e.data.id);
      done?.(e.data);
    };
    w.onerror = () => {
      if (worker === w) fail();
    };
    worker = w;
    return w;
  } catch {
    fail();
    return undefined;
  }
}

/**
 * Resolves once every route has its energy cached for these settings (or the worker can't help). Never rejects.
 * Returns undefined when there is nothing to wait for (all cached, or no worker), so callers stay synchronous then.
 */
export function primeDriveEnergies(
  routes: readonly RouteCandidate[],
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices,
  signals: SignalSettings,
  timeoutMs = ENERGY_PRIME_TIMEOUT_MS,
): Promise<void> | undefined {
  const key = driveEnergyKey(vehicle, style, prices, signals);
  const missing = routes.filter((r) => r.points && r.points.length >= 2 && !hasDriveEnergy(r, key));
  if (!missing.length) return undefined;
  const w = ensureWorker();
  if (!w) return undefined;
  const id = nextId++;
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    pending.set(id, (res) => {
      clearTimeout(timer);
      if (res && 'energies' in res) {
        failures = 0;
        res.energies.forEach((energy, i) => {
          const route = missing[i];
          if (route && energy && !hasDriveEnergy(route, key)) primeDriveEnergy(route, key, energy);
        });
      } else if (res && 'error' in res) {
        failures++;
        if (failures >= MAX_FAILURES) fail(); // give up on it: personalizeDrives computes on the main thread
      }
      resolve();
    });
    try {
      w.postMessage({ id, routes: missing, vehicle, style, prices, signals });
    } catch {
      pending.delete(id);
      clearTimeout(timer);
      fail();
      resolve();
    }
  });
}

/** Test hooks: inject a fake worker (undefined = no Worker) and reset module state. */
export const __testing = {
  setWorkerFactory(f: (() => EnergyWorkerLike) | undefined): void {
    factory = f;
  },
  reset(): void {
    if (worker) fail();
    failures = 0;
    pending.clear();
  },
};
