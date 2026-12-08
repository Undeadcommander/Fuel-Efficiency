/**
 * Main-thread client for the plan Web Worker. Falls back to computing synchronously when there is no Worker
 * (vitest/jsdom/node), when the worker fails, or when a request takes longer than REQUEST_TIMEOUT_MS.
 */
import type { RouteCandidate, ScoredRoute } from '../../shared/types';
import { computePlanSync, type PlanComputeInput, type PlanComputeResult } from './compute';
import { WORKER_CACHE_KEYS, type WorkerRequest, type WorkerResponse } from './worker-core';

export type { PlanComputeInput, PlanComputeResult } from './compute';
export { computePlanSync } from './compute';

const REQUEST_TIMEOUT_MS = 5000;
const MAX_FAILURES = 3;

/** The slice of the Worker API the client uses (lets tests inject an in-process fake). */
export interface WorkerLike {
  postMessage(msg: WorkerRequest): void;
  terminate(): void;
  onmessage: ((e: { data: WorkerResponse }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onmessageerror?: ((e: unknown) => void) | null;
}

interface Pending {
  input: PlanComputeInput;
  key: number;
  resolve: (r: PlanComputeResult) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  resent: boolean;
}

const defaultFactory = (): WorkerLike =>
  new Worker(new URL('./plan.worker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike;
let workerFactory: () => WorkerLike = defaultFactory;
let worker: WorkerLike | undefined;
let disabled = false;
let injected = false;
let failures = 0;
let nextId = 1;
let nextKey = 1;
/** Keys the current worker instance holds (mirrors its LRU; oldest first). */
let sentKeys: number[] = [];
const keyOf = new WeakMap<RouteCandidate[], number>();
const pending = new Map<number, Pending>();

function candidatesKey(candidates: RouteCandidate[]): number {
  let k = keyOf.get(candidates);
  if (k === undefined) {
    k = nextKey++;
    keyOf.set(candidates, k);
  }
  return k;
}

export function planWorkerAvailable(): boolean {
  return !disabled && (injected || typeof Worker !== 'undefined');
}

function noteSent(key: number): void {
  sentKeys = sentKeys.filter((k) => k !== key);
  sentKeys.push(key);
  while (sentKeys.length > WORKER_CACHE_KEYS) sentKeys.shift();
}

function dropWorker(): void {
  const w = worker;
  worker = undefined;
  sentKeys = [];
  if (w) {
    w.onmessage = null;
    w.onerror = null;
    w.onmessageerror = null;
    try {
      w.terminate();
    } catch {
      /* ignore */
    }
  }
}

function recordFailure(): void {
  failures++;
  dropWorker();
  if (failures >= MAX_FAILURES) disabled = true;
  // The terminated worker will never answer its other requests: settle them now (one failure, not one per request).
  failAll();
}

/** Settle a pending request with the synchronous result (never throws out of an event handler). */
function settleSync(id: number): void {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  try {
    p.resolve(computePlanSync(p.input));
  } catch (e) {
    p.reject(e); // the same failure computePlanSync would have given
  }
}

function failAll(): void {
  for (const id of [...pending.keys()]) settleSync(id);
}

function attach(r: Pending, w: WorkerResponse & { type: 'result' }): PlanComputeResult | undefined {
  const scored: ScoredRoute[] = [];
  for (const s of w.scored) {
    const route = r.input.candidates[s.routeIndex];
    if (!route) return undefined;
    const { routeIndex: _ignored, ...rest } = s;
    void _ignored;
    scored.push({ ...rest, route });
  }
  return { scored, selectedRouteId: w.selectedRouteId, plan: w.plan };
}

function ensureWorker(): WorkerLike | undefined {
  if (worker) return worker;
  if (!planWorkerAvailable()) return undefined;
  try {
    const w = workerFactory();
    w.onmessage = (e) => onMessage(e.data);
    w.onerror = () => {
      if (worker !== w) return;
      recordFailure();
    };
    w.onmessageerror = w.onerror;
    worker = w;
    sentKeys = [];
    return w;
  } catch {
    recordFailure();
    return undefined;
  }
}

function send(id: number, p: Pending, forceCandidates: boolean): boolean {
  const w = ensureWorker();
  if (!w) return false;
  const inp = p.input;
  const include = forceCandidates || !sentKeys.includes(p.key);
  const msg: WorkerRequest = {
    type: 'compute',
    id,
    key: p.key,
    ...(include && { candidates: inp.candidates }),
    vehicle: inp.vehicle,
    style: inp.style,
    prices: inp.prices,
    signals: inp.signals,
    preferRouteId: inp.preferRouteId,
  };
  try {
    w.postMessage(msg);
  } catch {
    recordFailure();
    return false;
  }
  noteSent(p.key);
  return true;
}

function onMessage(msg: WorkerResponse): void {
  const p = pending.get(msg.id);
  if (!p) return; // timed out or superseded: ignore the late answer
  if (msg.type === 'missing') {
    if (p.resent) return settleSync(msg.id);
    p.resent = true;
    sentKeys = sentKeys.filter((k) => k !== p.key);
    if (!send(msg.id, p, true)) settleSync(msg.id);
    return;
  }
  if (msg.type === 'error') {
    failures++;
    if (failures >= MAX_FAILURES) {
      disabled = true;
      dropWorker();
      settleSync(msg.id);
      return failAll();
    }
    return settleSync(msg.id);
  }
  const result = attach(p, msg);
  if (!result) return settleSync(msg.id);
  failures = 0;
  pending.delete(msg.id);
  clearTimeout(p.timer);
  p.resolve(result);
}

export function computePlan(input: PlanComputeInput): Promise<PlanComputeResult> {
  if (!planWorkerAvailable()) return Promise.resolve().then(() => computePlanSync(input));
  return new Promise<PlanComputeResult>((resolve, reject) => {
    const id = nextId++;
    const p: Pending = {
      input,
      key: candidatesKey(input.candidates),
      resolve,
      reject,
      resent: false,
      timer: setTimeout(() => {
        if (!pending.has(id)) return;
        recordFailure(); // a hung worker is replaced (and eventually disabled)
        settleSync(id);
      }, REQUEST_TIMEOUT_MS),
    };
    pending.set(id, p);
    if (!send(id, p, false)) settleSync(id);
  });
}

/** Test hooks: inject a fake worker and reset module state. */
export const __testing = {
  setWorkerFactory(f: (() => WorkerLike) | undefined): void {
    injected = f !== undefined;
    workerFactory = f ?? defaultFactory;
  },
  reset(): void {
    dropWorker();
    for (const p of pending.values()) clearTimeout(p.timer);
    pending.clear();
    disabled = false;
    failures = 0;
  },
  isDisabled: () => disabled,
};
