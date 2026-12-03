/**
 * WORKSTREAM A (vehicle & coach) owns this file.
 * STUB: replace with real estimation logic. Keep the exported signatures.
 */
import type { EpaVehicleRecord, Powertrain, TransmissionKind, Drivetrain, VehicleClass, VehicleProfile } from '../shared/types';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';

/** What the user can type when their car isn't in the EPA database. */
export interface ManualVehicleInput {
  year: number;
  make: string;
  model: string;
  trim?: string;
  powertrain: Powertrain;
  transmission: TransmissionKind;
  gears?: number;
  drivetrain: Drivetrain;
  vehicleClass: VehicleClass;
  /** Combined MPG (MPGe for EVs) if known. */
  combinedMpg?: number;
  cityMpg?: number;
  highwayMpg?: number;
  curbWeightLb?: number;
  horsepower?: number;
  displacementL?: number;
  turbo?: boolean;
}

export function buildVehicleProfile(record: EpaVehicleRecord): VehicleProfile {
  return {
    ...CIVIC_2020,
    id: `epa-${record.id}`,
    label: `${record.year} ${record.make} ${record.model}`,
    selection: { source: 'epa', epaId: record.id, year: record.year, make: record.make, model: record.model },
    epa: record,
    ratedCityMpg: record.cityMpg,
    ratedHighwayMpg: record.highwayMpg,
    ratedCombinedMpg: record.combinedMpg,
    assumptions: ['STUB profile: physics copied from a compact sedan.'],
  };
}

export function buildManualProfile(input: ManualVehicleInput): VehicleProfile {
  return {
    ...CIVIC_2020,
    id: `manual-${input.year}-${input.make}-${input.model}`.toLowerCase().replace(/\s+/g, '-'),
    label: `${input.year} ${input.make} ${input.model}`,
    selection: { source: 'manual', year: input.year, make: input.make, model: input.model, trim: input.trim },
    powertrain: input.powertrain,
    transmission: input.transmission,
    drivetrain: input.drivetrain,
    vehicleClass: input.vehicleClass,
    assumptions: ['STUB profile: physics copied from a compact sedan.'],
  };
}
