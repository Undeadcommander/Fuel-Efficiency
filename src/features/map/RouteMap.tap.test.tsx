// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ECO_ROUTE } from '../../shared/fixtures/routes';
import type { RouteCandidate } from '../../shared/types';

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

/** A straight east-west route at `lat`. */
function line(id: string, lat: number): RouteCandidate {
  const points = Array.from({ length: 21 }, (_, i) => ({ lat, lng: -122.2 + i * 0.01, distanceM: i * 885 }));
  return { ...SAMPLE_ECO_ROUTE, id, label: id, points };
}
const SELECTED = line('selected', 37.4);
const ALT = line('alt', 37.45);
const CONFIRM = { prompt: 'Move the search center here?', confirmLabel: 'Move center' };

async function mountMap(ui: React.ReactElement) {
  const result = render(ui);
  await waitFor(() => expect(result.container.querySelector('.leaflet-container')).not.toBeNull());
  const map = lastMap!;
  act(() => {
    map.setView([37.425, -122.1], 14, { animate: false });
  });
  return { ...result, map, el: map.getContainer() };
}

/** A map click `dy` pixels south of `route`'s middle, from a finger or a mouse. */
function tap(map: import('leaflet').Map, lat: number, dy: number, pointerType: 'touch' | 'mouse') {
  const containerPoint = map.latLngToContainerPoint([lat, -122.1]).add([0, dy]);
  const latlng = map.containerPointToLatLng(containerPoint);
  act(() => {
    map.fire('preclick', { latlng, containerPoint });
    map.fire('click', { latlng, containerPoint, originalEvent: { target: map.getContainer(), pointerType } });
  });
  return latlng;
}

describe('RouteMap: taps near a route line', () => {
  it('a finger tap that just misses an alternative picks it instead of moving the map point', async () => {
    const onSelectRoute = vi.fn();
    const onMapClick = vi.fn();
    const { map } = await mountMap(
      <RouteMap routes={[SELECTED, ALT]} selectedRouteId="selected" onSelectRoute={onSelectRoute} onMapClick={onMapClick} height={300} />,
    );
    tap(map, ALT.points[0].lat, 30, 'touch');
    expect(onSelectRoute).toHaveBeenCalledWith('alt');
    expect(onMapClick).not.toHaveBeenCalled();
  });

  it('a mouse click gets a smaller margin: 8 px off picks the route, 30 px off is a map click', async () => {
    const onSelectRoute = vi.fn();
    const onMapClick = vi.fn();
    const { map } = await mountMap(
      <RouteMap routes={[SELECTED, ALT]} selectedRouteId="selected" onSelectRoute={onSelectRoute} onMapClick={onMapClick} height={300} />,
    );
    tap(map, ALT.points[0].lat, 8, 'mouse');
    expect(onSelectRoute).toHaveBeenCalledWith('alt');
    expect(onMapClick).not.toHaveBeenCalled();

    onSelectRoute.mockClear();
    tap(map, ALT.points[0].lat, 30, 'mouse');
    expect(onSelectRoute).not.toHaveBeenCalled();
    expect(onMapClick).toHaveBeenCalledTimes(1);
  });

  it('a tap next to the selected route does nothing (it is already picked)', async () => {
    const onSelectRoute = vi.fn();
    const onMapClick = vi.fn();
    const { map } = await mountMap(
      <RouteMap routes={[SELECTED, ALT]} selectedRouteId="selected" onSelectRoute={onSelectRoute} onMapClick={onMapClick} height={300} />,
    );
    tap(map, SELECTED.points[0].lat, -20, 'touch');
    expect(onSelectRoute).not.toHaveBeenCalled();
    expect(onMapClick).not.toHaveBeenCalled();
  });

  it('picks near-missed alternatives on a map without onMapClick too (the drive plan)', async () => {
    const onSelectRoute = vi.fn();
    const { map } = await mountMap(<RouteMap routes={[SELECTED, ALT]} selectedRouteId="selected" onSelectRoute={onSelectRoute} height={300} />);
    tap(map, ALT.points[0].lat, 25, 'touch');
    expect(onSelectRoute).toHaveBeenCalledWith('alt');
  });
});

describe('RouteMap: touch tap confirmation', () => {
  const props = { routes: [SELECTED, ALT], selectedRouteId: 'selected', height: 300 };

  it('asks before reporting a finger tap, and reports the tapped point once confirmed', async () => {
    const onMapClick = vi.fn();
    const { map } = await mountMap(<RouteMap {...props} onSelectRoute={vi.fn()} onMapClick={onMapClick} touchClickConfirm={CONFIRM} />);
    const at = tap(map, SELECTED.points[0].lat, 200, 'touch');
    expect(onMapClick).not.toHaveBeenCalled();
    expect(await screen.findByText(CONFIRM.prompt)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Move center' }));
    expect(onMapClick).toHaveBeenCalledTimes(1);
    expect(onMapClick.mock.calls[0][0].lat).toBeCloseTo(at.lat, 9);
    expect(onMapClick.mock.calls[0][0].lng).toBeCloseTo(at.lng, 9);
    await waitFor(() => expect(screen.queryByText(CONFIRM.prompt)).toBeNull());
  });

  it('Cancel, or another tap on the map, only dismisses the prompt', async () => {
    const onMapClick = vi.fn();
    const { map } = await mountMap(<RouteMap {...props} onSelectRoute={vi.fn()} onMapClick={onMapClick} touchClickConfirm={CONFIRM} />);
    tap(map, SELECTED.points[0].lat, 200, 'touch');
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText(CONFIRM.prompt)).toBeNull());

    tap(map, SELECTED.points[0].lat, 200, 'touch');
    await screen.findByText(CONFIRM.prompt);
    tap(map, SELECTED.points[0].lat, 150, 'touch'); // the tap that closes the prompt opens no new one
    await waitFor(() => expect(screen.queryByText(CONFIRM.prompt)).toBeNull());
    expect(onMapClick).not.toHaveBeenCalled();
  });

  it('mouse clicks report at once, and a finger is recognized from the pointerdown when the click does not say', async () => {
    const onMapClick = vi.fn();
    const { map, el } = await mountMap(<RouteMap {...props} onMapClick={onMapClick} touchClickConfirm={CONFIRM} />);
    tap(map, SELECTED.points[0].lat, 200, 'mouse');
    expect(onMapClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(CONFIRM.prompt)).toBeNull();

    const down = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperty(down, 'pointerType', { value: 'touch' });
    act(() => {
      el.dispatchEvent(down);
    });
    const containerPoint = map.latLngToContainerPoint([SELECTED.points[0].lat, -122.1]).add([0, 200]);
    act(() => {
      map.fire('click', { latlng: map.containerPointToLatLng(containerPoint), containerPoint, originalEvent: { target: el } });
    });
    expect(onMapClick).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(CONFIRM.prompt)).toBeInTheDocument();
  });

  it('a finger tap whose click claims to be a mouse (iOS WebKit) still asks, and gets the finger-sized route margin', async () => {
    const onMapClick = vi.fn();
    const onSelectRoute = vi.fn();
    const { map, el } = await mountMap(
      <RouteMap {...props} onSelectRoute={onSelectRoute} onMapClick={onMapClick} touchClickConfirm={CONFIRM} />,
    );
    const fingerDown = () => {
      const down = new MouseEvent('pointerdown', { bubbles: true });
      Object.defineProperty(down, 'pointerType', { value: 'touch' });
      act(() => {
        el.dispatchEvent(down);
      });
    };
    // 24 px off the alternative: outside the mouse margin, inside the finger one.
    fingerDown();
    tap(map, ALT.points[0].lat, 24, 'mouse');
    expect(onSelectRoute).toHaveBeenCalledWith(ALT.id);
    expect(onMapClick).not.toHaveBeenCalled();

    fingerDown();
    tap(map, SELECTED.points[0].lat, 200, 'mouse');
    expect(onMapClick).not.toHaveBeenCalled();
    expect(await screen.findByText(CONFIRM.prompt)).toBeInTheDocument();

    // A real mouse press afterwards (touch laptop) goes back to acting at once.
    const mouseDown = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperty(mouseDown, 'pointerType', { value: 'mouse' });
    act(() => {
      el.dispatchEvent(mouseDown);
    });
    tap(map, SELECTED.points[0].lat, 200, 'mouse'); // dismisses the open prompt
    act(() => {
      el.dispatchEvent(mouseDown);
    });
    tap(map, SELECTED.points[0].lat, 200, 'mouse');
    expect(onMapClick).toHaveBeenCalledTimes(1);
  });

  it('the click from the prompt\'s own button (already unmounted by then) does not open a new prompt', async () => {
    const onMapClick = vi.fn();
    const { map } = await mountMap(<RouteMap {...props} onMapClick={onMapClick} touchClickConfirm={CONFIRM} />);
    tap(map, SELECTED.points[0].lat, 200, 'touch');
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    fireEvent.click(cancel);
    await waitFor(() => expect(cancel.isConnected).toBe(false));
    const containerPoint = map.latLngToContainerPoint([SELECTED.points[0].lat, -122.1]).add([0, 120]);
    act(() => {
      map.fire('click', { latlng: map.containerPointToLatLng(containerPoint), containerPoint, originalEvent: { target: cancel, pointerType: 'touch' } });
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(CONFIRM.prompt)).toBeNull();
    expect(onMapClick).not.toHaveBeenCalled();
  });

  it('drops an open prompt when confirming is switched off', async () => {
    const onMapClick = vi.fn();
    const { map, rerender } = await mountMap(<RouteMap {...props} onMapClick={onMapClick} touchClickConfirm={CONFIRM} />);
    tap(map, SELECTED.points[0].lat, 200, 'touch');
    await screen.findByText(CONFIRM.prompt);
    rerender(<RouteMap {...props} onMapClick={onMapClick} />);
    await waitFor(() => expect(screen.queryByText(CONFIRM.prompt)).toBeNull());
  });
});
