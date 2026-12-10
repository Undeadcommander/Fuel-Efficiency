import { describe, expect, it } from 'vitest';
import { SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { F150_2019, MODEL3_2022, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { Prices, VehicleProfile } from '../../shared/types';
import { buildManualProfile } from '../vehicleProfile';
import { vehicleConfidence } from '../vehicleData/confidence';
import { carTraits } from './carTraits';
import { costBandText, fuelAmountBandText, fuelSummaryBandText } from './fuelBandText';
import { personalizeDrives } from './personalize';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };
const DRIVES = [SAMPLE_TWISTY_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_OPEN_ROAD_DRIVE];
const style = withExhilaration(DEFAULT_STYLE, 75);

/** A pickup with owner-confirmed weight and power, so it is tier 2 (exact numbers). */
const specified: VehicleProfile = buildManualProfile({
  year: 2019,
  make: 'Ford',
  model: 'F-150',
  powertrain: 'gas',
  transmission: 'automatic',
  gears: 10,
  drivetrain: '4wd',
  vehicleClass: 'pickup',
  cityMpg: 19,
  highwayMpg: 24,
  curbWeightLb: 4400,
  horsepower: 325,
});

const allText = (v: VehicleProfile) =>
  personalizeDrives(DRIVES, v, style, PRICES).flatMap((f) => [f.verdict, ...f.reasons, ...f.cautions, ...f.tips.flatMap((t) => [t.title, t.body])]);

describe('car traits by confidence', () => {
  it('quotes exact weight and power at tier 2', () => {
    expect(vehicleConfidence(specified).tier).toBe(2);
    const car = carTraits(specified);
    expect(car.weightText).toBe(`${car.massLbRounded.toLocaleString('en-US')} lb`); // today's nearest-100 form, no range
    expect(car.hpText).toBe('325 hp');
    expect(car.hpPer1000LbText).toBe(String(car.hpPer1000Lb));
    expect(car.hpPer1000LbText).not.toContain('-');
  });

  it('quotes ranges at tier 1 (a rated fixture without provenance)', () => {
    expect(vehicleConfidence(F150_2019).tier).toBe(1);
    const car = carTraits(F150_2019);
    expect(car.weightText).toMatch(/^[\d,]+-[\d,]+ lb$/);
    expect(car.hpText).toMatch(/^[\d,]+-[\d,]+ hp$/);
    expect(car.hpPer1000LbText).toMatch(/^\d+-\d+$/);
    const [lo, hi] = car.weightText.replace(/[ ,lb]/g, '').split('-').map(Number);
    expect(lo).toBeLessThanOrEqual(car.massLbRounded);
    expect(hi).toBeGreaterThanOrEqual(car.massLbRounded);
  });
});

describe('drive copy by confidence', () => {
  it('prints exact weight and power per 1,000 lb at tier 2, as before', () => {
    const car = carTraits(specified);
    const text = allText(specified).join('\n');
    expect(text).toContain(`${String(car.massLbRounded).replace(/(\d)(\d{3})$/, '$1,$2')} lb`);
    expect(text).toContain(`${car.hpPer1000Lb} hp per 1,000 lb`);
    expect(text).not.toMatch(/\d-\d[\d,]* lb/);
  });

  it('prints ranges for weight at tier 1 and never an exact weight', () => {
    const car = carTraits(F150_2019);
    const text = allText(F150_2019).join('\n');
    expect(text).toMatch(/about [\d,]+-[\d,]+ lb/);
    expect(text).not.toContain(`${car.hpPer1000Lb} hp per 1,000 lb`);
    expect(text).toMatch(/\d+-\d+ hp per 1,000 lb/);
    // road numbers stay exact
    expect(text).toMatch(/\d+%/);
  });

  it('keeps the verdict grammatical with a weight range', () => {
    const verdicts = personalizeDrives(DRIVES, F150_2019, withExhilaration(DEFAULT_STYLE, 100), PRICES).map((f) => f.verdict);
    const hit = verdicts.find((v) => /handful in/.test(v));
    expect(hit).toBeDefined();
    expect(hit).toMatch(/an F-150 of about [\d,]+-[\d,]+ lb/);
  });

  it('does not say a pickup is "a 3,400-lb" anything when the weight is only a range', () => {
    expect(allText(F150_2019).join('\n')).not.toMatch(/\d,\d00-lb/);
  });

  it('exposes the exact string form in the same sentence shape at tier 2', () => {
    const hit = personalizeDrives(DRIVES, specified, withExhilaration(DEFAULT_STYLE, 100), PRICES).find((f) => /handful in/.test(f.verdict));
    if (hit) expect(hit.verdict).toMatch(/a handful in a [\d,]+-lb F-150/);
  });
});

describe('feature wording', () => {
  it('never says one-pedal or paddle/manual-mode features exist without a condition', () => {
    for (const v of [MODEL3_2022, PRIUS_2021, F150_2019, specified]) {
      for (const fit of personalizeDrives(DRIVES, v, style, PRICES)) {
        for (const t of fit.tips) {
          if (/one-pedal/i.test(t.body)) expect(t.body).toMatch(/If your car has a one-pedal/);
          if (/manual mode|manual or sport mode/i.test(t.body) && v.transmission !== 'manual') {
            expect(`${t.title} ${t.body}`).toMatch(/\bIf your\b|, if you have one/);
          }
        }
      }
    }
  });

  it('makes the EV regen tip conditional', () => {
    const fits = personalizeDrives(DRIVES, MODEL3_2022, style, PRICES);
    const regen = fits.flatMap((f) => f.tips).find((t) => t.id.endsWith('-regen'));
    expect(regen?.body).toMatch(/^If your car has a one-pedal or strongest-regen setting, select it before the downhill/);
  });

  it('makes the automatic descent advice conditional', () => {
    const bodies = personalizeDrives(DRIVES, F150_2019, style, PRICES).flatMap((f) => f.tips.filter((t) => t.id.endsWith('-descent')).map((t) => t.body));
    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) expect(b).toMatch(/^If your automatic has a manual mode or paddles, drop a couple of gears/);
  });
});

describe('fuel and cost bands', () => {
  const fuel = { liters: 3.785, mpg: 30, costUsd: 3.4, co2Kg: 9 };
  it('shows a band at tiers 0-1 and one value at tiers 2-3', () => {
    const t1 = vehicleConfidence(F150_2019);
    const t2 = vehicleConfidence(specified);
    expect(fuelAmountBandText(false, fuel, t1)).toMatch(/^\d\.\d\d-\d\.\d\d gal$/);
    expect(costBandText(fuel.costUsd, t1)).toBe('$3.13-$3.67');
    expect(fuelAmountBandText(false, fuel, t2)).toBe('1.00 gal');
    expect(costBandText(fuel.costUsd, t2)).toBe('$3.40');
    expect(fuelSummaryBandText({ ...fuel, kWh: 5 }, t1)).toMatch(/kWh.*gal.*\$/);
  });

  it('uses the band in the reasons at tier 1 only', () => {
    const reasons = (v: VehicleProfile) => personalizeDrives(DRIVES, v, withExhilaration(DEFAULT_STYLE, 0), PRICES).flatMap((f) => f.reasons).join('\n');
    expect(reasons(F150_2019)).toMatch(/\d\.\d\d-\d\.\d\d gal, \$\d+\.\d\d-\$\d+\.\d\d/);
    expect(reasons(specified)).not.toMatch(/gal, \$\d+\.\d\d-\$/);
  });
});

