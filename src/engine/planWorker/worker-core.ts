/**
 * Pure message handling for the plan Web Worker (kept separate so it is unit-testable in node).
 * The worker keeps the last few routes by key, so each big route crosses the thread boundary once and the engine's
 * WeakMap memoization on route objects keeps working across edits and as more routes arrive.
 */
import type { DrivePlan, DrivingStyle, Prices, RouteCandidate, ScoredRoute, SignalSettings, VehicleProfile } from '../../shared/types';
import { sanitizeSignalSettings } from '../../shared/signals';
import { computePlanSync } from './compute';
import { packProfile, type PackedProfile } from './packProfile';

/** Routes kept: a trip has up to four, and gets new ones when its stop signs arrive. */
export const WORKER_ROUTES = 8;

/** Something by its identity on the main thread; `value` only when the worker does not hold it yet. */
export interface Keyed<T> {
  key: number;
  value?: T;
}

export interface ComputeRequest {
  type: 'compute';
  id: number;
  /** The candidates, by their identity on the main thread; `route` only when the worker has not been sent it yet. */
  routes: Array<{ key: number; route?: RouteCandidate }>;
  /** The car and the light settings, sent once like the routes: a copy would be another car to the engine's caches. */
  vehicle: Keyed<VehicleProfile>;
  signals: Keyed<SignalSettings>;
  style: DrivingStyle;
  prices: Prices;
  preferRouteId?: string;
}
export type WorkerRequest = ComputeRequest;

/** A scored route without its (large) route; `routeIndex` points into the request's routes. */
export type SlimScoredRoute = Omit<ScoredRoute, 'route'> & { routeIndex: number };

/** A plan as it leaves the worker. */
export type PackedPlan = Omit<DrivePlan, 'profile'> & { profile: PackedProfile };

export type WorkerResponse =
  | { type: 'result'; id: number; scored: SlimScoredRoute[]; selectedRouteId?: string; plan?: PackedPlan }
  | { type: 'missing'; id: number }
  /** Sent once, when the worker's code has loaded. */
  | { type: 'ready' }
  | { type: 'error'; id: number; message: string };

export interface WorkerState {
  /** Insertion order = LRU order (oldest first). */
  cache: Map<number, RouteCandidate>;
  /** The latest of each. */
  vehicle?: Required<Keyed<VehicleProfile>>;
  signals?: Required<Keyed<SignalSettings>>;
}

export function createWorkerState(): WorkerState {
  return { cache: new Map() };
}

/** Marks `keys` as the latest used and returns those to drop: the oldest past the limit, never one of `keys`. */
export function trimKeys(order: Iterable<number>, keys: readonly number[]): { order: number[]; dropped: number[] } {
  const older = [...order].filter((k) => !keys.includes(k));
  const all = [...older, ...new Set(keys)];
  const dropped = older.slice(0, Math.max(0, all.length - WORKER_ROUTES));
  return { order: all.slice(dropped.length), dropped };
}

/** What a request refers to: the value it carries, else the one held under its key. */
const held = <T>(sent: Keyed<T>, have: Required<Keyed<T>> | undefined): Required<Keyed<T>> | undefined =>
  sent.value !== undefined ? { key: sent.key, value: sent.value } : have?.key === sent.key ? have : undefined;

export function handleMessage(state: WorkerState, msg: WorkerRequest): WorkerResponse {
  try {
    if (msg.type !== 'compute') return { type: 'error', id: (msg as { id?: number }).id ?? -1, message: 'unknown message' };
    const found = msg.routes.map(({ key, route }) => route ?? state.cache.get(key));
    const vehicle = held(msg.vehicle, state.vehicle);
    // Checked here once; the engine then takes them as they are.
    const signals = held(msg.signals.value ? { key: msg.signals.key, value: sanitizeSignalSettings(msg.signals.value) } : msg.signals, state.signals);
    if (found.includes(undefined) || !vehicle || !signals) return { type: 'missing', id: msg.id };
    state.vehicle = vehicle;
    state.signals = signals;
    const candidates = found as RouteCandidate[];
    const old = state.cache;
    const { order } = trimKeys(old.keys(), msg.routes.map((r) => r.key));
    const sent = new Map(msg.routes.map((r, i) => [r.key, candidates[i]!]));
    state.cache = new Map(order.map((k) => [k, sent.get(k) ?? old.get(k)!]));
    const result = computePlanSync({
      candidates,
      vehicle: vehicle.value,
      style: msg.style,
      prices: msg.prices,
      signals: signals.value,
      preferRouteId: msg.preferRouteId,
    });
    const index = new Map<RouteCandidate, number>();
    candidates.forEach((c, i) => index.set(c, i));
    const scored: SlimScoredRoute[] = result.scored.map(({ route, ...rest }) => ({ ...rest, routeIndex: index.get(route) ?? -1 }));
    const plan = result.plan && { ...result.plan, profile: packProfile(result.plan.profile) };
    return { type: 'result', id: msg.id, scored, selectedRouteId: result.selectedRouteId, plan };
  } catch (e) {
    return { type: 'error', id: msg.id, message: e instanceof Error ? e.message : String(e) };
  }
}
