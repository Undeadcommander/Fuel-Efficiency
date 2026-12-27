// @vitest-environment jsdom
import L from 'leaflet';
import { afterEach, expect, it, vi } from 'vitest';
import { travel } from './travel';

const images: HTMLImageElement[] = [];
afterEach(() => {
  images.length = 0;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

function start(still = L.point(200, 300), zoom = 4, pin: L.LatLngTuple = [39, -95]) {
  vi.stubGlobal('Image', function () {
    const img = document.createElement('img');
    images.push(img);
    return img;
  });
  const box = document.createElement('div');
  document.body.append(box);
  const map = L.map(box, { center: [39, -95], zoom, zoomSnap: 0 });
  vi.spyOn(map, 'getSize').mockImplementation(() => L.point(400, 800)); // Leaflet changes the point it gets
  L.tileLayer('/soft/{z}/{x}/{y}.png', { zIndex: 0 }).addTo(map); // the soft map under the basemap: never drawn from
  L.tileLayer('/t/{z}/{x}/{y}.png').addTo(map);
  images.length = 0;
  L.marker(pin).addTo(map);
  const old = document.createElement('div');
  const { step: go, stop, leave } = travel(map, old, map.getPane('mapPane')!.cloneNode(true) as HTMLElement, map.getCenter(), 12, still);
  const scale = () => Number(/scale\(([\d.]+)/.exec((old.firstElementChild as HTMLElement).style.transform)![1]);
  return { go, stop, leave, old, scale, map };
}
const run = (go: (t: number) => boolean, from: number, to: number) => {
  let there = false;
  for (let t = from; t <= to && !there; t += 16) there = go(t);
  return there;
};

it('asks for the levels on the way at once, and is there in under two seconds', () => {
  const { go, scale } = start();
  const levels = new Set(images.map((i) => Number(i.src.split('/').at(-3))));
  expect(images.every((i) => i.src.includes('/t/'))).toBe(true);
  expect(levels.has(12)).toBe(true);
  expect(levels.size).toBeGreaterThanOrEqual(4);
  images.forEach((i) => i.onload!(new Event('load')));
  expect(run(go, 1000, 1700)).toBe(false);
  expect(Math.log2(scale())).toBeGreaterThan(1); // on its way, not there
  expect(Math.log2(scale())).toBeLessThan(6);
  expect(run(go, 1716, 3000)).toBe(true);
  expect(scale()).toBeCloseTo(256);
});

it('brings the pin to where the map has it, from as far out as it goes', () => {
  const pin: L.LatLngTuple = [41.8781, -87.6298];
  const { go, old, map } = start(L.point(230, 200), 2, pin);
  images.forEach((i) => i.onload!(new Event('load')));
  const at = map.project(pin, 2).subtract(map.project([39, -95], 2)).add([200, 400]); // on the screen, not rounded
  expect(run(go, 1000, 5000)).toBe(true);
  const el = old.querySelector('.leaflet-marker-icon')!.parentElement!;
  const [, x, y] = /translate3d\((-?[\d.]+)px,\s*(-?[\d.]+)px/.exec(el.style.transform)!.map(Number);
  // (jsdom keeps six digits)
  expect(Math.abs(x - (230 + (at.x - 230) * 1024))).toBeLessThan(1);
  expect(Math.abs(y - (200 + (at.y - 200) * 1024))).toBeLessThan(1);
});

it('waits for late tiles rather than going on into a blur, but not for ever', () => {
  const { go, scale } = start();
  expect(run(go, 1000, 2600)).toBe(false);
  expect(Math.log2(scale())).toBeLessThan(4);
  expect(run(go, 2616, 9000)).toBe(true);
});

it('stops where it is, with what was drawn behind the map', () => {
  const { go, stop, scale, map } = start(L.point(230, 200));
  images.forEach((i) => i.onload!(new Event('load')));
  run(go, 1000, 1900);
  const z = 4 + Math.log2(scale());
  expect(z).toBeGreaterThan(5);
  stop();
  expect(Math.abs(map.getZoom() - z)).toBeLessThan(0.51); // whole levels only, without the 3D transforms jsdom lacks
  const rest = map.getPane('tilePane')!.querySelector('.rm-travel-rest')!;
  expect(rest.children.length).toBeGreaterThan(0);
  for (const el of rest.children) expect((el as HTMLElement).style.transformOrigin).toMatch(/^0(px)? 0(px)?/);
  map.remove();
  expect(rest.isConnected).toBe(false);
});

it('asks once more for a tile that failed, and never uncovers a hole one leaves', () => {
  vi.useFakeTimers();
  const { go, old } = start();
  const z = (i: HTMLImageElement) => Number(i.src.split('/').at(-3));
  const first = Math.min(...images.map(z));
  for (const i of images) if (z(i) !== first) i.onerror!(new Event('error'));
  vi.advanceTimersByTime(500);
  for (const i of images) if (z(i) === first) i.onload!(new Event('load'));
    else i.onerror!(new Event('error'));
  vi.useRealTimers();
  expect(images.filter((i) => z(i) !== first).every((i) => !i.isConnected && !old.contains(i))).toBe(true);
  expect(run(go, 1000, 9000)).toBe(true);
  const [from, low] = old.children as unknown as HTMLElement[];
  expect(from.style.visibility === 'hidden' && low.style.visibility === 'hidden').toBe(false);
});

it('stays behind the map where that has no tile on arrival, until it has', async () => {
  const { go, leave, map } = start();
  images.forEach((i) => i.onload!(new Event('load')));
  run(go, 1000, 5000);
  map.setView(map.getCenter(), 12, { animate: false });
  const tiles = map.getPane('tilePane')!;
  await vi.waitFor(() => expect(tiles.querySelector('.leaflet-tile')).not.toBeNull());
  leave();
  leave(); // only one at a time
  expect(tiles.querySelectorAll('.rm-travel-rest')).toHaveLength(1);
  for (const t of tiles.querySelectorAll('.leaflet-tile')) t.classList.add('leaflet-tile-loaded');
  await vi.waitFor(() => expect(tiles.querySelector('.rm-travel-rest')).toBeNull());
  map.remove();
});
