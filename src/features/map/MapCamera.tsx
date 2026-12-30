/**
 * RouteMap camera: FitView, glideTo, and glideToBounds (moved last out of RouteMap.tsx with function bodies unchanged).
 */
import L from 'leaflet';
import { useEffect, useMemo, useRef } from 'react';
import { useMap } from 'react-leaflet';
import type { LatLng, RouteCandidate, Waypoint } from '../../shared/types';
import { NARROW_QUERY } from '../../shell/useIsNarrow';
import { useAppStore } from '../../state/store';
import { boundsOf, type Bounds } from './geometry';
import { keptViewUsed } from './keptView';
import { shownMap, type MapView } from './mapDrawn';
import { prefersReducedMotion } from './mapEnv';
import {
  coveredShift,
  emptyView,
  fitPadding,
  glideEnd,
  pinDragged,
  pointsKey,
  settleIfStopped,
  toLL,
  topPad,
  US_CENTER,
  type Inset,
  type Movable,
} from './mapShared';
import { cutDissolve, dissolveTo, dissolving, guardGlide, isMapKey, unguard } from './motion';
import { panSteadily } from './steadyPan';

/** Quantize geographic extent to ~0.005 deg (~500 m) so re-sorting or refreshes with the same footprint do not refit. */
function quantizeExtentKey(b: Bounds | undefined): string {
  if (!b) return '';
  const q = (n: number) => Math.round(n / 0.005);
  return `${q(b.south)},${q(b.west)},${q(b.north)},${q(b.east)}`;
}

/** To new points, area or routes: one slow glide, whatever the distance. */
function glideToBounds(map: L.Map, bounds: L.LatLngBounds, { pad, inset, maxZoom, placed }: { pad: number; inset: Inset; maxZoom: number; placed?: boolean }): void {
  const size = map.getSize();
  if (prefersReducedMotion() || size.x <= 0 || size.y <= 0) return void map.fitBounds(bounds, { ...fitPadding(pad, inset), maxZoom, animate: false });
  const to = (map as Movable)._getBoundsCenterZoom(bounds, { ...fitPadding(pad, inset), maxZoom });
  glideTo(map, to.center, to.zoom, { slow: true, placed });
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (2 - 2 * t) ** 3 / 2);
/** A little longer than the cards take to change places (TopBar.css). */
const GLIDE_MS = 900;
/** To new points, area or routes: slow enough to follow, never long enough to wait for. */
const PLACE_MS = { still: 800, perZoom: 130 };
const easeSine = (t: number) => (1 - Math.cos(Math.PI * t)) / 2;
/** Up to this much smaller than it could be, what comes into view is only moved: panning is calmer than zooming too. */
const SAME_ZOOM = 0.75;

/** On a phone: from this change of zoom on, or this many screens away, the map dissolves instead of moving. */
const FAR_ZOOM = 1;
const FAR_SCREENS = 1.2;

/**
 * Moves the map in one even motion, with an equally soft start and end. A change of zoom happens around the one point that
 * stays where it is, so the map never swoops out and back in as `flyTo` does.
 * `placed`: to a point the user just picked, which is worth following on a phone too.
 */
function glideTo(map: L.Map, center: L.LatLng, zoom: number, { slow = false, placed = false }: { slow?: boolean; placed?: boolean } = {}): void {
  const m = map as Movable;
  const size = m.getSize();
  if (prefersReducedMotion() || size.x <= 0 || size.y <= 0) {
    m.setView(center, zoom, { animate: false });
    return;
  }
  unguard();
  cutDissolve(); // it goes on from where that is
  m._stop();
  if (m._animatingZoom) m._onZoomTransitionEnd();
  const z0 = m.getZoom();
  const from = m.getCenter();
  const a = m.project(from, z0);
  const b = m.project(center, z0);
  const zooms = Math.abs(zoom - z0) > 0.01;
  glideEnd.delete(m);
  if (!zooms && a.distanceTo(b) < 2) return;
  const far = Math.abs(zoom - z0) >= FAR_ZOOM || a.distanceTo(b) > FAR_SCREENS * Math.max(size.x, size.y);
  const beyond = a.distanceTo(b) > 3 * Math.max(size.x, size.y) && Math.abs(zoom - z0) < 3;
  // Zooming in, around the one point that stays where it is.
  if (placed && (beyond || zoom - z0 > SAME_ZOOM)) {
    const still = b.subtract(a).divideBy(1 - 2 ** (z0 - zoom)).add(size.divideBy(2));
    const onScreen = L.bounds([0, 0], size).contains(still);
    // An address that is off the screen has no such point: there would be no tiles on the way.
    if (beyond || !onScreen || zoom - z0 >= FAR_ZOOM) return dissolveTo(m, center, zoom, beyond || !onScreen ? undefined : still);
  }
  if (!placed && far && window.matchMedia?.(NARROW_QUERY).matches) return dissolveTo(m, center, zoom);
  // Too far to follow with the eye.
  if (beyond) {
    m.flyTo(center, zoom, { duration: slow ? 1.8 : 1.4 });
    glideEnd.set(m, performance.now() + (slow ? 1800 : 1400));
    settleIfStopped(m);
    return;
  }
  const ms = slow ? PLACE_MS.still + PLACE_MS.perZoom * Math.abs(zoom - z0) : GLIDE_MS + 120 * Math.abs(zoom - z0);
  const ease = slow ? easeSine : easeInOut;
  glideEnd.set(m, performance.now() + ms);
  const full = 1 - 2 ** (z0 - zoom);
  const way = b.subtract(a);
  let begun = 0;
  let gone = L.point(0, 0);
  const frame = (now: number) => {
    begun ||= now;
    const t = Math.min(1, (now - begun) / ms);
    const k = ease(t);
    if (zooms) {
      const z = z0 + (zoom - z0) * k;
      if (t < 1) m._move(m.unproject(a.add(way.multiplyBy((1 - 2 ** (z0 - z)) / full)), z0), z, { flyTo: true });
      else m._move(center, zoom);
    } else {
      gone = gone.add(panSteadily(m, way.multiplyBy(k).subtract(gone)));
      m.fire('move');
    }
    if (t < 1) m._flyToFrame = L.Util.requestAnimFrame(frame);
    else m._moveEnd(zooms);
  };
  m._moveStart(zooms);
  // What comes into view loads now, not on arrival: no empty edges on the way. (Zooming in, all of it is in view already.)
  if (zoom - z0 < 0.01) {
    const at = m as unknown as { _zoom: number };
    at._zoom = zoom; // a layer works out what is in view from the map's zoom
    m.eachLayer((l) => {
      if (!(l instanceof L.GridLayer)) return;
      const g = l as L.GridLayer & { _update: (c: L.LatLng) => void; _setView: (c: L.LatLng, z: number, noPrune: boolean, noUpdate: boolean) => void };
      if (zooms) g._setView(center, zoom, true, false);
      else g._update(center); // `_setView` would also move the tiles there
    });
    at._zoom = z0;
    if (zooms) m._move(from, z0, { flyTo: true, pinch: true }); // back to the size and place they have now
  }
  m._flyToFrame = L.Util.requestAnimFrame(frame);
  if (zooms) settleIfStopped(m);
  if (placed) guardGlide(m, ms);
}

/** Whether all of `lb` is on screen and, on a map under floating cards, clear of them. */
function inView(map: L.Map, lb: L.LatLngBounds, inset: Inset): boolean {
  if (!map.getBounds().contains(lb)) return false;
  if (inset.top === undefined && !inset.right) return true;
  const size = map.getSize();
  const nw = map.latLngToContainerPoint(lb.getNorthWest());
  const se = map.latLngToContainerPoint(lb.getSouthEast());
  return nw.x >= inset.left && nw.y >= (inset.top ?? 0) && se.x <= size.x - inset.right && se.y <= size.y - inset.bottom;
}

/** What a person uses to change something, unlike a heading or a list they scroll. */
const CONTROLS = 'button, a, input, select, textarea, label, summary, [role=button], [role=option], [role=radio], [role=tab], [role=slider], [role=switch], [role=menuitem]';

/** Fits the view when the visible target extent changes; with only waypoints, moves only if one is off screen or the view is far wider than the points. */
export function FitView({
  startedEmpty,
  startedAt,
  routes,
  waypoints,
  guidePath,
  areaCorners: area,
  focus,
  inset,
  initialCenter,
  screen,
  backdrop,
  hold,
}: {
  /** The map was made with nothing to show. */
  startedEmpty: boolean;
  /** After a reload the map was made where the user had moved it. */
  startedAt?: MapView;
  routes: RouteCandidate[];
  waypoints: Waypoint[];
  guidePath?: LatLng[];
  /** Two opposite corners of the area to fit when there are no routes. */
  areaCorners?: LatLng[];
  /** The route the user just picked: fitted once per object, and again when the map changes size. */
  focus?: { id: string };
  inset: Inset;
  /** Where the map started when it had nothing to fit. */
  initialCenter?: LatLng;
  screen?: string;
  backdrop?: boolean;
  /** True while something else (the active cue) owns the view, so a resize must not refit. */
  hold: boolean;
}) {
  const map = useMap();
  // Leaving the step mid-animation used to throw "_leaflet_pos" from Leaflet's zoom-transition handler.
  // The map is removed before this component's own cleanup runs, so call the animation off as it goes (the late timer then no-ops).
  useEffect(() => {
    const m = map as L.Map & { _animatingZoom?: boolean };
    m.on('unload', () => {
      m._animatingZoom = false;
    });
  }, [map]);
  const routeBounds = useMemo(
    () => (routes.length || guidePath?.length ? boundsOf(routes, guidePath ?? []) : undefined),
    [routes, guidePath],
  );
  const mode: 'routes' | 'area' | 'waypoints' = routes.length || guidePath?.length ? 'routes' : area ? 'area' : 'waypoints';
  const fitKey =
    mode === 'routes'
      ? `r:${quantizeExtentKey(routeBounds)}`
      : mode === 'area'
        ? `a:${area!.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join('|')}`
        : pointsKey(waypoints);
  // What came while Leaflet was being set up (the user's location, usually) is still to be fitted.
  const prevFitKey = useRef(startedEmpty ? 'w:' : fitKey);
  const prevMode = useRef(startedEmpty ? 'waypoints' : mode);
  const prevCount = useRef(startedEmpty ? 0 : waypoints.length);
  // A panel or strip opening beside the map changes its size after the fit. Fit again then, unless the user has
  // moved the map since.
  const moved = useRef(Boolean(startedAt));
  /**
   * What comes back by itself after a reload (the plan, the drives, a newer location) leaves the map where the user had it.
   * `about`: what it showed then, until that is back. `acted`: the user has done something else than move the map.
   * `step`: only there; the plan changes its map while it comes back, but another step is where the user went.
   */
  const kept = useRef(startedAt && { about: startedAt.about === fitKey ? undefined : startedAt.about, acted: false, step: useAppStore.getState().step });
  const staysPut = () => {
    const k = kept.current;
    if (!k) return false;
    if (k.step !== useAppStore.getState().step) {
      kept.current = undefined;
      return false;
    }
    if (k.about === fitKey) k.about = undefined;
    else if (k.acted) {
      kept.current = undefined;
      return false;
    }
    moved.current = true;
    untouched.current = false;
    return true;
  };
  useEffect(() => {
    keptViewUsed();
    if (!kept.current) return;
    const el = map.getContainer();
    let down: [number, number] | undefined;
    const onAct = (e: Event) => {
      const at = e.target instanceof Element ? e.target : undefined;
      if (!kept.current || !at) return;
      const { clientX: x, clientY: y } = e as MouseEvent;
      if (e.type === 'pointerdown') down = [x, y];
      // In the map a click places a point or picks a road; its zoom buttons don't, nor does the click that ends a drag.
      const acted = el.contains(at)
        ? e.type === 'click' && !at.closest('.leaflet-control') && !(down && Math.hypot(x - down[0], y - down[1]) > 5)
        : e.type === 'input' || (e.type === 'keydown' ? (e as KeyboardEvent).key === 'Enter' : at.closest(CONTROLS) !== null);
      if (acted) kept.current.acted = true;
    };
    const types = ['pointerdown', 'click', 'input', 'keydown'] as const;
    for (const type of types) window.addEventListener(type, onAct, true);
    return () => types.forEach((type) => window.removeEventListener(type, onAct, true));
  }, [map]);
  const about = useRef(fitKey);
  about.current = kept.current?.about ?? fitKey;
  const refit = useRef<() => void>(() => {});
  const near = useRef(initialCenter);
  /** Nothing has been fitted yet: the map shows the country, or the surroundings of `near`. */
  const untouched = useRef(!startedAt && mode === 'waypoints' && !waypoints.length);
  /** The picked route still on screen, until the whole set changes. */
  const focused = useRef<string | undefined>(undefined);
  const focusBounds = () => {
    const r = routes.find((x) => x.id === focused.current);
    return r && boundsOf([r], []);
  };
  /** The map changed its size on the way to the points. */
  const resized = useRef(false);
  refit.current = () => {
    if (hold) return;
    if (resized.current) {
      resized.current = false;
      const b = mode === 'waypoints' && boundsOf([], waypoints);
      if (b && !inView(map, L.latLngBounds([b.south, b.west], [b.north, b.east]), inset)) return arrive.current(true);
    }
    if (moved.current) return;
    if (mode === 'waypoints') {
      // Nothing on the map yet: keep the country in the middle of the room there is.
      if (waypoints.length || inset.top === undefined || !untouched.current) return;
      const { center, zoom } = emptyView(near.current, inset);
      map.setView(center, zoom, { animate: !prefersReducedMotion() });
      return;
    }
    const b = mode === 'routes' ? (focusBounds() ?? routeBounds) : boundsOf([], area!);
    if (!b) return;
    const options = { ...fitPadding(28, inset), maxZoom: mode === 'routes' ? 15 : 14, animate: !prefersReducedMotion() };
    map.fitBounds(L.latLngBounds([b.south, b.west], [b.north, b.east]), options);
  };
  /** Refits after `ms`, or once the map has arrived where it is gliding to. */
  const refitIn = useRef((ms: number) => {
    let timer = 0;
    const wait = (left: number) => {
      timer = window.setTimeout(() => {
        const more = Math.max(dissolving() ? 100 : 0, (glideEnd.get(map) ?? 0) - performance.now());
        if (more > 0) wait(more + 50);
        else refit.current();
      }, left);
    };
    wait(ms);
    return () => window.clearTimeout(timer);
  });
  useEffect(() => {
    const mine = {
      view: () => ({ lat: map.getCenter().lat, lng: map.getCenter().lng, zoom: map.getZoom(), moved: moved.current, about: about.current }),
      show: ({ lat, lng, zoom, moved: byUser }: MapView) => {
        moved.current = byUser;
        map.setView([lat, lng], zoom, { animate: false });
      },
    };
    shownMap.current = mine;
    return () => {
      if (shownMap.current === mine) shownMap.current = undefined;
    };
  }, [map]);
  useEffect(() => {
    const el = map.getContainer();
    const onMoved = () => void (moved.current = true);
    const onStopped = () => {
      glideEnd.delete(map);
      onMoved();
    };
    let off = () => {};
    /** The user took over, or it goes somewhere else. (A click on the way does neither.) */
    const onOther = () => void (resized.current = false);
    const onResize = () => {
      off();
      if (dissolving() || (glideEnd.get(map) ?? 0) > performance.now()) resized.current = true;
      // After any running zoom animation (0.25 s), which would otherwise end on the old view.
      off = refitIn.current(300);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!isMapKey(e)) return;
      onStopped();
      onOther();
    };
    el.addEventListener('pointerdown', onMoved);
    el.addEventListener('wheel', onStopped, { passive: true });
    el.addEventListener('keydown', onKey);
    map.on('dragstart', onStopped);
    map.on('resize', onResize);
    map.on('dragstart zoomstart markerdragstart', onOther);
    return () => {
      off();
      el.removeEventListener('pointerdown', onMoved);
      el.removeEventListener('wheel', onStopped);
      el.removeEventListener('keydown', onKey);
      map.off('dragstart', onStopped);
      map.off('resize', onResize);
      map.off('dragstart zoomstart markerdragstart', onOther);
    };
  }, [map]);
  // Cards over the map folding or opening leave its size alone, but not the room between them.
  const cover = inset.top === undefined ? '' : `${inset.left},${inset.top},${inset.right},${inset.bottom}`;
  const lastCover = useRef(cover);
  const lastScreen = useRef(screen);
  const arriving = useRef(false);
  useEffect(() => {
    if (lastCover.current === cover) return;
    lastCover.current = cover;
    if (arriving.current || lastScreen.current !== screen) return; // see `arrive`
    return refitIn.current(600); // once they are in place
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Refit only on cover changes; screen is read only to defer to the screen-change effect.
  }, [cover]);
  /** Another screen shows the map now: what it has to show comes into view, unless it is already. */
  const arrive = useRef<(asked?: boolean) => void>(() => {});
  /** `asked`: with the recenter button, so to exactly there, however little that is. */
  arrive.current = (asked = false) => {
    if (backdrop && !asked) return;
    const show = (b: Bounds | undefined, pad: number, maxZoom: number) => {
      if (!b) return;
      untouched.current = false;
      moved.current = false;
      const lb = L.latLngBounds([b.south, b.west], [b.north, b.east]);
      const to = (map as Movable)._getBoundsCenterZoom(lb, { ...fitPadding(pad, inset), maxZoom });
      const spare = to.zoom - map.getZoom();
      if (!asked && spare > -0.05 && spare < SAME_ZOOM) {
        if (inView(map, lb, inset)) return;
        to.center = map.unproject(map.project(lb.getCenter(), map.getZoom()).add(coveredShift(inset)), map.getZoom());
        to.zoom = map.getZoom();
      }
      glideTo(map, to.center, to.zoom);
    };
    if (mode === 'routes') return show(focusBounds() ?? routeBounds, 28, 15);
    if (mode === 'area') return show(boundsOf([], area!), 28, 14);
    if (waypoints.length) return show(boundsOf([], waypoints), 40, waypoints.length > 1 ? 14 : 12);
    // Nothing of its own: the map stays where it is, only the country moves to the middle of the room there is.
    if (!asked && (moved.current || !untouched.current)) {
      moved.current = true;
      return;
    }
    const placed = near.current;
    near.current ??= initialCenter;
    if (asked) {
      near.current = initialCenter ?? near.current;
      moved.current = false;
      untouched.current = true;
    }
    const { center, zoom } = emptyView(near.current, inset);
    if (asked || near.current !== placed) return glideTo(map, center, zoom);
    const z = map.getZoom();
    glideTo(map, map.unproject(map.project(toLL(near.current ?? US_CENTER), z).add(coveredShift(inset)), z), z);
  };
  useEffect(() => {
    const recenter = () => {
      kept.current = undefined;
      arrive.current(true);
    };
    map.on('recenter', recenter);
    return () => void map.off('recenter', recenter);
  }, [map]);
  useEffect(() => {
    if (lastScreen.current === screen) return;
    lastScreen.current = screen;
    prevFitKey.current = fitKey;
    prevMode.current = mode;
    prevCount.current = waypoints.length;
    focused.current = undefined;
    if (staysPut()) return;
    // Once the new screen's cards have been measured.
    arriving.current = true;
    const timer = window.setTimeout(() => {
      arriving.current = false;
      arrive.current();
    }, 60);
    return () => window.clearTimeout(timer);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Run only on screen transitions; snapshots current fitKey/mode/waypoint count into refs.
  }, [screen]);
  useEffect(() => {
    if (prevFitKey.current === fitKey) return; // MapContainer already started at these bounds (also StrictMode-safe).
    const wasMode = prevMode.current;
    const sameCount = mode === 'waypoints' && wasMode === mode && waypoints.length === prevCount.current;
    const fewer = mode === 'waypoints' && waypoints.length < prevCount.current;
    const wasMoved = moved.current;
    prevCount.current = waypoints.length;
    if (mode !== 'waypoints' || waypoints.length) untouched.current = false;
    prevFitKey.current = fitKey;
    prevMode.current = mode;
    moved.current = false;
    focused.current = undefined;
    const draggedAt = pinDragged.get(map);
    pinDragged.delete(map);
    if (staysPut()) return;
    if (draggedAt !== undefined && performance.now() - draggedAt < 200 && sameCount) {
      moved.current = true;
      resized.current = false;
      return;
    }
    // Still on its way somewhere else: what is in view now says nothing.
    const gliding = (glideEnd.get(map) ?? 0) > performance.now();
    if (mode === 'routes') {
      if (!routeBounds) return;
      const lb = L.latLngBounds([routeBounds.south, routeBounds.west], [routeBounds.north, routeBounds.east]);
      const size = map.getSize();
      if (!gliding && wasMode === 'routes' && size.x > 0 && size.y > 0) {
        const targetZoom = Math.min(15, map.getBoundsZoom(lb, false, L.point(28, 28)));
        if (inView(map, lb, inset) && Math.abs(targetZoom - map.getZoom()) <= 1) return;
      }
      glideToBounds(map, lb, { pad: 28, inset, maxZoom: 15 });
      return;
    }
    if (mode === 'area') {
      const ab = boundsOf([], area!);
      if (ab) glideToBounds(map, L.latLngBounds([ab.south, ab.west], [ab.north, ab.east]), { pad: 28, inset, maxZoom: 14 });
      return;
    }
    const b = boundsOf([], waypoints);
    // One taken away, on the way there or while the user moves the map: it stops, and stays with what they see.
    if (!b || (fewer && (gliding || wasMoved || wasMode === 'routes' || dissolving()))) {
      unguard();
      cutDissolve();
      moved.current = true;
      resized.current = false;
      glideEnd.delete(map);
      (map as Movable)._stop();
      return;
    }
    const lb = L.latLngBounds([b.south, b.west], [b.north, b.east]);
    // Already in view is not enough: from the US-wide view both points are "in view" yet far too small to use.
    const size = map.getSize();
    const zoom = map.getZoom();
    const closeEnough =
      waypoints.length === 1
        ? zoom >= 10
        : size.x > 0 && size.y > 0
          ? Math.min(14, map.getBoundsZoom(lb, false, L.point(40, 40))) - zoom <= 1
          : true;
    const covered =
      inset.right > 0 &&
      waypoints.some((w) => {
        const at = map.latLngToContainerPoint(toLL(w));
        return at.x > map.getSize().x - inset.right - 16 || at.y < topPad(0, inset);
      });
    if (!gliding && inView(map, lb, inset) && closeEnough && !covered) return;
    if (waypoints.length === 1) {
      const z = gliding ? 12 : Math.max(zoom, 12);
      const by = coveredShift(inset);
      glideTo(map, by.x || by.y ? map.unproject(map.project(lb.getCenter(), z).add(by), z) : lb.getCenter(), z, { slow: true, placed: true });
    } else glideToBounds(map, lb, { pad: 40, inset, maxZoom: 14, placed: true });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- fitKey is the sole refit trigger; inset and prop identity changes must not re-glide the camera.
  }, [fitKey]);
  // After the effect above, which forgets the old pick. Later changes to the routes keep the view the user has.
  useEffect(() => {
    if (!focus) return;
    focused.current = focus.id;
    if (kept.current && !kept.current.acted) return;
    const b = focusBounds();
    if (!b) return;
    moved.current = false;
    const lb = L.latLngBounds([b.south, b.west], [b.north, b.east]);
    const to = (map as Movable)._getBoundsCenterZoom(lb, { ...fitPadding(28, inset), maxZoom: 15 });
    // Already about as big as it gets: only moved, which is easier on the eyes.
    const z = map.getZoom();
    if (inView(map, lb, inset) && Math.abs(to.zoom - z) < SAME_ZOOM) glideTo(map, map.unproject(map.project(lb.getCenter(), z).add(coveredShift(inset)), z), z);
    else glideTo(map, to.center, to.zoom);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Pan only when focus changes; later route or inset updates preserve the user's view.
  }, [focus]);
  return null;
}
