import { describe, expect, it } from 'vitest';
import { displayModelName, displayModelNames, isHatchbackName, shortBodyClass, vehicleDisplayName } from './modelNames';

describe('displayModelName', () => {
  const cases: Array<[string, string, string | undefined, string]> = [
    ['Mazda', '3 5-Door 2WD', 'Midsize Cars', 'Mazda3 Hatchback'],
    ['Mazda', '3 5-Door 4WD', 'Midsize Cars', 'Mazda3 Hatchback AWD'],
    ['Mazda', '3 4-Door 2WD', undefined, 'Mazda3 Sedan'],
    ['Mazda', '3 4-Door 4WD', undefined, 'Mazda3 Sedan AWD'],
    ['Mazda', 'CX-5 4WD', undefined, 'CX-5 4WD'],
    ['Mazda', 'MX-5', undefined, 'MX-5'],
    ['Mazda', '6', undefined, 'Mazda6'],
    ['Mazda', '626', undefined, '626'],
    ['Honda', 'Civic 5Dr', undefined, 'Civic Hatchback'],
    ['Honda', 'Civic 4Dr', undefined, 'Civic Sedan'],
    ['Honda', 'Civic 2Dr', undefined, 'Civic Coupe'],
    ['Honda', 'Civic 5Dr - Type R', undefined, 'Civic Hatchback - Type R'],
    ['Jeep', 'Wrangler 4dr 4WD', 'Small Sport Utility Vehicle 4WD', 'Wrangler 4-Door 4WD'],
    ['Jeep', 'Wrangler 2dr 4WD', undefined, 'Wrangler 2-Door 4WD'],
    ['MINI', 'Cooper Hardtop 2 door', 'Subcompact Cars', 'Cooper Hardtop 2-Door'],
    ['Mercedes-Benz', 'AMG GT 63 4dr Coupe', 'Large Cars', 'AMG GT 63 4-Door Coupe'],
    ['Subaru', 'Impreza 5-Door', 'Small Station Wagons', 'Impreza Hatchback'],
    ['Pontiac', 'G3 (5-Door)', 'Compact Cars', 'G3 Hatchback'],
    ['Ford', 'F150 Pickup 4WD', undefined, 'F150 Pickup 4WD'],
    ['Toyota', 'Camry', undefined, 'Camry'],
  ];
  it.each(cases)('%s "%s" (%s) -> "%s"', (make, model, vehicleClass, expected) => {
    expect(displayModelName(make, model, vehicleClass)).toBe(expected);
  });
});

describe('displayModelNames', () => {
  it('maps raw names to labels', () => {
    const m = displayModelNames('Mazda', ['3 4-Door 2WD', '3 5-Door 2WD']);
    expect(m.get('3 4-Door 2WD')).toBe('Mazda3 Sedan');
    expect(m.get('3 5-Door 2WD')).toBe('Mazda3 Hatchback');
  });

  it('falls back to the raw name when two models clean to the same label', () => {
    const m = displayModelNames('Mazda', ['3 5-Door 2WD', '3 5-Door  2WD ']);
    expect(m.get('3 5-Door 2WD')).toBe('3 5-Door 2WD');
    expect(m.get('3 5-Door  2WD ')).toBe('3 5-Door  2WD ');
  });

  it('falls back for colliding distinct EPA listings', () => {
    const m = displayModelNames('Honda', ['Civic 5Dr', 'Civic 5-Door', 'Accord']);
    expect(m.get('Civic 5Dr')).toBe('Civic 5Dr');
    expect(m.get('Civic 5-Door')).toBe('Civic 5-Door');
    expect(m.get('Accord')).toBe('Accord');
  });
});

describe('vehicleDisplayName', () => {
  it('joins year, make and model without repeating the make', () => {
    expect(vehicleDisplayName(2025, 'Mazda', 'Mazda3 Hatchback')).toBe('2025 Mazda3 Hatchback');
    expect(vehicleDisplayName(2021, 'Toyota', 'Camry')).toBe('2021 Toyota Camry');
  });
});

describe('isHatchbackName', () => {
  it('detects hatchbacks from door counts', () => {
    expect(isHatchbackName('3 5-Door 2WD', 'Midsize Cars')).toBe(true);
    expect(isHatchbackName('3 4-Door 2WD')).toBe(false);
    expect(isHatchbackName('Wrangler 2dr 4WD')).toBe(false);
  });
});

describe('shortBodyClass', () => {
  it('keeps the everyday word', () => {
    expect(shortBodyClass('Sedan/Saloon')).toBe('Sedan');
    expect(shortBodyClass('Hatchback/Liftback/Notchback')).toBe('Hatchback');
    expect(shortBodyClass('Sport Utility Vehicle (SUV)/Multi-Purpose Vehicle (MPV)')).toBe('SUV');
    expect(shortBodyClass('Crossover Utility Vehicle (CUV)')).toBe('Crossover');
    expect(shortBodyClass('Pickup')).toBe('Pickup');
    expect(shortBodyClass(undefined)).toBeUndefined();
  });
});
