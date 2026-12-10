/** WORKSTREAM C: display helpers for plan numbers (US units, gal vs kWh). */
import { bandText, costBand, fuelBand, rangeText, vehicleConfidence } from '../../engine/vehicleData/confidence';
import type { FuelEstimate, VehicleProfile } from '../../shared/types';
import { formatDuration, formatGallons, formatKwh, formatMpg, formatUsd, litersToGallons, metersToMiles } from '../../shared/units';

export const isElectricVehicle = (v: VehicleProfile | undefined) => v?.fuel.unit === 'kWh' || v?.fuel.kind === 'electricity';

/** "1.18 gal" / "4.2 kWh". */
export function fuelText(vehicle: VehicleProfile | undefined, est: FuelEstimate): string {
  if (isElectricVehicle(vehicle)) return formatKwh(est.kWh ?? 0);
  return formatGallons(est.liters ?? 0);
}

/**
 * Fuel or energy for a trip. A single value ("1.18 gal") for tiers 2-3 and unknown cars, a low-high band
 * ("1.1-1.3 gal") while the car's weight and power are estimates (tiers 0-1).
 */
export function fuelBandText(vehicle: VehicleProfile | undefined, est: FuelEstimate): string {
  const exact = fuelText(vehicle, est);
  if (!vehicle) return exact;
  const electric = isElectricVehicle(vehicle);
  const value = electric ? (est.kWh ?? 0) : litersToGallons(est.liters ?? 0);
  const band = fuelBand(value, vehicleConfidence(vehicle));
  if (!band) return exact;
  return `${rangeText(band.lo, band.hi, band.hi >= 1 ? 1 : 2)} ${electric ? 'kWh' : 'gal'}`;
}

/** A trip cost: "$4.45", or "$4.10-$4.80" while the car's numbers are estimates (tiers 0-1). */
export function costBandText(vehicle: VehicleProfile | undefined, usd: number): string {
  return vehicle ? costBand(usd, vehicleConfidence(vehicle)) : formatUsd(usd);
}

export function mpgText(vehicle: VehicleProfile | undefined, mpg: number): string {
  return formatMpg(mpg, isElectricVehicle(vehicle));
}

/** A trip's MPG: "34 MPG", or "31-37 MPG" while the car's numbers are estimates (tiers 0-1). */
export function mpgBandText(vehicle: VehicleProfile | undefined, mpg: number): string {
  if (!vehicle) return mpgText(vehicle, mpg);
  return `${bandText(mpg, vehicleConfidence(vehicle))} ${isElectricVehicle(vehicle) ? 'MPGe' : 'MPG'}`;
}

/** Difference baseline − plan in display units ("0.24 gal" / "1.1 kWh"), positive = saved. */
export function savedQuantity(vehicle: VehicleProfile | undefined, plan: FuelEstimate, base: FuelEstimate): { value: number; text: string } {
  if (isElectricVehicle(vehicle)) {
    const v = (base.kWh ?? 0) - (plan.kWh ?? 0);
    return { value: v, text: `${Math.abs(v).toFixed(1)} kWh` };
  }
  const v = litersToGallons((base.liters ?? 0) - (plan.liters ?? 0));
  return { value: v, text: `${Math.abs(v).toFixed(2)} gal` };
}

/** Cue savedFuel (L or kWh) → short text, or undefined when negligible. */
export function cueSavingText(vehicle: VehicleProfile | undefined, saved: number | undefined): string | undefined {
  if (saved === undefined || !(saved > 0)) return undefined;
  if (isElectricVehicle(vehicle)) return saved >= 0.01 ? `saves ${saved.toFixed(2)} kWh` : undefined;
  const gal = litersToGallons(saved);
  if (gal < 0.001) return undefined;
  return `saves ${gal < 0.01 ? gal.toFixed(3) : gal.toFixed(2)} gal`;
}

/** "Mile 3.2" style position. */
export const mileText = (m: number) => `mi ${metersToMiles(m).toFixed(1)}`;

/** Clock time; pass `timeZone` (route start zone) for departure/arrival, omit it for "fetched at". */
export function clockTime(iso: string | undefined, timeZone?: string): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}) });
}

/**
 * Small fuel amounts in display units without rounding to a misleading zero:
 * "0.20 gal", "<0.01 gal", "1.4 kWh", "<0.1 kWh"; exactly 0 shows "0 gal" / "0 kWh".
 * With `approxZero`, a negligible amount shows "~0 gal" (EV / start-stop idling).
 */
export function smallFuelText(vehicle: VehicleProfile | undefined, amount: number, approxZero = false): string {
  const electric = isElectricVehicle(vehicle);
  const unit = electric ? 'kWh' : 'gal';
  const shown = electric ? amount : litersToGallons(amount);
  const min = electric ? 0.1 : 0.01;
  if (!(shown > 0)) return `0 ${unit}`;
  if (shown < min / 2 && approxZero) return `~0 ${unit}`;
  if (shown < min) return `<${min} ${unit}`;
  return electric ? formatKwh(amount) : formatGallons(amount);
}

/** Durations that may be under a minute: "0 min", "<1 min", "4 min", "1 h 5 min". */
export function smallDurationText(s: number): string {
  if (!(s > 0)) return '0 min';
  if (s < 60) return '<1 min';
  return formatDuration(s);
}
