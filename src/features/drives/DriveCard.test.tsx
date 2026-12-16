// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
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

function renderCard(vehicle: VehicleProfile, fit: DriveFit = FIT) {
  render(
    <DriveCard drive={SAMPLE_TWISTY_DRIVE} fit={fit} rank={1} vehicle={vehicle} selected={false} planning={false} planDisabled={false} onShowOnMap={() => {}} onPlan={() => {}} />,
  );
  return within(screen.getByText('Est. fuel').closest('.kpi') as HTMLElement);
}

/** The fuel value's whole text: the number and its unit are separate spans (the unit is set smaller). */
const fuelValue = (kpi: ReturnType<typeof renderCard>) => kpi.getByText((_, el) => el?.classList.contains('kpi-value') ?? false).textContent;

afterEach(cleanup);

describe('DriveCard fuel estimate', () => {
  it('shows a low-high band for fuel and cost at tier 1', () => {
    const kpi = renderCard(F150_2019);
    expect(fuelValue(kpi)).toMatch(/^0\.9\d?-1\.\d+ gal$/);
    expect(kpi.getByText('$3.13-$3.67')).toBeDefined();
  });

  it('shows a band in kWh for an EV at tier 1', () => {
    const kpi = renderCard(MODEL3_2022, { ...FIT, fuel: { kWh: 10, mpg: 120, costUsd: 1.7, co2Kg: 4 } });
    expect(fuelValue(kpi)).toMatch(/^9\.\d-1\d\.\d kWh$/);
    expect(kpi.getByText(/^\$1\.\d\d-\$1\.\d\d$/)).toBeDefined();
  });

  it('shows one value at tier 2', () => {
    const specified = buildManualProfile({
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
    const kpi = renderCard(specified);
    expect(fuelValue(kpi)).toBe('1.00 gal');
    expect(kpi.getByText('$3.40')).toBeDefined();
  });
});

describe('DriveCard V2 scenic stops and driven overlap', () => {
  it('shows scenic stops nearby and driven-road overlap when provided', () => {
    render(
      <DriveCard
        drive={SAMPLE_TWISTY_DRIVE}
        fit={FIT}
        rank={1}
        vehicle={F150_2019}
        selected={false}
        planning={false}
        planDisabled={false}
        onShowOnMap={() => {}}
        onPlan={() => {}}
        scenicStops={[
          { kind: 'viewpoint', name: 'Summit Overlook', lat: 37.25, lng: -122.0, distanceFromRouteM: 120, atDistanceM: 4828 },
          { kind: 'waterfall', name: '', lat: 37.26, lng: -122.01, distanceFromRouteM: 200, atDistanceM: 8047 },
        ]}
        drivenOverlapPct={72}
      />,
    );
    expect(screen.getByText('Scenic stops nearby')).toBeDefined();
    expect(screen.getByText('Summit Overlook')).toBeDefined();
    expect(screen.getByText('at mile 5.0')).toBeDefined();
    expect(screen.getByText("72% roads you've driven")).toBeDefined();
  });

  it('hides the driven-road line when overlap is 0', () => {
    render(
      <DriveCard
        drive={SAMPLE_TWISTY_DRIVE}
        fit={FIT}
        rank={1}
        vehicle={F150_2019}
        selected={false}
        planning={false}
        planDisabled={false}
        onShowOnMap={() => {}}
        onPlan={() => {}}
        drivenOverlapPct={0}
      />,
    );
    expect(screen.queryByText(/roads you've driven/i)).toBeNull();
  });
});
