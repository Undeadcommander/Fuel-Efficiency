import { describe, expect, it } from 'vitest';
import { destination } from '../shared/geo';
import { makeSyntheticRoute } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import type { Prices, RouteCandidate, RouteFlavor } from '../shared/types';
import { mphToMs } from '../shared/units';
import { buildDrivePlan } from './routePlan';
import { scoreRoutes } from './routeScoring';

const PRICES: Prices = {
  gasUsdPerGal: 3.15,
  dieselUsdPerGal: 3.7,
  electricityUsdPerKwh: 0.17,
};

function makeLongRoute(id: string, flavor: RouteFlavor, latOffset = 0, extraDistM = 0): RouteCandidate {
  const p0 = { lat: 37.45 + latOffset, lng: -122.4 };
  const p1 = destination(p0, 88, 33_000);
  const p2 = destination(p1, 93, 34_000 + extraDistM);
  const p3 = destination(p2, 89, 33_000);

  return makeSyntheticRoute({
    id,
    flavor,
    label: `Perf 100 km (${id})`,
    anchors: [p0, p1, p2, p3],
    wiggle: { amplitudeM: 30, wavelengthM: 900 },
    hills: [
      { atM: 28_000, widthM: 8_000, heightM: 220 },
      { atM: 72_000, widthM: 6_000, heightM: -110 },
    ],
    baseElevationM: 120,
    speedLimitsMph: [
      { untilM: 8_000, mph: 35 },
      { untilM: 45_000, mph: 65 },
      { untilM: 75_000, mph: 50 },
      { untilM: 92_000, mph: 65 },
      { untilM: 999_999, mph: 35 },
    ],
    roads: [
      { untilM: 8_000, kind: 'urban' },
      { untilM: 45_000, kind: 'motorway' },
      { untilM: 75_000, kind: 'rural' },
      { untilM: 92_000, kind: 'motorway' },
      { untilM: 999_999, kind: 'urban' },
    ],
    traffic: [
      {
        startDistanceM: 35_000,
        endDistanceM: 38_000,
        delaySeconds: 240,
        severity: 'queuing',
        averageSpeedMs: mphToMs(18),
        description: 'Slow traffic near Midpoint Ave',
      },
    ],
    maneuvers: [
      { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Start trip' },
      { distanceM: 8_000, type: 'merge', likelyStop: false, street: 'I-280 S' },
      { distanceM: 45_000, type: 'exit', likelyStop: false, street: 'Hwy 17' },
      { distanceM: 60_000, type: 'turn-right', likelyStop: true, street: 'Summit Rd' },
      { distanceM: 75_000, type: 'merge', likelyStop: false, street: 'US-101 S' },
      { distanceM: 92_000, type: 'exit', likelyStop: false, street: 'Main St' },
      { distanceM: 999_999, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
    ],
    spacingM: 25,
  });
}

describe('Drive-plan engine performance (~100 km / ~4000 points)', () => {
  const route = makeLongRoute('perf-main', 'eco', 0, 0);
  const candidates = [
    makeLongRoute('perf-cand-1', 'eco', 0.01, 0),
    makeLongRoute('perf-cand-2', 'fastest', 0.02, 1_500),
    makeLongRoute('perf-cand-3', 'thrilling', 0.03, 3_000),
  ];

  it('builds a ~100 km route with ~4000 points', () => {
    expect(route.lengthM).toBeGreaterThan(95_000);
    expect(route.lengthM).toBeLessThan(110_000);
    expect(route.points.length).toBeGreaterThanOrEqual(3800);
    expect(route.points.length).toBeLessThanOrEqual(4500);
  });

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
