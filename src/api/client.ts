/**
 * Typed fetch helpers for every /api endpoint. PARENT-OWNED.
 * Workstreams that need extra endpoints add helpers in their own feature dir.
 */
import type {
  ApiError,
  GeocodeResult,
  HealthResponse,
  ReverseGeocodeResult,
  TileLayer,
  TimeZoneResult,
  VehicleOption,
  VinDecodeResult,
} from '../shared/api';
import {
  compactRouteCandidate,
  expandDriveDiscoveryResponse,
  expandRouteCandidate,
  expandRouteResponse,
  type WireDriveDiscoveryResponse,
  type WireRouteCandidate,
  type WireRouteResponse,
} from '../shared/compactRoute';
import { vehicleForRequest } from '../shared/vehicleRequest';
import type {
  DriveConditionsRequest,
  DriveConditionsResponse,
  DriveDiscoveryRequest,
  DriveDiscoveryResponse,
  EpaVehicleRecord,
  LatLng,
  RouteCandidate,
  RouteRequest,
  RouteResponse,
} from '../shared/types';

/** API origin. Empty in dev/same-origin; set VITE_API_BASE for the Cloudflare Pages build (Worker URL). */
export const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '');

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

/** Vehicle answers the API served from its catalog snapshot because fueleconomy.gov was down (`X-Vehicle-Data`). */
const snapshotAnswers = new WeakSet<object>();

/** True when `value` is an API answer from the vehicle catalog snapshot: show it, but don't keep it as fresh. */
export function isSnapshotAnswer(value: unknown): boolean {
  return typeof value === 'object' && value !== null && snapshotAnswers.has(value);
}

/**
 * A failed call as something to show the driver. The browser's own words ("Failed to fetch", "Unexpected token < in
 * JSON") say nothing useful. Errors that already read well, and the caller's own aborts, pass through as they are.
 */
function readableError(err: unknown, timedOut: boolean, caller: AbortSignal | undefined): unknown {
  if (caller?.aborted || err instanceof ApiRequestError) return err;
  if (timedOut) return new ApiRequestError('The server took too long to answer. Please try again.', 0, 'TIMEOUT');
  if (err instanceof SyntaxError) return new ApiRequestError('The server sent an answer that could not be read. Please try again.', 0, 'BAD_RESPONSE');
  if (err instanceof TypeError) return new ApiRequestError('Could not reach the server. Check your connection and try again.', 0, 'NETWORK');
  return err;
}

async function request<T>(path: string, init?: RequestInit & { signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
  // Every call has a ceiling so a hung upstream can never leave the UI stuck in "loading".
  const timeout = AbortSignal.timeout(init?.timeoutMs ?? 30_000);
  const signal = init?.signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([init.signal, timeout]) : (init?.signal ?? timeout);
  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      ...init,
      signal,
      headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers },
    });
  } catch (err) {
    throw readableError(err, timeout.aborted, init?.signal);
  }
  if (!res.ok) {
    let body: Partial<ApiError> = {};
    try {
      body = (await res.json()) as ApiError;
    } catch {
      /* non-JSON error */
    }
    throw new ApiRequestError(typeof body.error === 'string' ? body.error : `The server had a problem (${res.status}). Please try again.`, res.status, body.code ?? 'HTTP_ERROR');
  }
  try {
    const body = (await res.json()) as T;
    if (res.headers?.get('X-Vehicle-Data') === 'snapshot' && typeof body === 'object' && body !== null) snapshotAnswers.add(body);
    return body;
  } catch (err) {
    throw readableError(err, timeout.aborted, init?.signal);
  }
}

/**
 * POST that accepts either a plain JSON answer or an NDJSON stream (`{type:'candidate'}` lines, then `{type:'done'}`).
 * Streamed lines go to `onLine` as they arrive; the `done` payload is returned. Older servers answer plain JSON.
 */
async function requestStreamed<T>(
  path: string,
  init: RequestInit & { signal?: AbortSignal; timeoutMs?: number },
  onLine: (line: { type: string; [k: string]: unknown }) => void,
): Promise<T> {
  const timeout = AbortSignal.timeout(init.timeoutMs ?? 30_000);
  const signal = init.signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([init.signal, timeout]) : (init.signal ?? timeout);
  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      ...init,
      signal,
      headers: { Accept: 'application/x-ndjson, application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    });
  } catch (err) {
    throw readableError(err, timeout.aborted, init.signal);
  }
  if (!res.ok) {
    let body: Partial<ApiError> = {};
    try {
      body = (await res.json()) as ApiError;
    } catch {
      /* non-JSON error */
    }
    throw new ApiRequestError(typeof body.error === 'string' ? body.error : `The server had a problem (${res.status}). Please try again.`, res.status, body.code ?? 'HTTP_ERROR');
  }
  const type = res.headers?.get?.('content-type') ?? '';
  const reader = /ndjson/i.test(type) ? res.body?.getReader?.() : undefined;
  try {
    if (!reader) {
      // Plain JSON (no candidate was streamed, an older server, or a runtime without readable bodies).
      if (/ndjson/i.test(type)) return parseNdjson<T>(await res.text(), onLine);
      return (await res.json()) as T;
    }
    const decoder = new TextDecoder();
    let buf = '';
    let done: T | undefined;
    const handle = (raw: string) => {
      const text = raw.trim();
      if (!text) return;
      const line = JSON.parse(text) as { type: string; [k: string]: unknown };
      if (line.type === 'done') done = line.response as T;
      else if (line.type === 'error') {
        throw new ApiRequestError(String(line.error ?? 'Route planning failed.'), Number(line.status) || 502, String(line.code ?? 'UPSTREAM_FAILED'));
      } else onLine(line);
    };
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        handle(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    try {
      handle(buf + decoder.decode());
    } catch (err) {
      // A line cut off mid-JSON means the connection dropped; anything else (an error line) is real.
      if (!(err instanceof SyntaxError) || done !== undefined) throw err;
    }
    if (done === undefined) throw new ApiRequestError('The connection dropped before the routes finished loading. Please try again.', 0, 'STREAM_INCOMPLETE');
    return done;
  } catch (err) {
    throw readableError(err, timeout.aborted, init.signal);
  }
}

function parseNdjson<T>(text: string, onLine: (line: { type: string; [k: string]: unknown }) => void): T {
  let done: T | undefined;
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    const line = JSON.parse(raw) as { type: string; [k: string]: unknown };
    if (line.type === 'done') done = line.response as T;
    else if (line.type === 'error') {
      throw new ApiRequestError(String(line.error ?? 'Route planning failed.'), Number(line.status) || 502, String(line.code ?? 'UPSTREAM_FAILED'));
    } else onLine(line);
  }
  if (done === undefined) throw new ApiRequestError('The connection dropped before the routes finished loading. Please try again.', 0, 'STREAM_INCOMPLETE');
  return done;
}

const qs = (params: Record<string, string | number | undefined>) =>
  new URLSearchParams(
    Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => [k, String(v)]),
  ).toString();

export const api = {
  health: (signal?: AbortSignal) => request<HealthResponse>('/api/health', { signal }),

  // Vehicles
  years: (signal?: AbortSignal) => request<number[]>('/api/vehicles/years', { signal }),
  makes: (year: number, signal?: AbortSignal) => request<string[]>(`/api/vehicles/makes?${qs({ year })}`, { signal }),
  models: (year: number, make: string, signal?: AbortSignal) =>
    request<string[]>(`/api/vehicles/models?${qs({ year, make })}`, { signal }),
  options: (year: number, make: string, model: string, signal?: AbortSignal) =>
    request<VehicleOption[]>(`/api/vehicles/options?${qs({ year, make, model })}`, { signal }),
  /** `year`, when known, lets the API answer from its catalog snapshot if fueleconomy.gov is down. */
  vehicle: (id: number, signal?: AbortSignal, year?: number) =>
    request<EpaVehicleRecord>(`/api/vehicles/${id}${year !== undefined ? `?${qs({ year })}` : ''}`, { signal }),
  decodeVin: (vin: string, signal?: AbortSignal) =>
    request<VinDecodeResult>(`/api/vehicles/vin/${encodeURIComponent(vin)}`, { signal }),

  // Routing (negotiates compact polyline6 + delta-elevation wire encoding via `?compact=1`, ~93-97% smaller gzip.
  // Uses the query param instead of a custom header so cross-origin CORS preflights only need Content-Type + Accept
  // and stay compatible with older Worker deploys and cached 24h Access-Control-Max-Age preflights.)
  // `onCandidate` asks for a streamed answer (`?stream=1`): each route is handed over as soon as the server has it
  // (provisional: label/order may still change), then the final response resolves the promise.
  routes: async (
    body: RouteRequest,
    signal?: AbortSignal,
    opts?: { fresh?: boolean; enrich?: 'none'; onCandidate?: (c: RouteCandidate) => void },
  ): Promise<RouteResponse> => {
    const onCandidate = opts?.onCandidate;
    const query = qs({ fresh: opts?.fresh ? 1 : undefined, enrich: opts?.enrich, compact: 1, stream: onCandidate ? 1 : undefined });
    const path = `/api/routes${query ? `?${query}` : ''}`;
    const init = { method: 'POST', body: JSON.stringify(body), signal, timeoutMs: 60_000 };
    const raw = onCandidate
      ? await requestStreamed<WireRouteResponse>(path, init, (line) => {
          if (line.type === 'candidate' && line.candidate) onCandidate(expandRouteCandidate(line.candidate as WireRouteCandidate));
        })
      : await request<WireRouteResponse>(path, init);
    return expandRouteResponse(raw);
  },
  /** Phase 2 enrichment: adds elevation, OSM traffic controls & signal estimates to already-routed candidates. */
  enrichRoutes: async (
    body: { candidates: RouteCandidate[]; departAt?: string; skipElevation?: boolean },
    signal?: AbortSignal,
  ): Promise<RouteResponse> => {
    const raw = await request<WireRouteResponse>('/api/routes/enrich?compact=1', {
      method: 'POST',
      body: JSON.stringify({
        ...body,
        candidates: body.candidates.map(compactRouteCandidate),
      }),
      signal,
      timeoutMs: 25_000,
    });
    return expandRouteResponse(raw);
  },
  geocode: (q: string, near?: LatLng, signal?: AbortSignal) =>
    request<GeocodeResult[]>(`/api/geocode/search?${qs({ q, lat: near?.lat, lng: near?.lng })}`, { signal }),
  reverseGeocode: (p: LatLng, signal?: AbortSignal) =>
    request<ReverseGeocodeResult>(`/api/geocode/reverse?${qs({ lat: p.lat, lng: p.lng })}`, { signal }),
  timeZone: (p: LatLng, signal?: AbortSignal) =>
    request<TimeZoneResult>(`/api/geocode/timezone?${qs({ lat: p.lat, lng: p.lng })}`, { signal }),
  tileUrl: (layer: TileLayer) => `${API_BASE}/api/tiles/${layer}/{z}/{x}/{y}.png`,

  // Spirited drives: several routing calls plus elevation, so it gets the longer timeout.
  discoverDrives: async (
    body: DriveDiscoveryRequest,
    signal?: AbortSignal,
    opts?: { priority?: 'foreground' | 'background' },
  ): Promise<DriveDiscoveryResponse> => {
    const query = qs({ compact: 1, priority: opts?.priority === 'background' ? 'background' : undefined });
    const raw = await request<WireDriveDiscoveryResponse>(`/api/drives/discover?${query}`, {
      method: 'POST',
      // Owner tuning, the fuel-log correction and the VIN are not sent with this request.
      body: JSON.stringify({ ...body, vehicle: body.vehicle && vehicleForRequest(body.vehicle) }),
      signal,
      timeoutMs: 60_000,
    });
    return expandDriveDiscoveryResponse(raw);
  },

  /** Live traffic, incidents and the hourly busyness model for the drives shown (spirited-drive risk score). */
  driveConditions: (body: DriveConditionsRequest, signal?: AbortSignal): Promise<DriveConditionsResponse> =>
    request<DriveConditionsResponse>('/api/drives/conditions', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
      timeoutMs: 45_000,
    }),
};

let healthRequest: Promise<HealthResponse> | undefined;

/**
 * One shared /api/health request for the whole app (the header chip and the map's tile provider both need it at
 * startup). Concurrent and later callers reuse the same promise; a failure is not kept, so the next call retries.
 * It takes no AbortSignal: it is shared, so one caller unmounting must not cancel it for the others.
 */
export function getHealth(): Promise<HealthResponse> {
  if (!healthRequest) {
    const p = api.health().catch((err: unknown) => {
      if (healthRequest === p) healthRequest = undefined;
      throw err;
    });
    healthRequest = p;
  }
  return healthRequest;
}

/** Test helper: forget the memoized health request. */
export function resetHealthCache(): void {
  healthRequest = undefined;
}
