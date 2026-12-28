// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import type { LatLng } from '../../shared/types';
import { planInputsKey, restoreTripAfterReload, useAppStore } from '../../state/store';
import { importGpxText } from './GpxImport';
import { usePlannerUi } from './plannerStore';

// The Leaflet map is replaced by buttons that "click" known points.
let clickTargets: LatLng[] = [];
vi.mock('../map/RouteMap', () => ({
  RouteMap: (props: { onMapClick?: (p: LatLng) => void; waypoints?: unknown[] }) => (
    <div data-testid="map" data-count={props.waypoints?.length}>
      {clickTargets.map((p, i) => (
        <button key={i} type="button" onClick={() => props.onMapClick?.(p)}>
          map-click-{i}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('./geocodeApi', () => ({
  searchAddresses: vi.fn(async (q: string) =>
    q.toLowerCase().startsWith('1600')
      ? [
          { id: 'g1', label: 'Googleplex, 1600 Amphitheatre Pkwy, Mountain View, CA', kind: 'POI', lat: 37.422, lng: -122.084 },
          { id: 'g2', label: '1600 Pennsylvania Ave NW, Washington, DC', kind: 'Address', lat: 38.8977, lng: -77.0365 },
        ]
      : [],
  ),
  reverseGeocode: vi.fn(async (p: LatLng) => ({ ...p, label: `Street near ${p.lat.toFixed(2)}`, inUnitedStates: true })),
}));

const { RoutePlanner } = await import('./RoutePlanner');
const { resetLocationCache } = await import('./useLocationGate');

const PALO_ALTO = { lat: 37.4419, lng: -122.143 };
const SAN_MATEO = { lat: 37.5507, lng: -122.3138 };
const WINDSOR = { lat: 42.3, lng: -83.03 };

const planButton = () => screen.getByRole('button', { name: /plan my drive/i });

beforeEach(() => {
  clickTargets = [PALO_ALTO, SAN_MATEO];
  useAppStore.setState({
    vehicle: CIVIC_2020,
    waypoints: [],
    fixedPath: undefined,
    departAt: undefined,
    location: { status: 'unknown' },
    routes: { status: 'idle', scored: [], userSelected: false },
    tripUndo: undefined,
    planRoutes: vi.fn(async () => undefined),
  });
  usePlannerUi.setState({ gpx: undefined, departMode: 'now' });
});
afterEach(() => cleanup());

describe('RoutePlanner', () => {
  it('starts with labeled start/destination inputs and explains why planning is blocked', () => {
    render(<RoutePlanner />);
    expect(screen.getByRole('combobox', { name: /start/i })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /destination/i })).toBeInTheDocument();
    expect(planButton()).toBeDisabled();
    expect(screen.getByText(/Add a start and a destination/)).toBeInTheDocument();
  });

  it('says so when no car is picked, and opens the car list from there', async () => {
    useAppStore.setState({ vehicle: undefined });
    render(<RoutePlanner />);
    expect(screen.getByText('No car picked')).toBeInTheDocument();
    expect(planButton()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Pick car' }));
    expect(await screen.findByRole('button', { name: 'Your trip' })).toBeInTheDocument();
    act(() => useAppStore.setState({ vehicle: CIVIC_2020 }));
    expect(screen.queryByText('No car picked')).toBeNull();
  });

  it('fills start then destination from map clicks, refines labels, and plans', async () => {
    render(<RoutePlanner />);
    fireEvent.click(screen.getByText('map-click-0'));
    fireEvent.click(screen.getByText('map-click-1'));
    await waitFor(() => expect(screen.getByRole('combobox', { name: /destination/i })).toHaveValue('Street near 37.55'));
    expect(screen.getByRole('combobox', { name: /start/i })).toHaveValue('Street near 37.44');
    const wps = useAppStore.getState().waypoints;
    expect(wps.map((w) => w.kind)).toEqual(['start', 'end']);
    expect(planButton()).toBeEnabled();
    fireEvent.click(planButton());
    expect(useAppStore.getState().planRoutes).toHaveBeenCalledTimes(1);
  });

  it('locates a "Current location" start again when the reloaded trip is from somewhere else', async () => {
    const at = (p: LatLng) => {
      vi.stubGlobal('navigator', {
        ...navigator,
        onLine: true,
        permissions: { query: async () => ({ state: 'granted' }) },
        geolocation: { getCurrentPosition: (ok: (r: unknown) => void) => ok({ coords: { latitude: p.lat, longitude: p.lng } }) },
      });
      resetLocationCache();
      useAppStore.setState({ location: { status: 'unknown' } });
    };
    const start = (label: string) => {
      const waypoints = [{ id: 'a', ...PALO_ALTO, label, kind: 'start' }, { id: 'b', kind: 'end', label: '', lat: null, lng: null }];
      sessionStorage.setItem('throttle-coach.reload-trip.v1', JSON.stringify({ at: Date.now(), step: 'route', waypoints }));
      restoreTripAfterReload();
    };
    try {
      for (const [label, lat] of [['Current location (Old St)', SAN_MATEO.lat], ['Old St', PALO_ALTO.lat]] as const) {
        at(SAN_MATEO);
        start(label);
        render(<RoutePlanner />);
        await waitFor(() => expect(useAppStore.getState().location.status).toBe('in-us'));
        await act(async () => undefined);
        expect(useAppStore.getState().waypoints[0]!.lat).toBe(lat);
        cleanup();
      }
    } finally {
      vi.unstubAllGlobals();
      resetLocationCache();
    }
  });

  it('keeps its working look for a plan that just arrived, but not when an edit is undone', () => {
    const wps = [
      { id: 'a', ...PALO_ALTO, label: 'A', kind: 'start' as const },
      { id: 'b', ...SAN_MATEO, label: 'B', kind: 'end' as const },
    ];
    useAppStore.setState({ waypoints: wps });
    const inputsKey = planInputsKey(useAppStore.getState());
    const ready = (thrill: 'off') => ({
      status: 'ready' as const,
      response: { ...SAMPLE_ROUTE_RESPONSE },
      scored: [],
      userSelected: false,
      inputsKey,
      fetchedFor: { avoidHighways: false, avoidTolls: false, thrill },
    });
    const working = () => screen.queryByRole('button', { name: 'Cancel' }) !== null;
    vi.useFakeTimers();
    try {
      render(<RoutePlanner />);
      act(() => useAppStore.setState({ routes: ready('off') }));
      expect(working()).toBe(true);
      act(() => void vi.advanceTimersByTime(600));
      expect(working()).toBe(false);
      act(() => useAppStore.setState({ departAt: new Date(Date.now() + 86_400_000).toISOString() }));
      act(() => useAppStore.setState({ departAt: undefined }));
      expect(working()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows an inline error for a point outside the US and blocks planning', async () => {
    clickTargets = [PALO_ALTO, WINDSOR];
    render(<RoutePlanner />);
    fireEvent.click(screen.getByText('map-click-0'));
    fireEvent.click(screen.getByText('map-click-1'));
    expect(await screen.findByText('Outside the US, not supported')).toBeInTheDocument();
    expect(planButton()).toBeDisabled();
    expect(screen.getByText(/Move every point inside the United States/)).toBeInTheDocument();
  });

  it('shows the unsupported-area banner when the user is outside the US', () => {
    useAppStore.setState({ location: { status: 'outside-us', position: { lat: 43.65, lng: -79.38 } } });
    render(<RoutePlanner />);
    expect(screen.getByRole('alert')).toHaveTextContent('Unsupported area: route planning works only in the United States.');
  });

  it('shows a gentle message when location is denied', () => {
    useAppStore.setState({ location: { status: 'denied' } });
    render(<RoutePlanner />);
    expect(screen.getByText(/Location access is off/)).toBeInTheDocument();
  });

  it('selects a typeahead suggestion with the keyboard', async () => {
    render(<RoutePlanner />);
    const input = screen.getByRole('combobox', { name: /start/i });
    fireEvent.change(input, { target: { value: '1600 Amph' } });
    const list = await screen.findByRole('listbox', { name: /start suggestions/i });
    expect(within(list).getAllByRole('option')).toHaveLength(2);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useAppStore.getState().waypoints[0]).toMatchObject({ lat: 37.422, lng: -122.084, label: expect.stringMatching(/^Googleplex/) });
    expect(input).toHaveValue('Googleplex, 1600 Amphitheatre Pkwy, Mountain View, CA');
  });

  it('shows the empty state outside the listbox', async () => {
    render(<RoutePlanner />);
    fireEvent.change(screen.getByRole('combobox', { name: /destination/i }), { target: { value: 'zzzzqqq' } });
    const msg = await screen.findByText(/No US matches/);
    expect(msg.closest('[role="listbox"]')).toBeNull();
    expect(msg).toHaveAttribute('role', 'status');
  });

  it('adds, reorders and removes stops with buttons', () => {
    clickTargets = [PALO_ALTO, SAN_MATEO];
    render(<RoutePlanner />);
    fireEvent.click(screen.getByText('map-click-0'));
    fireEvent.click(screen.getByText('map-click-1'));
    fireEvent.click(screen.getByRole('button', { name: '+ Add stop' }));
    expect(useAppStore.getState().waypoints.map((w) => w.kind)).toEqual(['start', 'stop', 'end']);
    fireEvent.click(screen.getByRole('button', { name: 'Move destination up' }));
    expect(useAppStore.getState().waypoints[1]).toMatchObject(SAN_MATEO);
    fireEvent.click(screen.getByRole('button', { name: 'Remove destination' }));
    expect(useAppStore.getState().waypoints).toHaveLength(2);
  });

  it('offers to undo the last removed, moved or cleared point', () => {
    render(<RoutePlanner />);
    fireEvent.click(screen.getByText('map-click-0'));
    fireEvent.click(screen.getByText('map-click-1'));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear destination' }));
    expect(screen.getByText('Destination cleared.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(useAppStore.getState().waypoints[1]).toMatchObject(SAN_MATEO);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '+ Add stop' }));
    // An empty stop is nothing to miss.
    fireEvent.click(screen.getByRole('button', { name: 'Remove stop 1' }));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '+ Add stop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move destination up' }));
    expect(screen.getByText('Destination moved up.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove stop 1' }));
    expect(screen.getByText('Stop 1 removed.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(useAppStore.getState().waypoints).toHaveLength(3);
    expect(useAppStore.getState().waypoints[1]).toMatchObject(SAN_MATEO);
  });

  it('changes the car inside the card and comes back to the trip as it was left', async () => {
    render(<RoutePlanner />);
    const typed = () => screen.getByRole('combobox', { name: /start/i });
    fireEvent.change(typed(), { target: { value: 'Half an addr' } });
    fireEvent.click(screen.getByRole('button', { name: /Civic/ }));
    expect(await screen.findByRole('heading', { name: 'Change car' })).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /plan my drive/i })).toBeNull(); // the form waits, hidden
    fireEvent.click(screen.getByRole('button', { name: 'Your trip' }));
    expect(screen.queryByRole('heading', { name: 'Change car' })).toBeNull();
    expect(typed()).toHaveValue('Half an addr');
    expect(screen.getByRole('button', { name: /Civic/ })).toHaveFocus();
  });

  it('switches to a future departure time and rejects a past one', () => {
    render(<RoutePlanner />);
    act(() => {
      fireEvent.click(screen.getByLabelText('Depart at…'));
    });
    expect(useAppStore.getState().departAt).toBeTruthy();
    const picker = screen.getByLabelText('Departure date and time');
    fireEvent.change(picker, { target: { value: '2020-01-01T08:00' } });
    expect(screen.getByText(/That time has passed/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Leave now'));
    expect(useAppStore.getState().departAt).toBeUndefined();
  });

  it('loads the GPX form only once "More options" is opened', async () => {
    render(<RoutePlanner />);
    const file = () => screen.queryByLabelText(/GPX/i) ?? screen.queryByText(/GPX/i);
    expect(file()).toBeNull();
    const details = screen.getByText('More options').closest('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    await waitFor(() => expect(file()).not.toBeNull());
  });

  it('locks the points while following an imported route, and can remove it', async () => {
    const gpx = `<?xml version="1.0"?><gpx version="1.1"><metadata><name>Commute</name></metadata><trk><trkseg>
      <trkpt lat="37.4419" lon="-122.143"/><trkpt lat="37.49" lon="-122.22"/><trkpt lat="37.5507" lon="-122.3138"/>
    </trkseg></trk></gpx>`;
    const imported = importGpxText(gpx, 'commute.gpx');
    useAppStore.setState({ fixedPath: imported.points });
    usePlannerUi.setState({ gpx: imported.meta });
    render(<RoutePlanner />);
    expect(await screen.findByText('Following your exact route')).toBeInTheDocument();
    expect(screen.getByText('Commute')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /start/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove imported route' }));
    expect(useAppStore.getState().fixedPath).toBeUndefined();
    expect(screen.getByRole('combobox', { name: /start/i })).toBeEnabled();
  });
});

describe('RoutePlanner: limits and imported-route details', () => {
  const filledSlots = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `w${i}`,
      kind: (i === 0 ? 'start' : i === n - 1 ? 'end' : 'stop') as 'start' | 'stop' | 'end',
      label: `Point ${i}`,
      lat: 37.4 + i * 0.01,
      lng: -122.1 - i * 0.01,
    }));

  it('refuses map clicks past the 25-point cap and says why', () => {
    clickTargets = [SAN_MATEO];
    useAppStore.setState({ waypoints: filledSlots(25) });
    render(<RoutePlanner />);
    fireEvent.click(screen.getByText('map-click-0'));
    expect(useAppStore.getState().waypoints).toHaveLength(25);
    expect(screen.getByText(/25-point limit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ Add stop' })).toBeDisabled();
  });

  it('still fills an empty slot at the cap', () => {
    clickTargets = [SAN_MATEO];
    const slots = filledSlots(25);
    slots[10] = { ...slots[10], label: '', lat: NaN, lng: NaN };
    useAppStore.setState({ waypoints: slots });
    render(<RoutePlanner />);
    fireEvent.click(screen.getByText('map-click-0'));
    expect(useAppStore.getState().waypoints).toHaveLength(25);
    expect(useAppStore.getState().waypoints[10]).toMatchObject(SAN_MATEO);
  });

  it('drops the old GPX title once the fixed path is replaced by another one', () => {
    const gpx = `<?xml version="1.0"?><gpx version="1.1"><metadata><name>Commute</name></metadata><trk><trkseg>
      <trkpt lat="37.4419" lon="-122.143"/><trkpt lat="37.49" lon="-122.22"/><trkpt lat="37.5507" lon="-122.3138"/>
    </trkseg></trk></gpx>`;
    const imported = importGpxText(gpx, 'commute.gpx');
    useAppStore.setState({ fixedPath: imported.points });
    usePlannerUi.setState({ gpx: imported.meta });
    render(<RoutePlanner />);
    expect(screen.getByText('Commute')).toBeInTheDocument();
    // "Plan this drive" replaces the path with a spirited drive's exact route.
    act(() => {
      useAppStore.setState({ fixedPath: [PALO_ALTO, { lat: 37.46, lng: -122.2 }, SAN_MATEO] });
    });
    expect(screen.queryByText('Commute')).toBeNull();
    expect(screen.getByText('Imported route')).toBeInTheDocument();
    expect(usePlannerUi.getState().gpx).toBeUndefined();
  });
});

describe('importGpxText', () => {
  it('rejects routes that leave the US', () => {
    const gpx = `<gpx version="1.1"><trk><trkseg><trkpt lat="42.3314" lon="-83.0458"/><trkpt lat="42.30" lon="-83.03"/></trkseg></trk></gpx>`;
    expect(() => importGpxText(gpx, 'x.gpx')).toThrow(/leaves the United States/);
  });

  it('rejects non-GPX files', () => {
    expect(() => importGpxText('<html></html>', 'x.gpx')).toThrow();
  });
});
