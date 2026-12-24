// @vitest-environment jsdom
/** The start screen's form must not depend on the map's download. */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => void vi.resetModules());
afterEach(cleanup);

it('shows a quiet placeholder, then the map', async () => {
  vi.doMock('./RouteMap', () => ({ RouteMap: () => <div>the map</div> }));
  const { LazyRouteMap } = await import('./LazyRouteMap');
  const { container } = render(<LazyRouteMap />);
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(await screen.findByText('the map')).toBeInTheDocument();
  // Next time it is there at once.
  cleanup();
  render(<LazyRouteMap />);
  expect(screen.getByText('the map')).toBeInTheDocument();
});

it('says so when the map cannot load, instead of taking the screen down', async () => {
  vi.doMock('./RouteMap', () => {
    throw new Error('Failed to fetch dynamically imported module');
  });
  const { LazyRouteMap } = await import('./LazyRouteMap');
  render(<LazyRouteMap />);
  expect(await screen.findByRole('alert')).toHaveTextContent("The map couldn't load. You can still type your trip.");
});
