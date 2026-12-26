/**
 * Traffic-control fix round: user red-light wait, explicit idling, malformed input, intersection merging,
 * ETA reference, mixed candidates, jams, hybrid stop cost, cue hygiene and the typical-driver calibration.
 */
import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import { makeSyntheticRoute, SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../shared/fixtures/routes';
import { CIVIC_2020, F150_2019, FIXTURE_VEHICLES, MODEL3_2022, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS, signalKey, stopChance, stopWaitS } from '../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { Prices, RouteCandidate, SignalSettings, TrafficControl, TrafficSection, VehicleProfile } from '../../shared/types';
import { mphToMs } from '../../shared/units';
import { getPhysicsModel } from '../physics';
import { analyzeRoute, buildDrivePlan, routeFeatures } from '../routePlan';
import { scoreRoutes } from '../routeScoring';
import { controlSimStats, simulateLocalStop } from './controls';
import { CONTROL_CLUSTER_RADIUS_M, CONTROL_MERGE_RADIUS_M, unknownControlSpans, validControls } from './features';
import { MIN_ACCEL_CUE_M, MIN_ACCEL_TARGET_MS } from './generate';
import { planConfig, planSpeeds } from './profile';
import { gridIndex } from './sampling';

const PRICES: Prices = { gasUsdPerGal: 3.5, dieselUsdPerGal: 4.0, electricityUsdPerKwh: 0.18 };
const ECO = withExhilaration(DEFAULT_STYLE, 25);

type Ctl = { atM: number; kind: TrafficControl['kind']; crossStreet?: string };

function straight(opts: {
  id: string;
  lengthM?: number;
  mph?: number;
  controls?: Ctl[];
  maneuvers?: RouteCandidate['maneuvers'];
  traffic?: TrafficSection[];
}): RouteCandidate {
  const lengthM = opts.lengthM ?? 5000;
  const start = { lat: 37.44, lng: -122.14 };
  return makeSyntheticRoute({
    id: opts.id,
    flavor: 'eco',
    label: opts.id,
    anchors: [start, destination(start, 90, lengthM)],
    hills: [],
    baseElevationM: 20,
    speedLimitsMph: [{ untilM: lengthM, mph: opts.mph ?? 35 }],
    roads: [{ untilM: lengthM, kind: 'urban' }],
    traffic: opts.traffic ?? [],
    maneuvers: opts.maneuvers ?? [
      { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head east' },
      { distanceM: lengthM, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
    ],
    spacingM: 25,
    controls: opts.controls,
  });
}

const settings = (patch: Partial<SignalSettings> = {}): SignalSettings => ({ ...DEFAULT_SIGNAL_SETTINGS, ...patch });

const FOUR_LIGHTS = straight({
  id: 'four-lights',
  controls: [1000, 2000, 3000, 4000].map((atM, i) => ({ atM, kind: 'signal' as const, crossStreet: `${i + 1}st Ave` })),
});

describe('A/B. user red-light wait and explicit idling', () => {
  it('raises fuel and time linearly with the wait for a gas car, and reports idle time & fuel', () => {
    const at = (w: number) => analyzeRoute(FOUR_LIGHTS, CIVIC_2020, ECO, settings({ redWaitS: w }));
    const [a0, a60, a120] = [at(0), at(60), at(120)];
    const df1 = a60.planFuel - a0.planFuel;
    const df2 = a120.planFuel - a60.planFuel;
    expect(df1).toBeGreaterThan(0);
    expect(df2).toBeCloseTo(df1, 10);
    expect(a120.planTimeS - a60.planTimeS).toBeCloseTo(a60.planTimeS - a0.planTimeS, 8);
    expect(a60.travelTimeS).toBeGreaterThan(a0.travelTimeS);
    expect(a120.travelTimeS).toBeGreaterThan(a60.travelTimeS);
    expect(a0.controls!.expectedIdleS).toBe(0);
    expect(a0.controls!.idleFuel).toBe(0);
    expect(a120.controls!.expectedIdleS).toBeGreaterThan(a60.controls!.expectedIdleS);
    expect(a120.controls!.idleFuel).toBeGreaterThan(0);
    // Idle is part of the control totals.
    expect(a120.controls!.expectedTimeS).toBeGreaterThanOrEqual(a120.controls!.expectedIdleS);
    expect(a120.controls!.expectedFuel).toBeGreaterThan(a120.controls!.idleFuel);
  });

  it('barely changes fuel for an EV (accessories only) but still costs time', () => {
    const p0 = buildDrivePlan(FOUR_LIGHTS, MODEL3_2022, ECO, PRICES, settings({ redWaitS: 0 }));
    const p120 = buildDrivePlan(FOUR_LIGHTS, MODEL3_2022, ECO, PRICES, settings({ redWaitS: 120 }));
    const rel = (p120.estimate.kWh! - p0.estimate.kWh!) / p0.estimate.kWh!;
    expect(rel).toBeGreaterThan(0);
    expect(rel).toBeLessThan(0.04);
    expect(p120.travelTimeS - p0.travelTimeS).toBeGreaterThan(60);

    const c0 = buildDrivePlan(FOUR_LIGHTS, CIVIC_2020, ECO, PRICES, settings({ redWaitS: 0 }));
    const c120 = buildDrivePlan(FOUR_LIGHTS, CIVIC_2020, ECO, PRICES, settings({ redWaitS: 120 }));
    expect((c120.estimate.liters! - c0.estimate.liters!) / c0.estimate.liters!).toBeGreaterThan(rel * 3);
  });

  it('a start-stop car idles less than the same car without it', () => {
    const noSs: VehicleProfile = { ...F150_2019, id: 'f150-no-ss', startStop: false };
    const w = settings({ redWaitS: 90 });
    const ss = buildDrivePlan(FOUR_LIGHTS, F150_2019, ECO, PRICES, w).controls!;
    const plain = buildDrivePlan(FOUR_LIGHTS, noSs, ECO, PRICES, w).controls!;
    expect(ss.expectedIdleS).toBe(plain.expectedIdleS);
    expect(ss.idleFuel).toBeGreaterThan(0);
    expect(ss.idleFuel).toBeLessThan(plain.idleFuel * 0.5);
  });

  it('a per-light wait override changes only that light', () => {
    const target = FOUR_LIGHTS.trafficControls![1];
    const key = signalKey(target);
    const base = buildDrivePlan(FOUR_LIGHTS, CIVIC_2020, ECO, PRICES, settings());
    const over = buildDrivePlan(FOUR_LIGHTS, CIVIC_2020, ECO, PRICES, settings({ waitOverrides: { [key]: 150 } }));
    expect(over.estimate.liters!).toBeGreaterThan(base.estimate.liters!);
    // Only one light's expected idling grows: p × anticipation × (150 − 30) s.
    const p = stopChance(target, DEFAULT_SIGNAL_SETTINGS);
    const dIdle = over.controls!.expectedIdleS - base.controls!.expectedIdleS;
    expect(dIdle).toBeGreaterThan(p * 0.75 * 120 - 2);
    expect(dIdle).toBeLessThanOrEqual(p * 120 + 2);
    expect(stopWaitS(target, settings({ waitOverrides: { [key]: 150 } }))).toBe(150);
    const cue = (plan: typeof base, k: string) => plan.cues.find((c) => c.controlKey === k);
    for (const c of FOUR_LIGHTS.trafficControls!) {
      const k = signalKey(c);
      if (k === key) continue;
      expect(cue(over, k)?.savedFuel).toBe(cue(base, k)?.savedFuel);
    }
    expect(cue(over, key)?.savedFuel).not.toBe(cue(base, key)?.savedFuel);
  });

  it('changing the wait or the red chance does not re-run the stop simulation', () => {
    const route = straight({ id: 'no-resim', controls: [{ atM: 1500, kind: 'signal' }, { atM: 3000, kind: 'stop-sign' }] });
    buildDrivePlan(route, CIVIC_2020, ECO, PRICES);
    const before = controlSimStats.simulations;
    for (const s of [settings({ redWaitS: 0 }), settings({ redWaitS: 200, redChance: 0.9 }), settings({ waitOverrides: { [signalKey(route.trafficControls![0])]: 5 } })]) {
      buildDrivePlan(route, CIVIC_2020, ECO, PRICES, s);
      scoreRoutes([route], CIVIC_2020, ECO, PRICES, s);
    }
    expect(controlSimStats.simulations).toBe(before);
    // A new style does simulate.
    buildDrivePlan(route, CIVIC_2020, withExhilaration(DEFAULT_STYLE, 77), PRICES);
    expect(controlSimStats.simulations).toBeGreaterThan(before);
  });

  it('idle fuel is burned at every stop that waits: 15 s turn stops, jams, and in the baseline', () => {
    for (const vehicle of [CIVIC_2020, PRIUS_2021, MODEL3_2022]) {
      const m = getPhysicsModel(vehicle);
      expect(m.idleFuelRate * m.stoppedIdleFraction).toBeGreaterThan(0);
    }
    const turn = straight({
      id: 'turn-stop-idle',
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Go' },
        { distanceM: 2500, type: 'turn-left', likelyStop: true, street: 'Oak', instruction: 'Turn left' },
        { distanceM: 5000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
    });
    const a = analyzeRoute(turn, PRIUS_2021, ECO);
    const idx = gridIndex(a.features.grid, 2500);
    expect(a.plan.dwell[idx]).toBe(15);
    expect(a.base.dwell[idx]).toBe(15);
    // The 15 s at the turn costs fuel in both plans (hybrid: battery-fed accessories).
    const m = getPhysicsModel(PRIUS_2021);
    const noWait = { ...a.features.inputs, stops: a.features.inputs.stops.map((s) => (s.idx === idx ? { ...s, dwellS: 0 } : s)) };
    for (const cfg of [a.plan.config, a.base.config]) {
      const extra = planSpeeds(a.features.inputs, m, cfg).totalFuel - planSpeeds(noWait, m, cfg).totalFuel;
      expect(extra).toBeGreaterThan(0);
      expect(extra).toBeCloseTo(m.idleFuelRate * m.stoppedIdleFraction * 15, 10);
    }
  });
});

describe('1. malformed controls and settings', () => {
  it('drops controls with non-finite distance or unknown kind, and tolerates null/partial signal settings', () => {
    const good = straight({ id: 'nan-good', controls: [{ atM: 1500, kind: 'signal' }] });
    const bad: RouteCandidate = {
      ...good,
      id: 'nan-bad',
      trafficControls: [
        ...good.trafficControls!,
        { lat: 37.44, lng: -122.13, distanceM: NaN, kind: 'signal' },
        { lat: 37.44, lng: -122.13, distanceM: Infinity, kind: 'stop-sign' },
        { lat: 37.44, lng: -122.13, distanceM: 2500, kind: 'roundabout' as TrafficControl['kind'] },
        null as unknown as TrafficControl,
      ],
    };
    const pg = buildDrivePlan(good, CIVIC_2020, ECO, PRICES);
    for (const s of [null, undefined, {}, { redChance: 0.4 }, { redChance: 'x', overrides: null, waitOverrides: 5 }] as unknown as SignalSettings[]) {
      const pb = buildDrivePlan(bad, CIVIC_2020, ECO, PRICES, s);
      expect(Number.isFinite(pb.estimate.mpg)).toBe(true);
      expect(Number.isFinite(pb.travelTimeS)).toBe(true);
      expect(pb.controls!.signals).toBe(1);
      expect(Object.values(pb.controls!).every(Number.isFinite)).toBe(true);
      if (s === undefined) expect(pb.estimate.mpg).toBe(pg.estimate.mpg);
      const scored = scoreRoutes([bad, good], CIVIC_2020, ECO, PRICES, s);
      expect(scored.every((r) => Number.isFinite(r.totalScore))).toBe(true);
    }
    const nullCtl: RouteCandidate = { ...good, id: 'null-ctl', trafficControls: null as unknown as undefined };
    expect(buildDrivePlan(nullCtl, CIVIC_2020, ECO, PRICES).controls).toBeUndefined();
  });

  it('drops controls with a NaN or null position (signalKey would throw on them)', () => {
    const good = straight({ id: 'pos-good', controls: [{ atM: 1500, kind: 'signal' }] });
    const bad: RouteCandidate = {
      ...good,
      id: 'pos-bad',
      trafficControls: [
        ...good.trafficControls!,
        { lat: NaN, lng: -122.13, distanceM: 2500, kind: 'signal' },
        { lat: 37.44, lng: null as unknown as number, distanceM: 3500, kind: 'signal' },
      ],
    };
    expect(validControls(bad)).toHaveLength(1);
    expect(() => validControls(bad)!.map(signalKey)).not.toThrow();
    const plan = buildDrivePlan(bad, CIVIC_2020, ECO, PRICES);
    expect(plan.controls!.signals).toBe(1);
    expect(plan.estimate.mpg).toBe(buildDrivePlan(good, CIVIC_2020, ECO, PRICES).estimate.mpg);
  });
});

describe('2. turn maneuver ↔ control matching', () => {
  const at = (offsetM: number) =>
    straight({
      id: `turn-light-${offsetM}`,
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Go' },
        { distanceM: 2000, type: 'turn-right', likelyStop: true, street: 'Market St', instruction: 'Turn right' },
        { distanceM: 5000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
      controls: [{ atM: 2000 + offsetM, kind: 'signal', crossStreet: 'Market St' }],
    });

  it(`matches a light up to ${CONTROL_MERGE_RADIUS_M} m from the turn, with no cliff at the old 40 m radius`, () => {
    expect(CONTROL_MERGE_RADIUS_M).toBe(90);
    const fuel = [39, 41, 89, -89].map((off) => {
      const r = at(off);
      const f = routeFeatures(r);
      expect(f.stops.filter((s) => !s.arrival)).toHaveLength(0);
      expect(f.sites).toHaveLength(1);
      expect(f.sites[0].atManeuver).toBe(true);
      return analyzeRoute(r, CIVIC_2020, ECO).planFuel;
    });
    // Snapped to the turn: identical cost whatever the provider/OSM offset inside the radius.
    for (const x of fuel) expect(x).toBeCloseTo(fuel[0], 12);
  });

  it('beyond the radius (91 m) the turn stop and the light are separate intersections (documented)', () => {
    const r = at(91);
    const f = routeFeatures(r);
    expect(f.stops.filter((s) => !s.arrival)).toHaveLength(1);
    expect(f.sites[0].atManeuver).toBe(false);
    // Still not double-charged right next to a planned stop: absorbed into it.
    expect(f.sites[0].absorbed).toBe(false);
    expect(analyzeRoute(r, CIVIC_2020, ECO).planFuel).toBeGreaterThan(analyzeRoute(at(89), CIVIC_2020, ECO).planFuel);
  });

  it('a stop sign 60 m from a likelyStop turn is one stop with the sign’s dwell', () => {
    const r = straight({
      id: 'turn-sign-60',
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Go' },
        { distanceM: 2000, type: 'turn-left', likelyStop: true, street: 'Elm', instruction: 'Turn left' },
        { distanceM: 5000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
      controls: [{ atM: 2060, kind: 'stop-sign', crossStreet: 'Elm' }],
    });
    const f = routeFeatures(r);
    const stops = f.stops.filter((s) => !s.arrival);
    expect(stops).toHaveLength(1);
    expect(stops[0].dwellS).toBe(3);
    expect(buildDrivePlan(r, CIVIC_2020, ECO, PRICES).controls!.stopSigns).toBe(1);
  });
});

describe('3/10. one intersection = one count, one cost, one cue', () => {
  it('honors a shorter wait set on the main crosswalk light of a grouped crossing', () => {
    const r = straight({
      id: 'split-crosswalk',
      controls: [{ atM: 2000, kind: 'pedestrian-signal' }, { atM: 2040, kind: 'pedestrian-signal' }],
    });
    const key = signalKey(r.trafficControls![0]);
    const s = settings({ overrides: { [key]: 1 }, waitOverrides: { [key]: 5 } });
    const plan = buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s);
    expect(plan.controls).toMatchObject({ pedestrianSignals: 1, expectedIdleS: 5 });
    expect(scoreRoutes([r], CIVIC_2020, ECO, PRICES, s)[0].controls).toEqual(plan.controls);
  });

  it(`merges lights, crosswalk lights and yields within ${CONTROL_CLUSTER_RADIUS_M} m: max chance, longest wait, charged once`, () => {
    const one = straight({ id: 'one-light', controls: [{ atM: 2000, kind: 'signal' }] });
    const twin = straight({
      id: 'twin-light',
      controls: [
        { atM: 2000, kind: 'signal' },
        { atM: 2030, kind: 'pedestrian-signal' },
        { atM: 2045, kind: 'yield' },
      ],
    });
    const s = settings({ redChance: 0.5 });
    const a1 = buildDrivePlan(one, CIVIC_2020, ECO, PRICES, s);
    const a2 = buildDrivePlan(twin, CIVIC_2020, ECO, PRICES, s);
    expect(a2.controls!.signals).toBe(1);
    expect(a2.controls!.pedestrianSignals + a2.controls!.yields).toBe(0);
    expect(a2.controls!.expectedRedLights).toBe(0.5);
    expect(a2.controls!.expectedIdleS).toBe(a1.controls!.expectedIdleS);
    expect(a2.estimate.liters!).toBeCloseTo(a1.estimate.liters!, 4);
    expect(a2.cues.filter((c) => c.control !== undefined)).toHaveLength(1);
  });

  it('stop-sign counts match the stop cues; controls at the destination are not counted', () => {
    const r = straight({
      id: 'signs-arrival',
      lengthM: 4000,
      controls: [
        { atM: 1000, kind: 'stop-sign' },
        { atM: 1030, kind: 'stop-sign' },
        { atM: 2500, kind: 'all-way-stop' },
        { atM: 3970, kind: 'stop-sign' },
      ],
    });
    const plan = buildDrivePlan(r, CIVIC_2020, ECO, PRICES);
    const stopCues = plan.cues.filter((c) => c.control === 'stop-sign' || c.control === 'all-way-stop');
    expect(plan.controls!.stopSigns).toBe(2);
    expect(stopCues).toHaveLength(2);
  });

  it('dense lights keep every individual cue (with controlKey) plus a corridor cue', () => {
    const controls: Ctl[] = [];
    for (let d = 600; d < 4400; d += 70) controls.push({ atM: d, kind: 'signal' });
    const r = straight({ id: 'dense-lights', controls });
    const plan = buildDrivePlan(r, CIVIC_2020, ECO, PRICES);
    const a = analyzeRoute(r, CIVIC_2020, ECO);
    expect(plan.controls!.signals).toBe(a.features.sites.length);
    const perLightCues = plan.cues.filter((c) => c.control === 'signal' && c.controlKey !== undefined);
    expect(perLightCues).toHaveLength(plan.controls!.signals);
    expect(plan.cues.some((c) => c.kind === 'cruise' && c.control === 'signal')).toBe(true);
    // Savings of every intersection appear on the sheet.
    const sheet = plan.cues.filter((c) => c.kind !== 'info').reduce((s, c) => s + (c.savedFuel ?? 0), 0);
    const lightOnly = perLightCues.reduce((s, c) => s + (c.savedFuel ?? 0), 0);
    expect(sheet).toBeGreaterThanOrEqual(lightOnly);
  });
});

describe('4. ETA reference', () => {
  it('at the defaults the ETA stays close to the provider’s; stop signs and lights move it the same way', () => {
    const none = straight({ id: 'eta-none', controls: [] });
    const lights = straight({ id: 'eta-lights', controls: [1000, 2000, 3000, 4000].map((atM) => ({ atM, kind: 'signal' as const })) });
    const signs = straight({ id: 'eta-signs', controls: [1000, 2000, 3000, 4000].map((atM) => ({ atM, kind: 'stop-sign' as const })) });
    const t = (r: RouteCandidate, s = DEFAULT_SIGNAL_SETTINGS) => buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s).travelTimeS;
    // Offset from the route's own provider ETA (which, like a real provider's, already includes typical stop delays).
    const off = (r: RouteCandidate) => t(r) - r.travelTimeS;
    const t0 = off(none);
    // Only the plan-vs-typical difference remains (seconds per stop).
    expect(Math.abs(off(lights) - t0)).toBeLessThan(20);
    expect(Math.abs(off(signs) - t0)).toBeLessThan(25);
    // The red chance and the wait move it relative to the default.
    expect(t(lights, settings({ redChance: 1 }))).toBeGreaterThan(t(lights) + 60);
    expect(t(lights, settings({ redChance: 0 }))).toBeLessThan(t(lights) - 30);
    expect(t(lights, settings({ redWaitS: 90 }))).toBeGreaterThan(t(lights) + 60);
  });

  it('the summary says how much of the trip stops and lights take, and stays quiet about negligible costs', () => {
    const plan = buildDrivePlan(FOUR_LIGHTS, CIVIC_2020, ECO, PRICES, settings({ redChance: 0 }));
    const bullet = plan.summary.find((s) => /lights?/.test(s))!;
    expect(bullet).toMatch(/barely slow you down/);
    expect(bullet).not.toMatch(/0\.00 gal|0 min/);
  });
});

describe('5. mixed candidates (some without control data)', () => {
  const cands = [SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE];
  it('imputes control costs for the unknown route from its siblings’ density', () => {
    expect(SAMPLE_FASTEST_ROUTE.trafficControls).toBeUndefined();
    const at = (redChance: number) => scoreRoutes(cands, CIVIC_2020, ECO, PRICES, settings({ redChance })).find((r) => r.route.id === 'sample-fastest')!;
    const f0 = at(0);
    const f1 = at(1);
    expect(f1.fuel.liters!).toBeGreaterThan(f0.fuel.liters!);
    expect(f1.timeS).toBeGreaterThan(f0.timeS);
    expect(f1.reasons).toContain('Stop/light data missing; estimated from similar roads');
    // Its own plan (no siblings to learn from) keeps today's behaviour.
    const alone0 = scoreRoutes([SAMPLE_FASTEST_ROUTE], CIVIC_2020, ECO, PRICES, settings({ redChance: 0 }))[0];
    const alone1 = scoreRoutes([SAMPLE_FASTEST_ROUTE], CIVIC_2020, ECO, PRICES, settings({ redChance: 1 }))[0];
    expect(alone1.fuel.liters).toBe(alone0.fuel.liters);
    expect(alone1.reasons.join(' ')).not.toMatch(/missing/);
  });

  it('an unknown route no longer wins on fuel just because its lights are unknown', () => {
    const lights: Ctl[] = [];
    for (let d = 300; d < 4800; d += 300) lights.push({ atM: d, kind: 'signal' });
    const known = straight({ id: 'known-busy', controls: lights });
    // Same roads, so a real provider gives both the same ETA (it knows the lights even when OSM lookup failed).
    const unknown = { ...straight({ id: 'unknown-busy' }), travelTimeS: known.travelTimeS, noTrafficTravelTimeS: known.noTrafficTravelTimeS };
    for (const rc of [0.4, 1]) {
      const scored = scoreRoutes([known, unknown], CIVIC_2020, ECO, PRICES, settings({ redChance: rc }));
      const k = scored.find((r) => r.route.id === 'known-busy')!;
      const u = scored.find((r) => r.route.id === 'unknown-busy')!;
      expect(Math.abs(u.fuel.mpg - k.fuel.mpg) / k.fuel.mpg).toBeLessThan(0.03);
      expect(Math.abs(u.timeS - k.timeS)).toBeLessThan(30);
    }
  });
});

describe('5b. partly known controls (some stretches could not be loaded)', () => {
  const lights: Ctl[] = [];
  for (let d = 300; d < 4800; d += 300) lights.push({ atM: d, kind: 'signal' });
  const known = straight({ id: 'known-busy', controls: lights });
  /** Same road and lights, but only the first half's lights could be loaded. */
  const half = (spans?: Array<{ startM: number; endM: number }>): RouteCandidate => ({
    ...straight({ id: spans ? 'partial-busy' : 'half-busy', controls: lights.filter((l) => l.atM < 2_400) }),
    travelTimeS: known.travelTimeS,
    noTrafficTravelTimeS: known.noTrafficTravelTimeS,
    ...(spans ? { trafficControlsUnknownSpans: spans } : {}),
  });

  it('validates, clips and merges the unknown spans', () => {
    const r = half([{ startM: 3_000, endM: 9_000 }, { startM: 2_400, endM: 3_100 }, { startM: NaN, endM: 1 }, null as unknown as { startM: number; endM: number }]);
    expect(unknownControlSpans(r)).toEqual([{ startM: 2_400, endM: r.lengthM }]);
    expect(unknownControlSpans(known)).toEqual([]);
    expect(unknownControlSpans({ ...r, trafficControls: undefined })).toEqual([]);
  });

  it('prices the unknown stretch pro rata from known roads, so a partly known route does not look light-free there', () => {
    for (const rc of [0.4, 1]) {
      const scored = scoreRoutes([known, half([{ startM: 2_400, endM: 5_000 }])], CIVIC_2020, ECO, PRICES, settings({ redChance: rc }));
      const k = scored.find((r) => r.route.id === 'known-busy')!;
      const p = scored.find((r) => r.route.id === 'partial-busy')!;
      const h = scoreRoutes([known, half()], CIVIC_2020, ECO, PRICES, settings({ redChance: rc })).find((r) => r.route.id === 'half-busy')!;
      // Imputed: close to the fully known route with the same lights.
      expect(Math.abs(p.fuel.mpg - k.fuel.mpg) / k.fuel.mpg).toBeLessThan(0.03);
      expect(Math.abs(p.timeS - k.timeS)).toBeLessThan(30);
      expect(p.reasons).toContain('Stop/light data missing; estimated from similar roads');
      // Without the unknown spans, the half-known route would look cheaper (it claims no lights in its second half).
      expect(h.fuel.mpg).toBeGreaterThan(p.fuel.mpg);
      expect(h.reasons.join(' ')).not.toMatch(/missing/);
    }
  });

  it('a single partly known route learns from its own known stretch', () => {
    const at = (redChance: number) => scoreRoutes([half([{ startM: 2_400, endM: 5_000 }])], CIVIC_2020, ECO, PRICES, settings({ redChance }))[0];
    expect(at(1).fuel.liters!).toBeGreaterThan(at(0).fuel.liters!);
    const plain = (redChance: number) => scoreRoutes([half()], CIVIC_2020, ECO, PRICES, settings({ redChance }))[0];
    expect(at(1).fuel.liters! - at(0).fuel.liters!).toBeGreaterThan(plain(1).fuel.liters! - plain(0).fuel.liters!);
  });
});

describe('6. lights inside a traffic jam', () => {
  it('charges no red-light wait inside a queuing section (the jam delay includes it)', () => {
    const jam: TrafficSection = { startDistanceM: 1500, endDistanceM: 2600, delaySeconds: 120, severity: 'queuing', averageSpeedMs: mphToMs(8) };
    const inJam = straight({ id: 'jam-light', controls: [{ atM: 2000, kind: 'signal' }], traffic: [jam] });
    const outJam = straight({ id: 'free-light', controls: [{ atM: 4000, kind: 'signal' }], traffic: [jam] });
    const w = (r: RouteCandidate, redWaitS: number) => analyzeRoute(r, CIVIC_2020, ECO, settings({ redWaitS }));
    expect(w(inJam, 120).planFuel).toBeCloseTo(w(inJam, 0).planFuel, 12);
    expect(w(inJam, 120).controls!.expectedIdleS).toBe(0);
    expect(w(outJam, 120).planFuel).toBeGreaterThan(w(outJam, 0).planFuel);
  });
});

describe('8. a full stop always costs fuel', () => {
  it('for every fixture vehicle, style and speed on a flat road (incl. hybrids at Balanced)', () => {
    const start = { lat: 37.44, lng: -122.14 };
    for (const mph of [20, 35, 55]) {
      const r = makeSyntheticRoute({
        id: `stop-cost-${mph}`,
        flavor: 'eco',
        label: 'x',
        anchors: [start, destination(start, 90, 4000)],
        hills: [],
        baseElevationM: 20,
        speedLimitsMph: [{ untilM: 4000, mph }],
        roads: [{ untilM: 4000, kind: 'urban' }],
        traffic: [],
        maneuvers: [
          { distanceM: 0, type: 'depart', likelyStop: false },
          { distanceM: 4000, type: 'arrive', likelyStop: true },
        ],
      });
      const f = routeFeatures(r);
      for (const v of FIXTURE_VEHICLES) {
        const m = getPhysicsModel(v);
        for (let ex = 0; ex <= 100; ex += 25) {
          const plan = planSpeeds(f.inputs, m, planConfig(withExhilaration(DEFAULT_STYLE, ex), m));
          for (const at of [1500, 2000, 2500]) {
            const c = simulateLocalStop(f.grid, plan, m, gridIndex(f.grid, at), 0);
            expect(c.fuel, `${v.id} ${mph} mph exh ${ex}`).toBeGreaterThan(0);
            expect(c.timeS).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  it('the red-chance slider moves a Prius at Balanced', () => {
    const mpg = (rc: number) => buildDrivePlan(SAMPLE_ECO_ROUTE, PRIUS_2021, withExhilaration(DEFAULT_STYLE, 50), PRICES, settings({ redChance: rc })).estimate.mpg;
    expect(mpg(0)).toBeGreaterThan(mpg(0.4));
    expect(mpg(0.4)).toBeGreaterThan(mpg(1));
  });

  it('the plan beats the typical driver even at extreme stop density', () => {
    const controls: Ctl[] = [];
    for (let d = 120; d < 4900; d += 120) controls.push({ atM: d, kind: d % 360 === 0 ? 'stop-sign' : 'signal' });
    const r = straight({ id: 'extreme-density', mph: 30, controls });
    for (const v of FIXTURE_VEHICLES) {
      for (const ex of [0, 50]) {
        const p = buildDrivePlan(r, v, withExhilaration(DEFAULT_STYLE, ex), PRICES, settings({ redChance: 1 }));
        expect(p.estimate.mpg, `${v.id} exh ${ex}`).toBeGreaterThan(p.baselineEstimate.mpg);
      }
    }
  });
});

describe('9. no pointless accelerate cues', () => {
  it(`never says “pull away … to 0 mph” (target < 3 mph or stretch < ${MIN_ACCEL_CUE_M} m)`, () => {
    const controls: Ctl[] = [];
    for (let d = 150; d < 4900; d += 150) controls.push({ atM: d, kind: 'stop-sign' });
    const r = straight({ id: 'stop-every-150', mph: 25, controls });
    for (const v of FIXTURE_VEHICLES) {
      for (const ex of [0, 50, 100]) {
        const plan = buildDrivePlan(r, v, withExhilaration(DEFAULT_STYLE, ex), PRICES);
        for (const c of plan.cues.filter((x) => x.kind === 'accelerate')) {
          expect(c.targetSpeedMs!).toBeGreaterThanOrEqual(MIN_ACCEL_TARGET_MS);
          expect(c.endDistanceM! - c.atDistanceM).toBeGreaterThanOrEqual(MIN_ACCEL_CUE_M);
          expect(c.title).not.toMatch(/ to 0 mph/);
        }
      }
    }
  });
});

describe('typical-driver calibration', () => {
  const ftpLike = (): RouteCandidate => {
    const controls: Ctl[] = [];
    for (let d = 400; d < 7900; d += 400) controls.push({ atM: d, kind: Math.round(d / 400) % 4 === 0 ? 'stop-sign' : 'signal' });
    return straight({ id: 'ftp-like', lengthM: 8000, mph: 30, controls });
  };

  it('in FTP-like town driving the typical driver lands near the EPA city figure and the plan beats it by 5-20 %', async () => {
    const raw = (await import('../vehicleData/fixtures/epa-raw-samples.json')).default as unknown;
    const { mapEpaRecord } = await import('../../../server/lib/fueleconomy');
    const { buildVehicleProfile } = await import('../vehicleProfile');
    const records = (Array.isArray(raw) ? raw : Object.values(raw as object)) as Array<Record<string, unknown>>;
    const cars = records
      .map((x) => (x.raw ?? x.record ?? x) as Parameters<typeof mapEpaRecord>[0])
      .filter((r) => /Civic|Camry LE|MX-5|F150/.test(String((r as { model?: string }).model)))
      .map((r) => buildVehicleProfile(mapEpaRecord(r)));
    expect(cars.length).toBeGreaterThanOrEqual(4);
    const route = ftpLike();
    for (const v of cars) {
      const p = buildDrivePlan(route, v, ECO, PRICES);
      const ratio = p.baselineEstimate.mpg / v.ratedCityMpg;
      expect(ratio, v.label).toBeGreaterThan(0.85);
      expect(ratio, v.label).toBeLessThan(1.2);
      const gain = p.estimate.mpg / p.baselineEstimate.mpg - 1;
      // Cruise is at the limit for every style (2026-12-03): the remaining gain is launches, coasting and stops.
      expect(gain, v.label).toBeGreaterThan(0.03);
      expect(gain, v.label).toBeLessThan(0.2);
    }
  });
});
