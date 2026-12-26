// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { api, ApiRequestError } from '../../api/client';
import { SAMPLE_DRIVE_CENTER, SAMPLE_DRIVE_RESPONSE, SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { MX5_2020 } from '../../shared/fixtures/vehicles';
import { boundsHalfDiagonalM } from '../../shared/geo';
import { milesToMeters } from '../../shared/units';
import type { DrivePresetId } from '../../engine/drives/preferences';
import type { DriveDiscoveryResponse, DriveFit, GeoBounds, LatLng, RouteCandidate, SpiritedDrive } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { isInUnitedStates } from '../../shared/usBoundary';
import { setBackgroundPrefetchDelayMs, useDrivesStore } from './drivesStore';
import { DrivesPanel } from './DrivesPanel';
import { useDrivesUi } from './drivesUiStore';
import { usePreferencesStore } from './preferencesStore';
import { resetConditionsCache } from './conditions/conditionsStore';
import { useSafetyStore } from './conditions/safetyStore';
import { useMyDrives } from './saved/myDrivesStore';
import { syntheticWeather } from '../../engine/drives/safety/testUtils';

// The Leaflet map is replaced by buttons that "click" known points; its props are captured for assertions.
interface MapProps {
  onMapClick?: (p: LatLng) => void;
  onSelectRoute?: (id: string) => void;
  routes?: RouteCandidate[];
  selectedRouteId?: string;
  startPins?: { id: string; label: string; lat: number; lng: number }[];
  waypoints?: { id?: string; kind: string; label?: string; lat: number; lng: number }[];
  area?: { center: LatLng; radiusM: number; bounds?: GeoBounds };
  onAreaDraw?: (b: GeoBounds) => void;
  onAreaDrawCancel?: () => void;
  touchClickConfirm?: { prompt: string; confirmLabel: string };
}
const DRAWN: GeoBounds = { south: 37.0, west: -122.2, north: 37.3, east: -121.8 };
let mapProps: MapProps = {};
const LOS_GATOS = SAMPLE_DRIVE_CENTER;
const WINDSOR = { lat: 42.3, lng: -83.03 };
vi.mock('../map/RouteMap', () => ({
  RouteMap: (props: MapProps) => {
    mapProps = props;
    return (
      <div data-testid="map">
        <button type="button" onClick={() => props.onMapClick?.(LOS_GATOS)}>
          map-click-los-gatos
        </button>
        <button type="button" onClick={() => props.onMapClick?.(WINDSOR)}>
          map-click-windsor
        </button>
        <button type="button" onClick={() => props.onAreaDraw?.({ south: 37.0, west: -122.2, north: 37.3, east: -121.8 })}>
          map-draw-box
        </button>
      </div>
    );
  },
}));

vi.mock('../route/geocodeApi', () => ({
  searchAddresses: vi.fn(async () => []),
  reverseGeocode: vi.fn(async (p: LatLng) => ({ ...p, label: `Street near ${p.lat.toFixed(2)}`, inUnitedStates: true })),
}));

// Reverses the server order so the test proves cards follow the fit rank, not the response order.
vi.mock('../../engine/drives/personalize', () => ({
  personalizeDrives: vi.fn((drives: SpiritedDrive[]): DriveFit[] =>
    [...drives].reverse().map((d, i) => ({
      driveId: d.id,
      fitScore: 90 - i * 20,
      rank: i + 1,
      verdict: `Verdict for ${d.name}`,
      reasons: [`Reason ${i + 1}`],
      tips: [{ id: `tip-${i}`, category: 'fun', title: `Tip ${i + 1}`, body: 'Tip body', impact: 'high' }],
      cautions: i === 0 ? ['Mind the long descent'] : [],
      fuel: { liters: 2, mpg: 30, costUsd: 7.5, co2Kg: 5 },
      timeS: 3600,
    })),
  ),
}));

// Weather comes from the browser (Open-Meteo, NWS): no network in tests. Empty data = "weather unknown".
vi.mock('./conditions/weatherApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./conditions/weatherApi')>()),
  fetchWeather: vi.fn(async () => ({ locations: [], models: [] })),
  fetchAlerts: vi.fn(async () => ({ points: [], byPoint: [] })),
}));

const { SpiritedDrives } = await import('./SpiritedDrives');
const weatherApi = await import('./conditions/weatherApi');

// personalizeDrives (mock) ranks the response in reverse: open road, sweepers, twisty.
const BEST_FIRST = [SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE];

/** The form's; the note about a changed area has one too. */
const findButton = () => screen.getAllByRole('button', { name: 'Find drives' }).at(-1)!;
/** Before the first search the form is in the panel; from then on it is the top bar's Area. */
const editArea = () => {
  if (screen.queryByRole('form', { name: 'Search area' })) return;
  const panel = render(<DrivesPanel part="area" onDone={() => panel.unmount()} />);
};
const chooseCenter = () => fireEvent.click(screen.getByText('map-click-los-gatos'));
/** The rows of the list, by the button that opens each. */
const row = (d: SpiritedDrive) => within(screen.getByRole('article', { name: d.name })).getByRole('button', { name: new RegExp(`^\\d*${d.name}`.replace(/[()]/g, '\\$&')) });
/** Opens a closed section of the picked drive (its content mounts only while open). */
const openMore = (title: string | RegExp) => {
  const details = screen.getByText(title, { selector: 'summary' }).closest('details')!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
  return details;
};
const WEATHER = 'Weather, traffic and best times';
const pickMix = (id: string) => {
  // In the top bar's Mix (DrivesPanel.test.tsx).
  act(() => (id === 'custom' ? usePreferencesStore.getState().applyCustom() : usePreferencesStore.getState().setPreset(id as DrivePresetId)));
};
const openPrefs = () => act(() => useDrivesUi.getState().openPrefs());
const closePrefs = () => fireEvent.click(screen.getByRole('button', { name: /^Show \d+ drives?$/ }));
const primaryCalls = (spy: MockInstance<typeof api.discoverDrives>) => spy.mock.calls.filter((c) => c[2]?.priority !== 'background');
const bgCalls = (spy: MockInstance<typeof api.discoverDrives>) => spy.mock.calls.filter((c) => c[2]?.priority === 'background');
const lastPrimaryRequest = (spy: MockInstance<typeof api.discoverDrives>) => {
  const calls = primaryCalls(spy);
  return calls[calls.length - 1][0];
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let discover: MockInstance<typeof api.discoverDrives>;

beforeEach(() => {
  mapProps = {};
  window.localStorage.clear();
  useDrivesStore.getState().reset();
  setBackgroundPrefetchDelayMs(0);
  usePreferencesStore.getState().setPreset('balanced');
  useAppStore.setState({
    vehicle: MX5_2020,
    location: { status: 'unknown' },
    setStep: vi.fn(),
    planDrive: vi.fn(async () => true),
  });
  discover = vi.spyOn(api, 'discoverDrives').mockResolvedValue(SAMPLE_DRIVE_RESPONSE);
  resetConditionsCache();
  useSafetyStore.getState().setHideHighRisk(false);
  vi.mocked(weatherApi.fetchWeather).mockImplementation(async () => ({ locations: [], models: [] }));
  vi.spyOn(api, 'driveConditions').mockResolvedValue({
    trafficSource: 'simulated',
    fetchedAt: new Date().toISOString(),
    hourStart: new Date().toISOString(),
    busyness: {},
    traffic: [],
    incidents: [],
    warnings: [],
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function search() {
  render(<SpiritedDrives />);
  chooseCenter();
  fireEvent.click(findButton());
  await screen.findAllByRole('article');
}

describe('SpiritedDrives', () => {
  it('asks for a car first when none is chosen', () => {
    useAppStore.setState({ vehicle: undefined });
    render(<SpiritedDrives />);
    expect(screen.getByRole('heading', { level: 1, name: 'Go for a drive' })).toBeInTheDocument();
    expect(screen.getByText(/Pick your car first/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /pick your car/i }));
    expect(useAppStore.getState().setStep).toHaveBeenCalledWith('vehicle');
    expect(screen.queryByRole('button', { name: 'Find drives' })).toBeNull();
    // Picked in the top bar: the same screen goes on.
    act(() => useAppStore.setState({ vehicle: MX5_2020 }));
    expect(findButton()).toBeInTheDocument();
  });

  it('names the car the drives are ranked for', () => {
    render(<SpiritedDrives />);
    expect(screen.getByRole('heading', { level: 1, name: 'Go for a drive' })).toBeInTheDocument();
    expect(screen.getByText('Loops on good roads near a place, ranked for your MX-5 Miata.')).toBeInTheDocument();
  });

  it('gives the picked drive an Open in Google Maps link', async () => {
    await search();
    const first = BEST_FIRST[0];
    openMore('Open in a maps app');
    expect(screen.getByRole('link', { name: `Open ${first.name} in Google Maps (opens in a new tab)` })).toHaveAttribute('href');
  });

  it('disables Find until a center is set', () => {
    render(<SpiritedDrives />);
    expect(findButton()).toBeDisabled();
    chooseCenter();
    expect(findButton()).toBeEnabled();
    expect(mapProps.waypoints).toHaveLength(1);
    expect(mapProps.waypoints?.[0]).toMatchObject({ kind: 'start', lat: LOS_GATOS.lat, lng: LOS_GATOS.lng });
  });

  it('shows an inline error and disables Find when the center is outside the US', () => {
    render(<SpiritedDrives />);
    fireEvent.click(screen.getByText('map-click-windsor'));
    expect(screen.getByText('Finding drives works only inside the United States.')).toBeInTheDocument();
    expect(findButton()).toBeDisabled();
    fireEvent.click(findButton());
    expect(discover).not.toHaveBeenCalled();
  });

  it('uses the typed-in place and labels map clicks', async () => {
    render(<SpiritedDrives />);
    chooseCenter();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Around' })).toHaveValue('Street near 37.24'));
  });

  it('sets the center from "Use my location"', async () => {
    const getCurrentPosition = vi.fn((ok: (p: { coords: { latitude: number; longitude: number } }) => void) =>
      ok({ coords: { latitude: LOS_GATOS.lat, longitude: LOS_GATOS.lng } }),
    );
    vi.stubGlobal('navigator', { ...navigator, geolocation: { getCurrentPosition } });
    try {
      render(<SpiritedDrives />);
      fireEvent.click(screen.getByRole('button', { name: /use my location/i }));
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Around' })).toHaveValue('Current location'));
      expect(findButton()).toBeEnabled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lists the drives best fit first, with the best one open', async () => {
    await search();
    expect(screen.getByRole('heading', { level: 1, name: 'Three good drives' })).toBeInTheDocument();
    const cards = screen.getAllByRole('article');
    expect(cards.map((c) => within(c).getByRole('heading', { level: 2 }).textContent)).toEqual(BEST_FIRST.map((d) => expect.stringContaining(d.name)));
    expect(row(BEST_FIRST[0])).toHaveAttribute('aria-expanded', 'true');
    expect(row(BEST_FIRST[1])).toHaveAttribute('aria-expanded', 'false');
    const best = within(cards[0]);
    expect(best.getByText(`Verdict for ${BEST_FIRST[0].name}`)).toBeInTheDocument();
    expect(best.getByText('fit of 100').nextElementSibling).toHaveTextContent('90');
    expect(best.getByText('in fuel').nextElementSibling).toHaveTextContent('$6.90-$8.10');
    expect(best.getByText(/ mi, 1 h$/)).toBeInTheDocument();
    expect(best.getByText('Mind the long descent')).toBeInTheDocument();
    expect(openMore(/^How to drive it/)).toHaveTextContent('Tip 1');
    expect(screen.getByText(/Roads found with OpenStreetMap/)).toBeInTheDocument();
    expect(screen.getByText(/within the posted limit/)).toBeInTheDocument();
    // Only the open drive shows its details.
    expect(screen.queryByText(`Verdict for ${BEST_FIRST[2].name}`)).toBeNull();
    fireEvent.click(row(BEST_FIRST[2]));
    expect(screen.getByText(`Verdict for ${BEST_FIRST[2].name}`)).toBeInTheDocument();
    expect(screen.queryByText(`Verdict for ${BEST_FIRST[0].name}`)).toBeNull();
    // The twisty fixture has tight corners and a big climb.
    const why = within(openMore(/^Why it suits your/));
    expect(why.getByText('Tight corners')).toBeInTheDocument();
    expect(why.getByText('Big climbs')).toBeInTheDocument();
  });

  it('sends the area, vehicle, style and avoidUnpaved in the request', async () => {
    await search();
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    expect(primaryCalls(discover)).toHaveLength(1);
    expect(bgCalls(discover)).toHaveLength(1);
    const req = primaryCalls(discover)[0][0];
    expect(req.area.lat).toBe(LOS_GATOS.lat);
    expect(req.area.lng).toBe(LOS_GATOS.lng);
    expect(req.area.radiusM).toBeCloseTo(milesToMeters(20), 3);
    expect(req.vehicle?.id).toBe(MX5_2020.id);
    expect(req.style).toEqual(useAppStore.getState().style);
    expect(req.avoidUnpaved).toBe(true);
    expect(req.avoidPopulated).toBe(false);
    expect(discover.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
    expect(bgCalls(discover)[0][0].avoidPopulated).toBe(true);
  });

  it('uses the chosen radius preset and the unpaved toggle', async () => {
    render(<SpiritedDrives />);
    expect(screen.getByRole('radio', { name: '20 mi' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: '35 mi' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Paved roads only' }));
    chooseCenter();
    expect(mapProps.area?.radiusM).toBeCloseTo(milesToMeters(35), 3);
    fireEvent.click(findButton());
    await screen.findAllByRole('article');
    const req = lastPrimaryRequest(discover);
    expect(req.area.radiusM).toBeCloseTo(milesToMeters(35), 3);
    expect(req.avoidUnpaved).toBe(false);
  });

  it('shows loading with Cancel, which aborts the request', async () => {
    let signal: AbortSignal | undefined;
    discover.mockImplementation((_body, s) => {
      signal = s;
      return new Promise<DriveDiscoveryResponse>(() => undefined);
    });
    render(<SpiritedDrives />);
    chooseCenter();
    fireEvent.click(findButton());
    expect(await screen.findByText(/Scouting roads/)).toBeInTheDocument();
    expect(findButton()).toBeDisabled();
    for (const name of ['Paved roads only', 'Start right here']) expect(screen.getByRole('switch', { name })).toBeDisabled();
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByText(/Scouting roads/)).toBeNull();
    expect(findButton()).toBeEnabled();
    expect(screen.getByRole('switch', { name: 'Paved roads only' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows an error and re-requests on Retry', async () => {
    discover.mockRejectedValueOnce(new ApiRequestError('Too many searches. Wait a minute.', 429, 'RATE_LIMITED'));
    render(<SpiritedDrives />);
    chooseCenter();
    fireEvent.click(findButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Too many searches. Wait a minute.');
    fireEvent.click(within(alert).getByRole('button', { name: /retry/i }));
    await screen.findAllByRole('article');
    expect(primaryCalls(discover)).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the empty state with warnings and a bigger-radius suggestion', async () => {
    discover.mockResolvedValue({ ...SAMPLE_DRIVE_RESPONSE, drives: [], warnings: ['Only a few roads were found nearby.'] });
    render(<SpiritedDrives />);
    chooseCenter();
    fireEvent.click(findButton());
    expect(await screen.findByText(/No good drives found/)).toBeInTheDocument();
    expect(screen.getByText('Only a few roads were found nearby.')).toBeInTheDocument();
    expect(screen.getByText(/Try a bigger radius/)).toBeInTheDocument();
    expect(screen.queryAllByRole('article')).toHaveLength(0);
  });

  it('shows server warnings above the results', async () => {
    discover.mockResolvedValue({ ...SAMPLE_DRIVE_RESPONSE, dataSource: 'tomtom', warnings: ['Elevation data was unavailable.'] });
    await search();
    expect(screen.getByText('Elevation data was unavailable.')).toBeInTheDocument();
    expect(screen.getByText(/Roads found with TomTom\./)).toBeInTheDocument();
  });

  it('plans the chosen drive', async () => {
    await search();
    fireEvent.click(row(BEST_FIRST[1]));
    fireEvent.click(screen.getByRole('button', { name: `Plan this drive: ${BEST_FIRST[1].name}` }));
    expect(useAppStore.getState().planDrive).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().planDrive).toHaveBeenCalledWith(BEST_FIRST[1]);
  });

  it('disables planning buttons while a plan is running', async () => {
    let finish: (ok: boolean) => void = () => undefined;
    useAppStore.setState({ planDrive: vi.fn(() => new Promise<boolean>((r) => (finish = r))) });
    await search();
    const cards = screen.getAllByRole('article');
    fireEvent.click(within(cards[0]).getByRole('button', { name: /plan this drive/i }));
    expect(within(cards[0]).getByText(/Planning/)).toBeInTheDocument();
    // Another drive can't be planned over it either.
    fireEvent.click(row(BEST_FIRST[1]));
    expect(screen.getByRole('button', { name: /plan this drive/i })).toBeDisabled();
    await act(async () => finish(true));
    expect(screen.getByRole('button', { name: /plan this drive/i })).toBeEnabled();
  });

  it('passes the area, routes, numbered starts and selected route to the map and keeps selection in sync', async () => {
    await search();
    expect(mapProps.area?.center).toMatchObject(LOS_GATOS);
    expect(mapProps.routes?.map((r) => r.id)).toEqual(BEST_FIRST.map((d) => d.route.id));
    expect(mapProps.startPins?.map((p) => p.label)).toEqual(BEST_FIRST.map((d) => d.name));
    // The numbered starts stand in for the search center once there are drives.
    expect(mapProps.waypoints).toEqual([]);
    // The best fit is selected by default, and the strip under the map shows its shape.
    expect(mapProps.selectedRouteId).toBe(BEST_FIRST[0].route.id);
    expect(screen.getByRole('region', { name: BEST_FIRST[0].name })).toBeInTheDocument();
    const cards = screen.getAllByRole('article');
    expect(cards[0]).toHaveAttribute('aria-current', 'true');

    // Clicking a route on the map selects its card.
    act(() => mapProps.onSelectRoute?.(BEST_FIRST[2].route.id));
    expect(mapProps.selectedRouteId).toBe(BEST_FIRST[2].route.id);
    expect(screen.getAllByRole('article')[2]).toHaveAttribute('aria-current', 'true');
    expect(screen.getAllByRole('article')[0]).not.toHaveAttribute('aria-current');

    // Picking a row selects its route on the map.
    fireEvent.click(row(BEST_FIRST[1]));
    expect(mapProps.selectedRouteId).toBe(BEST_FIRST[1].route.id);
    expect(screen.getByRole('region', { name: BEST_FIRST[1].name })).toBeInTheDocument();
  });

  it('keeps earlier results on screen (dimmed, busy) while a new search loads, and renders a repeat search instantly', async () => {
    await search();
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    const next = deferred<DriveDiscoveryResponse>();
    discover.mockImplementation(() => next.promise);
    editArea();
    fireEvent.click(screen.getByRole('radio', { name: '35 mi' }));
    fireEvent.click(findButton());
    expect(await screen.findByText(/Scouting roads/)).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(3);
    expect(screen.getAllByRole('article')[0].closest('.sd-updating')).toHaveAttribute('aria-busy', 'true');
    await act(async () => next.resolve(SAMPLE_DRIVE_RESPONSE));
    await waitFor(() => expect(screen.queryByText(/Scouting roads/)).toBeNull());
    expect(document.querySelector('.sd-updating')).toBeNull();

    // Back to the first radius: served from the browser cache, no new request and no loading state.
    discover.mockClear();
    editArea();
    fireEvent.click(screen.getByRole('radio', { name: '20 mi' }));
    fireEvent.click(findButton());
    expect(screen.queryByText(/Scouting roads/)).toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(3);
    expect(primaryCalls(discover)).toHaveLength(0);
  });

  it('keeps results when you come back to the step', async () => {
    await search();
    cleanup();
    render(<SpiritedDrives />);
    expect(screen.getAllByRole('article')).toHaveLength(3);
  });

  describe('draw an area', () => {
    const drawButton = () => screen.getByRole('button', { name: /^Draw an? .*area$|^Cancel drawing$/ });

    it('puts the map in draw mode, with a hint, and cancels it again', () => {
      render(<SpiritedDrives />);
      expect(mapProps.onAreaDraw).toBeUndefined();
      fireEvent.click(drawButton());
      expect(mapProps.onAreaDraw).toBeDefined();
      expect(mapProps.onMapClick).toBeUndefined();
      expect(drawButton()).toHaveTextContent('Cancel drawing');
      expect(screen.getByText('Drag on the map to draw the area to search. Press Escape to cancel.')).toBeInTheDocument();
      act(() => mapProps.onAreaDrawCancel?.());
      expect(mapProps.onAreaDraw).toBeUndefined();
      expect(mapProps.onMapClick).toBeDefined();
      expect(drawButton()).toHaveTextContent('Draw an area');
    });

    it('searches the drawn box (adjusted bounds, half-diagonal radius) and shows a summary', async () => {
      render(<SpiritedDrives />);
      fireEvent.click(drawButton());
      fireEvent.click(screen.getByText('map-draw-box'));
      await screen.findAllByRole('article');
      await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
      expect(primaryCalls(discover)).toHaveLength(1);
      const area = lastPrimaryRequest(discover).area;
      expect(area.bounds).toBeDefined();
      expect(area.bounds!.south).toBeCloseTo(DRAWN.south, 2);
      expect(area.bounds!.north).toBeCloseTo(DRAWN.north, 2);
      expect(area.bounds!.west).toBeCloseTo(DRAWN.west, 2);
      expect(area.bounds!.east).toBeCloseTo(DRAWN.east, 2);
      expect(area.radiusM / boundsHalfDiagonalM(area.bounds!)).toBeCloseTo(1, 1);
      expect(area.lat).toBeCloseTo(37.15, 3);
      expect(area.lng).toBeCloseTo(-122.0, 3);
      expect(mapProps.area?.bounds).toEqual(area.bounds);
      expect(mapProps.area?.radiusM).toBeCloseTo(area.radiusM, 3);
      // Back out of draw mode, radius presets replaced by the summary.
      expect(mapProps.onAreaDraw).toBeUndefined();
      expect(screen.getByText(/in the area you drew/)).toBeInTheDocument();
      // The box's size is in the area form.
      editArea();
      expect(screen.getByText(/about \d+ × \d+ mi/)).toBeInTheDocument();
      expect(screen.queryByRole('radiogroup')).toBeNull();
    });

    it('Clear returns to radius mode and marks the results as stale', async () => {
      discover.mockImplementation(async (body) => ({ ...SAMPLE_DRIVE_RESPONSE, area: body.area }));
      render(<SpiritedDrives />);
      fireEvent.click(drawButton());
      fireEvent.click(screen.getByText('map-draw-box'));
      await screen.findAllByRole('article');
      expect(screen.queryByText(/You changed the area/)).toBeNull();
      editArea();
      fireEvent.click(screen.getByRole('button', { name: 'Clear drawn area' }));
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: '20 mi' })).toBeChecked();
      expect(mapProps.area?.bounds).toBeUndefined();
      fireEvent.click(findButton());
      await waitFor(() => expect(primaryCalls(discover)).toHaveLength(2));
      const area = lastPrimaryRequest(discover).area;
      expect(area.bounds).toBeUndefined();
      expect(area.radiusM).toBeCloseTo(milesToMeters(20), 3);
    });

    it('choosing a center by map click clears the drawn box', async () => {
      render(<SpiritedDrives />);
      fireEvent.click(drawButton());
      fireEvent.click(screen.getByText('map-draw-box'));
      await screen.findAllByRole('article');
      expect(useDrivesStore.getState().bounds).toBeDefined();
      chooseCenter();
      expect(useDrivesStore.getState().bounds).toBeUndefined();
      expect(mapProps.area?.bounds).toBeUndefined();
      editArea();
      expect(screen.getByRole('radiogroup')).toBeInTheDocument();
    });

    it('searches a coastal box from a start on land, and does not flag the results as stale', async () => {
      discover.mockImplementation(async (body) => ({ ...SAMPLE_DRIVE_RESPONSE, area: body.area }));
      render(<SpiritedDrives />);
      fireEvent.click(drawButton());
      // Monterey Bay: the box center is out at sea.
      act(() => mapProps.onAreaDraw?.({ south: 36.5, west: -122.6, north: 36.8, east: -121.7 }));
      await screen.findAllByRole('article');
      const area = lastPrimaryRequest(discover).area;
      expect(isInUnitedStates(area)).toBe(true);
      expect(area.bounds).toBeDefined();
      expect(screen.queryByText(/You changed the area/)).toBeNull();
    });

    it('does not search a box drawn outside the United States', () => {
      render(<SpiritedDrives />);
      fireEvent.click(drawButton());
      // London, Ontario: no US land anywhere in the box.
      act(() => mapProps.onAreaDraw?.({ south: 43.0, west: -81.5, north: 43.3, east: -81.2 }));
      expect(discover).not.toHaveBeenCalled();
      expect(screen.getByText('Finding drives works only inside the United States.')).toBeInTheDocument();
    });
  });

  describe('remote loop starts and startAtCenter', () => {
    const startAtCenterBox = () => screen.getByRole('switch', { name: /^Start right here/ });

    it('defaults startAtCenter to false, sends true when checked, and marks results stale until re-searched', async () => {
      discover.mockImplementation(async (body) => ({ ...SAMPLE_DRIVE_RESPONSE, area: body.area }));
      render(<SpiritedDrives />);
      expect(startAtCenterBox()).not.toBeChecked();

      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      expect(lastPrimaryRequest(discover).startAtCenter).toBe(false);
      expect(screen.queryByText(/You changed the area/)).toBeNull();

      // Checking the toggle marks existing results stale and sends startAtCenter: true on re-search.
      editArea();
      fireEvent.click(startAtCenterBox());
      expect(startAtCenterBox()).toBeChecked();
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();

      fireEvent.click(findButton());
      await waitFor(() => expect(primaryCalls(discover)).toHaveLength(2));
      expect(lastPrimaryRequest(discover).startAtCenter).toBe(true);
      expect(screen.queryByText(/You changed the area/)).toBeNull();

      // Unchecking again also marks results stale until re-searched.
      editArea();
      fireEvent.click(startAtCenterBox());
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
    });

    it('hides Start right here in drawn-box mode and always sends startAtCenter: false', async () => {
      discover.mockImplementation(async (body) => ({ ...SAMPLE_DRIVE_RESPONSE, area: body.area }));
      render(<SpiritedDrives />);
      // Even if the user previously checked startAtCenter in radius mode, a drawn box sends false.
      fireEvent.click(startAtCenterBox());
      expect(startAtCenterBox()).toBeChecked();

      fireEvent.click(screen.getByRole('button', { name: /^Draw an? .*area$/ }));
      fireEvent.click(screen.getByText('map-draw-box'));
      await screen.findAllByRole('article');
      expect(screen.queryByRole('switch', { name: /^Start right here/ })).toBeNull();
      expect(lastPrimaryRequest(discover).startAtCenter).toBe(false);
      expect(screen.queryByText(/You changed the area/)).toBeNull();

      // Clearing the drawn box restores the checkbox (still checked) and marks results stale.
      editArea();
      fireEvent.click(screen.getByRole('button', { name: 'Clear drawn area' }));
      expect(startAtCenterBox()).toBeChecked();
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
    });

    it('says where a drive starts when that is away from the center, and pins every start on the map', async () => {
      const neStart = { lat: 37.34, lng: -121.84 };
      const swStart = { lat: 37.16, lng: -122.05 };
      const shiftStart = (drive: SpiritedDrive, start: LatLng, startRoad?: string): SpiritedDrive => ({
        ...drive,
        startRoad,
        route: {
          ...drive.route,
          points: [{ ...drive.route.points[0], ...start }, ...drive.route.points.slice(1)],
        },
      });
      // personalizeDrives (mock) reverses the server array:
      // rank 1 = open-road (NE remote start with startRoad), rank 2 = sweepers (SW remote start), rank 3 = twisty (at center).
      const remoteNeDrive = shiftStart(SAMPLE_OPEN_ROAD_DRIVE, neStart, 'Skyline Blvd');
      const remoteSwDrive = shiftStart(SAMPLE_SWEEPER_DRIVE, swStart);
      discover.mockResolvedValue({
        ...SAMPLE_DRIVE_RESPONSE,
        drives: [SAMPLE_TWISTY_DRIVE, remoteSwDrive, remoteNeDrive],
      });

      await search();
      expect(mapProps.startPins?.map(({ lat, lng }) => ({ lat, lng })).slice(0, 2)).toEqual([neStart, swStart]);
      const strip = (d: SpiritedDrive) => screen.getByRole('region', { name: d.name });
      expect(strip(remoteNeDrive)).toHaveTextContent(/starts .* northeast on Skyline Blvd/i);
      expect(openMore(/^Why it suits your/)).toHaveTextContent(/starts .* northeast on Skyline Blvd/);
      // Without a road name: the direction alone.
      fireEvent.click(row(remoteSwDrive));
      expect(strip(remoteSwDrive)).toHaveTextContent(/starts .* southwest/i);
      expect(strip(remoteSwDrive)).not.toHaveTextContent(/southwest on /i);
      // Starts at the center: nothing to say.
      fireEvent.click(row(SAMPLE_TWISTY_DRIVE));
      expect(strip(SAMPLE_TWISTY_DRIVE)).not.toHaveTextContent(/starts/i);
    });
  });

  describe('complementary preference prefetch', () => {
    const ALL_RES: DriveDiscoveryResponse = {
      ...SAMPLE_DRIVE_RESPONSE,
      drives: [SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE],
    };
    const QUIET_RES: DriveDiscoveryResponse = {
      ...SAMPLE_DRIVE_RESPONSE,
      drives: [SAMPLE_TWISTY_DRIVE],
    };

    it('resolves primary and renders cards + interactive map before background prefetch starts', async () => {
      const primary = deferred<DriveDiscoveryResponse>();
      const bg = deferred<DriveDiscoveryResponse>();
      discover.mockImplementation((_body, _sig, opts) => (opts?.priority === 'background' ? bg.promise : primary.promise));

      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());

      // While primary is pending, background call #2 must NOT have been made yet.
      expect(discover).toHaveBeenCalledTimes(1);
      expect(bgCalls(discover)).toHaveLength(0);

      await act(async () => primary.resolve(ALL_RES));
      expect(await screen.findAllByRole('article')).toHaveLength(2);
      expect(screen.getByRole('article', { name: SAMPLE_OPEN_ROAD_DRIVE.name })).toBeInTheDocument();

      // Now background prefetch starts with priority: 'background'.
      await waitFor(() => expect(bgCalls(discover)).toHaveLength(1));
      expect(bgCalls(discover)[0][0].avoidPopulated).toBe(true);
      expect(mapProps.routes).toHaveLength(2);
    });

    it('keeps map route selection and the list interactive while background prefetch is pending', async () => {
      const bg = deferred<DriveDiscoveryResponse>();
      discover.mockImplementation((_body, _sig, opts) => (opts?.priority === 'background' ? bg.promise : Promise.resolve(ALL_RES)));

      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      await waitFor(() => expect(bgCalls(discover)).toHaveLength(1));

      // Background is still pending: UI is not blocked and map/card selection works.
      expect(screen.queryByText(/Scouting roads/)).toBeNull();
      editArea();
      expect(findButton()).toBeEnabled();
      expect(mapProps.onMapClick).toBeDefined();

      // personalizeDrives (mock) reverses ALL_RES -> [SWEEPER, OPEN_ROAD].
      act(() => mapProps.onSelectRoute?.(SAMPLE_OPEN_ROAD_DRIVE.route.id));
      expect(mapProps.selectedRouteId).toBe(SAMPLE_OPEN_ROAD_DRIVE.route.id);
      expect(screen.getAllByRole('article')[1]).toHaveAttribute('aria-current', 'true');

      fireEvent.click(row(SAMPLE_SWEEPER_DRIVE));
      expect(mapProps.selectedRouteId).toBe(SAMPLE_SWEEPER_DRIVE.route.id);
    });

    it('swaps drives instantly with zero extra API calls and no Search again banner once background resolves', async () => {
      discover.mockImplementation(async (body) => (body.avoidPopulated ? QUIET_RES : ALL_RES));

      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));

      // Switch preset Balanced (allowPopulated: true) -> Twisties (allowPopulated: false).
      pickMix('twisties');
      expect(screen.queryByText(/You changed the area/)).toBeNull();
      expect(screen.getAllByRole('article')).toHaveLength(1);
      expect(screen.getByRole('article', { name: SAMPLE_TWISTY_DRIVE.name })).toBeInTheDocument();
      expect(discover).toHaveBeenCalledTimes(2);

      // Switch back to Balanced -> swaps instantly back with zero extra API calls.
      pickMix('balanced');
      expect(screen.getAllByRole('article')).toHaveLength(2);
      expect(screen.getByRole('article', { name: SAMPLE_OPEN_ROAD_DRIVE.name })).toBeInTheDocument();
      expect(discover).toHaveBeenCalledTimes(2);

      // So does Roads through towns in the road preferences.
      openPrefs();
      fireEvent.click(screen.getByRole('switch', { name: /^Roads through towns/ }));
      closePrefs();
      expect(screen.getByRole('article', { name: SAMPLE_TWISTY_DRIVE.name })).toBeInTheDocument();
      expect(discover).toHaveBeenCalledTimes(2);
    });

    it('shows non-blocking loading notice when switching early and renders drives when background resolves', async () => {
      const bg = deferred<DriveDiscoveryResponse>();
      discover.mockImplementation((_body, _sig, opts) => (opts?.priority === 'background' ? bg.promise : Promise.resolve(ALL_RES)));

      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      await waitFor(() => expect(bgCalls(discover)).toHaveLength(1));

      // Switch to Twisties before background resolves.
      pickMix('twisties');
      expect(screen.getByText(/Finding quieter roads away from towns/)).toBeInTheDocument();
      expect(screen.queryAllByRole('article')).toHaveLength(0);
      expect(mapProps.onMapClick).toBeDefined();

      // Background resolves -> new drives render automatically.
      await act(async () => bg.resolve(QUIET_RES));
      expect(await screen.findByRole('article', { name: SAMPLE_TWISTY_DRIVE.name })).toBeInTheDocument();
      expect(screen.queryByText(/Finding quieter roads away from towns/)).toBeNull();
    });

    it('does not show error on primary when background fails, and lets user retry when switching to it', async () => {
      discover
        .mockResolvedValueOnce(ALL_RES)
        .mockRejectedValueOnce(new ApiRequestError('Background busy', 503, 'UPSTREAM_FAILED'))
        .mockResolvedValueOnce(QUIET_RES);

      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      await waitFor(() => expect(useDrivesStore.getState().prefetchStatus).toBe('error'));

      // Primary preference view shows NO error.
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('article', { name: SAMPLE_OPEN_ROAD_DRIVE.name })).toBeInTheDocument();

      // Switch to failed preference -> shows retry banner.
      pickMix('twisties');
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('Background busy');

      // Clicking Retry loads the preference cleanly (foreground priority).
      fireEvent.click(within(alert).getByRole('button', { name: /retry/i }));
      expect(await screen.findByRole('article', { name: SAMPLE_TWISTY_DRIVE.name })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(discover).toHaveBeenCalledTimes(3);
      expect(discover.mock.calls[2][2]).toBeUndefined();
    });

    it('aborts in-flight background prefetch when Plan this drive or a new search starts', async () => {
      const bgSignals: AbortSignal[] = [];
      discover.mockImplementation((_body, sig, opts) => {
        if (opts?.priority === 'background') {
          if (sig) bgSignals.push(sig);
          return new Promise<DriveDiscoveryResponse>(() => undefined);
        }
        return Promise.resolve(ALL_RES);
      });

      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      await waitFor(() => expect(bgSignals).toHaveLength(1));
      expect(bgSignals[0].aborted).toBe(false);

      // Clicking "Plan this drive" aborts background prefetch.
      fireEvent.click(within(screen.getAllByRole('article')[0]).getByRole('button', { name: /plan this drive/i }));
      expect(bgSignals[0].aborted).toBe(true);

      // Starting another search also aborts any in-flight background prefetch from the previous search.
      editArea();
      fireEvent.click(findButton());
      await waitFor(() => expect(bgSignals).toHaveLength(2));
      expect(bgSignals[1].aborted).toBe(false);
      editArea();
      fireEvent.click(findButton());
      expect(bgSignals[1].aborted).toBe(true);
    });

    it('does not auto-retry prefetch immediately after the user clicks Cancel, and flags avoidUnpaved changes as stale', async () => {
      const bg = deferred<DriveDiscoveryResponse>();
      const secondPrimary = deferred<DriveDiscoveryResponse>();
      let primaryCount = 0;
      discover.mockImplementation((_body, _sig, opts) => {
        if (opts?.priority === 'background') return bg.promise;
        primaryCount++;
        return primaryCount === 1 ? Promise.resolve(ALL_RES) : secondPrimary.promise;
      });

      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      await waitFor(() => expect(bgCalls(discover)).toHaveLength(1));

      // Toggling Avoid unpaved roads marks results stale and aborts prefetch without triggering a phantom retry.
      editArea();
      fireEvent.click(screen.getByRole('switch', { name: 'Paved roads only' }));
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
      // Toggle back to match searchedAvoidUnpaved so stale clears, switch to Twisties, start a search, then Cancel.
      fireEvent.click(screen.getByRole('switch', { name: 'Paved roads only' }));
      pickMix('twisties');
      editArea();
      fireEvent.click(findButton());
      expect(await screen.findByText(/Scouting roads/)).toBeInTheDocument();
      const callsBeforeCancel = discover.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
      // Wait a tick and verify Cancel did NOT trigger a new retryPrefetch request.
      await new Promise((r) => setTimeout(r, 20));
      expect(discover.mock.calls.length).toBe(callsBeforeCancel);
    });
  });

  it('scores each drive for the conditions and can hide the high-risk ones', async () => {
    vi.mocked(weatherApi.fetchWeather).mockImplementation(async () =>
      syntheticWeather(SAMPLE_DRIVE_CENTER, Date.now() - 48 * 3_600_000, 100, () => ({ condition: 'thunder', precipMm: 5 })),
    );
    await search();
    await waitFor(() => expect(screen.getAllByText('Not now').length).toBe(3));
    openMore(WEATHER);
    expect(await screen.findByText(/Right now: Not advised/)).toBeInTheDocument();
    openPrefs();
    fireEvent.click(screen.getByRole('switch', { name: /^Hide risky drives/ }));
    closePrefs();
    expect(await screen.findByText('Now is a bad time for every drive here')).toBeInTheDocument();
    expect(screen.queryAllByRole('article')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Show them' }));
    expect(await screen.findAllByRole('article')).toHaveLength(3);
    // Tips lead with today's conditions.
    expect(screen.getAllByText(/in today's conditions/).length).toBeGreaterThan(0);
  });

  it('loads the weather with the search and, when the drives bring their incidents, asks only for the live delay', async () => {
    let answer: (r: typeof SAMPLE_DRIVE_RESPONSE) => void = () => {};
    discover.mockImplementation(() => new Promise((r) => (answer = r)));
    vi.mocked(weatherApi.fetchWeather).mockImplementation(async () =>
      syntheticWeather(SAMPLE_DRIVE_CENTER, Date.now() - 48 * 3_600_000, 100, () => ({ condition: 'thunder', precipMm: 5 })),
    );
    render(<SpiritedDrives />);
    chooseCenter();
    fireEvent.click(findButton());
    // The forecast is on its way before the drives are found.
    expect(weatherApi.fetchWeather).toHaveBeenCalledTimes(1);
    expect(weatherApi.fetchAlerts).toHaveBeenCalledTimes(1);

    const hourStart = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString();
    answer({
      ...SAMPLE_DRIVE_RESPONSE,
      conditions: { trafficSource: 'tomtom-live', fetchedAt: new Date().toISOString(), hourStart, busyness: {}, traffic: [], incidents: [], warnings: [], pendingLive: true },
    });
    expect((await screen.findAllByText('Not now')).length).toBe(3);
    expect(weatherApi.fetchWeather).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.driveConditions).mock.calls.at(-1)![0]).toMatchObject({ liveOnly: true });
  });

  it('shows driven-road overlap and hides mostly-driven drives when toggled', async () => {
    useMyDrives.setState({
      drives: {
        d1: { id: 'd1', drive: SAMPLE_TWISTY_DRIVE, saved: false, drivenCount: 1, updatedAt: 1 },
      },
      hideMostlyDriven: false,
    });
    await search();
    fireEvent.click(row(SAMPLE_TWISTY_DRIVE));
    expect(openMore(/^Why it suits your/)).toHaveTextContent('You’ve driven 100% of it.');
    expect(screen.getAllByRole('article')).toHaveLength(3);

    openPrefs();
    fireEvent.click(screen.getByRole('switch', { name: /^Only new roads/ }));
    closePrefs();
    expect(screen.getByText(/1 more hidden/)).toHaveTextContent('on roads you’ve mostly driven');
    expect(screen.getAllByRole('article')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Show it' }));
    expect(screen.getAllByRole('article')).toHaveLength(3);
    useMyDrives.setState({ drives: {}, hideMostlyDriven: false });
  });

  describe('the area form', () => {
    it('gives way to the drives after a search; Change area opens the one in the top bar', async () => {
      discover.mockImplementation(async (body) => ({ ...SAMPLE_DRIVE_RESPONSE, area: body.area }));
      render(<SpiritedDrives />);
      expect(screen.queryByRole('button', { name: 'Change area' })).toBeNull();
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      expect(screen.getByText(/within 20 mi of/)).toBeInTheDocument();
      expect(screen.queryByRole('form', { name: 'Search area' })).toBeNull();
      expect(screen.queryByRole('combobox', { name: 'Mix of roads' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Change area' }));
      expect(useDrivesUi.getState().askArea).toBe(true);

      // A new center on the map can be searched from the note.
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      expect(screen.getByText('You changed the area.')).toBeInTheDocument();
      fireEvent.click(findButton());
      await waitFor(() => expect(primaryCalls(discover)).toHaveLength(2));
    });

    it('unfolds the list when a search starts in the top bar', async () => {
      const { container } = render(<SpiritedDrives />);
      fireEvent.click(screen.getByRole('button', { name: /^Hide the/ }));
      expect(container.querySelector('.is-map-only')).not.toBeNull();
      act(() => useDrivesUi.getState().showList());
      expect(container.querySelector('.is-map-only')).toBeNull();
    });

    it('stays in the panel on a phone', async () => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width: 860px'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined }));
      await search();
      expect(screen.getByRole('combobox', { name: 'Mix of roads' })).toBeInTheDocument();
      const change = screen.getByRole('button', { name: 'Change area' });
      expect(change).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(change);
      expect(findButton()).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: 'Keep this area' }));
      expect(screen.queryByRole('button', { name: 'Find drives' })).toBeNull();
      vi.unstubAllGlobals();
    });

    it('asks before a touch tap moves the center only once there are results, and Undo puts the searched area back', async () => {
      render(<SpiritedDrives />);
      chooseCenter();
      expect(mapProps.touchClickConfirm).toBeUndefined();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      expect(mapProps.touchClickConfirm).toEqual({ prompt: 'Move the search center here?', confirmLabel: 'Move center' });
      const searched = { ...useDrivesStore.getState().center! };

      // Two taps: Undo goes back to the searched area, not to the first tap.
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      act(() => mapProps.onMapClick?.({ lat: 37.6, lng: -122.0 }));
      expect(screen.getByText('Search center moved.')).toBeInTheDocument();
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Find drives here' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(useDrivesStore.getState().center).toMatchObject({ lat: searched.lat, lng: searched.lng, label: searched.label });
      await waitFor(() => expect(screen.queryByText('Search center moved.')).toBeNull());
      expect(screen.queryByText(/You changed the area/)).toBeNull();
      expect(screen.getAllByRole('article').length).toBeGreaterThan(0);
    });

    it('drops Undo once the center changes some other way', async () => {
      await search();
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
      act(() => useDrivesStore.getState().setCenter({ lat: 37.7, lng: -122.3, label: 'Typed place' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull());
    });

    it('restores a drawn box with Undo', async () => {
      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      editArea();
      fireEvent.click(screen.getByRole('button', { name: /^Draw an? .*area$/ }));
      fireEvent.click(screen.getByText('map-draw-box'));
      await waitFor(() => expect(primaryCalls(discover)).toHaveLength(2));
      await waitFor(() => expect(useDrivesStore.getState().status).toBe('ready'));
      const before = useDrivesStore.getState();
      expect(before.bounds).toBeDefined();
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      expect(useDrivesStore.getState().bounds).toBeUndefined();
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      const after = useDrivesStore.getState();
      expect(after.bounds).toEqual(before.bounds);
      expect(after.drawnRadiusM).toBe(before.drawnRadiusM);
      expect(after.center).toEqual(before.center);
    });

  });

  describe('the panel', () => {
    it('shows the road preferences in place of the list, and gives focus back when they close', async () => {
      await search();
      openPrefs();
      expect(screen.getByRole('heading', { level: 1, name: 'Roads you like' })).toHaveFocus();
      expect(screen.queryAllByRole('article')).toHaveLength(0);
      // The map keeps the drives.
      expect(mapProps.routes).toHaveLength(3);
      fireEvent.click(screen.getByRole('button', { name: 'Three good drives' }));
      expect(screen.getAllByRole('article')).toHaveLength(3);
      openPrefs();
      fireEvent.keyDown(screen.getByRole('heading', { name: 'Roads you like' }), { key: 'Escape' });
      expect(screen.getAllByRole('article')).toHaveLength(3);
    });

    it("shows the picked drive's conditions closed, and closed again on the next one", async () => {
      await search();
      const panel = () => screen.queryByRole('region', { name: 'Conditions and risk' });
      // Closed, the panel isn't mounted at all.
      expect(screen.getByText(WEATHER)).toBeInTheDocument();
      expect(panel()).toBeNull();
      openMore(WEATHER);
      expect(panel()).toBeInTheDocument();
      fireEvent.click(row(BEST_FIRST[1]));
      expect(panel()).toBeNull();
      expect(within(screen.getAllByRole('article')[1]).getByText(WEATHER)).toBeInTheDocument();
    });

    it('switches to your drives: their own map, and nothing to draw', async () => {
      await search();
      fireEvent.click(screen.getByRole('button', { name: 'Your drives' }));
      expect(screen.getByRole('heading', { level: 1, name: 'Your drives' })).toBeInTheDocument();
      expect(mapProps.routes).toEqual([]);
      expect(mapProps.area).toBeUndefined();
      expect(mapProps.onMapClick).toBeUndefined();
      expect(screen.queryByRole('button', { name: /^Draw/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Nearby' }));
      expect(screen.getAllByRole('article')).toHaveLength(3);
    });
  });

  describe('phones', () => {
    beforeEach(() => {
      vi.stubGlobal('matchMedia', (q: string) => ({
        matches: q.includes('max-width: 860px'),
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }));
    });

    it('opens a drive as a page of its own, from the list or the map, and goes back to the list', async () => {
      await search();
      const names = () => screen.getAllByRole('article').map((a) => a.getAttribute('aria-label') ?? a.textContent);
      expect(names()).toHaveLength(3);
      fireEvent.click(row(BEST_FIRST[1]));
      expect(names()).toHaveLength(1);
      expect(screen.getByRole('heading', { level: 1, name: BEST_FIRST[1].name })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Three good drives' }));
      expect(names()).toHaveLength(3);
      act(() => mapProps.onSelectRoute?.(BEST_FIRST[2].route.id));
      expect(screen.getByRole('heading', { level: 1, name: BEST_FIRST[2].name })).toBeInTheDocument();
    });

    it('drawing takes the big map, and a moved area can be searched from it', async () => {
      await search();
      fireEvent.click(screen.getByRole('button', { name: 'Draw an area' }));
      expect(document.querySelector('.sd')).toHaveClass('is-drawing');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel drawing' }));
      expect(document.querySelector('.sd')).not.toHaveClass('is-drawing');
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      fireEvent.click(screen.getByRole('button', { name: 'Find drives here' }));
      await waitFor(() => expect(primaryCalls(discover)).toHaveLength(2));
      expect(lastPrimaryRequest(discover).area.lat).toBe(37.5);
    });
  });
});
