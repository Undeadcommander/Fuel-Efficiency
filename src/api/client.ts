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
  expandRouteResponse,
  type WireDriveDiscoveryResponse,
  type WireRouteResponse,
} from '../shared/compactRoute';
import type {
  DriveDiscoveryRequest,
  DriveDiscoveryResponse,
  EpaVehicleRecord,
  LatLng,
  RouteCandidate,
  RouteRequest,
  RouteResponse,
} from '../shared/types';

/** API origin. Empty in dev/same-origin; set VITE_API_BASE for the GitHub Pages build (Cloudflare Worker URL). */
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
    if (timeout.aborted && !init?.signal?.aborted) throw new ApiRequestError('The server took too long to answer. Please try again.', 0, 'TIMEOUT');
    throw err;
  }
  if (!res.ok) {
    let body: Partial<ApiError> = {};
    try {
      body = (await res.json()) as ApiError;
    } catch {
      /* non-JSON error */
    }
    throw new ApiRequestError(body.error ?? `Request failed (${res.status})`, res.status, body.code ?? 'HTTP_ERROR');
  }
  try {
    return (await res.json()) as T;
  } catch (err) {
    if (timeout.aborted && !init?.signal?.aborted) throw new ApiRequestError('The server took too long to answer. Please try again.', 0, 'TIMEOUT');
    throw err;
  }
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
  vehicle: (id: number, signal?: AbortSignal) => request<EpaVehicleRecord>(`/api/vehicles/${id}`, { signal }),
  decodeVin: (vin: string, signal?: AbortSignal) =>
    request<VinDecodeResult>(`/api/vehicles/vin/${encodeURIComponent(vin)}`, { signal }),

  // Routing (negotiates compact polyline6 + delta-elevation wire encoding via `?compact=1`, ~93-97% smaller gzip.
  // Uses the query param instead of a custom header so cross-origin CORS preflights only need Content-Type + Accept
  // and stay compatible with older Worker deploys and cached 24h Access-Control-Max-Age preflights.)
  routes: async (
    body: RouteRequest,
    signal?: AbortSignal,
    opts?: { fresh?: boolean; enrich?: 'none' },
  ): Promise<RouteResponse> => {
    const query = qs({ fresh: opts?.fresh ? 1 : undefined, enrich: opts?.enrich, compact: 1 });
    const raw = await request<WireRouteResponse>(`/api/routes${query ? `?${query}` : ''}`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
      timeoutMs: 60_000,
    });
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
      body: JSON.stringify(body),
      signal,
      timeoutMs: 60_000,
    });
    return expandDriveDiscoveryResponse(raw);
  },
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
