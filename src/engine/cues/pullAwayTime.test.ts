import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import { makeSyntheticRoute } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import { buildDrivePlan } from '../routePlan';

describe('pull-away time', () => {
  it('leaves out the waits at stops close to the start', () => {
    const lengthM = 3000;
    const start = { lat: 37.44, lng: -122.14 };
    const route = makeSyntheticRoute({
      id: 'close-stops',
      flavor: 'eco',
      label: 'x',
      anchors: [start, destination(start, 90, lengthM)],
      hills: [],
      baseElevationM: 20,
      speedLimitsMph: [{ untilM: 180, mph: 25 }, { untilM: lengthM, mph: 45 }],
      roads: [{ untilM: lengthM, kind: 'urban' }],
      traffic: [],
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false },
        { distanceM: 60, type: 'turn-right', likelyStop: true },
        { distanceM: 180, type: 'turn-left', likelyStop: true },
        { distanceM: lengthM, type: 'arrive', likelyStop: true },
      ],
    });
    const { cues } = buildDrivePlan(route, CIVIC_2020, DEFAULT_STYLE, { gasUsdPerGal: 3, dieselUsdPerGal: 3.5, electricityUsdPerKwh: 0.17 });
    const pullAways = cues.filter((c) => c.kind === 'accelerate' && c.atDistanceM < 300);
    expect(pullAways.length).toBeGreaterThan(0);
    // None spans a stop, and none takes longer than a gentle launch to 45 mph can.
    for (const c of pullAways) {
      for (const stop of [60, 180]) expect(c.atDistanceM < stop - 10 && (c.endDistanceM ?? 0) > stop + 10).toBe(false);
      const s = /About ~?(?:\d+(?:\.\d+)?-)?(\d+(?:\.\d+)?) s to/.exec(c.detail);
      if (s) expect(Number(s[1])).toBeLessThan(40);
    }
  });
});
