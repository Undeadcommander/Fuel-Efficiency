import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { buildManualProfile, buildVehicleProfile } from '../vehicleProfile';
import {
  EXACT,
  approxFeet,
  approxPercent,
  approxPower,
  approxRpm,
  approxRpmBand,
  approxSeconds,
  approxWeightLb,
  bandText,
  costBand,
  fuelBand,
  ifFeature,
  rangeText,
  ratingSource,
  vehicleConfidence,
} from './confidence';
import rawSamples from './fixtures/epa-raw-samples.json';

const record = (category: string) => {
  const s = rawSamples.find((x) => x.category === category);
  if (!s) throw new Error(`no sample ${category}`);
  return mapEpaRecord(s.raw as Record<string, unknown>);
};

const manual = (extra: Partial<Parameters<typeof buildManualProfile>[0]> = {}) =>
  buildManualProfile({
    year: 2027, make: 'Novus', model: 'Zephyr', powertrain: 'hybrid', transmission: 'cvt', drivetrain: 'awd', vehicleClass: 'suv-small',
    ...extra,
  });

describe('vehicleConfidence tiers', () => {
  it('rates an EPA listing tier 1 with estimated weight and power', () => {
    const c = vehicleConfidence(buildVehicleProfile(record('gas-compact-cvt')));
    expect(c).toMatchObject({ tier: 1, name: 'Rated', numbers: 'range', label: 'Based on EPA ratings; weight and power estimated' });
    expect(c.upgrade).toMatchObject({ id: 'tune', label: 'Tune for my car', raisesTier: true });
  });

  it('notes VIN power but stays tier 1 until the weight is confirmed', () => {
    const c = vehicleConfidence(buildVehicleProfile(record('gas-compact-cvt'), { horsepower: 158, displacementL: 2.0 }));
    expect(c.tier).toBe(1);
    expect(c.label).toBe('Based on EPA ratings and your VIN; weight estimated');
    expect(c.upgrade).toMatchObject({ id: 'tune', detail: expect.stringMatching(/^Add the curb weight, or say which regen/) });
  });

  it('treats profiles without provenance (old saves, fixtures) as tier 1', () => {
    expect(vehicleConfidence(CIVIC_2020)).toMatchObject({ tier: 1, numbers: 'range' });
  });

  it('gives a manual entry with only a class the standard playbook', () => {
    const c = vehicleConfidence(manual());
    expect(c).toMatchObject({ tier: 0, name: 'Standard', numbers: 'general', label: 'General advice for a hybrid crossover' });
    expect(c.archetype).toMatchObject({ family: 'hybrid', body: 'crossover', key: expect.stringMatching(/^hybrid\/crossover\//) });
    expect(c.upgrade).toMatchObject({ id: 'enter-ratings', raisesTier: true });
  });

  it('moves a manual entry up as the owner adds ratings, then weight and power', () => {
    const rated = vehicleConfidence(manual({ cityMpg: 40, highwayMpg: 36 }));
    expect(rated).toMatchObject({ tier: 1, label: 'Based on your ratings; weight and power estimated' });
    expect(rated.upgrade).toMatchObject({ id: 'tune', raisesTier: true });
    const specified = vehicleConfidence(manual({ cityMpg: 40, highwayMpg: 36, curbWeightLb: 3600, horsepower: 219 }));
    expect(specified).toMatchObject({ tier: 2, name: 'Specified', numbers: 'exact', spread: 0, fuelSpread: 0, label: 'Tuned to your car' });
    expect(specified.upgrade).toMatchObject({ id: 'log-fuel', label: 'Log your fill-ups' });
  });

  it('reaches tier 3 only with a learned correction on top of tier 2', () => {
    const p = manual({ cityMpg: 40, highwayMpg: 36, curbWeightLb: 3600, horsepower: 219 });
    const learned = { ...p, provenance: { ...p.provenance, realWorld: 'learned' as const } };
    expect(vehicleConfidence(learned)).toMatchObject({ tier: 3, label: 'Tuned to your car and your driving' });
    expect(vehicleConfidence(learned).upgrade).toBeUndefined();
    // A learned correction on a tier 1 car corrects fuel but doesn't make the per-event numbers exact.
    const rated = manual({ cityMpg: 40, highwayMpg: 36 });
    expect(vehicleConfidence({ ...rated, provenance: { ...rated.provenance, realWorld: 'learned' as const } }).tier).toBe(1);
  });

  it('falls back to tier 0 for an unknown EPA powertrain type', () => {
    const p = buildVehicleProfile({ ...record('gas-compact-cvt'), atvType: 'Ammonia' });
    const c = vehicleConfidence(p);
    expect(c.tier).toBe(0);
    expect(c.label).toMatch(/^New powertrain type: general advice for a gas car/);
    expect(c.upgrade).toBeUndefined();
  });

  it('names archetypes from data', () => {
    expect(vehicleConfidence(buildVehicleProfile(record('diesel-pickup'))).archetype.noun).toBe('diesel pickup');
    expect(vehicleConfidence(buildVehicleProfile(record('ev-suv'))).archetype.family).toBe('ev');
    expect(vehicleConfidence(buildVehicleProfile(record('hydrogen'))).archetype.noun).toMatch(/^fuel-cell /);
  });
});

describe('number styles', () => {
  const range = { numbers: 'range' as const, spread: 0.12 };
  const general = { numbers: 'general' as const, spread: 0.2 };

  it('keeps today’s exact formatting at tiers 2-3', () => {
    expect(approxRpm(2_240, EXACT)).toBe('2,200 rpm');
    expect(approxRpmBand(1_500, 2_500, EXACT)).toBe('1,500-2,500 rpm');
    expect(approxSeconds(6.53, EXACT)).toBe('6.5');
    expect(approxSeconds(12.4, EXACT)).toBe('12');
    expect(approxPercent(35, EXACT)).toBe('35%');
    expect(approxWeightLb(1_400, EXACT)).toBe('3,100 lb');
    expect(approxFeet(900, EXACT)).toBe('900 ft');
  });

  it('turns car-specific numbers into ranges at tier 1', () => {
    expect(approxRpm(2_200, range)).toBe('1,900-2,500 rpm');
    expect(approxRpm(1_000, range)).toMatch(/^\d{3,},?\d*-\d,?\d+ rpm$/);
    expect(approxRpmBand(1_500, 2_500, range)).toBe('about 1,400-2,700 rpm');
    expect(approxSeconds(6.5, range)).toBe('5.5-7.5');
    expect(approxPercent(35, range)).toBe('30-40%');
    expect(approxWeightLb(1_400, range)).toBe('2,700-3,500 lb');
    expect(approxFeet(900, range)).toBe('800-1,000 ft');
  });

  it('uses plain words, never feet, for tier 0 distances', () => {
    expect(approxFeet(900, general)).toBe('about a quarter mile');
    expect(approxFeet(300, general)).toBe('about a block');
    expect(approxFeet(100, general)).not.toMatch(/ft/);
    expect(approxRpm(2_200, general)).not.toMatch(/^\d,\d00 rpm$/);
  });

  it('bands fuel and cost only below tier 2', () => {
    const band = fuelBand(10, { fuelSpread: 0.08 })!;
    expect(band.lo).toBeCloseTo(9.2);
    expect(band.hi).toBeCloseTo(10.8);
    expect(fuelBand(10, { fuelSpread: 0 })).toBeUndefined();
  });

  it('words unconfirmed features conditionally', () => {
    expect(ifFeature(CIVIC_2020, 'one-pedal', 'Use one-pedal mode.', 'If your car has one-pedal mode, use it.')).toBe(
      'If your car has one-pedal mode, use it.',
    );
  });
});

describe('approxPower near zero', () => {
  it('says "under N" instead of a range starting at 0', () => {
    const style = { numbers: 'range' as const, spread: 0.12 };
    expect(approxPower(4, 'kW', style)).toBe('under 10 kW');
    expect(approxPower(90, 'kW', style)).toMatch(/^\d+-\d+ kW$/);
  });
});

describe('review fixes', () => {
  it('labels a VIN-matched EPA listing as EPA-rated and never sends it to manual entry', () => {
    const p = buildVehicleProfile(record('gas-compact-cvt'), { displacementL: 2.0 });
    const viaVin = { ...p, selection: { ...p.selection, source: 'vin' as const, vin: '1HGBH41JXMN109186' } };
    const c = vehicleConfidence(viaVin);
    expect(c.label).toBe('Based on EPA ratings; weight and power estimated');
    expect(c.upgrade?.id).toBe('tune'); // never manual entry, which would replace the EPA data
    expect(ratingSource(viaVin)).toBe('epa');
  });

  it('asks only for the weight when a manual car already has its horsepower', () => {
    const v = manual({ cityMpg: 30, highwayMpg: 38, horsepower: 180 });
    expect(vehicleConfidence(v).upgrade).toMatchObject({ id: 'tune', detail: expect.stringMatching(/^Add the curb weight/) });
    expect(ratingSource(v)).toBe('owner');
  });

  it('keeps ranges well-formed near zero', () => {
    const style = { numbers: 'range' as const, spread: 0.12 };
    for (const s of [0.1, 0.2, 0.5, 0.9]) {
      const [lo, hi] = approxSeconds(s, style).split('-').map(Number);
      expect(hi, `${s} s`).toBeGreaterThan(lo);
    }
    for (const p of [0, 2, 5, 98, 100]) {
      const [lo, hi] = approxPercent(p, style).replace('%', '').split('-').map(Number);
      expect(hi, `${p}%`).toBeGreaterThan(lo);
      expect(hi).toBeLessThanOrEqual(100);
    }
    expect(approxRpmBand(100, 100, style)).toBe('about 100-400 rpm');
    expect(approxRpm(Number.NaN, style)).not.toMatch(/-/);
  });

  it('formats bands and costs consistently', () => {
    const t1 = { fuelSpread: 0.08 };
    expect(bandText(43, t1)).toBe('40-46');
    expect(bandText(43, { fuelSpread: 0 })).toBe('43');
    expect(costBand(7.3, t1)).toBe('$6.72-$7.88');
    expect(costBand(0.01, t1)).toBe('~$0.01');
    expect(costBand(7.3, { fuelSpread: 0 })).toBe('$7.30');
    expect(rangeText(0.46, 0.54, 1)).toBe('0.46-0.54'); // adds a decimal so the ends differ
  });
});
