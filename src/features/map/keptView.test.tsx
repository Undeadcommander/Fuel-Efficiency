// @vitest-environment jsdom
/** After a reload the map starts where the user had moved it, and only the user takes it elsewhere. */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Waypoint } from '../../shared/types';
import { SAMPLE_ECO_ROUTE } from '../../shared/fixtures/routes';
import { KEPT_VIEW_KEY } from './keptView';

vi.mock('./mapEnv', async (orig) => ({ ...(await orig<typeof import('./mapEnv')>()), useMapProviders: () => ({ status: 'ready', tomtom: false }) }));

const point = (id: string, lat: number, lng: number): Waypoint => ({ id, kind: id === 'a' ? 'start' : 'end', label: id, lat, lng });
const PALO_ALTO = point('a', 37.4419, -122.143);
const VIEW = { lat: 40.1, lng: -75.3, zoom: 12, moved: true, step: 'route' };

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  sessionStorage.clear();
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const keep = (view: object = {}) => sessionStorage.setItem(KEPT_VIEW_KEY, JSON.stringify({ ...VIEW, at: Date.now(), about: 'w:', ...view }));

/** The page, just loaded. */
async function open(props: Partial<import('./RouteMap').RouteMapProps> = {}) {
  const L = (await import('leaflet')).default;
  let map!: import('leaflet').Map;
  L.Map.addInitHook(function (this: import('leaflet').Map) {
    map = this;
  });
  const { RouteMap } = await import('./RouteMap');
  const { keepView } = await import('./keptView');
  const ui = (p: typeof props) => (
    <>
      <RouteMap height={600} {...p} />
    </>
  );
  const { rerender } = render(ui(props));
  const wait = () => act(() => vi.advanceTimersByTimeAsync(4000));
  await wait();
  return {
    at: () => [map.getCenter().lat, map.getCenter().lng, map.getZoom()].map((n) => Math.round(n * 100) / 100),
    set: async (p: typeof props) => (rerender(ui(p)), await wait()),
    ask: (await import('./mapDrawn')).askMap,
    map,
    keepView,
  };
}
const THERE = [40.1, -75.3, 12];

it('starts there, with or without points', async () => {
  keep();
  expect((await open()).at()).toEqual(THERE);
  cleanup();
  vi.resetModules();
  keep({ about: 'w:37.44190,-122.14300' });
  expect((await open({ waypoints: [PALO_ALTO] })).at()).toEqual(THERE);
});

it.each([
  ['too old', { at: Date.now() - 3_600_001 }],
  ['another screen', { step: 'drives' }],
  ['broken', { lat: null }],
  ['broken in another way', { about: 5 }],
  ['from the future', { at: Date.now() + 60_000 }],
])('does not when it is %s', async (_, view) => {
  keep(view);
  expect((await open()).at()[2]).toBeLessThan(5);
});

it('stays for what comes back by itself, and goes where the user asks', async () => {
  keep();
  const page = await open();
  await page.set({ waypoints: [PALO_ALTO] }); // a location found meanwhile
  expect(page.at()).toEqual(THERE);
  page.ask();
  await page.set({ waypoints: [PALO_ALTO, point('b', 37.5507, -122.3138)] });
  expect(page.at()[0]).toBeCloseTo(37.5, 0);
});

it('stays when the plan comes back after the user already did something, but not for the next one', async () => {
  const { keepView, map } = await open({ routes: [SAMPLE_ECO_ROUTE], waypoints: [PALO_ALTO] });
  fireEvent.pointerDown(map.getContainer());
  act(() => void map.setView([40.1, -75.3], 12, { animate: false }));
  keepView();
  expect(JSON.parse(sessionStorage.getItem(KEPT_VIEW_KEY)!)).toMatchObject({ moved: true, about: expect.stringMatching(/^r:/) });

  cleanup();
  vi.resetModules();
  const page = await open({ waypoints: [PALO_ALTO], screen: 'x' });
  expect(page.at()).toEqual(THERE);
  page.ask();
  await page.set({ routes: [SAMPLE_ECO_ROUTE], waypoints: [PALO_ALTO], screen: 'y' });
  expect(page.at()).toEqual(THERE);
  await page.set({ waypoints: [PALO_ALTO], screen: 'z' });
  expect(page.at()).not.toEqual(THERE);
});

it('stays when the user pressed something that is not about the map', async () => {
  keep();
  const page = await open();
  fireEvent.click(page.map.getContainer().querySelector('.leaflet-control-zoom-in')!);
  fireEvent.click(page.map.getContainer().querySelector('.leaflet-control-zoom-out')!);
  fireEvent.click(document.body.appendChild(document.createElement('button')));
  await act(() => vi.advanceTimersByTimeAsync(1000));
  const there = page.at();
  expect(there[0]).toBeCloseTo(40.1, 1);
  await page.set({ waypoints: [PALO_ALTO] });
  expect(page.at()).toEqual(there);
});

it('goes to a route picked in the list, however it was picked', async () => {
  keep({ step: 'route', about: undefined });
  const page = await open({ routes: [SAMPLE_ECO_ROUTE] });
  expect(page.at()).toEqual(THERE);
  await page.set({ routes: [SAMPLE_ECO_ROUTE], focusRoute: { id: SAMPLE_ECO_ROUTE.id } });
  expect(page.at()[0]).toBeCloseTo(37.5, 0);
});

it('starts there with a location found before the map was there', async () => {
  keep();
  expect((await open({ waypoints: [PALO_ALTO] })).at()).toEqual(THERE);
});

it('goes to the plan the user asked for before the map was there, and to a point picked by then', async () => {
  keep({ about: 'w:37.44190,-122.14300' });
  const page = await open({ waypoints: [PALO_ALTO], screen: 'x' });
  expect(page.at()).toEqual(THERE);
  const { useAppStore } = await import('../../state/store');
  useAppStore.setState({ step: 'plan' });
  await page.set({ routes: [SAMPLE_ECO_ROUTE], waypoints: [PALO_ALTO], screen: 'y' });
  expect(page.at()[0]).toBeCloseTo(37.5, 0);
  cleanup();
  vi.resetModules();
  keep();
  (await import('./mapDrawn')).askMap();
  expect((await open({ waypoints: [PALO_ALTO] })).at()[0]).toBeCloseTo(37.4, 0);
});

it('is not kept when the user never moved the map', async () => {
  keep();
  const { map } = await open();
  act(() => void map.fire('recenter'));
  await act(() => vi.advanceTimersByTimeAsync(4000));
  (await import('./keptView')).keepView();
  expect(sessionStorage.getItem(KEPT_VIEW_KEY)).toBeNull();
});
