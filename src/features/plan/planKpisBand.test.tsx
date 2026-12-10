// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { buildManualProfile } from '../../engine/vehicleProfile';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../shared/fixtures/routes';
import { CIVIC_2020, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { DrivePlan, ScoredRoute } from '../../shared/types';
import { PlanKpis } from './PlanKpis';
import { RouteComparison } from './RouteComparison';

afterEach(cleanup);

const tier2Gas = buildManualProfile({
  year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
  cityMpg: 24, highwayMpg: 33, curbWeightLb: 3400, horsepower: 190,
});

const plan: DrivePlan = {
  routeId: 'sample-eco',
  style: DEFAULT_STYLE,
  profile: [],
  cues: [],
  estimate: { liters: 5.0, mpg: 34, costUsd: 4.45, co2Kg: 11.5 },
  baselineEstimate: { liters: 6.1, mpg: 27, costUsd: 5.4, co2Kg: 14 },
  travelTimeS: 1500,
  summary: [],
};

const scored = (costUsd: number, liters: number, route = SAMPLE_ECO_ROUTE): ScoredRoute => ({
  route,
  fuel: { liters, mpg: 30, costUsd, co2Kg: 10 },
  timeS: 1500,
  funScore: 50,
  efficiencyScore: 60,
  totalScore: 55,
  rank: 1,
  reasons: [],
});

describe('PlanKpis fuel and cost bands', () => {
  it('shows the trip cost as a low-high band for an estimated (tier 1) car', () => {
    render(<PlanKpis plan={plan} vehicle={CIVIC_2020} />);
    // 4.45 +/- 8%
    expect(screen.getByText(/trip \$4\.09-\$4\.81/)).toBeInTheDocument();
    // The saving is a comparison between two plans, so it stays one value.
    expect(screen.getByText('You save').closest('.kpi')!.querySelector('.kpi-value')).toHaveTextContent('$0.95');
  });

  it('shows one value for a tuned (tier 2) car, exactly as before', () => {
    render(<PlanKpis plan={plan} vehicle={tier2Gas} />);
    expect(screen.getByText(/trip \$4\.45$/)).toBeInTheDocument();
    expect(screen.queryByText(/\$4\.09/)).not.toBeInTheDocument();
  });

  it('bands an EV the same way', () => {
    const ev: DrivePlan = { ...plan, estimate: { kWh: 10, mpg: 120, costUsd: 1.5, co2Kg: 4 }, baselineEstimate: { kWh: 12, mpg: 100, costUsd: 1.8, co2Kg: 5 } };
    render(<PlanKpis plan={ev} vehicle={MODEL3_2022} />);
    expect(screen.getByText(/trip \$1\.38-\$1\.62/)).toBeInTheDocument();
  });
});

describe('RouteComparison fuel and cost bands', () => {
  it('shows gallons and dollars as bands at tier 1', () => {
    render(
      <RouteComparison
        scored={[scored(4.45, 5.0), { ...scored(4.8, 5.4, SAMPLE_FASTEST_ROUTE), rank: 2 }]}
        selectedRouteId={SAMPLE_ECO_ROUTE.id}
        vehicle={CIVIC_2020}
        onSelect={() => undefined}
      />,
    );
    // 5.0 L = 1.32 gal +/- 8%
    expect(screen.getByText('1.2-1.4 gal')).toBeInTheDocument();
    expect(screen.getByText(/\$4\.09-\$4\.81/)).toBeInTheDocument();
  });

  it('shows single values at tier 2', () => {
    render(<RouteComparison scored={[scored(4.45, 5.0)]} selectedRouteId={SAMPLE_ECO_ROUTE.id} vehicle={tier2Gas} onSelect={() => undefined} />);
    expect(screen.getByText('1.32 gal')).toBeInTheDocument();
    expect(screen.getByText(/\$4\.45/)).toBeInTheDocument();
  });
});
