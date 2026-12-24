// @vitest-environment jsdom
/** index.html draws the start screen's top bar before the JavaScript runs: it must match what App renders first. */
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import html from '../index.html?raw';

vi.mock('./api/client', () => ({ api: {}, getHealth: () => new Promise(() => {}) }));
vi.mock('./features/account/accountApi', () => ({ accountApi: { config: () => new Promise(() => {}) } }));
vi.mock('./features/route/useLocationGate', () => ({ prewarmLocation: () => undefined }));
vi.mock('./features/vehicle/vehicleApi', () => ({ prefetchMenus: () => undefined }));
vi.mock('./features/route/RoutePlanner', () => ({ RoutePlanner: () => <h1>Start</h1> }));

const { App } = await import('./App');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Tag, classes, attributes and text of a subtree, ignoring whitespace, order, generated ids and the boot-* classes. */
function outline(el: Element): unknown {
  const value = (a: Attr) =>
    a.name === 'class'
      ? a.value
          .split(/\s+/)
          .filter((c) => c && !c.startsWith('boot-'))
          .join(' ')
      : a.value.trim();
  return [
    el.localName,
    [...el.attributes]
      .filter((a) => a.name !== 'aria-controls')
      .map((a) => `${a.name}=${value(a)}`)
      .sort(),
    [...el.childNodes].flatMap((n) => (n instanceof Element ? [outline(n)] : n.textContent?.trim() ? [n.textContent.trim()] : [])),
  ];
}

it.each([
  ['desktop', '.boot-wide', false],
  ['phone', '.boot-narrow', true],
])('matches the first render of the %s top bar', (_, part, narrow) => {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: narrow && q.includes('max-width: 860px'),
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  const page = new DOMParser().parseFromString(html.replaceAll('%BASE_URL%', '/'), 'text/html');
  const { container } = render(<App />);
  expect(outline(page.querySelector(`#root ${part}`)!)).toEqual(outline(container.querySelector('.topbar')!));
});

it('has no inline styles or scripts, which the Content-Security-Policy blocks', () => {
  const page = new DOMParser().parseFromString(html, 'text/html');
  expect(page.querySelectorAll('[style], style, script:not([src])')).toHaveLength(0);
});
