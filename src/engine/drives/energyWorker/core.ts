/** Pure message handling for the drive-energy Web Worker (kept separate so it is unit-testable in node). */
import type { DrivingStyle, Prices, RouteCandidate, SignalSettings, VehicleProfile } from '../../../shared/types';
import { computeDriveEnergy, type DriveEnergy } from '../energy';

export interface EnergyRequest {
  id: number;
  routes: RouteCandidate[];
  vehicle: VehicleProfile;
  style: DrivingStyle;
  prices: Prices;
  signals: SignalSettings;
}

export type EnergyResponse = { id: number; energies: DriveEnergy[] } | { id: number; error: string };

export function handleEnergyRequest(msg: EnergyRequest): EnergyResponse {
  try {
    const energies = msg.routes.map((r) => computeDriveEnergy(r, msg.vehicle, msg.style, msg.prices, msg.signals));
    return { id: msg.id, energies };
  } catch (e) {
    return { id: msg.id, error: e instanceof Error ? e.message : String(e) };
  }
}
