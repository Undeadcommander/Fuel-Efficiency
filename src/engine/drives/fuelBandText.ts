/**
 * Fuel and cost text for one drive, as a low-high band at tiers 0-1 and a single value at tiers 2-3 (WORKSTREAM D,
 * engine). Pure. The band comes from `fuelBand` (vehicleData/confidence.ts), so every screen shows the same spread.
 */
import type { FuelEstimate } from '../../shared/types';
import { formatGallons, formatKwh } from '../../shared/units';
import { costBand, fuelBand, type VehicleConfidence } from '../vehicleData/confidence';

type Conf = Pick<VehicleConfidence, 'fuelSpread'>;

/** "$3.10-$3.70" with a band, "$3.40" without. */
export function costBandText(usd: number, conf: Conf): string {
  return costBand(usd, conf);
}

function rangeOf(value: number, conf: Conf, format: (x: number) => string, unit: string): string {
  const b = fuelBand(value, conf);
  if (!b) return format(value);
  return `${format(b.lo).replace(unit, '').trim()}-${format(b.hi)}`;
}

/** "0.90-1.10 gal" / "5.2-6.0 kWh" with a band; the single value without. */
export function fuelAmountBandText(electric: boolean, fuel: FuelEstimate, conf: Conf): string {
  return electric
    ? rangeOf(fuel.kWh ?? 0, conf, formatKwh, 'kWh')
    : rangeOf(fuel.liters ?? 0, conf, (liters) => formatGallons(liters), 'gal');
}

/** Energy and cost in one line for reasons: "0.90-1.10 gal, $3.10-$3.70" (kWh and gal both when both are present). */
export function fuelSummaryBandText(fuel: FuelEstimate, conf: Conf): string {
  const parts: string[] = [];
  if (fuel.kWh !== undefined && fuel.kWh > 0) parts.push(fuelAmountBandText(true, fuel, conf));
  if (fuel.liters !== undefined && fuel.liters > 0) parts.push(fuelAmountBandText(false, fuel, conf));
  parts.push(costBandText(fuel.costUsd, conf));
  return parts.join(', ');
}
