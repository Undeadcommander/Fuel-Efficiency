// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { F150_2019, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import type { DriveFit, VehicleProfile } from '../../shared/types';
import { buildManualProfile } from '../../engine/vehicleProfile';

vi.mock('../map/OpenInMaps', () => ({ OpenInMaps: () => null }));
const { DriveCard } = await import('./DriveCard');

const FIT: DriveFit = {
  driveId: SAMPLE_TWISTY_DRIVE.id,
  fitScore: 80,
  rank: 1,
  verdict: 'Verdict',
  reasons: [],
  tips: [],
  cautions: [],
  fuel: { liters: 3.785, kWh: undefined, mpg: 20, costUsd: 3.4, co2Kg: 9 },
  timeS: 3600,
};

const card = (props: Partial<Parameters<typeof DriveCard>[0]> = {}) =>
  render(
    <DriveCard drive={SAMPLE_TWISTY_DRIVE} fit={FIT} rank={1} vehicle={F150_2019} selected planning={false} planDisabled={false} onSelect={() => {}} onPlan={() => {}} {...props} />,
  );
/** A details section's content mounts when it is opened. */
function open(title: string | RegExp) {
  const summary = screen.getByText(title, { selector: 'summary' });
  const details = summary.closest('details')!;
  details.open = true;
  fireEvent(details, new Event('toggle'));
  return details;
}
const cost = () => screen.getByText(/^in (fuel|electricity)$/).nextElementSibling;

afterEach(cleanup);

describe('DriveCard row', () => {
  it('is a closed row until it is picked', () => {
    const onSelect = vi.fn();
    card({ selected: false, onSelect });
    const row = screen.getByRole('button', { name: new RegExp(SAMPLE_TWISTY_DRIVE.name) });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Verdict')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Plan this drive/ })).toBeNull();
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(SAMPLE_TWISTY_DRIVE.id);
  });

  it('opens with the verdict, the numbers, Plan and Save', () => {
    const onPlan = vi.fn();
    card({ onPlan });
    expect(screen.getByRole('article', { name: SAMPLE_TWISTY_DRIVE.name })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('Verdict')).toBeInTheDocument();
    expect(screen.getByText('fit of 100').nextElementSibling).toHaveTextContent('80');
    fireEvent.click(screen.getByRole('button', { name: /^Plan this drive/ }));
    expect(onPlan).toHaveBeenCalledWith(SAMPLE_TWISTY_DRIVE);
    expect(screen.getByRole('button', { name: /^Save:/ })).toBeInTheDocument();
    // Only phones have a map to scroll back up to.
    expect(screen.queryByRole('button', { name: 'Show on the map' })).toBeNull();
  });
});

describe('DriveCard fuel estimate', () => {
  it('shows a low-high band for fuel and cost at tier 1', () => {
    card();
    expect(cost()).toHaveTextContent('$3.13-$3.67');
    expect(open(/^Why it suits your/)).toHaveTextContent(/Uses about 0\.9\d?-1\.\d+ gal\./);
  });

  it('shows a band in kWh for an EV at tier 1', () => {
    card({ vehicle: MODEL3_2022, fit: { ...FIT, fuel: { kWh: 10, mpg: 120, costUsd: 1.7, co2Kg: 4 } } });
    expect(screen.getByText('in electricity')).toBeInTheDocument();
    expect(open(/^Why it suits your/)).toHaveTextContent(/Uses about 9\.\d-1\d\.\d kWh\./);
  });

  it('shows one value at tier 2', () => {
    const vehicle: VehicleProfile = buildManualProfile({
      year: 2019,
      make: 'Ford',
      model: 'F-150',
      powertrain: 'gas',
      transmission: 'automatic',
      drivetrain: '4wd',
      vehicleClass: 'pickup',
      cityMpg: 19,
      highwayMpg: 24,
      curbWeightLb: 4400,
      horsepower: 325,
    });
    card({ vehicle });
    expect(cost()).toHaveTextContent('$3.40');
    expect(open(/^Why it suits your/)).toHaveTextContent('Uses about 1.00 gal.');
  });
});

describe('DriveCard V2 scenic stops and driven overlap', () => {
  it('shows scenic stops nearby and driven-road overlap when provided', () => {
    card({
      scenicStops: [
        { kind: 'viewpoint', name: 'Summit Overlook', lat: 37.25, lng: -122.0, distanceFromRouteM: 120, atDistanceM: 4828 },
        { kind: 'waterfall', name: '', lat: 37.26, lng: -122.01, distanceFromRouteM: 200, atDistanceM: 8047 },
      ],
      drivenOverlapPct: 72,
    });
    const stops = open('Scenic stops nearby');
    expect(stops).toHaveTextContent('Summit Overlook, at mile 3.0');
    expect(stops).toHaveTextContent('Waterfall: at mile 5.0');
    expect(open(/^Why it suits your/)).toHaveTextContent('You’ve driven 72% of it.');
  });

  it('hides the driven-road line when overlap is 0', () => {
    card({ drivenOverlapPct: 0 });
    expect(open(/^Why it suits your/)).not.toHaveTextContent(/You’ve driven/);
  });
});
