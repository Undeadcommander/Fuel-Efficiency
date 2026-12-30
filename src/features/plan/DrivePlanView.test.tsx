// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDrivePlan } from '../../engine/routePlan';
import { scoreRoutes } from '../../engine/routeScoring';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import { CIVIC_2020, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { RouteMapProps } from '../map/RouteMap';
import { DEFAULT_PRICES, useAppStore } from '../../state/store';
import { DrivePlanView } from './DrivePlanView';

// Mock Leaflet's RouteMap: the plan view tests only need its props contract.
const mapProps: { last?: RouteMapProps } = {};
vi.mock('../map/RouteMap', () => ({
  RouteMap: (props: RouteMapProps) => {
    mapProps.last = props;
    return (
      <div data-testid="map">
        {props.cues?.slice(0, 3).map((c) => (
          <button key={c.id} type="button" onClick={() => props.onCueClick?.(c.id)}>
            marker {c.id}
          </button>
        ))}
      </div>
    );
  },
}));

const initial = useAppStore.getState();

function loadPlan(vehicle = CIVIC_2020, x = 25) {
  const style = withExhilaration(DEFAULT_STYLE, x);
  const scored = scoreRoutes(SAMPLE_ROUTE_RESPONSE.candidates, vehicle, style, DEFAULT_PRICES);
  const plan = buildDrivePlan(scored[0].route, vehicle, style, DEFAULT_PRICES);
  const planRoutes = vi.fn(async () => undefined);
  const selectRoute = vi.fn();
  useAppStore.setState({
    vehicle,
    style,
    step: 'plan',
    routes: { status: 'ready', response: SAMPLE_ROUTE_RESPONSE, scored, selectedRouteId: scored[0].route.id, userSelected: false },
    plan,
    planRoutes,
    selectRoute,
  });
  return { scored, plan, planRoutes, selectRoute };
}

beforeEach(() => {
  useAppStore.setState(initial, true);
});
afterEach(() => cleanup());

describe('DrivePlanView', () => {
  it('shows the empty state without a plan', () => {
    render(<DrivePlanView />);
    expect(screen.getByText('No drive plan yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Plan a route' }));
    expect(useAppStore.getState().step).toBe('route');
  });

  it('takes the missing point from its map once one was taken away, and plans again', async () => {
    const { planRoutes } = loadPlan();
    const a = { id: 'a', kind: 'start' as const, label: 'Palo Alto, CA', lat: 37.4419, lng: -122.143 };
    const b = { id: 'b', kind: 'end' as const, label: 'San Mateo, CA', lat: 37.5507, lng: -122.3138 };
    useAppStore.setState({ waypoints: [a, b] });
    render(<DrivePlanView />);
    const map = screen.getByTestId('map');
    expect(mapProps.last?.onMapClick).toBeUndefined();
    act(() => useAppStore.getState().setWaypoints([a, { ...b, label: '', lat: NaN, lng: NaN }]));
    expect(screen.getByRole('heading', { name: 'Pick your destination' })).toBeInTheDocument();
    expect(screen.getByTestId('map')).toBe(map); // the same map, where it was
    expect(mapProps.last?.routes ?? []).toHaveLength(0);
    act(() => mapProps.last!.onMapClick!({ lat: 37.5, lng: -122.2 }));
    await waitFor(() => expect(useAppStore.getState().waypoints[1]).toMatchObject({ id: 'b', lat: 37.5, lng: -122.2 }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan my drive' }));
    expect(planRoutes).toHaveBeenCalledTimes(1);
  });

  it('makes a plan again that a reload elsewhere has not kept, also with an empty stop', () => {
    const planRoutes = vi.fn(async () => undefined);
    const a = { id: 'a', kind: 'start' as const, label: 'A', lat: 37.44, lng: -122.14 };
    const none = { id: 's', kind: 'stop' as const, label: '', lat: NaN, lng: NaN };
    const b = { id: 'b', kind: 'end' as const, label: 'B', lat: 37.77, lng: -122.42 };
    const idle = { status: 'idle' as const, scored: [], userSelected: false };
    useAppStore.setState({ vehicle: CIVIC_2020, step: 'plan', plan: undefined, routes: idle, waypoints: [a, b, { ...none, kind: 'end' }], planRoutes });
    render(<DrivePlanView />).unmount();
    expect(planRoutes).not.toHaveBeenCalled(); // no destination
    useAppStore.setState({ waypoints: [a, none, b] });
    render(<DrivePlanView />);
    expect(planRoutes).toHaveBeenCalledTimes(1);
  });

  it('shows loading and error states', () => {
    useAppStore.setState({ routes: { status: 'loading', scored: [], userSelected: false } });
    const { unmount } = render(<DrivePlanView />);
    expect(screen.getByText(/Planning routes/)).toBeInTheDocument();
    unmount();
    const planRoutes = vi.fn(async () => undefined);
    useAppStore.setState({ routes: { status: 'error', scored: [], userSelected: false, error: 'Server down' }, planRoutes });
    render(<DrivePlanView />);
    expect(screen.getByRole('alert')).toHaveTextContent('Server down');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(planRoutes).toHaveBeenCalled();
  });

  it('keeps its card when the plan arrives, which the phone sheet measures', () => {
    useAppStore.setState({ routes: { status: 'loading', scored: [], userSelected: false } });
    const { container } = render(<DrivePlanView />);
    const card = container.querySelector('.sheet-card');
    act(() => void loadPlan());
    expect(screen.getByText('Your MPG')).toBeInTheDocument();
    expect(container.querySelector('.sheet-card')).toBe(card);
  });

  it('renders route cards, KPIs, the chart and cue timeline', () => {
    const { scored, plan, selectRoute } = loadPlan();
    render(<DrivePlanView />);
    const cards = screen.getAllByRole('radio');
    expect(cards).toHaveLength(scored.length);
    expect(cards[0]).toHaveAttribute('aria-checked', 'true');
    expect(within(cards[0]).getByText('Best for your style')).toBeInTheDocument();
    fireEvent.click(cards[2]);
    expect(selectRoute).toHaveBeenCalledWith(scored[2].route.id);
    fireEvent.keyDown(cards[0], { key: 'ArrowRight' });
    expect(selectRoute).toHaveBeenCalledWith(scored[1].route.id);

    expect(screen.getByText('Your MPG')).toBeInTheDocument();
    expect(screen.getByText(/for a typical driver/)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Planned speed and elevation/ })).toBeInTheDocument();
    expect(screen.getAllByText(plan.summary[0]).length).toBeGreaterThan(0);
    expect(mapProps.last?.cues).toBe(plan.cues);
    expect(mapProps.last?.selectedRouteId).toBe(plan.routeId);
    expect(mapProps.last?.routes).toHaveLength(scored.length);
  });

  it('compares the routes on a screen of their own on a phone, and a tap there picks one', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      const { scored, selectRoute } = loadPlan();
      render(<DrivePlanView />);
      const list = screen.getByRole('button', { name: /ways there$/ });
      fireEvent.click(list);
      expect(list).toHaveAttribute('aria-expanded', 'true');
      const compare = screen.getByRole('button', { name: 'Compare in detail' });
      compare.focus();
      fireEvent.keyDown(compare, { key: 'Escape' });
      expect(list).toHaveAttribute('aria-expanded', 'false');
      expect(list).toHaveFocus();
      fireEvent.click(list);
      fireEvent.click(screen.getByRole('button', { name: 'Compare in detail' }));
      const dialog = screen.getByRole('dialog', { name: /ways there$/ });
      expect(dialog).toHaveClass('is-full');
      fireEvent.click(within(dialog).getAllByRole('radio')[1]);
      expect(selectRoute).toHaveBeenCalledWith(scored[1].route.id);
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers Google and Apple Maps links for the selected route', () => {
    const { scored } = loadPlan();
    render(<DrivePlanView />);
    const label = scored[0].route.label;
    fireEvent.click(screen.getByRole('button', { name: 'Open in Maps' }));
    expect(screen.getByRole('link', { name: `Open ${label} in Google Maps (opens in a new tab)` })).toHaveAttribute('href');
    expect(screen.getByRole('link', { name: `Open ${label} in Apple Maps (opens in a new tab)` })).toHaveAttribute('href');
  });

  it('clicking a cue (list or map) makes it active everywhere', () => {
    const { plan } = loadPlan();
    render(<DrivePlanView />);
    const coast = plan.cues.find((c) => c.kind === 'coast')!;
    const timeline = () => within(screen.getByRole('region', { name: 'Where and how to drive' }));
    const item = timeline().getAllByText(coast.title)[0].closest('button')!;
    fireEvent.click(item);
    expect(item).toHaveAttribute('aria-current', 'true');
    expect(mapProps.last?.activeCueId).toBe(coast.id);
    const first = plan.cues[0];
    fireEvent.click(screen.getByRole('button', { name: `marker ${first.id}` }));
    expect(timeline().getByText(first.title).closest('button')).toHaveAttribute('aria-current', 'true');
  });

  it('shows the cue list above the speed & elevation profile', () => {
    loadPlan();
    render(<DrivePlanView />);
    const cues = screen.getByRole('region', { name: 'Where and how to drive' });
    const profile = screen.getByRole('region', { name: /Speed & elevation profile/ });
    expect(cues.compareDocumentPosition(profile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('cue filters hide kinds', () => {
    const { plan } = loadPlan();
    render(<DrivePlanView />);
    const cruiseCount = plan.cues.filter((c) => c.kind === 'cruise').length;
    expect(cruiseCount).toBeGreaterThan(0);
    const filter = screen.getByRole('button', { name: /Cruise/, pressed: true });
    fireEvent.click(filter);
    expect(filter).toHaveAttribute('aria-pressed', 'false');
    const timeline = within(screen.getByRole('region', { name: 'Where and how to drive' }));
    for (const c of plan.cues.filter((x) => x.kind === 'cruise')) expect(timeline.queryByText(c.title)).not.toBeInTheDocument();
  });

  it('traffic bar labels simulated traffic and refreshes on demand', () => {
    const { planRoutes } = loadPlan();
    render(<DrivePlanView />);
    expect(screen.getByText(/Simulated traffic/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh traffic now' }));
    expect(planRoutes).toHaveBeenCalledWith({ isRefresh: true, fresh: true });
  });

  it('shows live traffic time and warnings', () => {
    loadPlan();
    const response = { ...SAMPLE_ROUTE_RESPONSE, trafficSource: 'tomtom-live' as const, warnings: ['Elevation unavailable'] };
    useAppStore.setState({ routes: { ...useAppStore.getState().routes, response } });
    render(<DrivePlanView />);
    expect(screen.getByText(/Live traffic updated .* auto-refresh on/)).toBeInTheDocument();
    expect(screen.getByText('Elevation unavailable')).toBeInTheDocument();
    expect(mapProps.last?.showTraffic).toBe(true);
  });

  it('opens the lights in place of the drive, and comes back to the row that opened them', () => {
    loadPlan();
    render(<DrivePlanView />);
    const opener = () => screen.getByRole('button', { name: /Tell us about the ones you know/ });
    fireEvent.click(opener());
    expect(screen.getByRole('heading', { level: 1, name: /^(Expect|Traffic lights)/ })).toHaveFocus();
    expect(screen.queryByRole('region', { name: 'Where and how to drive' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'The drive' }));
    expect(opener()).toHaveFocus();
    expect(screen.getByRole('region', { name: 'Where and how to drive' })).toBeInTheDocument();
  });

  it('uses MPGe and kWh for an EV', () => {
    loadPlan(MODEL3_2022, 0);
    render(<DrivePlanView />);
    expect(screen.getByText('Your MPGe')).toBeInTheDocument();
    expect(screen.getAllByText(/kWh/).length).toBeGreaterThan(0);
  });
});
