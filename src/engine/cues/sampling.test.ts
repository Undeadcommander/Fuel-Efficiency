import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import { makeSyntheticRoute } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { Prices, RoadSection, RouteCandidate, SpeedLimitSection } from '../../shared/types';
import { mphToMs } from '../../shared/units';
import { scoreRoutes } from '../routeScoring';
import { buildGrid, kindAt } from './sampling';

const PRICES: Prices = { gasUsdPerGal: 3.5, dieselUsdPerGal: 4, electricityUsdPerKwh: 0.18 };

function route(roadSections: RoadSection[], opts: { lengthM?: number; speedLimits?: SpeedLimitSection[] } = {}): RouteCandidate {
  const lengthM = opts.lengthM ?? 10000;
  const start = { lat: 37.44, lng: -122.14 };
  const r = makeSyntheticRoute({
    id: `r-${Math.random()}`,
    flavor: 'eco',
    label: 'x',
    anchors: [start, destination(start, 90, lengthM)],
    hills: [],
    baseElevationM: 20,
    speedLimitsMph: [{ untilM: lengthM, mph: 65 }],
    roads: [{ untilM: lengthM, kind: 'motorway' }],
    traffic: [],
    maneuvers: [
      { distanceM: 0, type: 'depart', likelyStop: false },
      { distanceM: lengthM, type: 'arrive', likelyStop: true },
    ],
  });
  return { ...r, roadSections, ...(opts.speedLimits ? { speedLimits: opts.speedLimits } : {}) };
}

const share = (flags: Uint8Array, g: { n: number; dist: Float64Array; lengthM: number }) => {
  let m = 0;
  for (let i = 0; i < g.n - 1; i++) if (flags[i]) m += g.dist[i + 1] - g.dist[i];
  return m / g.lengthM;
};

describe('buildGrid road sections: base partition + overlapping overlays', () => {
  it('sees a toll overlay on a motorway base without losing the motorway kind', () => {
    const r = route([
      { startDistanceM: 0, endDistanceM: 10000, kind: 'motorway' },
      { startDistanceM: 2000, endDistanceM: 5000, kind: 'toll' },
    ]);
    const g = buildGrid(r);
    expect(share(g.toll, g)).toBeCloseTo(0.3, 1);
    for (let i = 0; i < g.n; i++) expect(kindAt(g, i)).toBe('motorway');
    // No posted-limit data: the motorway default applies on the toll stretch too (not the 40 mph fallback).
    const noLimits = buildGrid({ ...r, speedLimits: [] });
    const mid = Math.round(3500 / noLimits.step);
    expect(noLimits.limit[mid]).toBeCloseTo(mphToMs(65), 6);
  });

  it('an overlay spanning two base kinds does not overwrite the base kind', () => {
    const r = route([
      { startDistanceM: 0, endDistanceM: 3000, kind: 'rural' },
      { startDistanceM: 3000, endDistanceM: 10000, kind: 'motorway' },
      { startDistanceM: 2000, endDistanceM: 5000, kind: 'toll' },
    ]);
    const g = buildGrid(r);
    expect(kindAt(g, Math.round(4000 / g.step))).toBe('motorway');
    expect(kindAt(g, Math.round(2500 / g.step))).toBe('rural');
    expect(g.toll[Math.round(2500 / g.step)]).toBe(1);
    expect(g.toll[Math.round(1000 / g.step)]).toBe(0);
    expect(g.toll[Math.round(6000 / g.step)]).toBe(0);
  });

  it('flags tunnel and unpaved overlays independently', () => {
    const r = route([
      { startDistanceM: 0, endDistanceM: 10000, kind: 'rural' },
      { startDistanceM: 1000, endDistanceM: 2000, kind: 'tunnel' },
      { startDistanceM: 1500, endDistanceM: 3000, kind: 'unpaved' },
    ]);
    const g = buildGrid(r);
    expect(g.tunnel[Math.round(1200 / g.step)]).toBe(1);
    expect(g.unpaved[Math.round(1200 / g.step)]).toBe(0);
    expect(g.unpaved[Math.round(2500 / g.step)]).toBe(1);
    expect(g.tunnel[Math.round(2500 / g.step)]).toBe(0);
  });

  it('feeds the toll share to scoring so avoidTolls penalises a toll route', () => {
    const plain = route([{ startDistanceM: 0, endDistanceM: 10000, kind: 'motorway' }]);
    const toll = {
      ...route([
        { startDistanceM: 0, endDistanceM: 10000, kind: 'motorway' },
        { startDistanceM: 2000, endDistanceM: 5000, kind: 'toll' },
      ]),
      id: 'toll',
    };
    const style = { ...withExhilaration(DEFAULT_STYLE, 25), preferences: { ...DEFAULT_STYLE.preferences, avoidTolls: true } };
    const scored = scoreRoutes([{ ...plain, id: 'plain' }, toll], CIVIC_2020, style, PRICES);
    const t = scored.find((s) => s.route.id === 'toll')!;
    expect(t.reasons.join(' ')).toMatch(/avoid tolls/);
    expect(scored.find((s) => s.route.id === 'plain')!.reasons.join(' ')).not.toMatch(/avoid tolls/);
    expect(scored[0].route.id).toBe('plain');
  });

  it('keeps matching a section at its exact end when a gap follows (speed limits)', () => {
    const lim = (a: number, b: number, mph: number): SpeedLimitSection => ({ startDistanceM: a, endDistanceM: b, limitMs: mphToMs(mph) });
    const rural: RoadSection[] = [{ startDistanceM: 0, endDistanceM: 10000, kind: 'rural' }];
    // Section ends exactly on a grid sample.
    const probe = buildGrid(route(rural));
    const iEnd = 50;
    const endM = probe.dist[iEnd];
    const g = buildGrid(route(rural, { speedLimits: [lim(0, endM, 35), lim(endM + 1000, 10000, 55)] }));
    expect(g.dist[iEnd]).toBeCloseTo(endM, 6);
    expect(g.limitKnown[iEnd]).toBe(1);
    expect(g.limit[iEnd]).toBeCloseTo(mphToMs(35), 6);
    // Contiguous boundary still moves on to the next section at its start.
    const c = buildGrid(route(rural, { speedLimits: [lim(0, endM, 35), lim(endM, 10000, 55)] }));
    expect(c.limit[iEnd]).toBeCloseTo(mphToMs(55), 6);
  });
});
