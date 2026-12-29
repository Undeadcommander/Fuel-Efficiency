// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SIGNAL_SETTINGS, signalKey } from '../../shared/signals';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE, SAMPLE_THRILLING_ROUTE } from '../../shared/fixtures/routes';
import type { DrivingCue, ManeuverType, RouteCandidate, SignalEstimate, TrafficControl, Waypoint } from '../../shared/types';
import { useAppStore } from '../../state/store';

const providers = vi.hoisted(() => ({ value: { status: 'ready', tomtom: false } as { status: 'loading' | 'ready'; tomtom: boolean } }));
vi.mock('./mapEnv', async (orig) => ({
  ...(await orig<typeof import('./mapEnv')>()),
  useMapProviders: () => providers.value,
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
  providers.value = { status: 'ready', tomtom: false };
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
    // (The active cue's popup opens as soon as the map move ends, so scope the label to the legend.)
    expect(within(container.querySelector('.rm-legend') as HTMLElement).getByText('Coast')).toBeInTheDocument();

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

  it('keeps a traffic light above an overlapping cue unless that cue is selected', async () => {
    const alma = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.crossStreet === 'Alma St')!;
    const cue = { ...cues[0], lat: alma.lat, lng: alma.lng, atDistanceM: alma.distanceM };
    const props = { routes: [SAMPLE_ECO_ROUTE], selectedRouteId: 'sample-eco', cues: [cue] };
    const { rerender } = render(<RouteMap {...props} />);
    const light = await screen.findByTitle(/Traffic light at Alma St/);
    const coast = screen.getByTitle('Coast: Lift off early');
    expect(light.parentElement).toBe(coast.parentElement);
    expect(Number(light.style.zIndex)).toBeGreaterThan(Number(coast.style.zIndex));
    rerender(<RouteMap {...props} activeCueId={cue.id} />);
    expect(Number(coast.style.zIndex)).toBeGreaterThan(Number(light.style.zIndex));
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
    // In Leaflet's popup pane, above the cue markers.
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

describe('RouteMap: per-light signal estimates', () => {
  const BASIS = ['minor street onto a major road', 'PM peak'];
  const MAPILLARY: SignalEstimate = { redChance: 0.7, waitS: 38, basis: BASIS, sources: ['mapillary'] };
  const CITY_RULE: SignalEstimate = { redChance: 0.7, waitS: 38, basis: ['NYC no turn on red'], sources: ['city-rule'] };
  const OSM: SignalEstimate = { redChance: 0.55, waitS: 25, basis: ['busy arterial'], sources: ['osm'] };

  const ALMA = 'Traffic light at Alma St · Red ~70% · 38 s · est.';
  const ECR = 'Traffic light at El Camino Real · Red ~70% · 38 s · est.';
  const SAND_HILL = 'Traffic light at Sand Hill Rd · Red ~55% · 25 s · est.';
  const ALMA_DEFAULT = 'Traffic light at Alma St · Red ~40% · 30 s';

  /** Eco route: Alma (straight, Mapillary), El Camino at 1200 m (right turn, NYC rule), Sand Hill (left turn, OSM). */
  function makeRoute(rightTurnType: ManeuverType = 'turn-right'): RouteCandidate {
    const trafficControls = SAMPLE_ECO_ROUTE.trafficControls!.map((c): TrafficControl => {
      if (c.kind !== 'signal') return c;
      if (c.crossStreet === 'Alma St') return { ...c, estimate: MAPILLARY, turnOnRed: 'prohibited' };
      if (c.crossStreet === 'El Camino Real' && c.distanceM === 1200) return { ...c, estimate: CITY_RULE, turnOnRed: 'prohibited' };
      if (c.crossStreet === 'Sand Hill Rd') return { ...c, estimate: OSM, turnOnRed: 'prohibited' };
      return c;
    });
    const maneuvers = SAMPLE_ECO_ROUTE.maneuvers.map((m) => (m.distanceM === 1200 ? { ...m, type: rightTurnType } : m));
    return { ...SAMPLE_ECO_ROUTE, trafficControls, maneuvers };
  }

  const alma = () => SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.crossStreet === 'Alma St')!;
  const popup = (container: HTMLElement) => container.querySelector<HTMLElement>('.leaflet-popup-content')!;

  async function renderMap(route: RouteCandidate = makeRoute()) {
    const utils = render(<RouteMap routes={[route]} selectedRouteId={route.id} />);
    await waitFor(() => expect(utils.container.querySelector('.leaflet-container')).not.toBeNull());
    return utils;
  }

  it('titles the marker with the estimate and shows it with its basis, Mapillary credit and no stray tags in the popup', async () => {
    const { container } = await renderMap();
    const marker = screen.getByTitle(ALMA);
    expect(marker).toBeInTheDocument();

    fireEvent.click(marker);
    await screen.findByLabelText('Red chance %');
    const p = popup(container);
    expect(p.querySelector('.rm-ctrl-status')).toHaveTextContent('Red ~70% · 38 s · est.');
    // The "(default)" tag is for defaults only; "· est." already says it's estimated (no duplicate sr-only text).
    expect(p.querySelector('.rm-ctrl-status')).not.toHaveTextContent('(default)');
    expect(p.querySelector('.rm-ctrl-status')).not.toHaveTextContent('(estimated)');
    expect(screen.getByLabelText('Red chance %')).toHaveValue(70);
    expect(screen.getByLabelText('Wait (s)')).toHaveValue(38);

    expect(p).toHaveTextContent(BASIS.join(' · '));
    expect(p.querySelector('.light-editor-source')!.textContent).toMatch(/Sign data\s*©\s*Mapillary/);
    const link = p.querySelector<HTMLAnchorElement>('a[href="https://www.mapillary.com"]')!;
    expect(link).not.toBeNull();
    expect(link.querySelector('svg')).not.toBeNull();
    expect(p).not.toHaveTextContent('NYC rule');
    // Alma is a straight-through light even though turn on red is prohibited there.
    expect(p).not.toHaveTextContent('No turn on red');
    expect(screen.getByRole('button', { name: 'Use estimate for Traffic light at Alma St' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Use default/ })).toBeNull();
  });

  it('shows the "NYC rule" badge and "No turn on red" (right turn) in the popup', async () => {
    const { container } = await renderMap();
    fireEvent.click(screen.getByTitle(ECR));
    await screen.findByLabelText('Red chance %');
    const p = popup(container);
    expect(p).toHaveTextContent('NYC rule');
    expect(p).toHaveTextContent('NYC no turn on red');
    expect(p).toHaveTextContent('No turn on red');
    expect(p.querySelector('.light-editor-ntor')).toHaveClass('badge', 'warn');
    expect(p).not.toHaveTextContent('Sign data');
    expect(p.querySelector('a[href="https://www.mapillary.com"]')).toBeNull();
  });

  it('shows "No turn on red" for sharp-right too, but not for straight or left movements', async () => {
    for (const type of ['sharp-right', 'straight', 'turn-left'] as const) {
      const { container, unmount } = await renderMap(makeRoute(type));
      fireEvent.click(screen.getByTitle(ECR));
      await screen.findByLabelText('Red chance %');
      if (type === 'sharp-right') expect(popup(container)).toHaveTextContent('No turn on red');
      else expect(popup(container)).not.toHaveTextContent('No turn on red');
      unmount();
    }

    // Sand Hill: the route turns left there, so the prohibition does not apply.
    const { container } = await renderMap();
    fireEvent.click(screen.getByTitle(SAND_HILL));
    await screen.findByLabelText('Red chance %');
    expect(popup(container)).toHaveTextContent('busy arterial');
    expect(popup(container)).not.toHaveTextContent('No turn on red');
    expect(popup(container)).not.toHaveTextContent('Sign data');
    expect(popup(container)).not.toHaveTextContent('NYC rule');
  });

  it('replaces the estimate with custom values and "Use estimate" clears both overrides in the store', async () => {
    const key = signalKey(alma());
    await renderMap();
    fireEvent.click(screen.getByTitle(ALMA));
    const red = await screen.findByLabelText('Red chance %');

    fireEvent.focus(red);
    fireEvent.change(red, { target: { value: '90' } });
    fireEvent.keyDown(red, { key: 'Enter' });
    const wait = screen.getByLabelText('Wait (s)');
    fireEvent.focus(wait);
    fireEvent.change(wait, { target: { value: '75' } });
    fireEvent.blur(wait);
    expect(useAppStore.getState().signals.overrides[key]).toBe(0.9);
    expect(useAppStore.getState().signals.waitOverrides[key]).toBe(75);

    expect(screen.getByTitle('Traffic light at Alma St · Red 90% · 75 s (custom)')).toBeInTheDocument();
    expect(screen.queryByTitle(ALMA)).toBeNull();
    expect(screen.getByText('(custom)')).toBeInTheDocument();

    const useEstimate = screen.getByRole('button', { name: 'Use estimate for Traffic light at Alma St' });
    expect(useEstimate).toBeEnabled();
    fireEvent.click(useEstimate);
    expect(useAppStore.getState().signals.overrides[key]).toBeUndefined();
    expect(useAppStore.getState().signals.waitOverrides[key]).toBeUndefined();
    expect(screen.getByTitle(ALMA)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use estimate for Traffic light at Alma St' })).toBeDisabled();
  });

  it('reverts marker title and popup to the global defaults when smartDefaults is OFF', async () => {
    useAppStore.setState({ signals: { ...DEFAULT_SIGNAL_SETTINGS, smartDefaults: false, overrides: {} } });
    const { container } = await renderMap();
    expect(screen.queryByTitle(ALMA)).toBeNull();
    fireEvent.click(screen.getByTitle(ALMA_DEFAULT));
    await screen.findByLabelText('Red chance %');
    const p = popup(container);
    expect(p.querySelector('.rm-ctrl-status')).toHaveTextContent('Red ~40% · 30 s');
    expect(p.querySelector('.rm-ctrl-status')).not.toHaveTextContent('est.');
    expect(screen.getByText('(default)')).toBeInTheDocument();
    expect(screen.getByLabelText('Red chance %')).toHaveValue(40);
    expect(screen.getByLabelText('Wait (s)')).toHaveValue(30);
    expect(p).not.toHaveTextContent(BASIS.join(' · '));
    expect(p).not.toHaveTextContent('Sign data');
    expect(screen.queryByRole('button', { name: /Use estimate/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Use default red chance for Traffic light at Alma St' })).toBeInTheDocument();
  });

  it('flips live between estimate and defaults when the setting is toggled while a popup is open', async () => {
    const { container } = await renderMap();
    fireEvent.click(screen.getByTitle(ALMA));
    await screen.findByLabelText('Red chance %');
    expect(popup(container)).toHaveTextContent('Sign data');

    act(() => useAppStore.getState().setSignalChances({ smartDefaults: false }));
    expect(screen.getByTitle(ALMA_DEFAULT)).toBeInTheDocument();
    expect(screen.queryByTitle(ALMA)).toBeNull();
    expect(screen.getByText('(default)')).toBeInTheDocument();
    expect(popup(container)).not.toHaveTextContent('Sign data');

    act(() => useAppStore.getState().setSignalChances({ smartDefaults: true }));
    expect(screen.getByTitle(ALMA)).toBeInTheDocument();
    expect(popup(container)).toHaveTextContent('Sign data');
  });

  it('lights without an estimate keep the global defaults while estimated ones use theirs', async () => {
    await renderMap();
    // The second El Camino Real light (18,200 m) has no estimate.
    expect(screen.getByTitle('Traffic light at El Camino Real · Red ~40% · 30 s')).toBeInTheDocument();
    expect(screen.getByTitle(ECR)).toBeInTheDocument();
  });

  describe('Mapillary attribution in the Leaflet attribution control', () => {
    const attribution = (container: HTMLElement) => container.querySelector<HTMLElement>('.leaflet-control-attribution')!;
    const mapillaryLink = (container: HTMLElement) => attribution(container).querySelector<HTMLAnchorElement>('a[href="https://www.mapillary.com"]');

    it('credits Mapillary only while the selected route has a Mapillary-sourced control', async () => {
      const withMapillary = makeRoute();
      const without: RouteCandidate = SAMPLE_THRILLING_ROUTE;
      const { container, rerender } = render(<RouteMap routes={[withMapillary, without]} selectedRouteId={withMapillary.id} />);
      await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());

      expect(attribution(container)).toHaveTextContent(/Sign data\s*©\s*Mapillary/);
      const link = mapillaryLink(container)!;
      expect(link).not.toBeNull();
      expect(link).toHaveAttribute('target', '_blank');
      expect(link.getAttribute('rel')).toContain('noopener');
      expect(link.querySelector('svg')).not.toBeNull();
      // The tile attribution is still there alongside it.
      expect(attribution(container)).toHaveTextContent('OpenStreetMap');

      rerender(<RouteMap routes={[withMapillary, without]} selectedRouteId={without.id} />);
      expect(mapillaryLink(container)).toBeNull();
      expect(attribution(container)).not.toHaveTextContent('Mapillary');
      expect(attribution(container)).toHaveTextContent('OpenStreetMap');

      rerender(<RouteMap routes={[withMapillary, without]} selectedRouteId={withMapillary.id} />);
      expect(mapillaryLink(container)).not.toBeNull();
      // Exactly one credit, even after switching back and forth.
      expect(attribution(container).querySelectorAll('a[href="https://www.mapillary.com"]')).toHaveLength(1);
    });

    it('drops the Mapillary credit when smart estimates are switched off (its data is no longer shown)', async () => {
      const withMapillary = makeRoute();
      const { container, rerender } = render(<RouteMap routes={[withMapillary]} selectedRouteId={withMapillary.id} />);
      await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
      expect(mapillaryLink(container)).not.toBeNull();
      const off = { ...DEFAULT_SIGNAL_SETTINGS, smartDefaults: false };
      rerender(<RouteMap routes={[withMapillary]} selectedRouteId={withMapillary.id} signalSettings={off} />);
      expect(mapillaryLink(container)).toBeNull();
      rerender(<RouteMap routes={[withMapillary]} selectedRouteId={withMapillary.id} signalSettings={DEFAULT_SIGNAL_SETTINGS} />);
      expect(mapillaryLink(container)).not.toBeNull();
    });

    it('does not credit Mapillary for routes with only OSM or city-rule estimates, or no estimates', async () => {
      const osmOnly: RouteCandidate = {
        ...SAMPLE_ECO_ROUTE,
        id: 'osm-only',
        trafficControls: SAMPLE_ECO_ROUTE.trafficControls!.map((c) => (c.kind === 'signal' ? { ...c, estimate: { ...OSM, sources: ['osm', 'city-rule'] as SignalEstimate['sources'] } } : c)),
      };
      const { container } = await renderMap(osmOnly);
      expect(mapillaryLink(container)).toBeNull();
      expect(attribution(container)).not.toHaveTextContent('Mapillary');

      cleanup();
      const plain = await renderMap(SAMPLE_ECO_ROUTE);
      expect(mapillaryLink(plain.container)).toBeNull();
    });

    it('removes the credit when the map unmounts without throwing', async () => {
      const { container, unmount } = await renderMap();
      expect(mapillaryLink(container)).not.toBeNull();
      expect(() => unmount()).not.toThrow();
    });
  });
});

describe('RouteMap tile layers', () => {
  const tileLayers = (c: HTMLElement) => c.querySelectorAll('.leaflet-tile-pane .leaflet-layer').length;

  it('draws no basemap while /api/health is still loading (no tiles requested from a provider that may be replaced)', async () => {
    providers.value = { status: 'loading', tomtom: false };
    const { container, rerender } = render(<RouteMap height={200} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    expect(tileLayers(container)).toBe(0);
    expect(container.querySelector('.leaflet-control-attribution')?.textContent ?? '').not.toMatch(/OpenStreetMap/);

    providers.value = { status: 'ready', tomtom: false };
    rerender(<RouteMap height={201} />); // (RouteMap is memoized: a changed prop is needed to re-render)
    await waitFor(() => expect(tileLayers(container)).toBe(1));
    expect(container.querySelector('.leaflet-control-attribution')?.textContent).toMatch(/OpenStreetMap/);
  });

  it('mounts the traffic-flow overlay only after the basemap had its chance to load', async () => {
    providers.value = { status: 'ready', tomtom: true };
    const { container } = render(<RouteMap showTraffic height={200} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    expect(tileLayers(container)).toBe(1); // basemap first
    expect(container.querySelector('.rm-relief')).toBeNull();
    // jsdom never loads tiles, so the ~800 ms fallback starts the hills and the traffic overlay.
    await waitFor(() => expect(tileLayers(container)).toBe(3), { timeout: 3000 });
    expect(container.querySelector('.rm-relief')).not.toBeNull();
  });
});

describe('RouteMap smooth zoom and camera', () => {
  it('configures continuous wheel zoom and tile fade animation on the Leaflet map', async () => {
    const { container } = render(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = mapOf();
    expect(map.options.scrollWheelZoom).toBe(false);
    expect(map.options.zoomSnap).toBe(0);
    expect(map.options.zoomDelta).toBe(1);
    expect(map.options.fadeAnimation).toBe(true);
    expect(map.options.zoomAnimation).toBe(true);
    expect(map.options.markerZoomAnimation).toBe(true);
  });

  it('does not refit when routes are reordered or refreshed with the same extent, and refits on a new extent', async () => {
    const { container, rerender } = render(
      <RouteMap routes={[SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE]} selectedRouteId="sample-eco" height={300} />,
    );
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = mapOf();
    const fit = vi.spyOn(map, 'fitBounds');
    const fly = vi.spyOn(map, 'flyToBounds');

    // Reordering the same routes (e.g. after scoring/enrichment/refresh) preserves the user's zoom.
    rerender(<RouteMap routes={[SAMPLE_FASTEST_ROUTE, SAMPLE_ECO_ROUTE]} selectedRouteId="sample-fastest" height={300} />);
    expect(fit).not.toHaveBeenCalled();
    expect(fly).not.toHaveBeenCalled();

    // A genuinely different geographic extent does refit.
    const shifted: RouteCandidate = {
      ...SAMPLE_ECO_ROUTE,
      id: 'shifted',
      points: SAMPLE_ECO_ROUTE.points.map((p) => ({ ...p, lat: p.lat + 1, lng: p.lng + 1 })),
    };
    rerender(<RouteMap routes={[shifted]} selectedRouteId="shifted" height={300} />);
    await waitFor(() => expect(fit).toHaveBeenCalledTimes(1));
  });

  it('moves to a route picked from the list, each time it is picked, clear of the card on the left', async () => {
    const routes = [SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE];
    const { container, rerender } = render(<RouteMap routes={routes} selectedRouteId="sample-eco" insetLeft={336} height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = mapOf();
    vi.spyOn(map, 'getSize').mockImplementation(() => Leaflet.point(800, 500));
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
    const go = vi.spyOn(map, 'setView');

    // Picked on the map itself: the user is already looking at it.
    rerender(<RouteMap routes={routes} selectedRouteId="sample-fastest" insetLeft={336} height={300} />);
    expect(go).not.toHaveBeenCalled();
    for (const times of [1, 2]) {
      const focusRoute = { id: 'sample-fastest' };
      rerender(<RouteMap routes={routes} selectedRouteId="sample-fastest" focusRoute={focusRoute} insetLeft={336} height={300} />);
      // New route objects (a re-score) for the same pick leave the view alone.
      rerender(<RouteMap routes={[...routes]} selectedRouteId="sample-fastest" focusRoute={focusRoute} insetLeft={336} height={300} />);
      expect(go).toHaveBeenCalledTimes(times);
    }
    for (const q of SAMPLE_FASTEST_ROUTE.points) {
      const at = map.latLngToContainerPoint([q.lat, q.lng]);
      expect(at.x).toBeGreaterThan(336);
      expect(at.x).toBeLessThan(800);
    }
    vi.unstubAllGlobals();
  });

  it('fades live traffic out before it is gone, and back in if it is switched on again meanwhile', async () => {
    providers.value = { status: 'ready', tomtom: true };
    const { container } = render(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" showTraffic height={300} />);
    const flow = () => container.querySelector<HTMLElement>('.rm-flow');
    // It waits for the basemap (or 0.8 s).
    await waitFor(() => expect(flow()).not.toBeNull(), { timeout: 2000 });
    const button = screen.getByRole('button', { name: 'Live traffic' });
    const layer = flow();
    fireEvent.click(button);
    expect(flow()).toBe(layer);
    expect(layer!.style.opacity).toBe('0');
    fireEvent.click(button);
    expect(flow()).toBe(layer);
    expect(layer!.style.opacity).toBe('0.85');
    fireEvent.click(button);
    await waitFor(() => expect(flow()).toBeNull());
  });

  it("leaves a cue's popup closed when the user takes the map over on the way there", async () => {
    const routes = [SAMPLE_ECO_ROUTE];
    const { container, rerender } = render(<RouteMap routes={routes} selectedRouteId="sample-eco" cues={cues} height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = mapOf();
    vi.spyOn(map, 'flyTo').mockReturnValue(map);
    vi.spyOn(map, 'panTo').mockReturnValue(map);
    const open = vi.spyOn(Leaflet.Marker.prototype, 'openPopup');
    rerender(<RouteMap routes={routes} selectedRouteId="sample-eco" cues={cues} activeCueId="c1" height={300} />);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Recenter the map' }));
    act(() => void map.fire('moveend'));
    await new Promise((r) => setTimeout(r, 100));
    expect(open).not.toHaveBeenCalled();
    rerender(<RouteMap routes={routes} selectedRouteId="sample-eco" cues={cues} activeCueId="c2" height={300} />);
    act(() => void map.fire('moveend'));
    await waitFor(() => expect(open).toHaveBeenCalled());
  });

  it('goes back to the route, or to the picked one, with the recenter button, without setting a point there', async () => {
    const onMapClick = vi.fn();
    const routes = [SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE];
    const { rerender } = render(<RouteMap routes={routes} selectedRouteId="sample-eco" onMapClick={onMapClick} height={300} />);
    const button = await screen.findByRole('button', { name: 'Recenter the map' });
    const map = mapOf();
    vi.spyOn(map, 'getSize').mockImplementation(() => Leaflet.point(800, 500)); // Leaflet changes the one it gets
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
    const middle = (r: RouteCandidate) => Leaflet.latLngBounds(r.points.map((p) => [p.lat, p.lng])).getCenter();
    const awayAndBack = () => {
      map.setView([45, -110], 9, { animate: false });
      fireEvent.pointerDown(button);
      fireEvent.click(button);
      return map.getBounds();
    };
    const all = awayAndBack();
    for (const r of routes) for (const p of r.points) expect(all.contains([p.lat, p.lng])).toBe(true);
    rerender(<RouteMap routes={routes} selectedRouteId="sample-fastest" focusRoute={{ id: 'sample-fastest' }} onMapClick={onMapClick} height={300} />);
    const picked = awayAndBack();
    expect(picked.getCenter().lng).toBeCloseTo(middle(SAMPLE_FASTEST_ROUTE).lng, 1);
    for (const p of SAMPLE_FASTEST_ROUTE.points) expect(picked.contains([p.lat, p.lng])).toBe(true);
    expect(onMapClick).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('pans smoothly to an in-view cue at zoom >= 13 instead of flying, and uses a calm flyTo when zoomed out', async () => {
    const { container, rerender } = render(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" cues={cues} height={300} />);
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const map = mapOf();
    vi.spyOn(map, 'getSize').mockReturnValue(Leaflet.point(800, 500));
    const getZoom = vi.spyOn(map, 'getZoom').mockReturnValue(14);
    vi.spyOn(map, 'getBounds').mockReturnValue(Leaflet.latLngBounds([37.4, -122.3], [37.5, -122.1]));
    const panTo = vi.spyOn(map, 'panTo').mockReturnValue(map);
    const flyTo = vi.spyOn(map, 'flyTo').mockReturnValue(map);

    rerender(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" cues={cues} activeCueId="c1" height={300} />);
    await waitFor(() => expect(panTo).toHaveBeenCalledTimes(1));
    expect(flyTo).not.toHaveBeenCalled();

    // When zoomed out, flyTo runs with a calmer duration instead of a frantic 0.35s arc.
    getZoom.mockReturnValue(9);
    rerender(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" cues={cues} activeCueId="c2" height={300} />);
    await waitFor(() => expect(flyTo).toHaveBeenCalledTimes(1));
    const opts = flyTo.mock.calls[0][2];
    expect(opts?.duration).toBeGreaterThanOrEqual(0.55);
  });

  it('keeps the legend closed after hiding and showing it again', async () => {
    const { container, rerender } = render(
      <RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" cues={cues} showLegend height={300} />,
    );
    await waitFor(() => expect(container.querySelector('.leaflet-container')).not.toBeNull());
    const legend = container.querySelector('details.rm-legend') as HTMLDetailsElement;
    expect(legend.open).toBe(true);

    // Close the legend.
    act(() => {
      legend.open = false;
      legend.dispatchEvent(new Event('toggle'));
    });
    expect(legend.open).toBe(false);

    // Hide the legend, then show it again: it must remember that it was closed.
    rerender(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" cues={cues} showLegend={false} height={300} />);
    expect(container.querySelector('details.rm-legend')).toBeNull();
    rerender(<RouteMap routes={[SAMPLE_ECO_ROUTE]} selectedRouteId="sample-eco" cues={cues} showLegend height={300} />);
    const shownAgain = container.querySelector('details.rm-legend') as HTMLDetailsElement;
    expect(shownAgain).not.toBeNull();
    expect(shownAgain.open).toBe(false);
  });
});
