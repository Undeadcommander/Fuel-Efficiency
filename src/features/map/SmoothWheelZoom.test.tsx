// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeWheelDeltaPx, wheelEventToZoomDelta } from './SmoothWheelZoom';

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
  vi.restoreAllMocks();
  cleanup();
});

describe('SmoothWheelZoom delta math', () => {
  it('normalizes pixel, line, and page wheel deltas and clamps extreme spikes', () => {
    expect(normalizeWheelDeltaPx({ deltaY: 100, deltaMode: 0 })).toBe(100);
    expect(normalizeWheelDeltaPx({ deltaY: 3, deltaMode: 1 })).toBe(96);
    expect(normalizeWheelDeltaPx({ deltaY: 1, deltaMode: 2 })).toBe(240); // clamped
    expect(normalizeWheelDeltaPx({ deltaY: -999, deltaMode: 0 })).toBe(-240);
  });

  it('maps wheel notches and ctrl+wheel trackpad pinches to responsive zoom deltas', () => {
    const notchIn = wheelEventToZoomDelta({ deltaY: -100, deltaMode: 0, ctrlKey: false });
    expect(notchIn).toBeGreaterThan(0.7);
    expect(notchIn).toBeLessThan(0.9);
    expect(wheelEventToZoomDelta({ deltaY: 100, deltaMode: 0, ctrlKey: false })).toBeCloseTo(-notchIn, 6);

    const pinchIn = wheelEventToZoomDelta({ deltaY: -10, deltaMode: 0, ctrlKey: true });
    expect(pinchIn).toBeCloseTo(0.12, 6);
  });
});

describe('SmoothWheelZoom map integration', () => {
  it('accumulates rapid wheel ticks without dropping events and settles with zoomend', async () => {
    let now = 0;
    const queue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queue.push(cb);
      return queue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const { container } = render(<RouteMap height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    vi.spyOn(map, 'getSize').mockReturnValue(Leaflet.point(800, 500));
    const startZoom = map.getZoom();
    const zoomEnds = vi.fn();
    map.on('zoomend', zoomEnds);

    const el = map.getContainer();
    // Fire 4 quick wheel clicks in succession while stepping frames by 16 ms each.
    for (let i = 0; i < 4; i++) {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 400, clientY: 250, bubbles: true, cancelable: true }));
      now += 16;
      const cb = queue.shift();
      cb?.(now);
    }

    // Zoom should already have advanced significantly mid-gesture (no 250ms lock).
    expect(map.getZoom()).toBeGreaterThan(startZoom + 1.5);

    // Drain remaining ease-out frames; should settle promptly within ~10 frames (~160ms) and fire zoomend once.
    let settleFrames = 0;
    while (queue.length > 0 && settleFrames < 20) {
      now += 16;
      settleFrames += 1;
      queue.shift()?.(now);
    }
    expect(settleFrames).toBeLessThanOrEqual(12);
    expect(zoomEnds).toHaveBeenCalledTimes(1);
    expect(map.getZoom()).toBeGreaterThan(startZoom + 2.5);
  });

  it('reverses direction immediately when wheel direction flips mid-gesture', async () => {
    let now = 0;
    const queue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queue.push(cb);
      return queue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const { container } = render(<RouteMap height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    vi.spyOn(map, 'getSize').mockReturnValue(Leaflet.point(800, 500));
    map.setZoom(10, { animate: false });

    const el = map.getContainer();
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, clientX: 400, clientY: 250, bubbles: true, cancelable: true }));
    now += 16;
    queue.shift()?.(now);
    const peakZoom = map.getZoom();
    expect(peakZoom).toBeGreaterThan(10);

    // Immediately reverse direction: the very next frame must zoom out below peakZoom.
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, clientX: 400, clientY: 250, bubbles: true, cancelable: true }));
    now += 16;
    queue.shift()?.(now);
    expect(map.getZoom()).toBeLessThan(peakZoom);
  });

  it('commits the in-flight zoom (non-pinch move + zoomend) when a drag starts mid-gesture', async () => {
    let now = 0;
    const queue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queue.push(cb);
      return queue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const { container } = render(<RouteMap height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = lastMap!;
    vi.spyOn(map, 'getSize').mockReturnValue(Leaflet.point(800, 500));
    map.setZoom(10, { animate: false });
    const zoomEnds = vi.fn();
    map.on('zoomend', zoomEnds);
    const move = vi.spyOn(map as unknown as { _move: (...a: unknown[]) => unknown }, '_move');

    const el = map.getContainer();
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, clientX: 400, clientY: 250, bubbles: true, cancelable: true }));
    now += 16;
    queue.shift()?.(now);
    const midZoom = map.getZoom();
    expect(midZoom).toBeGreaterThan(10);
    expect(zoomEnds).not.toHaveBeenCalled();

    // The user grabs the map before the ease-out finishes.
    map.fire('dragstart');
    expect(zoomEnds).toHaveBeenCalledTimes(1);
    // Layers must see a normal (non-pinch) move at the zoom reached, or vectors and tiles keep the pre-zoom projection.
    const last = move.mock.calls[move.mock.calls.length - 1];
    expect(last[1]).toBeCloseTo(midZoom, 6);
    expect(last[2]).toBeUndefined();
    expect(map.getZoom()).toBeCloseTo(midZoom, 6);

    // The stale frame callback is a no-op and the gesture does not settle a second time.
    while (queue.length) queue.shift()?.((now += 16));
    expect(zoomEnds).toHaveBeenCalledTimes(1);
    expect(map.getZoom()).toBeCloseTo(midZoom, 6);
  });
});
