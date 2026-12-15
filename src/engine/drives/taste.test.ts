import { describe, expect, it } from 'vitest';
import type { DriveRating, DriveTag } from '../../shared/api';
import { SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { driveKey } from '../../shared/myDrive';
import { DEFAULT_STYLE } from '../../shared/style';
import type { RoadCharacter, SpiritedDrive } from '../../shared/types';
import { DEFAULT_PRICES } from '../../state/store';
import { personalizeDrives } from './personalize';
import { DEFAULT_DRIVE_PREFERENCES } from './preferences';
import { learnTaste, MIN_TASTE_RATINGS, suggestPreference, TASTE_MAX_POINTS, tasteFactor, tasteFeatures, type RatedDrive } from './taste';

const rating = (stars: DriveRating['stars'], tags: DriveTag[] = []): DriveRating => ({ stars, tags, at: 1 });
/** A distinct drive (its own path, so its own driveKey) with the given road character. */
const withChar = (d: SpiritedDrive, over: Partial<RoadCharacter>, id: string): SpiritedDrive => {
  const shift = [...id].reduce((a, c) => a + c.charCodeAt(0), 0) * 1e-3;
  return { ...d, id, route: { ...d.route, points: d.route.points.map((p) => ({ ...p, lat: p.lat + shift })) }, character: { ...d.character, ...over } };
};
const rated = (d: SpiritedDrive, r: DriveRating): RatedDrive => ({ id: driveKey(d), character: d.character, lengthM: d.route.lengthM, rating: r });

const TIGHT = (i: number) => withChar(SAMPLE_TWISTY_DRIVE, { tightCornerShare: 0.6 + i * 0.05, sweeperShare: 0.2 }, `t${i}`);
const OPEN = (i: number) => withChar(SAMPLE_OPEN_ROAD_DRIVE, { tightCornerShare: 0.02 + i * 0.01, sweeperShare: 0.3 }, `o${i}`);

describe('taste', () => {
  it('features sit near 0 for an ordinary back road and saturate at ±1', () => {
    const f = tasteFeatures({ ...SAMPLE_TWISTY_DRIVE.character, tightCornerShare: 0.25, urbanShare: 1 }, 10_000);
    expect(f.tight).toBeCloseTo(0);
    expect(f.busy).toBe(1);
  });

  it('says nothing until there are enough ratings', () => {
    const model = learnTaste([rated(TIGHT(0), rating(5)), rated(OPEN(0), rating(1))]);
    expect(MIN_TASTE_RATINGS).toBe(3);
    expect(tasteFactor(TIGHT(9), model)).toBeUndefined();
  });

  it('learns that tight roads are liked and scores a new tight drive up, an open one down', () => {
    const model = learnTaste([rated(TIGHT(0), rating(5)), rated(TIGHT(1), rating(5)), rated(OPEN(0), rating(1)), rated(OPEN(1), rating(2))]);
    expect(model.weights.tight).toBeGreaterThan(0.3);
    const up = tasteFactor(TIGHT(5), model)!;
    const down = tasteFactor(OPEN(5), model)!;
    expect(up.points).toBeGreaterThan(0);
    expect(down.points).toBeLessThan(0);
    expect(up.kind).toBe('practical');
    expect(up.text).toMatch(/tight, technical/);
    expect(up.text).toMatch(/4 ratings/);
    for (const f of [up, down]) expect(Math.abs(f.points)).toBeLessThanOrEqual(TASTE_MAX_POINTS);
  });

  it('a drive already rated carries its own rating', () => {
    const t = TIGHT(0);
    const model = learnTaste([rated(t, rating(1))]);
    const f = tasteFactor(t, model, driveKey(t))!;
    expect(f.points).toBe(-TASTE_MAX_POINTS);
    expect(f.text).toBe('You rated this drive 1★.');
  });

  it('tags push their feature even with middling stars', () => {
    const busy = (i: number) => withChar(SAMPLE_SWEEPER_DRIVE, { urbanShare: 0.5 + i * 0.05 }, `b${i}`);
    const model = learnTaste([0, 1, 2].map((i) => rated(busy(i), rating(3, ['too-busy']))));
    expect(model.weights.busy).toBeLessThan(0);
  });

  it('suggests a preference change once the pattern is strong, unless dismissed or already set', () => {
    const model = learnTaste([0, 1, 2, 3, 4].map((i) => rated(TIGHT(i), rating(5, ['great-roads']))));
    const s = suggestPreference(model, DEFAULT_DRIVE_PREFERENCES, []);
    expect(s?.change).toEqual({ roadCharacter: 'technical' });
    expect(suggestPreference(model, DEFAULT_DRIVE_PREFERENCES, [s!.id])?.id).not.toBe(s!.id);
    expect(suggestPreference(model, { ...DEFAULT_DRIVE_PREFERENCES, roadCharacter: 'technical' }, [])?.id).not.toBe('character-technical');
  });

  it('feeds personalizeDrives as a capped practical factor, shown on the fit', () => {
    const model = learnTaste([rated(TIGHT(0), rating(5)), rated(TIGHT(1), rating(5)), rated(OPEN(0), rating(1)), rated(OPEN(1), rating(1))]);
    const drives = [TIGHT(7), OPEN(7)];
    const plain = personalizeDrives(drives, CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES);
    const tasted = personalizeDrives(drives, CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES, undefined, undefined, model);
    const fit = (list: typeof plain, id: string) => list.find((f) => f.driveId === id)!;
    expect(fit(tasted, 't7').fitScore).toBeGreaterThanOrEqual(fit(plain, 't7').fitScore);
    expect(fit(tasted, 'o7').fitScore).toBeLessThanOrEqual(fit(plain, 'o7').fitScore);
    expect(fit(tasted, 't7').taste?.text).toMatch(/taste/);
    expect(fit(plain, 't7').taste).toBeUndefined();
  });
});
