// @vitest-environment jsdom
/** The last screen, back after a reload until the app shows the same: saved by lastScreen.ts, shown by last-screen.js. */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CIVIC_2020 } from './shared/fixtures/vehicles';
import { shownMap } from './features/map/mapDrawn';
import { keepScreen, picture, watchLastScreen } from './lastScreen';
import { keepTripOnLeave, useAppStore } from './state/store';

const KEY = 'throttle-coach.last-screen.v1';
const page = document.documentElement;
const VIEW = { lat: 39, lng: -76, zoom: 9, moved: true };
const show = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined }));
  sessionStorage.clear();
  page.className = '';
  document.head.innerHTML = '<script type="module" src="/assets/index-1.js"></script>';
  document.body.innerHTML = '<div id="root"><div class="leaflet-container"><div class="leaflet-map-pane" style="left: 5px"><div class="leaflet-tile-pane"><img class="leaflet-tile leaflet-tile-loaded"></div></div></div><p class="title">2 h 6 min</p></div>';
  shownMap.current = { view: () => VIEW, show };
  show.mockClear();
  useAppStore.setState({
    step: 'route',
    vehicle: CIVIC_2020,
    waypoints: [
      { id: 'a', kind: 'start', label: 'Palo Alto', lat: 37.4419, lng: -122.143 },
      { id: 'b', kind: 'end', label: 'San Mateo', lat: 37.5507, lng: -122.3138 },
    ],
    routes: { status: 'idle', scored: [], userSelected: false },
    plan: undefined,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const leave = () => (keepTripOnLeave(), keepScreen());
const box = () => document.getElementById('last-screen');
/** What index.html runs on the next load. */
async function load() {
  page.className = '';
  for (const file of ['skip.js', 'last-screen.js']) new Function(readFileSync(`public/opening-map/${file}`, 'utf8'))();
  await vi.advanceTimersByTimeAsync(130);
}

it('is back at once, and goes when the app shows the same with the map where it was', async () => {
  leave();
  await load();
  // Until it is ready there must be nothing to paint, or the browser drops the old page and the screen flashes blank.
  expect(readFileSync('src/App.css', 'utf8')).toMatch(/\.last-screen:not\(\.last-screen-on\) \{\s*display: none;/);
  expect(page.classList.contains('last-screen-on')).toBe(true);
  expect(box()!.textContent).toContain('2 h 6 min');
  expect(box()!.querySelector<HTMLElement>('.leaflet-map-pane')!.style.left).toBe('5px');
  watchLastScreen();
  await vi.advanceTimersByTimeAsync(1000);
  expect(show).toHaveBeenCalledWith(VIEW);
  expect(box()).toBeNull();
  expect(page.className).not.toContain('last-screen');
});

it('waits for the plan, but not for ever', async () => {
  leave();
  await load();
  useAppStore.setState({ step: 'plan', routes: { status: 'loading', scored: [], userSelected: false } });
  watchLastScreen();
  await vi.advanceTimersByTimeAsync(4000);
  expect(box()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(4500);
  expect(box()).toBeNull();
  expect(page.className).not.toContain('last-screen');
});

it('goes the moment the user does something', async () => {
  leave();
  await load();
  window.dispatchEvent(new Event('pointerdown'));
  expect(box()).toBeNull();
});

it('is not shown for another version of the app, another window or an old visit', async () => {
  leave();
  const saved = sessionStorage.getItem(KEY)!;
  for (const change of [{ app: '/assets/index-2.js' }, { look: '1,1,false' }, { at: Date.now() - 3_700_000 }]) {
    sessionStorage.setItem(KEY, JSON.stringify({ ...JSON.parse(saved), ...change }));
    await load();
    expect(box()).toBeNull();
    expect(page.className).not.toContain('last-screen');
  }
  sessionStorage.setItem(KEY, '{oops');
  await load();
  expect(page.className).not.toContain('last-screen');
});

it('is not kept without a trip, for "Go for a drive" or for a plan that is not there yet', () => {
  leave();
  expect(sessionStorage.getItem(KEY)).not.toBeNull();
  for (const state of [{ step: 'drives' as const }, { step: 'plan' as const }, { step: 'route' as const, waypoints: [] }]) {
    useAppStore.setState(state);
    leave();
    expect(sessionStorage.getItem(KEY)).toBeNull();
  }
});

it('shares nothing with the app: no ids, radio groups, scripts, open dialogs or passwords', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<input id="a" name="step" type="radio"><input class="text"><input type="password"><canvas></canvas><dialog open>x</dialog><script></script>' +
    '<svg><linearGradient id="g"></linearGradient><path fill="url(#g)"></path></svg>';
  root.querySelector<HTMLInputElement>('#a')!.checked = true;
  root.querySelector<HTMLInputElement>('.text')!.value = 'Newark';
  root.querySelector<HTMLInputElement>('[type=password]')!.value = 'secret';
  const html = picture(root);
  expect(html).not.toMatch(/id="a"|name=|<canvas|<dialog|<script|secret| style=/);
  expect(html).toMatch(/checked/);
  expect(html).toContain('value="Newark"');
  expect(html).toContain('id="last-g"');
  expect(html).toContain('url(#last-g)');
});
