/** Personalization phase 4: owner tuning and the fuel-log correction. */
import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { FuelLogEntry, VehicleProfile } from '../../shared/types';
import { buildCoachReport, estimateStyle } from '../coach';
import { buildManualProfile, buildVehicleProfile } from '../vehicleProfile';
import { featureConfirmed, ifFeature, ratingSource, vehicleConfidence } from './confidence';
import rawSamples from './fixtures/epa-raw-samples.json';
import {
  KWH_PER_GGE,
  baseProfile,
  canRetune,
  carKey,
  cleanTuning,
  estimatesFor,
  fitRealWorld,
  tuneVehicle,
  usableEntries,
  withoutRealWorld,
} from './tuning';

const record = (category: string) => {
  const s = rawSamples.find((x) => x.category === category);
  if (!s) throw new Error(`no sample ${category}`);
  return mapEpaRecord(s.raw as Record<string, unknown>);
};
const epaCar = () => buildVehicleProfile(record('gas-compact-cvt'));
const manualCar = () =>
  buildManualProfile({
    year: 2027, make: 'Novus', model: 'Zephyr', powertrain: 'electric', transmission: 'single-speed', drivetrain: 'rwd',
    vehicleClass: 'midsize', cityMpg: 130, highwayMpg: 115,
  });
const entry = (distanceMi: number, amount: number, expectedMpg: number, unit: 'gal' | 'kWh' = 'gal'): FuelLogEntry => ({
  id: `${distanceMi}-${amount}`,
  date: '2026-12-01',
  kind: 'fill-up',
  distanceMi,
  amount,
  unit,
  expectedMpg,
});
/** Unrounded expected combined MPG at Balanced. */
const combined = (v: VehicleProfile) => {
  const e = estimateStyle(v, 50).expectedMpg;
  return 1 / (0.55 / e.city + 0.45 / e.highway);
};

describe('carKey', () => {
  it('stays the same through VIN decodes and tuning', () => {
    const v = epaCar();
    const vin = buildVehicleProfile(record('gas-compact-cvt'), { horsepower: 158, displacementL: 2.0 });
    const tuned = tuneVehicle(v, { curbWeightLb: 2900, regen: 'none' });
    expect(carKey(vin)).toBe(carKey(v));
    expect(carKey(tuned)).toBe(carKey(v));
    expect(carKey(manualCar())).toBe('manual-2027-novus-zephyr');
  });
});

describe('tuneVehicle', () => {
  it('rebuilds an EPA car around the owner’s weight and horsepower and raises the tier', () => {
    const v = epaCar();
    expect(vehicleConfidence(v).tier).toBe(1);
    const t = tuneVehicle(v, { curbWeightLb: 2900, horsepower: 158 });
    expect(t.provenance).toMatchObject({ massKg: 'owner', peakPowerKw: 'owner' });
    expect(Math.round(t.peakPowerKw / 0.7457)).toBe(158);
    expect(t.massKg).toBeGreaterThan(1300);
    expect(t.id).not.toBe(v.id);
    expect(t.selection).toEqual(v.selection);
    expect(vehicleConfidence(t)).toMatchObject({ tier: 2, label: 'Tuned to your car' });
    // The ratings still match EPA's: the rebuild recalibrates around the new mass.
    expect(t.ratedCombinedMpg).toBe(v.ratedCombinedMpg);
  });

  it('is idempotent and reversible', () => {
    const v = epaCar();
    const t1 = tuneVehicle(v, { curbWeightLb: 2900, horsepower: 158, tires: 'winter' });
    const t2 = tuneVehicle(t1, { curbWeightLb: 2900, horsepower: 158, tires: 'winter' });
    expect(t2.id).toBe(t1.id);
    expect(t2.constantSpeedConsumption).toEqual(t1.constantSpeedConsumption);
    const back = tuneVehicle(t2, undefined);
    expect(back.id).toBe(v.id);
    expect(back.massKg).toBe(v.massKg);
    expect(back.constantSpeedConsumption).toEqual(v.constantSpeedConsumption);
    expect(back.tuning).toBeUndefined();
  });

  it('keeps a VIN decode through tuning', () => {
    const vin = buildVehicleProfile(record('gas-compact-cvt'), { horsepower: 158, displacementL: 2.0 });
    const viaVin = { ...vin, selection: { ...vin.selection, source: 'vin' as const, vin: '1HGBH41JXMN109186' } };
    const t = tuneVehicle(viaVin, { regen: 'none', ecoMode: true });
    expect(t.provenance?.peakPowerKw).toBe('vin');
    expect(t.selection.vin).toBe('1HGBH41JXMN109186');
    // VIN power + confirmed features reach tier 2 (design doc: weight *or* features).
    expect(vehicleConfidence(t).tier).toBe(2);
    expect(baseProfile(t).buildInput?.vin?.horsepower).toBe(158);
  });

  it('never rebuilds a VIN car saved before phase 4 (its VIN facts weren’t stored)', () => {
    const vin = buildVehicleProfile(record('gas-compact-cvt'), { horsepower: 158, displacementL: 2.0 });
    const old: VehicleProfile = { ...vin, buildInput: undefined, selection: { ...vin.selection, source: 'vin', vin: '1HGBH41JXMN109186' } };
    expect(canRetune(old)).toBe(false);
    const t = tuneVehicle(old, { horsepower: 200, ecoMode: true });
    expect(t.peakPowerKw).toBe(vin.peakPowerKw);
    expect(t.provenance?.peakPowerKw).toBe('vin');
    expect(vehicleConfidence(t).tier).toBe(2);
  });

  it('rebuilds a manual car with the owner’s weight, keeping what they typed before', () => {
    const v = manualCar();
    const t = tuneVehicle(v, { curbWeightLb: 4000, horsepower: 280 });
    expect(t.provenance).toMatchObject({ massKg: 'owner', peakPowerKw: 'owner', ratings: 'owner' });
    expect(t.ratedCityMpg).toBe(130);
    expect(vehicleConfidence(t).tier).toBe(2);
  });

  it('applies feature answers to the advice wording', () => {
    const v = manualCar();
    expect(featureConfirmed(v, 'one-pedal')).toBe(false);
    const t = tuneVehicle(v, { regen: 'one-pedal', autoHold: false });
    expect(t.provenance?.features).toBe('owner');
    expect(featureConfirmed(t, 'one-pedal')).toBe(true);
    expect(featureConfirmed(t, 'regen-levels')).toBe(true);
    expect(ifFeature(t, 'auto-hold', 'direct', 'conditional', 'absent')).toBe('absent');
    expect(ifFeature(t, 'adaptive-cruise', 'direct', 'conditional', 'absent')).toBe('conditional');
    const text = buildCoachReport(t, DEFAULT_STYLE).tips.map((x) => x.title).join('\n');
    expect(text).toMatch(/Use one-pedal or strong regen/);
  });

  it('keeps mileage as rated on all-season or performance tires, but remembers the choice', () => {
    const v = epaCar();
    for (const tires of ['all-season', 'performance'] as const) {
      const t = tuneVehicle(v, { tires });
      expect(t.tuning?.tires).toBe(tires);
      expect(t.realWorldFactor ?? 1).toBe(1);
      expect(combined(t)).toBeCloseTo(combined(v), 9);
      expect(t.assumptions.join(' ')).not.toMatch(/roll harder/);
    }
    expect(cleanTuning({ tires: 'racing-slicks' as never })).toBeUndefined();
  });

  it('lowers mileage a little on winter or all-terrain tires', () => {
    const v = epaCar();
    const winter = tuneVehicle(v, { tires: 'winter' });
    const at = tuneVehicle(v, { tires: 'all-terrain' });
    expect(winter.realWorldFactor).toBe(0.96);
    expect(winter.provenance?.realWorld).toBe('owner');
    expect(combined(winter)).toBeLessThan(combined(v));
    expect(combined(at)).toBeLessThan(combined(winter));
    expect(withoutRealWorld(winter).constantSpeedConsumption).toEqual(
      v.constantSpeedConsumption.map((p) => ({ ...p, per100km: expect.closeTo(p.per100km, 9) })),
    );
    // Tires don't make the numbers exact.
    expect(vehicleConfidence(winter).tier).toBe(1);
  });

  it('works on profiles without a build source (fixtures, old saves), except for weight and horsepower', () => {
    expect(canRetune(CIVIC_2020)).toBe(false);
    const t = tuneVehicle(CIVIC_2020, { curbWeightLb: 3000, regen: 'none', tires: 'winter' });
    expect(t.massKg).toBe(CIVIC_2020.massKg);
    expect(t.tuning?.regen).toBe('none');
    expect(t.assumptions[0]).toMatch(/Tires/);
    expect(t.assumptions.some((a) => /could not be applied/.test(a))).toBe(true);
    const back = baseProfile(t);
    expect(back.id).toBe(CIVIC_2020.id);
    expect(back.assumptions).toEqual(CIVIC_2020.assumptions);
    // Re-tuning doesn't pile up notes (or duplicate React keys).
    const again = tuneVehicle(t, { regen: 'fixed', tires: 'winter' });
    expect(new Set(again.assumptions).size).toBe(again.assumptions.length);
    expect(again.assumptions.filter((a) => /^Tires: winter/.test(a))).toHaveLength(1);
    expect(again.id).toMatch(/^[^]*-t[0-9a-z]+$/);
    expect(again.id.match(/-t[0-9a-z]+/g)).toHaveLength(1);
    expect(back.constantSpeedConsumption[2].per100km).toBeCloseTo(CIVIC_2020.constantSpeedConsumption[2].per100km, 9);
  });

  it('gives the estimates and provenance sources for the panel’s placeholders', () => {
    const e = estimatesFor(tuneVehicle(epaCar(), { curbWeightLb: 2500 }));
    expect(e.curbWeightLb).toBe(estimatesFor(epaCar()).curbWeightLb); // from the untuned car
    expect(e.curbWeightLb % 10).toBe(0);
    expect(e.horsepower).toBeGreaterThan(80);
    expect(e.weightSource).toBe('estimate');
    expect(e.powerSource).toBe('estimate');

    const ev = estimatesFor(buildVehicleProfile(record('ev-sedan')));
    expect(ev.weightSource).toBe('estimate');
    expect(ev.powerSource).toBe('epa');

    const vinCar = buildVehicleProfile(record('gas-midsize-8at'), { horsepower: 203, displacementL: 2.5 });
    const vinEst = estimatesFor(tuneVehicle(vinCar, { horsepower: 250 }));
    expect(vinEst.powerSource).toBe('vin');
    expect(vinEst.horsepower).toBe(203);
  });
});

describe('fuel-log correction', () => {
  it('needs three usable entries', () => {
    expect(fitRealWorld([])).toEqual({ used: 0, needed: 3 });
    expect(fitRealWorld([entry(300, 10, 30), entry(300, 10, 30)])).toEqual({ used: 2, needed: 1 });
  });

  it('fits total expected fuel over total used, bounded to 15%', () => {
    const tenPctBetter = [entry(330, 10, 30), entry(330, 10, 30), entry(330, 10, 30)];
    expect(fitRealWorld(tenPctBetter).factor).toBeCloseTo(1.1, 6);
    const muchBetter = [entry(450, 10, 30), entry(450, 10, 30), entry(450, 10, 30)];
    expect(fitRealWorld(muchBetter)).toMatchObject({ factor: 1.15, raw: expect.closeTo(1.5, 6) });
  });

  it('leaves out entries that look like typos and converts kWh', () => {
    const log = [entry(300, 10, 30), entry(300, 10, 30), entry(300, 1, 30), entry(300, 10, 30)];
    expect(usableEntries(log)).toHaveLength(3);
    expect(fitRealWorld(log).factor).toBeCloseTo(1, 6);
    const ev = [1, 2, 3].map(() => entry(300, (300 / 120) * KWH_PER_GGE, 120, 'kWh'));
    expect(fitRealWorld(ev).factor).toBeCloseTo(1, 6);
  });

  it('corrects the model and reaches tier 3 on a specified car', () => {
    const v = tuneVehicle(epaCar(), { curbWeightLb: 2900, horsepower: 158 });
    const exp = combined(v);
    const log = [1, 2, 3].map(() => entry(300, 300 / (exp * 0.92), exp));
    const t = tuneVehicle(v, v.tuning, log);
    expect(t.realWorldFactor).toBeCloseTo(0.92, 6);
    expect(t.provenance?.realWorld).toBe('learned');
    expect(vehicleConfidence(t)).toMatchObject({ tier: 3 });
    expect(combined(t) / combined(withoutRealWorld(t))).toBeCloseTo(0.92, 1);
    expect(t.assumptions[0]).toMatch(/fuel log \(3 entries\) shows about 8% worse/);
    // The log replaces the tire guess.
    expect(tuneVehicle(v, { ...v.tuning, tires: 'winter' }, log).realWorldFactor).toBeCloseTo(0.92, 6);
  });

  it('counts a log that matches the ratings exactly as learned (tier 3), and stays idempotent', () => {
    const v = tuneVehicle(epaCar(), { curbWeightLb: 2900, horsepower: 158 });
    const exp = combined(v);
    const log = [1, 2, 3].map(() => entry(300, 300 / exp, exp));
    const t = tuneVehicle(v, v.tuning, log);
    expect(t.realWorldFactor).toBeUndefined();
    expect(t.provenance?.realWorld).toBe('learned');
    expect(vehicleConfidence(t).tier).toBe(3);
    expect(t.assumptions[0]).toMatch(/matches the ratings/);
    expect(t.constantSpeedConsumption).toEqual(v.constantSpeedConsumption);
    const again = tuneVehicle(t, v.tuning, log);
    expect(again.id).toBe(t.id);
    expect(again.assumptions).toEqual(t.assumptions);
    // A fourth entry changes the id, so the "(N entries)" note refreshes on screen.
    expect(tuneVehicle(v, v.tuning, [...log, entry(200, 200 / exp, exp)]).id).not.toBe(t.id);
    expect(baseProfile(t).provenance?.realWorld).toBeUndefined();
  });
});

describe('a car saved before provenance was recorded', () => {
  const log = [1, 2, 3].map(() => entry(300, 10, 33));
  it.each<[string, Parameters<typeof tuneVehicle>[1], FuelLogEntry[]?]>([
    ['three fill-ups', undefined, log],
    ['a tire change', { tires: 'winter' }],
    ['a feature answer', { ecoMode: true }],
  ])('keeps its rated advice after %s', (_what, tuning, entries) => {
    // One that can be rebuilt from its EPA record, and one that can't (an old VIN decode).
    const epa = { ...epaCar(), provenance: undefined };
    const vin = { ...epa, selection: { ...epa.selection, source: 'vin' as const }, buildInput: undefined };
    expect([canRetune(epa), canRetune(vin)]).toEqual([true, false]);
    for (const old of [CIVIC_2020, epa, vin]) {
      const before = vehicleConfidence(old);
      expect(before.label).toMatch(/^Based on /);
      const once = tuneVehicle(old, tuning, entries);
      expect(vehicleConfidence(once)).toMatchObject({ tier: 1, label: before.label });
      // Tuned again, as on every later change: nothing more to change.
      const twice = tuneVehicle(once, tuning, entries);
      expect(vehicleConfidence(twice)).toEqual(vehicleConfidence(once));
      expect(twice.provenance).toEqual(once.provenance);
      expect(twice.id).toBe(once.id);
    }
  });

  it('gives an electric car its rated motor power back the first time', () => {
    const old = { ...buildVehicleProfile(record('ev-suv')), provenance: undefined };
    const once = tuneVehicle(old, { ecoMode: true });
    expect(once.provenance).toMatchObject({ ratings: 'epa', features: 'owner' });
    expect(vehicleConfidence(tuneVehicle(once, { ecoMode: true }))).toEqual(vehicleConfidence(once));
  });

  it('never lifts a car without ratings, or of an unknown type, above general advice', () => {
    const unrated = buildManualProfile({
      year: 2027, make: 'Novus', model: 'Zephyr', powertrain: 'hybrid', transmission: 'cvt', drivetrain: 'awd', vehicleClass: 'suv-small',
    });
    // Legacy unrated manual car saved before provenance and buildInput existed.
    const legacyUnratedManual: VehicleProfile = { ...unrated, provenance: undefined, buildInput: undefined };
    const zeroMpgEpa = buildVehicleProfile({ ...record('gas-compact-cvt'), cityMpg: 0, highwayMpg: 0, combinedMpg: 0 });
    const unknown = buildVehicleProfile({ ...record('gas-compact-cvt'), atvType: 'Ammonia' });
    expect(canRetune(legacyUnratedManual)).toBe(false);
    expect(vehicleConfidence(legacyUnratedManual)).toMatchObject({ tier: 0, numbers: 'general', upgrade: { id: 'enter-ratings' } });
    expect(ratingSource(legacyUnratedManual)).toBe('estimated');
    for (const v of [unrated, legacyUnratedManual, zeroMpgEpa, unknown]) {
      for (const [tuning, entries] of [
        [undefined, log],
        [{ tires: 'winter' }, undefined],
        [{ ecoMode: true }, undefined],
      ] as Array<[Parameters<typeof tuneVehicle>[1], FuelLogEntry[]?]>) {
        const once = tuneVehicle(v, tuning, entries);
        const twice = tuneVehicle(once, tuning, entries);
        expect(vehicleConfidence(once)).toMatchObject({ tier: 0, numbers: 'general' });
        expect(vehicleConfidence(twice)).toMatchObject({ tier: 0, numbers: 'general' });
        expect(vehicleConfidence(twice).label).not.toMatch(/^Based on /);
      }
    }
    expect(tuneVehicle(tuneVehicle(zeroMpgEpa, { ecoMode: true }), { ecoMode: true }).provenance?.ratings).toBe('class-default');
    // Previous-build serialized save where `v.epa` already held the 25/25/25 fallback values.
    const prevZeroSave: VehicleProfile = { ...zeroMpgEpa, epa: { ...zeroMpgEpa.epa!, cityMpg: 25, highwayMpg: 25, combinedMpg: 25 } };
    const prevZeroTuned = tuneVehicle(prevZeroSave, { ecoMode: true });
    expect(prevZeroTuned.provenance?.ratings).toBe('class-default');
    expect(vehicleConfidence(prevZeroTuned)).toMatchObject({ tier: 0, numbers: 'general' });
    expect(tuneVehicle(prevZeroTuned, { ecoMode: true, curbWeightLb: 3000 }).provenance?.ratings).toBe('class-default');
    const partialEpa = buildVehicleProfile({ ...record('gas-compact-cvt'), cityMpg: 0 });
    expect(tuneVehicle(tuneVehicle(partialEpa, { ecoMode: true }), { ecoMode: true }).provenance?.ratings).toBe('derived');
    const prevPartialSave: VehicleProfile = {
      ...partialEpa,
      epa: { ...partialEpa.epa!, cityMpg: partialEpa.ratedCombinedMpg },
    };
    expect(tuneVehicle(prevPartialSave, { ecoMode: true, curbWeightLb: 3000 }).provenance?.ratings).toBe('derived');
  });
});

describe('feature answers', () => {
  it('keeps Eco and Sport separate', () => {
    const v = tuneVehicle(epaCar(), { ecoMode: true, sportMode: false });
    expect(ifFeature(v, 'eco-mode', 'eco', 'maybe', 'no')).toBe('eco');
    expect(ifFeature(v, 'sport-mode', 'sport', 'maybe', 'no')).toBe('no');
    expect(ifFeature(tuneVehicle(epaCar(), { ecoMode: false }), 'sport-mode', 'sport', 'maybe', 'no')).toBe('maybe');
  });

  it('offers no fuel-log prompt for a tuned hydrogen car (the log doesn’t take hydrogen)', () => {
    const t = tuneVehicle(buildVehicleProfile(record('hydrogen')), { curbWeightLb: 4100, horsepower: 182 });
    expect(vehicleConfidence(t).tier).toBe(2);
    expect(vehicleConfidence(t).upgrade).toBeUndefined();
  });
});

describe('cleanTuning', () => {
  it('drops answers it can’t trust', () => {
    expect(cleanTuning({ curbWeightLb: 50, horsepower: 9_999, regen: 'warp' as never, ecoMode: 'yes' as never })).toBeUndefined();
    expect(cleanTuning({ curbWeightLb: 3_412.6, sportMode: false })).toEqual({ curbWeightLb: 3_413, sportMode: false });
  });
});

describe('advice once the owner has answered', () => {
  it('drops the hedge when the owner says the car lacks a feature', () => {
    const ev = buildManualProfile({
      year: 2027, make: 'Novus', model: 'Zephyr', powertrain: 'electric', transmission: 'single-speed', drivetrain: 'rwd',
      vehicleClass: 'midsize', cityMpg: 130, highwayMpg: 115, horsepower: 280, curbWeightLb: 4000,
    });
    const hedged = buildCoachReport(ev, DEFAULT_STYLE).tips.map((x) => x.body).join('\n');
    expect(hedged).toMatch(/If your car has a one-pedal/);
    const fixed = tuneVehicle(ev, { regen: 'fixed' });
    const text = buildCoachReport(fixed, DEFAULT_STYLE).tips.map((x) => x.body).join('\n');
    expect(text).not.toMatch(/one-pedal/i);
    expect(text).toMatch(/Regen makes smooth driving easy/);
  });
});
