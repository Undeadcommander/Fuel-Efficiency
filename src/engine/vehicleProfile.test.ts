import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../server/lib/fueleconomy';
import type { VehicleProfile } from '../shared/types';
import { MS_PER_MPH } from '../shared/units';
import { steadyPer100km } from './vehicleData/energyModel';
import rawSamples from './vehicleData/fixtures/epa-raw-samples.json';
import { per100kmToRating } from './vehicleData/fuels';
import { type ManualVehicleInput, buildManualProfile, buildVehicleProfile, energyModelFor, sanitizeProfile } from './vehicleProfile';

const samples = rawSamples.map((s) => ({
  category: s.category,
  record: mapEpaRecord(s.raw as Record<string, unknown>),
  profile: buildVehicleProfile(mapEpaRecord(s.raw as Record<string, unknown>)),
}));

const sampleByCategory = new Map(samples.map((s) => [s.category, s]));

function assertProfileSanity(p: VehicleProfile) {
  expect(p.constantSpeedConsumption.length).toBeGreaterThanOrEqual(6);
  expect(p.constantSpeedConsumption[0].speedKmh).toBeLessThanOrEqual(20);
  expect(p.constantSpeedConsumption.at(-1)!.speedKmh).toBeGreaterThanOrEqual(130);

  for (let i = 0; i < p.constantSpeedConsumption.length; i++) {
    const pt = p.constantSpeedConsumption[i];
    expect(Number.isFinite(pt.per100km)).toBe(true);
    expect(pt.per100km).toBeGreaterThan(0);
    if (i > 0) {
      expect(pt.speedKmh).toBeGreaterThan(p.constantSpeedConsumption[i - 1].speedKmh);
    }
  }

  const at90 = p.constantSpeedConsumption.find((pt) => pt.speedKmh === 90);
  const at130 = p.constantSpeedConsumption.find((pt) => pt.speedKmh === 130);
  expect(at90).toBeDefined();
  expect(at130).toBeDefined();
  expect(at130!.per100km).toBeGreaterThan(at90!.per100km);

  expect(p.massKg).toBeGreaterThanOrEqual(1000);
  expect(p.massKg).toBeLessThanOrEqual(3400);
  expect(p.dragCoefficient).toBeGreaterThanOrEqual(0.2);
  expect(p.dragCoefficient).toBeLessThanOrEqual(0.6);
  expect(p.frontalAreaM2).toBeGreaterThanOrEqual(1.7);
  expect(p.frontalAreaM2).toBeLessThanOrEqual(4);
  expect(p.rollingResistance).toBeGreaterThanOrEqual(0.006);
  expect(p.rollingResistance).toBeLessThanOrEqual(0.014);
  expect(p.peakPowerKw).toBeGreaterThanOrEqual(50);
  expect(p.peakPowerKw).toBeLessThanOrEqual(700);

  if (p.powertrain === 'electric') {
    expect(p.drivetrainEfficiency).toBeGreaterThanOrEqual(0.6);
    expect(p.drivetrainEfficiency).toBeLessThanOrEqual(0.95);
  } else if (p.powertrain !== 'hydrogen') {
    expect(p.drivetrainEfficiency).toBeGreaterThanOrEqual(0.2);
    expect(p.drivetrainEfficiency).toBeLessThanOrEqual(0.45);
  }

  if (p.powertrain === 'electric' || p.powertrain === 'hydrogen') {
    expect(p.efficientRpm).toBeUndefined();
  } else {
    expect(p.efficientRpm).toBeDefined();
    expect(p.efficientRpm!.min).toBeLessThan(p.efficientRpm!.max);
  }

  expect(p.sweetSpotSpeedMs.min).toBeLessThan(p.sweetSpotSpeedMs.max);
  expect(p.sweetSpotSpeedMs.min).toBeGreaterThanOrEqual(8);
  expect(p.sweetSpotSpeedMs.max).toBeLessThanOrEqual(40);

  expect(p.label).toContain(String(p.selection.year));
  expect(p.label).toContain(p.selection.make);
  expect(p.label).toContain(p.selection.model.replace(/\s+/g, ' '));
  expect(p.assumptions.length).toBeGreaterThanOrEqual(6);
  for (const note of p.assumptions) {
    expect(note.trim().length).toBeGreaterThan(10);
  }
}

describe('buildVehicleProfile on all 26 EPA samples', () => {
  it.each(samples)('produces a physically plausible profile for $category', ({ record, profile }) => {
    assertProfileSanity(profile);
    expect(profile.id).toBe(`epa-${record.id}`);
    expect(profile.ratedCityMpg).toBe(record.cityMpg);
    expect(profile.ratedHighwayMpg).toBe(record.highwayMpg);
    expect(profile.ratedCombinedMpg).toBe(record.combinedMpg);
  });

  it.each(samples.filter((s) => s.profile.powertrain !== 'hydrogen'))(
    'steady 65 mph rating is 0.95x-1.35x EPA highway for $category',
    ({ profile }) => {
      const steady65 = per100kmToRating(steadyPer100km(energyModelFor(profile), 65 * MS_PER_MPH), profile.fuel.kind);
      expect(steady65).toBeGreaterThanOrEqual(profile.ratedHighwayMpg * 0.95);
      expect(steady65).toBeLessThanOrEqual(profile.ratedHighwayMpg * 1.35);
    },
  );

  it('classifies key sample categories accurately', () => {
    const hybridCar = sampleByCategory.get('hybrid-car')!.profile;
    expect(hybridCar.powertrain).toBe('hybrid');
    expect(hybridCar.regenCapable).toBe(true);

    const phevCar = sampleByCategory.get('phev-car')!.profile;
    expect(phevCar.powertrain).toBe('plugin-hybrid');
    expect(phevCar.fuel.kind).toBe('gasoline');

    for (const evCat of ['ev-sedan', 'ev-suv', 'ev-pickup']) {
      const ev = sampleByCategory.get(evCat)!.profile;
      expect(ev.powertrain).toBe('electric');
      expect(ev.transmission).toBe('single-speed');
      expect(ev.fuel.kind).toBe('electricity');
    }

    expect(sampleByCategory.get('hydrogen')!.profile.fuel.kind).toBe('hydrogen');
    expect(sampleByCategory.get('sports-manual-na')!.profile.vehicleClass).toBe('sports');
    expect(sampleByCategory.get('sports-v8')!.profile.vehicleClass).toBe('sports');
    expect(sampleByCategory.get('diesel-car-manual')!.profile.vehicleClass).not.toBe('sports');

    const pickupTurbo = sampleByCategory.get('gas-pickup-turbo')!.profile;
    expect(pickupTurbo.vehicleClass).toBe('pickup');
    expect(pickupTurbo.drivetrain).toBe('4wd');
    expect(pickupTurbo.forcedInduction).toBe(true);
    expect(pickupTurbo.transmission).toBe('automatic');
    expect(pickupTurbo.gears).toBe(10);

    expect(sampleByCategory.get('turbo-dct')!.profile.transmission).toBe('dct');
  });
});

describe('buildManualProfile', () => {
  const baseManual: ManualVehicleInput = {
    year: 2022,
    make: 'Honda',
    model: 'Civic',
    powertrain: 'gas',
    transmission: 'cvt',
    drivetrain: 'fwd',
    vehicleClass: 'compact',
  };

  it('estimates plausible MPG when omitted across powertrains and classes', () => {
    const gasCompact = buildManualProfile(baseManual);
    assertProfileSanity(gasCompact);
    expect(gasCompact.ratedCombinedMpg).toBeGreaterThanOrEqual(22);
    expect(gasCompact.ratedCombinedMpg).toBeLessThanOrEqual(45);

    const gasPickup = buildManualProfile({
      year: 2022,
      make: 'Ford',
      model: 'F-150',
      powertrain: 'gas',
      transmission: 'automatic',
      gears: 10,
      drivetrain: '4wd',
      vehicleClass: 'pickup',
    });
    assertProfileSanity(gasPickup);
    expect(gasPickup.ratedCombinedMpg).toBeGreaterThanOrEqual(12);
    expect(gasPickup.ratedCombinedMpg).toBeLessThanOrEqual(26);

    const diesel = buildManualProfile({
      year: 2020,
      make: 'Chevrolet',
      model: 'Cruze',
      powertrain: 'diesel',
      transmission: 'automatic',
      gears: 9,
      drivetrain: 'fwd',
      vehicleClass: 'compact',
      displacementL: 1.6,
    });
    assertProfileSanity(diesel);
    expect(diesel.fuel.kind).toBe('diesel');

    const hybrid = buildManualProfile({
      year: 2022,
      make: 'Toyota',
      model: 'Prius',
      powertrain: 'hybrid',
      transmission: 'cvt',
      drivetrain: 'fwd',
      vehicleClass: 'midsize',
      displacementL: 1.8,
    });
    assertProfileSanity(hybrid);
    expect(hybrid.ratedCombinedMpg).toBeGreaterThanOrEqual(40);
    expect(hybrid.ratedCombinedMpg).toBeLessThanOrEqual(65);

    const phev = buildManualProfile({
      year: 2022,
      make: 'Toyota',
      model: 'RAV4 Prime',
      powertrain: 'plugin-hybrid',
      transmission: 'cvt',
      drivetrain: 'awd',
      vehicleClass: 'suv-small',
      displacementL: 2.5,
      evRangeMi: 42,
    });
    assertProfileSanity(phev);
    expect(phev.powertrain).toBe('plugin-hybrid');
    expect(phev.fuel.kind).toBe('gasoline');

    const ev = buildManualProfile({
      year: 2023,
      make: 'Hyundai',
      model: 'Ioniq 6',
      powertrain: 'electric',
      transmission: 'single-speed',
      drivetrain: 'rwd',
      vehicleClass: 'midsize',
      evRangeMi: 250,
    });
    assertProfileSanity(ev);
    expect(ev.ratedCombinedMpg).toBeGreaterThanOrEqual(80);
    expect(ev.ratedCombinedMpg).toBeLessThanOrEqual(150);
  });

  it('preserves entered MPG, curb weight, horsepower, id, and VIN selection source', () => {
    const withCombined = buildManualProfile({ ...baseManual, combinedMpg: 37 });
    assertProfileSanity(withCombined);
    expect(withCombined.ratedCombinedMpg).toBe(37);
    expect(withCombined.id.startsWith('manual-')).toBe(true);
    expect(withCombined.selection.source).toBe('manual');

    const withCityHwy = buildManualProfile({
      ...baseManual,
      cityMpg: 29,
      highwayMpg: 41,
      curbWeightLb: 3000,
      horsepower: 200,
      vin: '1HGCV1F10JA000001',
    });
    assertProfileSanity(withCityHwy);
    expect(withCityHwy.ratedCityMpg).toBe(29);
    expect(withCityHwy.ratedHighwayMpg).toBe(41);
    expect(Math.abs(withCityHwy.massKg - (3000 * 0.4536 + 80))).toBeLessThanOrEqual(1);
    expect(withCityHwy.peakPowerKw).toBeCloseTo(200 * 0.7457, 0);
    expect(withCityHwy.selection.source).toBe('vin');
  });
});

describe('EPA display names (2025 Mazda3)', () => {
  const mazda = (model: string, vehicleClass: string, drive: string, id: number) =>
    mapEpaRecord({
      id: String(id),
      year: '2025',
      make: 'Mazda',
      model,
      baseModel: '3',
      VClass: vehicleClass,
      drive,
      trany: 'Automatic (S6)',
      cylinders: '4',
      displ: '2.5',
      fuelType: 'Regular',
      city08: '27',
      highway08: '35',
      comb08: '30',
      eng_dscr: 'SIDI',
      startStop: 'N',
      cylDeact: 'Y',
    });

  it('shows the hatchback by its real name, keeps the raw EPA name, and models it as a compact', () => {
    const hatch = buildVehicleProfile(mazda('3 5-Door 2WD', 'Midsize Cars', 'Front-Wheel Drive', 48027));
    expect(hatch.label.startsWith('2025 Mazda3 Hatchback · ')).toBe(true);
    expect(hatch.selection).toMatchObject({ model: 'Mazda3 Hatchback', epaModel: '3 5-Door 2WD', make: 'Mazda' });
    expect(hatch.vehicleClass).toBe('compact');
    expect(hatch.assumptions.join(' ')).toContain('“3 5-Door 2WD”');
    expect(hatch.assumptions.join(' ')).toMatch(/compact hatchback/);
    assertProfileSanity(hatch);

    const sedan = buildVehicleProfile(mazda('3 4-Door 2WD', 'Compact Cars', 'Front-Wheel Drive', 48020));
    expect(sedan.selection.model).toBe('Mazda3 Sedan');
    expect(sedan.vehicleClass).toBe('compact');
    expect(Math.abs(hatch.massKg - sedan.massKg)).toBeLessThan(60);
  });

  it('treats EPA "4-Wheel Drive" on the Mazda3 as all-wheel drive', () => {
    const awd = buildVehicleProfile(mazda('3 5-Door 4WD', 'Midsize Cars', '4-Wheel Drive', 48030));
    expect(awd.drivetrain).toBe('awd');
    expect(awd.selection.model).toBe('Mazda3 Hatchback AWD');
    expect(awd.assumptions.join(' ')).toMatch(/all-wheel-drive system/);
  });
});

describe('sanitizeProfile curve repair', () => {
  const evInput: ManualVehicleInput = {
    year: 2023,
    make: 'Hyundai',
    model: 'Ioniq 6',
    powertrain: 'electric',
    transmission: 'single-speed',
    drivetrain: 'rwd',
    vehicleClass: 'midsize',
    combinedMpg: 120,
  };

  it('repairs a missing EV curve in kWh/100 km, not liters', () => {
    const ev = buildManualProfile(evInput);
    const repaired = sanitizeProfile({ ...ev, constantSpeedConsumption: [] });
    assertProfileSanity(repaired);
    const at50 = repaired.constantSpeedConsumption.find((c) => c.speedKmh === 50)!;
    // 120 MPGe = 120 mi per 33.705 kWh = ~17.5 kWh/100 km (the liter formula gave ~1.96)
    expect(at50.per100km).toBeGreaterThan(16);
    expect(at50.per100km).toBeLessThan(19);
  });

  it('repairs a missing gasoline curve in L/100 km', () => {
    const gas = buildManualProfile({ ...evInput, powertrain: 'gas', transmission: 'automatic', combinedMpg: 30 });
    const repaired = sanitizeProfile({ ...gas, constantSpeedConsumption: [] });
    assertProfileSanity(repaired);
    const at50 = repaired.constantSpeedConsumption.find((c) => c.speedKmh === 50)!;
    expect(at50.per100km).toBeCloseTo(7.84, 1);
  });
});

describe('buildManualProfile EV range', () => {
  const ev: ManualVehicleInput = {
    year: 2023,
    make: 'Test',
    model: 'Long-Range EV',
    powertrain: 'electric',
    transmission: 'single-speed',
    drivetrain: 'rwd',
    vehicleClass: 'midsize',
    combinedMpg: 120,
  };

  it('uses a typed electric range (with the combined MPGe) to size the battery and weight', () => {
    const without = buildManualProfile(ev);
    const longRange = buildManualProfile({ ...ev, evRangeMi: 500 });
    const shortRange = buildManualProfile({ ...ev, evRangeMi: 150 });
    expect(longRange.massKg).toBeGreaterThan(without.massKg + 100);
    expect(shortRange.massKg).toBeLessThan(without.massKg);
  });

  it('never leaves single-speed on an engine, and rounds gears and cylinders', () => {
    const p = buildManualProfile({ ...ev, powertrain: 'gas', transmission: 'single-speed', gears: 6.4, cylinders: 3.6 });
    expect(p.transmission).toBe('automatic');
    expect(p.gears).toBe(6);
  });
});
