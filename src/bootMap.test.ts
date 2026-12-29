// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import html from '../index.html?raw';

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.className = '';
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined }));
  document.body.innerHTML = '<picture id="boot-map"></picture><div id="root"></div>';
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const shown = () => document.getElementById('boot-map') !== null;
async function start() {
  const drawn = await import('./features/map/mapDrawn');
  const { useAppStore } = await import('./state/store');
  const { watchBootMap } = await import('./bootMap');
  watchBootMap();
  return { ...drawn, useAppStore };
}

it('stays until the real map has faded in', async () => {
  const { markMapDrawn, markMapPainted } = await start();
  markMapDrawn(); // only stopped waiting for its tiles
  await vi.advanceTimersByTimeAsync(5000);
  expect(shown()).toBe(true);
  markMapPainted();
  await vi.advanceTimersByTimeAsync(200);
  expect(shown()).toBe(true);
  await vi.advanceTimersByTimeAsync(150);
  expect(shown()).toBe(false);
});

it('goes at once when the map moves', async () => {
  const { markMapLeftOpening } = await start();
  markMapLeftOpening();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown()).toBe(false);
});

it('goes with the start screen', async () => {
  const { useAppStore } = await start();
  useAppStore.setState({ step: 'vehicle' });
  expect(shown()).toBe(false);
});

it('goes when the window gets another size, not when a phone hides its bars', async () => {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined }));
  await start();
  window.innerHeight += 60;
  window.dispatchEvent(new Event('resize'));
  expect(shown()).toBe(true);
  window.innerWidth += 60;
  window.dispatchEvent(new Event('resize'));
  expect(shown()).toBe(false);
});

/** What index.html runs before the first paint on the next visit: does it leave the picture out? */
function skipped(): boolean {
  document.documentElement.className = '';
  new Function(readFileSync('public/opening-map/skip.js', 'utf8'))();
  return document.documentElement.classList.contains('no-boot-map');
}

it('is left out on the next visit when the map opened at the user', async () => {
  expect(skipped()).toBe(false);
  const { useAppStore } = await start();
  useAppStore.setState({ location: { status: 'in-us', position: { lat: 39.7, lng: -75.7 } } });
  expect(skipped()).toBe(true);
  expect(JSON.stringify({ ...localStorage })).not.toContain('39.7'); // never where
});

it('is back when the map opens on the country after all', async () => {
  localStorage.setItem('throttle-coach.opening-map.v1', JSON.stringify({ located: true }));
  const { markMapPainted } = await start();
  markMapPainted();
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(Date.now() + 86_400_001);
  expect(skipped()).toBe(false);
});

it('is left out while the map tiles are in the cache, for the same theme and width', async () => {
  const { markMapPainted } = await start();
  markMapPainted();
  await vi.advanceTimersByTimeAsync(0);
  expect(skipped()).toBe(true);
  const width = window.innerWidth;
  window.innerWidth = width + 100;
  expect(skipped()).toBe(false);
  window.innerWidth = width;
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  expect(skipped()).toBe(false);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.setSystemTime(Date.now() + 86_400_001);
  expect(skipped()).toBe(false);
});

it('does not count tiles of somewhere else as cached', async () => {
  const { markMapPainted, markMapLeftOpening } = await start();
  markMapLeftOpening();
  await vi.advanceTimersByTimeAsync(0);
  markMapPainted();
  await vi.advanceTimersByTimeAsync(0);
  expect(skipped()).toBe(false);
});

it('is left out when a reload brings back a trip, and with broken storage shows', () => {
  sessionStorage.setItem('throttle-coach.reload-trip.v1', '{}');
  expect(skipped()).toBe(true);
  sessionStorage.clear();
  localStorage.setItem('throttle-coach.opening-map.v1', '{oops');
  expect(skipped()).toBe(false);
});

it('is left out when a reload opens the map where the user had moved it', () => {
  sessionStorage.setItem('throttle-coach.map-view.v1', JSON.stringify({ at: Date.now() }));
  expect(skipped()).toBe(true);
  sessionStorage.setItem('throttle-coach.map-view.v1', JSON.stringify({ at: Date.now() - 3_600_001 }));
  expect(skipped()).toBe(false);
  sessionStorage.clear();
});

it('shows again once the cache was emptied, though the note is still there', () => {
  localStorage.setItem('throttle-coach.opening-map.v1', JSON.stringify({ located: true }));
  const src = 'https://x.test/opening-map/skip.js?v=2';
  const entry = { transferSize: 0, encodedBodySize: 900 };
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue({ src } as HTMLScriptElement);
  vi.stubGlobal('performance', { getEntriesByName: (name: string) => (name === src ? [entry] : []) });
  expect(skipped()).toBe(true); // from the cache
  entry.transferSize = 300;
  expect(skipped()).toBe(true); // checked with the server, not changed
  entry.transferSize = 1200;
  expect(skipped()).toBe(false); // downloaded
  sessionStorage.setItem('throttle-coach.reload-trip.v1', '{}');
  expect(skipped()).toBe(true); // a trip comes back: the map opens there
});

it('goes at any other height on a computer', async () => {
  await start();
  window.innerHeight += 60;
  window.dispatchEvent(new Event('resize'));
  expect(shown()).toBe(false);
});

it('has a light and a dark picture for every size', () => {
  const files = [...html.matchAll(/\/src\/(opening-map\/([a-z]+)-(light|dark)\.webp)/g)];
  expect(files.map((m) => `${m[2]}-${m[3]}`).sort()).toEqual(['phone', 'tablet', 'tall', 'desktop', 'wide'].flatMap((n) => [`${n}-dark`, `${n}-light`]).sort());
  for (const [, file] of files) expect(existsSync(`src/${file}`), file).toBe(true);
});

it('is placed with the numbers the map and the sheet use', () => {
  const css = readFileSync('src/App.css', 'utf8');
  const sheet = readFileSync('src/shell/Sheet.tsx', 'utf8');
  const map = readFileSync('src/features/map/mapShared.tsx', 'utf8');
  for (const line of ['SIDE_W = 600;', 'SIDE_COVER = 424;', 'SIDE_ROOM_W = 780;', 'ROW_H = 72;', 'TOP_COVER = 146;', 'THIRD_ROW_H = 60;', 'HALF = 0.54;']) expect(sheet).toContain(line);
  expect(readFileSync('src/features/route/RoutePlanner.tsx', 'utf8')).toContain('CARD_INSET = 556;');
  expect(map).toContain('US_CENTER: LatLng = { lat: 39.5, lng: -98.35 }');
  expect(map).toContain('Math.min(4, Math.log2((open * 360) / (256 * 58)))');
  for (const part of ['100vw - 556px', '100vw - 424px', '50vw + 212px', '50dvh + 73px', '50dvh + 103px', '(100dvh - 72px) * 0.54 - 146px']) expect(css).toContain(part);
});
