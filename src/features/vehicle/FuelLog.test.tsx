// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import { vehicleConfidence } from '../../engine/vehicleData/confidence';
import samples from '../../engine/vehicleData/fixtures/epa-raw-samples.json';
import { carKey } from '../../engine/vehicleData/tuning';
import { buildManualProfile, buildVehicleProfile } from '../../engine/vehicleProfile';
import { DEFAULT_STYLE } from '../../shared/style';
import { useOwnerData } from '../../state/ownerData';
import { useAppStore } from '../../state/store';
import { FuelLog, todayIso } from './FuelLog';

const epa = (category: string) => buildVehicleProfile(mapEpaRecord((samples as Array<{ category: string; raw: Record<string, unknown> }>).find((s) => s.category === category)!.raw));
const specifiedManual = () =>
  buildManualProfile({
    year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
    cityMpg: 24, highwayMpg: 33, horsepower: 190, curbWeightLb: 3400,
  });

function Harness() {
  const v = useAppStore((s) => s.vehicle);
  return v ? <FuelLog vehicle={v} /> : null;
}
const current = () => useAppStore.getState().vehicle!;
const show = (v = specifiedManual()) => {
  useAppStore.getState().setVehicle(v);
  return render(<Harness />);
};
/** A fill-up's baseline: the combined rating, whatever the style slider says. */
const expected = (v = current()) => v.ratedCombinedMpg;

/** Fills the form for an entry that comes out at `mpg`. */
function addFill(mpg: number, miles = 300, date = '2026-12-01') {
  const unitLabel = screen.queryByLabelText('kWh added') ? 'kWh added' : 'Gallons added';
  fireEvent.change(screen.getByLabelText('Date'), { target: { value: date } });
  fireEvent.change(screen.getByLabelText('Miles driven'), { target: { value: String(miles) } });
  fireEvent.change(screen.getByLabelText(unitLabel), { target: { value: String(Number((miles / mpg).toFixed(3))) } });
  fireEvent.click(screen.getByRole('button', { name: 'Add fill-up' }));
}

beforeEach(() => {
  localStorage.clear();
  useOwnerData.setState({ tuning: {}, fuelLog: {} });
  useAppStore.setState({ vehicle: undefined, style: DEFAULT_STYLE });
});
afterEach(cleanup);

describe('FuelLog', () => {
  it('starts empty, defaults the date to today, and counts down to the correction', () => {
    show();
    expect(screen.getByLabelText('Date')).toHaveValue(todayIso());
    expect(screen.getByText(/No entries yet/)).toBeInTheDocument();
    expect(screen.getByText('3 more fill-ups to correct your estimates.')).toBeInTheDocument();
  });

  it('three consistent fill-ups fit the real-world factor and raise a tier 2 car to tier 3', () => {
    show();
    expect(vehicleConfidence(current()).tier).toBe(2);
    const mpg = expected() * 1.08;
    addFill(mpg);
    expect(screen.getByText('2 more fill-ups to correct your estimates.')).toBeInTheDocument();
    addFill(mpg, 310, '2026-12-03');
    expect(screen.getByText('1 more fill-up to correct your estimates.')).toBeInTheDocument();
    expect(current().realWorldFactor).toBeUndefined();
    addFill(mpg, 290, '2026-12-05');
    expect(screen.getByText(/Your car does about 8% better than rated; estimates are adjusted\.$/)).toBeInTheDocument();
    expect(current().realWorldFactor).toBeCloseTo(1.08, 2);
    expect(vehicleConfidence(current()).tier).toBe(3);
    // Newest first.
    const rows = screen.getAllByRole('listitem');
    expect(rows[0].querySelector('time')).toHaveAttribute('datetime', '2026-12-05');
    expect(rows[2].querySelector('time')).toHaveAttribute('datetime', '2026-12-01');
  });

  it('compares fill-ups with the combined rating, not the style slider', () => {
    useAppStore.setState({ style: { ...DEFAULT_STYLE, exhilaration: 0 } });
    show();
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) addFill(expected(), 300, d);
    expect(useOwnerData.getState().fuelLog[carKey(current())]?.every((e) => e.expectedMpg === current().ratedCombinedMpg)).toBe(true);
    expect(current().realWorldFactor).toBeCloseTo(1, 2);
  });

  it('mentions the cap when the log is outside it', () => {
    show();
    const mpg = expected() * 1.4;
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) addFill(mpg, 300, d);
    expect(screen.getByText(/capped at 15%/)).toBeInTheDocument();
    expect(current().realWorldFactor).toBeCloseTo(1.15, 5);
  });

  it('flags an outlier entry as left out and does not count it', () => {
    show();
    addFill(expected() * 3, 300, '2026-12-01');
    const row = screen.getByRole('listitem');
    expect(within(row).getByText(/Left out: too far from the estimate/)).toBeInTheDocument();
    expect(screen.getByText('3 more fill-ups to correct your estimates.')).toBeInTheDocument();
  });

  it('validates the fields and stores nothing for bad input', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Add fill-up' }));
    expect(screen.getByText(/Enter the miles driven since the last fill/)).toBeInTheDocument();
    expect(screen.getByText(/Enter the gallons added/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Miles driven'), { target: { value: '99999' } });
    fireEvent.change(screen.getByLabelText('Gallons added'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add fill-up' }));
    expect(screen.getByText(/between 0.1 and 5,000/)).toBeInTheDocument();
    expect(useOwnerData.getState().fuelLog).toEqual({});
  });

  it('removes an entry', () => {
    show();
    addFill(expected(), 300, '2026-12-01');
    addFill(expected(), 300, '2026-12-02');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /^Remove entry 2026-12-02/ }));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(useOwnerData.getState().fuelLog[carKey(current())]).toHaveLength(1);
  });

  it('clears the log after a confirm step, and keeps it when declined', () => {
    show();
    const mpg = expected() * 1.05;
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) addFill(mpg, 300, d);
    expect(current().realWorldFactor).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Clear log' }));
    expect(useOwnerData.getState().fuelLog[carKey(current())]).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.getByRole('button', { name: 'Clear log' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear log' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, clear the log' }));
    expect(useOwnerData.getState().fuelLog).toEqual({});
    expect(current().realWorldFactor).toBeUndefined();
    expect(vehicleConfidence(current()).tier).toBe(2);
    expect(screen.getByText(/No entries yet/)).toBeInTheDocument();
  });

  it('logs kWh and MPGe for a battery EV', () => {
    show(epa('ev-sedan'));
    expect(screen.getByLabelText('kWh added')).toBeInTheDocument();
    expect(screen.queryByLabelText('Gallons added')).not.toBeInTheDocument();
    addFill(expected(), 100);
    const row = screen.getByRole('listitem');
    expect(row).toHaveTextContent('kWh');
    expect(row).toHaveTextContent('MPGe');
    expect(useOwnerData.getState().fuelLog[carKey(current())][0].unit).toBe('kWh');
  });

  it('asks plug-in hybrid owners to log only gas fill-ups', () => {
    show(epa('phev-car'));
    expect(screen.getByText(/Log only fill-ups where you drove on gas/)).toBeInTheDocument();
  });

  it('is not offered for hydrogen cars', () => {
    show(epa('hydrogen'));
    expect(screen.getByText(/isn’t available for hydrogen/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add fill-up' })).not.toBeInTheDocument();
  });
});
