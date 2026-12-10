import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import { FIXTURE_VEHICLES } from '../../shared/fixtures/vehicles';
import type { VehicleProfile } from '../../shared/types';
import { carTraits as driveTraits } from '../drives/carTraits';
import { buildVehicleProfile } from '../vehicleProfile';
import rawSamples from './fixtures/epa-raw-samples.json';
import { carTraits as styleTraits } from './styleModel';
import { vehicleTraits } from './traits';

const epaProfiles = rawSamples.map((s) => buildVehicleProfile(mapEpaRecord(s.raw as Record<string, unknown>)));
const cars: VehicleProfile[] = [...FIXTURE_VEHICLES, ...epaProfiles];

describe('one set of traits for the coach, style model and drives', () => {
  it.each(cars.map((v) => [v.label, v] as const))('%s: every view agrees with vehicleTraits', (_label, v) => {
    const t = vehicleTraits(v);
    const style = styleTraits(v);
    const drive = driveTraits(v);
    expect(style).toEqual({ ice: t.ice, hybrid: t.hybrid, electric: t.electric, redlineRpm: t.redlineRpm, drivenTraction: t.drivenTraction });
    expect(drive).toMatchObject({
      massKg: t.massKg,
      peakPowerKw: t.peakPowerKw,
      wPerKg: t.wPerKg,
      powerClass: t.powerClass,
      agility: t.agility,
      heavy: t.heavy,
      longBody: t.longBody,
      allWheel: t.allWheel,
      isEv: t.batteryElectric,
      motorDriven: t.electric,
      isHybrid: t.hybrid,
      regen: t.regen,
      offRoadCapable: t.offRoadCapable,
    });
  });

  it('keeps fuel cells electric but not battery-electric', () => {
    const mirai = epaProfiles.find((v) => v.powertrain === 'hydrogen')!;
    expect(vehicleTraits(mirai)).toMatchObject({ electric: true, batteryElectric: false, ice: false, redlineRpm: undefined });
    expect(driveTraits(mirai).isEv).toBe(false);
  });

  it('estimates redline from the engine', () => {
    const mx5 = FIXTURE_VEHICLES.find((v) => v.id === 'fixture-mx5-2020')!;
    const prius = FIXTURE_VEHICLES.find((v) => v.id === 'fixture-prius-2021')!;
    expect(vehicleTraits(prius).redlineRpm).toBe(5200);
    expect(vehicleTraits(mx5).redlineRpm).toBeGreaterThanOrEqual(6800);
  });

  it('guards against corrupted mass and power', () => {
    const t = vehicleTraits({ ...FIXTURE_VEHICLES[0], massKg: Number.NaN, peakPowerKw: -1 });
    expect(t.massKg).toBe(1500);
    expect(t.peakPowerKw).toBe(80);
  });
});
