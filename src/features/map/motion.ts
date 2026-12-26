import type L from 'leaflet';

/** Not part of the first download: it comes right after, long before the map has anywhere to go. */
let later: typeof import('./dissolve') | undefined;
let retry: typeof import('./retryTile') | undefined;
export const motionLoaded = Promise.all([
  import('./dissolve').then((m) => void (later = m), () => undefined),
  import('./retryTile').then((m) => void (retry = m), () => undefined),
]);

export const dissolving = () => later?.dissolving() ?? false;
export const cutDissolve = () => later?.cutDissolve();
export function dissolveTo(map: L.Map, center: L.LatLng, zoom: number, still?: L.Point): void {
  if (later) later.dissolveTo(map, center, zoom, still);
  else map.setView(center, zoom, { animate: false });
}
export function onTileError(e: L.TileErrorEvent): void {
  if (retry) return retry.retryTile(e);
  void import('./retryTile').then((m) => {
    retry = m;
    m.retryTile(e);
  }, () => undefined);
}

/** Keys Leaflet's own keyboard handler acts on (modified keys and Escape/Shift do not stop a glide). */
export const isMapKey = (e: KeyboardEvent) =>
  !e.ctrlKey && !e.metaKey && !e.altKey && /^(Arrow(Up|Down|Left|Right)|[+\-=_])$/.test(e.key);

let guard: AbortController | undefined;
/** The map stops for something else, or has another way to go. */
export const unguard = () => guard?.abort();
/**
 * While the map glides for `ms` to a point the user placed, a click picks nothing, as in `dissolveTo` (the glide itself goes
 * on: Leaflet stops one only for a drag). Once the user takes over (a drag, a pinch, the wheel, a key, a button) clicks count again.
 */
export function guardGlide(map: L.Map, ms: number): void {
  unguard();
  guard = new AbortController();
  const { signal } = guard;
  const box = map.getContainer();
  const until = performance.now() + ms;
  let press: PointerEvent | undefined;
  let clicked = 0;
  const on = (el: EventTarget, type: string, then: (e: PointerEvent) => void) =>
    el.addEventListener(type, then as (e: Event) => void, { capture: true, signal });
  on(box, 'pointerdown', (e) => {
    const button = e.target instanceof Element && e.target.closest('.leaflet-control');
    if (press || button || !later || performance.now() > until) return unguard();
    later.ignoreClick(box);
    press = e;
  });
  on(window, 'pointermove', (e) => {
    if (press && e.pointerId === press.pointerId && Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > later!.CLICK_PX) unguard();
  });
  on(window, 'pointerup', (e) => {
    if (e.pointerId !== press?.pointerId) return;
    press = undefined;
    clicked = performance.now();
  });
  on(window, 'pointercancel', unguard);
  on(box, 'wheel', unguard);
  on(box, 'keydown', (e) => isMapKey(e as unknown as KeyboardEvent) && unguard());
  on(box, 'dblclick', (e) => performance.now() - clicked < 500 && e.stopImmediatePropagation());
  map.once('unload', unguard);
}
