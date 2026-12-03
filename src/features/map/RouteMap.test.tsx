// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SIGNAL_SETTINGS, signalKey } from '../../shared/signals';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE, SAMPLE_THRILLING_ROUTE } from '../../shared/fixtures/routes';
import type { DrivingCue, Waypoint } from '../../shared/types';
import { useAppStore } from '../../state/store';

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
/** The Leaflet map behind the most recently rendered RouteMap. */
function mapOf(): import('leaflet').Map {
  if (!lastMap) throw new Error('no map');
  return lastMap;
}

const initialStore = useAppStore.getState();

beforeEach(() => {
  useAppStore.setState(initialStore, true);
  useAppStore.setState({ signals: { ...DEFAULT_SIGNAL_SETTINGS, overrides: {} } });
});

afterEach(() => cleanup());

const cues: DrivingCue[] = [
  { id: 'c1', kind: 'coast', atDistanceM: 1000, lat: 37.4500, lng: -122.17, title: 'Lift off early', detail: 'Coast to the light.' },
  { id: 'c2', kind: 'accelerate', atDistanceM: 4000, lat: 37.46, lng: -122.2, title: 'Merge briskly', detail: 'Match freeway speed.' },
];

const waypoints: Waypoint[] = [
  { id: 'a', kind: 'start', label: 'Palo Alto', lat: 37.4419, lng: -122.143 },
  { id: 'b', kind: 'end', label: 'San Mateo', lat: 37.5507, lng: -122.3138 },
];

describe('RouteMap (contract used by the plan view)', () => {
  it('draws routes, traffic, cues and a legend', async () => {
    const onCueClick = vi.fn();
    const onSelectRoute = vi.fn();
    const { container } = render(
      <RouteMap
        routes={[SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE]}
        selectedRouteId="sample-eco"
        onSelectRoute={onSelectRoute}
        cues={cues}
        activeCueId="c1"
        onCueClick={onCueClick}
        waypoints={waypoints}
        showTraffic
        height={300}
      />,
    );
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    expect(container.querySelector('.rm')).toHaveStyle({ height: '300px' });
    expect(container.querySelectorAll('path.rm-route--selected')).toHaveLength(1);
    expect(container.querySelectorAll('path.rm-route--alt')).toHaveLength(1);
    expect(container.querySelector('path.rm-traffic--queuing')).not.toBeNull();

    // Legend lists what is on the map.
    expect(screen.getByText('Selected route')).toBeInTheDocument();
    expect(screen.getByText(/Alternative/)).toBeInTheDocument();
    expect(screen.getByText(/Queuing/)).toBeInTheDocument();
    expect(screen.getByText('Coast')).toBeInTheDocument();

    // Cue markers are titled, colored by kind, and report clicks. They are not tab stops
    // (a long route has hundreds); the cue list is the keyboard path.
    const coast = screen.getByTitle('Coast: Lift off early');
    expect(coast.querySelector('.rm-cue--coast.is-active')).not.toBeNull();
    expect(coast).not.toHaveAttribute('tabindex');
    fireEvent.click(screen.getByTitle('Accelerate: Merge briskly'));
    expect(onCueClick).toHaveBeenCalledWith('c2');

    // The alternative's wide hit line is interactive and selects it.
    const hit = container.querySelector('path.rm-hit') as SVGPathElement;
    expect(hit.classList.contains('leaflet-interactive')).toBe(true);
    fireEvent.click(hit);
    expect(onSelectRoute).toHaveBeenCalledWith('sample-fastest');

    // Waypoint pins with roles; no traffic toggle without TomTom.
    expect(screen.getByTitle('Start: Palo Alto')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /live traffic/i })).toBeNull();
    expect(screen.getByText('Simulated traffic')).toBeInTheDocument();
  });

  it('keeps waypoint titles current and ignores empty slots', async () => {
    const { container, rerender } = render(
      <RouteMap waypoints={[waypoints[0], { id: 'x', kind: 'end', label: '', lat: NaN, lng: NaN }]} onWaypointMove={() => undefined} />,
    );
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    expect(container.querySelectorAll('.rm-pin')).toHaveLength(1);
    rerender(<RouteMap waypoints={[{ ...waypoints[0], label: '1 Main St, Palo Alto' }]} onWaypointMove={() => undefined} />);
    expect(screen.getByTitle('Start: 1 Main St, Palo Alto (drag to move)')).toBeInTheDocument();
  });

  it('renders traffic control markers for eco and thrilling routes', async () => {
    const { container, rerender } = render(
      <RouteMap routes={[SAMPLE_ECO_ROUTE, SAMPLE_THRILLING_ROUTE, SAMPLE_FASTEST_ROUTE]} selectedRouteId="sample-eco" />,
    );
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());

    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl--signal')).toHaveLength(6);
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl--stop-sign')).toHaveLength(1);
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl--all-way-stop')).toHaveLength(1);
    expect(container.querySelector('.leaflet-marker-icon .rm-ctrl--all-way-stop .rm-ctrl-4way')).toHaveTextContent('4-way');
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl--pedestrian-signal')).toHaveLength(1);
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl--yield')).toHaveLength(0);

    expect(screen.getByTitle('Traffic light at Alma St · Red ~40% · 30 s')).toBeInTheDocument();
    expect(screen.getByTitle('Stop sign at Waverley St')).toBeInTheDocument();
    expect(screen.getByTitle('4-way stop at Elm St')).toBeInTheDocument();
    expect(screen.getByTitle('Pedestrian light · Red ~15%')).toBeInTheDocument();

    rerender(<RouteMap routes={[SAMPLE_ECO_ROUTE, SAMPLE_THRILLING_ROUTE, SAMPLE_FASTEST_ROUTE]} selectedRouteId="sample-thrilling" />);
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl--yield')).toHaveLength(1);
    expect(screen.getByTitle('Yield sign at Kings Mountain Rd')).toBeInTheDocument();
  });

  it('opens a light popup on marker click, updates signal override, and clears it with Use default', async () => {
    const alma = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.crossStreet === 'Alma St')!;
    const almaKey = signalKey(alma);
    const onSignalOverride = vi.fn((key: string, redChance: number | undefined) => {
      useAppStore.getState().setSignalOverride(key, redChance);
    });

    const { container } = render(
      <RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" onSignalOverride={onSignalOverride} />,
    );
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());

    const marker = screen.getByTitle('Traffic light at Alma St · Red ~40% · 30 s');
    fireEvent.click(marker);

    const input = await screen.findByLabelText('Red chance %');
    expect(input).toHaveValue(40);
    // In Leaflet's popup pane, above the cue markers (not the lower rm-controls pane).
    expect(input.closest('.leaflet-popup-pane')).not.toBeNull();
    const useDefaultBtn = screen.getByRole('button', { name: 'Use default red chance for Traffic light at Alma St' });
    expect(useDefaultBtn).toBeDisabled();

    // Typing alone does not re-plan; Enter commits once.
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '8' } });
    fireEvent.change(input, { target: { value: '85' } });
    expect(onSignalOverride).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSignalOverride).toHaveBeenCalledTimes(1);
    expect(onSignalOverride).toHaveBeenCalledWith(almaKey, 0.85);
    expect(useAppStore.getState().signals.overrides[almaKey]).toBe(0.85);
    expect(screen.getByText('(custom)')).toBeInTheDocument();
    expect(useDefaultBtn).toBeEnabled();

    expect(screen.getByTitle('Traffic light at Alma St · Red 85% · 30 s (custom)')).toBeInTheDocument();

    fireEvent.click(useDefaultBtn);
    expect(onSignalOverride).toHaveBeenCalledWith(almaKey, undefined);
    expect(useAppStore.getState().signals.overrides[almaKey]).toBeUndefined();
    expect(screen.getByText('(default)')).toBeInTheDocument();
    expect(useDefaultBtn).toBeDisabled();
    expect(input).toHaveFocus();

    // The wait field sets and clears a per-light wait override.
    const wait = screen.getByLabelText('Wait (s)');
    expect(wait).toHaveValue(30);
    fireEvent.focus(wait);
    fireEvent.change(wait, { target: { value: '90' } });
    fireEvent.blur(wait);
    expect(useAppStore.getState().signals.waitOverrides[almaKey]).toBe(90);
    expect(screen.getByTitle('Traffic light at Alma St · Red ~40% · 90 s (custom)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use default wait for Traffic light at Alma St' }));
    expect(useAppStore.getState().signals.waitOverrides[almaKey]).toBeUndefined();
  });

  it('keeps an open control popup through pans/zooms and focuses it when opened from the keyboard', async () => {
    const { container } = render(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const marker = screen.getByTitle('Traffic light at Alma St · Red ~40% · 30 s');
    // Control markers stay keyboard reachable (they are capped at a few dozen).
    expect(marker).toHaveAttribute('tabindex', '0');
    fireEvent.keyPress(marker, { key: 'Enter', code: 'Enter', keyCode: 13, charCode: 13 });
    const input = await screen.findByLabelText('Red chance %');
    await waitFor(() => expect(input).toHaveFocus());

    // A view change (as autopan triggers) must not remount the marker and close its popup.
    const icons = [...container.querySelectorAll('.leaflet-marker-icon')];
    mapOf().fire('zoomend').fire('moveend');
    await waitFor(() => expect(screen.getByLabelText('Red chance %')).toBe(input));
    expect([...container.querySelectorAll('.leaflet-marker-icon')]).toEqual(icons);
  });

  it('maps a popup to the nearest cue when one setting key covers two lights', async () => {
    const alma = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.crossStreet === 'Alma St')!;
    const key = signalKey(alma);
    // The route comes back through the same intersection 400 m later (same ~11 m key).
    const twin = { ...alma, distanceM: alma.distanceM + 400 };
    const route = {
      ...SAMPLE_ECO_ROUTE,
      trafficControls: [...SAMPLE_ECO_ROUTE.trafficControls!, twin].sort((a, b) => a.distanceM - b.distanceM),
    };
    expect(signalKey(twin)).toBe(key);
    const lightCues: DrivingCue[] = [
      { id: 'first', kind: 'brake', atDistanceM: alma.distanceM - 50, lat: alma.lat, lng: alma.lng, title: 'First pass', detail: '', control: 'signal', controlKey: key },
      { id: 'second', kind: 'brake', atDistanceM: twin.distanceM - 40, lat: twin.lat, lng: twin.lng, title: 'Second pass', detail: '', control: 'signal', controlKey: key },
    ];
    const onCueClick = vi.fn();
    const { container } = render(<RouteMap routes={[route]} selectedRouteId="sample-eco" cues={lightCues} onCueClick={onCueClick} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());

    const markers = screen.getAllByTitle('Traffic light at Alma St · Red ~40% · 30 s');
    expect(markers).toHaveLength(2);
    fireEvent.click(markers[1]);
    expect(await screen.findByText(/Shared with 1 nearby light/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show in cue list' }));
    expect(onCueClick).toHaveBeenLastCalledWith('second');
  });

  it('does not touch unchanged markers on a re-plan (memoized positions, handlers and components)', async () => {
    const L = Leaflet;
    const setLatLng = vi.spyOn(L.Marker.prototype, 'setLatLng');
    const off = vi.spyOn(L.Marker.prototype, 'off');
    const onCueClick = vi.fn();
    const props = { routes: [SAMPLE_ECO_ROUTE], selectedRouteId: 'sample-eco', onCueClick };
    const { container, rerender } = render(<RouteMap {...props} cues={cues} signalSettings={DEFAULT_SIGNAL_SETTINGS} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    setLatLng.mockClear();
    off.mockClear();

    // A re-plan: new cue objects with the same content, new (unrelated) settings object.
    rerender(<RouteMap {...props} cues={cues.map((c) => ({ ...c }))} signalSettings={{ ...DEFAULT_SIGNAL_SETTINGS, overrides: {} }} />);
    expect(setLatLng).not.toHaveBeenCalled();
    expect(off).not.toHaveBeenCalled();

    // One light's override changes: only that marker updates (its icon), nothing is re-bound.
    const alma = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.crossStreet === 'Alma St')!;
    const setIcon = vi.spyOn(L.Marker.prototype, 'setIcon');
    rerender(
      <RouteMap {...props} cues={cues.map((c) => ({ ...c }))} signalSettings={{ ...DEFAULT_SIGNAL_SETTINGS, overrides: { [signalKey(alma)]: 0.9 } }} />,
    );
    expect(setIcon).toHaveBeenCalledTimes(1);
    expect(setLatLng).not.toHaveBeenCalled();
    expect(off).not.toHaveBeenCalled();
    expect(screen.getByTitle('Traffic light at Alma St · Red 90% · 30 s (custom)')).toBeInTheDocument();
    setLatLng.mockRestore();
    off.mockRestore();
    setIcon.mockRestore();
  });

  it('updates control markers when switching routes and unmounts cleanly', async () => {
    const routes = [SAMPLE_ECO_ROUTE, SAMPLE_THRILLING_ROUTE, SAMPLE_FASTEST_ROUTE];
    const { container, rerender, unmount } = render(<RouteMap routes={routes} selectedRouteId="sample-eco" />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());

    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl')).toHaveLength(9);

    rerender(<RouteMap routes={routes} selectedRouteId="sample-thrilling" />);
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl')).toHaveLength(5);
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl--yield')).toHaveLength(1);
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl--pedestrian-signal')).toHaveLength(0);

    rerender(<RouteMap routes={routes} selectedRouteId="sample-fastest" />);
    expect(container.querySelectorAll('.leaflet-marker-icon .rm-ctrl')).toHaveLength(0);

    expect(() => unmount()).not.toThrow();
  });
});
