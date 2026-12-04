import { describe, expect, it } from 'vitest';
import { destination } from '../shared/geo';
import { makeSyntheticRoute } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../shared/signals';
import { DEFAULT_STYLE } from '../shared/style';
import type { Prices, RouteCandidate, TrafficControl } from '../shared/types';
import { buildDrivePlan } from './routePlan';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

/** ~800 km of arterial road with ~8,000 traffic controls (one every ~100 m). */
function makeDenseControlRoute(): RouteCandidate {
  const p0 = { lat: 35.0, lng: -110.0 };
  const anchors = [p0];
  for (let k = 0; k < 8; k++) anchors.push(destination(anchors[anchors.length - 1], 90 + (k % 2 ? 3 : -3), 100_000));
  const controls: Array<{ atM: number; kind: TrafficControl['kind']; crossStreet?: string }> = [];
  for (let k = 1; k <= 8_000; k++) {
    const kind: TrafficControl['kind'] = k % 10 === 0 ? 'stop-sign' : k % 10 === 5 ? 'pedestrian-signal' : k % 17 === 0 ? 'yield' : 'signal';
    controls.push({ atM: k * 99.5 + (k % 3) * 7, kind, crossStreet: k % 4 === 0 ? `${k}th St` : undefined });
  }
  return makeSyntheticRoute({
    id: 'perf-controls',
    flavor: 'eco',
    label: 'Perf 800 km with 8k controls',
    anchors,
    hills: [],
    baseElevationM: 100,
    speedLimitsMph: [{ untilM: 9_999_999, mph: 40 }],
    roads: [{ untilM: 9_999_999, kind: 'urban' }],
    traffic: [],
    maneuvers: [
      { distanceM: 0, type: 'depart', likelyStop: false },
      { distanceM: 9_999_999, type: 'arrive', likelyStop: true },
    ],
    spacingM: 100,
    controls,
  });
}

describe('Drive-plan engine performance with dense traffic controls (~800 km / ~8,000 controls)', () => {
  const route = makeDenseControlRoute();

  it('re-plans for a red-chance / wait slider change quickly (no physics re-run)', () => {
    expect(route.trafficControls!.length).toBeGreaterThan(7_900);
    expect(route.lengthM).toBeGreaterThan(790_000);
    // First build simulates physics once; its time is the load-independent yardstick below.
    const firstT0 = performance.now();
    buildDrivePlan(route, CIVIC_2020, DEFAULT_STYLE, PRICES);
    const firstBuildMs = performance.now() - firstT0;
    const times: number[] = [];
    const settings = [0.1, 0.3, 0.5, 0.7, 0.9].map((redChance, i) => ({ ...DEFAULT_SIGNAL_SETTINGS, redChance, redWaitS: 20 + i * 15 }));
    for (const s of settings) {
      const t0 = performance.now();
      const plan = buildDrivePlan(route, CIVIC_2020, DEFAULT_STYLE, PRICES, s);
      times.push(performance.now() - t0);
      expect(Number.isFinite(plan.estimate.mpg)).toBe(true);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)];
    console.log(`[perf] slider re-plan (800 km, ${route.trafficControls!.length} controls): median=${median.toFixed(1)} ms, first build=${firstBuildMs.toFixed(1)} ms, runs=[${times.map((t) => t.toFixed(1)).join(', ')}] ms`);
    // Target ~100 ms on a dev machine. Under a loaded parallel test run wall time balloons for every test, so the
    // assertion that matters is relative: a slider re-plan must cost a small fraction of the physics build.
    if (median >= 150) expect(median).toBeLessThan(firstBuildMs * 0.35);
  });
});
