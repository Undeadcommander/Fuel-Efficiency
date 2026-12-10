import { describe, expect, it } from 'vitest';
import { CIVIC_2020, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { L_PER_GALLON } from '../../shared/units';
import { buildManualProfile } from '../../engine/vehicleProfile';
import { costBandText, fuelBandText, smallDurationText, smallFuelText } from './planFormat';

describe('smallDurationText', () => {
  it('returns "0 min" for zero, negative values, and NaN', () => {
    expect(smallDurationText(0)).toBe('0 min');
    expect(smallDurationText(-1)).toBe('0 min');
    expect(smallDurationText(-120)).toBe('0 min');
    expect(smallDurationText(Number.NaN)).toBe('0 min');
  });

  it('returns "<1 min" for positive durations strictly under 60 seconds', () => {
    expect(smallDurationText(0.1)).toBe('<1 min');
    expect(smallDurationText(1)).toBe('<1 min');
    expect(smallDurationText(59)).toBe('<1 min');
    expect(smallDurationText(59.9)).toBe('<1 min');
  });

  it('formats durations at and above the 60-second threshold', () => {
    expect(smallDurationText(60)).toBe('1 min');
    expect(smallDurationText(240)).toBe('4 min');
    expect(smallDurationText(3600)).toBe('1 h');
    expect(smallDurationText(3900)).toBe('1 h 5 min');
  });
});

describe('smallFuelText', () => {
  describe('gasoline vehicles (and undefined vehicle fallback)', () => {
    it('returns "0 gal" for zero, negative values, and NaN (even with approxZero)', () => {
      for (const approxZero of [false, true]) {
        expect(smallFuelText(CIVIC_2020, 0, approxZero)).toBe('0 gal');
        expect(smallFuelText(CIVIC_2020, -0.5, approxZero)).toBe('0 gal');
        expect(smallFuelText(CIVIC_2020, Number.NaN, approxZero)).toBe('0 gal');
        expect(smallFuelText(undefined, 0, approxZero)).toBe('0 gal');
      }
    });

    it('returns "<0.01 gal" below the 0.01 gal threshold and "0.01 gal" exactly at the threshold', () => {
      expect(smallFuelText(CIVIC_2020, 0.001 * L_PER_GALLON)).toBe('<0.01 gal');
      expect(smallFuelText(CIVIC_2020, 0.0099 * L_PER_GALLON)).toBe('<0.01 gal');
      expect(smallFuelText(CIVIC_2020, 0.01 * L_PER_GALLON)).toBe('0.01 gal');
      expect(smallFuelText(CIVIC_2020, 0.2 * L_PER_GALLON)).toBe('0.20 gal');
      expect(smallFuelText(undefined, 0.005 * L_PER_GALLON)).toBe('<0.01 gal');
      expect(smallFuelText(undefined, 0.01 * L_PER_GALLON)).toBe('0.01 gal');
    });

    it('uses "~0 gal" below 0.005 gal when approxZero is true, and "<0.01 gal" at 0.005 gal', () => {
      expect(smallFuelText(CIVIC_2020, 0.002, true)).toBe('~0 gal');
      expect(smallFuelText(CIVIC_2020, 0.0049 * L_PER_GALLON, true)).toBe('~0 gal');
      expect(smallFuelText(CIVIC_2020, 0.005 * L_PER_GALLON, true)).toBe('<0.01 gal');
      expect(smallFuelText(CIVIC_2020, 0.01 * L_PER_GALLON, true)).toBe('0.01 gal');
    });
  });

  describe('electric vehicles', () => {
    it('returns "0 kWh" for zero, negative values, and NaN (even with approxZero)', () => {
      for (const approxZero of [false, true]) {
        expect(smallFuelText(MODEL3_2022, 0, approxZero)).toBe('0 kWh');
        expect(smallFuelText(MODEL3_2022, -1.2, approxZero)).toBe('0 kWh');
        expect(smallFuelText(MODEL3_2022, Number.NaN, approxZero)).toBe('0 kWh');
      }
    });

    it('returns "<0.1 kWh" below the 0.1 kWh threshold and "0.1 kWh" exactly at the threshold', () => {
      expect(smallFuelText(MODEL3_2022, 0.001)).toBe('<0.1 kWh');
      expect(smallFuelText(MODEL3_2022, 0.099)).toBe('<0.1 kWh');
      expect(smallFuelText(MODEL3_2022, 0.1)).toBe('0.1 kWh');
      expect(smallFuelText(MODEL3_2022, 1.4)).toBe('1.4 kWh');
    });

    it('uses "~0 kWh" below 0.05 kWh when approxZero is true, and "<0.1 kWh" at 0.05 kWh', () => {
      expect(smallFuelText(MODEL3_2022, 0.001, true)).toBe('~0 kWh');
      expect(smallFuelText(MODEL3_2022, 0.049, true)).toBe('~0 kWh');
      expect(smallFuelText(MODEL3_2022, 0.05, true)).toBe('<0.1 kWh');
      expect(smallFuelText(MODEL3_2022, 0.1, true)).toBe('0.1 kWh');
    });
  });
});

describe('fuel and cost bands', () => {
  const tuned = buildManualProfile({
    year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
    cityMpg: 24, highwayMpg: 33, curbWeightLb: 3400, horsepower: 190,
  });
  const est = { liters: 5 * L_PER_GALLON, mpg: 30, costUsd: 4.45, co2Kg: 10 }; // 5 gal

  it('uses a +/-8% band at tier 1 and a single value at tier 2', () => {
    expect(fuelBandText(CIVIC_2020, est)).toBe('4.6-5.4 gal');
    expect(costBandText(CIVIC_2020, 4.45)).toBe('$4.09-$4.81');
    expect(fuelBandText(tuned, est)).toBe('5.00 gal');
    expect(costBandText(tuned, 4.45)).toBe('$4.45');
  });

  it('adds decimals for small amounts so the two ends stay different', () => {
    expect(fuelBandText(CIVIC_2020, { liters: 0.5 * L_PER_GALLON, mpg: 30, costUsd: 1, co2Kg: 1 })).toBe('0.46-0.54 gal');
    expect(costBandText(CIVIC_2020, 0.05)).toBe('~$0.05');
  });

  it('bands kWh for an EV and falls back to single values with no car', () => {
    expect(fuelBandText(MODEL3_2022, { kWh: 10, mpg: 120, costUsd: 1.5, co2Kg: 3 })).toBe('9.2-10.8 kWh');
    expect(fuelBandText(undefined, est)).toBe('5.00 gal');
    expect(costBandText(undefined, 4.45)).toBe('$4.45');
  });
});
