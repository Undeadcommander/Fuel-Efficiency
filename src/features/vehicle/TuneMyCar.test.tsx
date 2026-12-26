// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import { vehicleConfidence } from '../../engine/vehicleData/confidence';
import samples from '../../engine/vehicleData/fixtures/epa-raw-samples.json';
import { carKey } from '../../engine/vehicleData/tuning';
import { buildManualProfile, buildVehicleProfile } from '../../engine/vehicleProfile';
import { useOwnerData } from '../../state/ownerData';
import { useAppStore } from '../../state/store';
import { TuneMyCar } from './TuneMyCar';

const epa = (category: string) => buildVehicleProfile(mapEpaRecord((samples as Array<{ category: string; raw: Record<string, unknown> }>).find((s) => s.category === category)!.raw));
const ratedManual = () =>
  buildManualProfile({
    year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
    cityMpg: 24, highwayMpg: 33, horsepower: 190,
  });

function Harness() {
  const v = useAppStore((s) => s.vehicle);
  return v ? <TuneMyCar vehicle={v} /> : null;
}
const current = () => useAppStore.getState().vehicle!;
const show = (v = epa('gas-compact-cvt')) => {
  useAppStore.getState().setVehicle(v);
  return render(<Harness />);
};

/** Each feature is a Yes / No / Not sure choice; the tires are one list of radios. */
const pick = (group: string, option: string) => fireEvent.click(within(screen.getByRole('radiogroup', { name: group })).getByRole('radio', { name: option }));
const tire = (name: string) => screen.getByRole('radio', { name });

beforeEach(() => {
  localStorage.clear();
  useOwnerData.setState({ tuning: {}, fuelLog: {} });
  useAppStore.setState({ vehicle: undefined });
});
afterEach(cleanup);

describe('TuneMyCar', () => {
  it('shows estimated specs clearly as estimates without prefilling', () => {
    show();
    const weight = screen.getByLabelText('Curb weight (lb)') as HTMLInputElement;
    const power = screen.getByLabelText('Horsepower (hp)') as HTMLInputElement;
    expect(weight.value).toBe('');
    expect(weight.placeholder).toMatch(/^[\d,]+$/);
    expect(weight).not.toHaveAttribute('readonly');
    expect(power).not.toHaveAttribute('readonly');
    expect(screen.getAllByText('Estimated')).toHaveLength(2);
    expect(screen.getByText(/^Estimated at [\d,]+ lb \(not in our vehicle databases\)/)).toBeInTheDocument();
    expect(screen.getByText(/^Estimated at [\d,]+ hp \(not in our vehicle databases\)/)).toBeInTheDocument();
  });

  it('typing weight and horsepower on an EPA car reaches tier 2 and stores the answers under the car key', () => {
    show();
    expect(vehicleConfidence(current()).tier).toBe(1);
    const key = carKey(current());
    fireEvent.change(screen.getByLabelText('Curb weight (lb)'), { target: { value: '3,350' } });
    fireEvent.change(screen.getByLabelText('Horsepower (hp)'), { target: { value: '170' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(useOwnerData.getState().tuning[key]).toEqual({ curbWeightLb: 3350, horsepower: 170 });
    expect(current().tuning).toEqual({ curbWeightLb: 3350, horsepower: 170 });
    expect(vehicleConfidence(current()).tier).toBe(2);
    expect(screen.getByText(/^Saved\./)).toBeInTheDocument();
  });

  it('a manual car with ratings and horsepower reaches tier 2 by answering features', () => {
    show(ratedManual());
    expect(vehicleConfidence(current()).tier).toBe(1);
    pick('Eco drive mode', 'Yes');
    pick('Adaptive cruise control', 'No');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(useOwnerData.getState().tuning[carKey(current())]).toEqual({ ecoMode: true, adaptiveCruise: false });
    expect(vehicleConfidence(current()).tier).toBe(2);
  });

  it('rejects an out-of-range weight with an inline error and saves nothing', () => {
    show();
    const weight = screen.getByLabelText('Curb weight (lb)');
    fireEvent.change(weight, { target: { value: '300' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText(/Enter a value between 800 and 26,000 lb/)).toBeInTheDocument();
    expect(weight).toHaveAttribute('aria-invalid', 'true');
    expect(useOwnerData.getState().tuning).toEqual({});
    fireEvent.change(weight, { target: { value: 'heavy' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText(/Enter a number between 800 and 26,000 lb/)).toBeInTheDocument();
    expect(useOwnerData.getState().tuning).toEqual({});
  });

  it('rejects out-of-range horsepower', () => {
    show();
    fireEvent.change(screen.getByLabelText('Horsepower (hp)'), { target: { value: '9000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText(/between 20 and 2,500 hp/)).toBeInTheDocument();
    expect(useOwnerData.getState().tuning).toEqual({});
  });

  it('"Clear my answers" removes the stored answers and the form', () => {
    show();
    const key = carKey(current());
    fireEvent.change(screen.getByLabelText('Horsepower (hp)'), { target: { value: '170' } });
    fireEvent.click(tire('Winter tires'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(useOwnerData.getState().tuning[key]).toMatchObject({ horsepower: 170, tires: 'winter' });
    fireEvent.click(screen.getByRole('button', { name: 'Clear my answers' }));
    expect(useOwnerData.getState().tuning[key]).toBeUndefined();
    expect(current().tuning).toBeUndefined();
    expect(screen.getByLabelText('Horsepower (hp)')).toHaveValue('');
    expect(tire('Not sure / stock tires')).toBeChecked();
    expect(screen.getByText('Answers cleared.')).toBeInTheDocument();
  });

  it('offers all-season and performance (summer) tires', () => {
    show();
    const key = carKey(current());
    fireEvent.click(tire('Performance (summer) tires'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(useOwnerData.getState().tuning[key]).toMatchObject({ tires: 'performance' });
    expect(current().tuning?.tires).toBe('performance');
    expect(tire('All-season tires')).toBeInTheDocument();
  });

  it('fills the form from stored answers when the car is shown', () => {
    const v = epa('gas-compact-cvt');
    useOwnerData.getState().saveTuning(carKey(v), { curbWeightLb: 3000, sportMode: false });
    show(v);
    expect(screen.getByLabelText('Curb weight (lb)')).toHaveValue('3000');
    expect(within(screen.getByRole('radiogroup', { name: 'Sport drive mode' })).getByRole('radio', { name: 'No' })).toBeChecked();
  });

  it('shows fields by powertrain', () => {
    const { unmount } = show(epa('gas-compact-cvt'));
    expect(screen.queryByRole('combobox', { name: 'Regenerative braking' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Battery hold or save mode')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Manual gear selection')).toBeInTheDocument();
    unmount();

    const ev = show(epa('ev-sedan'));
    expect(screen.getByRole('combobox', { name: 'Regenerative braking' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Battery hold or save mode')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Manual gear selection')).not.toBeInTheDocument();
    ev.unmount();

    show(epa('phev-car'));
    expect(screen.getByRole('combobox', { name: 'Regenerative braking' })).toBeInTheDocument();
    expect(screen.getByLabelText('Battery hold or save mode')).toBeInTheDocument();
  });

  it('hides gear selection on a manual gearbox', () => {
    show(epa('sports-manual-na'));
    expect(screen.queryByLabelText('Manual gear selection')).not.toBeInTheDocument();
  });

  it('locks database-pulled horsepower behind a confirmation popup and allows overriding', () => {
    // EVs with an EPA motor rating pull horsepower from the EPA database; weight is still estimated.
    show(epa('ev-sedan'));
    const weight = screen.getByLabelText('Curb weight (lb)') as HTMLInputElement;
    const power = screen.getByLabelText('Horsepower (hp)') as HTMLInputElement;
    expect(weight).not.toHaveAttribute('readonly');
    expect(power).toHaveAttribute('readonly');
    expect(power.value).toMatch(/^[\d,]+$/);
    expect(screen.getByText('Estimated')).toBeInTheDocument();
    expect(screen.getByText('From EPA database')).toBeInTheDocument();
    expect(screen.getByText(/^Pulled from the EPA database \(fueleconomy\.gov\)/)).toBeInTheDocument();

    // Saving weight alone does not overwrite the database horsepower with an owner override.
    fireEvent.change(weight, { target: { value: '3900' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(useOwnerData.getState().tuning[carKey(current())]).toEqual({ curbWeightLb: 3900 });
    expect(current().provenance?.peakPowerKw).toBe('epa');

    // Clicking Override opens the popup; keeping the database value leaves the field locked.
    fireEvent.click(screen.getByRole('button', { name: /Override horsepower from database/i }));
    const dialog = screen.getByRole('dialog', { name: 'Override database horsepower?' });
    // Not inside the card, whose layer lies under the top bar.
    expect(dialog.parentElement!.parentElement).toBe(document.body);
    expect(dialog).toHaveTextContent(/pulled directly from the EPA database/i);
    fireEvent.click(screen.getByRole('button', { name: 'Keep database value' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(power).toHaveAttribute('readonly');

    // Clicking the locked input also opens the popup; confirming unlocks and lets the owner save an override.
    fireEvent.click(power);
    expect(screen.getByRole('dialog', { name: 'Override database horsepower?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit anyway' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(power).not.toHaveAttribute('readonly');
    expect(power.value).toBe('');
    fireEvent.change(power, { target: { value: '310' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(useOwnerData.getState().tuning[carKey(current())]).toEqual({ curbWeightLb: 3900, horsepower: 310 });
    expect(current().provenance?.peakPowerKw).toBe('owner');
    expect(screen.getByText(/^Overriding the [\d,]+ hp value from the EPA database/)).toBeInTheDocument();

    // Clearing answers re-locks the database field.
    fireEvent.click(screen.getByRole('button', { name: 'Clear my answers' }));
    expect(screen.getByLabelText('Horsepower (hp)')).toHaveAttribute('readonly');
  });

  it('labels VIN-database horsepower and mentions the NHTSA VIN database in the popup', () => {
    const raw = (samples as Array<{ category: string; raw: Record<string, unknown> }>).find((s) => s.category === 'gas-midsize-8at')!.raw;
    const vinCar = buildVehicleProfile(mapEpaRecord(raw), { horsepower: 203, displacementL: 2.5 });
    show(vinCar);
    expect(screen.getByText('From VIN database')).toBeInTheDocument();
    expect(screen.getByText(/^Pulled from the NHTSA VIN database \(203 hp\)/)).toBeInTheDocument();
    expect(screen.getByLabelText('Horsepower (hp)')).toHaveAttribute('readonly');
    fireEvent.click(screen.getByRole('button', { name: /Override horsepower from database/i }));
    expect(screen.getByRole('dialog')).toHaveTextContent(/NHTSA VIN database/);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Horsepower (hp)')).toHaveAttribute('readonly');
  });

  it('shows manually entered specs as user entries without locking them behind a database popup', () => {
    show(ratedManual());
    expect(screen.getByText('Your entry')).toBeInTheDocument();
    expect(screen.getByText(/^Entered manually: 190 hp\./)).toBeInTheDocument();
    expect(screen.getByLabelText('Horsepower (hp)')).not.toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: /Override/i })).not.toBeInTheDocument();
  });

  it('disables weight and horsepower, with a reason, when the car cannot be rebuilt', () => {
    const v = { ...epa('gas-compact-cvt'), epa: undefined, buildInput: undefined };
    show(v);
    expect(screen.getByLabelText('Curb weight (lb)')).toBeDisabled();
    expect(screen.getByLabelText('Horsepower (hp)')).toBeDisabled();
    expect(screen.getByText(/can’t be applied to this saved car/)).toBeInTheDocument();
  });
});
