/**
 * Pure message handling for the plan Web Worker (kept separate so it is unit-testable in node).
 * The worker keeps the last few candidate arrays by `key` so the big route arrays cross the thread boundary once
 * and the engine's WeakMap memoization on candidate objects keeps working across edits.
 */
import type { DrivePlan, DrivingStyle, Prices, RouteCandidate, ScoredRoute, SignalSettings, VehicleProfile } from '../../shared/types';
import { computePlanSync } from './compute';

export const WORKER_CACHE_KEYS = 3;

export interface ComputeRequest {
  type: 'compute';
  id: number;
  /** Identity of the candidates array on the main thread. */
  key: number;
  /** Present only when the worker has not been sent this key yet. */
  candidates?: RouteCandidate[];
  vehicle: VehicleProfile;
  style: DrivingStyle;
  prices: Prices;
  signals: SignalSettings;
  preferRouteId?: string;
}
export type WorkerRequest = ComputeRequest;

/** A scored route without its (large) route; `routeIndex` points into the candidates array of the request's key. */
export type SlimScoredRoute = Omit<ScoredRoute, 'route'> & { routeIndex: number };

export type WorkerResponse =
  | { type: 'result'; id: number; scored: SlimScoredRoute[]; selectedRouteId?: string; plan?: DrivePlan }
  | { type: 'missing'; id: number; key: number }
  | { type: 'error'; id: number; message: string };

export interface WorkerState {
  /** Insertion order = LRU order (oldest first). */
  cache: Map<number, RouteCandidate[]>;
}

export function createWorkerState(): WorkerState {
  return { cache: new Map() };
}

function touch(state: WorkerState, key: number, candidates: RouteCandidate[]): void {
  state.cache.delete(key);
  state.cache.set(key, candidates);
  while (state.cache.size > WORKER_CACHE_KEYS) {
    const oldest = state.cache.keys().next().value;
    if (oldest === undefined) break;
    state.cache.delete(oldest);
  }
}

export function handleMessage(state: WorkerState, msg: WorkerRequest): WorkerResponse {
  try {
    if (msg.type !== 'compute') return { type: 'error', id: (msg as { id?: number }).id ?? -1, message: 'unknown message' };
    const candidates = msg.candidates ?? state.cache.get(msg.key);
    if (!candidates) return { type: 'missing', id: msg.id, key: msg.key };
    touch(state, msg.key, candidates);
    const result = computePlanSync({
      candidates,
      vehicle: msg.vehicle,
      style: msg.style,
      prices: msg.prices,
      signals: msg.signals,
      preferRouteId: msg.preferRouteId,
    });
    const index = new Map<RouteCandidate, number>();
    candidates.forEach((c, i) => index.set(c, i));
    const scored: SlimScoredRoute[] = result.scored.map(({ route, ...rest }) => ({ ...rest, routeIndex: index.get(route) ?? -1 }));
    return { type: 'result', id: msg.id, scored, selectedRouteId: result.selectedRouteId, plan: result.plan };
  } catch (e) {
    return { type: 'error', id: msg.id, message: e instanceof Error ? e.message : String(e) };
  }
}
