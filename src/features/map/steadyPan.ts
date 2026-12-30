/**
 * Keeps the map on whole pixels of the screen while it moves sideways. The map rests on fractional zooms, so its tiles are
 * drawn scaled: moved by part of a pixel, every letter, road and hill is drawn a little differently in each frame, and the
 * map wobbles. Leaflet's own glide after a drag stops anywhere between two pixels, and on a screen scaled to 125% or 150%
 * a drag does so too, as a whole CSS pixel is not a whole pixel there.
 * It changes Leaflet's own classes: importing it is enough, for every map.
 */
import L from 'leaflet';

/** The nearest point that is on a whole pixel of the screen; `p` and the result in CSS px. */
export function toScreenPixels(p: L.Point): L.Point {
  const ratio = window.devicePixelRatio || 1;
  return L.point(Math.round(p.x * ratio) / ratio, Math.round(p.y * ratio) / ratio);
}

/**
 * Moves the map by `offset` or up to half a pixel off it, so that it lands on whole pixels wherever it was before (the screen's
 * scale can change on the way). Returns how far it went: take that off the next move, and nothing adds up.
 */
export function panSteadily(map: L.Map, offset: L.Point): L.Point {
  const m = map as L.Map & { _getMapPanePos: () => L.Point; _rawPanBy: (offset: L.Point) => void };
  const from = m._getMapPanePos();
  const moved = from.subtract(toScreenPixels(from.subtract(offset)));
  m._rawPanBy(moved);
  return moved;
}

type Animation = L.PosAnimation & { _el: HTMLElement; _startPos: L.Point; _offset: L.Point };
type Drag = L.Draggable & { _element: HTMLElement; _newPos: L.Point; _lastEvent: Event };

// The glide after a drag, and pans with the keyboard.
L.PosAnimation.include({
  _runFrame(this: Animation, progress: number) {
    L.DomUtil.setPosition(this._el, toScreenPixels(this._startPos.add(this._offset.multiplyBy(progress))));
    this.fire('step');
  },
});

// Drags of the map. Not of its pins: where a pin is put down is worked out from its position, so that has to stay exact. Leaflet works out each position from where the drag began, so nothing adds up, and the
// speed of the glide comes from the exact positions of a map that wraps around the world.
L.Draggable.include({
  _updatePosition(this: Drag) {
    const e = { originalEvent: this._lastEvent };
    this.fire('predrag', e); // may change `_newPos`
    if (this._element.classList.contains('leaflet-map-pane')) this._newPos = toScreenPixels(this._newPos);
    L.DomUtil.setPosition(this._element, this._newPos);
    this.fire('drag', e);
  },
});
