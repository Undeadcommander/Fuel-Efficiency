import { describe, expect, it } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from './fixtures/routes';
import { FIXTURE_VEHICLES } from './fixtures/vehicles';
import { pointAtDistance } from './geo';
import { DEFAULT_STYLE, levelForExhilaration, styleDynamics, styleToWeights, withExhilaration } from './style';
import { lPer100kmToMpg, mpgToLPer100km, mphToMs, msToMph } from './units';

describe('style math', () => {
  it('weights always sum to 1 and move from fuel to fun', () => {
    for (const x of [0, 25, 50, 75, 100]) {
      const w = styleToWeights(withExhilaration(DEFAULT_STYLE, x));
      expect(w.fuel + w.time + w.fun).toBeCloseTo(1, 9);
      expect(Math.min(w.fuel, w.time, w.fun)).toBeGreaterThan(0);
    }
    const eco = styleToWeights(withExhilaration(DEFAULT_STYLE, 0));
    const fun = styleToWeights(withExhilaration(DEFAULT_STYLE, 100));
    expect(eco.fuel).toBeGreaterThan(fun.fuel);
    expect(fun.fun).toBeGreaterThan(eco.fun);
  });

  it('never plans cruising above the posted limit', () => {
    for (const x of [0, 50, 100]) {
      expect(styleDynamics(withExhilaration(DEFAULT_STYLE, x)).maxCruiseFractionOfLimit).toBeLessThanOrEqual(1);
    }
  });

  it('maps exhilaration to the nearest preset', () => {
    expect(levelForExhilaration(0).id).toBe('hypermile');
    expect(levelForExhilaration(60).id).toBe('balanced');
    expect(levelForExhilaration(90).id).toBe('exhilarating');
  });
});

describe('units', () => {
  it('round-trips speed and consumption', () => {
    expect(msToMph(mphToMs(55))).toBeCloseTo(55, 9);
    expect(lPer100kmToMpg(mpgToLPer100km(33))).toBeCloseTo(33, 9);
  });
});

describe('fixtures', () => {
  it('vehicles have ascending consumption curves with >= 6 points', () => {
    for (const v of FIXTURE_VEHICLES) {
      expect(v.constantSpeedConsumption.length).toBeGreaterThanOrEqual(6);
      const speeds = v.constantSpeedConsumption.map((p) => p.speedKmh);
      expect([...speeds].sort((a, b) => a - b)).toEqual(speeds);
    }
  });

  it('sample routes are well-formed', () => {
    for (const r of SAMPLE_ROUTE_RESPONSE.candidates) {
      expect(r.points.length).toBeGreaterThan(100);
      expect(r.points.at(-1)!.distanceM).toBeCloseTo(r.lengthM, 6);
      for (let i = 1; i < r.points.length; i++) expect(r.points[i].distanceM).toBeGreaterThanOrEqual(r.points[i - 1].distanceM);
      expect(r.speedLimits.at(-1)!.endDistanceM).toBeCloseTo(r.lengthM, 6);
      expect(r.maneuvers.at(-1)!.type).toBe('arrive');
      const mid = pointAtDistance(r.points, r.lengthM / 2);
      expect(Number.isFinite(mid.lat) && Number.isFinite(mid.lng)).toBe(true);
    }
  });
});
