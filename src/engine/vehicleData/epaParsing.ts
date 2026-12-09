/**
 * Parsers for fueleconomy.gov's free-text fields. WORKSTREAM A.
 * The value lists these handle come from a census of the full EPA dataset
 * (see fixtures/epa-distinct-values.json).
 */
import type { Drivetrain, EpaVehicleRecord, FuelKind, Powertrain, TransmissionKind, VehicleClass } from '../../shared/types';
import { classKind } from './modelNames';

// ---------------------------------------------------------------------------
// Transmission
// ---------------------------------------------------------------------------

export interface ParsedTransmission {
  kind: TransmissionKind;
  gears?: number;
  /** CVTs with stepped "gears" for manual mode, e.g. AV-S7. */
  simulatedSteps?: number;
  /** Has a manual-shift (S) mode or paddles. */
  manualMode: boolean;
}

/**
 * EPA `trany` strings:
 *   "Manual 6-spd", "Manual 4-spd Doubled"            -> manual
 *   "Automatic (AM-S7)", "Automatic (AM7)"            -> dual-clutch (automated manual)
 *   "Automatic (variable gear ratios)", "(AV-S7)", "(AV)" -> CVT
 *   "Automatic (A1)" / "(AV-S1)" on an EV             -> single-speed
 *   "Automatic (S8)", "Automatic 8-spd", "(A6)", "(L4)" -> conventional automatic
 */
export function parseTransmission(trany: string, powertrain?: Powertrain): ParsedTransmission {
  const t = trany.trim();
  const lower = t.toLowerCase();
  const paren = /\(([^)]*)\)/.exec(t)?.[1]?.toUpperCase().replace(/\s+/g, '') ?? '';
  const spd = /(\d+)\s*-?\s*spd/i.exec(t);
  const trailingNumber = /(\d+)$/.exec(paren);
  const gearsFromParen = trailingNumber ? Number(trailingNumber[1]) : undefined;
  const electric = powertrain === 'electric' || powertrain === 'hydrogen';

  if (lower.startsWith('man')) {
    const gears = spd ? Number(spd[1]) : gearsFromParen;
    return { kind: 'manual', gears, manualMode: true };
  }
  if (paren.startsWith('AM')) {
    return { kind: 'dct', gears: gearsFromParen, manualMode: true };
  }
  if (paren.startsWith('AV') || lower.includes('variable gear') || /\bcvt\b/i.test(t)) {
    if (electric || gearsFromParen === 1) return { kind: 'single-speed', gears: 1, manualMode: false };
    return {
      kind: 'cvt',
      simulatedSteps: gearsFromParen && gearsFromParen > 1 ? gearsFromParen : undefined,
      manualMode: paren.includes('-S'),
    };
  }
  const gears = spd ? Number(spd[1]) : gearsFromParen;
  if (gears === 1 || (electric && gears === undefined)) return { kind: 'single-speed', gears: 1, manualMode: false };
  if (!t) {
    return electric ? { kind: 'single-speed', gears: 1, manualMode: false } : { kind: 'automatic', manualMode: false };
  }
  return { kind: 'automatic', gears, manualMode: paren.startsWith('S') };
}

// ---------------------------------------------------------------------------
// Drive
// ---------------------------------------------------------------------------

/**
 * Body-on-frame trucks and off-roaders whose "4-Wheel Drive" really is a 4WD system (often with low range).
 * Other SUVs EPA files as "4-Wheel Drive" (CX-5, Outlander, GLC 4MATIC...) are all-wheel drive.
 */
const TRUE_4WD_NAMEPLATE =
  /\b(wrangler|gladiator|bronco(?! sport)|4runner|fj cruiser|land cruiser|sequoia|xterra|armada|qx56|qx80|tahoe|suburban|yukon|escalade|avalanche|expedition|navigator|g-?class|g\s?\d{2,3}|defender|lr[34]|grenadier|hummer|h[123]|samurai|sidekick|vitara|jimny|trooper|rodeo|montero|cherokee|liberty|commander|nitro|patriot|compass|pathfinder|raider|borrego)\b/i;

/**
 * EPA `drive`; "2-Wheel Drive" is rear-drive on trucks/vans and front-drive otherwise. EPA also writes
 * "4-Wheel Drive" on many cars and crossovers that have all-wheel drive (a 2025 Mazda3 AWD, a CX-5), so plain
 * "4-Wheel Drive" is AWD on cars and wagons, and on SUVs unless the nameplate is a real 4x4 (`model`).
 */
export function parseDrive(drive: string, vClass = '', model = ''): Drivetrain | undefined {
  const d = drive.toLowerCase();
  if (d.includes('front')) return 'fwd';
  if (d.includes('rear')) return 'rwd';
  if (d.includes('4-wheel or all')) return 'awd';
  if (d.includes('all-wheel') || d.includes('awd')) return 'awd';
  if (d.includes('part-time')) return '4wd';
  if (d.includes('4-wheel') || d.includes('4wd') || d.includes('4x4')) {
    const kind = classKind(vClass);
    if (kind === 'car' || kind === 'wagon') return 'awd';
    if (kind === 'suv' && model && !TRUE_4WD_NAMEPLATE.test(model)) return 'awd';
    return '4wd';
  }
  if (d.includes('2-wheel') || d.includes('2wd')) {
    return /pickup|van|special purpose|standard sport/i.test(vClass) ? 'rwd' : 'fwd';
  }
  // Fall back to the size class ("... 4WD").
  if (/4wd/i.test(vClass)) return /pickup/i.test(vClass) ? '4wd' : 'awd';
  return undefined;
}

// ---------------------------------------------------------------------------
// Size class
// ---------------------------------------------------------------------------

export interface ParsedClass {
  vehicleClass: VehicleClass;
  /** Finer EPA bucket used by the physics tables. */
  bucket: ClassBucket;
}

export type ClassBucket =
  | 'minicompact'
  | 'subcompact'
  | 'compact'
  | 'midsize'
  | 'large'
  | 'two-seater'
  | 'wagon-small'
  | 'wagon-mid'
  | 'suv-small'
  | 'suv-standard'
  | 'pickup-small'
  | 'pickup-standard'
  | 'minivan'
  | 'van-passenger'
  | 'van-cargo'
  | 'special-purpose';

/**
 * EPA `VClass` -> our class. Older "Sport Utility Vehicle - 4WD" (pre-2011)
 * covered every SUV, so `displacementL` breaks the tie.
 */
export function parseVehicleClass(vClass: string, displacementL?: number): ParsedClass {
  const c = vClass.toLowerCase();
  const make = (vehicleClass: VehicleClass, bucket: ClassBucket): ParsedClass => ({ vehicleClass, bucket });
  if (c.includes('minicompact')) return make('compact', 'minicompact');
  if (c.includes('subcompact')) return make('compact', 'subcompact');
  if (c.includes('two seater')) return make('sports', 'two-seater');
  if (c.includes('station wagon')) {
    return c.includes('small') ? make('wagon', 'wagon-small') : make('wagon', 'wagon-mid');
  }
  if (c.includes('compact')) return make('compact', 'compact');
  if (c.includes('midsize')) return make('midsize', 'midsize');
  if (c.includes('large')) return make('large', 'large');
  if (c.includes('pickup')) {
    return c.includes('small') ? make('pickup', 'pickup-small') : make('pickup', 'pickup-standard');
  }
  if (c.includes('minivan')) return make('minivan', 'minivan');
  if (c.includes('van')) {
    return c.includes('cargo') ? make('van', 'van-cargo') : make('van', 'van-passenger');
  }
  if (c.includes('small sport utility')) return make('suv-small', 'suv-small');
  if (c.includes('standard sport utility')) return make('suv-large', 'suv-standard');
  if (c.includes('sport utility')) {
    return displacementL !== undefined && displacementL <= 2.6
      ? make('suv-small', 'suv-small')
      : make('suv-large', 'suv-standard');
  }
  if (c.includes('special purpose')) return make('suv-large', 'special-purpose');
  return make('midsize', 'midsize');
}

// ---------------------------------------------------------------------------
// Powertrain & fuel
// ---------------------------------------------------------------------------

export interface ParsedPowertrain {
  powertrain: Powertrain;
  fuel: FuelKind;
  /** 48 V / belt-starter "mild hybrid": still a gas car to drive, with a little regen and smoother start-stop. */
  mildHybrid: boolean;
}

export function parsePowertrain(r: Pick<EpaVehicleRecord, 'atvType' | 'fuelType' | 'engineDescription' | 'evMotor'>): ParsedPowertrain {
  const atv = (r.atvType ?? '').toLowerCase();
  const fuel = r.fuelType.toLowerCase();
  const eng = (r.engineDescription ?? '').toLowerCase();
  // EPA tags 48 V systems (Ram eTorque, Mercedes EQ Boost, Audi/BMW/Land Rover MHEV) atvType "Hybrid" too, so the
  // engine text / motor voltage decides. A high-voltage motor is a full hybrid whatever the text says (Lexus UX 250h).
  const volts = Number(/^\s*(\d+)\s*v\b/i.exec(r.evMotor ?? '')?.[1]);
  const highVoltage = Number.isFinite(volts) && volts > 60;
  const mildHybrid = !highVoltage && (/mild hybrid/.test(eng) || (Number.isFinite(volts) && volts <= 60));

  if (atv === 'ev' || fuel === 'electricity') return { powertrain: 'electric', fuel: 'electricity', mildHybrid: false };
  if (atv.includes('plug-in') || /gas (and|or) electricity/.test(fuel)) {
    return { powertrain: 'plugin-hybrid', fuel: 'gasoline', mildHybrid: false };
  }
  if (atv.includes('fcv') || fuel.includes('hydrogen')) return { powertrain: 'hydrogen', fuel: 'hydrogen', mildHybrid: false };
  if ((atv === 'hybrid' || /\bhybrid\b|\bhev\b/.test(eng)) && !mildHybrid) {
    return { powertrain: 'hybrid', fuel: fuel.includes('diesel') ? 'diesel' : 'gasoline', mildHybrid: false };
  }
  if (atv === 'diesel' || fuel === 'diesel') return { powertrain: 'diesel', fuel: 'diesel', mildHybrid };
  if (atv === 'cng' || fuel === 'cng') return { powertrain: 'cng', fuel: 'cng', mildHybrid: false };
  // FFV ratings (city08...) are for gasoline, which is what most owners actually burn.
  if (atv === 'ffv' || fuel.includes('e85')) return { powertrain: 'flex-fuel', fuel: 'gasoline', mildHybrid };
  // Bi-fuel CNG/LPG cars are rated on gasoline too.
  return { powertrain: 'gas', fuel: 'gasoline', mildHybrid };
}

// ---------------------------------------------------------------------------
// Electric motors & batteries
// ---------------------------------------------------------------------------

/**
 * Motor powers in kW from EPA `evMotor`, e.g.
 *   "98 and 195 kW AC 3-Phase" -> [98, 195]
 *   "175, 388 and 600 kW ACPM" -> [175, 388, 600]
 *   "193 (front) 375 (rear) (100 kW-hr battery pack)" -> [193, 375]
 *   "83kW DCPM" -> [83]; "288V Ni-MH" (a battery spec) -> []
 */
export function parseMotorKw(evMotor?: string): number[] {
  if (!evMotor) return [];
  const s = evMotor.replace(/\([^)]*(kw-?hr|kwh)[^)]*\)/gi, ' ');
  const kwAt = s.search(/kw(?!-?h)/i);
  if (kwAt >= 0) {
    return (s.slice(0, kwAt).match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter((n) => n > 0 && n < 1500);
  }
  const frontRear = [...s.matchAll(/(\d+(?:\.\d+)?)\s*\((?:front|rear)\)/gi)].map((m) => Number(m[1]));
  if (frontRear.length) return frontRear;
  const hp = /(\d+(?:\.\d+)?)\s*hp\b/i.exec(s);
  if (hp) return [Number(hp[1]) * 0.7457];
  return [];
}

/** Battery size when the text states it, e.g. "(75 kW-hr battery pack)". */
export function parseBatteryKwh(text?: string): number | undefined {
  if (!text) return undefined;
  const m = /(\d+(?:\.\d+)?)\s*kw-?hr?\b/i.exec(text) ?? /(\d+(?:\.\d+)?)\s*kwh\b/i.exec(text);
  return m ? Number(m[1]) : undefined;
}

// ---------------------------------------------------------------------------
// Nameplates
// ---------------------------------------------------------------------------

/** Cars people buy to enjoy driving, even when EPA files them as subcompacts or midsize. */
const SPORTS_NAMEPLATES =
  /\b(mustang(?! mach)|camaro|corvette|challenger|charger srt|gt-?r|supra|86\b|gr86|brz|mx-?5|miata|911|718|cayman|boxster|z4|m2|m3|m4|m5|amg gt|f-?type|nsx|type r|wrx|sti|golf r|gti|veloster n|elantra n|civic si|370z|400z|\bz\b|viper|evora|emira|r8|tt ?rs|rc f|lc 500|giulia quadrifoglio|stinger)\b/i;

export const looksLikeSportsCar = (model: string) => SPORTS_NAMEPLATES.test(model);
