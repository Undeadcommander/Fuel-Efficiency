import L from 'leaflet';

const TILE = 256;
/** The way in takes this long, ms: long enough to follow, not to wait for. */
const TRIP_MS = { still: 800, perZoom: 100 };
/** So many zoom levels between two sets of tiles: none is shown much more than twice its size. */
const STEP = 2;
/** At most so many tiles a set, those nearest to where it goes. On a phone the sheet hides half of the map. */
const MOST_TILES = { phone: 16, wide: 30 };
/** While sets are still to come it goes at `calm` speed, and so has one rise and one fall, not a sag in the middle when one
 *  is late. Only from `from` levels past the sharpest it has does it go slower and slower, down to `least` at `to`. It waits
 *  so long at most, ms. */
const PACE = { calm: 0.6, from: 1.2, to: 3, least: 0.1, ms: 2500 };
/** A set shows once this much of it is there: one slow tile does not hold up the rest, the set below shows in its place. */
const ENOUGH = 0.75;
/** A tile that failed is asked for once more after this long, ms. */
const AGAIN_MS = 400;
/** What is bigger than this is a blur, and goes once sharper tiles cover all of the view. */
const TOO_BIG = 6;

/** `reach`: so far from the point it zooms to it has every tile, px of its own. */
type Level = { z: number; el: HTMLElement; origin: L.Point; waiting: number; spare: number; shown: number; reach: number };
const ease = (t: number) => (1 - Math.cos(Math.PI * t)) / 2;
/** Takes away what the last journey left behind the map. */
let clearRest: (() => void) | undefined;
const clamp = (n: number) => Math.min(1, Math.max(0, n));

/**
 * Zooming in through many levels, sharp all the way. Leaflet has only the tiles it left with until it arrives, so the
 * journey is drawn in `old`, over the map, from tiles of the levels on the way, all asked for at the start.
 * `still`: the point of the view that stays where it is, px. Call it before the map moves; then call `step` every frame,
 * until it says true: it is there. `stop` leaves the map where the journey is by then. `leave`: the drawing goes; where the
 * map has no tiles of its own yet it stays behind them. `follow`: the map under it has moved,
 * as it does when its size changes.
 */
export function travel(map: L.Map, old: HTMLElement, copy: HTMLElement, center: L.LatLng, zoom: number, still: L.Point): { step: (now: number) => boolean; stop: () => void; leave: () => void; follow: () => void } {
  const z0 = map.getZoom();
  const size = map.getSize();
  const world = map.project(map.getCenter(), z0).subtract(size.divideBy(2)).add(still); // of `still`, at z0
  const layer = (cls: string) => {
    const el = L.DomUtil.create('div', `rm-travel ${cls}`, old);
    el.inert = true; // a touch goes to `old`
    return el;
  };
  // The map as it was. Its pins keep their size.
  const from = layer('');
  from.style.transformOrigin = `${still.x}px ${still.y}px`;
  from.append(copy);

  let base: L.TileLayer | undefined;
  map.eachLayer((l) => {
    const at = l instanceof L.TileLayer ? (l.options.zIndex ?? 1) : 0; // 0: the soft map under the basemap
    if (at > 0 && at < (base?.options.zIndex ?? 2)) base = l as L.TileLayer;
  });
  const levels: Level[] = [];
  const last = Math.round(zoom);
  const zooms: number[] = [];
  for (let z = last; z > z0 + 0.7; z -= STEP) zooms.unshift(z);
  // In the order it passes them.
  for (const z of base ? zooms : []) {
    const at = world.multiplyBy(2 ** (z - z0));
    const level: Level = { z, el: layer(base!.options.className ?? ''), origin: at.floor(), waiting: 0, spare: 0, shown: 0, reach: Infinity };
    // What is in view when this set begins to show.
    const wide = 2 ** Math.min(0.8, z - z0);
    const min = at.subtract(still.multiplyBy(wide)).divideBy(TILE).floor();
    const max = at.add(size.subtract(still).multiplyBy(wide)).divideBy(TILE).floor();
    const n = 2 ** z;
    const tiles: L.Point[] = [];
    for (let x = min.x; x <= max.x; x++) for (let y = Math.max(0, min.y); y <= Math.min(n - 1, max.y); y++) tiles.push(L.point(x, y));
    const mid = at.divideBy(TILE).subtract([0.5, 0.5]);
    tiles.sort((p, q) => p.distanceTo(mid) - q.distanceTo(mid));
    const without = (p: L.Point) => {
      const off = (v: number, c: number) => Math.max(v * TILE - c, 0, c - (v + 1) * TILE);
      level.reach = Math.min(level.reach, Math.hypot(off(p.x, at.x), off(p.y, at.y)));
    };
    const most = size.x < 700 ? MOST_TILES.phone : MOST_TILES.wide;
    tiles.slice(most).forEach(without);
    for (const p of tiles.slice(0, most)) {
      const img = new Image(TILE, TILE);
      img.alt = '';
      const pos = p.multiplyBy(TILE).subtract(level.origin);
      img.style.cssText = `left:${pos.x}px;top:${pos.y}px`;
      img.fetchPriority = z < last ? 'high' : 'auto';
      level.waiting++;
      img.onload = () => level.waiting--;
      const src = L.Util.template((base as unknown as { _url: string })._url, { ...base!.options, s: 'a', r: '', x: ((p.x % n) + n) % n, y: p.y, z });
      let asked = 1;
      img.onerror = () => {
        if (asked++ === 1) return void window.setTimeout(() => (img.src = src), AGAIN_MS);
        level.waiting--;
        without(p);
        img.remove();
      };
      img.src = src;
      level.el.append(img);
    }
    level.spare = Math.floor(level.waiting * (1 - ENOUGH));
    levels.push(level);
  }

  // From where they are on the earth: Leaflet puts them on whole pixels, and half a pixel out here is a screen in there.
  const icons = [...map.getPane('mapPane')!.querySelectorAll('.leaflet-marker-icon')];
  const copies = copy.querySelectorAll<HTMLElement>('.leaflet-marker-icon');
  const pins: Array<{ el: HTMLElement; at: L.Point }> = [];
  map.eachLayer((l) => {
    const icon = l instanceof L.Marker && copies[icons.indexOf(l.getElement()!)];
    if (!icon) return;
    const el = layer('');
    icon.style.transform = 'none';
    el.append(icon);
    pins.push({ el, at: map.project((l as L.Marker).getLatLng(), z0).subtract(world) });
  });
  copy.querySelector('.leaflet-shadow-pane')?.remove();

  const ms = TRIP_MS.still + TRIP_MS.perZoom * (zoom - z0);
  let begun = 0;
  let then = 0;
  let gone = 0;
  let speed = PACE.calm;
  /** How far the map has been pushed aside since, px. */
  let aside = L.point(0, 0);
  let seen = z0;
  const draw = (z: number, dt: number) => {
    seen = z;
    const k = 2 ** (z - z0);
    const at0 = still.add(aside);
    const now = map.getSize();
    const corner = Math.hypot(Math.max(at0.x, now.x - at0.x), Math.max(at0.y, now.y - at0.y));
    const covered = (below: number) => levels.some((o) => o.z > below && o.shown === 1 && !o.waiting && corner / 2 ** (z - o.z) < o.reach);
    from.style.transform = `translate3d(${aside.x}px,${aside.y}px,0) scale(${k})`;
    from.style.visibility = k > TOO_BIG && covered(z0) ? 'hidden' : '';
    for (const l of levels) {
      const scale = 2 ** (z - l.z);
      const at = at0.add(l.origin.multiplyBy(2 ** (z0 - l.z)).subtract(world).multiplyBy(k));
      l.el.style.transform = `translate3d(${at.x}px,${at.y}px,0) scale(${scale})`;
      if (l.waiting <= l.spare) l.shown = Math.min(l.shown + dt / 150, clamp((z - l.z + 0.9) / 0.4));
      l.el.style.opacity = String(l.shown);
      l.el.style.visibility = l.shown === 0 || (scale > TOO_BIG && covered(l.z)) ? 'hidden' : '';
    }
    for (const p of pins) p.el.style.transform = `translate3d(${at0.x + p.at.x * k}px,${at0.y + p.at.y * k}px,0)`;
  };
  draw(z0, 0);
  const step = (now: number) => {
    begun ||= then = now;
    const dt = Math.min(50, now - then);
    then = now;
    const z = z0 + (zoom - z0) * ease(gone / ms);
    const sharp = levels.findLast((l) => l.shown > 0.5)?.z ?? z0;
    const toCome = levels.some((l) => l.waiting > l.spare) && now - begun < ms + PACE.ms;
    const pace = toCome ? Math.max(PACE.least, PACE.calm * clamp((sharp + PACE.to - z) / (PACE.to - PACE.from))) : 1;
    speed += (pace - speed) * Math.min(1, dt / 200); // never with a jerk
    gone = Math.min(ms, gone + dt * speed);
    draw(z0 + (zoom - z0) * ease(gone / ms), dt);
    return gone >= ms;
  };
  /** Tiles of the map that are still to come, or failed and will be asked for again (`retryTile`). */
  const holes = () => !!base && map.hasLayer(base) && !!base.getContainer()?.querySelector('.leaflet-tile:not(.leaflet-tile-loaded)');
  const stop = () => {
    const z = seen;
    map.setView(map.unproject(world.add(map.getSize().divideBy(2).subtract(still).subtract(aside).divideBy(2 ** (z - z0))), z0), z, { animate: false });
    leave();
  };
  const leave = () => {
    if (!holes()) return;
    clearRest?.(); // that is in `from` by now
    const back = L.DomUtil.create('div', 'rm-travel-rest', map.getPane('tilePane'));
    const parts = [{ z: z0, el: from, origin: world.subtract(still) }, ...levels.filter((l) => l.shown > 0.5)].filter((l) => l.el.style.visibility !== 'hidden');
    for (const p of parts) {
      p.el.classList.add('leaflet-zoom-animated');
      p.el.style.opacity = '';
      p.el.style.transformOrigin = '0 0';
      back.append(p.el);
    }
    const place = (center: L.LatLng, to: number) => {
      const corner = (map as L.Map & { _getNewPixelOrigin: (c: L.LatLng, z: number) => L.Point })._getNewPixelOrigin(center, to);
      for (const p of parts) {
        const scale = 2 ** (to - p.z);
        const at = p.origin.multiplyBy(scale).subtract(corner);
        p.el.style.transform = `translate3d(${at.x}px,${at.y}px,0) scale(${scale})`;
      }
    };
    const redraw = () => place(map.getCenter(), map.getZoom());
    const animate = (e: L.ZoomAnimEvent) => place(e.center, e.zoom);
    const timer = window.setInterval(() => {
      if (holes()) return;
      window.clearInterval(timer);
      window.setTimeout(done, 300); // Leaflet fades its tiles in
    }, 200);
    const done = () => {
      if (clearRest === done) clearRest = undefined;
      window.clearInterval(timer);
      map.off('zoom viewreset', redraw).off('zoomanim', animate as L.LeafletEventHandlerFn).off('unload', done);
      back.remove();
    };
    map.on('zoom viewreset', redraw).on('zoomanim', animate as L.LeafletEventHandlerFn).on('unload', done);
    clearRest = done;
    redraw();
  };
  const follow = () => {
    const by = map.latLngToContainerPoint(center).subtract(size.divideBy(2));
    aside = Math.abs(by.x) + Math.abs(by.y) > 2 ? by : L.point(0, 0); // Leaflet rounds
    draw(seen, 0);
  };
  return { step, stop, leave, follow };
}
