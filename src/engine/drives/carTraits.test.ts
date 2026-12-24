import { describe, expect, it } from 'vitest';
import { CIVIC_2020, F150_2019, MODEL3_2022, MX5_2020, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { carTraits, formatInt, ordinal, withArticle } from './carTraits';

describe('carTraits', () => {
  it('rates a light sports car as agile and a pickup as not', () => {
    const mx5 = carTraits(MX5_2020);
    const f150 = carTraits(F150_2019);
    expect(mx5.agility).toBeGreaterThan(0.8);
    expect(mx5.lowAgility).toBe(false);
    expect(f150.lowAgility).toBe(true);
    expect(f150.heavy).toBe(true);
    expect(f150.longBody).toBe(true);
    expect(f150.offRoadCapable).toBe(true);
    expect(mx5.offRoadCapable).toBe(false);
  });

  it('derives power class from W/kg', () => {
    expect(carTraits(MX5_2020).powerClass).toBe('high');
    expect(carTraits(CIVIC_2020).powerClass).toBe('mid');
    expect(carTraits({ ...CIVIC_2020, peakPowerKw: 55 }).powerClass).toBe('low');
  });

  it('detects powertrain flags and a short display name', () => {
    expect(carTraits(MODEL3_2022).isEv).toBe(true);
    expect(carTraits(PRIUS_2021).isHybrid).toBe(true);
    expect(carTraits(PRIUS_2021).regen).toBe(true);
    expect(carTraits(MX5_2020).displayName).toBe('Mazda MX-5 Miata');
    const mazda3 = { ...MX5_2020, selection: { ...MX5_2020.selection, model: 'Mazda3 Hatchback' } };
    expect(carTraits(mazda3).displayName).toBe('Mazda3 Hatchback');
  });

  it('only reports EV range for EVs with an EPA range', () => {
    expect(carTraits(MODEL3_2022).evRangeMi).toBeUndefined();
    const withRange = { ...MODEL3_2022, epa: { ...baseEpa(), evRangeMi: 267 } };
    expect(carTraits(withRange).evRangeMi).toBe(267);
    expect(carTraits({ ...MX5_2020, epa: { ...baseEpa(), evRangeMi: 267 } }).evRangeMi).toBeUndefined();
  });

  it('formats ordinals and thousands', () => {
    expect([1, 2, 3, 4, 6, 10, 11, 12, 13].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '6th', '10th', '11th', '12th', '13th']);
    expect(formatInt(5000)).toBe('5,000');
    expect(formatInt(999)).toBe('999');
  });
});

function baseEpa() {
  return {
    id: 1,
    year: 2022,
    make: 'Tesla',
    model: 'Model 3',
    vehicleClass: 'Midsize Cars',
    fuelType: 'Electricity',
    cityMpg: 138,
    highwayMpg: 126,
    combinedMpg: 132,
    transmission: 'Automatic (A1)',
    drive: 'Rear-Wheel Drive',
    turbo: false,
    supercharged: false,
    startStop: false,
  };
}

describe('withArticle', () => {
  it('picks "a" or "an" by sound, including initialisms', () => {
    expect(withArticle('MX-5 Miata')).toBe('an MX-5 Miata');
    expect(withArticle('F-150')).toBe('an F-150');
    expect(withArticle('AWD SUV')).toBe('an AWD SUV');
    expect(withArticle('Outback')).toBe('an Outback');
    expect(withArticle('Civic')).toBe('a Civic');
    expect(withArticle('Model 3')).toBe('a Model 3');
    expect(withArticle('4WD pickup')).toBe('a 4WD pickup');
    expect(withArticle('Unimog')).toBe('a Unimog');
  });
});
