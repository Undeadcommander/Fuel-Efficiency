// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDrivePlan } from '../../engine/routePlan';
import { scoreRoutes } from '../../engine/routeScoring';
import { DEFAULT_SIGNAL_SETTINGS, signalKey } from '../../shared/signals';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE, SAMPLE_ROUTE_RESPONSE, SAMPLE_THRILLING_ROUTE } from '../../shared/fixtures/routes';
import { CIVIC_2020, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { DrivePlan, DrivingCue, TrafficControlKind } from '../../shared/types';
import { DEFAULT_PRICES, useAppStore } from '../../state/store';
import { CueSheet } from './CueSheet';
import { CueTimeline } from './CueTimeline';
import { LightsView } from './LightsView';
import { PlanKpis } from './PlanKpis';
import { RouteComparison } from './RouteComparison';
import { SignalSettingsPanel, TYPING_COMMIT_DELAY_MS } from './SignalSettingsPanel';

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
  useAppStore.setState({ signals: { ...DEFAULT_SIGNAL_SETTINGS, overrides: {}, waitOverrides: {} } });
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

  it('commits a typed number once after a pause, not on every keystroke', () => {
    vi.useFakeTimers();
    render(<SignalSettingsPanel />);
    const commits: number[] = [];
    const unsub = useAppStore.subscribe((st, prev) => {
      if (st.signals !== prev.signals) commits.push(st.signals.redChance);
    });

    const redNumber = screen.getByRole('spinbutton', { name: 'Lights are red percentage' });
    fireEvent.focus(redNumber);
    for (const v of ['1', '10', '100']) fireEvent.change(redNumber, { target: { value: v } });
    expect(commits).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(TYPING_COMMIT_DELAY_MS);
    });
    expect(commits).toEqual([1]);
    // Leaving the field (or Enter) after that commit does not commit again.
    fireEvent.keyDown(redNumber, { key: 'Enter' });
    fireEvent.blur(redNumber);
    expect(commits).toEqual([1]);

    // Enter commits at once.
    const pedNumber = screen.getByRole('spinbutton', { name: 'Pedestrian crossing lights percentage' });
    fireEvent.focus(pedNumber);
    fireEvent.change(pedNumber, { target: { value: '25' } });
    fireEvent.keyDown(pedNumber, { key: 'Enter' });
    expect(useAppStore.getState().signals.pedestrianRedChance).toBe(0.25);
    unsub();
  });

  it('keeps a decimal the user is typing even after it commits', () => {
    vi.useFakeTimers();
    render(<SignalSettingsPanel />);
    const redNumber = screen.getByRole('spinbutton', { name: 'Lights are red percentage' });
    fireEvent.focus(redNumber);
    fireEvent.change(redNumber, { target: { value: '4' } });
    fireEvent.change(redNumber, { target: { value: '4.5' } });
    act(() => {
      vi.advanceTimersByTime(TYPING_COMMIT_DELAY_MS);
    });
    expect(useAppStore.getState().signals.redChance).toBe(0.05);
    // The store now says 5 %, but the focused field still shows what was typed.
    expect(redNumber).toHaveValue(4.5);
    fireEvent.blur(redNumber);
    expect(redNumber).toHaveValue(5);
  });

  it('sets the typical red-light wait through setSignalChances (slider and number)', () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(useAppStore.getState(), 'setSignalChances');
    useAppStore.setState({ setSignalChances: spy });
    render(<SignalSettingsPanel />);

    const waitSlider = screen.getByRole('slider', { name: /Typical wait at a red light/i });
    const waitNumber = screen.getByRole('spinbutton', { name: 'Typical wait at a red light, seconds' });
    expect(waitSlider).toHaveValue('30');
    expect(waitSlider).toHaveAttribute('max', '180');
    expect(waitNumber).toHaveValue(30);
    expect(waitNumber).toHaveAttribute('max', '300');

    fireEvent.focus(waitNumber);
    fireEvent.change(waitNumber, { target: { value: '240' } });
    fireEvent.keyDown(waitNumber, { key: 'Enter' });
    expect(spy).toHaveBeenCalledWith({ redWaitS: 240 });
    expect(useAppStore.getState().signals.redWaitS).toBe(240);
    fireEvent.blur(waitNumber);
    // Past the slider's range: the slider pins at its max, the label shows the real value.
    expect(waitSlider).toHaveValue('180');
    expect(screen.getByText('240 s')).toBeInTheDocument();

    // Out-of-range input is clamped to RED_WAIT_RANGE_S (0-300).
    fireEvent.focus(waitNumber);
    fireEvent.change(waitNumber, { target: { value: '900' } });
    fireEvent.blur(waitNumber);
    expect(useAppStore.getState().signals.redWaitS).toBe(300);

    fireEvent.focus(waitNumber);
    fireEvent.change(waitNumber, { target: { value: '-15' } });
    fireEvent.blur(waitNumber);
    expect(spy).toHaveBeenLastCalledWith({ redWaitS: 0 });
    expect(useAppStore.getState().signals.redWaitS).toBe(0);
    expect(waitNumber).toHaveValue(0);

    fireEvent.change(waitSlider, { target: { value: '45' } });
    fireEvent.pointerUp(waitSlider);
    expect(spy).toHaveBeenLastCalledWith({ redWaitS: 45 });
    expect(useAppStore.getState().signals.redWaitS).toBe(45);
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

    // Wait overrides count too; a light with both kinds counts once.
    act(() => {
      useAppStore.getState().setSignalWaitOverride('37.4500,-122.1700', 60);
      useAppStore.getState().setSignalWaitOverride('37.4600,-122.1800', 90);
    });
    expect(screen.getByText('3 per-light overrides')).toBeInTheDocument();

    fireEvent.click(resetBtn);
    expect(useAppStore.getState().signals.overrides).toEqual({});
    expect(useAppStore.getState().signals.waitOverrides).toEqual({});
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

  it('shows idle time and fuel at stops for gas (gal) and EV (kWh, ~0)', () => {
    const gasPlan = makePlan({
      controls: {
        signals: 6,
        pedestrianSignals: 1,
        stopSigns: 2,
        yields: 1,
        expectedRedLights: 2.6,
        expectedFuel: 0.7570823568,
        expectedTimeS: 400,
        expectedIdleS: 240,
        idleFuel: 0.11356235352, // 0.03 gal
      },
    });
    const { rerender } = render(<PlanKpis plan={gasPlan} vehicle={{ ...CIVIC_2020, startStop: false }} />);
    const summary = screen.getByRole('group', { name: 'Traffic controls summary' });
    expect(summary).toHaveTextContent('Idling at stops ≈ 4 min · 0.03 gal');
    expect(summary).toHaveTextContent('Stops cost ≈ 0.20 gal · 7 min');

    const evPlan = makePlan({
      estimate: { kWh: 3.1, mpg: 132, costUsd: 0.53, co2Kg: 1.1 },
      baselineEstimate: { kWh: 4.0, mpg: 102, costUsd: 0.68, co2Kg: 1.5 },
      controls: { ...gasPlan.controls!, expectedFuel: 1.4, idleFuel: 0.001 },
    });
    rerender(<PlanKpis plan={evPlan} vehicle={MODEL3_2022} />);
    expect(screen.getByRole('group', { name: 'Traffic controls summary' })).toHaveTextContent('Idling at stops ≈ 4 min · ~0 kWh');

    // Start-stop gas engine: negligible idle fuel reads "~0 gal".
    const ssPlan = makePlan({ controls: { ...gasPlan.controls!, idleFuel: 0.002 } });
    rerender(<PlanKpis plan={ssPlan} vehicle={{ ...CIVIC_2020, startStop: true }} />);
    expect(screen.getByRole('group', { name: 'Traffic controls summary' })).toHaveTextContent('Idling at stops ≈ 4 min · ~0 gal');
  });

  it('shows tiny stop totals as "<0.01 gal" / "<1 min" instead of zeros', () => {
    const plan = makePlan({
      controls: {
        signals: 1,
        pedestrianSignals: 0,
        stopSigns: 0,
        yields: 0,
        expectedRedLights: 0.1,
        expectedFuel: 0.01,
        expectedTimeS: 12,
        expectedIdleS: 8,
        idleFuel: 0.003,
      },
    });
    render(<PlanKpis plan={plan} vehicle={{ ...CIVIC_2020, startStop: false }} />);
    const summary = screen.getByRole('group', { name: 'Traffic controls summary' });
    expect(summary).toHaveTextContent('Stops cost ≈ <0.01 gal · <1 min');
    expect(summary).toHaveTextContent('Idling at stops ≈ <1 min · <0.01 gal');
    expect(summary).not.toHaveTextContent('0.00 gal');
    expect(summary).not.toHaveTextContent('0 min');
  });

  it('omits the idle line when the route never idles', () => {
    const plan = makePlan({
      controls: { signals: 0, pedestrianSignals: 0, stopSigns: 1, yields: 0, expectedRedLights: 0, expectedFuel: 0.02, expectedTimeS: 9, expectedIdleS: 0, idleFuel: 0 },
    });
    render(<PlanKpis plan={plan} vehicle={CIVIC_2020} />);
    expect(screen.getByRole('group', { name: 'Traffic controls summary' })).not.toHaveTextContent('Idling');
  });

  it('says the lookup is running while stop signs and lights are still loading', () => {
    render(<PlanKpis plan={makePlan({ controls: undefined })} vehicle={CIVIC_2020} controlsLoading />);
    expect(screen.getByText('Checking stop signs and lights…')).toHaveAttribute('role', 'status');
    expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();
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

  it('edits and resets per-light red chance from the inline cue chip, committing on Enter/blur only', () => {
    const cues = makeControlCues();
    const signalCue = cues.find((c) => c.id === 'cue-signal')!;
    const key = signalCue.controlKey!;
    const commits: unknown[] = [];
    const unsub = useAppStore.subscribe((st, prev) => {
      if (st.signals !== prev.signals) commits.push(st.signals.overrides[key]);
    });

    render(<CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} />);

    // The accessible name starts with the chip's visible text.
    const chip = screen.getByRole('button', { name: `Red ~40% · 30 s: light settings for ${signalCue.title}` });
    expect(chip).toHaveTextContent('Red ~40% · 30 s');
    expect(chip).not.toHaveClass('is-custom');

    fireEvent.click(chip);
    const editor = screen.getByRole('group', { name: `Edit light settings for ${signalCue.title}` });
    const input = within(editor).getByLabelText('Red chance (%)');
    const useDefaultBtn = within(editor).getByRole('button', { name: `Use default red chance for ${signalCue.title}` });
    expect(useDefaultBtn).toBeDisabled();

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '8' } });
    fireEvent.change(input, { target: { value: '80' } });
    expect(commits).toEqual([]);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(commits).toEqual([0.8]);
    expect(useAppStore.getState().signals.overrides[key]).toBe(0.8);

    const updatedChip = screen.getByRole('button', { name: `Red 80% · 30 s · custom: light settings for ${signalCue.title}` });
    expect(updatedChip).toHaveTextContent('Red 80% · 30 s · custom');
    expect(updatedChip).toHaveClass('is-custom');
    expect(useDefaultBtn).toBeEnabled();

    // "Use default" clears it and keeps focus in the editor (the button disables itself).
    fireEvent.click(useDefaultBtn);
    expect(useAppStore.getState().signals.overrides[key]).toBeUndefined();
    expect(input).toHaveFocus();
    const resetChip = screen.getByRole('button', { name: `Red ~40% · 30 s: light settings for ${signalCue.title}` });
    expect(resetChip).not.toHaveClass('is-custom');
    unsub();
  });

  it('sets and clears a per-light wait from the chip editor', () => {
    const cues = makeControlCues();
    const signalCue = cues.find((c) => c.id === 'cue-signal')!;
    const key = signalCue.controlKey!;
    render(<CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: /light settings for Ease off for Alma St light/ }));
    const editor = screen.getByRole('group', { name: `Edit light settings for ${signalCue.title}` });
    const wait = within(editor).getByLabelText('Wait at this light (s)');
    expect(wait).toHaveValue(30);
    fireEvent.focus(wait);
    fireEvent.change(wait, { target: { value: '75' } });
    fireEvent.blur(wait);
    expect(useAppStore.getState().signals.waitOverrides[key]).toBe(75);
    expect(screen.getByRole('button', { name: `Red ~40% · 75 s · custom: light settings for ${signalCue.title}` })).toBeInTheDocument();

    fireEvent.click(within(editor).getByRole('button', { name: `Use default wait for ${signalCue.title}` }));
    expect(useAppStore.getState().signals.waitOverrides[key]).toBeUndefined();
    expect(wait).toHaveFocus();
    expect(wait).toHaveValue(30);

    // Crosswalk lights have no user wait (fixed dwell): no wait field, no seconds on the chip.
    const pedChip = screen.getByRole('button', { name: 'Red ~15%: light settings for Watch crosswalk light' });
    fireEvent.click(pedChip);
    const pedEditor = screen.getByRole('group', { name: 'Edit light settings for Watch crosswalk light' });
    expect(within(pedEditor).queryByLabelText('Wait at this light (s)')).toBeNull();
  });

  it('returns focus to the chip when the editor closes (Done, Escape) and saves an edit on Done', () => {
    const cues = makeControlCues();
    const signalCue = cues.find((c) => c.id === 'cue-signal')!;
    render(<CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} />);
    const chip = () => screen.getByRole('button', { name: /light settings for Ease off for Alma St light/ });

    // Keyboard activation (detail 0) moves focus into the editor.
    fireEvent.click(chip(), { detail: 0 });
    let editor = screen.getByRole('group', { name: `Edit light settings for ${signalCue.title}` });
    const input = within(editor).getByLabelText('Red chance (%)');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '65' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('group', { name: `Edit light settings for ${signalCue.title}` })).toBeNull();
    expect(useAppStore.getState().signals.overrides[signalCue.controlKey!]).toBe(0.65);
    expect(chip()).toHaveFocus();

    fireEvent.click(chip());
    editor = screen.getByRole('group', { name: `Edit light settings for ${signalCue.title}` });
    const input2 = within(editor).getByLabelText('Red chance (%)');
    fireEvent.focus(input2);
    fireEvent.change(input2, { target: { value: '10' } });
    // Escape cancels the unsaved edit and closes.
    fireEvent.keyDown(input2, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: `Edit light settings for ${signalCue.title}` })).toBeNull();
    expect(useAppStore.getState().signals.overrides[signalCue.controlKey!]).toBe(0.65);
    expect(chip()).toHaveFocus();
  });

  it('keeps an open chip editor (and its focus) across a re-plan that renumbers cue ids', () => {
    const cues = makeControlCues();
    const signalCue = cues.find((c) => c.id === 'cue-signal')!;
    const { rerender } = render(<CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: /light settings for Ease off for Alma St light/ }), { detail: 0 });
    const input = screen.getByLabelText('Red chance (%)');
    expect(input).toHaveFocus();

    const replanned = cues.map((c, i) => ({ ...c, id: `${c.id}-v2-${i}` }));
    rerender(<CueTimeline cues={replanned} vehicle={CIVIC_2020} onSelect={() => undefined} />);
    expect(screen.getByRole('group', { name: `Edit light settings for ${signalCue.title}` })).toBeInTheDocument();
    expect(screen.getByLabelText('Red chance (%)')).toBe(input);
    expect(input).toHaveFocus();
  });
});

describe('RouteComparison traffic controls summary', () => {
  it('counts the same junctions as the drive plan, with the arrival light still shown for awareness', () => {
    const light = SAMPLE_ECO_ROUTE.trafficControls!.find((c) => c.kind === 'signal')!;
    const route = {
      ...SAMPLE_ECO_ROUTE,
      maneuvers: SAMPLE_ECO_ROUTE.maneuvers.filter((m) => m.type === 'arrive'),
      trafficControls: [
        light,
        { ...light, distanceM: light.distanceM + 40 },
        { ...light, distanceM: SAMPLE_ECO_ROUTE.lengthM - 6, crossStreet: 'Last St' },
      ],
    };
    const scored = scoreRoutes([route], CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES);
    const plan = buildDrivePlan(route, CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES);
    expect(plan.controls?.signals).toBe(1);
    render(<RouteComparison scored={scored} vehicle={CIVIC_2020} onSelect={() => undefined} />);
    expect(screen.getByRole('radio').querySelector('.route-controls')).toHaveTextContent('1 light · 0 stop signs');
    render(<LightsView plan={plan} route={route} loading={false} onBack={() => undefined} />);
    expect(screen.getByText('Last St')).toBeInTheDocument();
    expect(screen.getByText(/at your destination/)).toBeInTheDocument();
  });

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
