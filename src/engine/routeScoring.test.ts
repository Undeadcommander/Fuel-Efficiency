import { describe, expect, it } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE, SAMPLE_ROUTE_RESPONSE, SAMPLE_THRILLING_ROUTE } from '../shared/fixtures/routes';
import { CIVIC_2020, F150_2019, FIXTURE_VEHICLES, MX5_2020, PRIUS_2021 } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import type { DrivingStyle, Prices, RouteCandidate } from '../shared/types';
import { mphToMs } from '../shared/units';
import { scoreRoutes } from './routeScoring';

const prices: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };
const candidates = SAMPLE_ROUTE_RESPONSE.candidates;
const style = (x: number, prefs: Partial<DrivingStyle['preferences']> = {}): DrivingStyle => ({
  ...withExhilaration(DEFAULT_STYLE, x),
  preferences: { ...DEFAULT_STYLE.preferences, ...prefs },
});

/** Copy of a route with an extra traffic jam (as a fresh object, like a traffic refresh). */
function withJam(route: RouteCandidate, startM: number, endM: number, delayS: number, speedMs: number): RouteCandidate {
  return {
    ...route,
    traffic: [
      ...route.traffic,
      { startDistanceM: startM, endDistanceM: endM, delaySeconds: delayS, severity: 'stationary', averageSpeedMs: speedMs, description: 'Crash near Test Rd' },
    ],
    travelTimeS: route.travelTimeS + delayS,
    trafficDelayS: route.trafficDelayS + delayS,
  };
}

describe('scoreRoutes', () => {
  it('returns best-first with ranks 1..n and sane scores', () => {
    for (const v of FIXTURE_VEHICLES) {
      for (const x of [0, 50, 100]) {
        const scored = scoreRoutes(candidates, v, style(x), prices);
        expect(scored.map((s) => s.rank)).toEqual([1, 2, 3]);
        for (let i = 1; i < scored.length; i++) expect(scored[i - 1].totalScore).toBeGreaterThanOrEqual(scored[i].totalScore);
        for (const s of scored) {
          expect(s.funScore).toBeGreaterThanOrEqual(0);
          expect(s.funScore).toBeLessThanOrEqual(100);
          expect(s.efficiencyScore).toBeGreaterThanOrEqual(0);
          expect(s.efficiencyScore).toBeLessThanOrEqual(100);
          expect(s.fuel.mpg).toBeGreaterThan(0);
          expect(s.fuel.costUsd).toBeGreaterThan(0);
          expect(s.timeS).toBeGreaterThan(0);
          expect(s.reasons.length).toBeGreaterThan(0);
        }
        expect(Math.max(...scored.map((s) => s.efficiencyScore))).toBe(100);
      }
    }
  });

  it('low exhilaration ranks the eco route first; 100 ranks the thrilling route first (MX-5)', () => {
    expect(scoreRoutes(candidates, MX5_2020, style(0), prices)[0].route.id).toBe('sample-eco');
    expect(scoreRoutes(candidates, MX5_2020, style(25), prices)[0].route.id).toBe('sample-eco');
    expect(scoreRoutes(candidates, MX5_2020, style(100), prices)[0].route.id).toBe('sample-thrilling');
  });

  it('the same holds for other gas cars and the hybrid', () => {
    for (const v of [CIVIC_2020, F150_2019, PRIUS_2021]) {
      expect(scoreRoutes(candidates, v, style(10), prices)[0].route.id).toBe('sample-eco');
      expect(scoreRoutes(candidates, v, style(100), prices)[0].route.id).toBe('sample-thrilling');
    }
  });

  it('the thrilling route is the most fun and the least efficient', () => {
    const scored = scoreRoutes(candidates, CIVIC_2020, style(50), prices);
    const by = (id: string) => scored.find((s) => s.route.id === id)!;
    expect(by('sample-thrilling').funScore).toBeGreaterThan(by('sample-eco').funScore);
    expect(by('sample-eco').funScore).toBeGreaterThan(by('sample-fastest').funScore);
    expect(by('sample-thrilling').efficiencyScore).toBeLessThan(by('sample-eco').efficiencyScore);
    expect(by('sample-thrilling').reasons.join(' ')).toMatch(/Most engaging: \d+ mi of twisty road/);
  });

  it('a big jam on the leading route changes the ranking', () => {
    const before = scoreRoutes(candidates, CIVIC_2020, style(25), prices);
    expect(before[0].route.id).toBe('sample-eco');
    const jammed = [withJam(SAMPLE_ECO_ROUTE, 5000, 11000, 1800, mphToMs(4)), SAMPLE_FASTEST_ROUTE, SAMPLE_THRILLING_ROUTE];
    const after = scoreRoutes(jammed, CIVIC_2020, style(25), prices);
    expect(after[0].route.id).not.toBe('sample-eco');
    const eco = after.find((s) => s.route.id === 'sample-eco')!;
    expect(eco.reasons.join(' ')).toMatch(/traffic delay near Test Rd/);
    expect(eco.timeS).toBeGreaterThan(before.find((s) => s.route.id === 'sample-eco')!.timeS + 1500);
  });

  it('traffic on a route raises its fuel and time (the plan re-runs on refresh)', () => {
    // (A hybrid can legitimately use *less* fuel crawling steadily in EV mode than cruising at 65 mph.)
    const base = scoreRoutes([SAMPLE_FASTEST_ROUTE], CIVIC_2020, style(25), prices)[0];
    const worse = scoreRoutes([withJam(SAMPLE_FASTEST_ROUTE, 11000, 15000, 900, mphToMs(6))], CIVIC_2020, style(25), prices)[0];
    expect(worse.timeS).toBeGreaterThan(base.timeS);
    expect(worse.fuel.liters!).toBeGreaterThan(base.fuel.liters!);
  });

  it('respects avoidHighways', () => {
    const plain = scoreRoutes(candidates, CIVIC_2020, style(50), prices);
    const avoid = scoreRoutes(candidates, CIVIC_2020, style(50, { avoidHighways: true }), prices);
    expect(plain[0].route.id).not.toBe('sample-thrilling');
    expect(avoid[0].route.id).toBe('sample-thrilling');
    expect(avoid.find((s) => s.route.id === 'sample-fastest')!.reasons.join(' ')).toMatch(/avoid highways/);
  });

  it('lets a generous extra-time allowance + twisty preference pick the more fun, slower route', () => {
    // Fast-and-somewhat-fun vs. slower-but-more-fun, like CA-17 vs. a mountain back road.
    const thrill = candidates.find((c) => c.flavor === 'thrilling')!;
    const fast = candidates.find((c) => c.flavor === 'fastest')!;
    const defaults = scoreRoutes([fast, thrill], MX5_2020, style(100, { maxExtraTimePct: 15 }), prices);
    const opted = scoreRoutes([fast, thrill], MX5_2020, style(100, { maxExtraTimePct: 200, preferTwistyRoads: true }), prices);
    const rank = (s: typeof defaults, id: string) => s.find((x) => x.route.id === id)!.rank;
    // Opting in can only move the fun route up, never down.
    expect(rank(opted, thrill.id)).toBeLessThanOrEqual(rank(defaults, thrill.id));
    expect(rank(opted, thrill.id)).toBe(1);
  });

  it('penalizes routes beyond the extra-time allowance', () => {
    const tight = scoreRoutes(candidates, MX5_2020, style(60, { maxExtraTimePct: 0 }), prices);
    const loose = scoreRoutes(candidates, MX5_2020, style(60, { maxExtraTimePct: 200 }), prices);
    const t = (list: typeof tight) => list.find((s) => s.route.id === 'sample-thrilling')!;
    expect(t(tight).totalScore).toBeLessThan(t(loose).totalScore);
    expect(t(tight).reasons.join(' ')).toMatch(/extra-time limit/);
  });

  it('handles an empty list and a single candidate', () => {
    expect(scoreRoutes([], CIVIC_2020, style(50), prices)).toEqual([]);
    const one = scoreRoutes([SAMPLE_ECO_ROUTE], CIVIC_2020, style(50), prices);
    expect(one).toHaveLength(1);
    expect(one[0].rank).toBe(1);
    expect(one[0].efficiencyScore).toBe(100);
  });
});
