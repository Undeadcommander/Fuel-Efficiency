import { describe, expect, it } from 'vitest';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import type { Prices } from '../shared/types';
import { makePerfLongRoute } from './perfRoutes';
import { buildDrivePlan } from './routePlan';
import { scoreRoutes } from './routeScoring';

const PRICES: Prices = {
  gasUsdPerGal: 3.15,
  dieselUsdPerGal: 3.7,
  electricityUsdPerKwh: 0.17,
};

describe('Drive-plan engine scale checks (~100 km / ~4000 points)', () => {
  const route = makePerfLongRoute('perf-main', 'eco', 0, 0);
  const candidates = [
    makePerfLongRoute('perf-cand-1', 'eco', 0.01, 0),
    makePerfLongRoute('perf-cand-2', 'fastest', 0.02, 1_500),
    makePerfLongRoute('perf-cand-3', 'thrilling', 0.03, 3_000),
  ];

  it('builds a ~100 km route with ~4000 points', () => {
    expect(route.lengthM).toBeGreaterThan(95_000);
    expect(route.lengthM).toBeLessThan(110_000);
    expect(route.points.length).toBeGreaterThanOrEqual(3800);
    expect(route.points.length).toBeLessThanOrEqual(4500);
  });

  it('builds full profiles for buildDrivePlan across 5 fresh styles', () => {
    for (const ex of [10, 30, 50, 70, 90]) {
      const plan = buildDrivePlan(route, CIVIC_2020, withExhilaration(DEFAULT_STYLE, ex), PRICES);
      expect(plan.profile.length).toBeGreaterThan(4000);
    }
  });

  it('scores all 3 distinct ~100 km candidates across 5 fresh styles', () => {
    for (const ex of [12, 32, 52, 72, 92]) {
      const scored = scoreRoutes(candidates, CIVIC_2020, withExhilaration(DEFAULT_STYLE, ex), PRICES);
      expect(scored).toHaveLength(3);
    }
  });
});
