// @vitest-environment jsdom
/** The synced documents round-trip through the real stores: what one device saves, another applies the same. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PutSettingsResponse, SettingsDoc, SettingsKind } from '../../shared/api';
import { CIVIC_2020, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { DEFAULT_PRICES } from '../../shared/priceDefaults';
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import { DEFAULT_STYLE } from '../../shared/style';
import { SAVED_APP_SETTING_KEYS } from '../../state/persistedSettings';
import { savedAppSettings, useAppStore } from '../../state/store';
import { useOwnerData } from '../../state/ownerData';
import { useSafetyStore } from '../drives/conditions/safetyStore';
import { usePreferencesStore } from '../drives/preferencesStore';
import { SYNCED_DOCS } from './accountSync';
import { createSettingsSync, type SyncApi } from './settingsSync';

const doc = (kind: string) => SYNCED_DOCS.find((d) => d.kind === kind)!;
const roundTrip = (kind: string) => JSON.parse(JSON.stringify(doc(kind).snapshot())) as unknown;

beforeEach(() => {
  usePreferencesStore.getState().setPreset('balanced');
  useSafetyStore.getState().resetImportance();
  useAppStore.setState({
    vehicle: undefined,
    style: DEFAULT_STYLE,
    prices: DEFAULT_PRICES,
    signals: DEFAULT_SIGNAL_SETTINGS,
    trafficAutoRefresh: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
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

  it('every saved app setting field survives reload, schedules sync, uploads, and adopts from account', async () => {
    vi.useFakeTimers();
    const serverDocs = new Map<SettingsKind, SettingsDoc>();
    const uploaded: Array<{ kind: SettingsKind; data: unknown }> = [];
    const api: SyncApi = {
      async settings() {
        return { settings: [...serverDocs.values()] };
      },
      async putSettings(_token, kind, data, updatedAt): Promise<PutSettingsResponse> {
        const stored: SettingsDoc = { kind, data: structuredClone(data), updatedAt };
        serverDocs.set(kind, stored);
        uploaded.push({ kind, data: structuredClone(data) });
        return { applied: true, doc: stored };
      },
    };
    const storageMap = new Map<string, string>();
    const storage = {
      get length() {
        return storageMap.size;
      },
      clear: () => storageMap.clear(),
      getItem: (k: string) => storageMap.get(k) ?? null,
      key: (i: number) => [...storageMap.keys()][i] ?? null,
      removeItem: (k: string) => void storageMap.delete(k),
      setItem: (k: string, v: string) => void storageMap.set(k, v),
    } as Storage;

    const appDoc = doc('app');
    const sync = createSettingsSync({
      docs: [appDoc],
      api,
      session: () => ({ token: 'tok', userId: 'u1' }),
      onExpired: () => {},
      onExpiresAt: () => {},
      onAdopted: () => {},
      onStatus: () => {},
      isSignedOutError: () => false,
      storage,
      debounceMs: 50,
    });
    sync.start();
    await sync.sync();

    // Field order matches SAVED_APP_SETTING_KEYS
    expect(Object.keys(savedAppSettings())).toEqual([...SAVED_APP_SETTING_KEYS]);

    // Exercise each of the 5 fields individually and assert each schedules a sync & uploads
    const fieldChanges: Array<{ key: (typeof SAVED_APP_SETTING_KEYS)[number]; mutate: () => void; check: (s: ReturnType<typeof savedAppSettings>) => void }> = [
      {
        key: 'vehicle',
        mutate: () => useAppStore.getState().setVehicle(PRIUS_2021),
        check: (s) => expect(s.vehicle?.id).toBe(PRIUS_2021.id),
      },
      {
        key: 'style',
        mutate: () => useAppStore.getState().setExhilaration(75),
        check: (s) => expect(s.style.exhilaration).toBe(75),
      },
      {
        key: 'prices',
        mutate: () => useAppStore.getState().setPrices({ gasUsdPerGal: 4.25 }),
        check: (s) => expect(s.prices.gasUsdPerGal).toBe(4.25),
      },
      {
        key: 'signals',
        mutate: () => useAppStore.getState().setSignalChances({ redChance: 0.7, redWaitS: 45 }),
        check: (s) => {
          expect(s.signals.redChance).toBe(0.7);
          expect(s.signals.redWaitS).toBe(45);
        },
      },
      {
        key: 'trafficAutoRefresh',
        mutate: () => useAppStore.getState().setTrafficAutoRefresh(false),
        check: (s) => expect(s.trafficAutoRefresh).toBe(false),
      },
    ];

    expect(fieldChanges.map((f) => f.key)).toEqual([...SAVED_APP_SETTING_KEYS]);

    for (const { mutate, check } of fieldChanges) {
      const beforePuts = uploaded.length;
      mutate();
      await vi.advanceTimersByTimeAsync(100);
      expect(uploaded.length).toBe(beforePuts + 1);
      check(uploaded.at(-1)!.data as ReturnType<typeof savedAppSettings>);
    }

    const finalUploaded = uploaded.at(-1)!.data;

    // Reload round-trip through what the store really saved on the device, so a field `partialize` drops fails here
    const onDevice = localStorage.getItem('throttle-coach')!;
    const defaults = {
      vehicle: undefined,
      style: DEFAULT_STYLE,
      prices: DEFAULT_PRICES,
      signals: DEFAULT_SIGNAL_SETTINGS,
      trafficAutoRefresh: true,
    };
    useAppStore.setState(defaults); // also overwrites the saved entry, so put it back before reloading
    localStorage.setItem('throttle-coach', onDevice);
    await useAppStore.persist.rehydrate();
    for (const { check } of fieldChanges) check(savedAppSettings());

    // Adoption from account onto a device with default settings (and verify no-car keeps device's car)
    useAppStore.setState({ ...defaults, vehicle: CIVIC_2020 });
    appDoc.apply(JSON.parse(JSON.stringify(finalUploaded)));
    for (const { check } of fieldChanges) check(savedAppSettings());

    const withoutCar = { ...(finalUploaded as Record<string, unknown>), vehicle: undefined };
    appDoc.apply(JSON.parse(JSON.stringify(withoutCar)));
    expect(useAppStore.getState().vehicle?.id).toBe(PRIUS_2021.id);

    sync.stop();
  });
});
