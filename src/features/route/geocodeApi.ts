/** Thin, cached wrappers over the geocoding endpoints (WORKSTREAM B). */
import { api } from '../../api/client';
import type { GeocodeResult, ReverseGeocodeResult } from '../../shared/api';
import type { LatLng } from '../../shared/types';

const MAX_SEARCH_CACHE = 200;
const MAX_REVERSE_CACHE = 500;
const searchCache = new Map<string, GeocodeResult[]>();
const reverseCache = new Map<string, ReverseGeocodeResult>();

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export async function searchAddresses(q: string, near: LatLng | undefined, signal?: AbortSignal): Promise<GeocodeResult[]> {
  const key = `${q.trim().toLowerCase()}|${near ? `${near.lat.toFixed(1)},${near.lng.toFixed(1)}` : ''}`;
  const hit = lruGet(searchCache, key);
  if (hit) return hit;
  const results = await api.geocode(q.trim(), near, signal);
  lruSet(searchCache, key, results, MAX_SEARCH_CACHE);
  return results;
}

export async function reverseGeocode(p: LatLng, signal?: AbortSignal): Promise<ReverseGeocodeResult> {
  const key = `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
  const hit = lruGet(reverseCache, key);
  if (hit) return hit;
  const result = await api.reverseGeocode(p, signal);
  lruSet(reverseCache, key, result, MAX_REVERSE_CACHE);
  return result;
}
