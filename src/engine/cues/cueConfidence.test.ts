import { describe, expect, it } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import { MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { Prices, VehicleProfile } from '../../shared/types';
import { buildDrivePlan } from '../routePlan';
import { buildManualProfile, type ManualVehicleInput } from '../vehicleProfile';
import { vehicleConfidence } from '../vehicleData/confidence';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

const MANUAL_CAR: ManualVehicleInput = {
  year: 2020,
  make: 'Test',
  model: 'Roadster',
  powertrain: 'gas',
  transmission: 'manual',
  gears: 6,
  drivetrain: 'rwd',
  vehicleClass: 'sports',
  cityMpg: 22,
  highwayMpg: 30,
  curbWeightLb: 2400,
  horsepower: 180,
};

const AUTO_CAR: ManualVehicleInput = { ...MANUAL_CAR, transmission: 'automatic', gears: 8 };
const CVT_CAR: ManualVehicleInput = { ...MANUAL_CAR, transmission: 'cvt', gears: undefined };

/** All cue text (title + detail) for a car over the sample routes at a spread of styles. */
function cueTexts(vehicle: VehicleProfile, exhilarations = [10, 60, 100]): string[] {
  const out: string[] = [];
  for (const ex of exhilarations) {
    const style = withExhilaration(DEFAULT_STYLE, ex);
    for (const route of SAMPLE_ROUTE_RESPONSE.candidates) {
      for (const cue of buildDrivePlan(route, vehicle, style, PRICES).cues) out.push(`${cue.title} ${cue.detail}`);
    }
  }
  return out;
}

const RPM_RANGE = /\d,\d00-\d,\d00 rpm/;
const RPM_EXACT = /(?<![\d,-])\d,\d00 rpm/;

describe('cue text by vehicle confidence', () => {
  it('quotes exact rpm for a specified (tier 2) car', () => {
    const car = buildManualProfile(MANUAL_CAR);
    expect(vehicleConfidence(car).tier).toBe(2);
    const text = cueTexts(car).join('\n');
    expect(text).toMatch(/\b\d,\d00 rpm/);
    expect(text).not.toMatch(RPM_RANGE);
  });

  it('shows rpm as ranges for a rated (tier 1) car', () => {
    const car = buildManualProfile({ ...MANUAL_CAR, curbWeightLb: undefined });
    expect(vehicleConfidence(car).tier).toBe(1);
    const text = cueTexts(car).join('\n');
    expect(text).toMatch(RPM_RANGE);
    expect(text).not.toMatch(RPM_EXACT);
    // Range wording drops the "~" that precedes an exact figure.
    expect(text).not.toMatch(/~\d,\d00-/);
  });

  it('shows no exact rpm for a standard (tier 0) car', () => {
    const car = buildManualProfile({ ...MANUAL_CAR, cityMpg: undefined, highwayMpg: undefined, curbWeightLb: undefined, horsepower: undefined });
    expect(vehicleConfidence(car).tier).toBe(0);
    const text = cueTexts(car).join('\n');
    expect(text).toMatch(RPM_RANGE);
    expect(text).not.toMatch(RPM_EXACT);
  });

  it('softens the power-meter kW for an EV below tier 2 but not road numbers', () => {
    // Fixture EV: no provenance, so tier 1.
    const text = cueTexts(MODEL3_2022).join('\n');
    expect(text).toMatch(/\d+-\d+ kW/);
    // A single kW figure only as an "under N kW" ceiling, never a bare exact value.
    expect(text).not.toMatch(/(?<![\d.-]|[Uu]nder )\d+ kW\b/);
    expect(text).not.toMatch(/About 0-/);
    // Speed limits and distances still read as plain numbers.
    expect(text).toMatch(/\b\d+ mph/);
    expect(text).not.toMatch(/\d+-\d+ mph limit/);
  });

  it('keeps exact kW for a specified (tier 2) EV', () => {
    const ev = buildManualProfile({
      year: 2022,
      make: 'Test',
      model: 'Volt',
      powertrain: 'electric',
      transmission: 'single-speed',
      drivetrain: 'rwd',
      vehicleClass: 'midsize',
      combinedMpg: 120,
      curbWeightLb: 4000,
      horsepower: 280,
    });
    expect(vehicleConfidence(ev).tier).toBe(2);
    const text = cueTexts(ev).join('\n');
    expect(text).toMatch(/(?<![\d.-])\d+ kW\b/);
    expect(text).not.toMatch(/\d+-\d+ kW\b/);
  });

  it('never implies a one-pedal mode, Sport mode or paddles exist', () => {
    const cars = [
      buildManualProfile(MANUAL_CAR),
      buildManualProfile(AUTO_CAR),
      buildManualProfile(CVT_CAR),
      buildManualProfile({ ...AUTO_CAR, cityMpg: undefined, highwayMpg: undefined }),
      MODEL3_2022,
    ];
    for (const car of cars) {
      for (const t of cueTexts(car, [10, 100])) {
        if (/one-pedal|\bSport\b|paddles?|manual mode/i.test(t)) expect(t, t).toMatch(/if your car has/i);
      }
    }
  });

  it('regenerates cues when the tier changes for the same plan objects', () => {
    const route = SAMPLE_ROUTE_RESPONSE.candidates[0];
    const style = withExhilaration(DEFAULT_STYLE, 60);
    const tier2 = buildManualProfile(MANUAL_CAR);
    const tier1 = buildManualProfile({ ...MANUAL_CAR, curbWeightLb: undefined });
    const a = buildDrivePlan(route, tier2, style, PRICES).cues.map((c) => c.detail).join('\n');
    const b = buildDrivePlan(route, tier1, style, PRICES).cues.map((c) => c.detail).join('\n');
    expect(a).not.toEqual(b);
  });
});
