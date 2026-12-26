import type L from 'leaflet';
import { useEffect, useRef, useState } from 'react';
import { Rectangle, useMap } from 'react-leaflet';
import { boundsFromCorners, isValidBounds } from '../../shared/geo';
import type { GeoBounds } from '../../shared/types';

/** Smallest drag (container px, both axes) that counts as drawing an area. */
const MIN_DRAW_PX = 12;

/**
 * Draw mode: drag on the map to draw a rectangle. Panning is switched off meanwhile (and restored
 * after), pointer events on the map container drive the drag, and a dashed preview follows it.
 */
export function AreaDrawer({ onDraw, onCancel }: { onDraw: (b: GeoBounds) => void; onCancel?: () => void }) {
  const map = useMap();
  const [draft, setDraft] = useState<GeoBounds | null>(null);
  const onDrawRef = useRef(onDraw);
  onDrawRef.current = onDraw;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    const el = map.getContainer();
    const wasDragging = map.dragging.enabled();
    const wasBoxZoom = map.boxZoom.enabled();
    map.dragging.disable();
    map.boxZoom.disable();
    el.classList.add('rm-drawing');

    let drag: { pointerId: number; latlng: L.LatLng; px: L.Point } | null = null;
    // pointermove can fire several times per frame: keep the latest event and update React state once per frame.
    let pending: PointerEvent | null = null;
    let raf = 0;
    const cancelFrame = () => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
      pending = null;
    };
    const release = () => {
      cancelFrame();
      if (drag) {
        try {
          el.releasePointerCapture?.(drag.pointerId);
        } catch {
          /* capture already gone */
        }
      }
      drag = null;
      setDraft(null);
    };
    const corners = (e: PointerEvent) => {
      const end = map.mouseEventToLatLng(e).wrap();
      return boundsFromCorners({ lat: drag!.latlng.lat, lng: drag!.latlng.lng }, { lat: end.lat, lng: end.lng });
    };

    const down = (e: PointerEvent) => {
      // A second finger means a pinch, not a drawing.
      if (e.isPrimary === false) return release();
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      // Controls, popups and markers keep their own clicks (Leaflet stops mousedown there, not pointerdown).
      if ((e.target as Element | null)?.closest?.('.leaflet-control, .leaflet-popup, .leaflet-marker-icon')) return;
      release();
      drag = { pointerId: e.pointerId, latlng: map.mouseEventToLatLng(e).wrap(), px: map.mouseEventToContainerPoint(e) };
      try {
        el.setPointerCapture?.(e.pointerId);
      } catch {
        /* synthetic or already-ended pointer */
      }
      e.preventDefault();
    };
    const move = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      pending = e;
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        const last = pending;
        pending = null;
        if (last && drag) setDraft(corners(last));
      });
    };
    const up = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      const end = map.mouseEventToContainerPoint(e);
      const big = Math.abs(end.x - drag.px.x) >= MIN_DRAW_PX && Math.abs(end.y - drag.px.y) >= MIN_DRAW_PX;
      const bounds = big ? corners(e) : undefined;
      release();
      if (bounds && isValidBounds(bounds)) onDrawRef.current(bounds);
    };
    const key = (e: KeyboardEvent) => {
      // An open dialog takes it; `defaultPrevented`: one that has just closed.
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      release();
      onCancelRef.current?.();
    };

    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', release);
    // Capture lost without a pointerup (context menu, focus change): drop the draft instead of leaving it stuck.
    const lost = (e: PointerEvent) => {
      if (drag && e.pointerId === drag.pointerId) release();
    };
    el.addEventListener('lostpointercapture', lost);
    document.addEventListener('keydown', key);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', release);
      el.removeEventListener('lostpointercapture', lost);
      document.removeEventListener('keydown', key);
      el.classList.remove('rm-drawing');
      cancelFrame();
      drag = null;
      // The map may already be torn down on unmount.
      try {
        if (wasDragging) map.dragging.enable();
        if (wasBoxZoom) map.boxZoom.enable();
      } catch {
        /* map already removed */
      }
    };
  }, [map]);

  if (!draft || !isValidBounds(draft)) return null;
  return (
    <Rectangle
      bounds={[
        [draft.south, draft.west],
        [draft.north, draft.east],
      ]}
      {...{ className: 'rm-area-draft' }}
      interactive={false}
    />
  );
}
