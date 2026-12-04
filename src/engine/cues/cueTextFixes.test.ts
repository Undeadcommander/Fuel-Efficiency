/** Regressions from the Haiku tester round (coaching advice): downhill stops, wait notes, EV "downhill", early lights. */
import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import { makeSyntheticRoute } from '../../shared/fixtures/routes';
import { CIVIC_2020, MODEL3_2022, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS, signalKey, stopWaitS } from '../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { DrivingCue, Prices, RouteCandidate, SignalSettings, TrafficControl } from '../../shared/types';
import { buildDrivePlan } from '../routePlan';

const PRICES: Prices = { gasUsdPerGal: 3.5, dieselUsdPerGal: 4, electricityUsdPerKwh: 0.18 };
const ECO = withExhilaration(DEFAULT_STYLE, 25);
const START = { lat: 37.44, lng: -122.14 };

function route(id: string, controls: Array<{ atM: number; kind: TrafficControl['kind']; crossStreet?: string }>, hills: Array<{ atM: number; widthM: number; heightM: number }> = []): RouteCandidate {
  return makeSyntheticRoute({
    id,
    flavor: 'eco',
    label: id,
    anchors: [START, destination(START, 90, 3000)],
    hills,
    baseElevationM: 20,
    speedLimitsMph: [{ untilM: 99999, mph: 35 }],
    roads: [{ untilM: 99999, kind: 'urban' }],
    traffic: [],
    maneuvers: [
      { distanceM: 0, type: 'depart', likelyStop: false },
      { distanceM: 99999, type: 'arrive', likelyStop: true },
    ],
    controls,
  });
}
const s = (o: Partial<SignalSettings>): SignalSettings => ({ ...DEFAULT_SIGNAL_SETTINGS, ...o });
const lightCue = (cues: DrivingCue[]) => cues.find((c) => c.control === 'signal')!;

describe('cue text regressions', () => {
  it('a usually-red light on a downhill still says to stop at the line', () => {
    const r = route('downhill', [{ atM: 1497, kind: 'signal', crossStreet: 'Oak St' }], [{ atM: 1400, widthM: 800, heightM: 45 }]);
    for (const v of [CIVIC_2020, PRIUS_2021, MODEL3_2022]) {
      for (const redChance of [0.4, 0.7]) {
        const cue = lightCue(buildDrivePlan(r, v, ECO, PRICES, s({ redChance, redWaitS: 120 })).cues);
        expect(cue.detail, `${v.id} @${redChance}`).toMatch(/stop at the line|to a stop at the line/i);
      }
    }
  });

  it('no expected-wait note for a light that is almost never red', () => {
    const r = route('green', [{ atM: 1500, kind: 'signal', crossStreet: 'Oak St' }]);
    const cue = lightCue(buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s({ redChance: 0, redWaitS: 300 })).cues);
    expect(cue.detail).not.toMatch(/Expected wait/);
    const likely = lightCue(buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s({ redChance: 0.7, redWaitS: 300 })).cues);
    expect(likely.detail).toMatch(/Expected wait ~300 s/);
  });

  it('EVs on flat ground are never told they are on a downhill', () => {
    for (const atM of [30, 45, 60, 80, 1500]) {
      const r = route(`flat-${atM}`, [{ atM, kind: 'signal', crossStreet: 'Oak St' }]);
      const cue = lightCue(buildDrivePlan(r, MODEL3_2022, ECO, PRICES, s({ redChance: 0.7 })).cues);
      expect(cue.detail, `light at ${atM} m`).not.toMatch(/downhill/);
    }
  });

  it('a light just after the start never puts the decision point past the light', () => {
    const r = route('early', [{ atM: 18, kind: 'signal', crossStreet: 'Oak St' }]);
    const cue = lightCue(buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s({ redChance: 0.4 })).cues);
    expect(cue.atDistanceM).toBeLessThanOrEqual(18);
    const ft = Number(/~(\d+) ft/.exec(cue.title)?.[1] ?? '0');
    expect(ft * 0.3048).toBeLessThanOrEqual(18 + 1);
  });
});

describe('a light 50-90 m after a stop sign is its own intersection', () => {
  it('is costed (red chance moves fuel and time) and keeps a keyed "right after the stop sign" cue', () => {
    const r = route('stop-then-light-87', [
      { atM: 1000, kind: 'stop-sign', crossStreet: 'Byron St' },
      { atM: 1087, kind: 'signal', crossStreet: 'Middlefield Rd' },
    ]);
    const light = r.trafficControls!.find((c) => c.kind === 'signal')!;
    const key = signalKey(light);
    const at = (p: number) => buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s({ overrides: { [key]: p } }));
    const green = at(0);
    const red = at(1);
    expect(red.estimate.liters!).toBeGreaterThan(green.estimate.liters!);
    expect(red.travelTimeS).toBeGreaterThan(green.travelTimeS + 10);
    expect(red.controls!.expectedRedLights).toBeGreaterThanOrEqual(0.99);
    const cue = red.cues.find((c) => c.controlKey === key)!;
    expect(cue.title).toMatch(/right after the stop sign/);
    expect(cue.atDistanceM).toBeGreaterThan(1000);
    expect(cue.atDistanceM).toBeLessThan(1087);
  });

  it('a light within 50 m of the stop sign is still part of that stop (no extra cost)', () => {
    const r = route('stop-then-light-40', [
      { atM: 1000, kind: 'stop-sign', crossStreet: 'Byron St' },
      { atM: 1040, kind: 'signal', crossStreet: 'Middlefield Rd' },
    ]);
    const key = signalKey(r.trafficControls!.find((c) => c.kind === 'signal')!);
    const green = buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s({ overrides: { [key]: 0 } }));
    const red = buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s({ overrides: { [key]: 1 } }));
    expect(Math.abs(red.estimate.liters! - green.estimate.liters!)).toBeLessThan(1e-6);
  });
});

describe('per-light estimates reach the cue sheet and the cost model', () => {
  it('two lights with different estimates get different cue text and cost; smart off falls back to the globals', () => {
    const r = route('estimates', [
      { atM: 900, kind: 'signal', crossStreet: 'Oak St' },
      { atM: 2100, kind: 'signal', crossStreet: 'Elm St' },
    ]);
    const [a, b] = r.trafficControls!;
    a.estimate = { redChance: 0.85, waitS: 70, basis: ['minor street onto a major road'] };
    b.estimate = { redChance: 0.1, waitS: 6, basis: ['major-road through'] };
    const plan = buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s({}));
    const cueA = plan.cues.find((c) => c.controlKey === signalKey(a))!;
    const cueB = plan.cues.find((c) => c.controlKey === signalKey(b))!;
    expect(`${cueA.title} ${cueA.detail}`).toMatch(/85%/);
    expect(`${cueB.title} ${cueB.detail}`).toMatch(/usually green|10%/);
    const off = buildDrivePlan(r, CIVIC_2020, ECO, PRICES, s({ smartDefaults: false }));
    expect(off.controls!.expectedRedLights).toBeCloseTo(0.8, 5);
    expect(plan.controls!.expectedRedLights).toBeCloseTo(0.95, 5);
  });

  it('crosswalk lights honour their own estimate and per-light wait override', () => {
    const ped = { kind: 'pedestrian-signal' as const, lat: 1, lng: -2, estimate: { redChance: 0.2, waitS: 19, basis: [] } };
    expect(stopWaitS(ped, DEFAULT_SIGNAL_SETTINGS)).toBe(19);
    expect(stopWaitS(ped, { ...DEFAULT_SIGNAL_SETTINGS, waitOverrides: { [signalKey(ped)]: 40 } })).toBe(40);
  });
});
