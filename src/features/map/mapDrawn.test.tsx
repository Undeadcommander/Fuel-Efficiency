// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import type { TileLayer } from 'leaflet';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const providers = vi.hoisted(() => ({ value: { status: 'ready', tomtom: false } }));
vi.mock('./mapEnv', async (orig) => ({ ...(await orig<typeof import('./mapEnv')>()), useMapProviders: () => providers.value }));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  providers.value = { status: 'ready', tomtom: false };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A fresh map (the promises settle once per page), with what has settled so far. */
async function open(props: Partial<import('./RouteMap').RouteMapProps> = {}) {
  const L = (await import('leaflet')).default;
  let map!: import('leaflet').Map;
  L.Map.addInitHook(function (this: import('leaflet').Map) {
    map = this;
  });
  // jsdom has no layout: without a size the map asks for hardly any tiles.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  const { mapDrawn, mapPainted, mapLeftOpening } = await import('./mapDrawn');
  const { RouteMap } = await import('./RouteMap');
  const seen = { drawn: false, painted: false, left: false };
  void mapDrawn.then(() => (seen.drawn = true));
  void mapPainted.then(() => (seen.painted = true));
  void mapLeftOpening.then(() => (seen.left = true));
  render(<RouteMap height={600} {...props} />);
  const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
  await wait();
  const tiles = () => {
    let base: TileLayer | undefined;
    map.eachLayer((l) => {
      if (l instanceof L.TileLayer && (l.options.zIndex ?? 1) === 1) base = l;
    });
    return [...base!.getContainer()!.querySelectorAll<HTMLImageElement>('img.leaflet-tile')];
  };
  const answer = async (type: 'load' | 'error', imgs = tiles()) => {
    act(() => imgs.forEach((img) => img.dispatchEvent(new Event(type))));
    await wait();
  };
  return { map, seen, wait, tiles, answer, height };
}

it.each([false, true])('is painted once every tile has its answer and one has loaded (TomTom: %s)', async (tomtom) => {
  providers.value = { status: 'ready', tomtom };
  const { seen, tiles, answer } = await open();
  const all = tiles();
  expect(all.length).toBeGreaterThan(2);
  await answer('load', all.slice(0, 1));
  expect(seen.painted).toBe(false);
  await answer('error', all.slice(1, 2));
  await answer('load', all.slice(2));
  expect(seen).toEqual({ drawn: true, painted: true, left: false });
});

it('is not painted when the wait for tiles is over, only when they come', async () => {
  const { seen, wait, answer } = await open();
  await wait(900);
  expect(seen).toMatchObject({ drawn: true, painted: false });
  await answer('load');
  expect(seen.painted).toBe(true);
});

it('is not painted when every tile failed, until one asked for again arrives', async () => {
  const { seen, wait, tiles, answer } = await open();
  await answer('error');
  await wait(900);
  expect(seen).toMatchObject({ drawn: true, painted: false });
  await answer('load', tiles().slice(0, 1));
  expect(seen.painted).toBe(true);
});

it('has not left the opening view by being set up or resized', async () => {
  const { map, seen, wait, height } = await open();
  height.mockReturnValue(500);
  act(() => void map.invalidateSize());
  expect(map.getSize().y).toBe(500);
  await wait(1500);
  expect(seen.left).toBe(false);
});

it.each<[string, (m: import('leaflet').Map) => void]>([
  ['moves', (m) => m.panBy([40, 0], { animate: false })],
  ['zooms', (m) => m.setZoom(m.getZoom() + 1, { animate: false })],
])('leaves the opening view when the map %s', async (_, go) => {
  const { map, seen, wait } = await open();
  expect(seen.left).toBe(false);
  act(() => go(map));
  await wait();
  expect(seen.left).toBe(true);
});

it.each<[string, Partial<import('./RouteMap').RouteMapProps>]>([
  ['the location', { initialCenter: { lat: 40, lng: -75 } }],
  ['a point', { waypoints: [{ lat: 40, lng: -75, label: 'A' }] as never }],
])('has left the opening view at once when it starts at %s', async (_, props) => {
  expect((await open(props)).seen.left).toBe(true);
});
