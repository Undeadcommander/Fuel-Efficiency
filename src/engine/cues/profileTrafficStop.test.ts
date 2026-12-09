import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import { makeSyntheticRoute } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { getPhysicsModel } from '../physics';
import { routeFeatures } from '../routePlan';
import { planSpeeds, typicalConfig } from './profile';
import { gridIndex } from './sampling';

describe('typical-driver stop-and-go waves keep stops inside the queue', () => {
  it('still stops at a stop sign that sits inside a queuing section', () => {
    const lengthM = 3000;
    const start = { lat: 37.44, lng: -122.14 };
    const route = makeSyntheticRoute({
      id: 'queue-stop',
      flavor: 'eco',
      label: 'x',
      anchors: [start, destination(start, 90, lengthM)],
      hills: [],
      baseElevationM: 20,
      speedLimitsMph: [{ untilM: lengthM, mph: 35 }],
      roads: [{ untilM: lengthM, kind: 'urban' }],
      traffic: [{ startDistanceM: 200, endDistanceM: 1400, delaySeconds: 200, severity: 'queuing', averageSpeedMs: 3 }],
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false },
        { distanceM: 840, type: 'turn-right', likelyStop: true },
        { distanceM: lengthM, type: 'arrive', likelyStop: true },
      ],
    });
    const f = routeFeatures(route);
    expect(f.inputs.trafficWaves.length).toBe(1);
    const i = gridIndex(f.grid, 840);
    expect(f.stops.some((s) => Math.abs(s.idx - i) <= 2)).toBe(true);
    const model = getPhysicsModel(CIVIC_2020);
    const plan = planSpeeds(f.inputs, model, typicalConfig(model));
    expect(plan.cap[i]).toBe(0);
    expect(plan.v[i]).toBeLessThan(0.5);
  });
});
