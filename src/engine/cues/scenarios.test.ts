import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import {
  makeSyntheticRoute,
  SAMPLE_ECO_ROUTE,
  SAMPLE_ROUTE_RESPONSE,
  SAMPLE_THRILLING_ROUTE,
} from '../../shared/fixtures/routes';
import {
  CIVIC_2020,
  FIXTURE_VEHICLES,
  MODEL3_2022,
  MX5_2020,
  PRIUS_2021,
} from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { Prices, SpeedProfilePoint } from '../../shared/types';
import { mphToMs } from '../../shared/units';
import { buildDrivePlan } from '../routePlan';
import { scoreRoutes } from '../routeScoring';
import { MIN_CUE_GAP_M } from './generate';

const PRICES: Prices = {
  gasUsdPerGal: 3.15,
  dieselUsdPerGal: 3.7,
  electricityUsdPerKwh: 0.17,
};

function straightAnchors(lengthM: number, start = { lat: 37.45, lng: -122.25 }) {
  return [start, destination(start, 90, lengthM)];
}

function nearestProfilePoint(profile: SpeedProfilePoint[], distanceM: number): SpeedProfilePoint {
  let best = profile[0];
  let bestDist = Math.abs(best.distanceM - distanceM);
  for (let i = 1; i < profile.length; i++) {
    const d = Math.abs(profile[i].distanceM - distanceM);
    if (d < bestDist) {
      best = profile[i];
      bestDist = d;
    }
  }
  return best;
}

function maxLimitForCue(profile: SpeedProfilePoint[], atDistanceM: number, endDistanceM?: number): number {
  if (endDistanceM === undefined || endDistanceM <= atDistanceM) {
    return nearestProfilePoint(profile, atDistanceM).limitMs ?? Infinity;
  }
  const inSpan = profile.filter((p) => p.distanceM >= atDistanceM - 25 && p.distanceM <= endDistanceM + 25);
  if (inSpan.length === 0) return nearestProfilePoint(profile, atDistanceM).limitMs ?? Infinity;
  return Math.max(...inSpan.map((p) => p.limitMs ?? Infinity));
}

describe('Drive-plan engine scenarios', () => {
  describe('A. Safety across vehicles, styles, and sample routes', () => {
    it('keeps every profile point and cue legal, finite, and properly bounded at start/end', () => {
      const exhilarations = [0, 50, 100];
      for (const vehicle of FIXTURE_VEHICLES) {
        for (const ex of exhilarations) {
          const style = withExhilaration(DEFAULT_STYLE, ex);
          for (const route of SAMPLE_ROUTE_RESPONSE.candidates) {
            const plan = buildDrivePlan(route, vehicle, style, PRICES);

            expect(plan.profile.length).toBeGreaterThan(2);
            expect(plan.profile[0].speedMs).toBe(0);
            const last = plan.profile[plan.profile.length - 1];
            expect(last.speedMs).toBe(0);
            expect(last.mode).toBe('stopped');

            for (const pt of plan.profile) {
              expect(pt.limitMs).toBeDefined();
              expect(pt.speedMs).toBeLessThanOrEqual((pt.limitMs ?? Infinity) + 0.05);
            }

            for (const cue of plan.cues) {
              expect(Number.isFinite(cue.lat)).toBe(true);
              expect(Number.isFinite(cue.lng)).toBe(true);
              expect(cue.title.trim().length).toBeGreaterThan(0);
              expect(cue.detail.trim().length).toBeGreaterThan(0);
              if (cue.targetSpeedMs !== undefined) {
                const maxLimit = maxLimitForCue(plan.profile, cue.atDistanceM, cue.endDistanceM);
                expect(cue.targetSpeedMs).toBeLessThanOrEqual(maxLimit + 0.05);
              }
            }
          }
        }
      }
    });
  });

  describe('B. Stop sign spacing', () => {
    const stopDistances = [400, 800, 1200, 1600, 2000, 2400, 2800, 3200, 3600];
    const urbanRoute = makeSyntheticRoute({
      id: 'scenario-b-stops',
      flavor: 'eco',
      label: 'Urban stop signs every 400 m',
      anchors: straightAnchors(4000),
      hills: [],
      baseElevationM: 15,
      speedLimitsMph: [{ untilM: 4000, mph: 35 }],
      roads: [{ untilM: 4000, kind: 'urban' }],
      traffic: [],
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head east on Oak St' },
        ...stopDistances.map((d, idx) => ({
          distanceM: d,
          type: idx % 2 === 0 ? ('turn-right' as const) : ('turn-left' as const),
          likelyStop: true,
          street: `Cross ${idx + 1} Ave`,
        })),
        { distanceM: 4000, type: 'arrive', likelyStop: true, instruction: 'Arrive at destination' },
      ],
      spacingM: 25,
    });

    it('stops at every likelyStop, generates coast/stop cues, dedupes cues, and beats baseline MPG for Civic', () => {
      const style = withExhilaration(DEFAULT_STYLE, 25);
      const plan = buildDrivePlan(urbanRoute, CIVIC_2020, style, PRICES);

      // Profile reaches speed 0 (< 0.5 m/s within 25 m) at every stop including arrival
      for (const stopD of [...stopDistances, urbanRoute.lengthM]) {
        const nearPoints = plan.profile.filter((p) => Math.abs(p.distanceM - stopD) <= 25);
        expect(nearPoints.length).toBeGreaterThan(0);
        expect(nearPoints.some((p) => p.speedMs < 0.5)).toBe(true);
      }

      // Each stop has a 'stop' cue
      const stopCues = plan.cues.filter((c) => c.kind === 'stop');
      for (const stopD of [...stopDistances, urbanRoute.lengthM]) {
        expect(stopCues.some((c) => Math.abs(c.atDistanceM - stopD) <= 30)).toBe(true);
      }

      // At least half the stops have a 'coast' cue ending before/at the stop
      const coastCues = plan.cues.filter((c) => c.kind === 'coast');
      const stopsWithCoastBefore = stopDistances.filter((stopD) =>
        coastCues.some((c) => c.atDistanceM < stopD && (c.endDistanceM ?? c.atDistanceM) >= stopD - 150 && (c.endDistanceM ?? c.atDistanceM) <= stopD + 30),
      );
      expect(stopsWithCoastBefore.length).toBeGreaterThanOrEqual(Math.ceil(stopDistances.length / 2));

      // De-duplication: no two non-stop, non-accelerate, non-info cues closer than MIN_CUE_GAP_M
      // (unless both are 'stop' or both are 'traffic')
      const filteredCues = plan.cues.filter(
        (c) => c.kind !== 'stop' && c.kind !== 'accelerate' && c.kind !== 'info',
      );
      for (let i = 1; i < filteredCues.length; i++) {
        const prev = filteredCues[i - 1];
        const curr = filteredCues[i];
        if (prev.kind === 'traffic' && curr.kind === 'traffic') continue;
        expect(curr.atDistanceM - prev.atDistanceM).toBeGreaterThanOrEqual(MIN_CUE_GAP_M - 1e-6);
      }

      expect(plan.estimate.mpg).toBeGreaterThan(plan.baselineEstimate.mpg);
    });
  });

  describe('C. Long descent', () => {
    const descentRoute = makeSyntheticRoute({
      id: 'scenario-c-descent',
      flavor: 'eco',
      label: '6 km rural descent + 6 km flat run-out',
      anchors: straightAnchors(12000),
      hills: [{ atM: 0, widthM: 12000, heightM: 200 }],
      baseElevationM: 400,
      speedLimitsMph: [{ untilM: 12000, mph: 55 }],
      roads: [{ untilM: 12000, kind: 'rural' }],
      traffic: [],
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Start downhill' },
        { distanceM: 12000, type: 'arrive', likelyStop: true, instruction: 'Arrive after run-out' },
      ],
      spacingM: 25,
    });

    it('detects hill-descent, uses coasting without exceeding limit, and saves energy for Model 3 and Prius', () => {
      // Sanity check synthetic elevation falls from ~600 to ~400 over the first 6 km, then stays flat
      expect(descentRoute.points[0].elevationM).toBeCloseTo(600, 0);
      const midIdx = descentRoute.points.findIndex((p) => p.distanceM >= 6000);
      expect(descentRoute.points[midIdx].elevationM).toBeCloseTo(400, 0);
      expect(descentRoute.points[descentRoute.points.length - 1].elevationM).toBeCloseTo(400, 0);

      const style = withExhilaration(DEFAULT_STYLE, 25);
      const model3Plan = buildDrivePlan(descentRoute, MODEL3_2022, style, PRICES);
      const priusPlan = buildDrivePlan(descentRoute, PRIUS_2021, style, PRICES);

      for (const plan of [model3Plan, priusPlan]) {
        const descentCue = plan.cues.find((c) => c.kind === 'hill-descent');
        expect(descentCue).toBeDefined();

        const startM = descentCue!.atDistanceM;
        const endM = descentCue!.endDistanceM ?? descentRoute.lengthM;
        const descentPoints = plan.profile.filter((p) => p.distanceM >= startM && p.distanceM <= endM);
        expect(descentPoints.some((p) => p.mode === 'coast')).toBe(true);

        for (const pt of plan.profile) {
          expect(pt.speedMs).toBeLessThanOrEqual((pt.limitMs ?? Infinity) + 0.05);
        }
      }

      expect(model3Plan.estimate.kWh).toBeDefined();
      expect(model3Plan.baselineEstimate.kWh).toBeDefined();
      expect(model3Plan.estimate.kWh!).toBeLessThan(model3Plan.baselineEstimate.kWh!);

      expect(priusPlan.estimate.liters).toBeDefined();
      expect(priusPlan.baselineEstimate.liters).toBeDefined();
      expect(priusPlan.estimate.liters!).toBeLessThan(priusPlan.baselineEstimate.liters!);
    });
  });

  describe('D. Traffic jam', () => {
    const baseMotorway = makeSyntheticRoute({
      id: 'scenario-d-motorway-clear',
      flavor: 'fastest',
      label: '10 km motorway clear',
      anchors: straightAnchors(10000),
      hills: [],
      baseElevationM: 20,
      speedLimitsMph: [{ untilM: 10000, mph: 65 }],
      roads: [{ untilM: 10000, kind: 'motorway' }],
      traffic: [],
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Enter motorway' },
        { distanceM: 10000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
      spacingM: 25,
    });

    const jammedMotorway = makeSyntheticRoute({
      id: 'scenario-d-motorway-jam',
      flavor: 'fastest',
      label: '10 km motorway with jam',
      anchors: straightAnchors(10000),
      hills: [],
      baseElevationM: 20,
      speedLimitsMph: [{ untilM: 10000, mph: 65 }],
      roads: [{ untilM: 10000, kind: 'motorway' }],
      traffic: [
        {
          startDistanceM: 4000,
          endDistanceM: 6500,
          delaySeconds: 600,
          severity: 'stationary',
          averageSpeedMs: mphToMs(8),
          description: 'Stop-and-go near Foo Rd',
        },
      ],
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Enter motorway' },
        { distanceM: 10000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
      spacingM: 25,
    });

    it('lifts off early, holds steady crawl through jam, beats baseline fuel, and lowers route score', () => {
      const style = withExhilaration(DEFAULT_STYLE, 25);
      const plan = buildDrivePlan(jammedMotorway, CIVIC_2020, style, PRICES);

      const trafficCue = plan.cues.find((c) => c.kind === 'traffic');
      expect(trafficCue).toBeDefined();
      expect(trafficCue!.title).toContain('Foo Rd');
      expect(trafficCue!.atDistanceM).toBeLessThan(4000);
      expect(trafficCue!.detail).toMatch(/min/i);

      const jamPoints = plan.profile.filter((p) => p.distanceM >= 4100 && p.distanceM <= 6400);
      expect(jamPoints.length).toBeGreaterThan(0);
      const targetJamMs = mphToMs(8);
      for (const pt of jamPoints) {
        expect(pt.speedMs).toBeGreaterThan(0);
        expect(Math.abs(pt.speedMs - targetJamMs)).toBeLessThan(0.6);
      }

      expect(plan.baselineEstimate.liters).toBeDefined();
      expect(plan.estimate.liters).toBeDefined();
      expect(plan.baselineEstimate.liters!).toBeGreaterThan(plan.estimate.liters!);

      const scored = scoreRoutes([baseMotorway, jammedMotorway], CIVIC_2020, style, PRICES);
      const clearScored = scored.find((s) => s.route.id === baseMotorway.id)!;
      const jamScored = scored.find((s) => s.route.id === jammedMotorway.id)!;
      expect(jamScored.totalScore).toBeLessThan(clearScored.totalScore);
    });
  });

  describe('E. Motorway merge', () => {
    const mergeRoute = makeSyntheticRoute({
      id: 'scenario-e-merge',
      flavor: 'eco',
      label: 'Urban to I-280 N merge',
      anchors: straightAnchors(10000),
      hills: [],
      baseElevationM: 30,
      speedLimitsMph: [
        { untilM: 2000, mph: 35 },
        { untilM: 10000, mph: 65 },
      ],
      roads: [
        { untilM: 2000, kind: 'urban' },
        { untilM: 10000, kind: 'motorway' },
      ],
      traffic: [],
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Start on city street' },
        { distanceM: 2000, type: 'merge', likelyStop: false, street: 'I-280 N' },
        { distanceM: 10000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
      spacingM: 25,
    });

    it('merges briskly to >= 55 mph even at exhilaration 0 with an accelerate Merge cue', () => {
      const style0 = withExhilaration(DEFAULT_STYLE, 0);
      const plan = buildDrivePlan(mergeRoute, CIVIC_2020, style0, PRICES);

      const postMerge = plan.profile.filter((p) => p.distanceM >= 2000 && p.distanceM <= 2900);
      expect(postMerge.length).toBeGreaterThan(0);
      const maxMergeSpeedMs = Math.max(...postMerge.map((p) => p.speedMs));
      expect(maxMergeSpeedMs).toBeGreaterThanOrEqual(mphToMs(55) - 0.05);

      const mergeCue = plan.cues.find(
        (c) => c.kind === 'accelerate' && Math.abs(c.atDistanceM - 2000) <= 300 && c.title.includes('Merge'),
      );
      expect(mergeCue).toBeDefined();
    });

    it('produces a fun merge cue for MX-5 at exhilaration 100', () => {
      const style100 = withExhilaration(DEFAULT_STYLE, 100);
      const plan = buildDrivePlan(mergeRoute, MX5_2020, style100, PRICES);

      const funMergeCue = plan.cues.find(
        (c) => c.kind === 'fun' && Math.abs(c.atDistanceM - 2000) <= 300 && /merge/i.test(c.title),
      );
      expect(funMergeCue).toBeDefined();
    });
  });

  describe('F. EV vs ICE vs Hybrid on SAMPLE_ECO_ROUTE', () => {
    it('differentiates fuel fields, MPGe, coasting advice, and energy cost', () => {
      const style25 = withExhilaration(DEFAULT_STYLE, 25);
      const evPlan = buildDrivePlan(SAMPLE_ECO_ROUTE, MODEL3_2022, style25, PRICES);
      const icePlan = buildDrivePlan(SAMPLE_ECO_ROUTE, CIVIC_2020, style25, PRICES);
      const hybridPlan = buildDrivePlan(SAMPLE_ECO_ROUTE, PRIUS_2021, style25, PRICES);

      expect(evPlan.estimate.kWh).toBeDefined();
      expect(evPlan.estimate.liters).toBeUndefined();
      expect(evPlan.estimate.mpg).toBeGreaterThan(100);
      expect(Math.abs(evPlan.estimate.costUsd - evPlan.estimate.kWh! * 0.17)).toBeLessThanOrEqual(0.02);

      const evCoastCues = evPlan.cues.filter((c) => c.kind === 'coast');
      expect(evCoastCues.length).toBeGreaterThan(0);
      for (const c of evCoastCues) {
        expect(`${c.title} ${c.detail}`.toLowerCase()).toMatch(/zero power|zero-power|glide/);
      }

      const iceCoastCues = icePlan.cues.filter((c) => c.kind === 'coast');
      expect(iceCoastCues.length).toBeGreaterThan(0);
      for (const c of iceCoastCues) {
        expect(`${c.title} ${c.detail}`.toLowerCase()).toContain('fuel cut-off');
      }

      const hybridCoastCues = hybridPlan.cues.filter((c) => c.kind === 'coast');
      expect(hybridCoastCues.length).toBeGreaterThan(0);
      for (const c of hybridCoastCues) {
        expect(`${c.title} ${c.detail}`.toLowerCase()).toContain('regen');
      }
    });
  });

  describe('G. Style monotonicity and fun cues', () => {
    it('increases fuel use and reduces travel time as exhilaration increases from 0 to 100', () => {
      const p0 = buildDrivePlan(SAMPLE_ECO_ROUTE, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 0), PRICES);
      const p50 = buildDrivePlan(SAMPLE_ECO_ROUTE, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 50), PRICES);
      const p100 = buildDrivePlan(SAMPLE_ECO_ROUTE, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 100), PRICES);

      expect(p0.estimate.liters).toBeDefined();
      expect(p50.estimate.liters).toBeDefined();
      expect(p100.estimate.liters).toBeDefined();

      expect(p0.estimate.liters!).toBeLessThanOrEqual(p50.estimate.liters! * 1.01);
      expect(p50.estimate.liters!).toBeLessThanOrEqual(p100.estimate.liters! * 1.01);
      expect(p0.travelTimeS).toBeGreaterThanOrEqual(p100.travelTimeS);

      expect(p0.cues.filter((c) => c.kind === 'fun')).toHaveLength(0);

      const thrill0 = buildDrivePlan(SAMPLE_THRILLING_ROUTE, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 0), PRICES);
      expect(thrill0.cues.filter((c) => c.kind === 'fun')).toHaveLength(0);

      const thrill100 = buildDrivePlan(SAMPLE_THRILLING_ROUTE, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 100), PRICES);
      expect(thrill100.cues.filter((c) => c.kind === 'fun').length).toBeGreaterThanOrEqual(1);
    });
  });
});
