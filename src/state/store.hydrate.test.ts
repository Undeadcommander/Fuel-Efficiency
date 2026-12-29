// @vitest-environment jsdom
/** Saved settings must survive a reload (hydration runs synchronously inside create()). */
import { describe, expect, it, vi } from 'vitest';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';

vi.mock('../api/client', () => ({ api: {} }));

describe('reload', () => {
  it('restores a saved vehicle and red-light settings', async () => {
    localStorage.setItem(
      'throttle-coach',
      JSON.stringify({
        state: { vehicle: CIVIC_2020, signals: { redChance: 0.65, redWaitS: 45, overrides: { '37.4499,-122.3989': 0.15 } } },
        version: 1,
      }),
    );
    const { useAppStore } = await import('./store');
    const s = useAppStore.getState();
    expect(useAppStore.persist.hasHydrated()).toBe(true);
    expect(s.vehicle?.id).toBe(CIVIC_2020.id);
    expect(s.signals).toMatchObject({ redChance: 0.65, redWaitS: 45, overrides: { '37.4499,-122.3989': 0.15 } });
  });
});

describe('reload of a car saved before EPA names were cleaned up', () => {
  it('rebuilds it from its EPA record and keeps the VIN source', async () => {
    vi.resetModules();
    const { mapEpaRecord } = await import('../../server/lib/fueleconomy');
    const { buildVehicleProfile } = await import('../engine/vehicleProfile');
    const record = mapEpaRecord({
      id: '48027', year: '2025', make: 'Mazda', model: '3 5-Door 2WD', VClass: 'Midsize Cars', drive: 'Front-Wheel Drive',
      trany: 'Automatic (S6)', cylinders: '4', displ: '2.5', fuelType: 'Regular', city08: '27', highway08: '35', comb08: '30',
    });
    const fresh = buildVehicleProfile(record);
    const legacy = {
      ...fresh,
      label: '2025 Mazda 3 5-Door 2WD · old',
      selection: { source: 'vin', vin: 'JM1BPAMM1S1000000', epaId: 48027, year: 2025, make: 'Mazda', model: '3 5-Door 2WD' },
    };
    localStorage.setItem('throttle-coach', JSON.stringify({ state: { vehicle: legacy }, version: 1 }));
    const { useAppStore } = await import('./store');
    const v = useAppStore.getState().vehicle!;
    expect(v.label.startsWith('2025 Mazda3 Hatchback')).toBe(true);
    expect(v.selection).toMatchObject({ source: 'vin', vin: 'JM1BPAMM1S1000000', model: 'Mazda3 Hatchback', epaModel: '3 5-Door 2WD' });
  });
});

describe('reload of a car saved before provenance was recorded', () => {
  it('rebuilds an EPA electric car with saved feature tuning to tier 2 on startup', async () => {
    vi.resetModules();
    localStorage.clear();
    const { mapEpaRecord } = await import('../../server/lib/fueleconomy');
    const { buildVehicleProfile } = await import('../engine/vehicleProfile');
    const { carKey, tuneVehicle } = await import('../engine/vehicleData/tuning');
    const { vehicleConfidence } = await import('../engine/vehicleData/confidence');
    const evRecord = mapEpaRecord({
      id: '47123', year: '2024', make: 'Hyundai', model: 'Ioniq 5 Long Range AWD', VClass: 'Small Sport Utility Vehicle 4WD',
      drive: 'All-Wheel Drive', trany: 'Automatic (A1)', fuelType: 'Electricity', evMotor: '74 kW and 165 kW',
      city08: '110', highway08: '87', comb08: '98', combE: '34', range: '260',
    });
    const fresh = buildVehicleProfile(evRecord);
    const tuned = tuneVehicle(fresh, { regen: 'one-pedal' });
    // Saved after selection.epaModel existed, before provenance existed, then tuned once on the previous build
    // (same tuned id, partial provenance without ratings or peakPowerKw).
    const stale = { ...tuned, provenance: { features: 'owner' as const } };
    localStorage.setItem('throttle-coach', JSON.stringify({ state: { vehicle: stale }, version: 1 }));
    localStorage.setItem('throttle-coach-owner', JSON.stringify({ state: { tuning: { [carKey(fresh)]: { regen: 'one-pedal' } }, fuelLog: {} }, version: 1 }));

    const { useAppStore } = await import('./store');
    const v = useAppStore.getState().vehicle!;
    expect(v.provenance).toMatchObject({ ratings: 'epa', peakPowerKw: 'epa', features: 'owner' });
    expect(vehicleConfidence(v)).toMatchObject({ tier: 2, label: 'Tuned to your car' });
  });

  it('rebuilds an untuned pre-provenance EPA electric car so it gets its motor power and upgrade prompt', async () => {
    vi.resetModules();
    localStorage.clear();
    const { mapEpaRecord } = await import('../../server/lib/fueleconomy');
    const { buildVehicleProfile } = await import('../engine/vehicleProfile');
    const { vehicleConfidence } = await import('../engine/vehicleData/confidence');
    const evRecord = mapEpaRecord({
      id: '47123', year: '2024', make: 'Hyundai', model: 'Ioniq 5 Long Range AWD', VClass: 'Small Sport Utility Vehicle 4WD',
      drive: 'All-Wheel Drive', trany: 'Automatic (A1)', fuelType: 'Electricity', evMotor: '74 kW and 165 kW',
      city08: '110', highway08: '87', comb08: '98', combE: '34', range: '260',
    });
    const legacy = { ...buildVehicleProfile(evRecord), provenance: undefined };
    localStorage.setItem('throttle-coach', JSON.stringify({ state: { vehicle: legacy }, version: 1 }));

    const { useAppStore } = await import('./store');
    const v = useAppStore.getState().vehicle!;
    expect(v.provenance).toMatchObject({ ratings: 'epa', peakPowerKw: 'epa' });
    expect(vehicleConfidence(v)).toMatchObject({
      tier: 1,
      label: 'Based on EPA ratings; weight estimated',
      upgrade: { id: 'tune' },
    });
  });

  it('keeps an existing VIN car with provenance intact on reload', async () => {
    vi.resetModules();
    localStorage.clear();
    const { mapEpaRecord } = await import('../../server/lib/fueleconomy');
    const { buildVehicleProfile } = await import('../engine/vehicleProfile');
    const record = mapEpaRecord({
      id: '48027', year: '2025', make: 'Mazda', model: '3 5-Door 2WD', VClass: 'Midsize Cars', drive: 'Front-Wheel Drive',
      trany: 'Automatic (S6)', cylinders: '4', displ: '2.5', fuelType: 'Regular', city08: '27', highway08: '35', comb08: '30',
    });
    const vinCar = buildVehicleProfile(record, { horsepower: 191, displacementL: 2.5 });
    // Even without buildInput (a phase-1..3 save), provenance.ratings is already present so reload must not strip VIN power.
    const saved = { ...vinCar, buildInput: undefined, selection: { ...vinCar.selection, source: 'vin' as const, vin: 'JM1BPAMM1S1000000' } };
    localStorage.setItem('throttle-coach', JSON.stringify({ state: { vehicle: saved }, version: 1 }));

    const { useAppStore } = await import('./store');
    const v = useAppStore.getState().vehicle!;
    expect(v.provenance?.peakPowerKw).toBe('vin');
    expect(v.peakPowerKw).toBe(vinCar.peakPowerKw);
  });

  it('re-applies owner data on startup even when a rebuilt manual car keeps the same tuned id', async () => {
    vi.resetModules();
    localStorage.clear();
    const { buildManualProfile } = await import('../engine/vehicleProfile');
    const { carKey, tuneVehicle } = await import('../engine/vehicleData/tuning');
    const { vehicleConfidence } = await import('../engine/vehicleData/confidence');
    const manualEv = buildManualProfile({
      year: 2027, make: 'Novus', model: 'Zephyr', powertrain: 'electric', transmission: 'single-speed', drivetrain: 'rwd',
      vehicleClass: 'midsize', cityMpg: 130, highwayMpg: 115, horsepower: 280,
    });
    const tuned = tuneVehicle(manualEv, { regen: 'one-pedal' });
    const stale = { ...tuned, provenance: { features: 'owner' as const } };
    localStorage.setItem('throttle-coach', JSON.stringify({ state: { vehicle: stale }, version: 1 }));
    localStorage.setItem('throttle-coach-owner', JSON.stringify({ state: { tuning: { [carKey(manualEv)]: { regen: 'one-pedal' } }, fuelLog: {} }, version: 1 }));

    const { useAppStore } = await import('./store');
    const v = useAppStore.getState().vehicle!;
    expect(v.id).toBe(stale.id);
    expect(v.provenance).toMatchObject({ ratings: 'owner', peakPowerKw: 'owner', features: 'owner' });
    expect(vehicleConfidence(v)).toMatchObject({ tier: 2, label: 'Tuned to your car' });
  });

  it('keeps a pre-provenance zero-MPG EPA fallback save at tier 0 on reload', async () => {
    vi.resetModules();
    localStorage.clear();
    const { mapEpaRecord } = await import('../../server/lib/fueleconomy');
    const { buildVehicleProfile } = await import('../engine/vehicleProfile');
    const { vehicleConfidence } = await import('../engine/vehicleData/confidence');
    const raw = mapEpaRecord({
      id: '48027', year: '2025', make: 'Mazda', model: '3 5-Door 2WD', VClass: 'Midsize Cars', drive: 'Front-Wheel Drive',
      trany: 'Automatic (S6)', cylinders: '4', displ: '2.5', fuelType: 'Regular', city08: '0', highway08: '0', comb08: '0',
    });
    const built = buildVehicleProfile(raw);
    // Previous pre-provenance save had 25/25/25 stored on `epa`, no `provenance`, and the fallback note in `assumptions`.
    const legacyFallback = {
      ...built,
      epa: { ...built.epa!, cityMpg: 25, highwayMpg: 25, combinedMpg: 25 },
      provenance: undefined,
    };
    localStorage.setItem('throttle-coach', JSON.stringify({ state: { vehicle: legacyFallback }, version: 1 }));

    const { useAppStore } = await import('./store');
    const v = useAppStore.getState().vehicle!;
    expect(v.provenance?.ratings).toBe('class-default');
    expect(vehicleConfidence(v)).toMatchObject({ tier: 0, numbers: 'general' });
  });
});
