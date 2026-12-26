import type L from 'leaflet';

/** Not part of the first download: it comes right after, long before the map has anywhere to go. */
let later: typeof import('./dissolve') | undefined;
const loadRetry = () => import('./retryTile');
export const motionLoaded = Promise.all([
  import('./dissolve').then((m) => void (later = m), () => undefined),
  loadRetry().catch(() => undefined),
]);

export const dissolving = () => later?.dissolving() ?? false;
export const cutDissolve = () => later?.cutDissolve();
export function dissolveTo(map: L.Map, center: L.LatLng, zoom: number, still?: L.Point): void {
  if (later) later.dissolveTo(map, center, zoom, still);
  else map.setView(center, zoom, { animate: false });
}
export const onTileError = (e: L.TileErrorEvent) => void loadRetry().then((m) => m.retryTile(e), () => undefined);

/** Keys Leaflet's own keyboard handler acts on (modified keys and Escape/Shift do not stop a glide). */
export const isMapKey = (e: KeyboardEvent) =>
  !e.ctrlKey && !e.metaKey && !e.altKey && /^(Arrow(Up|Down|Left|Right)|[+\-=_])$/.test(e.key);

/** For a glide to a point the user placed; see `dissolve.ts`. */
export const guardGlide = (map: L.Map, ms: number) => later?.guardGlide(map, ms);
export const unguard = () => later?.unguard();
