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
      <button type="button">Elsewhere</button>
      <RouteMap height={600} {...p} />
    </>
  );
  const { rerender, getByText } = render(ui(props));
  const wait = () => act(() => vi.advanceTimersByTimeAsync(4000));
  await wait();
  return {
    at: () => [map.getCenter().lat, map.getCenter().lng, map.getZoom()].map((n) => Math.round(n * 100) / 100),
    set: async (p: typeof props) => (rerender(ui(p)), await wait()),
    press: () => fireEvent.pointerDown(getByText('Elsewhere')),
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
  keep();
  expect((await open({ waypoints: [PALO_ALTO] })).at()).toEqual(THERE);
});

it.each([
  ['too old', { at: Date.now() - 3_600_001 }],
  ['another screen', { step: 'drives' }],
  ['broken', { lat: null }],
])('does not when it is %s', async (_, view) => {
  keep(view);
  expect((await open()).at()[2]).toBeLessThan(5);
});

it('stays for what comes back by itself, and goes where the user asks', async () => {
  keep();
  const page = await open();
  await page.set({ waypoints: [PALO_ALTO] }); // a location found meanwhile
  expect(page.at()).toEqual(THERE);
  page.press();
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
  page.press();
  await page.set({ routes: [SAMPLE_ECO_ROUTE], waypoints: [PALO_ALTO], screen: 'y' });
  expect(page.at()).toEqual(THERE);
  await page.set({ waypoints: [PALO_ALTO], screen: 'z' });
  expect(page.at()).not.toEqual(THERE);
});

it('is not kept when the user never moved the map', async () => {
  keep();
  const { map } = await open();
  act(() => void map.fire('recenter'));
  await act(() => vi.advanceTimersByTimeAsync(4000));
  (await import('./keptView')).keepView();
  expect(sessionStorage.getItem(KEPT_VIEW_KEY)).toBeNull();
});
