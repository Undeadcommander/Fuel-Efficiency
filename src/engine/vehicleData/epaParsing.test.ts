import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import type { Drivetrain, TransmissionKind, VehicleClass } from '../../shared/types';
import {
  looksLikeSportsCar,
  parseBatteryKwh,
  parseDrive,
  parseMotorKw,
  parsePowertrain,
  parseTransmission,
  parseVehicleClass,
} from './epaParsing';
import distinctValues from './fixtures/epa-distinct-values.json';
import rawSamples from './fixtures/epa-raw-samples.json';

const VALID_TRANSMISSIONS: readonly TransmissionKind[] = ['automatic', 'manual', 'cvt', 'dct', 'single-speed'];
const VALID_VEHICLE_CLASSES: readonly VehicleClass[] = [
  'compact',
  'midsize',
  'large',
  'wagon',
  'sports',
  'suv-small',
  'suv-large',
  'pickup',
  'minivan',
  'van',
];
const VALID_DRIVES: readonly Drivetrain[] = ['fwd', 'rwd', 'awd', '4wd'];

describe('parseTransmission', () => {
  it('handles every trany value in the EPA census without throwing', () => {
    const tranyValues = Object.keys(distinctValues.columns.trany);
    expect(tranyValues.length).toBeGreaterThan(30);
    for (const trany of tranyValues) {
      const parsed = parseTransmission(trany);
      expect(VALID_TRANSMISSIONS).toContain(parsed.kind);
      if (parsed.gears !== undefined) {
        expect(Number.isInteger(parsed.gears)).toBe(true);
        expect(parsed.gears).toBeGreaterThan(0);
      }
    }
  });

  it.each([
    { trany: 'Manual 6-spd', powertrain: undefined, kind: 'manual', gears: 6, simulatedSteps: undefined, manualMode: true },
    { trany: 'Manual 4-spd Doubled', powertrain: undefined, kind: 'manual', gears: 4, simulatedSteps: undefined, manualMode: true },
    { trany: 'Automatic (AM-S7)', powertrain: undefined, kind: 'dct', gears: 7, simulatedSteps: undefined, manualMode: true },
    { trany: 'Automatic (AM7)', powertrain: undefined, kind: 'dct', gears: 7, simulatedSteps: undefined, manualMode: true },
    { trany: 'Automatic (variable gear ratios)', powertrain: undefined, kind: 'cvt', gears: undefined, simulatedSteps: undefined, manualMode: false },
    { trany: 'Automatic (AV-S7)', powertrain: undefined, kind: 'cvt', gears: undefined, simulatedSteps: 7, manualMode: true },
    { trany: 'Automatic (A1)', powertrain: 'electric' as const, kind: 'single-speed', gears: 1, simulatedSteps: undefined, manualMode: false },
    { trany: 'Automatic (S8)', powertrain: undefined, kind: 'automatic', gears: 8, simulatedSteps: undefined, manualMode: true },
    { trany: 'Automatic 8-spd', powertrain: undefined, kind: 'automatic', gears: 8, simulatedSteps: undefined, manualMode: false },
    { trany: 'Automatic (S10)', powertrain: undefined, kind: 'automatic', gears: 10, simulatedSteps: undefined, manualMode: true },
    { trany: 'Automatic (L4)', powertrain: undefined, kind: 'automatic', gears: 4, simulatedSteps: undefined, manualMode: false },
    { trany: 'Automatic (A2)', powertrain: 'electric' as const, kind: 'automatic', gears: 2, simulatedSteps: undefined, manualMode: false },
    { trany: '', powertrain: undefined, kind: 'automatic', gears: undefined, simulatedSteps: undefined, manualMode: false },
    { trany: '', powertrain: 'electric' as const, kind: 'single-speed', gears: 1, simulatedSteps: undefined, manualMode: false },
  ])('parses "$trany" (powertrain=$powertrain) accurately', ({ trany, powertrain, kind, gears, simulatedSteps, manualMode }) => {
    const parsed = parseTransmission(trany, powertrain);
    expect(parsed.kind).toBe(kind);
    expect(parsed.gears).toBe(gears);
    expect(parsed.simulatedSteps).toBe(simulatedSteps);
    expect(parsed.manualMode).toBe(manualMode);
  });
});

describe('parseVehicleClass', () => {
  it('returns a valid VehicleClass for every VClass in the EPA census', () => {
    const vClasses = Object.keys(distinctValues.columns.VClass);
    expect(vClasses.length).toBeGreaterThan(25);
    for (const vClass of vClasses) {
      const parsed = parseVehicleClass(vClass);
      expect(VALID_VEHICLE_CLASSES).toContain(parsed.vehicleClass);
    }
  });

  it.each([
    { vClass: 'Compact Cars', displacementL: undefined, expected: 'compact' },
    { vClass: 'Subcompact Cars', displacementL: undefined, expected: 'compact' },
    { vClass: 'Minicompact Cars', displacementL: undefined, expected: 'compact' },
    { vClass: 'Midsize Cars', displacementL: undefined, expected: 'midsize' },
    { vClass: 'Large Cars', displacementL: undefined, expected: 'large' },
    { vClass: 'Two Seaters', displacementL: undefined, expected: 'sports' },
    { vClass: 'Minivan - 2WD', displacementL: undefined, expected: 'minivan' },
    { vClass: 'Standard Pickup Trucks 4WD', displacementL: undefined, expected: 'pickup' },
    { vClass: 'Small Pickup Trucks 2WD', displacementL: undefined, expected: 'pickup' },
    { vClass: 'Small Sport Utility Vehicle 4WD', displacementL: undefined, expected: 'suv-small' },
    { vClass: 'Standard Sport Utility Vehicle 4WD', displacementL: undefined, expected: 'suv-large' },
    { vClass: 'Sport Utility Vehicle - 4WD', displacementL: 2.0, expected: 'suv-small' },
    { vClass: 'Sport Utility Vehicle - 4WD', displacementL: 5.3, expected: 'suv-large' },
    { vClass: 'Vans, Cargo Type', displacementL: undefined, expected: 'van' },
    { vClass: 'Vans, Passenger Type', displacementL: undefined, expected: 'van' },
    { vClass: 'Small Station Wagons', displacementL: undefined, expected: 'wagon' },
    { vClass: 'Midsize Station Wagons', displacementL: undefined, expected: 'wagon' },
    { vClass: 'Midsize-Large Station Wagons', displacementL: undefined, expected: 'wagon' },
    { vClass: 'Midsizel Station Wagons', displacementL: undefined, expected: 'wagon' },
    { vClass: 'Special Purpose Vehicle', displacementL: undefined, expected: 'suv-large' },
  ])('maps "$vClass" (displ=$displacementL) to $expected', ({ vClass, displacementL, expected }) => {
    expect(parseVehicleClass(vClass, displacementL).vehicleClass).toBe(expected);
  });
});

describe('parseDrive', () => {
  it('handles every drive value in the EPA census', () => {
    const driveValues = Object.keys(distinctValues.columns.drive);
    for (const drive of driveValues) {
      const parsed = parseDrive(drive);
      if (drive === '') {
        expect(parsed).toBeUndefined();
      } else {
        expect(VALID_DRIVES).toContain(parsed);
      }
    }
  });

  it('disambiguates 2-Wheel Drive using vehicle class', () => {
    expect(parseDrive('2-Wheel Drive', 'Standard Pickup Trucks')).toBe('rwd');
    expect(parseDrive('2-Wheel Drive', 'Vans, Cargo Type')).toBe('rwd');
    expect(parseDrive('2-Wheel Drive', 'Compact Cars')).toBe('fwd');
    expect(parseDrive('2-Wheel Drive', 'Midsize Cars')).toBe('fwd');
  });

  it.each([
    { drive: 'Front-Wheel Drive', vClass: '', expected: 'fwd' },
    { drive: 'Rear-Wheel Drive', vClass: '', expected: 'rwd' },
    { drive: 'All-Wheel Drive', vClass: '', expected: 'awd' },
    { drive: '4-Wheel or All-Wheel Drive', vClass: '', expected: 'awd' },
    { drive: '4-Wheel Drive', vClass: '', expected: '4wd' },
    { drive: 'Part-time 4-Wheel Drive', vClass: '', expected: '4wd' },
    { drive: '', vClass: 'Standard Pickup Trucks 4WD', expected: '4wd' },
    { drive: '', vClass: 'Small Sport Utility Vehicle 4WD', expected: 'awd' },
  ])('parses "$drive" with vClass "$vClass" as $expected', ({ drive, vClass, expected }) => {
    expect(parseDrive(drive, vClass)).toBe(expected);
  });

  it.each([
    // EPA writes "4-Wheel Drive" on AWD cars and crossovers.
    { drive: '4-Wheel Drive', vClass: 'Midsize Cars', model: '3 5-Door 4WD', expected: 'awd' },
    { drive: '4-Wheel Drive', vClass: 'Minicompact Cars', model: '911 Carrera 4', expected: 'awd' },
    { drive: '4-Wheel Drive', vClass: 'Small Station Wagons', model: 'Outback', expected: 'awd' },
    { drive: '4-Wheel Drive', vClass: 'Small Sport Utility Vehicle 4WD', model: 'CX-5 4WD', expected: 'awd' },
    { drive: '4-Wheel Drive', vClass: 'Standard Sport Utility Vehicle 4WD', model: 'CX-90 4WD', expected: 'awd' },
    // Real 4x4s keep 4WD.
    { drive: '4-Wheel Drive', vClass: 'Small Sport Utility Vehicle 4WD', model: 'Wrangler 4dr 4WD', expected: '4wd' },
    { drive: '4-Wheel Drive', vClass: 'Small Sport Utility Vehicle 4WD', model: 'Bronco 4WD', expected: '4wd' },
    { drive: '4-Wheel Drive', vClass: 'Small Sport Utility Vehicle 4WD', model: 'Bronco Sport 4WD', expected: 'awd' },
    { drive: '4-Wheel Drive', vClass: 'Standard Sport Utility Vehicle 4WD', model: 'Tahoe 4WD', expected: '4wd' },
    { drive: '4-Wheel Drive', vClass: 'Standard Pickup Trucks 4WD', model: 'Silverado 4WD', expected: '4wd' },
    { drive: 'Part-time 4-Wheel Drive', vClass: 'Midsize Cars', model: 'Odd listing', expected: '4wd' },
    // No model name: SUVs stay 4WD as before.
    { drive: '4-Wheel Drive', vClass: 'Small Sport Utility Vehicle 4WD', model: '', expected: '4wd' },
  ])('reads "$drive" on a $vClass "$model" as $expected', ({ drive, vClass, model, expected }) => {
    expect(parseDrive(drive, vClass, model)).toBe(expected);
  });
});

describe('parsePowertrain', () => {
  const byCategory = new Map(rawSamples.map((s) => [s.category, mapEpaRecord(s.raw as Record<string, unknown>)]));

  it.each([
    { category: 'ev-sedan', powertrain: 'electric', fuel: 'electricity', mildHybrid: false },
    { category: 'ev-suv', powertrain: 'electric', fuel: 'electricity', mildHybrid: false },
    { category: 'ev-pickup', powertrain: 'electric', fuel: 'electricity', mildHybrid: false },
    { category: 'phev-car', powertrain: 'plugin-hybrid', fuel: 'gasoline', mildHybrid: false },
    { category: 'phev-minivan', powertrain: 'plugin-hybrid', fuel: 'gasoline', mildHybrid: false },
    { category: 'hybrid-car', powertrain: 'hybrid', fuel: 'gasoline', mildHybrid: false },
    { category: 'hybrid-suv', powertrain: 'hybrid', fuel: 'gasoline', mildHybrid: false },
    { category: 'diesel-car-manual', powertrain: 'diesel', fuel: 'diesel', mildHybrid: false },
    { category: 'diesel-pickup', powertrain: 'diesel', fuel: 'diesel', mildHybrid: false },
    { category: 'ffv-or-cng', powertrain: 'flex-fuel', fuel: 'gasoline', mildHybrid: false },
    { category: 'hydrogen', powertrain: 'hydrogen', fuel: 'hydrogen', mildHybrid: false },
    { category: 'gas-compact-cvt', powertrain: 'gas', fuel: 'gasoline', mildHybrid: false },
    { category: 'gas-midsize-8at', powertrain: 'gas', fuel: 'gasoline', mildHybrid: false },
    { category: 'sports-v8', powertrain: 'gas', fuel: 'gasoline', mildHybrid: false },
  ])('classifies sample $category as $powertrain / $fuel', ({ category, powertrain, fuel, mildHybrid }) => {
    const rec = byCategory.get(category);
    expect(rec).toBeDefined();
    expect(parsePowertrain(rec!)).toEqual({ powertrain, fuel, mildHybrid });
  });

  it('detects mild hybrids from engine description or 48V motor spec without promoting to full hybrid', () => {
    expect(
      parsePowertrain({
        atvType: undefined,
        fuelType: 'Premium',
        engineDescription: 'SIDI; Mild Hybrid',
        evMotor: undefined,
      }),
    ).toEqual({ powertrain: 'gas', fuel: 'gasoline', mildHybrid: true });

    expect(
      parsePowertrain({
        atvType: undefined,
        fuelType: 'Regular',
        engineDescription: 'SIDI',
        evMotor: '48V Li-Ion',
      }),
    ).toEqual({ powertrain: 'gas', fuel: 'gasoline', mildHybrid: true });
  });

  // Shapes from EPA vehicles.csv: 875 of 876 mild-hybrid records carry atvType "Hybrid".
  it.each([
    ['Ram 1500 eTorque', { engineDescription: 'Mild Hybrid; eTorque', evMotor: '48V Li-Ion', fuelType: 'Regular' }],
    ['Mercedes E450', { engineDescription: 'SIDI; Mild Hybrid', evMotor: '48V Li-Ion', fuelType: 'Premium' }],
    ['BMW X5 xDrive40i', { engineDescription: 'SIDI; Mild Hybrid', evMotor: '44V Li-Ion', fuelType: 'Premium' }],
    ['BMW 430i (no motor listed)', { engineDescription: 'SIDI; Mild Hybrid', evMotor: '', fuelType: 'Premium' }],
  ])('keeps a 48 V mild hybrid tagged atvType "Hybrid" a gas car (%s)', (_name, rec) => {
    expect(parsePowertrain({ atvType: 'Hybrid', ...rec })).toEqual({ powertrain: 'gas', fuel: 'gasoline', mildHybrid: true });
  });

  it('a high-voltage motor is a full hybrid even when EPA text says "Mild Hybrid" (Lexus UX 250h)', () => {
    expect(
      parsePowertrain({ atvType: 'Hybrid', fuelType: 'Regular', engineDescription: 'Mild Hybrid', evMotor: '216V Ni-MH' }),
    ).toEqual({ powertrain: 'hybrid', fuel: 'gasoline', mildHybrid: false });
    expect(parsePowertrain({ atvType: 'Hybrid', fuelType: 'Regular', engineDescription: '', evMotor: '288V Ni-MH' })).toEqual({
      powertrain: 'hybrid',
      fuel: 'gasoline',
      mildHybrid: false,
    });
  });
});

describe('parseMotorKw and parseBatteryKwh', () => {
  it.each([
    { input: '98 and 195 kW AC 3-Phase', expected: [98, 195] },
    { input: '175, 388 and 600 kW ACPM', expected: [175, 388, 600] },
    { input: '193 (front) 375 (rear) (100 kW-hr battery pack)', expected: [193, 375] },
    { input: '83kW DCPM', expected: [83] },
    { input: '288V Ni-MH', expected: [] },
    { input: 'TBD', expected: [] },
    { input: undefined, expected: [] },
  ])('parseMotorKw($input) -> $expected', ({ input, expected }) => {
    expect(parseMotorKw(input)).toEqual(expected);
  });

  it('parses every evMotor value in the EPA census without throwing or returning NaN', () => {
    const motors = Object.keys(distinctValues.columns.evMotor);
    expect(motors.length).toBeGreaterThan(50);
    for (const motor of motors) {
      const kws = parseMotorKw(motor);
      expect(Array.isArray(kws)).toBe(true);
      for (const kw of kws) {
        expect(Number.isFinite(kw)).toBe(true);
        expect(kw).toBeGreaterThan(0);
      }
    }
  });

  it('extracts battery capacity from kW-hr / kWh motor strings', () => {
    expect(parseBatteryKwh('193 (front) 375 (rear) (100 kW-hr battery pack)')).toBe(100);
    expect(parseBatteryKwh('(75 kWh battery)')).toBe(75);
    expect(parseBatteryKwh('83kW DCPM')).toBeUndefined();
    expect(parseBatteryKwh(undefined)).toBeUndefined();
  });
});

describe('looksLikeSportsCar', () => {
  it('matches known sports nameplates and excludes crossovers/ordinary sedans', () => {
    expect(looksLikeSportsCar('Mustang')).toBe(true);
    expect(looksLikeSportsCar('MX-5')).toBe(true);
    expect(looksLikeSportsCar('Golf R')).toBe(true);
    expect(looksLikeSportsCar('Mustang Mach-E AWD')).toBe(false);
    expect(looksLikeSportsCar('Civic 4Dr')).toBe(false);
  });
});
