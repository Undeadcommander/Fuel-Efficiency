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
