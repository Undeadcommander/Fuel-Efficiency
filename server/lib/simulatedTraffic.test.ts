import { describe, expect, it } from 'vitest';
import { makeSyntheticRoute } from '../../src/shared/fixtures/routes';
import { demandAt, localTimeAt, metroWeightAt, simulateTraffic, speedRatioForLevel, usTimeZoneAt } from './simulatedTraffic';

/** A 40 km Bay Area freeway (US-101 SF -> San Jose-ish). */
const FREEWAY = makeSyntheticRoute({
  id: 'fw',
  flavor: 'fastest',
  label: 'Freeway',
  anchors: [
    { lat: 37.7749, lng: -122.4194 },
    { lat: 37.56, lng: -122.3 },
    { lat: 37.44, lng: -122.16 },
  ],
  hills: [],
  baseElevationM: 0,
  speedLimitsMph: [{ untilM: Infinity, mph: 65 }],
  roads: [{ untilM: Infinity, kind: 'motorway' }],
  traffic: [],
  maneuvers: [{ distanceM: Infinity, type: 'arrive', likelyStop: true }],
  spacingM: 50,
});

/** 40 km of rural Nevada highway. */
const RURAL = makeSyntheticRoute({
  id: 'rural',
  flavor: 'fastest',
  label: 'US-50',
  anchors: [
    { lat: 39.3, lng: -117.0 },
    { lat: 39.3, lng: -116.54 },
  ],
  hills: [],
  baseElevationM: 1800,
  speedLimitsMph: [{ untilM: Infinity, mph: 70 }],
  roads: [{ untilM: Infinity, kind: 'rural' }],
  traffic: [],
  maneuvers: [{ distanceM: Infinity, type: 'arrive', likelyStop: true }],
  spacingM: 50,
});

describe('local time', () => {
  it('picks plausible US time zones', () => {
    expect(usTimeZoneAt({ lat: 37.77, lng: -122.42 })).toBe('America/Los_Angeles');
    expect(usTimeZoneAt({ lat: 33.45, lng: -112.07 })).toBe('America/Phoenix');
    expect(usTimeZoneAt({ lat: 39.74, lng: -104.99 })).toBe('America/Denver');
    expect(usTimeZoneAt({ lat: 41.88, lng: -87.63 })).toBe('America/Chicago');
    expect(usTimeZoneAt({ lat: 40.71, lng: -74.0 })).toBe('America/New_York');
    expect(usTimeZoneAt({ lat: 33.75, lng: -84.39 })).toBe('America/New_York');
    expect(usTimeZoneAt({ lat: 21.31, lng: -157.86 })).toBe('Pacific/Honolulu');
    expect(usTimeZoneAt({ lat: 61.22, lng: -149.9 })).toBe('America/Anchorage');
  });

  it('converts to local hour and weekday', () => {
    // 2026-12-04T01:30Z = Thu Dec 3, 17:30 in San Francisco.
    const t = localTimeAt(new Date('2026-12-04T01:30:00Z'), { lat: 37.77, lng: -122.42 });
    expect(t.weekday).toBe(4);
    expect(t.hour).toBeCloseTo(17.5, 6);
  });
});

describe('congestion model', () => {
  it('peaks at weekday rush hours and is quiet at night and on weekend mornings', () => {
    expect(demandAt({ hour: 8, weekday: 2 })).toBeGreaterThan(0.9);
    expect(demandAt({ hour: 17.3, weekday: 2 })).toBeGreaterThan(1);
    expect(demandAt({ hour: 3, weekday: 2 })).toBeLessThan(0.15);
    expect(demandAt({ hour: 8, weekday: 0 })).toBeLessThan(0.3);
    expect(metroWeightAt({ lat: 37.6, lng: -122.2 })).toBeGreaterThan(0.8);
    expect(metroWeightAt({ lat: 39.3, lng: -116.8 })).toBe(0.15);
  });

  it('maps congestion level to a bounded speed ratio', () => {
    expect(speedRatioForLevel(0.2)).toBe(1);
    expect(speedRatioForLevel(1)).toBeGreaterThan(0.35);
    expect(speedRatioForLevel(1)).toBeLessThan(0.7);
    expect(speedRatioForLevel(5)).toBeCloseTo(0.18, 2);
    for (let l = 0; l < 3; l += 0.1) expect(speedRatioForLevel(l + 0.1)).toBeLessThanOrEqual(speedRatioForLevel(l));
  });

  it('jams an urban freeway at weekday rush hour but not at 3 am', () => {
    const rush = simulateTraffic(FREEWAY, new Date('2026-12-04T01:30:00Z')); // Thu 17:30 PT
    const night = simulateTraffic(FREEWAY, new Date('2026-12-03T11:00:00Z')); // Thu 03:00 PT
    expect(rush.delayS).toBeGreaterThan(600);
    expect(rush.sections.length).toBeGreaterThan(0);
    expect(night.sections).toEqual([]);
    expect(night.delayS).toBe(0);
    for (const s of rush.sections) {
      expect(s.endDistanceM).toBeGreaterThan(s.startDistanceM);
      expect(s.delaySeconds).toBeGreaterThan(0);
      expect(['slow', 'queuing', 'stationary']).toContain(s.severity);
      expect(s.description).toMatch(/simulated/);
      expect(s.averageSpeedMs!).toBeLessThan(29.06);
    }
    // Free-flow ~24 min; simulated peak should stay plausible (< 2.5x).
    const freeFlowS = FREEWAY.lengthM / (29.06 * 0.97);
    expect(rush.delayS).toBeLessThan(freeFlowS * 1.5);
  });

  it('barely affects rural highways and is deterministic', () => {
    const t = new Date('2026-12-04T01:30:00Z');
    const a = simulateTraffic(RURAL, t);
    expect(a.delayS).toBeLessThan(30);
    expect(simulateTraffic(FREEWAY, t)).toEqual(simulateTraffic(FREEWAY, t));
  });
});
