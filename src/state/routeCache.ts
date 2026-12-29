/**
 * Short-lived browser-local session cache for route responses
 * (same user only, compliant with TomTom §11.4).
 */
import type { RouteResponse } from '../shared/types';
import type { RequestSignature } from './store';

const SESSION_CACHE_TTL_MS = 60_000;
const SESSION_CACHE_MAX = 12;
const sessionRouteCache = new Map<string, { response: RouteResponse; expires: number; fetchedFor: RequestSignature }>();

/** Test hook: clear browser-local session route cache between isolated test cases. */
export function clearSessionRouteCache(): void {
  sessionRouteCache.clear();
}

export function sessionCacheKey(inputsKey: string, sig: RequestSignature, vehicleId: string): string {
  return `${inputsKey}|${sig.avoidHighways ? 1 : 0}|${sig.avoidTolls ? 1 : 0}|${sig.thrill}|${vehicleId}`;
}

export function getSessionCached(key: string): { response: RouteResponse; fetchedFor: RequestSignature } | undefined {
  const hit = sessionRouteCache.get(key);
  if (!hit) return undefined;
  if (hit.expires < Date.now()) {
    sessionRouteCache.delete(key);
    return undefined;
  }
  return { response: hit.response, fetchedFor: hit.fetchedFor };
}

export function setSessionCached(key: string, response: RouteResponse, fetchedFor: RequestSignature, ttlMs = SESSION_CACHE_TTL_MS): void {
  sessionRouteCache.delete(key);
  sessionRouteCache.set(key, { response, expires: Date.now() + ttlMs, fetchedFor });
  while (sessionRouteCache.size > SESSION_CACHE_MAX) {
    const oldest = sessionRouteCache.keys().next().value;
    if (oldest === undefined) break;
    sessionRouteCache.delete(oldest);
  }
}
