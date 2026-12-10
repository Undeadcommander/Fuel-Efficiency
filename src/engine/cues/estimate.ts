/** WORKSTREAM C: fuel quantity -> FuelEstimate (MPG/MPGe, cost, CO2) per fuel kind. */
import type { FuelEstimate, Prices, VehicleProfile } from '../../shared/types';
import {
  CO2_KG_PER_GAL_DIESEL,
  CO2_KG_PER_GAL_GASOLINE,
  CO2_KG_PER_KWH_GRID,
  litersToGallons,
  mpgeFrom,
  mpgFrom,
} from '../../shared/units';
import { labelToRaw, type ModelKind } from '../vehicleData/energyModel';

/** Net-downhill trips can use (almost) nothing; cap the ratio instead of dividing by ~0. */
export const MPG_CAP = 999;

/** Gasoline energy per liter (EPA GGE: 33.7 kWh ≈ 121 MJ per gallon). */
const GASOLINE_MJ_PER_L = 32.0;

export function isElectric(vehicle: VehicleProfile): boolean {
  return vehicle.fuel.unit === 'kWh' || vehicle.fuel.kind === 'electricity';
}

const modelKind = (v: VehicleProfile): ModelKind =>
  v.powertrain === 'electric' ? 'ev' : v.powertrain === 'hydrogen' ? 'fuelcell' : v.powertrain === 'hybrid' || v.powertrain === 'plugin-hybrid' || v.powertrain === 'extended-range-ev' ? 'hybrid' : 'ice';

const factorCache = new WeakMap<VehicleProfile, number>();

/**
 * Lab -> real-world: simulations on a lab-calibrated curve describe ideal test conditions (warm engine,
 * mild weather, no A/C). The EPA window sticker folds in real conditions; we scale by the same ratio
 * (sticker combined / raw-lab combined, ~0.7-0.8) so a typical driver lands near the sticker and the
 * coached plan is shown in real-world terms. Relative savings and route rankings are unchanged.
 */
export function realWorldFactor(vehicle: VehicleProfile): number {
  if (vehicle.curveBasis === 'real-world') return 1;
  const cached = factorCache.get(vehicle);
  if (cached !== undefined) return cached;
  const kind = modelKind(vehicle);
  let k: number;
  if (kind === 'ev' || kind === 'fuelcell') k = 0.7;
  else {
    const city = vehicle.ratedCityMpg;
    const hwy = vehicle.ratedHighwayMpg;
    const label = vehicle.ratedCombinedMpg;
    if (!(city > 0 && hwy > 0 && label > 0)) k = 0.75;
    else {
      const rawCombined = 1 / (0.55 / labelToRaw(city, 'city', kind) + 0.45 / labelToRaw(hwy, 'hwy', kind));
      k = Math.min(0.95, Math.max(0.55, label / rawCombined));
    }
  }
  factorCache.set(vehicle, k);
  return k;
}

/**
 * Converts simulated (lab-scale, vehicle-unit) fuel into real-world display units (L or kWh)
 * matching `fuelEstimate()`.
 */
export function modelUnitsToRealWorld(vehicle: VehicleProfile, units: number): number {
  const q = Math.max(0, units) / realWorldFactor(vehicle);
  if (isElectric(vehicle)) {
    return vehicle.fuel.unit === 'kWh' ? q : (q * vehicle.fuel.energyMjPerUnit) / 3.6;
  }
  return vehicle.fuel.unit === 'L' ? q : (q * vehicle.fuel.energyMjPerUnit) / GASOLINE_MJ_PER_L;
}

/** Converts a fuel quantity in the vehicle's unit into a FuelEstimate over `distanceM`. */
export function fuelEstimate(vehicle: VehicleProfile, units: number, distanceM: number, prices: Prices): FuelEstimate {
  if (isElectric(vehicle)) {
    const kWh = modelUnitsToRealWorld(vehicle, units);
    return {
      kWh: round(kWh, 3),
      mpg: kWh > 1e-6 ? round(Math.min(MPG_CAP, mpgeFrom(distanceM, kWh)), 1) : distanceM > 0 ? MPG_CAP : 0,
      costUsd: round(kWh * prices.electricityUsdPerKwh, 2),
      co2Kg: round(kWh * CO2_KG_PER_KWH_GRID, 2),
    };
  }
  // Liquid fuels in liters; gaseous fuels (kg) as gasoline-equivalent liters.
  const liters = modelUnitsToRealWorld(vehicle, units);
  const gallons = litersToGallons(liters);
  const kind = vehicle.fuel.kind;
  const price = kind === 'diesel' ? prices.dieselUsdPerGal : prices.gasUsdPerGal;
  const co2PerGal =
    kind === 'diesel'
      ? CO2_KG_PER_GAL_DIESEL
      : kind === 'e85'
        ? CO2_KG_PER_GAL_GASOLINE * 0.7
        : kind === 'cng'
          ? CO2_KG_PER_GAL_GASOLINE * 0.8
          : kind === 'hydrogen'
            ? 0
            : CO2_KG_PER_GAL_GASOLINE;
  return {
    liters: round(liters, 4),
    mpg: liters > 1e-6 ? round(Math.min(MPG_CAP, mpgFrom(distanceM, liters)), 1) : distanceM > 0 ? MPG_CAP : 0,
    costUsd: round(gallons * price, 2),
    co2Kg: round(gallons * co2PerGal, 2),
  };
}

/** Fuel quantity of an estimate in the vehicle's display unit (gal or kWh). */
export function displayQuantity(vehicle: VehicleProfile, est: FuelEstimate): number {
  return isElectric(vehicle) ? (est.kWh ?? 0) : litersToGallons(est.liters ?? 0);
}

export function round(x: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}
