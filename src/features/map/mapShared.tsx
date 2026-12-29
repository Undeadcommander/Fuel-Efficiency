/**
 * Shared contexts, weak maps, viewport tracking, and camera geometry helpers for RouteMap and its split modules.
 * Kept in one module so markers and camera share single instances without importing back from RouteMap.tsx.
 */
import L from 'leaflet';
import { createContext, startTransition, useCallback, useContext, useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react';
import { useMap, useMapEvents } from 'react-leaflet';
import type { LatLng } from '../../shared/types';
import { quantizeBounds, sameBounds, type Bounds } from './geometry';

export interface TouchClickConfirm {
  prompt: string;
  confirmLabel: string;
}

export interface RouteHazard {
  id: string;
  startDistanceM: number;
  endDistanceM: number;
  severity: 'caution' | 'danger';
  label: string;
}

export const US_CENTER: LatLng = { lat: 39.5, lng: -98.35 };

export const toLL = (p: LatLng): [number, number] => [p.lat, p.lng];

/** What floating cards cover of the map, px. `top`: only when more than the usual room is needed there. */
export interface Inset {
  left: number;
  right: number;
  top?: number;
  bottom: number;
}

export type Movable = L.Map & {
  _animatingZoom?: boolean;
  _onZoomTransitionEnd: () => void;
  _flyToFrame?: number;
  _stop: () => Movable;
  _containerId?: number;
  _rawPanBy: (offset: L.Point) => void;
  _moveStart: (zoomChanged: boolean) => L.Map;
  _move: (center: L.LatLng, zoom: number, data?: Record<string, unknown>) => Movable;
  _moveEnd: (zoomChanged: boolean) => L.Map;
  _getBoundsCenterZoom: (bounds: L.LatLngBounds, options: L.FitBoundsOptions) => { center: L.LatLng; zoom: number };
};

/** When a map's glide ends, so that nothing else moves it before. */
export const glideEnd = new WeakMap<L.Map, number>();
/** A pin was just dropped by hand: keep the map where the user placed it. */
export const pinDragged = new WeakMap<L.Map, number>();

/**
 * Call it once a flight with a change of zoom has begun. A drag, a pinch or the wheel stops the flight wherever it is, and
 * Leaflet then leaves the roads and tiles at the size they had when it began: this draws them for where the map is.
 */
export function settleIfStopped(map: L.Map): void {
  const m = map as Movable;
  const release = () => {
    delete (m as Partial<Movable>)._stop; // back to Leaflet's own
    m.off('zoomend', release);
  };
  release();
  m._stop = () => {
    release();
    m._stop();
    if (m._containerId === undefined) return m; // it is being removed
    m._move(m.getCenter(), m.getZoom());
    m.fire('zoom'); // the tiles of this zoom, not the ones it left from
    m._moveEnd(true);
    return m;
  };
  m.on('zoomend', release); // it arrived
}

/** Under floating cards: how far a popup keeps from each edge of the map (it pans the map to fit). Leaflet reads a popup's
    options once, when it is made, so these two points stay the same objects and change in place. */
export const PopupRoom = createContext<{ autoPanPaddingTopLeft: L.Point; autoPanPaddingBottomRight: L.Point } | undefined>(undefined);

export interface Viewport {
  zoom: number;
  bounds?: Bounds;
}

export const ViewportContext = createContext<Viewport>({ zoom: 12 });

export function readViewport(map: L.Map): { zoom: number; bounds?: Bounds } {
  try {
    const zoom = map.getZoom();
    const b = map.getBounds();
    const south = b.getSouth();
    const north = b.getNorth();
    const west = b.getWest();
    const east = b.getEast();
    if (!Number.isFinite(south) || !Number.isFinite(north) || north <= south || east <= west) return { zoom };
    const padLat = (north - south) * 0.2;
    const padLng = (east - west) * 0.2;
    return { zoom, bounds: quantizeBounds({ south: south - padLat, north: north + padLat, west: west - padLng, east: east + padLng }) };
  } catch {
    return { zoom: 12 };
  }
}

/** Tracks zoom/bounds once per map and shares them with CueMarkers and ControlMarkers. */
export function ViewportProvider({ children }: { children: ReactNode }) {
  const map = useMap();
  const [view, setView] = useState<Viewport>(() => readViewport(map));
  // Bounds are quantized (see readViewport) and an unchanged zoom + bounds keeps the same state object, so a small
  // pan (or zoomend followed by moveend) triggers no re-render and no re-filtering of cues and controls.
  // Wrapped in startTransition so crossing zoom thresholds does not block the zoom-end frame.
  const update = useCallback(() => {
    startTransition(() => {
      setView((prev) => {
        const next = readViewport(map);
        return prev.zoom === next.zoom && sameBounds(prev.bounds, next.bounds) ? prev : next;
      });
    });
  }, [map]);
  const handlers = useMemo(() => ({ zoomend: update, moveend: update }), [update]);
  useMapEvents(handlers);
  return <ViewportContext.Provider value={view}>{children}</ViewportContext.Provider>;
}

/** The current zoom and (padded, grid-snapped) bounds, updated after each pan/zoom that changes them. */
export function useViewport(): Viewport {
  return useContext(ViewportContext);
}

/** Leaflet reads `title` only when a marker is created; keep it current without recreating it. */
export function useMarkerTitle(ref: RefObject<L.Marker | null>, title: string) {
  useEffect(() => {
    const m = ref.current;
    if (!m || m.options.title === title) return;
    m.options.title = title;
    m.getElement()?.setAttribute('title', title);
  }, [ref, title]);
}

/** With nothing to fit: around `near`, else the whole country (58° wide), in the middle of what the cards leave open. */
export function emptyView(near: LatLng | undefined, inset: Inset): { center: L.LatLng; zoom: number } {
  const open = typeof window === 'undefined' ? 1000 : Math.max(280, window.innerWidth - inset.left - inset.right);
  const zoom = near ? 11 : Math.min(4, Math.log2((open * 360) / (256 * 58)));
  const crs = L.CRS.EPSG3857;
  const middle = L.latLng(toLL(near ?? US_CENTER));
  return { center: inset.top === undefined ? middle : crs.pointToLatLng(crs.latLngToPoint(middle, zoom).add(coveredShift(inset)), zoom), zoom };
}

/** From the middle of the open part of the map to the middle of the whole map. */
export const coveredShift = (inset: Inset) => L.point((inset.right - inset.left) / 2, inset.top === undefined ? 0 : (inset.bottom - inset.top) / 2);

/**
 * How far fitted content keeps from the top: clear of the app's top bar or the map's own buttons up there, with room for
 * the pin that stands on the point. A small map (in a dialog on a phone) gives up less.
 */
export const topPad = (px: number, inset: Inset) =>
  inset.top ? inset.top : inset.right || typeof window === 'undefined' || window.innerWidth > 860 ? 104 : Math.max(px, 72);

/** Room around fitted content, clear of a panel floating over a side of the map (and the bar above it). */
export const fitPadding = (px: number, inset: Inset): L.FitBoundsOptions => ({
  paddingTopLeft: [px + inset.left, topPad(px, inset)],
  paddingBottomRight: [px + inset.right, px + inset.bottom],
});

export const pointsKey = (points: readonly LatLng[]) => `w:${points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join('|')}`;
