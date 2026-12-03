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

    // Cue markers are focusable, titled, colored by kind, and report clicks.
    const coast = screen.getByTitle('Coast: Lift off early');
    expect(coast.querySelector('.rm-cue--coast.is-active')).not.toBeNull();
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

    expect(screen.getByTitle('Traffic light at Alma St · Red ~40%')).toBeInTheDocument();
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

    const marker = screen.getByTitle('Traffic light at Alma St · Red ~40%');
    fireEvent.click(marker);

    const input = await screen.findByLabelText('Set %');
    expect(input).toHaveValue(40);
    const useDefaultBtn = screen.getByRole('button', { name: 'Use default' });
    expect(useDefaultBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: '85' } });
    expect(onSignalOverride).toHaveBeenCalledWith(almaKey, 0.85);
    expect(useAppStore.getState().signals.overrides[almaKey]).toBe(0.85);
    expect(screen.getByText('(custom)')).toBeInTheDocument();
    expect(useDefaultBtn).toBeEnabled();

    fireEvent.click(useDefaultBtn);
    expect(onSignalOverride).toHaveBeenCalledWith(almaKey, undefined);
    expect(useAppStore.getState().signals.overrides[almaKey]).toBeUndefined();
    expect(screen.getByText('(default)')).toBeInTheDocument();
    expect(useDefaultBtn).toBeDisabled();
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
