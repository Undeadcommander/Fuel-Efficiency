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
import { useDrivesStore } from './drivesStore';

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

const { SpiritedDrives } = await import('./SpiritedDrives');

// personalizeDrives (mock) ranks the response in reverse: open road, sweepers, twisty.
const BEST_FIRST = [SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE];

const findButton = () => screen.getByRole('button', { name: /find spirited drives/i });
const chooseCenter = () => fireEvent.click(screen.getByText('map-click-los-gatos'));
const lastRequest = (spy: MockInstance<typeof api.discoverDrives>) => spy.mock.calls[spy.mock.calls.length - 1][0];

let discover: MockInstance<typeof api.discoverDrives>;

beforeEach(() => {
  mapProps = {};
  useDrivesStore.getState().reset();
  useAppStore.setState({
    vehicle: MX5_2020,
    location: { status: 'unknown' },
    setStep: vi.fn(),
    planDrive: vi.fn(async () => true),
  });
  discover = vi.spyOn(api, 'discoverDrives').mockResolvedValue(SAMPLE_DRIVE_RESPONSE);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
    expect(within(cards[0]).getByText('0.53 gal')).toBeInTheDocument();
    expect(within(cards[0]).getByText('$7.50')).toBeInTheDocument();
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
    expect(discover).toHaveBeenCalledTimes(1);
    const req = lastRequest(discover);
    expect(req.area.lat).toBe(LOS_GATOS.lat);
    expect(req.area.lng).toBe(LOS_GATOS.lng);
    expect(req.area.radiusM).toBeCloseTo(milesToMeters(20), 3);
    expect(req.vehicle?.id).toBe(MX5_2020.id);
    expect(req.style).toEqual(useAppStore.getState().style);
    expect(req.avoidUnpaved).toBe(true);
    expect(req.avoidPopulated).toBe(false);
    expect(discover.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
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
    const req = lastRequest(discover);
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
    expect(discover).toHaveBeenCalledTimes(2);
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
      expect(discover).toHaveBeenCalledTimes(1);
      const area = lastRequest(discover).area;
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
      fireEvent.click(screen.getByRole('button', { name: 'Clear drawn area' }));
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: '20 mi' })).toBeChecked();
      expect(mapProps.area?.bounds).toBeUndefined();
      fireEvent.click(findButton());
      await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
      const area = lastRequest(discover).area;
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
      expect(screen.getByRole('radiogroup')).toBeInTheDocument();
    });

    it('searches a coastal box from a start on land, and does not flag the results as stale', async () => {
      discover.mockImplementation(async (body) => ({ ...SAMPLE_DRIVE_RESPONSE, area: body.area }));
      render(<SpiritedDrives />);
      fireEvent.click(drawButton());
      // Monterey Bay: the box center is out at sea.
      act(() => mapProps.onAreaDraw?.({ south: 36.5, west: -122.6, north: 36.8, east: -121.7 }));
      await screen.findAllByRole('article');
      const area = lastRequest(discover).area;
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
      expect(lastRequest(discover).startAtCenter).toBe(false);
      expect(screen.queryByText(/You changed the area/)).toBeNull();

      // Checking the toggle marks existing results stale and sends startAtCenter: true on re-search.
      fireEvent.click(startAtCenterBox());
      expect(startAtCenterBox()).toBeChecked();
      expect(screen.getByText(/You changed the area/)).toBeInTheDocument();

      fireEvent.click(findButton());
      await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
      expect(lastRequest(discover).startAtCenter).toBe(true);
      expect(screen.queryByText(/You changed the area/)).toBeNull();

      // Unchecking again also marks results stale until re-searched.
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
      expect(lastRequest(discover).startAtCenter).toBe(false);
      expect(screen.queryByText(/You changed the area/)).toBeNull();

      // Clearing the drawn box restores the checkbox (still checked) and marks results stale.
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
});
