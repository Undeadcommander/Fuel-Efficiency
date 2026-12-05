/**
 * Client for POST /api/export-stops: stops for the Google/Apple Maps links, checked against a router.
 *
 * The server calls a rate-limited public router and can take several seconds, so requests go through one
 * module-level FIFO queue (one in flight at a time) and results are cached per route object.
 */
import { API_BASE } from '../../api/client';
import { MAX_EXPORT_POINTS } from '../../shared/api';
import type { ExportStopsRequestBody, ExportStopsResponseBody } from '../../shared/api';
import { exportTurnsM } from '../../shared/mapLinks';
import type { LatLng, RouteCandidate } from '../../shared/types';

type ExportableRoute = Pick<RouteCandidate, 'points' | 'maneuvers' | 'lengthM'>;

/** Points closer than this (route distance) to the last kept one add nothing. */
const MIN_POINT_SPACING_M = 15;
const REQUEST_TIMEOUT_MS = 30_000;

/** The request body: the route thinned to >= 15 m spacing (and to MAX_EXPORT_POINTS), plus its junction turns. */
export function buildExportStopsBody(route: ExportableRoute): ExportStopsRequestBody {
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

/** One request, no queue or cache. Throws on timeout (30 s), abort, non-2xx or a malformed body. */
export async function fetchExportStops(route: ExportableRoute, signal?: AbortSignal): Promise<ExportStopsResponseBody> {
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
      body: JSON.stringify(buildExportStopsBody(route)),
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

// ----- serial queue + cache ---------------------------------------------------

interface Pending {
  promise: Promise<ExportStopsResponseBody>;
  controller: AbortController;
  refs: number;
}

let cache = new WeakMap<object, ExportStopsResponseBody>();
let pending = new WeakMap<object, Pending>();
let tail: Promise<unknown> = Promise.resolve();

/** Runs `task` after everything queued before it has settled. */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = tail.then(task);
  tail = run.catch(() => undefined);
  return run;
}

/** Test hook: forget cached results, in-flight requests and the queue. */
export function __resetExportStopsCache(): void {
  cache = new WeakMap();
  pending = new WeakMap();
  tail = Promise.resolve();
}

/**
 * Checked stops for `route`, through the serial queue and the per-route-object cache. The same route object
 * shares one request (so remounts don't refetch); it is cancelled when every caller has aborted. A queued
 * request that is cancelled before its turn is skipped (AbortError). Failures and aborts are not cached.
 */
export function checkedStopsFor(route: ExportableRoute, signal?: AbortSignal): Promise<ExportStopsResponseBody> {
  const hit = cache.get(route);
  if (hit) return Promise.resolve(hit);
  if (signal?.aborted) return Promise.reject(abortError());

  let entry = pending.get(route);
  if (!entry) {
    const controller = new AbortController();
    const created: Pending = {
      controller,
      refs: 0,
      promise: enqueue(async () => {
        if (controller.signal.aborted) throw abortError();
        return fetchExportStops(route, controller.signal);
      }).then(
        (res) => {
          if (pending.get(route) === created) pending.delete(route);
          cache.set(route, res);
          return res;
        },
        (err) => {
          if (pending.get(route) === created) pending.delete(route);
          throw err;
        },
      ),
    };
    created.promise.catch(() => undefined); // abandoned requests must not raise unhandled rejections
    pending.set(route, created);
    entry = created;
  }

  const shared = entry;
  shared.refs++;
  return new Promise<ExportStopsResponseBody>((resolve, reject) => {
    const onAbort = () => {
      shared.refs--;
      if (shared.refs <= 0) {
        if (pending.get(route) === shared) pending.delete(route);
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
