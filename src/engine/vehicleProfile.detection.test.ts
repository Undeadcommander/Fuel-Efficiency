/** Personalization phase 2: sporty, 4WD and powertrain type decided from data, with nameplates as overrides. */
import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../server/lib/fueleconomy';
import { DEFAULT_STYLE } from '../shared/style';
import type { EpaVehicleRecord } from '../shared/types';
import { buildCoachReport } from './coach';
import { cueContext } from './cues/text';
import { planConfig } from './cues/profile';
import { carTraits as driveTraits } from './drives/carTraits';
import { createPhysicsModel } from './physics';
import { vehicleTraits } from './vehicleData/traits';
import {
  SPORTY_WPKG_ESTIMATED,
  SPORTY_WPKG_KNOWN,
  driveFromVin,
  looksSportyFromData,
  parseDrive,
  parsePowertrain,
  parseTransmission,
} from './vehicleData/epaParsing';
import rawSamples from './vehicleData/fixtures/epa-raw-samples.json';
import { buildManualProfile, buildVehicleProfile } from './vehicleProfile';

const record = (category: string, over: Partial<EpaVehicleRecord> = {}): EpaVehicleRecord => {
  const s = rawSamples.find((x) => x.category === category);
  if (!s) throw new Error(`no sample ${category}`);
  return { ...mapEpaRecord(s.raw as Record<string, unknown>), ...over };
};

/** A made-up 2027 compact no nameplate list knows. */
const zephyr = (over: Partial<EpaVehicleRecord> = {}) =>
  record('gas-compact-cvt', { year: 2027, make: 'Novus', model: 'Zephyr', baseModel: 'Zephyr', vehicleClass: 'Compact Cars', ...over });

describe('sporty from data', () => {
  const evidence = { wPerKg: 0, powerKnown: false, massKg: 1500, manual: false, coupeOrOpen: false, small: true };

  it('needs strong power-to-weight, a higher bar for estimated power', () => {
    expect(looksSportyFromData({ ...evidence, wPerKg: SPORTY_WPKG_KNOWN, powerKnown: true })).toBe(true);
    expect(looksSportyFromData({ ...evidence, wPerKg: SPORTY_WPKG_KNOWN + 20 })).toBe(false);
    expect(looksSportyFromData({ ...evidence, wPerKg: SPORTY_WPKG_ESTIMATED })).toBe(true);
  });

  it('needs a driver-focused choice and a car that is not heavy', () => {
    const quick = { ...evidence, wPerKg: 200, small: false };
    expect(looksSportyFromData(quick)).toBe(false); // a fast big sedan
    expect(looksSportyFromData({ ...quick, manual: true })).toBe(true);
    expect(looksSportyFromData({ ...quick, coupeOrOpen: true })).toBe(true);
    expect(looksSportyFromData({ ...quick, coupeOrOpen: true, massKg: 2400 })).toBe(false);
  });

  it('makes a made-up nameplate with ~130 W/kg (known power) a sports car', () => {
    const plain = buildVehicleProfile(zephyr());
    expect(plain.vehicleClass).toBe('compact');
    const tuned = buildVehicleProfile(zephyr(), { horsepower: 250, displacementL: 2.0 });
    const wPerKg = (tuned.peakPowerKw * 1000) / tuned.massKg;
    expect(wPerKg).toBeGreaterThan(120);
    expect(wPerKg).toBeLessThan(140);
    expect(tuned.vehicleClass).toBe('sports');
    expect(tuned.assumptions.some((a) => a.startsWith('Treated as a sports car: strong power for its weight'))).toBe(true);
    expect(tuned.provenance?.vehicleClass).toBe('derived');
    expect(buildVehicleProfile(zephyr({ model: 'GTI' })).provenance?.vehicleClass).toBe('epa');
  });

  it('counts a big estimated output in a coupe, but not in a family sedan', () => {
    const v8 = { displacementL: 5.0, cylinders: 8, fuelType: 'Premium' };
    expect(buildVehicleProfile(zephyr({ ...v8, model: 'Zephyr Coupe' })).vehicleClass).toBe('sports');
    const sedan = buildVehicleProfile(zephyr({ ...v8, vehicleClass: 'Large Cars', model: 'Zephyr Sedan' }));
    expect(sedan.vehicleClass).toBe('large');
  });

  it('still detects every nameplate the list knows, whatever the data says', () => {
    for (const model of ['Mustang', 'GTI', 'Civic Si', 'MX-5', 'WRX', 'Elantra N', 'Camaro', 'Supra']) {
      // A slow engine: only the nameplate can make these sporty.
      const p = buildVehicleProfile(zephyr({ model, displacementL: 1.5 }));
      expect(p.vehicleClass, model).toBe('sports');
    }
  });

  it('leaves a manual entry in the class the owner picked', () => {
    const p = buildManualProfile({
      year: 2027, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'manual', drivetrain: 'rwd',
      vehicleClass: 'compact', horsepower: 400,
    });
    expect(p.vehicleClass).toBe('compact');
  });
});

describe('true 4WD', () => {
  it('reads Special Purpose 4-Wheel Drive as a real 4WD system', () => {
    expect(parseDrive('4-Wheel Drive', 'Special Purpose Vehicle 4WD', 'Silverado 2500 HD')).toBe('4wd');
    expect(parseDrive('4-Wheel Drive', 'Small Sport Utility Vehicle 4WD', 'CX-5')).toBe('awd');
    expect(parseDrive('4-Wheel Drive', 'Standard Sport Utility Vehicle 4WD', 'Tahoe')).toBe('4wd');
  });

  it('maps vPIC drive types', () => {
    expect(driveFromVin('4WD/4-Wheel Drive/4x4')).toBe('4wd');
    expect(driveFromVin('AWD/All-Wheel Drive')).toBe('awd');
    expect(driveFromVin('4x2')).toBeUndefined();
    expect(driveFromVin('FWD/Front-Wheel Drive')).toBeUndefined();
    expect(driveFromVin(undefined)).toBeUndefined();
  });

  it('lets a VIN settle EPA "4-Wheel Drive" on an SUV the nameplate list does not know', () => {
    const suv = record('suv-large', { model: 'Trailmaster 4WD', drive: '4-Wheel Drive', vehicleClass: 'Standard Sport Utility Vehicle 4WD' });
    const plain = buildVehicleProfile(suv);
    expect(plain.drivetrain).toBe('awd');
    const vin = buildVehicleProfile(suv, { driveType: '4WD/4-Wheel Drive/4x4' });
    expect(vin.drivetrain).toBe('4wd');
    expect(vin.id).toBe(`epa-${suv.id}-4wd`);
    expect(vin.assumptions.some((a) => a.includes('your VIN decodes as a true 4WD system'))).toBe(true);
    expect(vin.provenance?.drivetrain).toBe('vin');
    expect(plain.provenance?.drivetrain).toBe('epa');
  });

  it('never turns a car into 4WD or a two-wheel-drive listing into AWD', () => {
    const awdCar = zephyr({ drive: '4-Wheel Drive' });
    expect(buildVehicleProfile(awdCar, { driveType: '4WD/4-Wheel Drive/4x4' }).drivetrain).toBe('awd');
    const fwd = buildVehicleProfile(zephyr(), { driveType: 'AWD/All-Wheel Drive' });
    expect(fwd.drivetrain).toBe('fwd');
    expect(fwd.id).toBe(`epa-${zephyr().id}`);
  });
});

describe('extended-range EVs', () => {
  const i3Rex = record('phev-car', {
    make: 'BMW',
    model: 'i3 with Range Extender',
    baseModel: 'i3',
    displacementL: 0.6,
    cylinders: 2,
    evRangeMi: 126,
    transmission: 'Automatic (A1)',
    evMotor: '125 kW AC Induction',
    vehicleClass: 'Subcompact Cars',
    drive: 'Rear-Wheel Drive',
  });

  it('are detected from the engine size, the range or a single-speed drive', () => {
    const phev = { atvType: 'Plug-in Hybrid', fuelType: 'Premium and Electricity' };
    expect(parsePowertrain({ ...phev, model: 'Solo', displacementL: 0.6, evRangeMi: 30 }).powertrain).toBe('extended-range-ev');
    expect(parsePowertrain({ ...phev, model: 'Hauler', displacementL: 3.6, evRangeMi: 145 }).powertrain).toBe('extended-range-ev');
    expect(parsePowertrain({ ...phev, model: 'Glide', displacementL: 1.5, evRangeMi: 61, transmission: 'Automatic (A1)' }).powertrain).toBe(
      'extended-range-ev',
    );
    // Outlander PHEV: single-speed too, but its engine drives the wheels at speed and its range is short.
    expect(parsePowertrain({ ...phev, model: 'Outlander PHEV', displacementL: 2.4, evRangeMi: 38, transmission: 'Automatic (A1)' }).powertrain).toBe(
      'plugin-hybrid',
    );
    expect(parsePowertrain({ ...phev, model: 'Volt', displacementL: 1.5, evRangeMi: 53, transmission: 'Automatic (variable gear ratios)' }).powertrain).toBe(
      'plugin-hybrid',
    );
    expect(parsePowertrain({ ...phev, model: 'Ramcharger', displacementL: 3.6, evRangeMi: 40 }).powertrain).toBe('extended-range-ev');
    expect(parsePowertrain({ atvType: 'EREV', fuelType: 'Regular Gas and Electricity' }).powertrain).toBe('extended-range-ev');
  });

  it('build an EV-like profile rated like a plug-in hybrid', () => {
    const p = buildVehicleProfile(i3Rex);
    expect(p.powertrain).toBe('extended-range-ev');
    expect(p.fuel.kind).toBe('gasoline');
    expect(p.transmission).toBe('single-speed');
    expect(p.efficientRpm).toBeUndefined();
    expect(p.regenCapable).toBe(true);
    expect(p.peakPowerKw).toBe(125); // the motor rating, not the 0.6 L engine
    expect(p.label).toContain('extended-range EV');
    expect(p.provenance?.peakPowerKw).toBe('epa');
    expect(p.provenance).not.toHaveProperty('efficientRpm');
    expect(p.assumptions.some((a) => a.startsWith('Extended-range EV: EPA files it as a plug-in hybrid'))).toBe(true);
    const t = vehicleTraits(p);
    expect(t).toMatchObject({ family: 'extended-range-ev', electric: true, batteryElectric: false, hybrid: false, ice: false });
    expect(t.redlineRpm).toBeUndefined();
  });

  it('take power from the motors, never from the range extender size', () => {
    const noMotor = buildVehicleProfile({ ...i3Rex, evMotor: '' });
    expect(noMotor.peakPowerKw).toBeGreaterThan(80); // a class-typical electric car, not a 0.6 L engine's ~35 kW
    expect(noMotor.provenance?.peakPowerKw).toBe('class-default');
    expect(parseTransmission('', 'extended-range-ev').kind).toBe('single-speed');
    expect(parseTransmission('Automatic (AV)', 'extended-range-ev').kind).toBe('single-speed');
  });

  it('get EV wording in route cues and Spirited drives', () => {
    const p = buildVehicleProfile(i3Rex);
    const model = createPhysicsModel(p);
    expect(model.kind).toBe('hybrid'); // energy math: a series hybrid on the range extender
    expect(cueContext(p, model, DEFAULT_STYLE, planConfig(DEFAULT_STYLE, model)).kind).toBe('ev');
    expect(driveTraits(p)).toMatchObject({ motorDriven: true, isEv: false });
  });

  it('ignore VIN horsepower (it may rate the range extender)', () => {
    const p = buildVehicleProfile(i3Rex, { horsepower: 34, displacementL: 0.6 });
    expect(p.provenance?.peakPowerKw).toBe('epa');
  });

  it('get EV driving advice plus plug-in and climbing tips, never shift or rpm advice', () => {
    const report = buildCoachReport(buildVehicleProfile(i3Rex), DEFAULT_STYLE);
    const ids = report.tips.map((t) => t.id);
    expect(ids).toContain('erev-plug-in');
    expect(ids).toContain('erev-climbs');
    expect(ids).not.toContain('phev-plug-in');
    expect(ids.some((id) => /shift|accel-hybrid-ev|pulse-glide|hybrid-meter/.test(id))).toBe(false);
    expect(report.overview).toContain('always drives on its electric motors');
    expect(report.accelerationGuide).not.toMatch(/rpm/);
  });

  it('can be entered by hand, as a single-speed car with an engine', () => {
    const p = buildManualProfile({
      year: 2027, make: 'Ram', model: '1500 Ramcharger', powertrain: 'extended-range-ev', transmission: 'automatic', drivetrain: '4wd',
      vehicleClass: 'pickup', displacementL: 3.6, evRangeMi: 145,
    });
    expect(p.transmission).toBe('single-speed');
    expect(p.fuel.kind).toBe('gasoline');
    expect(p.efficientRpm).toBeUndefined();
  });
});

describe('unknown EPA powertrain types', () => {
  it('map to the closest powertrain and say the advice is general', () => {
    expect(parsePowertrain({ atvType: 'Solar EV', fuelType: 'Electricity' })).toMatchObject({ powertrain: 'electric', unknownType: 'Solar EV' });
    expect(parsePowertrain({ atvType: 'HEV+', fuelType: 'Regular', engineDescription: 'Hybrid' })).toMatchObject({ powertrain: 'hybrid' });
    expect(parsePowertrain({ atvType: 'Ammonia', fuelType: 'Regular' })).toMatchObject({ powertrain: 'gas', unknownType: 'Ammonia' });
    expect(parsePowertrain({ atvType: 'Hybrid', fuelType: 'Regular' }).unknownType).toBeUndefined();

    const p = buildVehicleProfile(zephyr({ atvType: 'Ammonia' }));
    expect(p.powertrain).toBe('gas');
    expect(p.provenance?.powertrain).toBe('derived');
    expect(p.assumptions.some((a) => a.startsWith('New powertrain type: EPA lists “Ammonia”'))).toBe(true);
    expect(buildVehicleProfile(zephyr()).provenance?.powertrain).toBe('epa');
  });
});
