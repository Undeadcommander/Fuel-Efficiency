import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import { CIVIC_2020, FIXTURE_VEHICLES, MODEL3_2022, MX5_2020 } from '../shared/fixtures/vehicles';
import { makeSyntheticRoute, SAMPLE_ECO_ROUTE, SAMPLE_ROUTE_RESPONSE, SAMPLE_THRILLING_ROUTE } from '../shared/fixtures/routes';
import { destination } from '../shared/geo';
import { mphToMs } from '../shared/units';
import type { Prices, RouteCandidate } from '../shared/types';
import { buildDrivePlan } from './routePlan';

const prices: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

describe('buildDrivePlan', () => {
  it('produces a legal, well-formed plan for every fixture car and style', () => {
    for (const route of SAMPLE_ROUTE_RESPONSE.candidates) {
      for (const v of FIXTURE_VEHICLES) {
        for (const x of [0, 50, 100]) {
          const plan = buildDrivePlan(route, v, withExhilaration(DEFAULT_STYLE, x), prices);
          expect(plan.routeId).toBe(route.id);
          expect(plan.profile.length).toBeGreaterThan(route.lengthM / 25);
          for (const p of plan.profile) expect(p.speedMs).toBeLessThanOrEqual((p.limitMs ?? Infinity) + 0.05);
          expect(plan.profile[0].speedMs).toBe(0);
          expect(plan.profile.at(-1)!.mode).toBe('stopped');
          const ids = new Set(plan.cues.map((c) => c.id));
          expect(ids.size).toBe(plan.cues.length);
          for (let i = 1; i < plan.cues.length; i++) expect(plan.cues[i].atDistanceM).toBeGreaterThanOrEqual(plan.cues[i - 1].atDistanceM);
          for (const c of plan.cues) {
            expect(Number.isFinite(c.lat) && Number.isFinite(c.lng)).toBe(true);
            expect(c.title.length).toBeGreaterThan(3);
            expect(c.detail.length).toBeGreaterThan(10);
          }
          expect(plan.summary.length).toBeGreaterThanOrEqual(3);
          expect(plan.summary.length).toBeLessThanOrEqual(6);
          expect(plan.travelTimeS).toBeGreaterThan(0);
        }
      }
    }
  });

  it('beats the typical-driver baseline at efficient styles', () => {
    for (const v of FIXTURE_VEHICLES) {
      const plan = buildDrivePlan(SAMPLE_ECO_ROUTE, v, withExhilaration(DEFAULT_STYLE, 25), prices);
      expect(plan.estimate.mpg).toBeGreaterThan(plan.baselineEstimate.mpg * 1.08);
      expect(plan.estimate.costUsd).toBeLessThan(plan.baselineEstimate.costUsd);
      expect(plan.estimate.co2Kg).toBeLessThan(plan.baselineEstimate.co2Kg);
    }
  });

  it('cues say where to accelerate, coast, stop and handle hills & traffic', () => {
    const plan = buildDrivePlan(SAMPLE_ECO_ROUTE, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 25), prices);
    const kinds = new Set(plan.cues.map((c) => c.kind));
    for (const k of ['info', 'accelerate', 'coast', 'stop', 'cruise', 'hill-climb', 'hill-descent', 'traffic'] as const) expect(kinds).toContain(k);
    expect(plan.cues.find((c) => c.kind === 'traffic')!.title).toMatch(/Edgewood Rd/);
    expect(plan.cues.some((c) => c.kind === 'coast' && /El Camino Real/.test(c.title))).toBe(true);
    expect(plan.cues.find((c) => c.kind === 'accelerate' && /Merge/.test(c.title))).toBeDefined();
    expect(plan.summary[0]).toMatch(/MPG vs \d+ typical/);
  });

  it('EV plans talk about gliding and use kWh', () => {
    const plan = buildDrivePlan(SAMPLE_ECO_ROUTE, MODEL3_2022, withExhilaration(DEFAULT_STYLE, 0), prices);
    expect(plan.estimate.kWh).toBeGreaterThan(0);
    expect(plan.estimate.liters).toBeUndefined();
    expect(plan.estimate.costUsd).toBeCloseTo(plan.estimate.kWh! * prices.electricityUsdPerKwh, 1);
    expect(plan.cues.filter((c) => c.kind === 'coast').every((c) => /zero power|glide/i.test(c.title + c.detail))).toBe(true);
    expect(plan.summary[0]).toMatch(/MPGe/);
  });

  it('fun cues appear only at spirited+ styles, and stay legal', () => {
    const eco = buildDrivePlan(SAMPLE_THRILLING_ROUTE, MX5_2020, withExhilaration(DEFAULT_STYLE, 25), prices);
    const fun = buildDrivePlan(SAMPLE_THRILLING_ROUTE, MX5_2020, withExhilaration(DEFAULT_STYLE, 100), prices);
    expect(eco.cues.some((c) => c.kind === 'fun')).toBe(false);
    const funCues = fun.cues.filter((c) => c.kind === 'fun');
    expect(funCues.length).toBeGreaterThan(0);
    for (const c of funCues) expect(c.detail).toMatch(/limit/);
    expect(fun.cues.some((c) => /Skyline Blvd/.test(c.title))).toBe(true);
  });

  it('higher exhilaration drives faster and uses more fuel', () => {
    const plans = [0, 50, 100].map((x) => buildDrivePlan(SAMPLE_ECO_ROUTE, CIVIC_2020, withExhilaration(DEFAULT_STYLE, x), prices));
    expect(plans[0].estimate.liters!).toBeLessThanOrEqual(plans[1].estimate.liters! * 1.01);
    expect(plans[1].estimate.liters!).toBeLessThanOrEqual(plans[2].estimate.liters! * 1.01);
    expect(plans[0].travelTimeS).toBeGreaterThan(plans[2].travelTimeS);
  });

  it('copes with a route without geometry', () => {
    const empty: RouteCandidate = { ...SAMPLE_ECO_ROUTE, id: 'empty', points: [] };
    const plan = buildDrivePlan(empty, CIVIC_2020, DEFAULT_STYLE, prices);
    expect(plan.cues).toEqual([]);
    expect(plan.summary.length).toBeGreaterThan(0);
  });

  it('references ETA against an at-limit driver on rural 55 mph and freeway 65 mph routes and explains >1 min ETA delta', () => {
    const makeNoCtrl = (id: string, mph: number, kind: 'rural' | 'motorway', lengthM = 35_000): RouteCandidate => {
      const start = { lat: 37.44, lng: -122.14 };
      const base = makeSyntheticRoute({
        id,
        flavor: 'eco',
        label: id,
        anchors: [start, destination(start, 90, lengthM)],
        hills: [],
        baseElevationM: 20,
        speedLimitsMph: [{ untilM: lengthM, mph }],
        roads: [{ untilM: lengthM, kind }],
        traffic: [],
        maneuvers: [
          { distanceM: 0, type: 'depart', likelyStop: false },
          { distanceM: lengthM, type: 'arrive', likelyStop: true },
        ],
        spacingM: 50,
        controls: [],
      });
      const atLimitEta = Math.round(lengthM / mphToMs(mph));
      return { ...base, travelTimeS: atLimitEta, noTrafficTravelTimeS: atLimitEta };
    };

    const rural55 = makeNoCtrl('eta-rural-55', 55, 'rural');
    const freeway65 = makeNoCtrl('eta-fwy-65', 65, 'motorway');

    for (const r of [rural55, freeway65]) {
      const funPlan = buildDrivePlan(r, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 100), prices);
      expect(Math.abs(funPlan.travelTimeS / r.travelTimeS - 1)).toBeLessThanOrEqual(0.03);

      const ecoPlan = buildDrivePlan(r, CIVIC_2020, DEFAULT_STYLE, prices);
      const ecoRatio = ecoPlan.travelTimeS / r.travelTimeS - 1;
      // Slower eco cruise explains the gap (~6% at 0.94 limit, ~9% with motorway sweet spot), not +13-16%.
      expect(ecoRatio).toBeGreaterThan(0.04);
      expect(ecoRatio).toBeLessThan(0.11);
      expect(ecoPlan.travelTimeS - r.travelTimeS).toBeGreaterThan(60);
      expect(ecoPlan.summary.some((s) => /longer than the traffic ETA/i.test(s) && /fuel savings/i.test(s))).toBe(true);
    }

    const ruralEco = buildDrivePlan(rural55, CIVIC_2020, DEFAULT_STYLE, prices);
    expect(ruralEco.summary.find((s) => /longer than the traffic ETA/i.test(s))).toMatch(/52 mph in 55 zones/);
  });
});
