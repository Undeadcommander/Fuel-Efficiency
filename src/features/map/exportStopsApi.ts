/**
 * Client for POST /api/export-stops: stops for the Google/Apple Maps links, checked against a router.
 *
 * The server calls a rate-limited public router and can take several seconds, so requests go through one
 * module-level serial priority queue (one in flight at a time, high-priority/selected routes jump ahead)
 * and results are cached in a bounded LRU keyed by route geometry + turn fingerprint.
 */
import { API_BASE } from '../../api/client';
import { MAX_EXPORT_POINTS } from '../../shared/api';
import type { ExportStopsRequestBody, ExportStopsResponseBody } from '../../shared/api';
import { exportTurnsM } from '../../shared/mapLinks';
import type { LatLng, RouteCandidate } from '../../shared/types';

export type ExportableRoute = Pick<RouteCandidate, 'points' | 'maneuvers' | 'lengthM'> & Partial<Pick<RouteCandidate, 'roadSections'>>;
export type ExportStopsPriority = 'high' | 'normal';
export interface CheckedStopsOptions {
  priority?: ExportStopsPriority;
}

/** Points closer than this (route distance) to the last kept one add nothing. */
const MIN_POINT_SPACING_M = 15;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_CACHE_ENTRIES = 64;

const routeExportMemo = new WeakMap<ExportableRoute, { key: string; body: ExportStopsRequestBody }>();

function computeExportStopsBody(route: ExportableRoute): ExportStopsRequestBody {
  const { points } = route;
  const thin = (spacing: number): LatLng[] => {
    const out: LatLng[] = [];
    let lastD = -Infinity;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (i === 0 || i === points.length - 1 || p.distanceM - lastD >= spacing) {
        out.push({ lat: p.lat, lng: p.lng });
        lastD = p.distanceM;
      }
    }
    return out;
  };
  let spacing = MIN_POINT_SPACING_M;
  let kept = thin(spacing);
  while (kept.length > MAX_EXPORT_POINTS && spacing < 1e9) {
    spacing *= 1.5;
    kept = thin(spacing);
  }
  return { points: kept, turnsM: exportTurnsM(route) };
}

function exportEntryFor(route: ExportableRoute): { key: string; body: ExportStopsRequestBody } {
  let entry = routeExportMemo.get(route);
  if (!entry) {
    const body = computeExportStopsBody(route);
    entry = { key: bodyFingerprint(body), body };
    routeExportMemo.set(route, entry);
  }
  return entry;
}

/** The request body: the route thinned to >= 15 m spacing (and to MAX_EXPORT_POINTS), plus its turn/exclusion markers. */
export function buildExportStopsBody(route: ExportableRoute): ExportStopsRequestBody {
  return exportEntryFor(route).body;
}

/** Fast 64-bit (two 32-bit FNV-1a lanes) fingerprint of thinned points (5 decimals, ~1 m) and turnsM (1 m). */
function bodyFingerprint(body: ExportStopsRequestBody): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const mix = (n: number) => {
    const v = Number.isFinite(n) ? n | 0 : 0x5bd1e995;
    h1 = Math.imul(h1 ^ v, 0x01000193);
    h2 = Math.imul(h2 ^ Math.imul(v, 0x85ebca6b), 0xc2b2ae35);
  };
  mix(body.points.length);
  for (const p of body.points) {
    mix(Math.round(p.lat * 1e5));
    mix(Math.round(p.lng * 1e5));
  }
  mix(body.turnsM.length);
  for (const t of body.turnsM) mix(Math.round(t));
  return `${body.points.length}:${body.turnsM.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

/** Stable geometry + exclusion fingerprint for a route (identical across fresh RouteCandidate objects of the same path). */
export function routeExportKey(route: ExportableRoute): string {
  return exportEntryFor(route).key;
}

const abortError = () => new DOMException('The export check was aborted.', 'AbortError');

const isLatLng = (v: unknown): v is LatLng =>
  typeof v === 'object' && v !== null && typeof (v as LatLng).lat === 'number' && typeof (v as LatLng).lng === 'number';

function parseResponse(body: unknown): ExportStopsResponseBody {
  const b = body as Partial<ExportStopsResponseBody> | null;
  if (!b || typeof b !== 'object' || !isLatLng(b.origin) || !isLatLng(b.destination) || !Array.isArray(b.waypoints) || !b.waypoints.every(isLatLng) || typeof b.verified !== 'boolean') {
    throw new Error('Malformed export-stops response.');
  }
  return {
    origin: { lat: b.origin.lat, lng: b.origin.lng },
    destination: { lat: b.destination.lat, lng: b.destination.lng },
    waypoints: b.waypoints.map((w) => ({ lat: w.lat, lng: w.lng })),
    verified: b.verified,
    offRouteM: typeof b.offRouteM === 'number' && Number.isFinite(b.offRouteM) ? b.offRouteM : 0,
    checks: typeof b.checks === 'number' ? b.checks : 0,
  };
}

async function postExportStops(body: ExportStopsRequestBody, signal?: AbortSignal): Promise<ExportStopsResponseBody> {
  if (signal?.aborted) throw abortError();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(`${API_BASE}/api/export-stops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Export check failed (${res.status}).`);
    return parseResponse(await res.json());
  } catch (err) {
    if (signal?.aborted) throw abortError();
    if (timedOut) throw new Error('Export check timed out.');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** One request, no queue or cache. Throws on timeout (30 s), abort, non-2xx or a malformed body. */
export async function fetchExportStops(route: ExportableRoute, signal?: AbortSignal): Promise<ExportStopsResponseBody> {
  if (signal?.aborted) throw abortError();
  return postExportStops(buildExportStopsBody(route), signal);
}

// ----- serial priority queue + geometry-fingerprint LRU cache -----------------

interface QueueItem {
  key: string;
  priority: ExportStopsPriority;
  start: () => Promise<void>;
}

interface Pending {
  promise: Promise<ExportStopsResponseBody>;
  controller: AbortController;
  queueItem?: QueueItem;
  refs: number;
}

let cache = new Map<string, ExportStopsResponseBody>();
let pending = new Map<string, Pending>();
let waiting: QueueItem[] = [];
let running = false;
let pumpScheduled = false;
let epoch = 0;

function cacheGet(key: string): ExportStopsResponseBody | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  // Refresh LRU order.
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: ExportStopsResponseBody): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function schedulePump(): void {
  if (running || pumpScheduled || waiting.length === 0) return;
  pumpScheduled = true;
  const myEpoch = epoch;
  Promise.resolve().then(() => {
    pumpScheduled = false;
    if (myEpoch !== epoch) return;
    pump();
  });
}

function pump(): void {
  if (running || waiting.length === 0) return;
  let idx = waiting.findIndex((item) => item.priority === 'high');
  if (idx < 0) idx = 0;
  const [item] = waiting.splice(idx, 1);
  running = true;
  const myEpoch = epoch;
  item.start().finally(() => {
    if (myEpoch !== epoch) return;
    running = false;
    pump();
  });
}

/** Test hook: forget cached results, in-flight requests and the queue. */
export function __resetExportStopsCache(): void {
  epoch++;
  for (const entry of pending.values()) entry.controller.abort();
  cache = new Map();
  pending = new Map();
  waiting = [];
  running = false;
  pumpScheduled = false;
}

/** Synchronous cache lookup for a route's geometry fingerprint (avoids a loading flash on remount or plan handoff). */
export function peekCheckedStops(route: ExportableRoute): ExportStopsResponseBody | undefined {
  return cacheGet(routeExportKey(route));
}

/** Promotes an already-queued request for `route` to high priority without aborting an in-flight request. */
export function promoteCheckedStops(route: ExportableRoute): void {
  const entry = pending.get(routeExportKey(route));
  if (entry?.queueItem) entry.queueItem.priority = 'high';
}

/**
 * Checked stops for `route`, through the serial priority queue and the geometry-fingerprint LRU cache.
 * Routes with identical geometry and turns share one request and cache entry (across remounts, "Plan this
 * drive", and traffic auto-refresh). High-priority requests jump ahead of waiting normal requests (and promote
 * an already-queued request for the same route). Aborting removes a queued request without hitting the network.
 * Failures and aborts are not cached.
 */
export function checkedStopsFor(
  route: ExportableRoute,
  signal?: AbortSignal,
  opts?: CheckedStopsOptions,
): Promise<ExportStopsResponseBody> {
  const { key, body } = exportEntryFor(route);
  const hit = cacheGet(key);
  if (hit) return Promise.resolve(hit);
  if (signal?.aborted) return Promise.reject(abortError());

  const priority: ExportStopsPriority = opts?.priority ?? 'normal';
  let entry = pending.get(key);
  if (entry) {
    if (priority === 'high' && entry.queueItem) entry.queueItem.priority = 'high';
  } else {
    const controller = new AbortController();
    const myEpoch = epoch;
    let resolveWork!: (res: ExportStopsResponseBody) => void;
    let rejectWork!: (err: unknown) => void;
    const promise = new Promise<ExportStopsResponseBody>((res, rej) => {
      resolveWork = res;
      rejectWork = rej;
    });
    promise.catch(() => undefined); // abandoned requests must not raise unhandled rejections

    const created: Pending = { controller, refs: 0, promise };
    const queueItem: QueueItem = {
      key,
      priority,
      start: async () => {
        created.queueItem = undefined;
        if (controller.signal.aborted) {
          if (myEpoch === epoch && pending.get(key) === created) pending.delete(key);
          rejectWork(abortError());
          return;
        }
        try {
          const res = await postExportStops(body, controller.signal);
          if (myEpoch === epoch) {
            if (pending.get(key) === created) pending.delete(key);
            cacheSet(key, res);
          }
          resolveWork(res);
        } catch (err) {
          if (myEpoch === epoch && pending.get(key) === created) pending.delete(key);
          rejectWork(err);
        }
      },
    };
    created.queueItem = queueItem;
    pending.set(key, created);
    waiting.push(queueItem);
    schedulePump();
    entry = created;
  }

  const shared = entry;
  shared.refs++;
  return new Promise<ExportStopsResponseBody>((resolve, reject) => {
    const onAbort = () => {
      shared.refs--;
      if (shared.refs <= 0) {
        if (pending.get(key) === shared) pending.delete(key);
        if (shared.queueItem) {
          const idx = waiting.indexOf(shared.queueItem);
          if (idx >= 0) waiting.splice(idx, 1);
          shared.queueItem = undefined;
        }
        shared.controller.abort();
      }
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    shared.promise.then(
      (res) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
