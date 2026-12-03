/** Thin, cached wrappers over the geocoding endpoints (WORKSTREAM B). */
import { api } from '../../api/client';
import type { GeocodeResult, ReverseGeocodeResult } from '../../shared/api';
import type { LatLng } from '../../shared/types';

const searchCache = new Map<string, GeocodeResult[]>();
const reverseCache = new Map<string, ReverseGeocodeResult>();

export async function searchAddresses(q: string, near: LatLng | undefined, signal?: AbortSignal): Promise<GeocodeResult[]> {
  const key = `${q.trim().toLowerCase()}|${near ? `${near.lat.toFixed(1)},${near.lng.toFixed(1)}` : ''}`;
  const hit = searchCache.get(key);
  if (hit) return hit;
  const results = await api.geocode(q.trim(), near, signal);
  if (searchCache.size > 200) searchCache.clear();
  searchCache.set(key, results);
  return results;
}

export async function reverseGeocode(p: LatLng, signal?: AbortSignal): Promise<ReverseGeocodeResult> {
  const key = `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
  const hit = reverseCache.get(key);
  if (hit) return hit;
  const result = await api.reverseGeocode(p, signal);
  if (reverseCache.size > 500) reverseCache.clear();
  reverseCache.set(key, result);
  return result;
}
