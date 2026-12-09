import { describe, expect, it } from 'vitest';
import type { FuelKind, Prices } from '../../shared/types';
import {
  FUELS,
  HYDROGEN_USD_PER_KG,
  costPer100Mi,
  idleFuelPerHour,
  isElectricRating,
  kwhPerUnit,
  per100kmToRating,
  pricePerUnit,
  ratingToPer100km,
  unitsPer100Mi,
} from './fuels';

const ALL_FUELS: readonly FuelKind[] = ['gasoline', 'diesel', 'e85', 'electricity', 'hydrogen', 'cng'];
const DEFAULT_PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

describe('fuels conversions', () => {
  it.each(ALL_FUELS)('round-trips MPG/MPGe <-> per100km for %s', (kind) => {
    for (const rating of [15, 33, 60, 120]) {
      const per100 = ratingToPer100km(rating, kind);
      expect(Number.isFinite(per100)).toBe(true);
      expect(per100).toBeGreaterThan(0);
      expect(per100kmToRating(per100, kind)).toBeCloseTo(rating, 9);
    }
  });

  it('converts 33 MPG gasoline to ~7.13 L/100 km', () => {
    const l100 = ratingToPer100km(33, 'gasoline');
    expect(l100).toBeCloseTo(7.13, 2);
    expect(per100kmToRating(7.1277, 'gasoline')).toBeCloseTo(33, 2);
  });

  it('converts 131 MPGe electricity to ~15.99 kWh/100 km', () => {
    const kwh100 = ratingToPer100km(131, 'electricity');
    expect(kwh100).toBeCloseTo(15.99, 2);
    expect(per100kmToRating(kwh100, 'electricity')).toBeCloseTo(131, 6);
  });

  it('handles non-positive ratings and consumptions safely', () => {
    expect(ratingToPer100km(0, 'gasoline')).toBe(Number.POSITIVE_INFINITY);
    expect(ratingToPer100km(-10, 'electricity')).toBe(Number.POSITIVE_INFINITY);
    expect(per100kmToRating(0, 'gasoline')).toBe(0);
    expect(per100kmToRating(-5, 'diesel')).toBe(0);
    expect(unitsPer100Mi(0, 'gasoline')).toBe(Number.POSITIVE_INFINITY);
    expect(costPer100Mi(0, 'gasoline', DEFAULT_PRICES)).toBe(0);
  });
});

describe('fuel metadata and pricing', () => {
  it('calculates costPer100Mi for gasoline at 33 MPG and $3.15/gal as $9.55', () => {
    expect(costPer100Mi(33, 'gasoline', DEFAULT_PRICES)).toBeCloseTo(9.55, 2);
  });

  it('uses electricityUsdPerKwh for electricity and ignores gas/diesel prices', () => {
    const baseCost = costPer100Mi(131, 'electricity', DEFAULT_PRICES);
    const highGas = costPer100Mi(131, 'electricity', { ...DEFAULT_PRICES, gasUsdPerGal: 9.99, dieselUsdPerGal: 9.99 });
    const doubleElec = costPer100Mi(131, 'electricity', {
      ...DEFAULT_PRICES,
      electricityUsdPerKwh: DEFAULT_PRICES.electricityUsdPerKwh * 2,
    });
    expect(baseCost).toBeGreaterThan(0);
    expect(highGas).toBeCloseTo(baseCost, 9);
    expect(doubleElec).toBeCloseTo(baseCost * 2, 9);
  });

  it('uses dieselUsdPerGal for diesel and ignores gas/electricity prices', () => {
    const baseCost = costPer100Mi(35, 'diesel', DEFAULT_PRICES);
    const highOther = costPer100Mi(35, 'diesel', { ...DEFAULT_PRICES, gasUsdPerGal: 9.99, electricityUsdPerKwh: 0.99 });
    const doubleDiesel = costPer100Mi(35, 'diesel', {
      ...DEFAULT_PRICES,
      dieselUsdPerGal: DEFAULT_PRICES.dieselUsdPerGal * 2,
    });
    expect(baseCost).toBeCloseTo((100 / 35) * DEFAULT_PRICES.dieselUsdPerGal, 9);
    expect(highOther).toBeCloseTo(baseCost, 9);
    expect(doubleDiesel).toBeCloseTo(baseCost * 2, 9);
  });

  it('prices hydrogen at HYDROGEN_USD_PER_KG and marks MPGe fuels accurately', () => {
    expect(pricePerUnit('hydrogen', DEFAULT_PRICES)).toBe(HYDROGEN_USD_PER_KG);
    expect(isElectricRating('electricity')).toBe(true);
    expect(isElectricRating('hydrogen')).toBe(true);
    expect(isElectricRating('cng')).toBe(true);
    expect(isElectricRating('gasoline')).toBe(false);
    expect(isElectricRating('diesel')).toBe(false);
    expect(kwhPerUnit('electricity')).toBeCloseTo(1, 9);
    expect(kwhPerUnit('gasoline')).toBeCloseTo(FUELS.gasoline.energyMjPerUnit / 3.6, 9);
  });
});

describe('idleFuelPerHour', () => {
  it('reports gallons for liquid fuels and GGE (not gallons of kg) for CNG', () => {
    const gas = idleFuelPerHour(5, 'gasoline');
    expect(gas.unit).toBe('gal/h');
    expect(gas.amount).toBeCloseTo(5 / (32 / 3.6) / 3.785411784, 3);
    const cng = idleFuelPerHour(5, 'cng');
    expect(cng.unit).toBe('GGE/h');
    // The same 5 kW of fuel power is about the same energy as for gasoline, in gasoline-gallon equivalents.
    expect(cng.amount).toBeGreaterThan(gas.amount * 0.9);
    expect(cng.amount).toBeLessThan(gas.amount * 1.1);
  });
});
