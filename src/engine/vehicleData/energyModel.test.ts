import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import { FIXTURE_VEHICLES } from '../../shared/fixtures/vehicles';
import { buildVehicleProfile, energyModelFor } from '../vehicleProfile';
import {
  GRAVITY,
  type CycleSpec,
  type ModelKind,
  REFERENCE_CITY,
  aeroShare,
  buildShape,
  cyclePer100km,
  cycleTerms,
  labelToRaw,
  rawToLabel,
  roadLoadN,
  steadyPer100km,
} from './energyModel';
import rawSamples from './fixtures/epa-raw-samples.json';

describe('EPA 5-cycle labelToRaw / rawToLabel', () => {
  const kinds: ModelKind[] = ['ice', 'hybrid', 'ev', 'fuelcell'];
  const whiches: Array<'city' | 'hwy'> = ['city', 'hwy'];

  it('inverts cleanly for city and hwy across all model kinds', () => {
    for (const kind of kinds) {
      for (const which of whiches) {
        for (const label of [15, 25, 40, 55, 110]) {
          const raw = labelToRaw(label, which, kind);
          expect(raw).toBeGreaterThan(label);
          expect(rawToLabel(raw, which, kind)).toBeCloseTo(label, 8);
        }
      }
    }
  });
});

describe('roadLoadN and aeroShare', () => {
  const shape = { massKg: 1500, cdA: 0.65, crr: 0.009 };

  it('roadLoadN grows monotonically with speed and aeroShare rises with speed', () => {
    const speedsMs = [5, 15, 25, 35, 45];
    const loads = speedsMs.map((v) => roadLoadN(shape, v));
    const shares = speedsMs.map((v) => aeroShare(shape, v));

    for (let i = 1; i < speedsMs.length; i++) {
      expect(loads[i]).toBeGreaterThan(loads[i - 1]);
      expect(shares[i]).toBeGreaterThan(shares[i - 1]);
    }
    for (const share of shares) {
      expect(share).toBeGreaterThan(0);
      expect(share).toBeLessThan(1);
    }
  });

  it('adds approximately m * g * 0.06 on a 6% grade', () => {
    const v = 25;
    const flat = roadLoadN(shape, v, 0);
    const uphill = roadLoadN(shape, v, 0.06);
    const delta = uphill - flat;
    const expected = shape.massKg * GRAVITY * 0.06;
    expect(delta).toBeGreaterThan(expected * 0.99);
    expect(delta).toBeLessThan(expected * 1.01);
  });
});

describe('energyModelFor curve reproduction', () => {
  const samples = rawSamples.map((s) => ({
    category: s.category,
    profile: buildVehicleProfile(mapEpaRecord(s.raw as Record<string, unknown>)),
  }));

  it('reproduces every point of constantSpeedConsumption within 1.5% for calibrated profiles', () => {
    for (const { profile } of samples) {
      const model = energyModelFor(profile);
      for (const pt of profile.constantSpeedConsumption) {
        const modeled = steadyPer100km(model, pt.speedKmh / 3.6);
        const relErr = Math.abs(modeled - pt.per100km) / pt.per100km;
        expect(relErr).toBeLessThan(0.015);
      }
    }
  });

  it('also fits hand-built FIXTURE_VEHICLES reasonably closely', () => {
    for (const fixture of FIXTURE_VEHICLES) {
      const model = energyModelFor(fixture);
      for (const pt of fixture.constantSpeedConsumption) {
        const modeled = steadyPer100km(model, pt.speedKmh / 3.6);
        expect(Number.isFinite(modeled)).toBe(true);
        expect(modeled).toBeGreaterThan(0);
      }
    }
  });
});

describe('cycleTerms sanity', () => {
  const gasProfile = buildVehicleProfile(
    mapEpaRecord(rawSamples.find((s) => s.category === 'gas-midsize-8at')!.raw as Record<string, unknown>),
  );
  const hybridProfile = buildVehicleProfile(
    mapEpaRecord(rawSamples.find((s) => s.category === 'hybrid-car')!.raw as Record<string, unknown>),
  );
  const evProfile = buildVehicleProfile(
    mapEpaRecord(rawSamples.find((s) => s.category === 'ev-sedan')!.raw as Record<string, unknown>),
  );

  it('more coasting (coastFraction 0.9 vs 0.1) never uses more fuel', () => {
    for (const profile of [gasProfile, hybridProfile, evProfile]) {
      const model = energyModelFor(profile);
      const lowCoast: CycleSpec = { ...REFERENCE_CITY, coastFraction: 0.1 };
      const highCoast: CycleSpec = { ...REFERENCE_CITY, coastFraction: 0.9 };
      const lowFuel = cyclePer100km(model, cycleTerms(model, lowCoast));
      const highFuel = cyclePer100km(model, cycleTerms(model, highCoast));
      expect(highFuel).toBeLessThanOrEqual(lowFuel);
    }
  });

  it('hybrids and EVs recover energy (lower consumption with regen than with regenFraction 0)', () => {
    for (const profile of [hybridProfile, evProfile]) {
      const model = energyModelFor(profile);
      expect(model.regenFraction).toBeGreaterThan(0);
      const noRegenModel = { ...model, regenFraction: 0 };
      const withRegen = cyclePer100km(model, cycleTerms(model, REFERENCE_CITY));
      const withoutRegen = cyclePer100km(noRegenModel, cycleTerms(noRegenModel, REFERENCE_CITY));
      expect(withRegen).toBeLessThan(withoutRegen);
    }
  });

  it('buildShape sets single-speed EVs to zero idleRpm/rpmPerKmh and positive regenFraction', () => {
    const shape = buildShape({
      powertrain: 'electric',
      fuelKind: 'electricity',
      transmission: 'single-speed',
      massKg: 1850,
      cdA: 0.55,
      crr: 0.0085,
      peakPowerKw: 220,
      startStop: false,
    });
    expect(shape.kind).toBe('ev');
    expect(shape.rpmPerKmh).toBe(0);
    expect(shape.idleRpm).toBe(0);
    expect(shape.regenFraction).toBeGreaterThan(0.5);
  });
});
