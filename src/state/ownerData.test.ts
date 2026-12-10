// @vitest-environment jsdom
/** Personalization phase 4: owner answers and fuel log on the device, applied to the car on screen. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { carKey } from '../engine/vehicleData/tuning';
import { buildManualProfile } from '../engine/vehicleProfile';
import { MAX_LOG_ENTRIES, useOwnerData } from './ownerData';
import { useAppStore, withOwnerData } from './store';

const car = () =>
  buildManualProfile({
    year: 2027, make: 'Novus', model: 'Zephyr', powertrain: 'electric', transmission: 'single-speed', drivetrain: 'rwd',
    vehicleClass: 'midsize', cityMpg: 130, highwayMpg: 115, horsepower: 280,
  });
const fill = (expectedMpg = 120) => ({ date: '2026-12-01', kind: 'fill-up' as const, distanceMi: 250, amount: 70, unit: 'kWh' as const, expectedMpg });

beforeEach(() => {
  useOwnerData.setState({ tuning: {}, fuelLog: {} });
  useAppStore.setState({ vehicle: undefined });
});
afterEach(() => localStorage.clear());

describe('owner data', () => {
  it('applies saved answers whenever the car is picked', () => {
    const v = car();
    useOwnerData.getState().saveTuning(carKey(v), { regen: 'one-pedal', curbWeightLb: 4100 });
    useAppStore.getState().setVehicle(v);
    const shown = useAppStore.getState().vehicle!;
    expect(shown.tuning).toEqual({ regen: 'one-pedal', curbWeightLb: 4100 });
    expect(shown.provenance?.massKg).toBe('owner');
  });

  it('re-applies to the car on screen when answers change, and forgets them on clear', () => {
    const v = car();
    useAppStore.getState().setVehicle(v);
    const key = carKey(v);
    useOwnerData.getState().saveTuning(key, { sportMode: true });
    expect(useAppStore.getState().vehicle?.tuning).toEqual({ sportMode: true });
    useOwnerData.getState().saveTuning(key, {});
    expect(useAppStore.getState().vehicle?.tuning).toBeUndefined();
    expect(useAppStore.getState().vehicle?.id).toBe(v.id);
    expect(useOwnerData.getState().tuning[key]).toBeUndefined();
  });

  it('learns from three fill-ups and resets with the log', () => {
    const v = car();
    useAppStore.getState().setVehicle(v);
    const key = carKey(v);
    for (let i = 0; i < 3; i++) useOwnerData.getState().addLogEntry(key, fill());
    expect(useOwnerData.getState().fuelLog[key]).toHaveLength(3);
    expect(useAppStore.getState().vehicle?.realWorldFactor).toBeDefined();
    expect(useAppStore.getState().vehicle?.provenance?.realWorld).toBe('learned');
    useOwnerData.getState().clearLog(key);
    expect(useAppStore.getState().vehicle?.realWorldFactor).toBeUndefined();
  });

  it('removes single entries and caps the log', () => {
    const key = 'manual-test';
    const first = useOwnerData.getState().addLogEntry(key, fill());
    useOwnerData.getState().removeLogEntry(key, first.id);
    expect(useOwnerData.getState().fuelLog[key]).toBeUndefined();
    for (let i = 0; i < MAX_LOG_ENTRIES + 5; i++) useOwnerData.getState().addLogEntry(key, fill());
    expect(useOwnerData.getState().fuelLog[key]).toHaveLength(MAX_LOG_ENTRIES);
  });

  it('refuses entries out of range', () => {
    expect(() => useOwnerData.getState().addLogEntry('k', { ...fill(), distanceMi: 0 })).toThrow();
    expect(() => useOwnerData.getState().addLogEntry('k', { ...fill(), expectedMpg: Number.NaN })).toThrow();
    expect(useOwnerData.getState().fuelLog.k).toBeUndefined();
  });

  it('loads only valid answers and entries from storage', async () => {
    localStorage.setItem(
      'throttle-coach-owner',
      JSON.stringify({
        state: {
          tuning: { good: { tires: 'winter', curbWeightLb: 12 }, bad: { regen: 'warp' }, junk: 'x' },
          fuelLog: { good: [{ ...fill(), id: 'a' }, { id: 'b', amount: -1 }], junk: 7 },
        },
        version: 1,
      }),
    );
    await useOwnerData.persist.rehydrate();
    const s = useOwnerData.getState();
    expect(s.tuning).toEqual({ good: { tires: 'winter' } });
    expect(s.fuelLog).toEqual({ good: [{ ...fill(), id: 'a' }] });
  });

  it('never breaks a car it cannot tune', () => {
    const v = car();
    useOwnerData.setState({ tuning: { [carKey(v)]: { horsepower: 99_999 } }, fuelLog: {} });
    expect(withOwnerData(v)).toBe(v);
  });
});
