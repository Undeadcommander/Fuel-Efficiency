import L from 'leaflet';
import { isMapKey } from './motion';
import { travel } from './travel';

/** At the latest after this long, tiles or not, ms; and for how long it fades. */
const DISSOLVE_WAIT_MS = 700;
const DISSOLVE_MS = 280;
/** This long into the fade the new view is what one sees, ms. */
const FAINT_MS = 170;
/** After `pointerup` Safari still sends `touchend`. Leaflet must see that one too, or it takes the touch for a long press
 *  and blocks the next tap. */
const TOUCH_END_MS = 60;
/** Moved less than this, it is a click and not a drag, px. */
const CLICK_PX = 4;
/** Takes the picture away; one that is under a finger is unseen already and goes when the finger does. */
let endDissolve: (() => void) | undefined;

export const dissolving = () => endDissolve !== undefined;
/** The map moves on: what it left must not cover that. */
export const cutDissolve = () => endDissolve?.();

/** Keeps the click of the touch that is on now from the map. */
function ignoreClick(box: HTMLElement): void {
  const done = new AbortController();
  const how = { capture: true, signal: done.signal };
  box.addEventListener('click', (e) => {
    if (e.detail === 0) return; // from the keyboard
    e.stopImmediatePropagation();
    e.preventDefault();
    done.abort();
  }, how);
  box.addEventListener('pointerdown', () => done.abort(), how); // the next touch; that one was a drag
}

/**
 * Another place or scale, too far to zoom to. Zooming through several levels there is a blur of tiles up to eight times too big, or
 * a sharp patch in one. Instead a picture of the map as it is stays on top until the new view has its tiles, and fades.
 * `still`: zoom in for all to see, around this point of the view (px), and only then fade (`travel.ts`).
 */
export function dissolveTo(map: L.Map, center: L.LatLng, zoom: number, still?: L.Point): void {
  endDissolve?.();
  const box = map.getContainer();
  const pane = map.getPane('mapPane')!;
  const old = L.DomUtil.create('div', 'rm-dissolve');
  old.setAttribute('aria-hidden', 'true');
  const copy = pane.cloneNode(true) as HTMLElement;
  // What is drawn on a canvas is not part of its copy.
  const drawn = pane.querySelectorAll('canvas');
  copy.querySelectorAll('canvas').forEach((c, i) => drawn[i].width && drawn[i].height && c.getContext('2d')?.drawImage(drawn[i], 0, 0));
  for (const el of copy.querySelectorAll('[id]')) el.removeAttribute('id');
  copy.inert = true; // not `old` itself: touches would go through it
  old.append(copy);
  box.append(old);
  const trip = still && travel(map, old, copy, center, zoom, still);
  map.setView(center, zoom, { animate: false });

  let frame = 0;
  let faint = 0;
  let gone = 0;
  /** Stopped by a drag or a pinch, and unseen; it is only still there for the fingers that began on it. */
  let held = false;
  let there = !trip;
  let left = !trip;
  /** What is down on the picture, and where. */
  const down = new Map<number | undefined, { x: number; y: number; pin?: L.Marker }>();
  /** Until then the rest of the last touch may still come. */
  let liftedAt = -TOUCH_END_MS;
  const listening = new AbortController();
  const on = (el: EventTarget, type: string, then: (e: PointerEvent) => void) =>
    el.addEventListener(type, then as (e: Event) => void, { capture: true, signal: listening.signal });

  /** The map shows now. Where it has no tile yet, or one failed, what was drawn stays behind. */
  const leave = () => {
    if (left) return;
    left = true;
    trip!.leave();
  };
  const end = () => {
    leave();
    cancelAnimationFrame(frame);
    window.clearTimeout(faint);
    window.clearTimeout(gone);
    listening.abort();
    old.remove();
    map.off('unload', unload);
    if (trip) map.off('move resize', trip.follow);
    if (endDissolve === cut) endDissolve = undefined;
  };
  const unload = () => {
    left = true;
    end();
  };
  /** On the way: that is where the map is from now on, for what the user does next to go on from there. */
  const halt = () => {
    if (there) return;
    there = left = true;
    map.off('move resize', trip!.follow);
    trip!.stop();
  };
  const cut = () => {
    if (held) return;
    halt();
    end();
  };
  const grab = () => {
    halt();
    if (held) return;
    leave();
    held = true;
    cancelAnimationFrame(frame);
    window.clearTimeout(faint);
    for (const a of old.getAnimations?.() ?? []) a.cancel();
    old.style.opacity = '0'; // not removed before the fingers are gone: the rest of their touches comes here
  };
  const findPin = (x: number, y: number): L.Marker | undefined => {
    const icons = [...old.querySelectorAll<HTMLElement>('.leaflet-marker-icon')];
    const markers: L.Marker[] = [];
    map.eachLayer((l) => {
      if (l instanceof L.Marker && l.getElement()) markers.push(l);
    });
    for (let i = 0; i < icons.length; i++) {
      const r = icons[i].getBoundingClientRect();
      if (r.width && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        const m = markers[i];
        if (m?.dragging?.enabled()) return m;
      }
    }
  };
  const handoffPin = (marker: L.Marker, from: { x: number; y: number }, move: PointerEvent) => {
    const mapDrag = (map.dragging as unknown as { _draggable?: { finishDrag?: (noInertia?: boolean) => void } })?._draggable;
    mapDrag?.finishDrag?.(true);
    const md = (marker.dragging as unknown as {
      _draggable?: { _onDown: (e: Event) => void; _onMove: (e: Event) => void; _startPos?: L.Point };
    })?._draggable;
    if (!md) return;
    const r = box.getBoundingClientRect();
    const touch = move.pointerType === 'touch';
    const target = marker.getElement();
    const downEv = (touch
      ? { type: 'touchstart', touches: [{ clientX: from.x, clientY: from.y }], target, preventDefault() {} }
      : { type: 'mousedown', clientX: from.x, clientY: from.y, which: 1, button: 0, target, preventDefault() {} }) as unknown as Event;
    const moveEv = (touch
      ? { type: 'touchmove', touches: [{ clientX: move.clientX, clientY: move.clientY }], target, preventDefault() {} }
      : { type: 'mousemove', clientX: move.clientX, clientY: move.clientY, which: 1, button: 0, target, preventDefault() {} }) as unknown as Event;
    md._onDown(downEv);
    md._startPos = map.containerPointToLayerPoint(L.point(from.x - r.left, from.y - r.top));
    md._onMove(moveEv);
  };
  // While the picture is what one sees it takes the touches, so that no pin or road hidden under it gets one. A tap was
  // meant for what was seen, which is another place by now: it picks nothing, and on the way it changes nothing either. A
  // drag or a second finger takes over, and the map goes on with those from what was seen (it listens around the picture).
  on(box, 'pointerdown', (e) => {
    if (!(e.target instanceof Node && old.contains(e.target))) return void (halt(), end()); // a button, or the new view
    window.clearTimeout(gone);
    const primary = !e.shiftKey && (e.pointerType === 'touch' || e.button === 0);
    const pin = !there && !down.size && primary ? findPin(e.clientX, e.clientY) : undefined;
    down.set(e.pointerId, { x: e.clientX, y: e.clientY, pin });
    ignoreClick(box);
    if (there || down.size > 1) grab(); // before the map notes where a pinch begins
  });
  on(window, 'pointermove', (e) => {
    const from = down.get(e.pointerId);
    if (!from || Math.hypot(e.clientX - from.x, e.clientY - from.y) <= CLICK_PX) return;
    const wasHeld = held;
    grab(); // before the map hears of it
    if (!wasHeld && from.pin && down.size === 1) handoffPin(from.pin, from, e);
  });
  const up = (e: PointerEvent) => {
    if (!down.delete(e.pointerId) || down.size) return;
    liftedAt = performance.now();
    if (held) gone = window.setTimeout(end, TOUCH_END_MS);
  };
  on(window, 'pointerup', up);
  on(window, 'pointercancel', up);
  on(box, 'wheel', cut); // before the map zooms with it
  on(box, 'keydown', (e) => isMapKey(e as unknown as KeyboardEvent) && cut());
  // A second click on the place just picked would zoom the map under the picture.
  on(box, 'dblclick', (e) => {
    if (e.target instanceof Node && old.contains(e.target)) e.stopImmediatePropagation();
  });
  endDissolve = cut;
  map.on('unload', unload);
  if (trip) map.on('move resize', trip.follow);
  const loading = () => {
    let any = false;
    map.eachLayer((l) => (any ||= l instanceof L.GridLayer && l.isLoading()));
    return any;
  };
  let begun = performance.now();
  let ready = 0;
  const wait = (now: number) => {
    if (!there) {
      if (trip!.step(now)) {
        [there, begun] = [true, now];
        old.style.pointerEvents = 'none'; // it shows what the map under it is by now
      }
      frame = requestAnimationFrame(wait);
      return;
    }
    // Not from under a finger: the rest of its touch comes here.
    if (!ready && !down.size && performance.now() - liftedAt > TOUCH_END_MS && (!loading() || now - begun > DISSOLVE_WAIT_MS)) ready = now;
    // Leaflet fades its tiles in for a moment, too.
    if (!ready || now - ready < 180) {
      frame = requestAnimationFrame(wait);
      return;
    }
    leave();
    if (typeof old.animate !== 'function') return end();
    faint = window.setTimeout(() => (old.style.pointerEvents = 'none'), FAINT_MS);
    const fade = old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: DISSOLVE_MS, easing: 'ease-in-out', fill: 'forwards' });
    fade.finished.then(end, () => undefined); // cut short: by a finger, or gone already
  };
  frame = requestAnimationFrame(wait);
}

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
    if (press || button || performance.now() > until) return unguard();
    ignoreClick(box);
    press = e;
  });
  on(window, 'pointermove', (e) => {
    if (press && e.pointerId === press.pointerId && Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > CLICK_PX) unguard();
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
