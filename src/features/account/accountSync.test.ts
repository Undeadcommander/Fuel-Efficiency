// @vitest-environment jsdom
/** The synced documents round-trip through the real stores: what one device saves, another applies the same. */
import { beforeEach, describe, expect, it } from 'vitest';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { useAppStore } from '../../state/store';
import { useOwnerData } from '../../state/ownerData';
import { useSafetyStore } from '../drives/conditions/safetyStore';
import { usePreferencesStore } from '../drives/preferencesStore';
import { SYNCED_DOCS } from './accountSync';

const doc = (kind: string) => SYNCED_DOCS.find((d) => d.kind === kind)!;
const roundTrip = (kind: string) => JSON.parse(JSON.stringify(doc(kind).snapshot())) as unknown;

beforeEach(() => {
  usePreferencesStore.getState().setPreset('balanced');
  useSafetyStore.getState().resetImportance();
});

describe('synced documents', () => {
  it('drive preferences: a synced copy restores preset, values and the Custom slot', () => {
    usePreferencesStore.getState().setPreset('twisties');
    usePreferencesStore.getState().saveCustom();
    const saved = roundTrip('drivePrefs');
    usePreferencesStore.getState().setPreset('easy');
    doc('drivePrefs').apply(saved);
    expect(usePreferencesStore.getState().presetId).toBe('twisties');
    expect(usePreferencesStore.getState().custom?.basePresetId).toBe('twisties');
  });

  it('safety weights round-trip, and junk falls back to defaults', () => {
    useSafetyStore.getState().setImportance('weather', 4);
    useSafetyStore.getState().setHideHighRisk(true);
    const saved = roundTrip('driveSafety');
    useSafetyStore.getState().resetImportance();
    doc('driveSafety').apply(saved);
    expect(useSafetyStore.getState().importance.weather).toBe(4);
    expect(useSafetyStore.getState().hideHighRisk).toBe(true);
    doc('driveSafety').apply({ importance: 'garbage', hideHighRisk: 'yes' });
    expect(useSafetyStore.getState().hideHighRisk).toBe(false);
  });

  it('owner data: bad entries are dropped', () => {
    doc('owner').apply({ tuning: { car1: { tires: 'all-season' }, bad: 5 }, fuelLog: { car1: [{ nope: true }] } });
    expect(Object.keys(useOwnerData.getState().tuning)).toEqual(['car1']);
    expect(useOwnerData.getState().fuelLog).toEqual({});
  });

  it('app settings: the car and style come back, and a copy without a car keeps this device’s', () => {
    useAppStore.getState().setVehicle(CIVIC_2020);
    useAppStore.getState().setExhilaration(75);
    const saved = roundTrip('app');
    useAppStore.getState().setExhilaration(10);
    doc('app').apply(saved);
    expect(useAppStore.getState().style.exhilaration).toBe(75);
    expect(useAppStore.getState().vehicle?.label).toBe(CIVIC_2020.label);
    doc('app').apply({ vehicle: { broken: true } });
    expect(useAppStore.getState().vehicle?.label).toBe(CIVIC_2020.label);
  });
});
