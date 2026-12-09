import L from 'leaflet';
import { useEffect } from 'react';
import { useMap } from 'react-leaflet';
import { prefersReducedMotion } from './mapEnv';

/**
 * Pixels of standard wheel delta per 1 full zoom level.
 * A typical Windows/macOS mouse wheel notch (~100 px) zooms ~0.77 levels, so a single quick flick
 * covers several zoom levels immediately while keeping single-notch control precise.
 */
const WHEEL_PX_PER_ZOOM = 130;
/** Trackpad pinch emits small ctrl+wheel pixel deltas; scale them to match native pinch feel. */
const PINCH_ZOOM_PER_PX = 0.012;
/**
 * Tight exponential ease-out time constant (ms): closes ~45% of the remaining gap per 60 Hz frame,
 * settling within ~120 ms of the last wheel tick so motion stops promptly when the user lets go.
 */
const EASE_TAU_MS = 28;
/** Cap how far the target can run ahead of the rendered zoom so rapid wheel spins never queue lag. */
const MAX_LOOKAHEAD_ZOOM = 2.0;
/** Snap to target and emit zoomend/moveend once the remaining delta is visually imperceptible. */
const SETTLE_EPSILON = 0.012;
/** Clamp abnormal single-event wheel spikes while preserving normal notches and fast flicks. */
const MAX_EVENT_DELTA_PX = 240;

type LeafletMapInternal = L.Map & {
  _animatingZoom?: boolean;
  _onZoomTransitionEnd?: () => void;
  _moveStart: (zoomChanged?: boolean, noMoveStart?: boolean) => L.Map;
  _move: (center: L.LatLng, zoom?: number, data?: Record<string, unknown>, supressEvent?: boolean) => L.Map;
  _moveEnd: (zoomChanged?: boolean) => L.Map;
};

/** Normalize a WheelEvent's vertical delta into CSS pixels across pixel/line/page deltaModes. */
export function normalizeWheelDeltaPx(e: Pick<WheelEvent, 'deltaY' | 'deltaMode'>): number {
  let dy = e.deltaY;
  if (e.deltaMode === 1) dy *= 32; // DOM_DELTA_LINE (Firefox)
  else if (e.deltaMode === 2) dy *= 300; // DOM_DELTA_PAGE
  return Math.max(-MAX_EVENT_DELTA_PX, Math.min(MAX_EVENT_DELTA_PX, dy));
}

/** Convert a wheel event into a signed zoom-level delta (positive = zoom in, negative = zoom out). */
export function wheelEventToZoomDelta(e: Pick<WheelEvent, 'deltaY' | 'deltaMode' | 'ctrlKey'>): number {
  const dy = normalizeWheelDeltaPx(e);
  if (!dy) return 0;
  return e.ctrlKey ? -dy * PINCH_ZOOM_PER_PX : -dy / WHEEL_PX_PER_ZOOM;
}

function isScrollablePopupTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const popup = target.closest('.leaflet-popup-content');
  return Boolean(popup && popup.scrollHeight > popup.clientHeight + 1);
}

/**
 * Continuous, rAF-driven wheel and trackpad-pinch zoom that replaces Leaflet's built-in
 * ScrollWheelZoom handler. Leaflet's stock handler locks input for 250 ms per discrete step
 * (`_animatingZoom`), which drops wheel ticks during fast scrolling and queues sluggish steps.
 *
 * Instead, every wheel event updates a damped target zoom immediately and scales tiles, SVGs,
 * and markers smoothly at display refresh rate via Leaflet's pinch pipeline, settling promptly
 * once scrolling stops.
 */
export function SmoothWheelZoom() {
  const map = useMap() as LeafletMapInternal;

  useEffect(() => {
    const container = map.getContainer();
    let rafId = 0;
    let active = false;
    let internalZoom = false;
    let currentZoom = map.getZoom();
    let targetZoom = currentZoom;
    let lastFrameTime = 0;
    let cursorPoint = L.point(0, 0);
    let anchorLatLng = map.getCenter();

    const clampZoom = (z: number) => Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), z));

    const centerForZoom = (zoom: number): L.LatLng => {
      const size = map.getSize();
      if (size.x <= 0 || size.y <= 0) return map.getCenter();
      const offset = cursorPoint.subtract(size.divideBy(2));
      return map.unproject(map.project(anchorLatLng, zoom).subtract(offset), zoom);
    };

    const cancel = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      active = false;
    };

    const finish = () => {
      rafId = 0;
      if (!active) return;
      active = false;
      const finalZoom = clampZoom(targetZoom);
      const finalCenter = centerForZoom(finalZoom);
      currentZoom = finalZoom;
      internalZoom = true;
      try {
        // Call _move without { pinch: true } so GridLayers update to the exact target tile zoom
        // and prune old levels once fade-in completes, then emit zoomend/moveend once.
        map._move(finalCenter, finalZoom);
        map._moveEnd(true);
      } finally {
        internalZoom = false;
      }
    };

    const step = (now: number) => {
      rafId = 0;
      if (!active) return;

      const dt = lastFrameTime ? Math.min(64, Math.max(1, now - lastFrameTime)) : 16.7;
      lastFrameTime = now;

      const remaining = targetZoom - currentZoom;
      if (prefersReducedMotion() || Math.abs(remaining) <= SETTLE_EPSILON) {
        finish();
        return;
      }

      const alpha = 1 - Math.exp(-dt / EASE_TAU_MS);
      const nextZoom = clampZoom(currentZoom + remaining * alpha);
      if (Math.abs(targetZoom - nextZoom) <= SETTLE_EPSILON || nextZoom === currentZoom) {
        finish();
        return;
      }

      currentZoom = nextZoom;
      const nextCenter = centerForZoom(nextZoom);
      internalZoom = true;
      try {
        map._move(nextCenter, nextZoom, { pinch: true, round: false });
      } finally {
        internalZoom = false;
      }

      rafId = window.requestAnimationFrame(step);
    };

    const onWheel = (e: WheelEvent) => {
      if (isScrollablePopupTarget(e.target)) return;
      const delta = wheelEventToZoomDelta(e);
      if (!delta) return;

      e.preventDefault();
      e.stopPropagation();

      const minZoom = map.getMinZoom();
      const maxZoom = map.getMaxZoom();
      const pt = map.mouseEventToContainerPoint(e);

      if (!active) {
        // Finish any in-flight Leaflet fly/pan/zoom animation cleanly before taking over.
        map.stop();
        if (map._animatingZoom) map._onZoomTransitionEnd?.();

        currentZoom = map.getZoom();
        targetZoom = currentZoom;
        const proposed = clampZoom(targetZoom + delta);
        if (proposed === currentZoom) return;

        cursorPoint = pt;
        anchorLatLng = map.containerPointToLatLng(pt);
        active = true;
        lastFrameTime = 0;
        internalZoom = true;
        try {
          map._moveStart(true, false);
        } finally {
          internalZoom = false;
        }
        targetZoom = proposed;
      } else {
        // Track cursor movement mid-gesture so zoom stays anchored under the live pointer.
        if (pt.distanceTo(cursorPoint) > 1) {
          cursorPoint = pt;
          anchorLatLng = map.containerPointToLatLng(pt);
        }
        // Reversing direction resets from currentZoom immediately so there is zero reversal lag.
        if ((delta > 0 && targetZoom < currentZoom) || (delta < 0 && targetZoom > currentZoom)) {
          targetZoom = currentZoom;
        }
        const bounded = Math.max(currentZoom - MAX_LOOKAHEAD_ZOOM, Math.min(currentZoom + MAX_LOOKAHEAD_ZOOM, targetZoom + delta));
        targetZoom = Math.max(minZoom, Math.min(maxZoom, bounded));
      }

      if (!rafId) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    const onExternalInterrupt = () => {
      if (!internalZoom && active) cancel();
    };

    // Grabbing the map mid-zoom must not strand the gesture: we already fired zoomstart and only scaled layers
    // with pinch moves, so commit the zoom reached (non-pinch move, then zoomend/moveend) before the drag begins.
    // Otherwise vector layers and tiles keep the pre-zoom projection until the next zoom.
    const onDragStart = () => {
      if (internalZoom || !active) return;
      cancel();
      internalZoom = true;
      try {
        map._move(centerForZoom(currentZoom), currentZoom);
        map._moveEnd(true);
      } finally {
        internalZoom = false;
      }
    };

    container.addEventListener('wheel', onWheel, { passive: false });
    map.on('zoomstart', onExternalInterrupt);
    map.on('dragstart', onDragStart);
    return () => {
      container.removeEventListener('wheel', onWheel);
      map.off('zoomstart', onExternalInterrupt);
    map.off('dragstart', onDragStart);
      if (rafId) window.cancelAnimationFrame(rafId);
      active = false;
    };
  }, [map]);

  return null;
}
