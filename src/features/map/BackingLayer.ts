/**
 * A soft copy of the basemap under it: the same map two zooms out, so that a fast move or a zoom out shows that, not an
 * empty map, until the sharp tiles come. Each tile covers 16 of the basemap's. Only its own code knows of it: `travel.ts`,
 * `retryTile.ts` and `dissolve.ts` go by the basemap alone.
 */
import L from 'leaflet';

/** Zooming in, the tiles it has still cover the view: it gets sharper ones only once the zoom has rested this long, ms. */
const REST_MS = 1000;

type Inner = L.TileLayer & {
  _map?: L.Map;
  _tileZoom?: number;
  _resting?: number;
  _restingAt?: number;
  _setView: (center: L.LatLng, zoom: number, noPrune?: boolean, noUpdate?: boolean) => void;
};
const base = L.TileLayer.prototype as unknown as Inner;

const Backing = L.TileLayer.extend({
  _setView(this: Inner, center: L.LatLng, zoom: number, noPrune?: boolean, noUpdate?: boolean): void {
    const later = this._tileZoom !== undefined && Math.round(zoom) > this._tileZoom;
    // (Moving the map asks for the same zoom again: that is no reason to wait longer.)
    const at = later ? zoom : undefined;
    if (at !== this._restingAt) window.clearTimeout(this._resting);
    if (later && at !== this._restingAt) {
      this._resting = window.setTimeout(() => {
        this._restingAt = undefined;
        if (this._map) base._setView.call(this, this._map.getCenter(), this._map.getZoom());
      }, REST_MS);
    }
    this._restingAt = at;
    base._setView.call(this, center, zoom, noPrune || later, noUpdate || later);
  },
  /** While the map moves, but not at the zooms a pinch or a flight only passes through. */
  getEvents(this: Inner) {
    const events = base.getEvents!.call(this);
    const { move } = events;
    events.move = (e: L.LeafletEvent & { pinch?: boolean; flyTo?: boolean }) => {
      if (!e.pinch && !e.flyTo) move!.call(this, e);
    };
    return events;
  },
  onRemove(this: Inner, map: L.Map) {
    window.clearTimeout(this._resting);
    return base.onRemove.call(this, map);
  },
  /** What it loads: the view and half a screen more on every side. */
  _getTiledPixelBounds(this: L.TileLayer, center: L.LatLng): L.Bounds {
    const view = (L.TileLayer.prototype as unknown as { _getTiledPixelBounds: (c: L.LatLng) => L.Bounds })._getTiledPixelBounds.call(this, center);
    const half = view.getSize().divideBy(2);
    return L.bounds(view.min!.subtract(half), view.max!.add(half));
  },
  createTile(this: L.TileLayer, coords: L.Coords, done: L.DoneCallback): HTMLElement {
    const img = (L.TileLayer.prototype as unknown as { createTile: (c: L.Coords, d: L.DoneCallback) => HTMLImageElement }).createTile.call(this, coords, done);
    img.fetchPriority = 'low'; // in time: the browser starts an image's download after the running script
    return img;
  },
  /** Nothing waits for it (`dissolve.ts` does for the other layers). */
  isLoading: () => false,
}) as unknown as new (url: string, options: L.TileLayerOptions) => L.TileLayer;

/** Returns what takes it away again. `url` and `onError` are the basemap's: importing them here would split the startup files. */
export function addBacking(map: L.Map, url: string, onError: (e: L.TileErrorEvent) => void): () => void {
  const layer = new Backing(url, {
    className: 'rm-backing',
    tileSize: 1024,
    zoomOffset: -2,
    minNativeZoom: 2, // the whole world in one tile
    maxZoom: 19,
    zIndex: 0,
    keepBuffer: 1,
    updateWhenIdle: false,
    updateWhenZooming: false,
  });
  layer.on('tileerror', onError);
  layer.addTo(map);
  return () => void layer.remove();
}

/**
 * On phones Leaflet loads tiles only once the map stands still. This loads the basemap's during a drag and the glide after
 * it as well, as on a computer. Not Leaflet's `updateWhenIdle: false`: that also loads levels a zoom only passes through.
 */
export function loadWhileMoving(map: L.Map): () => void {
  if (!L.Browser.mobile) return () => undefined;
  const load = L.Util.throttle(
    () =>
      map.eachLayer((l) => {
        if (l instanceof L.TileLayer && (l.options.zIndex ?? 1) === 1) (l as L.TileLayer & { _onMoveEnd: () => void })._onMoveEnd();
      }),
    200,
    undefined,
  );
  const move = (e: L.LeafletEvent & { pinch?: boolean; flyTo?: boolean }) => {
    if (!e.pinch && !e.flyTo) load();
  };
  map.on('move', move);
  return () => void map.off('move', move);
}

/** Both, the backing only with a `url`. */
export function preload(map: L.Map, url: string | undefined, onError: (e: L.TileErrorEvent) => void): () => void {
  const undo = [loadWhileMoving(map), url === undefined ? undefined : addBacking(map, url, onError)];
  return () => undo.forEach((u) => u?.());
}
