import L from 'leaflet';

/** After these pauses, ms. The server turns requests down for a moment when there are very many of them. */
const RETRY_MS = [700, 1500, 3000, 6000, 12_000];
const tries = new WeakMap<HTMLElement, number>();
const covered = new WeakSet<HTMLElement>();
const MAX_UP = 3;

/** Covers a failed basemap tile with a coarser one until it loads or leaves, so zooming back or switching themes leaves no hole. */
function cover(img: HTMLImageElement, coords: L.Coords, layer: L.TileLayer & { _url?: string }): void {
  if (!layer._url || (layer.options.zIndex ?? 1) !== 1 || coords.z < 1 || !img.parentElement) return;
  covered.add(img);
  const sz = layer.getTileSize?.().x ?? 256;
  const wrap = document.createElement('div');
  wrap.className = 'rm-tile-fallback';
  const pos = img.style.transform ? `transform:${img.style.transform}` : `left:${img.style.left};top:${img.style.top}`;
  wrap.style.cssText = `width:${sz}px;height:${sz}px;${pos}`;
  const pic = new Image();
  pic.alt = '';
  let step = 0;
  let timer = 0;
  const drop = () => {
    window.clearTimeout(timer);
    covered.delete(img);
    img.removeEventListener('load', onLoad);
    layer.off('tileunload', onUnload).off('remove', drop);
    wrap.remove();
  };
  const onLoad = () => {
    timer = window.setTimeout(drop, 250);
  };
  const onUnload = (ev: L.TileEvent) => {
    if (ev.tile === img) drop();
  };
  const ask = () => {
    const pz = coords.z - ++step;
    if (step > MAX_UP || pz < 0) return drop();
    const scale = 2 ** step;
    const px = Math.floor(coords.x / scale);
    const py = Math.floor(coords.y / scale);
    const m = 2 ** pz;
    pic.style.cssText = `width:${sz * scale}px;height:${sz * scale}px;left:${-(coords.x - px * scale) * sz}px;top:${-(coords.y - py * scale) * sz}px`;
    pic.src = L.Util.template(layer._url!, { ...layer.options, s: 'a', r: '', x: ((px % m) + m) % m, y: py, z: pz });
  };
  pic.onerror = ask;
  wrap.append(pic);
  img.before(wrap);
  img.addEventListener('load', onLoad, { once: true });
  layer.on('tileunload', onUnload).on('remove', drop);
  ask();
}

/** Leaflet never asks again for a tile that failed: a hole in the map for good. On a layer's `tileerror`. */
export function retryTile(e: L.TileErrorEvent): void {
  const img = e.tile as HTMLImageElement;
  const n = tries.get(img) ?? 0;
  const { src } = img;
  if (!covered.has(img) && e.coords && e.target) cover(img, e.coords, e.target as L.TileLayer & { _url?: string });
  if (n >= RETRY_MS.length) return;
  tries.set(img, n + 1);
  // Not all at the same moment. Leaflet still listens to the image, and takes it from there.
  window.setTimeout(() => {
    if (img.isConnected && img.src === src) img.src = src;
  }, RETRY_MS[n] * (1 + Math.random() / 2));
}
