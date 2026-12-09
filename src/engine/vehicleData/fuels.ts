/**
 * Fuel facts and MPG <-> per-100-km conversions for every fuel kind. WORKSTREAM A.
 * Consumption is always "per100km" in the fuel's own unit (L, kWh or kg);
 * ratings are MPG for liquid fuels and MPGe for electricity, hydrogen and CNG.
 */
import type { FuelKind, Prices, VehicleProfile } from '../../shared/types';
import { KWH_PER_GGE, L_PER_GALLON } from '../../shared/units';

export interface FuelInfo {
  kind: FuelKind;
  unit: 'L' | 'kWh' | 'kg';
  /** Energy per unit (lower heating value), MJ. */
  energyMjPerUnit: number;
  /** Units of this fuel that equal one US gallon of gasoline energy (for MPGe). */
  unitsPerGge: number;
  /** Rating label: MPG for liquids, MPGe otherwise. */
  rating: 'MPG' | 'MPGe';
}

const KM_PER_100MI = 160.9344;
const MI_PER_100KM = 62.137119;

export const FUELS: Record<FuelKind, FuelInfo> = {
  gasoline: { kind: 'gasoline', unit: 'L', energyMjPerUnit: 32, unitsPerGge: L_PER_GALLON, rating: 'MPG' },
  // MPG for diesel is per gallon of diesel, so unitsPerGge is one diesel gallon in liters.
  diesel: { kind: 'diesel', unit: 'L', energyMjPerUnit: 36, unitsPerGge: L_PER_GALLON, rating: 'MPG' },
  e85: { kind: 'e85', unit: 'L', energyMjPerUnit: 23.6, unitsPerGge: L_PER_GALLON, rating: 'MPG' },
  electricity: { kind: 'electricity', unit: 'kWh', energyMjPerUnit: 3.6, unitsPerGge: KWH_PER_GGE, rating: 'MPGe' },
  // EPA: 1 kg of hydrogen ~ 1 gallon of gasoline equivalent.
  hydrogen: { kind: 'hydrogen', unit: 'kg', energyMjPerUnit: 120, unitsPerGge: 1, rating: 'MPGe' },
  // 1 GGE of CNG = 5.66 lb = 2.567 kg.
  cng: { kind: 'cng', unit: 'kg', energyMjPerUnit: 47, unitsPerGge: 2.567, rating: 'MPGe' },
};

/** kWh of fuel energy per unit. */
export const kwhPerUnit = (kind: FuelKind) => FUELS[kind].energyMjPerUnit / 3.6;

/** MPG/MPGe -> consumption per 100 km in the fuel's unit. */
export function ratingToPer100km(rating: number, kind: FuelKind): number {
  if (!(rating > 0)) return Number.POSITIVE_INFINITY;
  return (MI_PER_100KM / rating) * FUELS[kind].unitsPerGge;
}

/** Consumption per 100 km in the fuel's unit -> MPG/MPGe. */
export function per100kmToRating(per100km: number, kind: FuelKind): number {
  if (!(per100km > 0)) return 0;
  return (MI_PER_100KM * FUELS[kind].unitsPerGge) / per100km;
}

/**
 * What an engine burns just idling, from its fuel power (kW): gallons per hour for liquid fuels, gasoline-gallon
 * equivalents (GGE) per hour for CNG (whose unit is kg, not liters).
 */
export function idleFuelPerHour(baseKw: number, kind: FuelKind): { amount: number; unit: 'gal/h' | 'GGE/h' } {
  const unitsPerHour = baseKw / kwhPerUnit(kind);
  return { amount: unitsPerHour / FUELS[kind].unitsPerGge, unit: kind === 'cng' ? 'GGE/h' : 'gal/h' };
}

/** Fuel units used per 100 miles at a given rating. */
export const unitsPer100Mi = (rating: number, kind: FuelKind) =>
  rating > 0 ? (100 / rating) * FUELS[kind].unitsPerGge : Number.POSITIVE_INFINITY;

export const isElectricRating = (kind: FuelKind) => FUELS[kind].rating === 'MPGe';

/** Retail hydrogen (California, 2024-2025) is roughly $30-36/kg; there is no store price for it. */
export const HYDROGEN_USD_PER_KG = 33;

/** Price of one unit (L, kWh or kg) of this fuel. */
export function pricePerUnit(kind: FuelKind, prices: Prices): number {
  switch (kind) {
    case 'gasoline':
    case 'e85':
      return prices.gasUsdPerGal / L_PER_GALLON;
    case 'diesel':
      return prices.dieselUsdPerGal / L_PER_GALLON;
    case 'electricity':
      return prices.electricityUsdPerKwh;
    case 'hydrogen':
      return HYDROGEN_USD_PER_KG;
    case 'cng':
      // CNG usually sells near the gasoline price per GGE.
      return prices.gasUsdPerGal / FUELS.cng.unitsPerGge;
  }
}

/** Energy cost to drive 100 miles at a given MPG/MPGe. */
export function costPer100Mi(rating: number, kind: FuelKind, prices: Prices): number {
  if (!(rating > 0)) return 0;
  return unitsPer100Mi(rating, kind) * pricePerUnit(kind, prices);
}

/** Per-100-km figure for a profile's fuel at a given MPG/MPGe. */
export const profileRatingToPer100km = (v: Pick<VehicleProfile, 'fuel'>, rating: number) =>
  ratingToPer100km(rating, v.fuel.kind);

export { KM_PER_100MI, MI_PER_100KM };
