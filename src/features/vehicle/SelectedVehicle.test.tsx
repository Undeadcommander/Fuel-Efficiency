// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import samples from '../../engine/vehicleData/fixtures/epa-raw-samples.json';
import { buildManualProfile, buildVehicleProfile } from '../../engine/vehicleProfile';
import { SelectedVehicle } from './SelectedVehicle';

afterEach(cleanup);

const raw = (category: string) => (samples as Array<{ category: string; raw: Record<string, unknown> }>).find((s) => s.category === category)!.raw;
const epaGas = () => buildVehicleProfile(mapEpaRecord(raw('gas-compact-cvt')));
const specified = () =>
  buildManualProfile({
    year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
    cityMpg: 24, highwayMpg: 33, curbWeightLb: 3400, horsepower: 190,
  });
const ratingsOnly = () =>
  buildManualProfile({
    year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
    cityMpg: 24, highwayMpg: 33,
  });
const classOnly = () =>
  buildManualProfile({ year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize' });

const spec = (term: string) => screen.getByText(term, { selector: 'dt' }).nextElementSibling as HTMLElement;
const kpiValue = (label: string) => screen.getByText(label, { selector: '.kpi-label' }).closest('.kpi')!.querySelector('.kpi-value') as HTMLElement;

describe('SelectedVehicle confidence', () => {
  it('shows the tier-1 label, a Tune for my car prompt and ranges for an EPA car', () => {
    const onUpgrade = vi.fn();
    render(<SelectedVehicle vehicle={epaGas()} onClear={() => undefined} onUpgrade={onUpgrade} />);
    const badge = screen.getByText('Based on EPA ratings; weight and power estimated');
    expect(badge).toHaveClass('badge', 'info');
    const prompt = screen.getByRole('button', { name: 'Tune for my car' });
    expect(screen.getByText(/Add the horsepower and curb weight/)).toBeInTheDocument();
    fireEvent.click(prompt);
    expect(onUpgrade).toHaveBeenCalledWith('tune');
    expect(spec('Weight (with driver)')).toHaveTextContent(/^[\d,]+-[\d,]+ lb$/);
    expect(spec('Peak power')).toHaveTextContent(/^[\d,]+-[\d,]+ hp$/);
    expect(kpiValue('0-45 mph')).toHaveTextContent(/^[\d.]+-[\d.]+ s$/);
    expect(screen.getByText(/estimates, shown as ranges/)).toBeInTheDocument();
  });

  it('shows the prompt as plain text when no handler is wired', () => {
    render(<SelectedVehicle vehicle={epaGas()} onClear={() => undefined} />);
    expect(screen.getByText('Tune for my car')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tune for my car' })).not.toBeInTheDocument();
  });

  it('offers the Tune for my car panel to a rated manual car', () => {
    const onUpgrade = vi.fn();
    render(<SelectedVehicle vehicle={ratingsOnly()} onClear={() => undefined} onUpgrade={onUpgrade} />);
    expect(screen.getByText('Based on your ratings; weight and power estimated')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tune for my car' }));
    expect(onUpgrade).toHaveBeenCalledWith('tune');
  });

  it('labels a class-only car as general advice and asks for its MPG', () => {
    render(<SelectedVehicle vehicle={classOnly()} onClear={() => undefined} onUpgrade={() => undefined} />);
    expect(screen.getByText('General advice for a gas car')).toHaveClass('badge', 'info');
    expect(screen.getByRole('button', { name: 'Add your MPG' })).toBeInTheDocument();
    expect(spec('Weight (with driver)')).toHaveTextContent(/-.* lb$/);
  });

  it('tunes a tier-2 car: eco badge, no prompt, exact numbers', () => {
    render(<SelectedVehicle vehicle={specified()} onClear={() => undefined} onUpgrade={() => undefined} />);
    expect(screen.getByText('Tuned to your car')).toHaveClass('badge', 'eco');
    expect(screen.queryByRole('button', { name: /Add / })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log your fill-ups' })).toBeInTheDocument();
    expect(screen.queryByText(/shown as ranges/)).not.toBeInTheDocument();
    expect(spec('Weight (with driver)')).toHaveTextContent(/^[\d,]+ lb$/);
    expect(spec('Peak power')).toHaveTextContent('190 hp');
    expect(kpiValue('0-45 mph')).toHaveTextContent(/^\d+\.\d s$/);
  });
});
