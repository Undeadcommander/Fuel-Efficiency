/**
 * Saved-settings validation and upgrade checks used by Zustand `persist`
 * hydration and account-sync application. Kept free of store imports so
 * `persist` can call `mergePersisted` safely while `useAppStore` initializes.
 */
import { buildVehicleProfile } from '../engine/vehicleProfile';
import { finite } from '../shared/math';
import { sanitizeSignalSettings } from '../shared/signals';
import { DEFAULT_STYLE, levelForExhilaration, withExhilaration } from '../shared/style';
import type { DrivingStyle, Prices, SignalSettings, VehicleProfile } from '../shared/types';

interface PersistedSettingsSlice {
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  prices: Prices;
  signals: SignalSettings;
  trafficAutoRefresh: boolean;
}

/**
 * Single source of truth for the persisted and account-synced app settings.
 * Adding a key here updates Zustand `partialize`, `savedAppSettings()`, and
 * `accountSync.ts` change tracking (`parts`). Also add its validation in
 * `mergePersisted()` and apply line in `applySavedAppSettings()`.
 */
export const SAVED_APP_SETTING_KEYS = ['vehicle', 'style', 'prices', 'signals', 'trafficAutoRefresh'] as const;
type SavedAppSettingKey = (typeof SAVED_APP_SETTING_KEYS)[number];
export type SavedAppSettings = Pick<PersistedSettingsSlice, SavedAppSettingKey>;

export function pickSavedAppSettings<T extends SavedAppSettings>(s: T): SavedAppSettings {
  const out = {} as Record<SavedAppSettingKey, unknown>;
  for (const k of SAVED_APP_SETTING_KEYS) out[k] = s[k];
  return out as SavedAppSettings;
}

/** Structural sanity check for a persisted VehicleProfile (bad physics can hang the engines). */
export function isUsableVehicle(v: unknown): v is VehicleProfile {
  if (!v || typeof v !== 'object') return false;
  const o = v as Partial<VehicleProfile>;
  return (
    typeof o.id === 'string' &&
    typeof o.label === 'string' &&
    !!o.selection &&
    typeof o.selection === 'object' &&
    !!o.fuel &&
    typeof o.fuel === 'object' &&
    finite(o.fuel.energyMjPerUnit, 0.1, 200) &&
    finite(o.massKg, 300, 12_000) &&
    finite(o.dragCoefficient, 0.05, 2) &&
    finite(o.frontalAreaM2, 0.5, 15) &&
    finite(o.rollingResistance, 0.001, 0.1) &&
    finite(o.peakPowerKw, 5, 2_500) &&
    finite(o.drivetrainEfficiency, 0.05, 1) &&
    finite(o.ratedCombinedMpg, 1, 500) &&
    !!o.sweetSpotSpeedMs &&
    finite(o.sweetSpotSpeedMs.min, 1, 60) &&
    finite(o.sweetSpotSpeedMs.max, 1, 60) &&
    Array.isArray(o.constantSpeedConsumption) &&
    o.constantSpeedConsumption.length >= 2 &&
    o.constantSpeedConsumption.every((p) => p && finite(p.speedKmh, 1, 300) && finite(p.per100km, 0.01, 500)) &&
    Array.isArray(o.assumptions)
  );
}

/**
 * Cars saved before EPA names were cleaned up ("2025 Mazda 3 5-Door 2WD", AWD shown as 4WD) or before provenance was
 * recorded are rebuilt from their saved EPA record, keeping how the user picked them. Anything that fails to rebuild
 * is kept as saved.
 */
function upgradeSavedVehicle(v: VehicleProfile): VehicleProfile {
  if (v.selection.source === 'manual' || !v.epa || (v.selection.epaModel && v.provenance?.ratings)) return v;
  try {
    const rebuilt = buildVehicleProfile(v.epa, v.buildInput?.vin);
    const next: VehicleProfile = { ...rebuilt, selection: { ...rebuilt.selection, source: v.selection.source, vin: v.selection.vin } };
    return isUsableVehicle(next) ? next : v;
  } catch {
    return v;
  }
}

export function mergePersisted<T extends PersistedSettingsSlice>(persisted: unknown, current: T): T {
  const p = (persisted && typeof persisted === 'object' ? persisted : {}) as Partial<PersistedSettingsSlice>;
  const out: T = { ...current };
  if (isUsableVehicle(p.vehicle)) out.vehicle = upgradeSavedVehicle(p.vehicle);
  const st = p.style as Partial<DrivingStyle> | undefined;
  if (st && typeof st === 'object' && finite(st.exhilaration, 0, 100)) {
    const prefs = (st.preferences && typeof st.preferences === 'object' ? st.preferences : {}) as Partial<DrivingStyle['preferences']>;
    out.style = withExhilaration(
      {
        ...DEFAULT_STYLE,
        preferences: {
          preferTwistyRoads: typeof prefs.preferTwistyRoads === 'boolean' ? prefs.preferTwistyRoads : DEFAULT_STYLE.preferences.preferTwistyRoads,
          avoidHighways: typeof prefs.avoidHighways === 'boolean' ? prefs.avoidHighways : DEFAULT_STYLE.preferences.avoidHighways,
          avoidTolls: typeof prefs.avoidTolls === 'boolean' ? prefs.avoidTolls : DEFAULT_STYLE.preferences.avoidTolls,
          maxExtraTimePct: finite(prefs.maxExtraTimePct, 0, 500) ? prefs.maxExtraTimePct : DEFAULT_STYLE.preferences.maxExtraTimePct,
        },
      },
      // Older versions saved values between the five levels.
      levelForExhilaration(st.exhilaration).exhilaration,
    );
  }
  const pr = p.prices as Partial<Prices> | undefined;
  if (pr && typeof pr === 'object') {
    out.prices = {
      gasUsdPerGal: finite(pr.gasUsdPerGal, 0, 100) ? pr.gasUsdPerGal : current.prices.gasUsdPerGal,
      dieselUsdPerGal: finite(pr.dieselUsdPerGal, 0, 100) ? pr.dieselUsdPerGal : current.prices.dieselUsdPerGal,
      electricityUsdPerKwh: finite(pr.electricityUsdPerKwh, 0, 10) ? pr.electricityUsdPerKwh : current.prices.electricityUsdPerKwh,
    };
  }
  if (p.signals !== undefined) out.signals = sanitizeSignalSettings(p.signals);
  if (typeof p.trafficAutoRefresh === 'boolean') out.trafficAutoRefresh = p.trafficAutoRefresh;
  return out;
}
