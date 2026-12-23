// @vitest-environment jsdom
/** index.html draws the header and steps before the JavaScript runs: they must match what App renders first. */
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import html from '../index.html?raw';

vi.mock('./api/client', () => ({ api: {}, getHealth: () => new Promise(() => {}) }));
vi.mock('./features/account/accountApi', () => ({ accountApi: { config: () => new Promise(() => {}) } }));
vi.mock('./features/route/useLocationGate', () => ({ prewarmLocation: () => undefined }));
vi.mock('./features/vehicle/vehicleApi', () => ({ prefetchMenus: () => undefined }));
vi.mock('./features/vehicle/VehiclePicker', () => ({ VehiclePicker: () => <h2>Your car</h2> }));

const { App } = await import('./App');

afterEach(cleanup);

/** Tag, classes, attributes and text of a subtree, ignoring formatting whitespace and attribute order. */
function outline(el: Element): unknown {
  return [
    el.localName,
    [...el.attributes].map((a) => `${a.name}=${a.value.trim()}`).sort(),
    [...el.childNodes].flatMap((n) => (n instanceof Element ? [outline(n)] : n.textContent?.trim() ? [n.textContent.trim()] : [])),
  ];
}

it('matches the first render of the header and the steps', () => {
  const page = new DOMParser().parseFromString(html.replaceAll('%BASE_URL%', '/'), 'text/html');
  const { container } = render(<App />);
  for (const part of ['.app-header', '.stepper']) {
    expect(outline(page.querySelector(`#root ${part}`)!), part).toEqual(outline(container.querySelector(part)!));
  }
});

it('has no inline styles or scripts, which the Content-Security-Policy blocks', () => {
  const page = new DOMParser().parseFromString(html, 'text/html');
  expect(page.querySelectorAll('[style], style, script:not([src])')).toHaveLength(0);
});
