import { destination } from '../shared/geo';
import { makeSyntheticRoute } from '../shared/fixtures/routes';
import type { RouteCandidate, RouteFlavor, TrafficControl } from '../shared/types';
import { mphToMs } from '../shared/units';

export function makePerfLongRoute(id: string, flavor: RouteFlavor, latOffset = 0, extraDistM = 0): RouteCandidate {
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

/** ~800 km of arterial road with ~8,000 traffic controls (one every ~100 m). */
export function makeDenseControlRoute(): RouteCandidate {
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
