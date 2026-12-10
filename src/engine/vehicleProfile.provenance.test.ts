import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../server/lib/fueleconomy';
import rawSamples from './vehicleData/fixtures/epa-raw-samples.json';
import { buildManualProfile, buildVehicleProfile, sanitizeProfile } from './vehicleProfile';

const record = (category: string) => {
  const s = rawSamples.find((x) => x.category === category);
  if (!s) throw new Error(`no sample ${category}`);
  return mapEpaRecord(s.raw as Record<string, unknown>);
};

const HP_TO_KW = 0.7457;

describe('VIN horsepower on EPA listings', () => {
  const civic = record('gas-compact-cvt'); // 2.0 L

  it('uses a plausible VIN rating and tags it as from the VIN', () => {
    const plain = buildVehicleProfile(civic);
    const tuned = buildVehicleProfile(civic, { horsepower: 158, displacementL: 2.0 });
    expect(tuned.peakPowerKw).toBe(Math.round(158 * HP_TO_KW));
    expect(tuned.provenance?.peakPowerKw).toBe('vin');
    expect(tuned.assumptions.some((a) => a.startsWith('Power: 158 hp from your VIN'))).toBe(true);
    // Different physics, so a different cache key than the plain listing.
    expect(tuned.id).toBe(`epa-${civic.id}-vin158`);
    expect(plain.id).toBe(`epa-${civic.id}`);
    expect(plain.provenance?.peakPowerKw).toBe('derived');
  });

  it('ignores a decode whose engine size does not match the listing', () => {
    const p = buildVehicleProfile(civic, { horsepower: 180, displacementL: 1.5 });
    expect(p.provenance?.peakPowerKw).toBe('derived');
    expect(p.id).toBe(`epa-${civic.id}`);
    expect(p.assumptions.some((a) => a.startsWith('VIN: decoded a 1.5 L engine'))).toBe(true);
  });

  it('needs the decoded engine size to check a combustion engine against', () => {
    const p = buildVehicleProfile(civic, { horsepower: 158 });
    expect(p.provenance?.peakPowerKw).toBe('derived');
    expect(p.assumptions.some((a) => a.includes('did not include an engine size'))).toBe(true);
  });

  it('rejects a decode with another cylinder count or boost', () => {
    const cyl = buildVehicleProfile(civic, { horsepower: 158, displacementL: 2.0, cylinders: 6 });
    expect(cyl.provenance?.peakPowerKw).toBe('derived');
    expect(cyl.assumptions.some((a) => a.startsWith('VIN: decoded 6 cylinders'))).toBe(true);
    const turbo = buildVehicleProfile(civic, { horsepower: 158, displacementL: 2.0, turbo: true });
    expect(turbo.provenance?.peakPowerKw).toBe('derived');
    const vn = record('turbo-dct'); // Veloster N 2.0 turbo
    expect(buildVehicleProfile(vn, { horsepower: 275, displacementL: 2.0, turbo: false }).provenance?.peakPowerKw).toBe('derived');
    expect(buildVehicleProfile(vn, { horsepower: 275, displacementL: 2.0, turbo: true }).provenance?.peakPowerKw).toBe('vin');
  });

  it('accepts a non-turbo flag on a supercharged engine', () => {
    const srt = record('supercharged');
    const p = buildVehicleProfile(srt, { horsepower: 717, displacementL: 6.2, cylinders: 8, turbo: false });
    expect(p.provenance?.peakPowerKw).toBe('vin');
  });

  it('ignores an implausible rating for the engine size', () => {
    const p = buildVehicleProfile(civic, { horsepower: 600, displacementL: 2.0 });
    expect(p.provenance?.peakPowerKw).toBe('derived');
    expect(p.assumptions.some((a) => a.includes('far from what this engine typically makes'))).toBe(true);
  });

  it('ignores missing or out-of-range values silently', () => {
    for (const horsepower of [undefined, 0, 10, Number.NaN, 5000]) {
      const p = buildVehicleProfile(civic, { horsepower, displacementL: 2.0 });
      expect(p.id).toBe(`epa-${civic.id}`);
      expect(p.assumptions.some((a) => a.startsWith('VIN:'))).toBe(false);
    }
  });

  it('keeps the EPA motor rating for EVs', () => {
    const tesla = record('ev-sedan');
    const p = buildVehicleProfile(tesla, { horsepower: 480 });
    expect(p.provenance?.peakPowerKw).toBe('epa');
    expect(p.id).toBe(`epa-${tesla.id}`);
  });

  it('leaves hybrids on the estimate, since vPIC may rate the engine or the system', () => {
    const prime = record('phev-car');
    const p = buildVehicleProfile(prime, { horsepower: 95, displacementL: 1.8 });
    expect(p.provenance?.peakPowerKw).toBe('derived');
    expect(p.id).toBe(`epa-${prime.id}`);
    expect(p.assumptions.some((a) => a.startsWith('VIN: on a hybrid'))).toBe(true);
  });
});

describe('profile provenance', () => {
  it('tags an EPA gas car', () => {
    const p = buildVehicleProfile(record('gas-midsize-8at'));
    expect(p.provenance).toEqual({
      powertrain: 'epa',
      transmission: 'epa',
      drivetrain: 'epa',
      vehicleClass: 'epa',
      ratings: 'epa',
      massKg: 'derived',
      peakPowerKw: 'derived',
      aero: 'class-default',
      rollingResistance: 'class-default',
      efficientRpm: 'derived',
    });
  });

  it('has no rpm band entry for electric drive', () => {
    for (const cat of ['ev-sedan', 'hydrogen']) {
      const p = buildVehicleProfile(record(cat));
      expect(p.provenance).toBeDefined();
      expect(p.provenance!.efficientRpm).toBeUndefined();
    }
  });

  it('marks what the owner typed', () => {
    const p = buildManualProfile({
      year: 2026,
      make: 'Example',
      model: 'Roadster',
      powertrain: 'gas',
      transmission: 'manual',
      gears: 6,
      drivetrain: 'rwd',
      vehicleClass: 'sports',
      cityMpg: 26,
      highwayMpg: 34,
      curbWeightLb: 2400,
      horsepower: 181,
      displacementL: 2.0,
    });
    expect(p.provenance).toMatchObject({ powertrain: 'owner', ratings: 'owner', massKg: 'owner', peakPowerKw: 'owner', efficientRpm: 'derived' });
  });

  it('falls back to class defaults when the owner gives only the basics', () => {
    const p = buildManualProfile({
      year: 2027,
      make: 'Example',
      model: 'Crossover',
      powertrain: 'gas',
      transmission: 'automatic',
      drivetrain: 'awd',
      vehicleClass: 'suv-small',
    });
    expect(p.provenance).toMatchObject({ ratings: 'class-default', massKg: 'class-default', peakPowerKw: 'class-default', efficientRpm: 'class-default' });
  });

  it('does not call filled-in EPA ratings EPA data', () => {
    const civic = record('gas-compact-cvt');
    expect(buildVehicleProfile({ ...civic, cityMpg: 0 }).provenance?.ratings).toBe('derived');
    expect(buildVehicleProfile({ ...civic, cityMpg: 0, highwayMpg: 0, combinedMpg: 0 }).provenance?.ratings).toBe('class-default');
  });

  it('gives hybrids the type-wide rpm band', () => {
    expect(buildVehicleProfile(record('hybrid-car')).provenance?.efficientRpm).toBe('class-default');
  });

  it('survives sanitizing', () => {
    const p = buildVehicleProfile(record('hybrid-car'));
    expect(sanitizeProfile(p).provenance).toEqual(p.provenance);
  });
});
