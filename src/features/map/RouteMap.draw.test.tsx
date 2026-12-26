// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GeoBounds } from '../../shared/types';
import { Dialog } from '../../shell/Dialog';

vi.mock('./mapEnv', async (orig) => ({
  ...(await orig<typeof import('./mapEnv')>()),
  useMapProviders: () => ({ status: 'ready', tomtom: false }),
}));

import { AreaDrawer } from './AreaDrawer';
const { RouteMap } = await import('./RouteMap');

const Leaflet = (await import('leaflet')).default;
let lastMap: import('leaflet').Map | undefined;
Leaflet.Map.addInitHook(function (this: import('leaflet').Map) {
  lastMap = this;
});

afterEach(() => cleanup());

const CENTER = { lat: 37.2358, lng: -121.9624 };
const BOUNDS: GeoBounds = { south: 37, west: -122.2, north: 37.5, east: -121.7 };

/** jsdom has no layout: map a client pixel straight to a lat/lng (x → lng, y → lat, y grows southward). */
const pointToLatLng = (x: number, y: number) => Leaflet.latLng(40 - y / 100, -100 + x / 100);

async function mountMap(ui: React.ReactElement) {
  const result = render(ui);
  await waitFor(() => expect(result.container.querySelector('.leaflet-container')).not.toBeNull());
  const map = lastMap!;
  vi.spyOn(map, 'mouseEventToLatLng').mockImplementation((e) => pointToLatLng((e as MouseEvent).clientX, (e as MouseEvent).clientY));
  const el = map.getContainer();
  return { ...result, map, el };
}

/** A pointer event (jsdom has no PointerEvent; the map only reads client coords, pointerId, isPrimary, button). */
function pointer(target: Element, type: string, x: number, y: number) {
  const ev = new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'pointerId', { value: 1 });
  Object.defineProperty(ev, 'isPrimary', { value: true });
  Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
  act(() => {
    target.dispatchEvent(ev);
  });
}

function drag(el: Element, from: [number, number], to: [number, number]) {
  pointer(el, 'pointerdown', ...from);
  pointer(el, 'pointermove', ...to);
  pointer(el, 'pointerup', ...to);
}

const layerCount = (map: import('leaflet').Map, ctor: new (...a: never[]) => unknown) => {
  let n = 0;
  map.eachLayer((l) => {
    if (l instanceof ctor) n += 1;
  });
  return n;
};

describe('RouteMap area.bounds', () => {
  it('draws a non-interactive rectangle (not a circle) when bounds are given', async () => {
    const { container, map } = await mountMap(<RouteMap area={{ center: CENTER, radiusM: 32_187, bounds: BOUNDS }} height={300} />);
    const path = container.querySelector('path.rm-area');
    expect(path).not.toBeNull();
    expect(path?.classList.contains('leaflet-interactive')).toBe(false);
    expect(layerCount(map, Leaflet.Rectangle)).toBe(1);
    expect(layerCount(map, Leaflet.Circle)).toBe(0);
  });

  it('falls back to the circle when the bounds are invalid', async () => {
    const bad = { south: 40, west: -100, north: 30, east: -90 };
    const { map } = await mountMap(<RouteMap area={{ center: CENTER, radiusM: 32_187, bounds: bad }} height={300} />);
    expect(layerCount(map, Leaflet.Rectangle)).toBe(0);
    expect(layerCount(map, Leaflet.Circle)).toBe(1);
  });

  it('starts fitted to the bounds and refits when they change', async () => {
    const { map, rerender } = await mountMap(<RouteMap area={{ center: CENTER, radiusM: 32_187, bounds: BOUNDS }} height={300} />);
    expect(map.getCenter().lat).toBeCloseTo(37.25, 1);
    expect(map.getCenter().lng).toBeCloseTo(-121.95, 1);
    const fit = vi.spyOn(map, 'fitBounds');
    rerender(<RouteMap area={{ center: CENTER, radiusM: 32_187, bounds: { ...BOUNDS, north: 38 } }} height={300} />);
    await waitFor(() => expect(fit).toHaveBeenCalled());
  });
});

describe('RouteMap draw mode', () => {
  it('disables map dragging while drawing and restores it afterwards', async () => {
    const onAreaDraw = vi.fn();
    const { map, el, rerender } = await mountMap(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={onAreaDraw} height={300} />);
    expect(map.dragging.enabled()).toBe(false);
    expect(map.boxZoom.enabled()).toBe(false);
    expect(el.classList.contains('rm-drawing')).toBe(true);

    rerender(<RouteMap height={300} />);
    expect(map.dragging.enabled()).toBe(true);
    expect(map.boxZoom.enabled()).toBe(true);
    expect(el.classList.contains('rm-drawing')).toBe(false);
  });

  it('does not re-enable dragging that was already off', async () => {
    const { map, rerender } = await mountMap(<RouteMap height={300} />);
    map.dragging.disable();
    rerender(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={vi.fn()} height={300} />);
    rerender(<RouteMap height={300} />);
    expect(map.dragging.enabled()).toBe(false);
  });

  it('reports corner-normalized bounds for a drag, whichever way it goes', async () => {
    const onAreaDraw = vi.fn();
    const { el } = await mountMap(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={onAreaDraw} height={300} />);

    drag(el, [100, 100], [200, 160]); // down-right
    expect(onAreaDraw).toHaveBeenCalledTimes(1);
    const a = onAreaDraw.mock.calls[0][0] as GeoBounds;
    expect(a.south).toBeCloseTo(38.4, 6);
    expect(a.north).toBeCloseTo(39, 6);
    expect(a.west).toBeCloseTo(-99, 6);
    expect(a.east).toBeCloseTo(-98, 6);

    drag(el, [200, 160], [100, 100]); // up-left gives the same box
    expect(onAreaDraw).toHaveBeenCalledTimes(2);
    expect(onAreaDraw.mock.calls[1][0]).toEqual(a);
  });

  it('ignores a drag under 12 px in either direction', async () => {
    const onAreaDraw = vi.fn();
    const { el, container } = await mountMap(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={onAreaDraw} height={300} />);
    drag(el, [100, 100], [105, 200]); // too narrow
    drag(el, [100, 100], [200, 105]); // too short
    drag(el, [100, 100], [100, 100]); // a click
    expect(onAreaDraw).not.toHaveBeenCalled();
    expect(container.querySelector('path.rm-area-draft')).toBeNull();
    drag(el, [100, 100], [112, 112]); // exactly 12 px counts
    expect(onAreaDraw).toHaveBeenCalledTimes(1);
  });

  it('shows a dashed preview while dragging and clears it on release and on cancel', async () => {
    const { el, container } = await mountMap(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={vi.fn()} height={300} />);
    pointer(el, 'pointerdown', 100, 100);
    expect(container.querySelector('path.rm-area-draft')).toBeNull(); // nothing until it moves
    pointer(el, 'pointermove', 220, 190);
    // The preview updates once per animation frame, not on every pointermove.
    await waitFor(() => expect(container.querySelector('path.rm-area-draft')).not.toBeNull());
    const draft = container.querySelector('path.rm-area-draft');
    expect(draft?.classList.contains('leaflet-interactive')).toBe(false);

    pointer(el, 'pointercancel', 220, 190);
    expect(container.querySelector('path.rm-area-draft')).toBeNull();

    pointer(el, 'pointerdown', 100, 100);
    pointer(el, 'pointermove', 220, 190);
    await waitFor(() => expect(container.querySelector('path.rm-area-draft')).not.toBeNull());
    pointer(el, 'pointerup', 220, 190);
    expect(container.querySelector('path.rm-area-draft')).toBeNull();
  });

  it('coalesces pointermoves into one frame update, and a release cancels the pending frame', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame');
    const caf = vi.spyOn(window, 'cancelAnimationFrame');
    try {
      const { el, container } = await mountMap(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={vi.fn()} height={300} />);
      pointer(el, 'pointerdown', 100, 100);
      raf.mockClear();
      for (let i = 1; i <= 6; i++) pointer(el, 'pointermove', 100 + i * 20, 100 + i * 10);
      expect(raf).toHaveBeenCalledTimes(1); // six moves, one scheduled frame
      pointer(el, 'pointerup', 220, 160); // release before the frame runs
      expect(caf).toHaveBeenCalled();
      await new Promise((r) => setTimeout(r, 50));
      expect(container.querySelector('path.rm-area-draft')).toBeNull(); // the stale frame never drew a preview
    } finally {
      raf.mockRestore();
      caf.mockRestore();
    }
  });

  it('ignores presses that start on a map control', async () => {
    const onAreaDraw = vi.fn();
    const { el, container } = await mountMap(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={onAreaDraw} height={300} />);
    const zoomIn = container.querySelector('.leaflet-control-zoom-in')!;
    expect(zoomIn).not.toBeNull();
    pointer(zoomIn, 'pointerdown', 100, 100);
    pointer(el, 'pointermove', 300, 300);
    pointer(el, 'pointerup', 300, 300);
    expect(onAreaDraw).not.toHaveBeenCalled();
  });

  it('does not report map clicks in draw mode (but does outside it)', async () => {
    const onMapClick = vi.fn();
    const click = { latlng: Leaflet.latLng(37, -122) };
    const normal = await mountMap(<RouteMap onMapClick={onMapClick} height={300} />);
    normal.map.fire('click', click);
    expect(onMapClick).toHaveBeenCalledTimes(1);
    normal.unmount();

    onMapClick.mockClear();
    const drawing = await mountMap(<RouteMap onMapClick={onMapClick} AreaDrawer={AreaDrawer} onAreaDraw={vi.fn()} height={300} />);
    drawing.map.fire('click', click);
    expect(onMapClick).not.toHaveBeenCalled();
    expect(drawing.container.querySelector('.rm--pick')).toBeNull();
  });

  it('Escape clears the preview and calls onAreaDrawCancel', async () => {
    const onAreaDraw = vi.fn();
    const onAreaDrawCancel = vi.fn();
    const { el, container } = await mountMap(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={onAreaDraw} onAreaDrawCancel={onAreaDrawCancel} height={300} />);
    pointer(el, 'pointerdown', 100, 100);
    pointer(el, 'pointermove', 220, 190);
    await waitFor(() => expect(container.querySelector('path.rm-area-draft')).not.toBeNull());

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(onAreaDrawCancel).toHaveBeenCalledTimes(1);
    expect(container.querySelector('path.rm-area-draft')).toBeNull();

    pointer(el, 'pointerup', 220, 190); // the cancelled drag must not complete
    expect(onAreaDraw).not.toHaveBeenCalled();
  });

  it('leaves Escape to a dialog that is open over the map', async () => {
    const onAreaDrawCancel = vi.fn();
    const onClose = vi.fn();
    await mountMap(<RouteMap AreaDrawer={AreaDrawer} onAreaDraw={vi.fn()} onAreaDrawCancel={onAreaDrawCancel} height={300} />);
    const dialog = render(<Dialog title="Rate this drive" onClose={onClose}>Text</Dialog>);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onAreaDrawCancel).not.toHaveBeenCalled();

    dialog.unmount();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onAreaDrawCancel).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape outside draw mode', async () => {
    const onAreaDrawCancel = vi.fn();
    await mountMap(<RouteMap onAreaDrawCancel={onAreaDrawCancel} height={300} />);
    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(onAreaDrawCancel).not.toHaveBeenCalled();
  });
});
