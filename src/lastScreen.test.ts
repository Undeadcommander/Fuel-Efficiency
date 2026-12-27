// @vitest-environment jsdom
/** The last screen, back after a reload until the app shows the same: saved by lastScreen.ts, shown by last-screen.js. */
import { skipScriptLast } from '../scripts/startupSize';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CIVIC_2020 } from './shared/fixtures/vehicles';
import { shownMap } from './features/map/mapDrawn';
import { keepScreen, picture, watchLastScreen } from './lastScreen';
import { bringingBack, keepTripOnLeave, useAppStore } from './state/store';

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
  useAppStore.setState({ step: 'plan', plan: {} as never });
  leave();
  await load();
  useAppStore.setState({ step: 'plan', plan: undefined, routes: { status: 'loading', scored: [], userSelected: false } });
  watchLastScreen();
  await vi.advanceTimersByTimeAsync(4000);
  expect(box()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(4500);
  expect(box()).toBeNull();
  expect(page.className).not.toContain('last-screen');
});

it('keeps the browser from painting before it is there, and asks for the styles the page does not have yet', async () => {
  const have = document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'stylesheet' }));
  have.setAttribute('href', '/assets/index.css');
  const later = document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'stylesheet' }));
  later.setAttribute('href', '/assets/plan.css');
  leave();
  later.remove(); // not in index.html
  await load();
  const links = [...document.querySelectorAll('link[blocking=render]')].map((l) => `${l.getAttribute('rel')} ${l.getAttribute('href')}`);
  expect(links).toEqual(['expect #last-screen-ready', 'stylesheet /assets/plan.css']);
  const html = readFileSync('index.html', 'utf8');
  expect(html.indexOf('last-screen.js')).toBeLessThan(html.indexOf('id="last-screen-ready"'));
  expect(html.indexOf('id="last-screen-ready"')).toBeLessThan(html.indexOf('id="boot-map"'));
  // One that fails is not left behind as if it were loaded, and the ordinary start follows.
  document.querySelector('link[href="/assets/plan.css"]')!.dispatchEvent(new Event('error'));
  expect(document.querySelector('link[href="/assets/plan.css"]')).toBeNull();
  expect(box()).toBeNull();
});

it('leaves out the styles of another version, which would stay over the new one, and those that never answer', async () => {
  const old = document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'stylesheet' }));
  old.setAttribute('href', '/assets/old.css');
  leave();
  old.remove();
  const saved = sessionStorage.getItem(KEY)!;
  sessionStorage.setItem(KEY, JSON.stringify({ ...JSON.parse(saved), app: '/assets/index-old.js' }));
  await load();
  expect(document.querySelector('link[href="/assets/old.css"]')).toBeNull();
  expect(page.className).not.toContain('last-screen');
  sessionStorage.setItem(KEY, saved);
  await load();
  expect(document.querySelector('link[href="/assets/old.css"]')).not.toBeNull();
  await vi.advanceTimersByTimeAsync(800);
  expect(document.querySelector('link[href="/assets/old.css"]')).toBeNull();
  expect(page.className).not.toContain('last-screen');
});

it('is built behind the page\'s own stylesheet, so the styles it adds win over that as they do in the app', () => {
  const css = '<link rel="stylesheet" crossorigin href="/assets/index.css">';
  const built = skipScriptLast(readFileSync('index.html', 'utf8').replace(/<link rel="stylesheet"[^>]*>/g, '').replace('</head>', `${css}</head>`));
  expect(built.match(/skip\.js/g)).toHaveLength(1);
  expect(built.indexOf(css)).toBeLessThan(built.indexOf('skip.js'));
  expect(built.indexOf('skip.js')).toBeLessThan(built.indexOf('</head>'));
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

it('is kept on every screen, with a trip or without', () => {
  for (const state of [{ step: 'drives' as const }, { step: 'vehicle' as const }, { step: 'plan' as const }, { step: 'route' as const, waypoints: [] }]) {
    sessionStorage.clear();
    useAppStore.setState(state);
    leave();
    expect(sessionStorage.getItem(KEY), state.step).not.toBeNull();
  }
});

it('stays while the drives are being brought back', async () => {
  useAppStore.setState({ step: 'drives' });
  leave();
  await load();
  bringingBack.add('drives');
  watchLastScreen();
  await vi.advanceTimersByTimeAsync(3000);
  expect(box()).not.toBeNull();
  bringingBack.clear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(box()).toBeNull();
});

it('stays when the window says "resize" without changing its size', async () => {
  leave();
  await load();
  window.dispatchEvent(new Event('resize'));
  expect(box()).not.toBeNull();
  vi.stubGlobal('innerWidth', 500);
  window.dispatchEvent(new Event('resize'));
  expect(box()).toBeNull();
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
