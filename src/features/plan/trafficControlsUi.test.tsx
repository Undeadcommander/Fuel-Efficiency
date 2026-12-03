// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scoreRoutes } from '../../engine/routeScoring';
import { DEFAULT_SIGNAL_SETTINGS, signalKey } from '../../shared/signals';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE, SAMPLE_ROUTE_RESPONSE, SAMPLE_THRILLING_ROUTE } from '../../shared/fixtures/routes';
import { CIVIC_2020, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { DrivePlan, DrivingCue, TrafficControlKind } from '../../shared/types';
import { DEFAULT_PRICES, useAppStore } from '../../state/store';
import { CueSheet } from './CueSheet';
import { CueTimeline } from './CueTimeline';
import { PlanKpis } from './PlanKpis';
import { RouteComparison } from './RouteComparison';
import { SignalSettingsPanel } from './SignalSettingsPanel';

const initialStore = useAppStore.getState();

function makePlan(overrides: Partial<DrivePlan> = {}): DrivePlan {
  return {
    routeId: 'sample-eco',
    style: DEFAULT_STYLE,
    profile: [],
    cues: [],
    estimate: { liters: 2.2, mpg: 34, costUsd: 1.83, co2Kg: 5.2 },
    baselineEstimate: { liters: 2.8, mpg: 27, costUsd: 2.33, co2Kg: 6.6 },
    travelTimeS: 1200,
    summary: ['Following this plan: 34 MPG vs 27 typical.'],
    ...overrides,
  };
}

function makeControlCues(): DrivingCue[] {
  const signal = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.kind === 'signal')!;
  const ped = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.kind === 'pedestrian-signal')!;
  const stop = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.kind === 'stop-sign')!;
  const allWay = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.kind === 'all-way-stop')!;
  const yld = SAMPLE_THRILLING_ROUTE.trafficControls!.find((c) => c.kind === 'yield')!;

  return [
    {
      id: 'cue-plain-cruise',
      kind: 'cruise',
      atDistanceM: 100,
      lat: 37.442,
      lng: -122.144,
      title: 'Hold steady 35 mph',
      detail: 'Steady cruise on University Ave.',
    },
    {
      id: 'cue-stop',
      kind: 'stop',
      atDistanceM: stop.distanceM,
      lat: stop.lat,
      lng: stop.lng,
      title: 'Stop at Waverley St',
      detail: 'Full stop required.',
      control: 'stop-sign',
    },
    {
      id: 'cue-signal',
      kind: 'brake',
      atDistanceM: signal.distanceM,
      lat: signal.lat,
      lng: signal.lng,
      title: 'Ease off for Alma St light',
      detail: 'Light ahead; coast early.',
      control: 'signal',
      controlKey: signalKey(signal),
    },
    {
      id: 'cue-ped',
      kind: 'coast',
      atDistanceM: ped.distanceM,
      lat: ped.lat,
      lng: ped.lng,
      title: 'Watch crosswalk light',
      detail: 'Pedestrian crossing ahead.',
      control: 'pedestrian-signal',
      controlKey: signalKey(ped),
    },
    {
      id: 'cue-4way',
      kind: 'stop',
      atDistanceM: allWay.distanceM,
      lat: allWay.lat,
      lng: allWay.lng,
      title: '4-way stop at Elm St',
      detail: 'Full stop at all-way intersection.',
      control: 'all-way-stop',
    },
    {
      id: 'cue-yield',
      kind: 'coast',
      atDistanceM: yld.distanceM,
      lat: yld.lat,
      lng: yld.lng,
      title: 'Yield at Kings Mountain Rd',
      detail: 'Check cross traffic.',
      control: 'yield',
    },
  ];
}

beforeEach(() => {
  useAppStore.setState(initialStore, true);
  useAppStore.setState({ signals: { ...DEFAULT_SIGNAL_SETTINGS, overrides: {} } });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('SignalSettingsPanel', () => {
  it('exposes accessible labels for sliders, number inputs, and reset button', () => {
    render(<SignalSettingsPanel />);

    const redSlider = screen.getByRole('slider', { name: /Lights are red when I arrive/i });
    const redNumber = screen.getByRole('spinbutton', { name: 'Lights are red percentage' });
    const pedSlider = screen.getByRole('slider', { name: /Pedestrian crossing lights/i });
    const pedNumber = screen.getByRole('spinbutton', { name: 'Pedestrian crossing lights percentage' });
    const resetBtn = screen.getByRole('button', { name: 'Reset per-light settings' });

    expect(redSlider).toHaveValue('40');
    expect(redNumber).toHaveValue(40);
    expect(pedSlider).toHaveValue('15');
    expect(pedNumber).toHaveValue(15);
    expect(resetBtn).toBeDisabled();
    expect(screen.getByText('No per-light overrides')).toBeInTheDocument();
  });

  it('debounces slider changes and commits redChance and pedestrianRedChance to useAppStore', () => {
    vi.useFakeTimers();
    render(<SignalSettingsPanel />);

    const redSlider = screen.getByRole('slider', { name: /Lights are red when I arrive/i });
    const pedSlider = screen.getByRole('slider', { name: /Pedestrian crossing lights/i });

    fireEvent.change(redSlider, { target: { value: '65' } });
    // Debounced: not committed before 150ms.
    expect(useAppStore.getState().signals.redChance).toBe(0.4);

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(useAppStore.getState().signals.redChance).toBe(0.65);

    // Releasing pointer commits immediately.
    fireEvent.change(pedSlider, { target: { value: '30' } });
    expect(useAppStore.getState().signals.pedestrianRedChance).toBe(0.15);
    fireEvent.pointerUp(pedSlider);
    expect(useAppStore.getState().signals.pedestrianRedChance).toBe(0.3);
  });

  it('commits number input percentages directly to useAppStore', () => {
    render(<SignalSettingsPanel />);

    const redNumber = screen.getByRole('spinbutton', { name: 'Lights are red percentage' });
    const pedNumber = screen.getByRole('spinbutton', { name: 'Pedestrian crossing lights percentage' });

    fireEvent.change(redNumber, { target: { value: '75' } });
    expect(useAppStore.getState().signals.redChance).toBe(0.75);

    fireEvent.change(pedNumber, { target: { value: '25' } });
    expect(useAppStore.getState().signals.pedestrianRedChance).toBe(0.25);
  });

  it('shows override count and clears all overrides when Reset per-light settings is clicked', () => {
    useAppStore.setState({
      signals: {
        ...DEFAULT_SIGNAL_SETTINGS,
        overrides: { '37.4450,-122.1500': 0.8 },
      },
    });

    const { rerender } = render(<SignalSettingsPanel />);
    expect(screen.getByText('1 per-light override')).toBeInTheDocument();
    const resetBtn = screen.getByRole('button', { name: 'Reset per-light settings' });
    expect(resetBtn).toBeEnabled();

    act(() => {
      useAppStore.getState().setSignalOverride('37.4500,-122.1700', 0.2);
    });
    rerender(<SignalSettingsPanel />);
    expect(screen.getByText('2 per-light overrides')).toBeInTheDocument();

    fireEvent.click(resetBtn);
    expect(useAppStore.getState().signals.overrides).toEqual({});
    expect(screen.getByText('No per-light overrides')).toBeInTheDocument();
    expect(resetBtn).toBeDisabled();
  });
});

describe('PlanKpis traffic controls summary', () => {
  it('renders control counts, expected reds, and fuel/time cost for gas and EV vehicles', () => {
    // 0.7570823568 L == 0.20 gal
    const gasPlan = makePlan({
      controls: {
        signals: 6,
        pedestrianSignals: 1,
        stopSigns: 2,
        yields: 1,
        expectedRedLights: 2.6,
        expectedFuel: 0.7570823568,
        expectedTimeS: 180,
        expectedIdleS: 60,
        idleFuel: 0.01,
      },
    });

    const { rerender } = render(<PlanKpis plan={gasPlan} vehicle={CIVIC_2020} />);
    const summary = screen.getByLabelText('Traffic controls summary');
    expect(summary).toHaveTextContent('7 lights · 2 stop signs');
    expect(summary).toHaveTextContent('1 yield');
    expect(summary).toHaveTextContent('≈2.6 red lights expected');
    expect(summary).toHaveTextContent('Stops cost ≈ 0.20 gal · 3 min');

    const evPlan = makePlan({
      estimate: { kWh: 3.1, mpg: 132, costUsd: 0.53, co2Kg: 1.1 },
      baselineEstimate: { kWh: 4.0, mpg: 102, costUsd: 0.68, co2Kg: 1.5 },
      controls: {
        signals: 4,
        pedestrianSignals: 0,
        stopSigns: 1,
        yields: 0,
        expectedRedLights: 1.6,
        expectedFuel: 1.4,
        expectedTimeS: 120,
        expectedIdleS: 60,
        idleFuel: 0.01,
      },
    });
    rerender(<PlanKpis plan={evPlan} vehicle={MODEL3_2022} />);
    const evSummary = screen.getByLabelText('Traffic controls summary');
    expect(evSummary).toHaveTextContent('4 lights · 1 stop sign');
    expect(evSummary).toHaveTextContent('≈1.6 red lights expected');
    expect(evSummary).toHaveTextContent('Stops cost ≈ 1.4 kWh · 2 min');
  });

  it('renders an unavailable note when plan.controls is undefined', () => {
    const plan = makePlan({ controls: undefined });
    render(<PlanKpis plan={plan} vehicle={CIVIC_2020} />);
    expect(screen.getByText('Stop sign & light data unavailable for this route.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Traffic controls summary')).not.toBeInTheDocument();
  });
});

describe('CueTimeline & CueSheet traffic controls', () => {
  it('renders distinct control SVG glyphs while preserving --cue-<kind> dot classes', () => {
    const cues = makeControlCues();
    const { container } = render(<CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} />);

    // Plain cue keeps text glyph (no SVG) and --cue-cruise dot class.
    const plainBtn = container.querySelector('[data-cue-id="cue-plain-cruise"]')!;
    const plainDot = plainBtn.querySelector('.cue-dot.cruise')!;
    expect(plainDot).not.toBeNull();
    expect(plainDot.querySelector('svg')).toBeNull();
    expect((plainBtn.closest('.cue-entry') as HTMLElement).style.getPropertyValue('--item-cue')).toBe('var(--cue-cruise)');

    const expected: Array<{ id: string; kind: string; control: TrafficControlKind }> = [
      { id: 'cue-signal', kind: 'brake', control: 'signal' },
      { id: 'cue-ped', kind: 'coast', control: 'pedestrian-signal' },
      { id: 'cue-stop', kind: 'stop', control: 'stop-sign' },
      { id: 'cue-4way', kind: 'stop', control: 'all-way-stop' },
      { id: 'cue-yield', kind: 'coast', control: 'yield' },
    ];

    const svgSignatures = new Set<string>();
    for (const item of expected) {
      const btn = container.querySelector(`[data-cue-id="${item.id}"]`)!;
      const dot = btn.querySelector(`.cue-dot.${item.kind}`)!;
      expect(dot).not.toBeNull();
      expect((btn.closest('.cue-entry') as HTMLElement).style.getPropertyValue('--item-cue')).toBe(`var(--cue-${item.kind})`);
      const svg = dot.querySelector('svg');
      expect(svg).not.toBeNull();
      svgSignatures.add(svg!.innerHTML);
    }
    // Every control kind renders a distinct SVG glyph.
    expect(svgSignatures.size).toBe(expected.length);

    // CueSheet also renders control glyphs and labels in the hidden printable table.
    const sheetPlan = makePlan({ cues });
    const { container: sheetContainer } = render(
      <CueSheet plan={sheetPlan} vehicle={CIVIC_2020} levelName="Eco" signals={DEFAULT_SIGNAL_SETTINGS} />,
    );
    const rows = sheetContainer.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(cues.length);
    expect(rows[1].textContent).toContain('⬣ Stop sign');
    expect(rows[2].textContent).toContain('◉ Light');
    expect(rows[2].textContent).toContain('Red ~40%');
    expect(rows[3].textContent).toContain('◈ Crosswalk');
    expect(rows[3].textContent).toContain('Red ~15%');
    expect(rows[4].textContent).toContain('⬣ 4-way');
    expect(rows[5].textContent).toContain('▽ Yield');
  });

  it('edits and resets per-light red chance from the inline cue chip', () => {
    const cues = makeControlCues();
    const signalCue = cues.find((c) => c.id === 'cue-signal')!;
    const key = signalCue.controlKey!;

    render(<CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} />);

    const chip = screen.getByRole('button', { name: `Red light chance for ${signalCue.title}: 40%` });
    expect(chip).toHaveTextContent('Red ~40%');
    expect(chip).not.toHaveClass('is-custom');

    fireEvent.click(chip);
    const editor = screen.getByRole('group', { name: `Edit red chance for ${signalCue.title}` });
    const input = within(editor).getByLabelText('Red chance (%)');
    const useDefaultBtn = within(editor).getByRole('button', { name: 'Use default' });
    expect(useDefaultBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: '80' } });
    expect(useAppStore.getState().signals.overrides[key]).toBe(0.8);

    const updatedChip = screen.getByRole('button', { name: `Red light chance for ${signalCue.title}: 80% (custom)` });
    expect(updatedChip).toHaveTextContent('Red 80% · custom');
    expect(updatedChip).toHaveClass('is-custom');
    expect(useDefaultBtn).toBeEnabled();

    fireEvent.click(useDefaultBtn);
    expect(useAppStore.getState().signals.overrides[key]).toBeUndefined();
    expect(screen.queryByRole('group', { name: `Edit red chance for ${signalCue.title}` })).not.toBeInTheDocument();
    const resetChip = screen.getByRole('button', { name: `Red light chance for ${signalCue.title}: 40%` });
    expect(resetChip).toHaveTextContent('Red ~40%');
    expect(resetChip).not.toHaveClass('is-custom');
  });
});

describe('RouteComparison traffic controls summary', () => {
  it('shows light and stop-sign counts for routes with trafficControls and omits them when undefined', () => {
    const scored = scoreRoutes(SAMPLE_ROUTE_RESPONSE.candidates, CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES);
    render(<RouteComparison scored={scored} selectedRouteId={scored[0].route.id} vehicle={CIVIC_2020} onSelect={() => undefined} />);

    const cards = screen.getAllByRole('radio');
    const ecoCard = cards.find((c) => within(c).queryByText(SAMPLE_ECO_ROUTE.label))!;
    const thrillingCard = cards.find((c) => within(c).queryByText(SAMPLE_THRILLING_ROUTE.label))!;
    const fastestCard = cards.find((c) => within(c).queryByText(SAMPLE_FASTEST_ROUTE.label))!;

    expect(ecoCard.querySelector('.route-controls')).toHaveTextContent('7 lights · 2 stop signs');
    expect(thrillingCard.querySelector('.route-controls')).toHaveTextContent('2 lights · 2 stop signs · 1 yield');
    expect(fastestCard.querySelector('.route-controls')).toBeNull();
  });
});
