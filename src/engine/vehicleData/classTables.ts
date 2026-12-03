/**
 * Typical physical properties per EPA size class (2015+ vehicles). WORKSTREAM A.
 * Sources: published curb weights, drag coefficients and frontal areas of the
 * best-selling models in each class (e.g. Civic/Corolla, Camry/Accord,
 * RAV4/CR-V, Tahoe/Expedition, F-150/Silverado, Odyssey/Sienna), cross-checked
 * against EPA coastdown road-load coefficients (e.g. a 4WD F-150 CrewCab
 * needs ~880 N at 65 mph, a Camry ~470 N).
 */
import type { VehicleClass } from '../../shared/types';
import type { ClassBucket } from './epaParsing';

export interface ClassPhysics {
  /** Typical curb mass with a typical engine for the class, kg (no driver). */
  curbKg: number;
  /** Engine displacement the curb mass assumes, L. */
  refDisplacementL: number;
  dragCoefficient: number;
  frontalAreaM2: number;
  rollingResistance: number;
  /** Typical peak power, kW (used when nothing else is known). */
  powerKw: number;
  label: string;
}

export const CLASS_PHYSICS: Record<ClassBucket, ClassPhysics> = {
  minicompact: { curbKg: 1300, refDisplacementL: 2.0, dragCoefficient: 0.31, frontalAreaM2: 2.0, rollingResistance: 0.0095, powerKw: 150, label: 'minicompact car' },
  subcompact: { curbKg: 1300, refDisplacementL: 1.8, dragCoefficient: 0.3, frontalAreaM2: 2.1, rollingResistance: 0.009, powerKw: 120, label: 'subcompact car' },
  compact: { curbKg: 1360, refDisplacementL: 2.0, dragCoefficient: 0.29, frontalAreaM2: 2.15, rollingResistance: 0.009, powerKw: 125, label: 'compact car' },
  midsize: { curbKg: 1500, refDisplacementL: 2.4, dragCoefficient: 0.28, frontalAreaM2: 2.25, rollingResistance: 0.009, powerKw: 150, label: 'midsize car' },
  large: { curbKg: 1720, refDisplacementL: 3.3, dragCoefficient: 0.29, frontalAreaM2: 2.35, rollingResistance: 0.009, powerKw: 220, label: 'large car' },
  'two-seater': { curbKg: 1400, refDisplacementL: 3.0, dragCoefficient: 0.33, frontalAreaM2: 1.95, rollingResistance: 0.0105, powerKw: 250, label: 'two-seat sports car' },
  'wagon-small': { curbKg: 1420, refDisplacementL: 2.0, dragCoefficient: 0.3, frontalAreaM2: 2.2, rollingResistance: 0.009, powerKw: 135, label: 'small wagon' },
  'wagon-mid': { curbKg: 1650, refDisplacementL: 2.5, dragCoefficient: 0.31, frontalAreaM2: 2.35, rollingResistance: 0.0095, powerKw: 170, label: 'midsize wagon' },
  'suv-small': { curbKg: 1600, refDisplacementL: 2.0, dragCoefficient: 0.33, frontalAreaM2: 2.6, rollingResistance: 0.009, powerKw: 140, label: 'small SUV' },
  'suv-standard': { curbKg: 2150, refDisplacementL: 3.5, dragCoefficient: 0.36, frontalAreaM2: 3.05, rollingResistance: 0.0095, powerKw: 220, label: 'full-size SUV' },
  'special-purpose': { curbKg: 2050, refDisplacementL: 3.5, dragCoefficient: 0.4, frontalAreaM2: 3.0, rollingResistance: 0.011, powerKw: 200, label: 'utility vehicle' },
  'pickup-small': { curbKg: 1950, refDisplacementL: 2.7, dragCoefficient: 0.42, frontalAreaM2: 2.85, rollingResistance: 0.0095, powerKw: 190, label: 'midsize pickup' },
  'pickup-standard': { curbKg: 2250, refDisplacementL: 4.0, dragCoefficient: 0.42, frontalAreaM2: 3.15, rollingResistance: 0.0095, powerKw: 290, label: 'full-size pickup' },
  minivan: { curbKg: 2000, refDisplacementL: 3.5, dragCoefficient: 0.32, frontalAreaM2: 2.85, rollingResistance: 0.0095, powerKw: 210, label: 'minivan' },
  'van-passenger': { curbKg: 2500, refDisplacementL: 3.5, dragCoefficient: 0.37, frontalAreaM2: 3.6, rollingResistance: 0.01, powerKw: 230, label: 'passenger van' },
  'van-cargo': { curbKg: 2300, refDisplacementL: 3.5, dragCoefficient: 0.37, frontalAreaM2: 3.7, rollingResistance: 0.01, powerKw: 230, label: 'cargo van' },
};

/** Default bucket for each app-level class (manual entry). */
export const BUCKET_FOR_CLASS: Record<VehicleClass, ClassBucket> = {
  compact: 'compact',
  midsize: 'midsize',
  large: 'large',
  wagon: 'wagon-mid',
  sports: 'two-seater',
  'suv-small': 'suv-small',
  'suv-large': 'suv-standard',
  pickup: 'pickup-standard',
  minivan: 'minivan',
  van: 'van-passenger',
};

/** Driver (and a little stuff) added to curb mass. */
export const DRIVER_KG = 80;
