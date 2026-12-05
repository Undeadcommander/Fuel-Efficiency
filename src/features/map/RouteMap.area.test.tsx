// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ECO_ROUTE } from '../../shared/fixtures/routes';

vi.mock('./mapEnv', async (orig) => ({
  ...(await orig<typeof import('./mapEnv')>()),
  useMapProviders: () => ({ status: 'ready', tomtom: false }),
}));

const { RouteMap } = await import('./RouteMap');

const Leaflet = (await import('leaflet')).default;
let lastMap: import('leaflet').Map | undefined;
Leaflet.Map.addInitHook(function (this: import('leaflet').Map) {
  lastMap = this;
});

afterEach(() => cleanup());

const CENTER = { lat: 37.2358, lng: -121.9624 };

describe('RouteMap area prop (spirited drives)', () => {
  it('draws one non-interactive circle for the search radius', async () => {
    const { container } = render(<RouteMap area={{ center: CENTER, radiusM: 32_187 }} height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const circle = container.querySelector('path.rm-area');
    expect(circle).not.toBeNull();
    expect(circle?.classList.contains('leaflet-interactive')).toBe(false);
  });

  it('starts fitted to the area when there are no routes', async () => {
    const { container } = render(<RouteMap area={{ center: CENTER, radiusM: 32_187 }} height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    // jsdom has no layout (a 0x0 map), so check the view's center rather than its bounds.
    const c = lastMap!.getCenter();
    expect(c.lat).toBeCloseTo(CENTER.lat, 2);
    expect(c.lng).toBeCloseTo(CENTER.lng, 2);
  });

  it('draws nothing for an unusable area', async () => {
    const { container } = render(<RouteMap area={{ center: { lat: NaN, lng: 0 }, radiusM: 1000 }} routes={[SAMPLE_ECO_ROUTE]} height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    expect(container.querySelector('path.rm-area')).toBeNull();
  });

  it('refits when the radius changes and no routes are shown', async () => {
    const { container, rerender } = render(<RouteMap area={{ center: CENTER, radiusM: 10_000 }} height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const fit = vi.spyOn(lastMap!, 'fitBounds');
    rerender(<RouteMap area={{ center: CENTER, radiusM: 80_000 }} height={300} />);
    await waitFor(() => expect(fit).toHaveBeenCalled());
  });
});
