import { describe, expect, it } from 'vitest';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../shared/signals';
import { DEFAULT_STYLE } from '../shared/style';
import type { Prices } from '../shared/types';
import { makeDenseControlRoute } from './perfRoutes';
import { buildDrivePlan } from './routePlan';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

describe('Drive-plan engine scale checks with dense traffic controls (~800 km / ~8,000 controls)', () => {
  const route = makeDenseControlRoute();

  it('produces finite MPG across signal slider changes on a dense-control route', () => {
    expect(route.trafficControls!.length).toBeGreaterThan(7_900);
    expect(route.lengthM).toBeGreaterThan(790_000);
    buildDrivePlan(route, CIVIC_2020, DEFAULT_STYLE, PRICES);
    const settings = [0.1, 0.3, 0.5, 0.7, 0.9].map((redChance, i) => ({
      ...DEFAULT_SIGNAL_SETTINGS,
      redChance,
      redWaitS: 20 + i * 15,
    }));
    for (const s of settings) {
      const plan = buildDrivePlan(route, CIVIC_2020, DEFAULT_STYLE, PRICES, s);
      expect(Number.isFinite(plan.estimate.mpg)).toBe(true);
    }
  });
});
