import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import {
  makeSyntheticRoute,
  SAMPLE_ECO_ROUTE,
  SAMPLE_FASTEST_ROUTE,
  SAMPLE_ROUTE_RESPONSE,
} from '../../shared/fixtures/routes';
import {
  CIVIC_2020,
  F150_2019,
  FIXTURE_VEHICLES,
  MODEL3_2022,
  PRIUS_2021,
} from '../../shared/fixtures/vehicles';
import {
  DEFAULT_SIGNAL_SETTINGS,
  isLight,
  signalKey,
  STOP_DWELL_S,
  stopChance,
  stopWaitS,
  YIELD_STOP_CHANCE,
} from '../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type {
  DrivePlan,
  EpaVehicleRecord,
  Prices,
  RouteCandidate,
  SignalSettings,
  TrafficControl,
  VehicleProfile,
} from '../../shared/types';
import { litersToGallons, mphToMs } from '../../shared/units';
import { getPhysicsModel, stoppedFuel } from '../physics';
import { analyzeRoute, buildDrivePlan, routeFeatures } from '../routePlan';
import { scoreRoutes } from '../routeScoring';
import { buildVehicleProfile } from '../vehicleProfile';
import { ANTICIPATION_DISCOUNT } from './controls';
import { isElectric, modelUnitsToRealWorld, realWorldFactor, round } from './estimate';
import { CONTROL_MERGE_RADIUS_M } from './features';
import { planConfig, planSpeeds } from './profile';
import { gridIndex } from './sampling';

const PRICES: Prices = {
  gasUsdPerGal: 3.5,
  dieselUsdPerGal: 4.0,
  electricityUsdPerKwh: 0.18,
};

const ECO_STYLE = withExhilaration(DEFAULT_STYLE, 25);

function straightAnchors(lengthM: number, start = { lat: 37.44, lng: -122.14 }) {
  return [start, destination(start, 90, lengthM)];
}

function makeStraightRoute(opts: {
  id: string;
  lengthM?: number;
  mph?: number;
  roadKind?: 'urban' | 'rural' | 'motorway';
  controls?: Array<{ atM: number; kind: TrafficControl['kind']; crossStreet?: string }>;
  maneuvers?: Array<{
    distanceM: number;
    type: RouteCandidate['maneuvers'][number]['type'];
    likelyStop: boolean;
    street?: string;
    instruction?: string;
  }>;
  speedLimitsMph?: Array<{ untilM: number; mph: number }>;
}): RouteCandidate {
  const lengthM = opts.lengthM ?? 5000;
  const mph = opts.mph ?? 35;
  return makeSyntheticRoute({
    id: opts.id,
    flavor: 'eco',
    label: `Synthetic ${opts.id}`,
    anchors: straightAnchors(lengthM),
    hills: [],
    baseElevationM: 20,
    speedLimitsMph: opts.speedLimitsMph ?? [{ untilM: lengthM, mph }],
    roads: [{ untilM: lengthM, kind: opts.roadKind ?? 'urban' }],
    traffic: [],
    maneuvers: opts.maneuvers ?? [
      { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head east on Main St' },
      { distanceM: lengthM, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
    ],
    spacingM: 25,
    controls: opts.controls,
  });
}

function fuelQty(vehicle: VehicleProfile, plan: DrivePlan): number {
  return isElectric(vehicle) ? plan.estimate.kWh! : plan.estimate.liters!;
}

function sigSettings(redChance: number, overrides: Record<string, number> = {}, pedestrianRedChance = 0.15): SignalSettings {
  return { redChance, pedestrianRedChance, overrides, redWaitS: 30, waitOverrides: {}, smartDefaults: true };
}

function assertPlanFiniteAndNonNegative(plan: DrivePlan, vehicle: VehicleProfile) {
  expect(Number.isFinite(plan.travelTimeS)).toBe(true);
  expect(plan.travelTimeS).toBeGreaterThanOrEqual(0);
  for (const est of [plan.estimate, plan.baselineEstimate]) {
    expect(Number.isFinite(est.mpg)).toBe(true);
    expect(est.mpg).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(est.costUsd)).toBe(true);
    expect(est.costUsd).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(est.co2Kg)).toBe(true);
    expect(est.co2Kg).toBeGreaterThanOrEqual(0);
    const q = isElectric(vehicle) ? est.kWh : est.liters;
    if (q !== undefined) {
      expect(Number.isFinite(q)).toBe(true);
      expect(q).toBeGreaterThanOrEqual(0);
    }
  }
  for (const pt of plan.profile) {
    expect(Number.isFinite(pt.distanceM)).toBe(true);
    expect(pt.distanceM).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(pt.speedMs)).toBe(true);
    expect(pt.speedMs).toBeGreaterThanOrEqual(0);
  }
  for (const c of plan.cues) {
    expect(Number.isFinite(c.atDistanceM)).toBe(true);
    expect(c.atDistanceM).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(c.lat)).toBe(true);
    expect(Number.isFinite(c.lng)).toBe(true);
    if (c.savedFuel !== undefined) {
      expect(Number.isFinite(c.savedFuel)).toBe(true);
      expect(c.savedFuel).toBeGreaterThanOrEqual(0);
    }
  }
  if (plan.controls) {
    expect(Number.isFinite(plan.controls.signals)).toBe(true);
    expect(plan.controls.signals).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(plan.controls.stopSigns)).toBe(true);
    expect(plan.controls.stopSigns).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(plan.controls.yields)).toBe(true);
    expect(plan.controls.yields).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(plan.controls.pedestrianSignals)).toBe(true);
    expect(plan.controls.pedestrianSignals).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(plan.controls.expectedRedLights)).toBe(true);
    expect(plan.controls.expectedRedLights).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(plan.controls.expectedFuel)).toBe(true);
    expect(plan.controls.expectedFuel).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(plan.controls.expectedTimeS)).toBe(true);
    expect(plan.controls.expectedTimeS).toBeGreaterThanOrEqual(0);
  }
}

describe('traffic controls & probabilistic signal model', () => {
  describe('1. redChance sensitivity (0 -> 0.4 -> 1)', () => {
    const straightWithSignals = makeStraightRoute({
      id: 'straight-signals-sensitivity',
      lengthM: 5000,
      mph: 35,
      controls: [
        { atM: 1000, kind: 'signal', crossStreet: '1st Ave' },
        { atM: 2000, kind: 'signal', crossStreet: '2nd Ave' },
        { atM: 3000, kind: 'signal', crossStreet: '3rd Ave' },
        { atM: 4000, kind: 'signal', crossStreet: '4th Ave' },
      ],
    });

    const vehicles = [
      { name: 'gas (CIVIC_2020)', vehicle: CIVIC_2020 },
      { name: 'start-stop gas (F150_2019)', vehicle: F150_2019 },
      { name: 'hybrid (PRIUS_2021)', vehicle: PRIUS_2021 },
      { name: 'EV (MODEL3_2022)', vehicle: MODEL3_2022 },
    ] as const;

    for (const { name, vehicle } of vehicles) {
      it(`strictly increases fuel and travelTimeS and lowers MPG for ${name} on SAMPLE_ECO_ROUTE and straight synthetic route`, () => {
        for (const route of [SAMPLE_ECO_ROUTE, straightWithSignals]) {
          const p0 = buildDrivePlan(route, vehicle, ECO_STYLE, PRICES, sigSettings(0));
          const p04 = buildDrivePlan(route, vehicle, ECO_STYLE, PRICES, sigSettings(0.4));
          const p1 = buildDrivePlan(route, vehicle, ECO_STYLE, PRICES, sigSettings(1));

          expect(fuelQty(vehicle, p04)).toBeGreaterThan(fuelQty(vehicle, p0));
          expect(fuelQty(vehicle, p1)).toBeGreaterThan(fuelQty(vehicle, p04));

          expect(p04.travelTimeS).toBeGreaterThan(p0.travelTimeS);
          expect(p1.travelTimeS).toBeGreaterThan(p04.travelTimeS);

          expect(p04.estimate.mpg).toBeLessThan(p0.estimate.mpg);
          expect(p1.estimate.mpg).toBeLessThan(p04.estimate.mpg);
        }
      });
    }
  });

  describe('2. per-light override', () => {
    it('changes only the overridden light cue and updates fuel, time, and expectedRedLights', () => {
      const route = makeStraightRoute({
        id: 'override-route',
        lengthM: 5000,
        mph: 35,
        controls: [
          { atM: 1000, kind: 'signal', crossStreet: 'Oak St' },
          { atM: 2500, kind: 'signal', crossStreet: 'Pine St' },
          { atM: 4000, kind: 'signal', crossStreet: 'Cedar St' },
        ],
      });

      const target = route.trafficControls![1];
      const targetKey = signalKey(target);
      const otherKeys = [signalKey(route.trafficControls![0]), signalKey(route.trafficControls![2])];

      const baseSignals = sigSettings(0.4, {});
      const highOverride = sigSettings(0.4, { [targetKey]: 0.9 });
      const zeroOverride = sigSettings(0.4, { [targetKey]: 0 });

      const basePlan = buildDrivePlan(route, CIVIC_2020, ECO_STYLE, PRICES, baseSignals);
      const highPlan = buildDrivePlan(route, CIVIC_2020, ECO_STYLE, PRICES, highOverride);
      const zeroPlan = buildDrivePlan(route, CIVIC_2020, ECO_STYLE, PRICES, zeroOverride);

      expect(highPlan.estimate.liters!).toBeGreaterThan(basePlan.estimate.liters!);
      expect(basePlan.estimate.liters!).toBeGreaterThan(zeroPlan.estimate.liters!);

      expect(highPlan.travelTimeS).toBeGreaterThan(basePlan.travelTimeS);
      expect(basePlan.travelTimeS).toBeGreaterThan(zeroPlan.travelTimeS);

      expect(basePlan.controls!.expectedRedLights).toBeCloseTo(1.2, 2);
      expect(highPlan.controls!.expectedRedLights).toBeCloseTo(1.7, 2);
      expect(zeroPlan.controls!.expectedRedLights).toBeCloseTo(0.8, 2);

      const cueByKey = (plan: DrivePlan, key: string) => plan.cues.find((c) => c.controlKey === key)!;
      expect(cueByKey(basePlan, targetKey).detail).toContain('40%');
      expect(cueByKey(highPlan, targetKey).title).toContain('90%');
      expect(cueByKey(zeroPlan, targetKey).title).toMatch(/usually green/i);
      expect(cueByKey(highPlan, targetKey).title).not.toBe(cueByKey(basePlan, targetKey).title);

      for (const ok of otherKeys) {
        expect(cueByKey(highPlan, ok).title).toBe(cueByKey(basePlan, ok).title);
        expect(cueByKey(highPlan, ok).detail).toBe(cueByKey(basePlan, ok).detail);
        expect(cueByKey(zeroPlan, ok).title).toBe(cueByKey(basePlan, ok).title);
      }
    });
  });

  describe('3. cross-check p=1 signal vs deterministic stop with dwellS = STOP_DWELL_S.signal', () => {
    it('matches fuel and time cost within 5% on a straight flat road', () => {
      const noControlRoute = makeStraightRoute({ id: 'flat-no-ctrl', lengthM: 4000, mph: 35, controls: [] });
      const signalRoute = makeStraightRoute({
        id: 'flat-one-signal',
        lengthM: 4000,
        mph: 35,
        controls: [{ atM: 2000, kind: 'signal', crossStreet: 'Mid St' }],
      });

      const alwaysRed = sigSettings(1, {}, 0);
      const aNoCtrl = analyzeRoute(noControlRoute, CIVIC_2020, ECO_STYLE, alwaysRed);
      const aSignal = analyzeRoute(signalRoute, CIVIC_2020, ECO_STYLE, alwaysRed);

      const model = getPhysicsModel(CIVIC_2020);
      const cfg = planConfig(ECO_STYLE, model);
      const features = routeFeatures(noControlRoute);
      const stopIdx = gridIndex(features.grid, 2000);
      const certainStopInputs = {
        ...features.inputs,
        stops: [
          {
            idx: stopIdx,
            distanceM: features.grid.dist[stopIdx],
            maneuver: { distanceM: 2000, type: 'straight' as const, likelyStop: true, instruction: 'Stop at light' },
            dwellS: STOP_DWELL_S.signal,
            arrival: false,
          },
          ...features.inputs.stops,
        ].sort((a, b) => a.idx - b.idx),
      };

      const detNoStop = planSpeeds(features.inputs, model, cfg);
      const detCertainStop = planSpeeds(certainStopInputs, model, cfg);

      const detStopFuelDelta = detCertainStop.totalFuel - detNoStop.totalFuel;
      const detStopTimeDelta = detCertainStop.totalTimeS - detNoStop.totalTimeS;

      const sigFuelDelta = aSignal.planFuel - aNoCtrl.planFuel;
      const sigTimeDelta = aSignal.probPlanTimeS;

      expect(detStopFuelDelta).toBeGreaterThan(0);
      expect(detStopTimeDelta).toBeGreaterThan(STOP_DWELL_S.signal);

      expect(Math.abs(sigFuelDelta - detStopFuelDelta) / detStopFuelDelta).toBeLessThan(0.05);
      expect(Math.abs(sigTimeDelta - detStopTimeDelta) / detStopTimeDelta).toBeLessThan(0.05);
      expect(Math.abs(aSignal.controls!.expectedFuel - modelUnitsToRealWorld(CIVIC_2020, detStopFuelDelta)) / detStopFuelDelta).toBeLessThan(0.05);
      expect(Math.abs(aSignal.controls!.expectedTimeS - detStopTimeDelta) / detStopTimeDelta).toBeLessThan(0.05);
    });
  });

  describe('4. no double counting', () => {
    it('planFuel equals deterministic plan.totalFuel plus expected fuel of probabilistic controls not drawn as stops', () => {
      const mixedRoute = makeStraightRoute({
        id: 'mixed-no-double-count',
        lengthM: 6000,
        mph: 35,
        controls: [
          { atM: 1000, kind: 'stop-sign', crossStreet: 'Elm St' },
          { atM: 2000, kind: 'signal', crossStreet: 'Oak St' },
          { atM: 3000, kind: 'all-way-stop', crossStreet: 'Maple St' },
          { atM: 4000, kind: 'yield', crossStreet: 'Birch St' },
          { atM: 5000, kind: 'pedestrian-signal', crossStreet: 'School Xing' },
        ],
      });

      const signals = sigSettings(0.5, {}, 0.25);
      for (const route of [SAMPLE_ECO_ROUTE, mixedRoute]) {
        const a = analyzeRoute(route, CIVIC_2020, ECO_STYLE, signals);
        const model = getPhysicsModel(CIVIC_2020);
        const detPlan = planSpeeds(a.features.inputs, model, planConfig(ECO_STYLE, model));

        expect(a.plan.totalFuel).toBeCloseTo(detPlan.totalFuel, 10);
        expect(a.plan.totalTimeS).toBeCloseTo(detPlan.totalTimeS, 10);

        const drawnStopDeltas = a.controlDeltas.filter((d) => d.drawnAsStop);
        const probDeltas = a.controlDeltas.filter((d) => !d.drawnAsStop);
        expect(drawnStopDeltas.length).toBeGreaterThan(0);
        expect(probDeltas.length).toBeGreaterThan(0);

        // Expected cost per intersection = chance × anticipation × (maneuver − chance the previous close light also
        // stopped the car × the overlap of the two stops + wait × idle rate).
        const idleRate = stoppedFuel(model, 1);
        let expectedProbFuel = 0;
        let expectedProbTime = 0;
        for (const d of probDeltas) {
          const p = stopChance(d.control, signals);
          const anticipation = 1 - ANTICIPATION_DISCOUNT * a.plan.config.coastPreference * (1 - p);
          const wait = d.site.inJam ? 0 : stopWaitS(d.control, signals);
          const pPrev = d.prevSite ? stopChance(d.prevSite.control, signals) : 0;
          const man = (c: number, o = 0) => Math.max(0, Math.max(0, c) - pPrev * o);
          expectedProbFuel += p * anticipation * (man(d.planFuel, d.planPairFuel) + wait * idleRate);
          expectedProbTime += p * anticipation * (man(d.planTimeS, d.planPairTimeS) + wait);
        }

        expect(a.planFuel).toBeCloseTo(a.plan.totalFuel + expectedProbFuel, 10);
        expect(a.probPlanTimeS).toBeCloseTo(expectedProbTime, 10);

        // ETA = provider time shifted by (plan at the user's settings − at-limit reference at the defaults).
        expect(a.planTimeS).toBeCloseTo(a.plan.totalTimeS + expectedProbTime, 10);
        const providerTime = route.travelTimeS > 0 ? route.travelTimeS : a.etaRefTimeS!;
        expect(a.travelTimeS).toBe(Math.round(Math.max(a.planTimeS * 0.6, providerTime + (a.planTimeS - a.etaRefTimeS!))));
      }

      // Stop-signs-only route must add zero probabilistic fuel/time on top of plan.totalFuel/totalTimeS.
      const stopOnlyRoute = makeStraightRoute({
        id: 'stop-only',
        lengthM: 3000,
        mph: 35,
        controls: [
          { atM: 1000, kind: 'stop-sign' },
          { atM: 2000, kind: 'all-way-stop' },
        ],
      });
      const aStopOnly = analyzeRoute(stopOnlyRoute, CIVIC_2020, ECO_STYLE, signals);
      expect(aStopOnly.controlDeltas.every((d) => d.drawnAsStop)).toBe(true);
      expect(aStopOnly.planFuel).toBe(aStopOnly.plan.totalFuel);
      expect(aStopOnly.probPlanTimeS).toBe(0);
    });
  });

  describe('5. stop signs, all-way stops, and maneuver merging', () => {
    it('adds fuel and time vs trafficControls: [], produces speedMs === 0 and exact dwell in plan and baseline', () => {
      const emptyRoute = makeStraightRoute({ id: 'no-stops', lengthM: 4000, mph: 35, controls: [] });
      const stopRoute = makeStraightRoute({
        id: 'with-stops',
        lengthM: 4000,
        mph: 35,
        controls: [
          { atM: 1200, kind: 'stop-sign', crossStreet: 'Alpha St' },
          { atM: 2600, kind: 'all-way-stop', crossStreet: 'Beta St' },
        ],
      });

      const emptyPlan = buildDrivePlan(emptyRoute, CIVIC_2020, ECO_STYLE, PRICES);
      const stopPlan = buildDrivePlan(stopRoute, CIVIC_2020, ECO_STYLE, PRICES);

      expect(stopPlan.estimate.liters!).toBeGreaterThan(emptyPlan.estimate.liters!);
      expect(stopPlan.travelTimeS).toBeGreaterThan(emptyPlan.travelTimeS);

      const a = analyzeRoute(stopRoute, CIVIC_2020, ECO_STYLE);
      const idx1 = gridIndex(a.features.grid, 1200);
      const idx2 = gridIndex(a.features.grid, 2600);

      expect(stopPlan.profile[idx1].speedMs).toBe(0);
      expect(stopPlan.profile[idx2].speedMs).toBe(0);

      expect(a.plan.dwell[idx1]).toBe(STOP_DWELL_S['stop-sign']);
      expect(a.base.dwell[idx1]).toBe(STOP_DWELL_S['stop-sign']);
      expect(a.plan.dwell[idx2]).toBe(STOP_DWELL_S['all-way-stop']);
      expect(a.base.dwell[idx2]).toBe(STOP_DWELL_S['all-way-stop']);
    });

    it('merges a stop-sign or all-way-stop within 40 m of a likelyStop maneuver into ONE PlannedStop with control dwell (3s/5s)', () => {
      const mergedRoute = makeStraightRoute({
        id: 'merge-stop-sign',
        lengthM: 4000,
        mph: 35,
        maneuvers: [
          { distanceM: 0, type: 'depart', likelyStop: false },
          { distanceM: 1200, type: 'turn-right', likelyStop: true, street: 'Oak Ave' },
          { distanceM: 2600, type: 'turn-left', likelyStop: true, street: 'Pine Ave' },
          { distanceM: 4000, type: 'arrive', likelyStop: true },
        ],
        controls: [
          { atM: 1200 + (CONTROL_MERGE_RADIUS_M - 10), kind: 'stop-sign', crossStreet: 'Oak Ave' },
          { atM: 2600 - (CONTROL_MERGE_RADIUS_M - 15), kind: 'all-way-stop', crossStreet: 'Pine Ave' },
        ],
      });

      const features = routeFeatures(mergedRoute);
      const nonArrivalStops = features.stops.filter((s) => !s.arrival);

      expect(nonArrivalStops).toHaveLength(2);
      expect(nonArrivalStops[0].control?.kind).toBe('stop-sign');
      expect(nonArrivalStops[0].dwellS).toBe(STOP_DWELL_S['stop-sign']);
      expect(nonArrivalStops[0].dwellS).toBe(3);

      expect(nonArrivalStops[1].control?.kind).toBe('all-way-stop');
      expect(nonArrivalStops[1].dwellS).toBe(STOP_DWELL_S['all-way-stop']);
      expect(nonArrivalStops[1].dwellS).toBe(5);
    });

    it('turns a likelyStop turn maneuver at a traffic light (within 40 m) into a SlowPoint + probabilistic signal', () => {
      const turnAtLight = makeStraightRoute({
        id: 'turn-at-signal',
        lengthM: 4000,
        mph: 35,
        maneuvers: [
          { distanceM: 0, type: 'depart', likelyStop: false },
          { distanceM: 1500, type: 'turn-right', likelyStop: true, street: 'Market St' },
          { distanceM: 4000, type: 'arrive', likelyStop: true },
        ],
        controls: [{ atM: 1520, kind: 'signal', crossStreet: 'Market St' }],
      });

      const features = routeFeatures(turnAtLight);
      const nonArrivalStops = features.stops.filter((s) => !s.arrival);
      expect(nonArrivalStops).toHaveLength(0);
      expect(features.slows.some((s) => s.maneuver.street === 'Market St')).toBe(true);

      const a0 = analyzeRoute(turnAtLight, CIVIC_2020, ECO_STYLE, sigSettings(0));
      const a1 = analyzeRoute(turnAtLight, CIVIC_2020, ECO_STYLE, sigSettings(1));
      expect(a0.controlDeltas).toHaveLength(1);
      expect(a0.controlDeltas[0].drawnAsStop).toBe(false);
      expect(a1.planFuel).toBeGreaterThan(a0.planFuel);
      expect(a1.travelTimeS).toBeGreaterThan(a0.travelTimeS);
    });

    it('treats a likelyStop turn at a yield as a SlowPoint + probabilistic yield, and avoids double-counting co-located controls', () => {
      const turnAtYield = makeStraightRoute({
        id: 'turn-at-yield',
        lengthM: 4000,
        mph: 35,
        maneuvers: [
          { distanceM: 0, type: 'depart', likelyStop: false },
          { distanceM: 1500, type: 'turn-right', likelyStop: true, street: 'Ramp Rd' },
          { distanceM: 4000, type: 'arrive', likelyStop: true },
        ],
        controls: [{ atM: 1510, kind: 'yield', crossStreet: 'Ramp Rd' }],
      });
      const yFeatures = routeFeatures(turnAtYield);
      expect(yFeatures.stops.filter((s) => !s.arrival)).toHaveLength(0);
      expect(yFeatures.slows.some((s) => s.maneuver.street === 'Ramp Rd')).toBe(true);
      const yPlan = buildDrivePlan(turnAtYield, CIVIC_2020, ECO_STYLE, PRICES);
      expect(yPlan.cues.some((c) => c.control === 'yield')).toBe(true);

      // Co-located stop-sign + pedestrian-signal within 40 m must not double-count the stop-sign delta.
      const onlyStop = makeStraightRoute({
        id: 'only-stop-40',
        lengthM: 4000,
        mph: 35,
        controls: [{ atM: 1500, kind: 'stop-sign', crossStreet: 'Oak St' }],
      });
      const stopPlusPed = makeStraightRoute({
        id: 'stop-plus-ped-40',
        lengthM: 4000,
        mph: 35,
        controls: [
          { atM: 1500, kind: 'stop-sign', crossStreet: 'Oak St' },
          { atM: 1520, kind: 'pedestrian-signal', crossStreet: 'Oak Crosswalk' },
        ],
      });
      const aOnly = analyzeRoute(onlyStop, CIVIC_2020, ECO_STYLE);
      const aBoth = analyzeRoute(stopPlusPed, CIVIC_2020, ECO_STYLE);
      expect(aBoth.controlDeltas.filter((d) => d.drawnAsStop)).toHaveLength(1);
      expect(aBoth.controls!.expectedFuel).toBeCloseTo(aOnly.controls!.expectedFuel, 4);
    });
  });

  describe('6. DrivePlan.controls', () => {
    it('is undefined when route.trafficControls is undefined and preserves legacy likelyStop heuristic', () => {
      const legacyTurnRoute = makeStraightRoute({
        id: 'legacy-undef',
        lengthM: 3000,
        mph: 35,
        maneuvers: [
          { distanceM: 0, type: 'depart', likelyStop: false },
          { distanceM: 1500, type: 'turn-left', likelyStop: true, street: 'Legacy Rd' },
          { distanceM: 3000, type: 'arrive', likelyStop: true },
        ],
      });
      expect(legacyTurnRoute.trafficControls).toBeUndefined();
      expect(SAMPLE_FASTEST_ROUTE.trafficControls).toBeUndefined();

      const planFastest = buildDrivePlan(SAMPLE_FASTEST_ROUTE, CIVIC_2020, ECO_STYLE, PRICES);
      expect(planFastest.controls).toBeUndefined();

      const planLegacy = buildDrivePlan(legacyTurnRoute, CIVIC_2020, ECO_STYLE, PRICES);
      expect(planLegacy.controls).toBeUndefined();

      const legacyStops = routeFeatures(legacyTurnRoute).stops.filter((s) => !s.arrival);
      expect(legacyStops).toHaveLength(1);
      expect(legacyStops[0].dwellS).toBe(15);
    });

    it('reports zeroed counts and costs when route.trafficControls is []', () => {
      const emptyControlsRoute = makeStraightRoute({ id: 'empty-ctrls', lengthM: 3000, mph: 35, controls: [] });
      const plan = buildDrivePlan(emptyControlsRoute, CIVIC_2020, ECO_STYLE, PRICES);
      expect(plan.controls).toEqual({
        signals: 0,
        stopSigns: 0,
        yields: 0,
        pedestrianSignals: 0,
        expectedRedLights: 0,
        expectedFuel: 0,
        expectedTimeS: 0,
        expectedIdleS: 0,
        idleFuel: 0,
      });
    });

    it('reports accurate counts, expectedRedLights, real-world expectedFuel, and expectedTimeS (incl. lab EPA profile)', () => {
      const route = makeStraightRoute({
        id: 'all-control-kinds',
        lengthM: 6000,
        mph: 35,
        controls: [
          { atM: 800, kind: 'signal', crossStreet: '1st St' },
          { atM: 1600, kind: 'signal', crossStreet: '2nd St' },
          { atM: 2400, kind: 'stop-sign', crossStreet: '3rd St' },
          { atM: 3200, kind: 'all-way-stop', crossStreet: '4th St' },
          { atM: 4000, kind: 'yield', crossStreet: '5th St' },
          { atM: 4800, kind: 'pedestrian-signal', crossStreet: '6th St' },
        ],
      });

      const overrideKey = signalKey(route.trafficControls![1]);
      const signals = sigSettings(0.5, { [overrideKey]: 0.8 }, 0.2);

      // Fixture gas + EV
      const gasPlan = buildDrivePlan(route, CIVIC_2020, ECO_STYLE, PRICES, signals);
      expect(gasPlan.controls).toBeDefined();
      expect(gasPlan.controls!.signals).toBe(2);
      expect(gasPlan.controls!.stopSigns).toBe(2);
      expect(gasPlan.controls!.yields).toBe(1);
      expect(gasPlan.controls!.pedestrianSignals).toBe(1);
      expect(gasPlan.controls!.expectedRedLights).toBeCloseTo(0.5 + 0.8 + 0.2, 2);
      expect(gasPlan.controls!.expectedFuel).toBeGreaterThan(0);
      expect(gasPlan.controls!.expectedTimeS).toBeGreaterThan(0);

      // Verify yield is excluded from expectedRedLights
      expect(YIELD_STOP_CHANCE).toBeGreaterThan(0);
      expect(gasPlan.controls!.expectedRedLights).toBe(1.5);

      const evPlan = buildDrivePlan(route, MODEL3_2022, ECO_STYLE, PRICES, signals);
      expect(evPlan.controls!.signals).toBe(2);
      expect(evPlan.controls!.stopSigns).toBe(2);
      expect(evPlan.controls!.expectedFuel).toBeGreaterThan(0);

      // Verify expectedFuel is scaled to real-world units matching estimate units for a lab-calibrated EPA profile.
      const epaRecord: EpaVehicleRecord = {
        id: 99901,
        year: 2022,
        make: 'Toyota',
        model: 'Camry',
        vehicleClass: 'Midsize Cars',
        fuelType: 'Regular',
        cityMpg: 28,
        highwayMpg: 39,
        combinedMpg: 32,
        cylinders: 4,
        displacementL: 2.5,
        transmission: 'Automatic (S8)',
        drive: 'Front-Wheel Drive',
        turbo: false,
        supercharged: false,
        startStop: false,
      };
      const labVehicle = buildVehicleProfile(epaRecord);
      expect(labVehicle.curveBasis).toBe('lab');
      const k = realWorldFactor(labVehicle);
      expect(k).toBeLessThan(0.95);

      const sigOnlyBase = makeStraightRoute({ id: 'sig-only-base', lengthM: 4000, mph: 35, controls: [] });
      const sigOnlyWith = makeStraightRoute({
        id: 'sig-only-with',
        lengthM: 4000,
        mph: 35,
        controls: [
          { atM: 1200, kind: 'signal' },
          { atM: 2400, kind: 'signal' },
        ],
      });
      const baseLabPlan = buildDrivePlan(sigOnlyBase, labVehicle, ECO_STYLE, PRICES, signals);
      const withLabPlan = buildDrivePlan(sigOnlyWith, labVehicle, ECO_STYLE, PRICES, signals);
      const withLabAnalysis = analyzeRoute(sigOnlyWith, labVehicle, ECO_STYLE, signals);

      const expectedRealWorld = round(modelUnitsToRealWorld(labVehicle, withLabAnalysis.planFuel - withLabAnalysis.plan.totalFuel), 4);
      expect(withLabPlan.controls!.expectedFuel).toBeCloseTo(expectedRealWorld, 4);
      // Matches the difference in real-world estimate.liters, NOT unscaled lab model units.
      const estimateDiffL = withLabPlan.estimate.liters! - baseLabPlan.estimate.liters!;
      expect(withLabPlan.controls!.expectedFuel).toBeCloseTo(estimateDiffL, 3);
      expect(withLabPlan.controls!.expectedTimeS).toBe(Math.round(withLabAnalysis.probPlanTimeS));
    });
  });

  describe('7. scoreRoutes', () => {
    it('ranks a route with 12 lights and 4 stop signs below an otherwise equal route with 0 controls at eco style', () => {
      const cleanRoute = makeStraightRoute({ id: 'clean-route', lengthM: 6000, mph: 35, controls: [] });
      const busyControls: Array<{ atM: number; kind: TrafficControl['kind'] }> = [];
      for (let i = 1; i <= 16; i++) {
        busyControls.push({
          atM: i * 350,
          kind: i % 4 === 0 ? 'stop-sign' : 'signal',
        });
      }
      expect(busyControls.filter((c) => c.kind === 'signal')).toHaveLength(12);
      expect(busyControls.filter((c) => c.kind === 'stop-sign')).toHaveLength(4);

      const busyRoute = makeStraightRoute({ id: 'busy-route', lengthM: 6000, mph: 35, controls: busyControls });
      const scored = scoreRoutes([busyRoute, cleanRoute], CIVIC_2020, ECO_STYLE, PRICES);

      expect(scored[0].route.id).toBe('clean-route');
      expect(scored[1].route.id).toBe('busy-route');

      const clean = scored[0];
      const busy = scored[1];
      expect(busy.fuel.liters!).toBeGreaterThan(clean.fuel.liters!);
      expect(busy.fuel.costUsd).toBeGreaterThan(clean.fuel.costUsd);
      expect(busy.timeS).toBeGreaterThan(clean.timeS);
      expect(busy.efficiencyScore).toBeLessThan(clean.efficiencyScore);
    });

    it('increases scored fuel and timeS when redChance changes from 0 to 1', () => {
      const route = makeStraightRoute({
        id: 'score-red-chance',
        lengthM: 5000,
        mph: 35,
        controls: [
          { atM: 1000, kind: 'signal' },
          { atM: 2000, kind: 'signal' },
          { atM: 3000, kind: 'signal' },
          { atM: 4000, kind: 'signal' },
        ],
      });

      const s0 = scoreRoutes([route], CIVIC_2020, ECO_STYLE, PRICES, sigSettings(0))[0];
      const s1 = scoreRoutes([route], CIVIC_2020, ECO_STYLE, PRICES, sigSettings(1))[0];

      expect(s1.fuel.liters!).toBeGreaterThan(s0.fuel.liters!);
      expect(s1.timeS).toBeGreaterThan(s0.timeS);
    });
  });

  describe('8. vehicle comparisons & plan vs baseline', () => {
    it('EV (MODEL3_2022) and hybrid (PRIUS_2021) lose less equivalent energy and cost per stop than gas (CIVIC_2020)', () => {
      const route = makeStraightRoute({
        id: 'stop-cost-comparison',
        lengthM: 4000,
        mph: 35,
        controls: [
          { atM: 800, kind: 'stop-sign' },
          { atM: 1600, kind: 'stop-sign' },
          { atM: 2400, kind: 'stop-sign' },
          { atM: 3200, kind: 'stop-sign' },
        ],
      });

      const stopStats = (v: VehicleProfile) => {
        const plan = buildDrivePlan(route, v, ECO_STYLE, PRICES);
        const qty = plan.controls!.expectedFuel;
        const energyMj = qty * v.fuel.energyMjPerUnit;
        const costUsd = isElectric(v)
          ? qty * PRICES.electricityUsdPerKwh
          : litersToGallons(qty) * PRICES.gasUsdPerGal;
        return { energyMj, costUsd };
      };

      const civic = stopStats(CIVIC_2020);
      const prius = stopStats(PRIUS_2021);
      const model3 = stopStats(MODEL3_2022);

      expect(prius.energyMj).toBeLessThan(civic.energyMj);
      expect(model3.energyMj).toBeLessThan(civic.energyMj);
      expect(prius.costUsd).toBeLessThan(civic.costUsd);
      expect(model3.costUsd).toBeLessThan(civic.costUsd);
    });

    it('plan beats baseline on routes with controls (higher MPG, lower cost)', () => {
      const urbanControlsRoute = makeStraightRoute({
        id: 'plan-beats-baseline',
        lengthM: 5000,
        mph: 35,
        controls: [
          { atM: 700, kind: 'stop-sign' },
          { atM: 1400, kind: 'signal' },
          { atM: 2200, kind: 'all-way-stop' },
          { atM: 3000, kind: 'signal' },
          { atM: 3800, kind: 'pedestrian-signal' },
          { atM: 4400, kind: 'yield' },
        ],
      });

      for (const vehicle of FIXTURE_VEHICLES) {
        for (const route of [SAMPLE_ECO_ROUTE, urbanControlsRoute]) {
          const plan = buildDrivePlan(route, vehicle, ECO_STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
          expect(plan.estimate.mpg).toBeGreaterThan(plan.baselineEstimate.mpg);
          expect(plan.estimate.costUsd).toBeLessThan(plan.baselineEstimate.costUsd);
        }
      }
    });
  });

  describe('9. edge cases', () => {
    it('produces no NaN, Infinity, or negative values for boundary controls, empty controls, and zero-geometry routes', () => {
      const base = makeStraightRoute({ id: 'boundary-base', lengthM: 2000, mph: 35, controls: [] });

      // Controls right at start/end boundaries (and slightly out-of-bounds clamped by the engine)
      const boundaryRoute: RouteCandidate = {
        ...base,
        id: 'boundary-controls',
        trafficControls: [
          { lat: base.points[0].lat, lng: base.points[0].lng, distanceM: -5, kind: 'signal' },
          { lat: base.points[0].lat, lng: base.points[0].lng, distanceM: 0, kind: 'stop-sign' },
          { lat: base.points.at(-1)!.lat, lng: base.points.at(-1)!.lng, distanceM: base.lengthM, kind: 'all-way-stop' },
          { lat: base.points.at(-1)!.lat, lng: base.points.at(-1)!.lng, distanceM: base.lengthM + 10, kind: 'yield' },
        ],
      };

      const emptyRoute: RouteCandidate = { ...base, id: 'empty-controls', trafficControls: [] };
      const zeroGeomNoCtrl: RouteCandidate = { ...base, id: 'zero-geom-none', points: [], trafficControls: undefined };
      const zeroGeomEmptyCtrl: RouteCandidate = { ...base, id: 'zero-geom-empty', points: [], trafficControls: [] };
      const zeroGeomWithCtrl: RouteCandidate = {
        ...base,
        id: 'zero-geom-with-ctrl',
        points: [],
        trafficControls: [{ lat: 37.44, lng: -122.14, distanceM: 100, kind: 'signal' }],
      };
      const singlePointRoute: RouteCandidate = { ...base, id: 'single-pt', points: [base.points[0]], trafficControls: [] };

      for (const route of [boundaryRoute, emptyRoute, zeroGeomNoCtrl, zeroGeomEmptyCtrl, zeroGeomWithCtrl, singlePointRoute]) {
        for (const vehicle of [CIVIC_2020, MODEL3_2022]) {
          const plan = buildDrivePlan(route, vehicle, ECO_STYLE, PRICES);
          assertPlanFiniteAndNonNegative(plan, vehicle);
        }
      }

      expect(scoreRoutes([zeroGeomEmptyCtrl, zeroGeomWithCtrl], CIVIC_2020, ECO_STYLE, PRICES)).toEqual([]);
      const scoredBoundary = scoreRoutes([boundaryRoute, emptyRoute], CIVIC_2020, ECO_STYLE, PRICES);
      expect(scoredBoundary).toHaveLength(2);
      for (const s of scoredBoundary) {
        expect(Number.isFinite(s.totalScore)).toBe(true);
        expect(Number.isFinite(s.timeS)).toBe(true);
        expect(Number.isFinite(s.fuel.mpg)).toBe(true);
      }
    });
  });

  describe('10. cues & safety', () => {
    const allKindsRoute = makeStraightRoute({
      id: 'all-control-cues',
      lengthM: 5000,
      mph: 35,
      controls: [
        { atM: 600, kind: 'stop-sign', crossStreet: 'First St' },
        { atM: 1400, kind: 'all-way-stop', crossStreet: 'Second St' },
        { atM: 2200, kind: 'signal', crossStreet: 'Third St' },
        { atM: 3000, kind: 'pedestrian-signal', crossStreet: 'Fourth St' },
        { atM: 3800, kind: 'yield', crossStreet: 'Fifth St' },
      ],
    });

    it('attaches control and controlKey appropriately and emits expected wording for each control type', () => {
      const plan = buildDrivePlan(allKindsRoute, CIVIC_2020, ECO_STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
      const controlCues = plan.cues.filter((c) => c.control !== undefined);
      expect(controlCues).toHaveLength(5);

      for (const cue of controlCues) {
        const targetAt = cue.endDistanceM ?? cue.atDistanceM;
        const matchingControl = allKindsRoute.trafficControls!.find(
          (tc) => tc.kind === cue.control && Math.abs(tc.distanceM - targetAt) <= 25,
        );
        expect(matchingControl).toBeDefined();
        if (isLight(cue.control!)) {
          // Light cues are placed at their decision point ahead of the intersection.
          expect(cue.atDistanceM).toBeLessThan(matchingControl!.distanceM);
          expect(cue.controlKey).toBe(signalKey(matchingControl!));
        } else {
          expect(cue.controlKey).toBeUndefined();
        }
      }

      const stopSignCue = controlCues.find((c) => c.control === 'stop-sign')!;
      expect(stopSignCue.title).toMatch(/^Stop sign/);

      const allWayCue = controlCues.find((c) => c.control === 'all-way-stop')!;
      expect(allWayCue.title).toMatch(/take turns/i);
      expect(allWayCue.detail).toMatch(/take turns/i);

      const signalCue = controlCues.find((c) => c.control === 'signal')!;
      expect(signalCue.detail).toMatch(/40%/);
      expect(signalCue.title.toLowerCase()).toContain('lift off');
    });

    it('handles lights covered by a stop or merged with a brake cue at the same spot (no duplicate cue)', () => {
      // Case A: stop cue at the same spot (e.g., U-turn stop with a co-located signal)
      const coveredByStopRoute = makeStraightRoute({
        id: 'covered-by-stop',
        lengthM: 3000,
        mph: 35,
        maneuvers: [
          { distanceM: 0, type: 'depart', likelyStop: false },
          { distanceM: 1200, type: 'uturn', likelyStop: true, street: 'Mid Ave' },
          { distanceM: 3000, type: 'arrive', likelyStop: true },
        ],
        controls: [
          { atM: 1200, kind: 'signal', crossStreet: 'Mid Ave' },
          { atM: 2200, kind: 'signal', crossStreet: 'Clear Ave' },
        ],
      });
      const stopCoveredPlan = buildDrivePlan(coveredByStopRoute, CIVIC_2020, ECO_STYLE, PRICES);
      const coveredKey = signalKey(coveredByStopRoute.trafficControls![0]);
      const uncoveredKey = signalKey(coveredByStopRoute.trafficControls![1]);
      // The stop covers its cost; the light still gets exactly one short keyed cue (its red chance stays editable).
      const coveredCues = stopCoveredPlan.cues.filter((c) => c.controlKey === coveredKey);
      expect(coveredCues).toHaveLength(1);
      expect(coveredCues[0].title).toMatch(/^Light at Mid Ave: /);
      expect(coveredCues[0].savedFuel).toBeUndefined();
      expect(stopCoveredPlan.cues.some((c) => c.controlKey === uncoveredKey)).toBe(true);

      // Case B: brake cue covering a signal (downhill deceleration into a tight turn where coasting can't shed speed)
      const coveredByBrakeBase = makeSyntheticRoute({
        id: 'covered-by-brake',
        flavor: 'eco',
        label: 'Downhill brake into signal',
        anchors: straightAnchors(4000),
        hills: [{ atM: 2000, widthM: 1600, heightM: 90 }], // climb 1200..2000, steep descent 2000..2800
        baseElevationM: 20,
        speedLimitsMph: [
          { untilM: 2400, mph: 55 },
          { untilM: 4000, mph: 25 },
        ],
        roads: [{ untilM: 4000, kind: 'rural' }],
        traffic: [],
        maneuvers: [
          { distanceM: 0, type: 'depart', likelyStop: false },
          { distanceM: 4000, type: 'arrive', likelyStop: true },
        ],
        spacingM: 25,
        controls: [
          { atM: 2400, kind: 'signal', crossStreet: 'Bottom Ave' },
          { atM: 3400, kind: 'signal', crossStreet: 'Town Ave' },
        ],
      });
      const brakeStyle = withExhilaration(DEFAULT_STYLE, 100);
      const brakeCoveredPlan = buildDrivePlan(coveredByBrakeBase, CIVIC_2020, brakeStyle, PRICES);
      expect(
        brakeCoveredPlan.cues.some(
          (c) =>
            c.kind === 'brake' &&
            (Math.abs(c.atDistanceM - 2400) <= 80 ||
              (c.endDistanceM !== undefined && c.atDistanceM <= 2420 && c.endDistanceM >= 2380)),
        ),
      ).toBe(true);
      const brakeCoveredKey = signalKey(coveredByBrakeBase.trafficControls![0]);
      const townKey = signalKey(coveredByBrakeBase.trafficControls![1]);
      // The brake cue and the light at 2400 m merge into ONE brake cue keeping controlKey and naming Bottom Ave.
      const bottomCues = brakeCoveredPlan.cues.filter((c) => c.controlKey === brakeCoveredKey);
      expect(bottomCues).toHaveLength(1);
      expect(bottomCues[0].kind).toBe('brake');
      expect(bottomCues[0].title).toContain('Bottom Ave');
      expect(brakeCoveredPlan.cues.some((c) => c.controlKey === townKey)).toBe(true);
    });

    it('summary mentions light count, expected reds / %, stop signs, fuel, and time', () => {
      const gasPlan = buildDrivePlan(SAMPLE_ECO_ROUTE, CIVIC_2020, ECO_STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
      const gasBullet = gasPlan.summary.find((s) => /light/i.test(s) && /stop sign/i.test(s));
      expect(gasBullet).toBeDefined();
      expect(gasBullet).toMatch(/7 lights/); // 6 signals + 1 pedestrian-signal
      expect(gasBullet).toMatch(/red at 40%/);
      expect(gasBullet).toMatch(/2 stop signs/);
      expect(gasBullet).toMatch(/gal/);
      expect(gasBullet).toMatch(/stops and lights take ≈\d+ (min|s) of the trip/);
      expect(gasBullet).toMatch(/incl\. ≈\d+ (min|s) idling \(\d\.\d+ gal\)\.$/);

      const evPlan = buildDrivePlan(SAMPLE_ECO_ROUTE, MODEL3_2022, ECO_STYLE, PRICES, DEFAULT_SIGNAL_SETTINGS);
      const evBullet = evPlan.summary.find((s) => /light/i.test(s) && /stop sign/i.test(s));
      expect(evBullet).toBeDefined();
      expect(evBullet).toMatch(/7 lights/);
      expect(evBullet).toMatch(/kWh/);
      expect(evBullet).toMatch(/stops and lights take ≈\d+ (min|s) of the trip/);
    });

    it('never suggests exceeding the speed limit or running a yellow or red light across all fixture vehicles and styles', () => {
      const styles = [0, 25, 50, 75, 100].map((x) => withExhilaration(DEFAULT_STYLE, x));
      const routes = [...SAMPLE_ROUTE_RESPONSE.candidates, allKindsRoute];

      const unsafeSpeedingRe = /\b(exceed|above|over)\s+(the\s+)?(posted\s+)?(speed\s+)?limit\b/i;
      const unsafeRunLightRe = /\b(run|beat|push\s+through|floor\s+it\s+through)\s+(a|the)?\s*(yellow|red)\b/i;

      for (const route of routes) {
        for (const vehicle of FIXTURE_VEHICLES) {
          for (const style of styles) {
            const plan = buildDrivePlan(route, vehicle, style, PRICES, DEFAULT_SIGNAL_SETTINGS);

            for (const pt of plan.profile) {
              expect(pt.speedMs).toBeLessThanOrEqual((pt.limitMs ?? Infinity) + 0.05);
            }

            for (const cue of plan.cues) {
              const text = `${cue.title} ${cue.detail}`;
              if (unsafeSpeedingRe.test(text)) {
                expect(text).toMatch(/\bnever\s+(speed\s+)?(above|exceed|over)\b/i);
              }
              if (unsafeRunLightRe.test(text)) {
                expect(text).toMatch(/\bnever\s+(run|push\s+through)\b/i);
              }
              if (cue.targetSpeedMs !== undefined) {
                // Target speed of a cue must stay within posted limit along its span.
                const spanPts = plan.profile.filter(
                  (p) =>
                    p.distanceM >= cue.atDistanceM - 25 &&
                    p.distanceM <= (cue.endDistanceM ?? cue.atDistanceM) + 25,
                );
                const maxLimit = spanPts.length > 0 ? Math.max(...spanPts.map((p) => p.limitMs ?? Infinity)) : mphToMs(100);
                expect(cue.targetSpeedMs).toBeLessThanOrEqual(maxLimit + 0.05);
              }
            }
          }
        }
      }
    });
  });
});
