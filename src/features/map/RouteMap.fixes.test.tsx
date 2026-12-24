// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../shared/fixtures/routes';
import type { Waypoint } from '../../shared/types';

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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const wps: Waypoint[] = [
  { id: 'a', kind: 'start', label: 'Palo Alto', lat: 37.4419, lng: -122.143 },
  { id: 'b', kind: 'end', label: 'San Mateo', lat: 37.5507, lng: -122.3138 },
];

describe('RouteMap: alternative-route clicks', () => {
  it('picking an alternative does not also fire the map click (it would move the search center)', async () => {
    const onSelectRoute = vi.fn();
    const onMapClick = vi.fn();
    const { container } = render(
      <RouteMap
        routes={[SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE]}
        selectedRouteId="sample-eco"
        onSelectRoute={onSelectRoute}
        onMapClick={onMapClick}
        height={300}
      />,
    );
    await waitFor(() => expect(container.querySelector('path.rm-hit')).not.toBeNull());
    const hit = container.querySelector('path.rm-hit') as SVGPathElement;
    fireEvent.click(hit);
    expect(onSelectRoute).toHaveBeenCalledWith('sample-fastest');
    expect(onMapClick).not.toHaveBeenCalled();
  });
});

describe('RouteMap: fitting to entered points', () => {
  it('zooms in to a start/destination pair even when the US-wide view already contains them', async () => {
    const { container, rerender } = render(<RouteMap height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    vi.spyOn(map, 'getSize').mockReturnValue(Leaflet.point(800, 500));
    vi.spyOn(map, 'getZoom').mockReturnValue(4);
    vi.spyOn(map, 'getBounds').mockReturnValue(Leaflet.latLngBounds([20, -130], [50, -60]));
    vi.spyOn(map, 'getBoundsZoom').mockReturnValue(10);
    const fit = vi.spyOn(map, 'fitBounds').mockReturnValue(map);
    const fly = vi.spyOn(map, 'flyToBounds').mockReturnValue(map);

    rerender(<RouteMap waypoints={wps} height={300} />);
    await waitFor(() => expect(fit.mock.calls.length + fly.mock.calls.length).toBe(1));
  });

  it('leaves the view alone when it is already close to the fitted zoom', async () => {
    const { container, rerender } = render(<RouteMap height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    vi.spyOn(map, 'getSize').mockReturnValue(Leaflet.point(800, 500));
    vi.spyOn(map, 'getZoom').mockReturnValue(10);
    vi.spyOn(map, 'getBounds').mockReturnValue(Leaflet.latLngBounds([37, -123], [38, -122]));
    vi.spyOn(map, 'getBoundsZoom').mockReturnValue(11);
    const fit = vi.spyOn(map, 'fitBounds').mockReturnValue(map);
    const fly = vi.spyOn(map, 'flyToBounds').mockReturnValue(map);

    rerender(<RouteMap waypoints={wps} height={300} />);
    await new Promise((r) => setTimeout(r, 30));
    expect(fit).not.toHaveBeenCalled();
    expect(fly).not.toHaveBeenCalled();
  });
});

describe('RouteMap: pin numbering', () => {
  it('numbers a stop pin by its slot, not by the filled pins before it', async () => {
    const slots: Waypoint[] = [
      wps[0],
      { id: 's1', kind: 'stop', label: '', lat: NaN, lng: NaN }, // empty "Stop 1"
      { id: 's2', kind: 'stop', label: 'Redwood City', lat: 37.485, lng: -122.236 }, // form: "Stop 2"
      wps[1],
    ];
    const { container } = render(<RouteMap waypoints={slots} height={300} />);
    await waitFor(() => expect(container.querySelectorAll('.rm-pin').length).toBe(3));
    expect(container.querySelector('[title^="Stop 2: Redwood City"]')).not.toBeNull();
    expect(container.querySelector('[title^="Stop 1:"]')).toBeNull();
  });
});

describe('RouteMap: leaving the screen', () => {
  it('calls off a zoom that is still running, so its late timer does not touch the removed map', async () => {
    const { container, unmount } = render(<RouteMap height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap as unknown as { _animatingZoom: boolean; _onZoomTransitionEnd: () => void };
    map._animatingZoom = true;
    unmount();
    expect(map._animatingZoom).toBe(false);
    expect(() => map._onZoomTransitionEnd()).not.toThrow();
  });
});

describe('RouteMap: handed to another screen', () => {
  const covered = { left: 400, top: 80, bottom: 16 };
  async function onPlan() {
    const view = render(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" covered={covered} screen="plan" height={300} />);
    await waitFor(() => expect(view.container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    const set = vi.spyOn(map, 'setView');
    const fit = vi.spyOn(map, 'fitBounds');
    return { ...view, map, set, fit };
  }
  const pause = () => new Promise((r) => setTimeout(r, 90));

  it('stays where it is when that screen has nothing to show on it', async () => {
    const { rerender, set, fit } = await onPlan();
    rerender(<RouteMap covered={{ ...covered, left: 300 }} screen="drives" height={300} />);
    await pause();
    expect(set).not.toHaveBeenCalled();
    expect(fit).not.toHaveBeenCalled();
  });

  it('goes to what that screen shows, unless the map is only a backdrop there', async () => {
    const { rerender, set } = await onPlan();
    rerender(<RouteMap waypoints={wps} covered={covered} backdrop screen="car" height={300} />);
    await pause();
    expect(set).not.toHaveBeenCalled();
    rerender(<RouteMap area={{ center: { lat: 41, lng: -100 }, radiusM: 20_000 }} covered={covered} screen="drives" height={300} />);
    await pause();
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('draws the roads and tiles for where it is when a drag stops it on the way', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    const { rerender, map, unmount } = await onPlan();
    const own = (map as unknown as { _stop: () => void })._stop;
    const settled = vi.fn();
    map.on('zoomend', settled);
    rerender(<RouteMap area={{ center: { lat: 38, lng: -121 }, radiusM: 200_000 }} covered={covered} screen="drives" height={300} />);
    const from = map.getZoom();
    await waitFor(() => expect(Math.abs(map.getZoom() - from)).toBeGreaterThan(0.02));
    expect(settled).not.toHaveBeenCalled();
    const stop = () => (map as unknown as { _stop: () => void })._stop();
    stop(); // what Leaflet calls when a drag begins
    const at = map.getZoom();
    expect(settled).toHaveBeenCalledTimes(1);
    await pause();
    stop();
    expect(map.getZoom()).toBe(at);
    expect(settled).toHaveBeenCalledTimes(1);
    expect((map as unknown as { _stop: () => void })._stop).toBe(own);
    unmount();
    vi.restoreAllMocks();
  });
});
