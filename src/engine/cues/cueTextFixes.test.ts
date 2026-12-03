/** Regressions from the Haiku tester round (coaching advice): downhill stops, wait notes, EV "downhill", early lights. */
import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import { makeSyntheticRoute } from '../../shared/fixtures/routes';
import { CIVIC_2020, MODEL3_2022, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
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
