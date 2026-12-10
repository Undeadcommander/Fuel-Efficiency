// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimateStyle } from '../../engine/coach';
import { buildManualProfile } from '../../engine/vehicleProfile';
import { CIVIC_2020, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import { DEFAULT_PRICES, useAppStore } from '../../state/store';
import { CoachPanel } from './CoachPanel';
import { StyleSelector } from './StyleSelector';

beforeEach(() => {
  useAppStore.setState({ vehicle: CIVIC_2020, style: DEFAULT_STYLE, prices: DEFAULT_PRICES });
});
afterEach(() => cleanup());

describe('StyleSelector', () => {
  it('shows five presets with per-car numbers and selects one', () => {
    render(<StyleSelector />);
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(5);
    expect(radios[1]).toHaveAttribute('aria-checked', 'true'); // DEFAULT_STYLE is Eco
    expect(radios[0]).toHaveTextContent(/MPG/);
    expect(radios[0]).toHaveTextContent(/\$\d+\.\d\d\/100 mi/);

    fireEvent.click(screen.getByRole('radio', { name: /Exhilarating/ }));
    expect(useAppStore.getState().style.exhilaration).toBe(100);
    expect(useAppStore.getState().style.levelId).toBe('exhilarating');
  });

  it('moves between presets with arrow keys', () => {
    render(<StyleSelector />);
    const eco = screen.getByRole('radio', { name: /^Eco/ });
    fireEvent.keyDown(eco, { key: 'ArrowRight' });
    expect(useAppStore.getState().style.levelId).toBe('balanced');
    fireEvent.keyDown(screen.getByRole('radio', { name: /Balanced/ }), { key: 'ArrowLeft' });
    expect(useAppStore.getState().style.levelId).toBe('eco');
  });

  it('updates the live readout as the slider moves and commits to the store', () => {
    render(<StyleSelector />);
    const slider = screen.getByLabelText('Fine-tune');
    const readoutBefore = screen.getByText(/Expected MPG/).closest('.kpi')!.textContent;
    fireEvent.change(slider, { target: { value: '90' } });
    expect(slider).toHaveAttribute('aria-valuetext', '90 out of 100, Exhilarating');
    expect(screen.getByText(/Expected MPG/).closest('.kpi')!.textContent).not.toBe(readoutBefore);
    fireEvent.pointerUp(slider);
    expect(useAppStore.getState().style.exhilaration).toBe(90);
  });

  it('writes route preferences through the store', () => {
    render(<StyleSelector />);
    fireEvent.click(screen.getByLabelText(/Prefer twisty roads/));
    fireEvent.click(screen.getByLabelText('Avoid tolls'));
    fireEvent.change(screen.getByLabelText(/Extra time/), { target: { value: '30' } });
    const prefs = useAppStore.getState().style.preferences;
    expect(prefs.preferTwistyRoads).toBe(true);
    expect(prefs.avoidTolls).toBe(true);
    expect(prefs.maxExtraTimePct).toBe(30);
  });

  it('asks for a car when none is chosen', () => {
    useAppStore.setState({ vehicle: undefined });
    render(<StyleSelector />);
    expect(screen.getByText(/Pick your car to see/)).toBeInTheDocument();
  });
});

describe('CoachPanel', () => {
  it('shows an empty state without a car', () => {
    useAppStore.setState({ vehicle: undefined });
    render(<CoachPanel />);
    expect(screen.getByRole('button', { name: 'Choose a car' })).toBeInTheDocument();
  });

  it('renders the personalized report with KPIs, guides and grouped tips', () => {
    render(<CoachPanel />);
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(/Eco driving in your 2020 Honda Civic/);
    expect(screen.getByText('How to accelerate')).toBeInTheDocument();
    expect(screen.getByText('What you trade')).toBeInTheDocument();
    expect(screen.getByText('Expected city')).toBeInTheDocument();
    const tips = document.querySelectorAll('.cp-tip');
    expect(tips.length).toBeGreaterThanOrEqual(8);
    expect(tips.length).toBeLessThanOrEqual(14);
  });

  it('shows the 0-45 mph time for the exact fine-tuned level, not the nearest preset', () => {
    const x = 62;
    // A specified (tier 2) car, so the time is a single exact value rather than a range.
    const tuned = buildManualProfile({
      year: 2020, make: 'Honda', model: 'Civic', powertrain: 'gas', transmission: 'cvt', drivetrain: 'fwd', vehicleClass: 'compact',
      cityMpg: 30, highwayMpg: 38, curbWeightLb: 2900, horsepower: 158,
    });
    const exact = estimateStyle(tuned, x).zeroTo45S.toFixed(1);
    const preset = estimateStyle(tuned, 75).zeroTo45S.toFixed(1);
    expect(exact).not.toBe(preset); // otherwise this test could not tell the two apart
    useAppStore.setState({ vehicle: tuned, style: { ...DEFAULT_STYLE, exhilaration: x, levelId: 'spirited' } });
    render(<CoachPanel />);
    expect(screen.getByText('0-45 mph', { selector: '.kpi-label' }).closest('.kpi')).toHaveTextContent(`${exact} s`);
  });

  it('says how well the car is known, and that numbers are estimates at tiers 0-1', () => {
    render(<CoachPanel />);
    expect(screen.getByText(/Based on your ratings; weight and power estimated\. Numbers are estimates; ranges show the likely spread\./)).toBeInTheDocument();
  });

  it('shows the label without the estimate note for a tuned (tier 2) car', () => {
    useAppStore.setState({
      vehicle: buildManualProfile({
        year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
        cityMpg: 24, highwayMpg: 33, curbWeightLb: 3400, horsepower: 190,
      }),
    });
    render(<CoachPanel />);
    expect(screen.getByText('Tuned to your car')).toBeInTheDocument();
    expect(screen.queryByText(/Numbers are estimates/)).not.toBeInTheDocument();
  });

  it('follows the style: exhilarating shows fun tips', () => {
    render(<CoachPanel />);
    expect(screen.queryByText('Fun (and legal)')).not.toBeInTheDocument();
    act(() => useAppStore.getState().setExhilaration(100));
    expect(screen.getByText('Fun (and legal)')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(/^Exhilarating/);
  });

  it('switches the chart metric and offers a table view of every level', () => {
    render(<CoachPanel />);
    const costBtn = screen.getByRole('button', { name: 'Cost / 100 mi' });
    fireEvent.click(costBtn);
    expect(costBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Energy cost per 100 miles by driving level/)).toBeInTheDocument();
    const table = screen.getByRole('table');
    const body = within(table).getAllByRole('row').slice(1);
    expect(body.map((r) => within(r).getByRole('rowheader').textContent)).toEqual([
      'Hypermiler',
      'Eco',
      'Balanced',
      'Spirited',
      'Exhilarating',
    ]);
  });

  it('uses MPGe for electric cars', () => {
    useAppStore.setState({ vehicle: MODEL3_2022 });
    render(<CoachPanel />);
    expect(screen.getByRole('button', { name: 'MPGe' })).toBeInTheDocument();
    expect(screen.getByText(/Expected combined MPGe by driving level/)).toBeInTheDocument();
  });
});
