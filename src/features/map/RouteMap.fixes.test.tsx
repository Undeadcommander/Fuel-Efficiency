// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../shared/fixtures/routes';
import type { Waypoint } from '../../shared/types';
import { NARROW_QUERY } from '../../shell/useIsNarrow';
import { cutDissolve, motionLoaded } from './motion';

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

describe('RouteMap: the on-screen keyboard', () => {
  it('stays still when a keyboard resizes the page, and catches up after it', async () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)', addEventListener() {}, removeEventListener() {} }));
    let h = 700;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => h);
    const { container } = render(
      <>
        <input aria-label="Start" />
        <RouteMap height={300} />
      </>,
    );
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    await new Promise((r) => setTimeout(r, 20));
    const resized = vi.spyOn(lastMap!, 'invalidateSize');
    const input = container.querySelector('input')!;
    input.focus();
    h = 750;
    observers.forEach((cb) => cb());
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 50));
    expect(resized).not.toHaveBeenCalled();
    input.blur();
    await waitFor(() => expect(resized).toHaveBeenCalledWith({ pan: false }), { timeout: 1500 });
    vi.unstubAllGlobals();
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
    const go = vi.spyOn(map, 'setView').mockReturnValue(map);

    rerender(<RouteMap waypoints={wps} height={300} />);
    await waitFor(() => expect(go).toHaveBeenCalled());
    expect(go.mock.calls[0][1]).toBe(10);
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

describe('RouteMap: placing the start', () => {
  it('travels in from the whole country, seen in tiles of the levels between, and glides out', async () => {
    await motionLoaded;
    const { container, rerender } = render(<RouteMap height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    vi.spyOn(map, 'getSize').mockImplementation(() => Leaflet.point(800, 500));
    map.setView([39, -110], 4, { animate: false }); // the size it had did not come from here
    const from = map.getZoom();
    const queue: Array<(t: number) => void> = [];
    const frames = vi.spyOn(Leaflet.Util, 'requestAnimFrame').mockImplementation((fn) => queue.push(fn as (t: number) => void));
    const at = (t: number) => {
      queue.splice(0).forEach((fn) => fn(t));
      return map.getZoom();
    };
    rerender(<RouteMap waypoints={[wps[0]]} height={300} />);
    // Sharp at once under the picture of where it was, never through tiles many times too big.
    await waitFor(() => expect(map.getZoom()).toBe(12));
    expect(from).toBeLessThan(9);
    expect(container.querySelector('.rm-dissolve .rm-travel')).not.toBeNull();
    // Cut short it stops where it is on the way, not where it was going.
    cutDissolve();
    expect(map.getZoom()).toBeLessThan(from + 1);
    map.setView([wps[0].lat, wps[0].lng], 12, { animate: false });
    // A stop far away: a glide out to both.
    rerender(<RouteMap waypoints={[wps[0], { ...wps[1], lat: 40, lng: -115 }]} height={300} />);
    expect(container.querySelector('.rm-dissolve')).toBeNull();
    at(10_000);
    const halfway = at(10_900);
    expect(halfway).toBeLessThan(12);
    expect(halfway).toBeGreaterThan(5);
    at(20_000);
    expect(map.getZoom()).toBeLessThan(8);
    expect(map.getBounds().contains([40, -115])).toBe(true);
    // The stop taken away again before it is there: no zoom back in.
    const out = map.getZoom();
    rerender(<RouteMap waypoints={[wps[0]]} height={300} />);
    expect(container.querySelector('.rm-dissolve')).toBeNull();
    expect(map.getZoom()).toBe(out);
    rerender(<RouteMap height={300} />);
    rerender(<RouteMap waypoints={[wps[0]]} height={300} />);
    expect(container.querySelector('.rm-dissolve')).not.toBeNull();
    expect(map.getZoom()).toBe(12);
    // Taken away on the way there: it stops, too.
    rerender(<RouteMap height={300} />);
    expect(container.querySelector('.rm-dissolve')).toBeNull();
    expect(map.getZoom()).toBeLessThan(12);
    rerender(<RouteMap waypoints={[wps[0]]} height={300} />);
    expect(map.getCenter().lat).toBeCloseTo(wps[0].lat, 3);
    // Pressing Escape during a glide does not prevent removing a point from stopping it.
    map.setView([wps[0].lat, wps[0].lng], 12, { animate: false });
    rerender(<RouteMap waypoints={[wps[0], { ...wps[1], lat: 40, lng: -115 }]} height={300} />);
    at(30_000);
    const mid = at(30_500);
    expect(mid).toBeLessThan(12);
    fireEvent.keyDown(map.getContainer(), { key: 'Escape' });
    rerender(<RouteMap waypoints={[wps[0]]} height={300} />);
    const stoppedAt = map.getZoom();
    at(40_000);
    expect(map.getZoom()).toBe(stoppedAt);
    frames.mockRestore();
  });

  it('stops a running glide when the user starts dragging a waypoint pin', async () => {
    const onMove = vi.fn();
    const { container, rerender } = render(<RouteMap waypoints={[wps[0]]} onWaypointMove={onMove} height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    vi.spyOn(map, 'getSize').mockImplementation(() => Leaflet.point(800, 500));
    map.setView([wps[0].lat, wps[0].lng], 12, { animate: false });
    const east = map.getBounds().getEast();
    const queue: Array<(t: number) => void> = [];
    const frames = vi.spyOn(Leaflet.Util, 'requestAnimFrame').mockImplementation((fn) => queue.push(fn as (t: number) => void));
    const stop = vi.spyOn(map as unknown as { _stop: () => void }, '_stop');
    rerender(<RouteMap waypoints={[{ ...wps[0], lng: east + 0.02 }]} onWaypointMove={onMove} height={300} />);
    expect(queue.length).toBeGreaterThan(0);
    let marker: import('leaflet').Marker | undefined;
    map.eachLayer((l) => {
      if (l instanceof Leaflet.Marker) marker = l;
    });
    expect(marker).toBeDefined();
    stop.mockClear();
    marker!.fire('dragstart');
    expect(stop).toHaveBeenCalledTimes(1);
    // Dropping a dragged pin keeps the current view instead of re-fitting all waypoints.
    const moved = { ...wps[0], lat: wps[0].lat + 0.005 };
    marker!.fire('dragend');
    const zoomAfterDrop = map.getZoom();
    queue.length = 0;
    rerender(<RouteMap waypoints={[moved]} onWaypointMove={onMove} height={300} />);
    expect(queue.length).toBe(0);
    expect(map.getZoom()).toBe(zoomAfterDrop);
    frames.mockRestore();
  });
});

describe('RouteMap: on a phone', () => {
  it('dissolves to routes that are far off, but shows the way to a point the user placed', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === NARROW_QUERY, addEventListener() {}, removeEventListener() {} }));
    const { container, rerender } = render(<RouteMap height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    vi.spyOn(map, 'getSize').mockImplementation(() => Leaflet.point(390, 700));
    const from = map.getZoom();
    const frames = vi.spyOn(Leaflet.Util, 'requestAnimFrame').mockReturnValue(1);
    rerender(<RouteMap waypoints={[wps[0]]} height={300} />);
    await waitFor(() => expect(container.querySelector('.rm-dissolve')).not.toBeNull());
    expect(map.getZoom()).toBe(12);
    cutDissolve();
    map.setView([wps[0].lat, wps[0].lng], 12, { animate: false });
    // The next one a little further on: the map glides, and no picture hides that.
    const c = map.getBounds();
    rerender(<RouteMap waypoints={[{ ...wps[0], lat: wps[0].lat, lng: c.getEast() + 0.01 }]} height={300} />);
    expect(container.querySelector('.rm-dissolve')).toBeNull();
    rerender(<RouteMap routes={[SAMPLE_ECO_ROUTE]} height={300} />);
    expect(container.querySelector('.rm-dissolve')).not.toBeNull();
    expect(map.getZoom()).toBeGreaterThan(from + 2);
    frames.mockRestore();
    vi.unstubAllGlobals();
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
    cutDissolve();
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
