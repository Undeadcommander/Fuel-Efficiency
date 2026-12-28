/** Engine timing benchmarks (run by hand via `npm run test:perf` after engine changes; excluded from deploy tests). */
import { describe, expect, it } from 'vitest';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import type { Prices } from '../shared/types';
import { makeDenseControlRoute, makePerfLongRoute } from './perfRoutes';
import { buildDrivePlan } from './routePlan';
import { scoreRoutes } from './routeScoring';

const PRICES: Prices = {
  gasUsdPerGal: 3.15,
  dieselUsdPerGal: 3.7,
  electricityUsdPerKwh: 0.17,
};

describe('Drive-plan engine timing (~100 km / ~4000 points)', () => {
  const route = makePerfLongRoute('perf-main', 'eco', 0, 0);
  const candidates = [
    makePerfLongRoute('perf-cand-1', 'eco', 0.01, 0),
    makePerfLongRoute('perf-cand-2', 'fastest', 0.02, 1_500),
    makePerfLongRoute('perf-cand-3', 'thrilling', 0.03, 3_000),
  ];

  it('averages < 150 ms for buildDrivePlan across 5 fresh styles', () => {
    // Warm up once (distinct exhilaration so measured runs do not hit analysisCache)
    buildDrivePlan(route, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 25), PRICES);

    const exhilarations = [10, 30, 50, 70, 90];
    const times: number[] = [];
    for (const ex of exhilarations) {
      const style = withExhilaration(DEFAULT_STYLE, ex);
      const t0 = performance.now();
      const plan = buildDrivePlan(route, CIVIC_2020, style, PRICES);
      const dt = performance.now() - t0;
      expect(plan.profile.length).toBeGreaterThan(4000);
      times.push(dt);
    }

    const avgMs = times.reduce((s, t) => s + t, 0) / times.length;
    console.log(
      `[perf] buildDrivePlan (${route.points.length} pts): avg=${avgMs.toFixed(2)} ms, runs=[${times.map((t) => t.toFixed(2)).join(', ')}] ms`,
    );
    expect(avgMs).toBeLessThan(150);
  });

  it('averages < 150 ms for scoreRoutes on 3 distinct ~100 km candidates with a fresh style', () => {
    // Warm up once with a distinct style
    scoreRoutes(candidates, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 25), PRICES);

    const exhilarations = [12, 32, 52, 72, 92];
    const times: number[] = [];
    for (const ex of exhilarations) {
      const style = withExhilaration(DEFAULT_STYLE, ex);
      const t0 = performance.now();
      const scored = scoreRoutes(candidates, CIVIC_2020, style, PRICES);
      const dt = performance.now() - t0;
      expect(scored).toHaveLength(3);
      times.push(dt);
    }

    const avgMs = times.reduce((s, t) => s + t, 0) / times.length;
    console.log(
      `[perf] scoreRoutes (3 x ~4000 pts): avg=${avgMs.toFixed(2)} ms, runs=[${times.map((t) => t.toFixed(2)).join(', ')}] ms`,
    );
    expect(avgMs).toBeLessThan(150);
  });
});

describe('Drive-plan engine timing with dense traffic controls (~800 km / ~8,000 controls)', () => {
  const route = makeDenseControlRoute();

  it('re-plans for a red-chance / wait slider change quickly (no physics re-run)', () => {
    expect(route.trafficControls!.length).toBeGreaterThan(7_900);
    expect(route.lengthM).toBeGreaterThan(790_000);
    // First build simulates physics once; its time is the load-independent yardstick below.
    const firstT0 = performance.now();
    buildDrivePlan(route, CIVIC_2020, DEFAULT_STYLE, PRICES);
    const firstBuildMs = performance.now() - firstT0;
    const times: number[] = [];
    const settings = [0.1, 0.3, 0.5, 0.7, 0.9].map((redChance, i) => ({
      ...DEFAULT_SIGNAL_SETTINGS,
      redChance,
      redWaitS: 20 + i * 15,
    }));
    for (const s of settings) {
      const t0 = performance.now();
      const plan = buildDrivePlan(route, CIVIC_2020, DEFAULT_STYLE, PRICES, s);
      times.push(performance.now() - t0);
      expect(Number.isFinite(plan.estimate.mpg)).toBe(true);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)];
    console.log(
      `[perf] slider re-plan (800 km, ${route.trafficControls!.length} controls): median=${median.toFixed(1)} ms, first build=${firstBuildMs.toFixed(1)} ms, runs=[${times.map((t) => t.toFixed(1)).join(', ')}] ms`,
    );
    // Target ~100 ms on a dev machine. Under a loaded parallel test run wall time balloons for every test, so the
    // assertion that matters is relative: a slider re-plan must cost a small fraction of the physics build.
    if (median >= 150) expect(median).toBeLessThan(firstBuildMs * 0.35);
  });
});
