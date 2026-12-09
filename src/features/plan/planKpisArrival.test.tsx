// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { DrivePlan } from '../../shared/types';
import { PlanKpis } from './PlanKpis';

afterEach(cleanup);

const plan = (travelTimeS: number): DrivePlan => ({
  routeId: 'sample-eco',
  style: DEFAULT_STYLE,
  profile: [],
  cues: [],
  estimate: { liters: 2.2, mpg: 34, costUsd: 1.83, co2Kg: 5.2 },
  baselineEstimate: { liters: 2.8, mpg: 27, costUsd: 2.33, co2Kg: 6.6 },
  travelTimeS,
  summary: [],
});

describe('PlanKpis arrival time', () => {
  it('does not throw when the travel time is not finite', () => {
    for (const t of [NaN, Infinity]) {
      expect(() => render(<PlanKpis plan={plan(t)} vehicle={CIVIC_2020} departureTime="2026-12-02T16:30:00-08:00" timeZone="America/Los_Angeles" />)).not.toThrow();
      cleanup();
    }
  });
  it('still shows an arrival clock for a finite travel time', () => {
    const { container } = render(<PlanKpis plan={plan(1200)} vehicle={CIVIC_2020} departureTime="2026-12-02T16:30:00-08:00" timeZone="America/Los_Angeles" />);
    expect(container.textContent).toMatch(/4:50/);
  });
});
