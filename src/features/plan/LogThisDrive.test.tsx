// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { carKey } from '../../engine/vehicleData/tuning';
import { buildManualProfile } from '../../engine/vehicleProfile';
import type { DrivePlan, VehicleProfile } from '../../shared/types';
import { useOwnerData } from '../../state/ownerData';
import { LogThisDrive } from './LogThisDrive';

const plan = {
  profile: [
    { distanceM: 0, speedMs: 0, mode: 'cruise' },
    { distanceM: 16_093.44, speedMs: 20, mode: 'cruise' },
  ],
  estimate: { mpg: 33, costUsd: 1, co2Kg: 1, liters: 1 },
} as unknown as DrivePlan;
const car = (extra: Partial<VehicleProfile> = {}): VehicleProfile => ({
  ...buildManualProfile({
    year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
    cityMpg: 24, highwayMpg: 33,
  }),
  ...extra,
});

beforeEach(() => {
  localStorage.clear();
  useOwnerData.setState({ tuning: {}, fuelLog: {} });
});
afterEach(cleanup);

describe('LogThisDrive', () => {
  it('prefills the plan distance and logs a trip from the trip computer MPG', () => {
    const v = car();
    render(<LogThisDrive plan={plan} vehicle={v} />);
    expect(screen.getByLabelText('Miles driven')).toHaveValue('10');
    fireEvent.change(screen.getByLabelText('Trip computer MPG'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to fuel log' }));
    const [entry] = useOwnerData.getState().fuelLog[carKey(v)];
    expect(entry).toMatchObject({ kind: 'trip', distanceMi: 10, amount: 0.25, unit: 'gal', expectedMpg: 33 });
    expect(screen.getByText('Drive added to your fuel log.')).toBeInTheDocument();
  });

  it('divides the real-world factor out of the expected MPG and accepts fuel used', () => {
    const v = car({ realWorldFactor: 1.1 });
    render(<LogThisDrive plan={plan} vehicle={v} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'I have' }));
    fireEvent.click(screen.getByRole('option', { name: 'Fuel used (gallons)' }));
    fireEvent.change(screen.getByLabelText('Gallons used'), { target: { value: '0.3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to fuel log' }));
    const [entry] = useOwnerData.getState().fuelLog[carKey(v)];
    expect(entry.amount).toBe(0.3);
    expect(entry.expectedMpg).toBeCloseTo(30, 5);
  });

  it('shows an error and saves nothing without a value', () => {
    render(<LogThisDrive plan={plan} vehicle={car()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add to fuel log' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/Enter the trip computer/);
    expect(useOwnerData.getState().fuelLog).toEqual({});
  });

  it('is not offered for hydrogen cars', () => {
    const { container } = render(<LogThisDrive plan={plan} vehicle={car({ powertrain: 'hydrogen' })} />);
    expect(container).toBeEmptyDOMElement();
  });
});
