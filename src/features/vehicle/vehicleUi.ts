/** Display labels and VIN helpers for the vehicle picker. */
import type { VinDecodeResult } from '../../shared/api';
import type { Drivetrain, Powertrain, TransmissionKind, VehicleClass, VehicleProfile } from '../../shared/types';
import type { ManualVehicleInput } from '../../engine/vehicleProfile';
import { FUELS, per100kmToRating } from '../../engine/vehicleData/fuels';
import { isMotorDriven } from '../../shared/powertrain';

export const POWERTRAIN_LABEL: Record<Powertrain, string> = {
  gas: 'Gasoline',
  diesel: 'Diesel',
  hybrid: 'Hybrid',
  'plugin-hybrid': 'Plug-in hybrid',
  'extended-range-ev': 'Extended-range EV',
  electric: 'Electric',
  'flex-fuel': 'Flex-fuel (E85)',
  cng: 'Natural gas (CNG)',
  hydrogen: 'Hydrogen fuel cell',
};

export const TRANSMISSION_LABEL: Record<TransmissionKind, string> = {
  automatic: 'Automatic',
  manual: 'Manual',
  cvt: 'CVT',
  dct: 'Dual-clutch',
  'single-speed': 'Single-speed',
};

export const DRIVETRAIN_LABEL: Record<Drivetrain, string> = {
  fwd: 'Front-wheel drive',
  rwd: 'Rear-wheel drive',
  awd: 'All-wheel drive',
  '4wd': '4-wheel drive',
};

export const CLASS_LABEL: Record<VehicleClass, string> = {
  compact: 'Compact / small car',
  midsize: 'Midsize car',
  large: 'Large car',
  wagon: 'Wagon',
  sports: 'Sports car',
  'suv-small': 'Small SUV / crossover',
  'suv-large': 'Full-size SUV',
  pickup: 'Pickup truck',
  minivan: 'Minivan',
  van: 'Van',
};

export const SOURCE_LABEL: Record<VehicleProfile['selection']['source'], string> = {
  epa: 'EPA listing',
  vin: 'From VIN',
  manual: 'Entered by hand',
};

export const isElectricDrive = (p: Powertrain) => p === 'electric' || p === 'hydrogen';
export const ratingUnit = (v: Pick<VehicleProfile, 'fuel'>) => FUELS[v.fuel.kind].rating;

// ---------------------------------------------------------------------------
// VIN
// ---------------------------------------------------------------------------

export const normalizeVinInput = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17);

/** Client-side mirror of the server's VIN rules; undefined when it looks valid. */
export function vinProblem(vin: string): string | undefined {
  if (vin.length === 0) return 'Enter the 17-character VIN.';
  if (/[IOQ]/.test(vin)) return 'VINs never contain I, O or Q (they look like 1 and 0).';
  if (vin.length !== 17) return `A VIN has 17 characters; you have ${vin.length}.`;
  return undefined;
}

/** Best-guess manual-entry values from an NHTSA decode (for cars with no EPA match). */
export function manualFromVin(d: VinDecodeResult): Partial<ManualVehicleInput> {
  const fuel = (d.fuelType ?? '').toLowerCase();
  const elec = (d.electrificationLevel ?? '').toLowerCase();
  let powertrain: Powertrain = 'gas';
  if (elec.includes('bev') || fuel === 'electric') powertrain = 'electric';
  else if (/\berev\b|extended.range|range.extend/.test(elec)) powertrain = 'extended-range-ev';
  else if (elec.includes('phev') || elec.includes('plug-in')) powertrain = 'plugin-hybrid';
  else if (elec.includes('fcev') || fuel.includes('hydrogen')) powertrain = 'hydrogen';
  else if (elec.includes('hev') && !elec.includes('mild')) powertrain = 'hybrid';
  else if (fuel.includes('diesel')) powertrain = 'diesel';
  else if (fuel.includes('compressed natural gas') || fuel === 'cng') powertrain = 'cng';
  else if (fuel.includes('flexible') || fuel.includes('e85')) powertrain = 'flex-fuel';

  const body = (d.bodyClass ?? '').toLowerCase();
  let vehicleClass: VehicleClass = 'midsize';
  if (body.includes('pickup')) vehicleClass = 'pickup';
  else if (body.includes('minivan')) vehicleClass = 'minivan';
  else if (body.includes('van')) vehicleClass = 'van';
  else if (body.includes('sport utility') || body.includes('crossover') || body.includes('suv')) {
    vehicleClass = (d.displacementL ?? 2.5) <= 2.6 && powertrain !== 'electric' ? 'suv-small' : 'suv-large';
  } else if (body.includes('convertible') || body.includes('roadster')) vehicleClass = 'sports';
  else if (body.includes('wagon')) vehicleClass = 'wagon';
  else if (body.includes('hatchback') || body.includes('coupe')) vehicleClass = 'compact';

  const drive = (d.driveType ?? '').toLowerCase();
  let drivetrain: Drivetrain = vehicleClass === 'pickup' || vehicleClass === 'van' ? 'rwd' : 'fwd';
  if (/4wd|4x4|4-wheel/.test(drive)) drivetrain = '4wd';
  else if (/awd|all-wheel/.test(drive)) drivetrain = 'awd';
  else if (/fwd|front/.test(drive)) drivetrain = 'fwd';
  else if (/rwd|rear/.test(drive)) drivetrain = 'rwd';

  const style = (d.transmissionStyle ?? '').toLowerCase();
  let transmission: TransmissionKind = 'automatic';
  if (isMotorDriven(powertrain)) transmission = 'single-speed';
  else if (/cvt|continuously/.test(style)) transmission = 'cvt';
  else if (/dual|dct|automated manual/.test(style)) transmission = 'dct';
  else if (/manual|standard/.test(style)) transmission = 'manual';

  return {
    year: d.year,
    make: d.make,
    model: d.model,
    trim: d.trim,
    powertrain,
    transmission,
    gears: d.transmissionSpeeds && d.transmissionSpeeds > 1 ? d.transmissionSpeeds : undefined,
    drivetrain,
    vehicleClass,
    displacementL: d.displacementL,
    cylinders: d.cylinders,
    horsepower: d.horsepower,
    turbo: d.turbo,
    vin: d.vin,
  };
}

/** Steady-speed MPG/MPGe at a road speed, interpolated from the profile's curve. */
export function steadyRatingAt(v: VehicleProfile, mph: number): number | undefined {
  const kmh = mph * 1.609344;
  const pts = v.constantSpeedConsumption;
  if (pts.length < 2) return undefined;
  let per100: number | undefined;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (kmh >= a.speedKmh && kmh <= b.speedKmh) {
      const f = (kmh - a.speedKmh) / (b.speedKmh - a.speedKmh);
      per100 = a.per100km + (b.per100km - a.per100km) * f;
      break;
    }
  }
  return per100 === undefined || per100 <= 0 ? undefined : per100kmToRating(per100, v.fuel.kind);
}
