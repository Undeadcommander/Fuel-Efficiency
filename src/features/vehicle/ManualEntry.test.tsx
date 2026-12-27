// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VehicleProfile } from '../../shared/types';
import { ManualEntry } from './ManualEntry';

afterEach(cleanup);

const base = { year: 2023, make: 'Hyundai', model: 'Ioniq 6' };

function setup(prefill: Parameters<typeof ManualEntry>[0]['prefill']) {
  const onPick = vi.fn<(p: VehicleProfile) => void>();
  render(<ManualEntry prefill={prefill} onPick={onPick} />);
  return onPick;
}
const choose = (field: string, option: string) => {
  fireEvent.click(screen.getByRole('combobox', { name: field }));
  fireEvent.click(screen.getByRole('option', { name: option }));
};
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Model my car' }));

describe('ManualEntry powertrain switching', () => {
  it('goes to the first field that has to be fixed', () => {
    render(<ManualEntry onPick={vi.fn()} />);
    submit();
    expect(screen.getByLabelText(/^Year/)).toHaveFocus();
  });

  it('drops single-speed when an EV pre-fill is switched to a gas engine', () => {
    const onPick = setup({ ...base, powertrain: 'electric', transmission: 'single-speed', drivetrain: 'rwd', vehicleClass: 'midsize' });
    choose('Powertrain', 'Gasoline');
    expect(screen.getByRole('combobox', { name: 'Transmission' })).toHaveTextContent('Automatic');
    submit();
    const p = onPick.mock.calls[0][0];
    expect(p.transmission).toBe('automatic');
    expect(p.powertrain).toBe('gas');
    expect(p.gears).not.toBe(1);
  });

  it('is not blocked by invalid values in fields the powertrain hides', () => {
    const onPick = setup({ ...base, powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize' });
    fireEvent.change(screen.getByLabelText('Cylinders'), { target: { value: '99' } });
    fireEvent.change(screen.getByLabelText('Gears (optional)'), { target: { value: '99' } });
    choose('Powertrain', 'Electric');
    submit();
    expect(screen.queryByText(/Fix the highlighted fields/)).toBeNull();
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale gear count once the transmission is a CVT', () => {
    const onPick = setup({ ...base, make: 'Toyota', model: 'Corolla', powertrain: 'gas', transmission: 'automatic', gears: 6, drivetrain: 'fwd', vehicleClass: 'compact' });
    choose('Transmission', 'CVT');
    submit();
    const p = onPick.mock.calls[0][0];
    expect(p.gears).toBeUndefined();
    expect(p.transmission).toBe('cvt');
  });
});

describe('ManualEntry validation bounds', () => {
  it.each([
    ['Cylinders', '4.5'],
    ['Gears (optional)', '6.5'],
    ['Curb weight (lb)', '500'],
    ['Horsepower', '10'],
    ['Engine size (L)', '0.1'],
    ['Combined MPG', '0.5'],
  ])('rejects %s = %s instead of silently dropping it', (label, value) => {
    const onPick = setup({ ...base, powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize' });
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    submit();
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByText(/Fix the highlighted fields/)).toBeInTheDocument();
  });
});
