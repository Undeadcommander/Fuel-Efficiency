// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { api, ApiRequestError } from '../../api/client';
import { SAMPLE_DRIVE_CENTER, SAMPLE_DRIVE_RESPONSE, SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { MX5_2020 } from '../../shared/fixtures/vehicles';
import { boundsHalfDiagonalM } from '../../shared/geo';
import { milesToMeters } from '../../shared/units';
import type { DriveDiscoveryResponse, DriveFit, DrivingCue, GeoBounds, LatLng, RouteCandidate, SpiritedDrive } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { isInUnitedStates } from '../../shared/usBoundary';
import { setBackgroundPrefetchDelayMs, useDrivesStore } from './drivesStore';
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
  cues?: DrivingCue[];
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

const findButton = () => screen.getByRole('button', { name: /find spirited drives/i });
const chooseCenter = () => fireEvent.click(screen.getByText('map-click-los-gatos'));
/** After a search the area form folds into the sticky bar; Edit area opens it again. */
const editArea = () => {
  const edit = screen.queryByRole('button', { name: 'Edit area' });
  if (edit) fireEvent.click(edit);
};
/** Opens the selected card's collapsed "Conditions & best time to go" section (its panel mounts only when open). */
const openConditions = (card: HTMLElement) => {
  const details = within(card).getByText('Conditions & best time to go').closest('details')!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
  return details;
};
const openPrefs = (tab?: 'Roads' | 'Safety') => {
  fireEvent.click(screen.getByRole('button', { name: /^Preferences/ }));
  if (tab) fireEvent.click(screen.getByRole('tab', { name: tab }));
};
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
    expect(screen.getByText(/Pick your car first/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /pick your car/i }));
    expect(useAppStore.getState().setStep).toHaveBeenCalledWith('vehicle');
    expect(screen.queryByRole('button', { name: /find spirited drives/i })).toBeNull();
  });

  it('names the car and style, and sends the user to adjust the style', () => {
    render(<SpiritedDrives />);
    expect(screen.getByRole('heading', { name: 'Spirited drives' })).toBeInTheDocument();
    expect(screen.getByText(/MX-5/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /adjust style/i }));
    expect(useAppStore.getState().setStep).toHaveBeenCalledWith('style');
  });

  it('gives each drive card an Open in Google Maps link', async () => {
    await search();
    const first = BEST_FIRST[0];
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
    expect(screen.getByText('Spirited-drive search works only inside the United States.')).toBeInTheDocument();
    expect(findButton()).toBeDisabled();
    fireEvent.click(findButton());
    expect(discover).not.toHaveBeenCalled();
  });

  it('uses the typed-in place and labels map clicks', async () => {
    render(<SpiritedDrives />);
    chooseCenter();
    await waitFor(() => expect(screen.getByRole('combobox', { name: /center of the area/i })).toHaveValue('Street near 37.24'));
  });

  it('sets the center from "Use my location"', async () => {
    const getCurrentPosition = vi.fn((ok: (p: { coords: { latitude: number; longitude: number } }) => void) =>
      ok({ coords: { latitude: LOS_GATOS.lat, longitude: LOS_GATOS.lng } }),
    );
    vi.stubGlobal('navigator', { ...navigator, geolocation: { getCurrentPosition } });
    try {
      render(<SpiritedDrives />);
      fireEvent.click(screen.getByRole('button', { name: /use my location/i }));
      await waitFor(() => expect(screen.getByRole('combobox', { name: /center of the area/i })).toHaveValue('Current location'));
      expect(findButton()).toBeEnabled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('searches and renders cards in fit-rank order with verdicts, KPIs and the data source', async () => {
    await search();
    const cards = screen.getAllByRole('article');
    expect(cards).toHaveLength(3);
    expect(cards.map((c) => within(c).getByRole('heading', { level: 3 }).textContent)).toEqual(BEST_FIRST.map((d) => d.name).map((n) => expect.stringContaining(n)));
    BEST_FIRST.forEach((d, i) => expect(within(cards[i]).getByText(`Verdict for ${d.name}`)).toBeInTheDocument());
    expect(within(cards[0]).getByText('90 fit')).toBeInTheDocument();
    expect(within(cards[0]).getByText((_, el) => el?.classList.contains('kpi-value') === true && el.textContent === '0.49-0.57 gal')).toBeInTheDocument();
    expect(within(cards[0]).getByText('$6.90-$8.10')).toBeInTheDocument();
    expect(within(cards[0]).getByText('1 h')).toBeInTheDocument();
    expect(within(cards[0]).getByText('Mind the long descent')).toBeInTheDocument();
    expect(within(cards[0]).getByText(/How to drive it in your/)).toBeInTheDocument();
    expect(screen.getByText(/OpenStreetMap routing/)).toBeInTheDocument();
    expect(screen.getByText(/within the posted limit/)).toBeInTheDocument();
    // The twisty fixture has tight corners and a big climb.
    const twisty = cards[2];
    expect(within(twisty).getByText('Tight corners')).toBeInTheDocument();
    expect(within(twisty).getByText('Big climbs')).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('checkbox', { name: /avoid unpaved roads/i }));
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
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByText(/Scouting roads/)).toBeNull();
    expect(findButton()).toBeEnabled();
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
    expect(await screen.findByText(/No spirited drives found/)).toBeInTheDocument();
    expect(screen.getByText('Only a few roads were found nearby.')).toBeInTheDocument();
    expect(screen.getByText(/Try a bigger radius/)).toBeInTheDocument();
    expect(screen.queryAllByRole('article')).toHaveLength(0);
  });

  it('shows server warnings above the results', async () => {
    discover.mockResolvedValue({ ...SAMPLE_DRIVE_RESPONSE, dataSource: 'tomtom', warnings: ['Elevation data was unavailable.'] });
    await search();
    expect(screen.getByText('Elevation data was unavailable.')).toBeInTheDocument();
    expect(screen.getByText(/TomTom "thrilling"/)).toBeInTheDocument();
  });

  it('plans the chosen drive', async () => {
    await search();
    const cards = screen.getAllByRole('article');
    fireEvent.click(within(cards[1]).getByRole('button', { name: /plan this drive/i }));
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
    screen.getAllByRole('button', { name: /plan this drive/i }).forEach((b) => expect(b).toBeDisabled());
    await act(async () => finish(true));
    screen.getAllByRole('button', { name: /plan this drive/i }).forEach((b) => expect(b).toBeEnabled());
  });

  it('passes the area, routes, selected route and highlights to the map and keeps selection in sync', async () => {
    await search();
    expect(mapProps.area?.center).toMatchObject(LOS_GATOS);
    expect(mapProps.routes?.map((r) => r.id)).toEqual(BEST_FIRST.map((d) => d.route.id));
    // The best fit is selected by default, with its highlights as map cues.
    expect(mapProps.selectedRouteId).toBe(BEST_FIRST[0].route.id);
    expect(mapProps.cues).toHaveLength(BEST_FIRST[0].highlights.length);
    const cards = screen.getAllByRole('article');
    expect(cards[0]).toHaveAttribute('aria-current', 'true');

    // Clicking a route on the map selects its card.
    act(() => mapProps.onSelectRoute?.(BEST_FIRST[2].route.id));
    expect(mapProps.selectedRouteId).toBe(BEST_FIRST[2].route.id);
    expect(screen.getAllByRole('article')[2]).toHaveAttribute('aria-current', 'true');
    expect(screen.getAllByRole('article')[0]).not.toHaveAttribute('aria-current');

    // "Show on map" selects the card's route.
    fireEvent.click(within(screen.getAllByRole('article')[1]).getByRole('button', { name: /show .* on map/i }));
    expect(mapProps.selectedRouteId).toBe(BEST_FIRST[1].route.id);
    expect(within(screen.getAllByRole('article')[1]).getByRole('button', { name: /show .* on map/i })).toHaveAttribute('aria-pressed', 'true');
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
    const drawButton = () => screen.getByRole('button', { name: /draw area on map|cancel drawing/i });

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
      expect(drawButton()).toHaveTextContent('Draw area on map');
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
      // The drawn box's size is in the sticky bar (and in the area form, open while the results are for another area).
      expect(within(screen.getByRole('region', { name: 'Search area and preferences' })).getByText(/about \d+ × \d+ mi/)).toBeInTheDocument();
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
      expect(screen.getByText('Spirited-drive search works only inside the United States.')).toBeInTheDocument();
    });
  });

  describe('remote loop starts and startAtCenter', () => {
    const startAtCenterBox = () => screen.getByRole('checkbox', { name: /start loops at this location/i });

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

    it('hides the startAtCenter checkbox in drawn-box mode and always sends startAtCenter: false', async () => {
      discover.mockImplementation(async (body) => ({ ...SAMPLE_DRIVE_RESPONSE, area: body.area }));
      render(<SpiritedDrives />);
      // Even if the user previously checked startAtCenter in radius mode, a drawn box sends false.
      fireEvent.click(startAtCenterBox());
      expect(startAtCenterBox()).toBeChecked();

      fireEvent.click(screen.getByRole('button', { name: /draw area on map/i }));
      fireEvent.click(screen.getByText('map-draw-box'));
      await screen.findAllByRole('article');
      expect(screen.queryByRole('checkbox', { name: /start loops at this location/i })).toBeNull();
      expect(lastPrimaryRequest(discover).startAtCenter).toBe(false);
      expect(screen.queryByText(/You changed the area/)).toBeNull();

      // Clearing the drawn box restores the checkbox (still checked) and marks results stale.
      editArea();
      fireEvent.click(screen.getByRole('button', { name: 'Clear drawn area' }));
      expect(startAtCenterBox()).toBeChecked();
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
    });

    it('shows remote start notes and moves the start map pin when the selected drive starts away from center', async () => {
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
      const cards = screen.getAllByRole('article');
      expect(cards).toHaveLength(3);

      // Rank 1 (NE remote start with startRoad) shows compass direction and road name, and places map start pin at neStart.
      expect(within(cards[0]).getByText(/Starts .* NE on Skyline Blvd/)).toBeInTheDocument();
      expect(mapProps.waypoints).toHaveLength(1);
      expect(mapProps.waypoints?.[0]).toMatchObject({
        id: `drive-start-${remoteNeDrive.id}`,
        kind: 'start',
        label: `${remoteNeDrive.name} (Skyline Blvd)`,
        lat: neStart.lat,
        lng: neStart.lng,
      });

      // Rank 2 (SW remote start without startRoad) shows SW bearing without "on ...", and updates map pin on select.
      expect(within(cards[1]).getByText(/^Starts .* SW$/)).toBeInTheDocument();
      fireEvent.click(within(cards[1]).getByRole('button', { name: /show .* on map/i }));
      expect(mapProps.waypoints?.[0]).toMatchObject({
        id: `drive-start-${remoteSwDrive.id}`,
        kind: 'start',
        label: `${remoteSwDrive.name} start`,
        lat: swStart.lat,
        lng: swStart.lng,
      });

      // Rank 3 (starts at center) renders no remote start note and returns the map pin to center.
      expect(within(cards[2]).queryByText(/^Starts /)).toBeNull();
      fireEvent.click(within(cards[2]).getByRole('button', { name: /show .* on map/i }));
      expect(mapProps.waypoints?.[0]).toMatchObject({
        id: 'drive-center',
        kind: 'start',
        lat: LOS_GATOS.lat,
        lng: LOS_GATOS.lng,
      });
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
      expect(screen.getByText(SAMPLE_OPEN_ROAD_DRIVE.name)).toBeInTheDocument();

      // Now background prefetch starts with priority: 'background'.
      await waitFor(() => expect(bgCalls(discover)).toHaveLength(1));
      expect(bgCalls(discover)[0][0].avoidPopulated).toBe(true);
      expect(mapProps.routes).toHaveLength(2);
    });

    it('keeps map route selection, Show on map, and cards interactive while background prefetch is pending', async () => {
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

      fireEvent.click(within(screen.getAllByRole('article')[0]).getByRole('button', { name: /show .* on map/i }));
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
      fireEvent.click(screen.getByRole('button', { name: 'Twisties' }));
      expect(screen.queryByText(/Search again/i)).toBeNull();
      expect(screen.getAllByRole('article')).toHaveLength(1);
      expect(screen.getByText(SAMPLE_TWISTY_DRIVE.name)).toBeInTheDocument();
      expect(discover).toHaveBeenCalledTimes(2);

      // Switch back to Balanced -> swaps instantly back with zero extra API calls.
      fireEvent.click(screen.getByRole('button', { name: 'Balanced' }));
      expect(screen.getAllByRole('article')).toHaveLength(2);
      expect(screen.getByText(SAMPLE_OPEN_ROAD_DRIVE.name)).toBeInTheDocument();
      expect(discover).toHaveBeenCalledTimes(2);

      // Toggling Allow moderately populated areas in Preferences also swaps instantly.
      openPrefs('Roads');
      fireEvent.click(screen.getByRole('checkbox', { name: /moderately populated/i }));
      expect(screen.queryByText(/Search again/i)).toBeNull();
      expect(screen.getByText(SAMPLE_TWISTY_DRIVE.name)).toBeInTheDocument();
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
      fireEvent.click(screen.getByRole('button', { name: 'Twisties' }));
      expect(screen.getByText(/Loading quieter roads away from towns/)).toBeInTheDocument();
      expect(screen.queryAllByRole('article')).toHaveLength(0);
      expect(mapProps.onMapClick).toBeDefined();

      // Background resolves -> new drives render automatically.
      await act(async () => bg.resolve(QUIET_RES));
      expect(await screen.findByText(SAMPLE_TWISTY_DRIVE.name)).toBeInTheDocument();
      expect(screen.queryByText(/Loading quieter roads away from towns/)).toBeNull();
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
      expect(screen.getByText(SAMPLE_OPEN_ROAD_DRIVE.name)).toBeInTheDocument();

      // Switch to failed preference -> shows retry banner.
      fireEvent.click(screen.getByRole('button', { name: 'Twisties' }));
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('Background busy');

      // Clicking Retry loads the preference cleanly (foreground priority).
      fireEvent.click(within(alert).getByRole('button', { name: /retry/i }));
      expect(await screen.findByText(SAMPLE_TWISTY_DRIVE.name)).toBeInTheDocument();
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
      fireEvent.click(screen.getByRole('checkbox', { name: /avoid unpaved roads/i }));
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
      // Toggle back to match searchedAvoidUnpaved so stale clears, switch to Twisties, start a search, then Cancel.
      fireEvent.click(screen.getByRole('checkbox', { name: /avoid unpaved roads/i }));
      fireEvent.click(screen.getByRole('button', { name: 'Twisties' }));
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
    await waitFor(() => expect(screen.getAllByText(/^Risk \d+ · High$/).length).toBe(3));
    openConditions(screen.getAllByRole('article')[0]);
    expect(await screen.findByText(/Right now: Not advised/)).toBeInTheDocument();
    expect(screen.getAllByText(/^Risk \d+ · High$/).length).toBe(3);
    openPrefs('Safety');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide high-risk drives' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close preferences' }));
    expect(await screen.findByText(/Every drive here is high risk right now/)).toBeInTheDocument();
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
    expect((await screen.findAllByText(/^Risk \d+ · High$/)).length).toBe(3);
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
    expect(screen.getByText("100% roads you've driven")).toBeInTheDocument();
    const beforeCount = screen.getAllByRole('article').length;
    expect(beforeCount).toBe(3);

    openPrefs('Roads');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide mostly-driven drives' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close preferences' }));

    expect(screen.getByText(/1 mostly-driven drive hidden/)).toBeInTheDocument();
    expect(screen.getAllByRole('article').length).toBe(beforeCount - 1);

    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getAllByRole('article').length).toBe(beforeCount);
    useMyDrives.setState({ drives: {}, hideMostlyDriven: false });
  });

  describe('layout: sticky bar, area form and Preferences drawer', () => {
    const bar = () => within(screen.getByRole('region', { name: 'Search area and preferences' }));

    it('folds the area form into the bar after a search, and opens it again with Edit area or a moved center', async () => {
      render(<SpiritedDrives />);
      expect(screen.queryByRole('button', { name: 'Edit area' })).toBeNull();
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      await waitFor(() => expect(bar().getByText(/20 mi radius/)).toBeInTheDocument());
      expect(screen.queryByRole('button', { name: /find spirited drives/i })).toBeNull();

      const edit = bar().getByRole('button', { name: 'Edit area' });
      expect(edit).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(edit);
      expect(findButton()).toBeEnabled();
      const hide = bar().getByRole('button', { name: 'Hide area' });
      expect(hide).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(hide);
      expect(screen.queryByRole('button', { name: /find spirited drives/i })).toBeNull();

      // A new center on the map opens the form by itself (it stays open until the area is searched).
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
      expect(findButton()).toBeEnabled();
      expect(bar().queryByRole('button', { name: /edit area|hide area/i })).toBeNull();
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
      act(() => mapProps.onMapClick?.({ lat: 37.6, lng: -122.2 }));
      expect(screen.getByText('Search center moved.')).toBeInTheDocument();
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(useDrivesStore.getState().center).toMatchObject({ lat: searched.lat, lng: searched.lng, label: searched.label });
      expect(screen.queryByText('Search center moved.')).toBeNull();
      expect(screen.queryByText(/You changed the area/)).toBeNull();
      expect(screen.getAllByRole('article').length).toBeGreaterThan(0);
    });

    it('drops Undo once the center changes some other way', async () => {
      await search();
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
      act(() => useDrivesStore.getState().setCenter({ lat: 37.7, lng: -122.3, label: 'Typed place' }));
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    });

    it('restores a drawn box with Undo', async () => {
      render(<SpiritedDrives />);
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      editArea();
      fireEvent.click(screen.getByRole('button', { name: /draw area on map/i }));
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

    it('opens Preferences as a side drawer: tabs by click or arrow keys, Escape closes it and focus goes back', async () => {
      await search();
      const btn = screen.getByRole('button', { name: 'Preferences' });
      fireEvent.click(btn);
      const dialog = screen.getByRole('dialog', { name: 'Preferences' });
      expect(btn).toHaveAttribute('aria-expanded', 'true');
      const roads = within(dialog).getByRole('tab', { name: 'Roads' });
      expect(roads).toHaveAttribute('aria-selected', 'true');
      fireEvent.keyDown(roads, { key: 'ArrowRight' });
      expect(within(dialog).getByRole('tab', { name: 'Safety' })).toHaveAttribute('aria-selected', 'true');
      expect(within(dialog).getByRole('checkbox', { name: 'Hide high-risk drives' })).toBeInTheDocument();
      // Desktop: the drawer sits beside the list, with no phone footer; the cards stay in view.
      expect(within(dialog).queryByRole('button', { name: /^Show \d+ drive/ })).toBeNull();
      expect(screen.getAllByRole('article')).toHaveLength(3);

      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(dialog).not.toHaveAttribute('open');
      expect(btn).toHaveAttribute('aria-expanded', 'false');
      expect(document.activeElement).toBe(btn);
    });

    it("shows the selected drive's conditions inside its card, collapsed", async () => {
      await search();
      const cards = screen.getAllByRole('article');
      const section = within(cards[0]).getByText('Conditions & best time to go').closest('details')!;
      expect(section).not.toHaveAttribute('open');
      // Closed, the panel isn't mounted at all.
      expect(within(section).queryByRole('heading', { name: /Conditions & risk/ })).toBeNull();
      openConditions(cards[0]);
      expect(within(section).getByRole('heading', { name: /Conditions & risk/ })).toBeInTheDocument();
      expect(within(cards[1]).queryByText('Conditions & best time to go')).toBeNull();
      fireEvent.click(within(cards[1]).getByRole('button', { name: /show .* on map/i }));
      expect(within(screen.getAllByRole('article')[1]).getByText('Conditions & best time to go')).toBeInTheDocument();
      // Back on the first drive the section returns closed, and so does its panel (not mounted behind a closed summary).
      fireEvent.click(within(screen.getAllByRole('article')[0]).getByRole('button', { name: /show .* on map/i }));
      const again = within(screen.getAllByRole('article')[0]).getByText('Conditions & best time to go').closest('details')!;
      expect(again).not.toHaveAttribute('open');
      expect(within(again).queryByRole('heading', { name: /Conditions & risk/ })).toBeNull();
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
    const section = () => screen.getByRole('region', { name: 'Spirited drives' });

    it('stacks form and map before a search, then switches between the list and a full map with a mini card', async () => {
      render(<SpiritedDrives />);
      expect(section()).not.toHaveAttribute('data-view');
      expect(screen.queryByRole('button', { name: 'Map' })).toBeNull();
      chooseCenter();
      fireEvent.click(findButton());
      await screen.findAllByRole('article');
      expect(section()).toHaveAttribute('data-view', 'list');

      fireEvent.click(screen.getByRole('button', { name: 'Map' }));
      expect(section()).toHaveAttribute('data-view', 'map');
      const mini = within(screen.getByRole('group', { name: 'Selected drive' }));
      expect(mini.getByText(BEST_FIRST[0].name)).toBeInTheDocument();
      fireEvent.click(mini.getByRole('button', { name: 'Next drive' }));
      expect(mapProps.selectedRouteId).toBe(BEST_FIRST[1].route.id);
      fireEvent.click(mini.getByRole('button', { name: 'Previous drive' }));
      fireEvent.click(mini.getByRole('button', { name: 'Previous drive' }));
      expect(mapProps.selectedRouteId).toBe(BEST_FIRST[2].route.id);
      fireEvent.click(mini.getByRole('button', { name: `Plan this drive: ${BEST_FIRST[2].name}` }));
      expect(useAppStore.getState().planDrive).toHaveBeenCalledWith(BEST_FIRST[2]);

      fireEvent.click(mini.getByRole('button', { name: 'Details' }));
      expect(section()).toHaveAttribute('data-view', 'list');
      fireEvent.click(within(screen.getAllByRole('article')[1]).getByRole('button', { name: /show .* on map/i }));
      expect(section()).toHaveAttribute('data-view', 'map');
      expect(mapProps.selectedRouteId).toBe(BEST_FIRST[1].route.id);
      fireEvent.click(screen.getByRole('button', { name: 'List' }));
      expect(section()).toHaveAttribute('data-view', 'list');
    });

    it('asks to search a moved area from the map view, and drawing switches to the map', async () => {
      await search();
      editArea();
      fireEvent.click(screen.getByRole('button', { name: /draw area on map/i }));
      expect(section()).toHaveAttribute('data-view', 'map');
      expect(screen.getByText('Drag on the map to draw the area.')).toBeInTheDocument();
      fireEvent.click(within(screen.getByRole('group', { name: 'Selected drive' })).getByRole('button', { name: 'Cancel' }));
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      const mini = within(screen.getByRole('group', { name: 'Selected drive' }));
      expect(mini.getByText(/You moved the area/)).toBeInTheDocument();
      fireEvent.click(mini.getByRole('button', { name: 'Find drives here' }));
      await waitFor(() => expect(primaryCalls(discover)).toHaveLength(2));
      expect(lastPrimaryRequest(discover).area.lat).toBe(37.5);
    });

    it('offers Undo on the mini card after a map tap moved the center', async () => {
      await search();
      fireEvent.click(screen.getByRole('button', { name: 'Map' }));
      const searched = { ...useDrivesStore.getState().center! };
      act(() => mapProps.onMapClick?.({ lat: 37.5, lng: -122.1 }));
      const mini = within(screen.getByRole('group', { name: 'Selected drive' }));
      expect(mini.getByText(/You moved the area/)).toBeInTheDocument();
      fireEvent.click(mini.getByRole('button', { name: 'Undo' }));
      expect(useDrivesStore.getState().center).toMatchObject({ lat: searched.lat, lng: searched.lng });
      expect(within(screen.getByRole('group', { name: 'Selected drive' })).queryByText(/You moved the area/)).toBeNull();
    });

    it('keeps the hidden map still behind the list and catches it up when the map view opens', async () => {
      await search();
      expect(section()).toHaveAttribute('data-view', 'list');
      const shown = mapProps.selectedRouteId;
      act(() => useDrivesStore.getState().select(BEST_FIRST[2].id));
      expect(mapProps.selectedRouteId).toBe(shown);
      fireEvent.click(screen.getByRole('button', { name: 'Map' }));
      expect(mapProps.selectedRouteId).toBe(BEST_FIRST[2].route.id);
    });

    it('shows Preferences as a bottom sheet whose footer counts the drives and closes it', async () => {
      await search();
      fireEvent.click(screen.getByRole('button', { name: 'Preferences' }));
      const dialog = screen.getByRole('dialog', { name: 'Preferences' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Show 3 drives' }));
      expect(dialog).not.toHaveAttribute('open');
    });
  });
});

