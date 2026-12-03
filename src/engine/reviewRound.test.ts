/** Regression tests for the engine review round. */
import { describe, expect, it } from 'vitest';
import { compareLevels, estimateStyle } from './coach';
import { buildDrivePlan } from './routePlan';
import { scoreRoutes } from './routeScoring';
import { buildManualProfile } from './vehicleProfile';
import { makeSyntheticRoute, SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { CIVIC_2020, F150_2019, FIXTURE_VEHICLES, MODEL3_2022, MX5_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import { DEFAULT_PRICES } from '../state/store';
import type { RouteCandidate } from '../shared/types';

const style = (x: number) => withExhilaration(DEFAULT_STYLE, x);
const LEVELS = [0, 25, 50, 75, 100];

/** A long motorway cruise whose limit drops from 65 to 50 mph halfway through (no maneuver at the drop). */
const LIMIT_DROP = makeSyntheticRoute({
  id: 'limit-drop',
  flavor: 'fastest',
  label: 'Limit drop test',
  anchors: [
    { lat: 37.0, lng: -120.0 },
    { lat: 37.2, lng: -120.0 },
  ],
  hills: [],
  baseElevationM: 50,
  speedLimitsMph: [
    { untilM: 1000, mph: 45 },
    { untilM: 11000, mph: 65 },
    { untilM: 99999, mph: 50 },
  ],
  roads: [{ untilM: 99999, kind: 'motorway' }],
  traffic: [],
  maneuvers: [
    { distanceM: 0, type: 'depart', likelyStop: false },
    { distanceM: 99999, type: 'arrive', likelyStop: true },
  ],
});

function minLimitOver(route: RouteCandidate, a: number, b: number): number {
  let m = Infinity;
  for (const s of route.speedLimits) if (s.endDistanceM > a && s.startDistanceM < b) m = Math.min(m, s.limitMs);
  return m;
}

describe('cruise cues respect every limit they span', () => {
  const routes = [...SAMPLE_ROUTE_RESPONSE.candidates, LIMIT_DROP];
  it.each(routes.map((r) => [r.id, r] as const))('%s', (_id, route) => {
    for (const v of FIXTURE_VEHICLES) {
      for (const x of LEVELS) {
        const plan = buildDrivePlan(route, v, style(x), DEFAULT_PRICES);
        for (const c of plan.cues) {
          if (c.kind !== 'cruise' || c.targetSpeedMs === undefined) continue;
          const end = c.endDistanceM ?? c.atDistanceM;
          // Allow 0.5 mph for rounding to whole mph in the text.
          expect(c.targetSpeedMs).toBeLessThanOrEqual(minLimitOver(route, c.atDistanceM, end - 1) + 0.23);
        }
        // Cues are in distance order.
        for (let i = 1; i < plan.cues.length; i++) expect(plan.cues[i].atDistanceM).toBeGreaterThanOrEqual(plan.cues[i - 1].atDistanceM);
      }
    }
  });

  it('gives the 50 mph stretch its own cruise cue', () => {
    const plan = buildDrivePlan(LIMIT_DROP, CIVIC_2020, style(100), DEFAULT_PRICES);
    const after = plan.cues.filter((c) => c.kind === 'cruise' && c.atDistanceM >= 10_900);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((c) => (c.targetSpeedMs ?? 0) <= 22.36 + 0.23)).toBe(true);
  });
});

describe('fuel never drops sharply as the style gets more aggressive', () => {
  it.each([MX5_2020, F150_2019, CIVIC_2020].map((v) => [v.id, v] as const))('%s', (_id, v) => {
    for (const route of SAMPLE_ROUTE_RESPONSE.candidates) {
      const fuel = LEVELS.map((x) => buildDrivePlan(route, v, style(x), DEFAULT_PRICES).estimate.liters ?? 0);
      for (let i = 1; i < fuel.length; i++) expect(fuel[i]).toBeGreaterThanOrEqual(fuel[i - 1] * 0.98);
      expect(fuel[4]).toBeGreaterThanOrEqual(fuel[0]);
    }
  });
});

describe('corrupted vehicles never hang or produce NaN', () => {
  it('clamps a manual profile with a negative weight', () => {
    const p = buildManualProfile({
      year: 2015,
      make: 'Test',
      model: 'Bad',
      powertrain: 'gas',
      transmission: 'automatic',
      drivetrain: 'fwd',
      vehicleClass: 'compact',
      curbWeightLb: -2000,
      horsepower: 0,
    });
    expect(p.massKg).toBeGreaterThanOrEqual(400);
    for (const row of compareLevels(p)) {
      expect(Number.isFinite(row.expectedMpg.combined)).toBe(true);
      expect(Number.isFinite(row.costPer100Mi)).toBe(true);
    }
  });

  it('estimateStyle returns on a raw profile with negative mass (bounded loops)', () => {
    const t0 = Date.now();
    estimateStyle({ ...CIVIC_2020, massKg: -827 }, 50);
    estimateStyle({ ...MODEL3_2022, massKg: -827 }, 50);
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 10_000);
});

describe('route scoring is robust to outliers', () => {
  it('produces finite totals for zero-time candidates', () => {
    const zero = SAMPLE_ROUTE_RESPONSE.candidates.map((c) => ({ ...c, travelTimeS: 0, noTrafficTravelTimeS: 0 }));
    for (const s of scoreRoutes(zero, CIVIC_2020, style(50), DEFAULT_PRICES)) expect(Number.isFinite(s.totalScore)).toBe(true);
  });
});

describe('plan estimates are in real-world (window-sticker) terms for EPA-built profiles', async () => {
  const raw = (await import('./vehicleData/fixtures/epa-raw-samples.json')).default as unknown;
  const { mapEpaRecord } = await import('../../server/lib/fueleconomy');
  const { buildVehicleProfile } = await import('./vehicleProfile');
  const records = (Array.isArray(raw) ? raw : Object.values(raw as object)) as Array<Record<string, unknown>>;
  const cars = records
    .map((x) => (x.raw ?? x.record ?? x) as Parameters<typeof mapEpaRecord>[0])
    .filter((r) => /MX-5|Civic|Prius$|F150|Model 3|Camry LE/.test(String((r as { model?: string }).model)))
    .map((r) => buildVehicleProfile(mapEpaRecord(r)));

  it('found the sample cars', () => expect(cars.length).toBeGreaterThanOrEqual(6));

  it.each(cars.map((v) => [v.label, v] as const))('%s: typical driver near the sticker, coached plan beats it', (_l, v) => {
    const route = SAMPLE_ROUTE_RESPONSE.candidates[0];
    const plan = buildDrivePlan(route, v, style(0), DEFAULT_PRICES);
    const label = v.ratedCombinedMpg;
    expect(plan.baselineEstimate.mpg).toBeGreaterThan(label * 0.6);
    expect(plan.baselineEstimate.mpg).toBeLessThan(label * 1.15);
    expect(plan.estimate.mpg).toBeGreaterThan(plan.baselineEstimate.mpg);
    expect(plan.estimate.mpg).toBeLessThan(label * 1.5);
  });
});
