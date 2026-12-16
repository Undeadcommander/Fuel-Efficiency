/**
 * Fuel and time for a spirited drive in one car and style (WORKSTREAM D, engine), from the shared route engine.
 * Memoized per route object and settings key. The drive-energy Web Worker (energyWorker/) computes the same values off
 * the main thread and primes this cache, so personalizeDrives finds them ready.
 */
import type { DrivingStyle, FuelEstimate, Prices, RouteCandidate, SignalSettings, VehicleProfile } from '../../shared/types';
import {
  CO2_KG_PER_GAL_DIESEL,
  CO2_KG_PER_GAL_GASOLINE,
  CO2_KG_PER_KWH_GRID,
  KWH_PER_GGE,
  L_PER_GALLON,
  metersToMiles,
} from '../../shared/units';
import { scoreRoutes } from '../routeScoring';

export interface DriveEnergy {
  fuel: FuelEstimate;
  timeS: number;
}

const MAX_ENERGY_CACHE_ENTRIES = 16;
const energyCache = new WeakMap<RouteCandidate, Map<string, DriveEnergy>>();

function sortedRecord(rec: Record<string, number> | undefined): Array<[string, number]> {
  if (!rec) return [];
  return Object.entries(rec).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Everything the energy estimate reads, as a string: equal keys give equal results. */
export function driveEnergyKey(vehicle: VehicleProfile, style: DrivingStyle, prices: Prices, signals: SignalSettings): string {
  return JSON.stringify([
    [
      vehicle.id,
      vehicle.powertrain,
      vehicle.transmission,
      vehicle.gears ?? null,
      vehicle.drivetrain,
      vehicle.vehicleClass,
      vehicle.forcedInduction,
      vehicle.startStop,
      vehicle.regenCapable,
      vehicle.massKg,
      vehicle.dragCoefficient,
      vehicle.frontalAreaM2,
      vehicle.rollingResistance,
      vehicle.peakPowerKw,
      vehicle.drivetrainEfficiency,
      vehicle.ratedCityMpg,
      vehicle.ratedHighwayMpg,
      vehicle.ratedCombinedMpg,
      vehicle.fuel.kind,
      vehicle.fuel.energyMjPerUnit,
      vehicle.fuel.unit,
      vehicle.sweetSpotSpeedMs.min,
      vehicle.sweetSpotSpeedMs.max,
      vehicle.efficientRpm ? [vehicle.efficientRpm.min, vehicle.efficientRpm.max] : null,
      vehicle.constantSpeedConsumption.map((p) => [p.speedKmh, p.per100km]),
      vehicle.curveBasis ?? null,
      vehicle.epa?.displacementL ?? null,
    ],
    [
      style.exhilaration,
      style.levelId,
      style.preferences.preferTwistyRoads,
      style.preferences.avoidHighways,
      style.preferences.avoidTolls,
      style.preferences.maxExtraTimePct,
    ],
    [prices.gasUsdPerGal, prices.dieselUsdPerGal, prices.electricityUsdPerKwh],
    [
      signals.redChance,
      signals.pedestrianRedChance,
      signals.redWaitS,
      signals.smartDefaults ?? true,
      sortedRecord(signals.overrides),
      sortedRecord(signals.waitOverrides),
    ],
  ]);
}

/** Fuel and time from the shared route engine; a rated-MPG estimate only if the route cannot be scored. Uncached. */
export function computeDriveEnergy(
  route: RouteCandidate,
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices,
  signals: SignalSettings,
): DriveEnergy {
  const scored = scoreRoutes([route], vehicle, style, prices, signals)[0];
  if (scored) return { fuel: scored.fuel, timeS: scored.timeS };
  const miles = metersToMiles(route.lengthM);
  const mpg = vehicle.ratedCombinedMpg > 0 ? vehicle.ratedCombinedMpg : 25;
  const gallonsEq = miles / mpg;
  if (vehicle.fuel.kind === 'electricity') {
    const kWh = gallonsEq * KWH_PER_GGE;
    return {
      fuel: { kWh, mpg, costUsd: kWh * prices.electricityUsdPerKwh, co2Kg: kWh * CO2_KG_PER_KWH_GRID },
      timeS: route.travelTimeS,
    };
  }
  const diesel = vehicle.fuel.kind === 'diesel';
  return {
    fuel: {
      liters: gallonsEq * L_PER_GALLON,
      mpg,
      costUsd: gallonsEq * (diesel ? prices.dieselUsdPerGal : prices.gasUsdPerGal),
      co2Kg: gallonsEq * (diesel ? CO2_KG_PER_GAL_DIESEL : CO2_KG_PER_GAL_GASOLINE),
    },
    timeS: route.travelTimeS,
  };
}

/** True when the energy for this route and key is already cached. */
export function hasDriveEnergy(route: RouteCandidate, key: string): boolean {
  return energyCache.get(route)?.has(key) ?? false;
}

/** Stores an energy computed elsewhere (the Web Worker) for this route and key. */
export function primeDriveEnergy(route: RouteCandidate, key: string, energy: DriveEnergy): void {
  let perRoute = energyCache.get(route);
  if (!perRoute) {
    perRoute = new Map();
    energyCache.set(route, perRoute);
  }
  perRoute.delete(key);
  if (perRoute.size >= MAX_ENERGY_CACHE_ENTRIES) {
    const oldest = perRoute.keys().next().value;
    if (oldest !== undefined) perRoute.delete(oldest);
  }
  perRoute.set(key, { fuel: { ...energy.fuel }, timeS: energy.timeS });
}

/** Cached fuel and time for this route; computed (and cached) on a miss. `key` is driveEnergyKey of the same inputs. */
export function estimateDriveEnergy(
  route: RouteCandidate,
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices,
  signals: SignalSettings,
  key: string,
): DriveEnergy {
  const perRoute = energyCache.get(route);
  const hit = perRoute?.get(key);
  if (hit) {
    perRoute!.delete(key);
    perRoute!.set(key, hit);
    return { fuel: { ...hit.fuel }, timeS: hit.timeS };
  }
  const computed = computeDriveEnergy(route, vehicle, style, prices, signals);
  primeDriveEnergy(route, key, computed);
  return { fuel: { ...computed.fuel }, timeS: computed.timeS };
}
