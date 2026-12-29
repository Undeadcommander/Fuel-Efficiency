/**
 * Map tap and click handling with touch-friendly route snapping and optional tap confirmation (moved out of RouteMap.tsx).
 */
import L from 'leaflet';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Popup, useMap, useMapEvents } from 'react-leaflet';
import type { LatLng, RouteCandidate } from '../../shared/types';
import { nearestLineAt, thinForDisplay } from './geometry';
import { PopupRoom, type TouchClickConfirm } from './mapShared';

/** How far (screen pixels) a tap may land from a route line and still pick that route: a fingertip is not a cursor. */
const TOUCH_ROUTE_SNAP_PX = 36;
const MOUSE_ROUTE_SNAP_PX = 12;

/** Hit-testing uses the drawn (thinned) points; cached per route object, which the map keeps while it is shown. */
const hitPointsCache = new WeakMap<RouteCandidate, LatLng[]>();
const hitPoints = (r: RouteCandidate) => {
  let pts = hitPointsCache.get(r);
  if (!pts) hitPointsCache.set(r, (pts = thinForDisplay(r.points)));
  return pts;
};

/** The route whose line passes within `maxPx` of the clicked point, if any (the nearest one). */
function routeNear(map: L.Map, e: L.LeafletMouseEvent, routes: readonly RouteCandidate[], maxPx: number): string | undefined {
  const cp = e.containerPoint ?? map.latLngToContainerPoint(e.latlng);
  const a = map.containerPointToLatLng([cp.x - maxPx, cp.y - maxPx]);
  const b = map.containerPointToLatLng([cp.x + maxPx, cp.y + maxPx]);
  const near = { south: Math.min(a.lat, b.lat), north: Math.max(a.lat, b.lat), west: Math.min(a.lng, b.lng), east: Math.max(a.lng, b.lng) };
  const hit = nearestLineAt(
    cp,
    routes.map((r) => ({ key: r.id, points: hitPoints(r) })),
    maxPx,
    (q) => map.latLngToContainerPoint([q.lat, q.lng]),
    near,
  );
  return hit?.key;
}

interface MapTapHandlerProps {
  onMapClick?: (p: LatLng) => void;
  onSelectRoute?: (routeId: string) => void;
  routes: readonly RouteCandidate[];
  selectedId?: string;
  ignoreUntil: () => number;
  touchConfirm?: TouchClickConfirm;
}

/**
 * Map clicks and taps that miss every marker and route line:
 * - one that lands close to a route line picks that route (a finger easily misses the line's hit area) and never
 *   reaches `onMapClick`;
 * - otherwise it is reported through `onMapClick`; with `touchConfirm`, a finger tap first opens a confirm popup at
 *   that point, and the next tap anywhere on the map only dismisses it.
 */
export function MapTapHandler(props: MapTapHandlerProps) {
  const map = useMap();
  // Latest props live in a ref so the Leaflet listeners are bound once, not on every render.
  const latest = useRef(props);
  latest.current = props;
  const [pending, setPending] = useState<LatLng>();
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const popupRef = useRef<L.Popup>(null);
  const room = useContext(PopupRoom);
  /** The input that started the current click: Leaflet's click event does not say whether it came from a finger. */
  const lastPointer = useRef('mouse');
  /** Set in `preclick`, before the open popup closes itself on that same tap. */
  const promptWasOpen = useRef(false);

  useEffect(() => {
    const el = map.getContainer();
    const onPointerDown = (e: PointerEvent) => {
      lastPointer.current = e.pointerType || 'mouse';
    };
    const onTouchStart = () => {
      lastPointer.current = 'touch';
    };
    el.addEventListener('pointerdown', onPointerDown, true);
    el.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    return () => {
      el.removeEventListener('pointerdown', onPointerDown, true);
      el.removeEventListener('touchstart', onTouchStart, true);
    };
  }, [map]);

  // A prompt belongs to the moment it was asked: drop it once confirming is off (a search started, results cleared).
  const confirmOn = Boolean(props.touchConfirm && props.onMapClick);
  useEffect(() => {
    if (!confirmOn) setPending(undefined);
  }, [confirmOn]);

  const handlers = useMemo(
    () => ({
      preclick() {
        promptWasOpen.current = pendingRef.current !== undefined;
      },
      popupclose(e: L.PopupEvent) {
        if (e.popup === popupRef.current) setPending(undefined);
      },
      click(e: L.LeafletMouseEvent) {
        const { onMapClick, onSelectRoute, routes, selectedId, ignoreUntil, touchConfirm } = latest.current;
        if (promptWasOpen.current) {
          promptWasOpen.current = false;
          setPending(undefined);
          return;
        }
        // Drops on or near a marker can surface as map clicks; they are not "add a point" clicks.
        if (Date.now() < ignoreUntil()) return;
        const target = e.originalEvent?.target as Element | null;
        // A target already gone from the page was inside something this click closed: the prompt's own Cancel or
        // confirm button (React handles it first and unmounts the popup), so `closest` can no longer see the popup.
        if (target && target.isConnected === false) return;
        if (target?.closest?.('.leaflet-marker-icon, .leaflet-popup, .leaflet-control, .rm-hit:not(.rm-hit--static)')) return;
        // Either signal is enough: iOS WebKit (Safari, and Brave/Chrome on iPhone) reports a finger tap's click as
        // pointerType "mouse", while its pointerdown/touchstart are reliable. A real mouse press resets lastPointer.
        const eventPointer = (e.originalEvent as PointerEvent | undefined)?.pointerType;
        const touch = eventPointer === 'touch' || lastPointer.current === 'touch';
        if (onSelectRoute && routes.length > 0) {
          const hit = routeNear(map, e, routes, touch ? TOUCH_ROUTE_SNAP_PX : MOUSE_ROUTE_SNAP_PX);
          if (hit) {
            if (hit !== selectedId) onSelectRoute(hit);
            return;
          }
        }
        if (!onMapClick) return;
        const w = e.latlng.wrap();
        const p = { lat: w.lat, lng: w.lng };
        if (touch && touchConfirm) setPending(p);
        else onMapClick(p);
      },
    }),
    [map],
  );
  useMapEvents(handlers);

  const confirm = () => {
    const p = pendingRef.current;
    // Cleared now, not at the next render: a quick second tap on the button must not report the point twice.
    pendingRef.current = undefined;
    setPending(undefined);
    if (p) latest.current.onMapClick?.(p);
  };

  const ask = props.touchConfirm;
  if (!pending || !ask) return null;
  return (
    <Popup
      ref={popupRef}
      position={[pending.lat, pending.lng]}
      closeButton={false}
      className="rm-confirm-popup"
      // Clear of the zoom buttons (top left) and Live traffic (top right): map controls sit above popups.
      {...(room ?? { autoPanPaddingTopLeft: [60, 60], autoPanPaddingBottomRight: [16, 16] })}
    >
      <div className="rm-confirm stack gap-sm">
        <p className="rm-confirm-text">{ask.prompt}</p>
        <div className="row gap-sm">
          <button type="button" className="btn primary sm" onClick={confirm}>
            {ask.confirmLabel}
          </button>
          <button type="button" className="btn sm" onClick={() => setPending(undefined)}>
            Cancel
          </button>
        </div>
      </div>
    </Popup>
  );
}
