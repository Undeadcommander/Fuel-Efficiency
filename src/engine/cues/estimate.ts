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

/** Net-downhill trips can use (almost) nothing; cap the ratio instead of dividing by ~0. */
export const MPG_CAP = 999;

/** Gasoline energy per liter (EPA GGE: 33.7 kWh ≈ 121 MJ per gallon). */
const GASOLINE_MJ_PER_L = 32.0;

export function isElectric(vehicle: VehicleProfile): boolean {
  return vehicle.fuel.unit === 'kWh' || vehicle.fuel.kind === 'electricity';
}

/** Converts a fuel quantity in the vehicle's unit into a FuelEstimate over `distanceM`. */
export function fuelEstimate(vehicle: VehicleProfile, units: number, distanceM: number, prices: Prices): FuelEstimate {
  const q = Math.max(0, units);
  if (isElectric(vehicle)) {
    const kWh = vehicle.fuel.unit === 'kWh' ? q : (q * vehicle.fuel.energyMjPerUnit) / 3.6;
    return {
      kWh: round(kWh, 3),
      mpg: kWh > 1e-6 ? round(Math.min(MPG_CAP, mpgeFrom(distanceM, kWh)), 1) : distanceM > 0 ? MPG_CAP : 0,
      costUsd: round(kWh * prices.electricityUsdPerKwh, 2),
      co2Kg: round(kWh * CO2_KG_PER_KWH_GRID, 2),
    };
  }
  // Liquid fuels in liters; gaseous fuels (kg) as gasoline-equivalent liters.
  const liters = vehicle.fuel.unit === 'L' ? q : (q * vehicle.fuel.energyMjPerUnit) / GASOLINE_MJ_PER_L;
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
