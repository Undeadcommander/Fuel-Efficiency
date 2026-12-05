import { describe, expect, it } from 'vitest';
import { SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { CIVIC_2020, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { DriveFit, Prices, SpiritedDrive } from '../../shared/types';
import { carTraits } from './carTraits';
import { buildCautions } from './driveTips';
import { roadMetrics } from './fitModel';
import { personalizeDrives } from './personalize';
import {
  DEFAULT_DRIVE_PREFERENCES,
  DRIVE_PRESETS,
  MAX_PREFERENCE_POINTS,
  STOPS_NO_LIMIT,
  filterByPreferences,
  matchesPreset,
  preferenceFactors,
  sanitizePreferences,
  type DrivePreferences,
} from './preferences';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };
const DRIVES: SpiritedDrive[] = [SAMPLE_TWISTY_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_OPEN_ROAD_DRIVE];
const style = withExhilaration(DEFAULT_STYLE, 60);
const P = (o: Partial<DrivePreferences>): DrivePreferences => ({ ...DEFAULT_DRIVE_PREFERENCES, ...o });
const fitOf = (fits: DriveFit[], d: SpiritedDrive) => fits.find((f) => f.driveId === d.id)!;
const factors = (d: SpiritedDrive, p: DrivePreferences) => preferenceFactors(d, roadMetrics(d), p);
const withChar = (d: SpiritedDrive, c: Partial<SpiritedDrive['character']>): SpiritedDrive => ({ ...d, character: { ...d.character, ...c } });

describe('preferenceFactors', () => {
  it('technical prefers the twisty drive, flowing the sweeper one', () => {
    const tech = P({ roadCharacter: 'technical' });
    const flow = P({ roadCharacter: 'flowing' });
    const t = (p: DrivePreferences) => {
      const f = personalizeDrives(DRIVES, CIVIC_2020, style, PRICES, undefined, p);
      return fitOf(f, SAMPLE_TWISTY_DRIVE).fitScore - fitOf(f, SAMPLE_SWEEPER_DRIVE).fitScore;
    };
    expect(t(tech)).toBeGreaterThan(t(flow));
  });

  it('keeps total magnitude within the cap, all practical with pref- keys', () => {
    const harsh = P({ roadCharacter: 'technical', hills: 'flat', maxStopsPer10Mi: 0, highways: 'none' });
    const d = withChar(SAMPLE_OPEN_ROAD_DRIVE, { motorwayShare: 0.9, stopsPer10Km: 6, tightCornerShare: 0, elevationRangeM: 900, elevationGainM: 3000, maxGradePct: 9 });
    const f = factors(d, harsh);
    expect(f.length).toBeGreaterThan(0);
    expect(f.reduce((s, x) => s + Math.abs(x.points), 0)).toBeLessThanOrEqual(MAX_PREFERENCE_POINTS + 1e-9);
    for (const x of f) {
      expect(x.kind).toBe('practical');
      expect(x.key.startsWith('pref-')).toBe(true);
    }
  });

  it('emits nothing for neutral choices', () => {
    const neutral = P({ roadCharacter: 'mixed', hills: 'some', maxStopsPer10Mi: STOPS_NO_LIMIT, highways: 'ok' });
    for (const d of DRIVES) expect(factors(d, neutral)).toEqual([]);
  });

  it('has no hills factor when elevation is unknown', () => {
    const d = withChar(SAMPLE_TWISTY_DRIVE, { elevationKnown: false, elevationGainM: 0, elevationRangeM: 0, maxGradePct: 0 });
    for (const hills of ['flat', 'mountain'] as const) {
      expect(factors(d, P({ hills })).some((f) => f.key === 'pref-hills')).toBe(false);
    }
  });

  it('penalizes stops over the limit and motorway when avoided', () => {
    const d = withChar(SAMPLE_OPEN_ROAD_DRIVE, { stopsPer10Km: 5, motorwayShare: 0.5 });
    const f = factors(d, P({ maxStopsPer10Mi: 1, highways: 'none', roadCharacter: 'mixed' }));
    expect(f.find((x) => x.key === 'pref-stops')!.points).toBeLessThan(0);
    expect(f.find((x) => x.key === 'pref-highways')!.points).toBeLessThan(0);
  });

  it('scales the highway penalty: none > a little > ok', () => {
    const d = withChar(SAMPLE_OPEN_ROAD_DRIVE, { motorwayShare: 0.4 });
    const pts = (highways: 'none' | 'little' | 'ok') =>
      factors(d, P({ highways, roadCharacter: 'mixed', hills: 'some', maxStopsPer10Mi: STOPS_NO_LIMIT })).find((x) => x.key === 'pref-highways')?.points ?? 0;
    expect(pts('none')).toBeLessThan(pts('little'));
    expect(pts('little')).toBeLessThan(0);
    expect(pts('ok')).toBe(0);
    // A little highway is fine under 'little'.
    const light = withChar(SAMPLE_OPEN_ROAD_DRIVE, { motorwayShare: 0.1 });
    expect(factors(light, P({ highways: 'little' })).some((x) => x.key === 'pref-highways')).toBe(false);
  });

  it('rewards mountain terrain and penalizes it for flat', () => {
    const d = withChar(SAMPLE_TWISTY_DRIVE, { elevationKnown: true, elevationGainM: 3000, elevationRangeM: 800, maxGradePct: 10 });
    expect(factors(d, P({ hills: 'mountain' })).find((x) => x.key === 'pref-hills')!.points).toBeGreaterThan(0);
    expect(factors(d, P({ hills: 'flat' })).find((x) => x.key === 'pref-hills')!.points).toBeLessThan(0);
  });
});

describe('personalizeDrives with prefs', () => {
  it('is unchanged without prefs and changes reasons with them', () => {
    const a = personalizeDrives(DRIVES, CIVIC_2020, style, PRICES);
    const b = personalizeDrives(DRIVES, CIVIC_2020, style, PRICES, undefined, undefined);
    expect(b).toEqual(a);
    const c = personalizeDrives(DRIVES, CIVIC_2020, style, PRICES, undefined, P({ roadCharacter: 'technical', highways: 'none', maxStopsPer10Mi: 0 }));
    expect(c).not.toEqual(a);
  });
});

describe('filterByPreferences', () => {
  const fits = personalizeDrives(DRIVES, CIVIC_2020, style, PRICES);
  const mins = (d: SpiritedDrive) => fitOf(fits, d).timeS / 60;

  it('does not filter at the no-limit bounds', () => {
    const r = filterByPreferences(DRIVES, fits, P({ minMinutes: 15, maxMinutes: 240 }));
    expect(r.shown).toEqual(DRIVES);
    expect(r.hidden).toEqual([]);
  });

  it('reports too-short and too-long, preserving order', () => {
    const m = DRIVES.map(mins);
    const lo = Math.min(...m);
    const hi = Math.max(...m);
    const short = filterByPreferences(DRIVES, fits, P({ minMinutes: Math.ceil(hi) + 15 > 240 ? 240 : Math.ceil(hi) + 15, maxMinutes: 240 }));
    expect(short.hidden.every((h) => h.reason === 'too-short')).toBe(true);
    const long = filterByPreferences(DRIVES, fits, P({ minMinutes: 15, maxMinutes: 15 }));
    if (lo > 15) {
      expect(long.hidden).toHaveLength(DRIVES.length);
      expect(long.hidden.every((h) => h.reason === 'too-long')).toBe(true);
    }
  });

  it('hides out-and-back only when disallowed, first reason wins', () => {
    const oab = { ...SAMPLE_TWISTY_DRIVE, id: 'oab', shape: 'out-and-back' as const };
    const all = [oab, SAMPLE_SWEEPER_DRIVE];
    expect(filterByPreferences(all, [], P({ allowOutAndBack: true })).shown).toEqual(all);
    const r = filterByPreferences(all, [], P({ allowOutAndBack: false }));
    expect(r.shown).toEqual([SAMPLE_SWEEPER_DRIVE]);
    expect(r.hidden).toEqual([{ driveId: 'oab', reason: 'out-and-back' }]);
    const both = filterByPreferences([oab], [{ ...fitOf(fits, SAMPLE_TWISTY_DRIVE), driveId: 'oab', timeS: 600 }], P({ minMinutes: 60, allowOutAndBack: false }));
    expect(both.hidden[0].reason).toBe('too-short');
  });
});

describe('sanitizePreferences', () => {
  it('returns defaults for garbage', () => {
    for (const raw of [null, undefined, 5, 'x', [], {}]) expect(sanitizePreferences(raw)).toEqual(DEFAULT_DRIVE_PREFERENCES);
    expect(sanitizePreferences({ minMinutes: 'a', roadCharacter: 'wild', hills: 3, allowPopulated: 'yes', maxStopsPer10Mi: NaN })).toEqual(DEFAULT_DRIVE_PREFERENCES);
  });
  it('clamps, snaps and orders', () => {
    const s = sanitizePreferences({ minMinutes: -5, maxMinutes: 9999, maxStopsPer10Mi: 99 });
    expect(s.minMinutes).toBe(15);
    expect(s.maxMinutes).toBe(240);
    expect(s.maxStopsPer10Mi).toBe(STOPS_NO_LIMIT);
    expect(sanitizePreferences({ minMinutes: 100 }).minMinutes % 15).toBe(0);
    const swapped = sanitizePreferences({ minMinutes: 120, maxMinutes: 45 });
    expect(swapped.minMinutes).toBe(45);
    expect(swapped.maxMinutes).toBe(120);
  });
  it('round-trips valid prefs', () => {
    for (const p of DRIVE_PRESETS) expect(sanitizePreferences(JSON.parse(JSON.stringify(p.prefs)))).toEqual(p.prefs);
  });
});

describe('matchesPreset', () => {
  it('matches each preset and fails after a change', () => {
    for (const p of DRIVE_PRESETS) {
      expect(matchesPreset(p.prefs, p.id)).toBe(true);
      expect(matchesPreset({ ...p.prefs, allowPopulated: !p.prefs.allowPopulated }, p.id)).toBe(false);
    }
  });
});

describe('remote-area caution', () => {
  const long = (d: SpiritedDrive, share: number | undefined) => ({ ...d, route: { ...d.route, lengthM: 70_000 }, character: { ...d.character, populatedShare: share } });
  const cautions = (d: SpiritedDrive, v = CIVIC_2020) => buildCautions(d, roadMetrics(d), carTraits(v));
  const remote = (c: string[]) => c.filter((x) => x.startsWith('Long stretch far from towns'));

  it('adds a fuel caution last for a long remote drive', () => {
    const c = cautions(long(SAMPLE_SWEEPER_DRIVE, 0.01));
    expect(c[c.length - 1]).toBe('Long stretch far from towns: fuel stops are few and cell coverage can be patchy. Fill up first and watch for wildlife.');
  });
  it('uses charger wording for EVs', () => {
    expect(remote(cautions(long(SAMPLE_SWEEPER_DRIVE, 0.01), MODEL3_2022))[0]).toContain('chargers are few');
  });
  it('is absent when populated, short or unmeasured', () => {
    expect(remote(cautions(long(SAMPLE_SWEEPER_DRIVE, 0.2)))).toEqual([]);
    expect(remote(cautions(long(SAMPLE_SWEEPER_DRIVE, undefined)))).toEqual([]);
    const short = { ...long(SAMPLE_SWEEPER_DRIVE, 0.01), route: { ...SAMPLE_SWEEPER_DRIVE.route, lengthM: 20_000 } };
    expect(remote(cautions(short))).toEqual([]);
  });
});
