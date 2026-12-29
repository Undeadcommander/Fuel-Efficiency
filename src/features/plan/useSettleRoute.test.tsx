// @vitest-environment jsdom
/** A plan that opened on the first route to arrive moves to a better one by itself, but only at first and untouched. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDrivePlan } from '../../engine/routePlan';
import { scoreRoutes } from '../../engine/routeScoring';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { RouteCandidate } from '../../shared/types';
import { DEFAULT_PRICES, loadPlanEngine, planInputsKey, useAppStore, type RoutesState } from '../../state/store';
import { DrivePlanView } from './DrivePlanView';
import { SETTLE_MS } from './useSettleRoute';

vi.mock('../map/RouteMap', () => ({ RouteMap: () => <div data-testid="map" /> }));
await loadPlanEngine();

const initial = useAppStore.getState();
const app = () => useAppStore.getState();
const setRoutes = (r: Partial<RoutesState>) => act(() => useAppStore.setState({ routes: { ...app().routes, ...r } }));
const OFFER = /^(Faster|Cheaper|More fun) route/;

/** The plan is on the slowest road while the others are still on their way. */
function openOnWorst() {
  const candidates: RouteCandidate[] = SAMPLE_ROUTE_RESPONSE.candidates.map((c, i) => ({ ...c, trafficControls: c.trafficControls ?? [], travelTimeS: c.travelTimeS + i }));
  const scored = scoreRoutes(candidates, CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES);
  const best = scored[0]!.route.id;
  const worst = scored.at(-1)!.route;
  useAppStore.setState({ vehicle: CIVIC_2020, style: DEFAULT_STYLE, step: 'plan', plan: buildDrivePlan(worst, CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES) });
  useAppStore.setState({
    routes: {
      status: 'ready',
      response: { ...SAMPLE_ROUTE_RESPONSE, candidates },
      scored,
      selectedRouteId: worst.id,
      userSelected: false,
      inputsKey: planInputsKey(app()),
      streaming: true,
      unsettled: true,
    },
  });
  render(<DrivePlanView />);
  return { best, worst: worst.id };
}

beforeEach(() => {
  vi.useFakeTimers();
  useAppStore.setState(initial, true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useSettleRoute', () => {
  it('moves once to the better route when the comparison is done', () => {
    const { best, worst } = openOnWorst();
    expect(screen.getByText(/Comparing more routes/)).not.toHaveTextContent('Yours stays');
    expect(app().plan?.routeId).toBe(worst);
    setRoutes({ streaming: false });
    expect(app().plan?.routeId).toBe(best);
    expect(app().routes).toMatchObject({ selectedRouteId: best, userSelected: false, unsettled: false });
    expect(screen.queryByText(OFFER)).toBeNull();
    expect(screen.getByText(/^Now on a better route/)).toBeInTheDocument();
    // A new ranking after that moves nothing.
    setRoutes({ scored: [...app().routes.scored].reverse() });
    expect(app().plan?.routeId).toBe(best);
    // The user goes back: the note about the other route goes away.
    act(() => app().selectRoute(worst));
    expect(app().plan?.routeId).toBe(worst);
    expect(screen.queryByText(/^Now on a better route/)).toBeNull();
  });

  it.each([
    ['a tap', () => fireEvent.pointerDown(screen.getByTestId('map'))],
    ['scrolling', () => fireEvent.wheel(screen.getByTestId('map'))],
    ['a key', () => fireEvent.keyDown(document.body, { key: 'Tab' })],
    ['time', () => act(() => void vi.advanceTimersByTime(SETTLE_MS))],
  ])('stays and offers the better route after %s', (_what, happen) => {
    const { worst } = openOnWorst();
    happen();
    expect(screen.getByText(/Comparing more routes/)).toHaveTextContent('Yours stays unless you switch.');
    setRoutes({ streaming: false });
    expect(app().plan?.routeId).toBe(worst);
    expect(screen.getByText(OFFER)).toBeInTheDocument();
  });

  it('stays when touched while the better route is being planned', async () => {
    let ready!: (id: string) => void;
    useAppStore.setState({ preparePick: () => new Promise<string>((r) => (ready = r)) });
    const { best, worst } = openOnWorst();
    setRoutes({ streaming: false });
    expect(app().plan?.routeId).toBe(worst);
    fireEvent.pointerDown(document.body);
    await act(async () => ready(best));
    expect(app().plan?.routeId).toBe(worst);
    expect(screen.getByText(OFFER)).toBeInTheDocument();
  });
});
