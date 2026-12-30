// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import L from 'leaflet';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addBacking, loadWhileMoving } from './BackingLayer';

const env = vi.hoisted(() => ({ tomtom: true, dark: false }));
vi.mock('./mapEnv', async (orig) => ({
  ...(await orig<typeof import('./mapEnv')>()),
  useMapProviders: () => ({ status: 'ready', tomtom: env.tomtom }),
  useIsDark: () => env.dark,
}));

// jsdom reports no 3D transforms, and Leaflet then rounds every zoom; the real map settles on fractions.
(L.Browser as { any3d: boolean }).any3d = true;

beforeEach(() => {
  Object.assign(env, { tomtom: true, dark: false });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const parts = (img: HTMLImageElement) => /tiles\/([a-z-]+)\/(\d+)\/(\d+)\/(\d+)\.png/.exec(img.src)!;
function alone(zoom: number) {
  const box = document.body.appendChild(document.createElement('div'));
  const map = L.map(box, { center: [39, -95], zoom, zoomSnap: 0, minZoom: 2, maxZoom: 19, fadeAnimation: false, zoomAnimation: false });
  const remove = addBacking(map, '/api/tiles/basemap/{z}/{x}/{y}.png', () => undefined);
  const imgs = () => [...box.querySelectorAll<HTMLImageElement>('.rm-backing img')];
  return { map, imgs, remove };
}

it.each([
  [2, 0],
  [2.49, 0],
  [2.76, 1],
  [11.5, 10],
  [12.4, 10],
  [19, 17],
])('at zoom %s asks for real tiles of zoom %s, and keeps them', (zoom, z) => {
  const { map, imgs, remove } = alone(zoom);
  const first = imgs();
  expect(first.length).toBeGreaterThan(0);
  for (const img of first) {
    const [, layer, tz, x, y] = parts(img);
    expect(layer).toBe('basemap');
    expect(Number(tz)).toBe(z);
    expect(Math.max(Number(x), Number(y))).toBeLessThan(2 ** z);
    expect(img.fetchPriority).toBe('low');
  }
  map.panBy([5, 5], { animate: false });
  expect(first.every((img) => img.isConnected)).toBe(true);
  remove();
  expect(imgs()).toHaveLength(0);
});

it('reaches half a screen past every edge', () => {
  const { map, imgs } = alone(12);
  const at = map.project(map.getCenter(), 12);
  const has = new Set(imgs().map((i) => parts(i).slice(3).join()));
  for (const [dx, dy] of [[-800, -600], [800, -600], [-800, 600], [799, 599]]) {
    expect(has).toContain([Math.floor((at.x + dx!) / 1024), Math.floor((at.y + dy!) / 1024)].join());
  }
});

it('zooming in, waits until that is over; zooming out, does not', () => {
  vi.useFakeTimers();
  const { map, imgs, remove } = alone(8);
  const asked: string[] = [];
  map.eachLayer((l) => void l.on('tileloadstart', (e) => asked.push(parts((e as L.TileEvent).tile as HTMLImageElement)[2]!)));
  const to = (z: number) => {
    const m = map as L.Map & { _move: (c: L.LatLng, z: number) => void; _moveEnd: (zoomed: boolean) => void };
    m._move(map.getCenter(), z); // as the wheel does
    m._moveEnd(true);
  };
  for (const z of [9.5, 11, 12.5, 13]) {
    to(z);
    vi.advanceTimersByTime(500);
  }
  expect(asked).toHaveLength(0);
  expect(imgs().length).toBeGreaterThan(0);
  vi.advanceTimersByTime(600);
  expect(new Set(asked)).toEqual(new Set(['11']));
  asked.length = 0;
  to(11.4);
  expect(new Set(asked)).toEqual(new Set(['9']));
  to(14);
  remove();
  vi.advanceTimersByTime(2000);
  expect(imgs()).toHaveLength(0);
  vi.useRealTimers();
});

it('after a big zoom in, does not wait longer because the map is moved', () => {
  vi.useFakeTimers();
  const { map, imgs } = alone(8);
  const m = map as L.Map & { _move: (c: L.LatLng, z: number) => void; _moveEnd: (zoomed: boolean) => void };
  m._move(map.getCenter(), 11);
  m._moveEnd(true);
  for (let i = 0; i < 6; i++) {
    vi.advanceTimersByTime(200);
    map.panBy([30, 0], { animate: false });
  }
  expect(imgs().some((i) => parts(i)[2] === '9')).toBe(true);
  vi.useRealTimers();
});

it('loads while the map moves, not at the zooms a pinch passes through', () => {
  vi.useFakeTimers();
  const { map } = alone(12);
  let asked = 0;
  map.eachLayer((l) => void l.on('tileloadstart', () => asked++));
  const m = map as L.Map & { _move: (c: L.LatLng, z: number, data?: object) => void; _rawPanBy: (by: L.Point) => void };
  for (const z of [10.5, 9, 7.5]) {
    m._move(map.getCenter(), z, { pinch: true });
    vi.advanceTimersByTime(300);
  }
  expect(asked).toBe(0);
  m._move(map.getCenter(), 12, { pinch: true });
  m._rawPanBy(L.point(3000, 0));
  map.fire('move');
  vi.advanceTimersByTime(300);
  expect(asked).toBeGreaterThan(0);
  vi.useRealTimers();
});

it('on a phone loads the basemap while the map is moved, not while it zooms', () => {
  const browser = L.Browser as { mobile: boolean };
  const was = browser.mobile;
  try {
    browser.mobile = true;
    const box = document.body.appendChild(document.createElement('div'));
    const map = L.map(box, { center: [39, -95], zoom: 12, zoomSnap: 0, fadeAnimation: false });
    const layer = L.tileLayer('/t/{z}/{x}/{y}.png', { updateWhenIdle: true, updateWhenZooming: false }).addTo(map);
    let asked = 0;
    layer.on('tileloadstart', () => asked++);
    const m = map as L.Map & { _rawPanBy: (by: L.Point) => void; _move: (c: L.LatLng, z: number, data: object) => void };
    const drag = () => {
      m._rawPanBy(L.point(600, 0));
      map.fire('move');
    };
    drag();
    expect(asked).toBe(0); // Leaflet's own way
    const stop = loadWhileMoving(map);
    m._move(map.getCenter(), 13.6, { pinch: true });
    expect(asked).toBe(0);
    m._move(map.getCenter(), 12, { pinch: true });
    drag();
    expect(asked).toBeGreaterThan(0);
    stop();
    asked = 0;
    drag();
    expect(asked).toBe(0);
    map.remove();
  } finally {
    browser.mobile = was;
  }
});

it('never makes others wait', () => {
  const { map } = alone(12);
  let any = false;
  map.eachLayer((l) => (any ||= (l as L.GridLayer).isLoading()));
  expect(any).toBe(false);
});

/** The whole map, on a page of its own. */
async function open() {
  vi.resetModules();
  const signals = await import('./mapDrawn');
  const { RouteMap } = await import('./RouteMap');
  const seen = { painted: false, left: false };
  void signals.mapPainted.then(() => (seen.painted = true));
  void signals.mapLeftOpening.then(() => (seen.left = true));
  const { container, rerender } = render(<RouteMap height={600} />);
  const wait = (ms = 30) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
  await wait();
  const all = (soft: boolean) => [...container.querySelectorAll<HTMLImageElement>('.leaflet-tile-pane img.leaflet-tile')].filter((i) => Boolean(i.closest('.rm-backing')) === soft);
  const answer = async (type: string, imgs: HTMLImageElement[]) => {
    act(() => imgs.forEach((i) => i.dispatchEvent(new Event(type))));
    await wait();
  };
  return { seen, wait, answer, sharp: () => all(false), soft: () => all(true), again: (h: number) => rerender(<RouteMap height={h} />) };
}

it('comes after the first view, under it, and says nothing about the map itself', async () => {
  const { seen, wait, answer, sharp, soft } = await open();
  await wait(900); // the traffic's wait for tiles is over: that is not a view yet
  expect(soft()).toHaveLength(0);
  await answer('load', sharp());
  await vi.waitFor(() => expect(soft().length).toBeGreaterThan(0));
  await answer('error', soft().slice(0, 1));
  await answer('load', soft().slice(1));
  expect(seen).toEqual({ painted: true, left: false });
  const z = (i: HTMLElement) => Number(i.closest<HTMLElement>('.leaflet-layer')!.style.zIndex);
  expect(z(soft()[0]!)).toBeLessThan(z(sharp()[0]!));
});

it('waits for a connection', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const { wait, answer, sharp, soft } = await open();
  await answer('load', sharp());
  await wait(200);
  expect(soft()).toHaveLength(0);
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  await vi.waitFor(() => expect(soft().length).toBeGreaterThan(0));
});

it('changes with the theme', async () => {
  const { wait, answer, sharp, soft, again } = await open();
  await answer('load', sharp());
  await vi.waitFor(() => expect(soft().length).toBeGreaterThan(0));
  env.dark = true;
  again(601);
  await wait();
  await vi.waitFor(() => expect(soft().length).toBeGreaterThan(0));
  expect(soft().every((i) => parts(i)[1] === 'basemap-night')).toBe(true);
});

it.each([
  ['with OpenStreetMap', () => (env.tomtom = false)],
  ['on Save-Data', () => vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { connection: { saveData: true } }))],
  ['on 2G', () => vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { connection: { effectiveType: '2g' } }))],
])('is not there %s', async (_, set) => {
  set();
  const { seen, wait, answer, sharp, soft } = await open();
  await answer('load', sharp());
  await wait(100);
  expect(seen.painted).toBe(true);
  expect(soft()).toHaveLength(0);
});
