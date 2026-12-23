/**
 * The car as sent to the API. The server only reads the physics fields (mass, fuel, drivetrain efficiency, the
 * consumption curve), so the EPA record, notes and everything the owner told us are left out: their tuning
 * answers, the fuel-log correction, the build input and the VIN. (Account sync is separate and does include them.)
 */
import type { VehicleProfile } from './types';

export function vehicleForRequest(v: VehicleProfile): VehicleProfile {
  const { epa: _epa, tuning: _tuning, realWorldFactor: _real, buildInput: _build, ...rest } = v;
  const { vin: _vin, ...selection } = v.selection;
  return { ...rest, selection, assumptions: [] };
}
