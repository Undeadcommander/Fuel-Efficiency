/** Personalization phase 3: coach advice precision follows the car's confidence tier. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import type { Powertrain, VehicleClass, VehicleProfile } from '../shared/types';
import { buildCoachReport } from './coach';
import { vehicleConfidence } from './vehicleData/confidence';
import { type ManualVehicleInput, buildManualProfile } from './vehicleProfile';

const base: ManualVehicleInput = {
  year: 2027,
  make: 'Novus',
  model: 'Zephyr',
  powertrain: 'gas',
  transmission: 'manual',
  gears: 6,
  drivetrain: 'fwd',
  vehicleClass: 'compact',
  displacementL: 2.0,
};
const specified = { cityMpg: 30, highwayMpg: 38, curbWeightLb: 2900, horsepower: 180 };

/** Every piece of text a report shows. */
const allText = (v: VehicleProfile, exhilaration = DEFAULT_STYLE.exhilaration) => {
  const r = buildCoachReport(v, withExhilaration(DEFAULT_STYLE, exhilaration));
  return [r.headline, r.overview, r.accelerationGuide, r.tradeoff, ...r.tips.flatMap((t) => [t.title, t.body])].join('\n');
};
/** An rpm or foot figure that isn't part of a low-high range. */
const EXACT_RPM = /(?<![\d,]-)\b\d{1,2},?\d00 rpm/;
const FEET = /\d ft\b/;

describe('coach precision by tier', () => {
  it('keeps exact numbers at tier 2 (today’s output)', () => {
    const v = buildManualProfile({ ...base, ...specified });
    expect(vehicleConfidence(v).tier).toBe(2);
    const r = buildCoachReport(v, DEFAULT_STYLE);
    expect(r).toMatchObject({ tier: 2, confidenceLabel: 'Tuned to your car' });
    const text = allText(v);
    expect(text).toMatch(EXACT_RPM);
    expect(text).toMatch(FEET);
    expect(r.headline).toMatch(/about \d+ MPG combined/);
  });

  it('shows ranges at tier 1', () => {
    const v = buildManualProfile({ ...base, cityMpg: 30, highwayMpg: 38 });
    expect(vehicleConfidence(v).tier).toBe(1);
    const r = buildCoachReport(v, DEFAULT_STYLE);
    expect(r.headline).toMatch(/about \d+-\d+ MPG combined \(rated \d+\)/);
    const text = allText(v);
    expect(text).toMatch(/\d,\d00-\d,\d00 rpm/);
    expect(text).not.toMatch(EXACT_RPM);
    expect(text).toMatch(/\d+-\d+% pedal/);
    expect(text).not.toMatch(/~\d[\d,.]*-\d/); // no "~" in front of a range
  });

  it('has no exact rpm and no feet at tier 0', () => {
    const v = buildManualProfile(base);
    expect(vehicleConfidence(v).tier).toBe(0);
    for (const ex of [0, 50, 100]) {
      const text = allText(v, ex);
      expect(text).not.toMatch(EXACT_RPM);
      expect(text).not.toMatch(FEET);
    }
    expect(buildCoachReport(v, DEFAULT_STYLE).headline).toMatch(/\(estimated\)$/);
  });

  it('never tells a driver to use a feature the owner has not confirmed', () => {
    for (const powertrain of ['electric', 'plugin-hybrid', 'gas'] as const) {
      const v = buildManualProfile({ ...base, powertrain, transmission: powertrain === 'gas' ? 'automatic' : 'single-speed', ...specified });
      for (const ex of [0, 50, 100]) {
        const text = allText(v, ex);
        expect(text).not.toMatch(/Use one-pedal/);
        expect(text).not.toMatch(/\(Hold mode\)/);
        expect(text).not.toMatch(/^Sport mode for the twisty bits$/m);
      }
    }
  });
});

describe('standard playbook per archetype (tier 0)', () => {
  const families: Array<[string, Partial<ManualVehicleInput>]> = [
    ['gas', { powertrain: 'gas', transmission: 'automatic' }],
    ['turbo-gas', { powertrain: 'gas', transmission: 'automatic', turbo: true }],
    ['diesel', { powertrain: 'diesel', transmission: 'automatic' }],
    ['hybrid', { powertrain: 'hybrid', transmission: 'cvt' }],
    ['plugin-hybrid', { powertrain: 'plugin-hybrid', transmission: 'cvt' }],
    ['ev', { powertrain: 'electric' as Powertrain, transmission: 'single-speed', displacementL: undefined }],
    ['extended-range-ev', { powertrain: 'extended-range-ev', transmission: 'single-speed', displacementL: 0.6 }],
  ];
  const bodies: VehicleClass[] = ['compact', 'suv-small', 'pickup', 'minivan'];

  it('gives every archetype honest, general advice', () => {
    const playbook: Record<string, string[]> = {};
    for (const [family, f] of families) {
      for (const vehicleClass of bodies) {
        const v = buildManualProfile({ ...base, gears: undefined, ...f, vehicleClass, drivetrain: vehicleClass === 'pickup' ? 'rwd' : 'fwd' });
        const c = vehicleConfidence(v);
        expect(c.tier, `${family}/${vehicleClass}`).toBe(0);
        expect(c.archetype.family).toBe(family);
        const text = allText(v);
        expect(text, `${family}/${vehicleClass}`).not.toMatch(EXACT_RPM);
        expect(text, `${family}/${vehicleClass}`).not.toMatch(FEET);
        playbook[`${c.archetype.key} (${c.archetype.noun})`] = buildCoachReport(v, DEFAULT_STYLE).tips.map((t) => t.id);
      }
    }
    expect(playbook).toMatchSnapshot();
  });
});

describe('review fixes', () => {
  it('never joins two ranges with a hyphen', () => {
    const ev = buildManualProfile({ ...base, powertrain: 'electric', transmission: 'single-speed', gears: undefined, displacementL: undefined, combinedMpg: 120 });
    for (const ex of [0, 25, 50, 75, 100]) {
      expect(allText(ev, ex)).not.toMatch(/\d-[\d.]+-\d/);
      expect(allText(buildManualProfile(base), ex)).not.toMatch(/\d-[\d.]+-\d/);
    }
  });

  it('says "rated" rather than "EPA" for an owner-entered tier 2 car', () => {
    const v = buildManualProfile({ ...base, ...specified });
    expect(buildCoachReport(v, DEFAULT_STYLE).headline).not.toMatch(/EPA/);
  });
});
