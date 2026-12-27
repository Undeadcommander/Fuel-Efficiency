/** The last places picked from a search, so that they are there without waiting for one. Only in this browser. */
import type { GeocodeResult } from '../../shared/api';

const KEY = 'throttle-coach.recent-places.v1';
const MAX = 8;
/** Beside search results only a few, so that those stay in view. */
const MAX_MATCHES = 3;

const isPlace = (p: unknown): p is GeocodeResult => {
  const o = p as Partial<GeocodeResult> | null;
  return typeof o === 'object' && o !== null && typeof o.id === 'string' && typeof o.label === 'string' && typeof o.kind === 'string' && Number.isFinite(o.lat) && Number.isFinite(o.lng);
};
const samePlace = (a: GeocodeResult, b: GeocodeResult) => a.id === b.id || (a.label === b.label && Math.abs(a.lat - b.lat) < 0.001 && Math.abs(a.lng - b.lng) < 0.001);

export function recentPlaces(): GeocodeResult[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter(isPlace).slice(0, MAX) : [];
  } catch {
    return [];
  }
}

export function rememberPlace({ id, label, kind, lat, lng }: GeocodeResult): void {
  const place = { id, label, kind, lat, lng };
  try {
    window.localStorage.setItem(KEY, JSON.stringify([place, ...recentPlaces().filter((p) => !samePlace(p, place))].slice(0, MAX)));
  } catch {
    // Storage blocked: searches just take their time.
  }
}

export function clearRecentPlaces(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // Storage blocked: there are none.
  }
}

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Those with a word that begins with each word typed; all of them for an empty field. */
export function matchingRecentPlaces(typed: string): GeocodeResult[] {
  const wanted = words(typed);
  if (!wanted.length) return typed.trim() ? [] : recentPlaces();
  return recentPlaces()
    .filter((p) => {
      const has = words(p.label);
      return wanted.every((w) => has.some((h) => h.startsWith(w)));
    })
    .slice(0, MAX_MATCHES);
}

/** Search results below the recent places already on screen, each place once. */
export const withRecentPlaces = (recent: GeocodeResult[], found: GeocodeResult[]) => [...recent, ...found.filter((f) => !recent.some((p) => samePlace(p, f)))];
