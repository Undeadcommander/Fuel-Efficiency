/**
 * Turns an EPA record (or manual entry) into a
 * VehicleProfile with physically sensible estimates for everything the EPA
 * doesn't publish. Every estimate is explained in `assumptions`.
 */
import type {
  Drivetrain,
  EpaVehicleRecord,
  FuelKind,
  ManualVehicleInput,
  Powertrain,
  ProvenanceSource,
  TransmissionKind,
  VehicleClass,
  VehicleProfile,
  VehicleProvenance,
  VinFacts,
} from '../shared/types';
import { clamp } from '../shared/math';
import { isHybridDrive, isMotorDriven, isPlugInGasElectric, isPluggable } from '../shared/powertrain';
import { KWH_PER_GGE } from '../shared/units';
import { BUCKET_FOR_CLASS, CLASS_PHYSICS, DRIVER_KG } from './vehicleData/classTables';
import { refDisplacementFor } from './vehicleData/classTrends';
import {
  type EnergyModel,
  type EnergyPriors,
  type EnergyShape,
  buildShape,
  calibrate,
  combineRatings,
  consumptionCurve,
  estimateRatings,
  fitToCurve,
  priorsFor,
  steadyPer100km,
} from './vehicleData/energyModel';
import {
  COUPE_OR_OPEN_BODY,
  type ClassBucket,
  driveFromVin,
  looksLikeSportsCar,
  looksSportyFromData,
  parseBatteryKwh,
  parseDrive,
  parseMotorKw,
  parsePowertrain,
  parseTransmission,
  parseVehicleClass,
} from './vehicleData/epaParsing';
import { FUELS, idleFuelPerHour, per100kmToRating, ratingToPer100km as per100kmFromRating } from './vehicleData/fuels';
import { classKind, displayModelName, isHatchbackName, vehicleDisplayName } from './vehicleData/modelNames';

export type { ManualVehicleInput, VinFacts } from '../shared/types';

// ---------------------------------------------------------------------------
// Shared estimation context
// ---------------------------------------------------------------------------

interface Ctx {
  /** Where the car's identity came from: an EPA listing or the manual-entry form. */
  origin: 'epa' | 'manual';
  year: number;
  make: string;
  model: string;
  powertrain: Powertrain;
  fuelKind: FuelKind;
  mildHybrid: boolean;
  transmission: TransmissionKind;
  gears?: number;
  simulatedSteps?: number;
  drivetrain: Drivetrain;
  bucket: ClassBucket;
  vehicleClass: VehicleClass;
  displacementL?: number;
  cylinders?: number;
  turbo: boolean;
  supercharged: boolean;
  startStop: boolean;
  motorKw: number[];
  evRangeMi?: number;
  kwhPer100Mi?: number;
  batteryKwh?: number;
  premiumFuel: boolean;
  curbKgKnown?: number;
  powerKwKnown?: number;
  /** Who supplied `powerKwKnown`. */
  powerSource?: 'owner' | 'vin';
  /** EPA listed a powertrain type we don't know; `powertrain` is the closest match. */
  powertrainGuessed?: boolean;
  /** A VIN decode settled EPA's ambiguous "4-Wheel Drive". */
  drivetrainFromVin?: boolean;
  /** Promoted to 'sports' by power-to-weight data rather than EPA's class or a known nameplate. */
  classFromData?: boolean;
}

const round = (x: number, step = 1) => {
  const decimals = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
  return Number((Math.round(x / step) * step).toFixed(decimals));
};
const lbToKg = (lb: number) => lb * 0.45359237;
const kgToLb = (kg: number) => kg / 0.45359237;
const kwToHp = (kw: number) => kw / 0.7457;
const fmtLb = (kg: number) => `${(Math.round(kgToLb(kg) / 10) * 10).toLocaleString('en-US')} lb`;

const isElectricDrive = (p: Powertrain) => p === 'electric' || p === 'hydrogen';

const idleText = (baseKw: number, kind: FuelKind) => {
  const idle = idleFuelPerHour(baseKw, kind);
  return `${idle.amount.toFixed(2)} ${idle.unit}`;
};

/** Usable battery from EPA range x consumption (consumption is measured at the wall, ~12% charging loss). */
function batteryFromRange(rangeMi?: number, kwhPer100Mi?: number): number | undefined {
  if (!rangeMi || !kwhPer100Mi) return undefined;
  return (rangeMi * kwhPer100Mi) / 100 / 1.12;
}

function estimateMass(ctx: Ctx, notes: string[]): number {
  const phys = CLASS_PHYSICS[ctx.bucket];
  if (ctx.curbKgKnown) {
    notes.push(`Weight: ${fmtLb(ctx.curbKgKnown)} curb (as entered) plus about 175 lb for the driver.`);
    return ctx.curbKgKnown + DRIVER_KG;
  }
  let curb = phys.curbKg;
  const why: string[] = [`a typical ${phys.label} weighs about ${fmtLb(phys.curbKg)}`];

  if (ctx.powertrain === 'electric') {
    const battery = ctx.batteryKwh ?? batteryFromRange(ctx.evRangeMi, ctx.kwhPer100Mi) ?? 70;
    const packKg = battery * 5.8;
    curb = phys.curbKg * 0.86 + packKg + (ctx.motorKw.length > 1 ? 60 : 0);
    why.length = 0;
    why.push(
      `a ${phys.label} body without an engine (~${fmtLb(phys.curbKg * 0.86)})`,
      `plus a ~${Math.round(battery)} kWh battery (~${fmtLb(packKg)} at ~170 Wh/kg)${ctx.motorKw.length > 1 ? ' and a second motor' : ''}`,
    );
  } else {
    if (ctx.displacementL !== undefined && ctx.powertrain !== 'hydrogen') {
      const delta = clamp(45 * (ctx.displacementL - refDisplacementFor(ctx.bucket, ctx.year)), -150, 250);
      if (Math.abs(delta) >= 15) {
        curb += delta;
        why.push(`${delta > 0 ? 'plus' : 'minus'} ~${fmtLb(Math.abs(delta))} for its ${ctx.displacementL.toFixed(1)} L engine`);
      }
    }
    if ((ctx.cylinders ?? 0) >= 8) {
      curb += 40;
      why.push('plus a little for the V8');
    }
    if (ctx.powertrain === 'hybrid') {
      curb += 70;
      why.push('plus ~150 lb of hybrid battery and motors');
    }
    if (isPlugInGasElectric(ctx.powertrain)) {
      const battery = ctx.batteryKwh ?? batteryFromRange(ctx.evRangeMi, ctx.kwhPer100Mi) ?? (ctx.powertrain === 'extended-range-ev' ? 30 : 12);
      const extra = 60 + battery * 7.5;
      curb += extra;
      why.push(`plus ~${fmtLb(extra)} for a ~${Math.round(battery)} kWh plug-in battery and motors`);
    }
    if (ctx.powertrain === 'hydrogen') {
      curb += 250;
      why.push('plus ~550 lb for the fuel-cell stack and hydrogen tanks');
    }
  }
  if (ctx.drivetrain === 'awd' || ctx.drivetrain === '4wd') {
    const add = ctx.powertrain === 'electric' ? 0 : ctx.bucket.startsWith('pickup') || ctx.bucket === 'suv-standard' ? 110 : 70;
    if (add) {
      curb += add;
      why.push(`plus ~${fmtLb(add)} for ${ctx.drivetrain.toUpperCase()}`);
    }
  }
  if (ctx.year < 1995) {
    curb *= 0.9;
    why.push('about 10% lighter for a pre-1995 design');
  } else if (ctx.year < 2005) {
    curb *= 0.95;
    why.push('about 5% lighter for an older design');
  }
  curb = clamp(curb, 750, 4200);
  const basis = why.length === 1 && Math.abs(curb - phys.curbKg) < 5 ? `typical for a ${phys.label}` : why.join(', ');
  notes.push(`Weight: about ${fmtLb(curb)} curb plus ~175 lb for the driver (${basis}).`);
  return curb + DRIVER_KG;
}

function estimatePowerKw(ctx: Ctx, notes: string[]): number {
  const motorSum = ctx.motorKw.reduce((a, b) => a + b, 0);
  if (ctx.powerKwKnown) {
    notes.push(`Power: ${Math.round(kwToHp(ctx.powerKwKnown))} hp ${ctx.powerSource === 'vin' ? "from your VIN's engine rating" : '(as entered)'}.`);
    return ctx.powerKwKnown;
  }
  // Motors alone drive an extended-range EV, so their rating is its power, as on an EV.
  if (isMotorDriven(ctx.powertrain)) {
    if (motorSum > 0) {
      // Dual-motor system output is usually a bit under the sum of the motor ratings.
      const kw = ctx.motorKw.length > 1 ? motorSum * 0.85 : motorSum;
      notes.push(
        `Power: ~${Math.round(kwToHp(kw))} hp from the EPA motor rating (${ctx.motorKw.map(Math.round).join(' + ')} kW${ctx.motorKw.length > 1 ? ', combined output assumed ~85% of the sum' : ''}).`,
      );
      return kw;
    }
    // (An extended-range EV's engine size says nothing about its motors.)
    const kw = CLASS_PHYSICS[ctx.bucket].powerKw * 1.1;
    notes.push(`Power: ~${Math.round(kwToHp(kw))} hp, typical for an electric ${CLASS_PHYSICS[ctx.bucket].label} (no motor rating listed).`);
    return kw;
  }
  const displ = ctx.displacementL;
  if (!displ) {
    // Class defaults describe current cars; older ones made much less power.
    const age = ctx.year < 1995 ? 0.6 : ctx.year < 2005 ? 0.72 : ctx.year < 2012 ? 0.88 : 1;
    const kw = CLASS_PHYSICS[ctx.bucket].powerKw * age;
    notes.push(
      `Power: ~${Math.round(kwToHp(kw))} hp, typical for a ${age < 1 ? `${ctx.year} ` : ''}${CLASS_PHYSICS[ctx.bucket].label} (no engine size or horsepower known; enter either for better launch advice).`,
    );
    return kw;
  }
  // Specific output of modern engines: ~62 kW/L for small NA engines, lower for big ones.
  let perL = clamp(68 - 3.2 * displ, 45, 66);
  const parts: string[] = [];
  if (ctx.fuelKind === 'diesel') {
    perL = 55;
    parts.push('turbo-diesel output');
  } else if (ctx.supercharged) {
    perL *= 1.5;
    parts.push('supercharged');
  } else if (ctx.turbo) {
    perL *= 1.45;
    parts.push('turbocharged');
  }
  if (ctx.premiumFuel && ctx.fuelKind !== 'diesel') {
    perL *= 1.08;
    parts.push('premium-fuel tune');
  }
  const yearFactor = ctx.year < 1995 ? 0.7 : ctx.year < 2005 ? 0.85 : ctx.year < 2012 ? 0.93 : 1;
  if (yearFactor < 1) parts.push(`${ctx.year} technology`);
  let kw = displ * perL * yearFactor;
  if (isHybridDrive(ctx.powertrain)) {
    kw = kw * 0.85 + 0.35 * motorSum;
    parts.push('Atkinson-cycle hybrid engine plus electric boost');
  }
  notes.push(`Power: ~${Math.round(kwToHp(kw))} hp, estimated from the ${displ.toFixed(1)} L engine${parts.length ? ` (${parts.join(', ')})` : ''}.`);
  return kw;
}

function estimateAero(ctx: Ctx, notes: string[]): { cd: number; area: number; crr: number } {
  const phys = CLASS_PHYSICS[ctx.bucket];
  let cd = phys.dragCoefficient;
  let crr = phys.rollingResistance;
  const why: string[] = [];
  if (ctx.powertrain === 'electric' || ctx.powertrain === 'hydrogen') {
    cd -= 0.03;
    crr *= 0.85;
    why.push('smooth underbody and low-rolling-resistance tires typical of EVs');
  } else if ((isHybridDrive(ctx.powertrain) || ctx.powertrain === 'extended-range-ev') && !ctx.bucket.startsWith('suv') && ctx.bucket !== 'minivan') {
    cd -= 0.02;
    crr *= 0.88;
    why.push('slippery body and low-rolling-resistance tires typical of hybrids');
  }
  if (ctx.year < 2000) {
    cd += 0.03;
    why.push('older, less aerodynamic design');
  } else if (ctx.year < 2010) {
    cd += 0.01;
  }
  if (ctx.vehicleClass === 'sports') {
    crr = Math.max(crr, 0.0105);
    why.push('wide performance tires');
  }
  if (ctx.drivetrain === '4wd' && ctx.bucket.startsWith('pickup')) {
    crr += 0.0005;
    why.push('all-terrain-leaning truck tires');
  }
  cd = clamp(cd, 0.21, 0.6);
  notes.push(
    `Aerodynamics: drag coefficient ~${cd.toFixed(2)} and frontal area ~${phys.frontalAreaM2.toFixed(1)} m² (${Math.round(phys.frontalAreaM2 * 10.764)} sq ft), typical for a ${phys.label}${why.length ? `; adjusted for ${why.join(', ')}` : ''}.`,
  );
  notes.push(`Tires: rolling-resistance coefficient ~${crr.toFixed(4)}.`);
  return { cd, area: phys.frontalAreaM2, crr };
}

function efficientRpmBand(ctx: Ctx): { min: number; max: number } | undefined {
  // An extended-range EV's engine runs at whatever speed charging needs; the driver never picks its rpm.
  if (isMotorDriven(ctx.powertrain)) return undefined;
  const d = ctx.displacementL ?? 2.5;
  let band =
    ctx.fuelKind === 'diesel'
      ? d < 3
        ? { min: 1300, max: 2200 }
        : { min: 1200, max: 2000 }
      : d <= 1.6
        ? { min: 1700, max: 2800 }
        : d <= 2.5
          ? { min: 1500, max: 2500 }
          : d <= 4
            ? { min: 1400, max: 2300 }
            : { min: 1200, max: 2100 };
  if (ctx.turbo && ctx.fuelKind !== 'diesel') band = { min: band.min - 100, max: band.max - 200 };
  if (isHybridDrive(ctx.powertrain)) band = { min: 1200, max: 2400 };
  return band;
}

function sweetSpot(model: EnergyModel): { min: number; max: number } {
  // Search road speeds 40-120 km/h for the cheapest steady cruise.
  let bestKmh = 40;
  let best = Number.POSITIVE_INFINITY;
  const values: Array<[number, number]> = [];
  for (let kmh = 40; kmh <= 120; kmh += 1) {
    const c = steadyPer100km(model, kmh / 3.6);
    values.push([kmh, c]);
    if (c < best) {
      best = c;
      bestKmh = kmh;
    }
  }
  const within = values.filter(([, c]) => c <= best * 1.05).map(([kmh]) => kmh);
  let lo = Math.min(...within);
  let hi = Math.max(...within);
  if (hi - lo < 16) {
    lo = Math.max(40, bestKmh - 8);
    hi = lo + 16;
  }
  return { min: lo / 3.6, max: hi / 3.6 };
}

/** Best overall fuel-to-wheel efficiency at a healthy load (~30% power at ~2,000 rpm). */
function peakEfficiency(model: EnergyModel): number {
  const p = model.peakPowerKw * 0.3;
  let baseW = 1;
  if (model.kind === 'ice' || model.kind === 'hybrid') baseW = Math.pow(2000 / model.idleRpm, 1.1);
  return clamp(p / (model.baseKw * baseW + p / model.marginalEff), 0.15, 0.95);
}

function describeEngine(ctx: Ctx, peakKw: number): string {
  if (ctx.powertrain === 'electric') return `electric · ${Math.round(kwToHp(peakKw))} hp`;
  if (ctx.powertrain === 'hydrogen') return 'hydrogen fuel cell';
  if (ctx.powertrain === 'extended-range-ev') {
    return `extended-range EV · ${Math.round(kwToHp(peakKw))} hp${ctx.displacementL ? ` · ${ctx.displacementL.toFixed(1)}L range extender` : ''}`;
  }
  const parts: string[] = [];
  if (ctx.displacementL) parts.push(`${ctx.displacementL.toFixed(1)}L`);
  if (ctx.cylinders) parts.push(ctx.cylinders >= 6 && ctx.cylinders % 2 === 0 ? `V${ctx.cylinders}` : `${ctx.cylinders}-cyl`);
  if (ctx.fuelKind === 'diesel') parts.push('diesel');
  if (ctx.supercharged) parts.push('supercharged');
  else if (ctx.turbo && ctx.fuelKind !== 'diesel') parts.push('turbo');
  if (ctx.powertrain === 'hybrid') parts.push('hybrid');
  if (ctx.powertrain === 'plugin-hybrid') parts.push('plug-in hybrid');
  if (ctx.mildHybrid) parts.push('mild hybrid');
  return parts.join(' ') || 'gas';
}

export function describeTransmission(kind: TransmissionKind, gears?: number, hybrid = false): string {
  switch (kind) {
    case 'manual':
      return gears ? `${gears}-spd manual` : 'manual';
    case 'dct':
      return gears ? `${gears}-spd dual-clutch` : 'dual-clutch';
    case 'cvt':
      return hybrid ? 'eCVT' : 'CVT';
    case 'single-speed':
      return 'single-speed';
    default:
      return gears ? `${gears}-spd auto` : 'automatic';
  }
}

function priorsOpts(ctx: Ctx) {
  return {
    displacementL: ctx.displacementL,
    year: ctx.year,
    forcedInduction: ctx.turbo || ctx.supercharged,
    large: ['suv-standard', 'pickup-standard', 'pickup-small', 'minivan', 'van-passenger', 'van-cargo', 'special-purpose', 'suv-small'].includes(
      ctx.bucket,
    ),
  };
}

function shapeFromCtx(ctx: Ctx, massKg: number, cdA: number, crr: number, peakKw: number): EnergyShape {
  return buildShape({
    powertrain: ctx.powertrain,
    fuelKind: ctx.fuelKind,
    transmission: ctx.transmission,
    gears: ctx.gears,
    massKg,
    cdA,
    crr,
    peakPowerKw: peakKw,
    startStop: ctx.startStop,
    mildHybrid: ctx.mildHybrid,
    sporty: ctx.vehicleClass === 'sports',
    forcedInduction: ctx.turbo || ctx.supercharged,
    displacementL: ctx.displacementL,
    motorKw: ctx.motorKw.reduce((a, b) => a + b, 0) || undefined,
  });
}

interface Ratings {
  city: number;
  highway: number;
  combined: number;
  estimated: boolean;
}

/** Where each tracked value in a finished profile came from (mirrors the estimate functions above). */
function provenanceFor(ctx: Ctx, ratingsIn: Partial<Omit<Ratings, 'estimated'>>): VehicleProvenance {
  const identity: ProvenanceSource = ctx.origin === 'epa' ? 'epa' : 'owner';
  const electric = isElectricDrive(ctx.powertrain);
  const batteryKnown = Boolean(ctx.batteryKwh || (ctx.evRangeMi && ctx.kwhPer100Mi));
  const mass: ProvenanceSource = ctx.curbKgKnown
    ? 'owner'
    : (ctx.displacementL !== undefined && !electric) || (batteryKnown && isPluggable(ctx.powertrain))
      ? 'derived'
      : 'class-default';
  const power: ProvenanceSource = ctx.powerKwKnown
    ? (ctx.powerSource ?? 'owner')
    : isMotorDriven(ctx.powertrain) && ctx.motorKw.some((k) => k > 0)
      ? 'epa'
      : !isMotorDriven(ctx.powertrain) && ctx.displacementL
        ? 'derived'
        : 'class-default';
  const { city, highway, combined } = ratingsIn;
  const ratings: ProvenanceSource = city && highway ? identity : city || highway || combined ? 'derived' : 'class-default';
  const out: VehicleProvenance = {
    // An unknown EPA type was mapped to the closest powertrain: that is our inference, not EPA's.
    powertrain: ctx.powertrainGuessed ? 'derived' : identity,
    transmission: identity,
    drivetrain: ctx.drivetrainFromVin ? 'vin' : identity,
    vehicleClass: ctx.classFromData ? 'derived' : identity,
    ratings,
    massKg: mass,
    peakPowerKw: power,
    aero: 'class-default',
    rollingResistance: 'class-default',
  };
  // Hybrids get one band for the whole type (efficientRpmBand), whatever the engine size; motor-driven cars have none.
  if (!isMotorDriven(ctx.powertrain)) out.efficientRpm = ctx.displacementL && !isHybridDrive(ctx.powertrain) ? 'derived' : 'class-default';
  return out;
}

function finishProfile(
  ctx: Ctx,
  base: Pick<VehicleProfile, 'id' | 'selection' | 'epa'> & { trimLabel?: string },
  ratingsIn: Partial<Omit<Ratings, 'estimated'>>,
): VehicleProfile {
  const notes: string[] = [];
  const massKg = estimateMass(ctx, notes);
  const peakKw = estimatePowerKw(ctx, notes);
  const aero = estimateAero(ctx, notes);
  const shape = shapeFromCtx(ctx, massKg, aero.cd * aero.area, aero.crr, peakKw);
  const priors = priorsFor(shape, priorsOpts(ctx));
  const fuel = FUELS[ctx.fuelKind];
  const unitWord = fuel.rating;

  // Ratings: use what we have; estimate what we don't from the physics priors.
  let ratings: Ratings;
  const prior: EnergyModel = { ...shape, baseKw: priors.baseKw, marginalEff: priors.marginalEff };
  const est = estimateRatings(prior);
  const { city, highway, combined } = ratingsIn;
  if (city && highway) {
    ratings = { city, highway, combined: combined ?? round(combineRatings(city, highway)), estimated: false };
  } else if (combined) {
    ratings = {
      city: round(combined * (est.city / est.combined)),
      highway: round(combined * (est.highway / est.combined)),
      combined,
      estimated: true,
    };
    notes.push(`Ratings: you gave ${combined} ${unitWord} combined; we split it into city/highway using this car type's typical ratio.`);
  } else if (city || highway) {
    const ratio = est.highway / est.city;
    const c = city ?? round(highway! / ratio);
    const h = highway ?? round(city! * ratio);
    ratings = { city: c, highway: h, combined: round(combineRatings(c, h)), estimated: true };
    notes.push(`Ratings: the missing ${city ? 'highway' : 'city'} figure is estimated from this car type's typical city/highway ratio.`);
  } else {
    ratings = { city: round(est.city), highway: round(est.highway), combined: round(est.combined), estimated: true };
    notes.push(
      `Ratings: no EPA figures, so ${ratings.city}/${ratings.highway}/${ratings.combined} ${unitWord} city/highway/combined is a physics-based estimate. Enter your real MPG for better advice.`,
    );
  }

  const cal = calibrate(shape, priors, ratings.city, ratings.highway);
  const model = cal.model;
  const curve = consumptionCurve(model);
  const unitLabel = fuel.unit === 'L' ? 'L/100 km' : fuel.unit === 'kWh' ? 'kWh/100 km' : 'kg/100 km';
  const isEv = shape.kind === 'ev';

  notes.push(
    isEv
      ? `Electric drive: ~${Math.round(model.marginalEff * 100)}% of wall energy reaches the wheels (charging, battery, inverter and motor losses), plus ~${(model.baseKw * 1000).toFixed(0)} W for electronics and climate.`
      : shape.kind === 'fuelcell'
        ? `Fuel cell: ~${Math.round(model.marginalEff * 100)}% of the hydrogen's energy reaches the wheels, plus ~${model.baseKw.toFixed(1)} kW of system and accessory load.`
        : `Engine: each extra unit of fuel turns ~${Math.round(model.marginalEff * 100)}% of its energy into motion; just keeping the engine turning at idle burns ~${idleText(model.baseKw, ctx.fuelKind)}, rising with rpm.`,
  );
  if (shape.kind === 'hybrid') notes.push(`Hybrid: below ~${Math.round(shape.evCruiseKmh / 1.609)} mph and under light load the engine mostly shuts off; ~${Math.round(shape.regenFraction * 100)}% of gentle-braking energy is recovered.`);
  if (shape.kind === 'ev') notes.push(`Regenerative braking returns ~${Math.round(shape.regenFraction * 100)}% of the energy of gentle stops.`);
  if (ctx.startStop && !isElectricDrive(ctx.powertrain)) notes.push('Auto start-stop shuts the engine off for most of the time spent stopped.');
  if (cal.scaled) {
    notes.push(
      'Calibration: the EPA ratings are unusual for this car type, so the whole consumption curve was scaled to match the highway rating.',
    );
  }
  const steady65 = per100kmToRating(steadyPer100km(model, 65 * 0.44704), ctx.fuelKind);
  notes.push(
    `Consumption curve: steady-speed use from 12 to 81 mph (${unitLabel}), from road load (drag + rolling resistance) and the engine model. It is calibrated to your ${ratings.estimated ? 'ratings' : 'EPA ratings'}: we turn the window-sticker numbers back into raw lab-test results with the EPA's own 5-cycle formula, match the highway test exactly, and match the city test as closely as realistic values allow (model ${Math.round(cal.modeledCityRating)} vs ${ratings.city} ${unitWord} city). A warm car at a steady 65 mph should see about ${Math.round(steady65)} ${unitWord}; the sticker is lower because it includes cold starts, A/C and faster driving.`,
  );
  if (ctx.powertrain === 'plugin-hybrid') {
    notes.push('Plug-in hybrid: the curve and MPG ratings describe hybrid (battery-sustaining) driving; electric-mode use is coached separately.');
  }
  if (ctx.powertrain === 'extended-range-ev') {
    notes.push(
      'Extended-range EV: the motors always drive the wheels; the gas engine only charges the battery once it runs low (or on long climbs). The curve and MPG ratings describe driving on the range extender; electric driving is coached separately.',
    );
  }
  if (ctx.powertrain === 'flex-fuel') notes.push('Flex-fuel: modeled on gasoline. On E85 expect roughly 25% fewer miles per gallon.');

  const sweet = sweetSpot(model);
  const rpm = efficientRpmBand(ctx);
  if (rpm) notes.push(`Efficient engine speed: ${rpm.min.toLocaleString('en-US')}-${rpm.max.toLocaleString('en-US')} rpm, typical for this engine type.`);

  const engine = describeEngine(ctx, peakKw);
  // Has an engine that switches itself off (hybrids, and range extenders that only run to charge).
  const hybridish = isHybridDrive(ctx.powertrain) || ctx.powertrain === 'extended-range-ev';
  const trans = describeTransmission(ctx.transmission, ctx.gears, hybridish);
  const name = `${vehicleDisplayName(ctx.year, ctx.make, ctx.model)}${base.trimLabel ? ` ${base.trimLabel}` : ''}`;
  const label = ctx.transmission === 'single-speed' ? `${name} · ${engine}` : `${name} · ${engine} · ${trans}`;

  const regenCapable = hybridish || isElectricDrive(ctx.powertrain) || ctx.mildHybrid;

  return {
    id: base.id,
    label,
    selection: base.selection,
    epa: base.epa,
    powertrain: ctx.powertrain,
    transmission: ctx.transmission,
    gears: ctx.gears,
    drivetrain: ctx.drivetrain,
    vehicleClass: ctx.vehicleClass,
    forcedInduction: ctx.turbo || ctx.supercharged,
    startStop: ctx.startStop || hybridish,
    regenCapable,
    massKg: round(massKg),
    dragCoefficient: round(aero.cd, 0.005),
    frontalAreaM2: round(aero.area, 0.01),
    rollingResistance: round(aero.crr, 0.0001),
    peakPowerKw: round(peakKw),
    drivetrainEfficiency: round(peakEfficiency(model), 0.01),
    ratedCityMpg: ratings.city,
    ratedHighwayMpg: ratings.highway,
    ratedCombinedMpg: ratings.combined,
    fuel: { kind: ctx.fuelKind, energyMjPerUnit: fuel.energyMjPerUnit, unit: fuel.unit },
    sweetSpotSpeedMs: { min: round(sweet.min, 0.01), max: round(sweet.max, 0.01) },
    efficientRpm: rpm,
    constantSpeedConsumption: curve,
    assumptions: notes,
    provenance: provenanceFor(ctx, ratingsIn),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const POWERTRAIN_NOUN: Record<Powertrain, string> = {
  gas: 'a gas car',
  diesel: 'a diesel',
  hybrid: 'a hybrid',
  'plugin-hybrid': 'a plug-in hybrid',
  'extended-range-ev': 'an extended-range EV',
  electric: 'an EV',
  'flex-fuel': 'a flex-fuel car',
  cng: 'a natural-gas car',
  hydrogen: 'a fuel-cell car',
};

/**
 * Power to use for an EPA listing from its VIN's horsepower, or undefined with a note saying why not. vPIC
 * sometimes returns another trim's engine, so the decode must match the listing's engine (displacement within
 * 0.15 L, same cylinder count and boost when both say) and land within 0.5-2.2x of the engine-size estimate.
 */
function vinPowerKw(ctx: Ctx, vin: VinFacts | undefined, notes: string[]): number | undefined {
  const hp = vin?.horsepower;
  if (!okNum(hp, 40, 2_000)) return undefined;
  if (isMotorDriven(ctx.powertrain) && ctx.motorKw.some((k) => k > 0)) return undefined; // the EPA motor rating is better
  const reject = (why: string) => {
    notes.push(`VIN: ${why}, so its ${Math.round(hp)} hp rating was not used.`);
    return undefined;
  };
  // vPIC doesn't say whether a hybrid's EngineHP is the engine alone or the combined system output.
  if (isHybridDrive(ctx.powertrain) || ctx.powertrain === 'extended-range-ev') {
    return reject('on a hybrid the decode may rate the engine or the whole system');
  }
  if (ctx.displacementL !== undefined) {
    if (!okNum(vin?.displacementL, 0.3, 12)) return reject('the decode did not include an engine size to check against this listing');
    if (Math.round(Math.abs(ctx.displacementL - vin.displacementL) * 100) > 15) {
      return reject(`decoded a ${vin.displacementL.toFixed(1)} L engine but this listing has ${ctx.displacementL.toFixed(1)} L`);
    }
  }
  if (ctx.cylinders !== undefined && okNum(vin?.cylinders, 1, 16) && Math.round(vin.cylinders) !== ctx.cylinders) {
    return reject(`decoded ${Math.round(vin.cylinders)} cylinders but this listing has ${ctx.cylinders}`);
  }
  // vPIC's Turbo flag says nothing about superchargers, and diesels are modeled as turbocharged regardless.
  if (ctx.fuelKind !== 'diesel') {
    if (vin?.turbo === true && !ctx.turbo && !ctx.supercharged) return reject('decoded a turbocharged engine but this listing is not boosted');
    if (vin?.turbo === false && ctx.turbo) return reject('decoded a non-turbo engine but this listing is turbocharged');
  }
  const kw = hp * 0.7457;
  const ratio = kw / estimatePowerKw({ ...ctx, powerKwKnown: undefined, powerSource: undefined }, []);
  if (ratio < 0.5 || ratio > 2.2) return reject('the decoded rating is far from what this engine typically makes');
  return kw;
}

/** Weight and horsepower the owner confirmed in "Tune for my car" (personalization phase 4). */
export interface OwnerFacts {
  curbWeightLb?: number;
  horsepower?: number;
}

function buildVehicleProfileRaw(record: EpaVehicleRecord, vin?: VinFacts, owner?: OwnerFacts): VehicleProfile {
  const pt = parsePowertrain(record);
  const epaClass = parseVehicleClass(record.vehicleClass, record.displacementL);
  const displayModel = displayModelName(record.make, record.model, record.vehicleClass);
  // EPA sizes cars by passenger + cargo volume, so a hatchback's cargo area moves it up a class (a Mazda3
  // Hatchback is a "Midsize Car", the sedan a "Compact Car"). Physically it is still the smaller car.
  const hatchStepDown = epaClass.bucket === 'midsize' && isHatchbackName(record.model, record.vehicleClass);
  const parsedClass = hatchStepDown ? { vehicleClass: 'compact' as const, bucket: 'compact' as const } : epaClass;
  const trans = parseTransmission(record.transmission, pt.powertrain);
  const epaDrive = parseDrive(record.drive, record.vehicleClass, record.model) ?? (parsedClass.bucket.startsWith('pickup') ? 'rwd' : 'fwd');
  // EPA's "4-Wheel Drive" covers both AWD crossovers and real 4x4s; a VIN decode says which. It never turns a
  // two-wheel-drive listing into an all-wheel one, and only trucks and SUVs get 4WD from it.
  const vinDrive = driveFromVin(vin?.driveType);
  const truckLike = ['suv', 'pickup'].includes(classKind(record.vehicleClass) ?? '');
  const drivetrain =
    vinDrive && (epaDrive === 'awd' || epaDrive === '4wd') && (vinDrive === 'awd' || truckLike) ? vinDrive : epaDrive;
  const motorKw = parseMotorKw(record.evMotor);

  const ctx: Ctx = {
    origin: 'epa',
    year: record.year,
    make: record.make,
    model: displayModel,
    powertrain: pt.powertrain,
    fuelKind: pt.fuel,
    mildHybrid: pt.mildHybrid,
    transmission: trans.kind,
    gears: trans.gears,
    simulatedSteps: trans.simulatedSteps,
    drivetrain,
    bucket: parsedClass.bucket,
    vehicleClass: parsedClass.vehicleClass,
    displacementL: record.displacementL,
    cylinders: record.cylinders,
    turbo: record.turbo,
    supercharged: record.supercharged,
    startStop: record.startStop,
    motorKw,
    evRangeMi: record.evRangeMi,
    kwhPer100Mi: record.kwhPer100Mi,
    batteryKwh: parseBatteryKwh(record.evMotor),
    premiumFuel: /premium/i.test(record.fuelType),
    powerKwKnown: undefined,
    powertrainGuessed: Boolean(pt.unknownType),
    drivetrainFromVin: drivetrain !== epaDrive,
  };
  const vinNotes: string[] = [];
  const vinKw = vinPowerKw(ctx, vin, vinNotes);
  if (vinKw !== undefined) {
    ctx.powerKwKnown = vinKw;
    ctx.powerSource = 'vin';
  }
  // The owner's own figures win over the VIN's and the estimates.
  if (owner?.horsepower) {
    ctx.powerKwKnown = owner.horsepower * 0.7457;
    ctx.powerSource = 'owner';
  }
  if (owner?.curbWeightLb) ctx.curbKgKnown = lbToKg(owner.curbWeightLb);

  // Sports car: a known nameplate, or the data (power-to-weight plus a driver-focused choice). EPA sizes cars by
  // interior volume, so a Supra or an AMG coupe is otherwise a "compact" or "midsize".
  const sportyName = looksLikeSportsCar(record.model) || looksLikeSportsCar(displayModel);
  let sportyData = false;
  if (!sportyName && ['compact', 'midsize', 'large'].includes(ctx.vehicleClass)) {
    const massKg = estimateMass(ctx, []);
    sportyData = looksSportyFromData({
      wPerKg: (estimatePowerKw(ctx, []) * 1000) / massKg,
      powerKnown: Boolean(ctx.powerKwKnown) || (isMotorDriven(ctx.powertrain) && motorKw.some((k) => k > 0)),
      massKg,
      manual: trans.kind === 'manual',
      coupeOrOpen: COUPE_OR_OPEN_BODY.test(displayModel),
      small: ['minicompact', 'subcompact', 'compact'].includes(parsedClass.bucket),
    });
  }
  if ((sportyName || sportyData) && ['compact', 'midsize', 'large'].includes(ctx.vehicleClass)) ctx.vehicleClass = 'sports';
  ctx.classFromData = sportyData;

  const profile = finishProfile(
    ctx,
    {
      // A VIN-tuned profile can differ from the plain listing, so it must not share caches keyed by vehicle id.
      id: [
        `epa-${record.id}`,
        vinKw !== undefined && `vin${Math.round(vin!.horsepower!)}`,
        drivetrain !== epaDrive && drivetrain,
        owner?.horsepower && `hp${Math.round(owner.horsepower)}`,
        owner?.curbWeightLb && `lb${Math.round(owner.curbWeightLb)}`,
      ]
        .filter(Boolean)
        .join('-'),
      selection: {
        source: 'epa',
        epaId: record.id,
        year: record.year,
        make: record.make,
        model: displayModel,
        epaModel: record.model,
      },
      epa: record,
    },
    { city: record.cityMpg, highway: record.highwayMpg, combined: record.combinedMpg },
  );
  const parsedNotes: string[] = [
    `From fueleconomy.gov: listed as “${record.model.replace(/\s+/g, ' ')}”, ${record.vehicleClass}, ${record.transmission || 'transmission not listed'}, ${record.drive || 'drive not listed'}, ${record.fuelType}.`,
  ];
  if (hatchStepDown) {
    parsedNotes.push(
      `Body: modeled as a compact hatchback. EPA files the ${displayModel} as “${record.vehicleClass}” because its cargo area counts toward interior volume.`,
    );
  }
  if (drivetrain !== epaDrive) {
    parsedNotes.push(`Drive: EPA lists “${record.drive}”; your VIN decodes as ${drivetrain === '4wd' ? 'a true 4WD system' : 'all-wheel drive'}.`);
  } else if (drivetrain === 'awd' && /^4-wheel drive$/i.test(record.drive.trim())) {
    parsedNotes.push('Drive: EPA lists “4-Wheel Drive”; on this vehicle that is an all-wheel-drive system.');
  }
  if (trans.kind === 'cvt' && trans.simulatedSteps) {
    parsedNotes.push(`Transmission: a CVT with ${trans.simulatedSteps} simulated steps for manual mode.`);
  }
  if (sportyName && parsedClass.vehicleClass !== 'sports') {
    parsedNotes.push(`Treated as a sports car: EPA files the ${record.model} as "${record.vehicleClass}" by interior size.`);
  } else if (sportyData) {
    parsedNotes.push(
      `Treated as a sports car: strong power for its weight (~${Math.round(kwToHp(profile.peakPowerKw) / (profile.massKg * 2.20462 / 1000))} hp per 1,000 lb) in a ${trans.kind === 'manual' ? 'manual-gearbox ' : ''}car EPA files as "${record.vehicleClass}" by interior size.`,
    );
  }
  if (pt.unknownType) {
    parsedNotes.push(`New powertrain type: EPA lists “${pt.unknownType}”, which this app doesn't know yet, so it is treated as ${POWERTRAIN_NOUN[pt.powertrain]} and the advice is general.`);
  }
  if (pt.powertrain === 'extended-range-ev' && !/\berev\b|extended.range|range.extend/i.test(record.atvType ?? '')) {
    parsedNotes.push('Extended-range EV: EPA files it as a plug-in hybrid, but its engine only charges the battery, so it drives like an EV.');
  }
  if (pt.mildHybrid) parsedNotes.push('Mild hybrid: a small 48 V system smooths start-stop and recovers a little braking energy.');
  if (record.cylinderDeactivation) parsedNotes.push('Cylinder deactivation: at light, steady throttle the engine runs on half its cylinders.');
  parsedNotes.push(...vinNotes);
  profile.assumptions = [...parsedNotes, ...profile.assumptions];
  return profile;
}

function buildManualProfileRaw(input: ManualVehicleInput): VehicleProfile {
  const powertrain = input.powertrain;
  const fuelKind: FuelKind =
    powertrain === 'electric' ? 'electricity' : powertrain === 'diesel' ? 'diesel' : powertrain === 'hydrogen' ? 'hydrogen' : powertrain === 'cng' ? 'cng' : 'gasoline';
  const transmission: TransmissionKind = isMotorDriven(powertrain) ? 'single-speed' : input.transmission === 'single-speed' ? 'automatic' : input.transmission;
  const bucket = BUCKET_FOR_CLASS[input.vehicleClass];
  const ctx: Ctx = {
    origin: 'manual',
    year: input.year,
    make: input.make.trim(),
    model: input.model.trim(),
    powertrain,
    fuelKind,
    mildHybrid: false,
    transmission,
    gears: transmission === 'single-speed' ? 1 : okNum(input.gears, 1, 12) ? Math.round(input.gears) : undefined,
    drivetrain: input.drivetrain,
    bucket,
    vehicleClass: input.vehicleClass,
    displacementL: isElectricDrive(powertrain) ? undefined : input.displacementL,
    cylinders: okNum(input.cylinders, 1, 16) ? Math.round(input.cylinders) : undefined,
    turbo: Boolean(input.turbo) || powertrain === 'diesel',
    supercharged: Boolean(input.supercharged),
    startStop: Boolean(input.startStop),
    motorKw: [],
    evRangeMi: input.evRangeMi,
    // A full EV's combined MPGe gives its wall-to-wheels use, so a typed range can size the battery when kWh is unknown.
    kwhPer100Mi: powertrain === 'electric' && okNum(input.combinedMpg, 1, 500) ? (KWH_PER_GGE * 100) / input.combinedMpg : undefined,
    batteryKwh: input.batteryKwh,
    premiumFuel: false,
    curbKgKnown: input.curbWeightLb ? lbToKg(input.curbWeightLb) : undefined,
    powerKwKnown: input.horsepower ? input.horsepower * 0.7457 : undefined,
    powerSource: input.horsepower ? 'owner' : undefined,
  };
  const slug = `${input.year}-${input.make}-${input.model}${input.trim ? `-${input.trim}` : ''}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const profile = finishProfile(
    ctx,
    {
      id: `manual-${slug}`,
      selection: {
        source: input.vin ? 'vin' : 'manual',
        vin: input.vin,
        year: input.year,
        make: ctx.make,
        model: ctx.model,
        trim: input.trim?.trim() || undefined,
      },
      trimLabel: input.trim?.trim() || undefined,
    },
    { city: input.cityMpg, highway: input.highwayMpg, combined: input.combinedMpg },
  );
  profile.assumptions = [
    `Entered by hand: ${describeTransmission(transmission, ctx.gears)}, ${input.drivetrain.toUpperCase()}, ${CLASS_PHYSICS[bucket].label}.`,
    ...profile.assumptions,
  ];
  return profile;
}

// ---------------------------------------------------------------------------
// For other engines (coach): the calibrated energy model behind a profile.
// ---------------------------------------------------------------------------

/** Rebuild the energy model behind any VehicleProfile (including hand-built fixtures). */
export function energyModelFor(v: VehicleProfile): EnergyModel {
  const shape = buildShape({
    powertrain: v.powertrain,
    fuelKind: v.fuel.kind,
    transmission: v.transmission,
    gears: v.gears,
    massKg: v.massKg,
    cdA: v.dragCoefficient * v.frontalAreaM2,
    crr: v.rollingResistance,
    peakPowerKw: v.peakPowerKw,
    startStop: v.startStop,
    mildHybrid: v.regenCapable && !isPluggable(v.powertrain) && !isHybridDrive(v.powertrain) && v.powertrain !== 'hydrogen',
    sporty: v.vehicleClass === 'sports',
    forcedInduction: v.forcedInduction,
    displacementL: v.epa?.displacementL,
    motorKw: parseMotorKw(v.epa?.evMotor).reduce((a, b) => a + b, 0) || undefined,
  });
  const priors: EnergyPriors = priorsFor(shape, {
    displacementL: v.epa?.displacementL,
    year: v.selection.year,
    forcedInduction: v.forcedInduction,
    large: !['compact', 'midsize', 'large', 'sports', 'wagon'].includes(v.vehicleClass),
  });
  return fitToCurve(shape, priors, v.constantSpeedConsumption);
}

// ---------------------------------------------------------------------------
// Input/output guards (review round): a malformed EPA record or a corrupted
// saved profile must never produce NaN physics or hang the energy models.
// ---------------------------------------------------------------------------

const okNum = (x: unknown, lo: number, hi: number): x is number => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
const clampTo = (x: number, lo: number, hi: number, fallback: number) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : fallback);
const FILLED_EPA_MPG_NOTE = 'Some EPA MPG values were missing or invalid and were filled from the others.';

/**
 * A profile for an EPA listing. `vin` adds a decode's facts (checked against the listing); `owner` adds weight and
 * horsepower the owner confirmed, which win over both.
 */
export function buildVehicleProfile(record: EpaVehicleRecord, vin?: VinFacts, owner?: OwnerFacts): VehicleProfile {
  const mpgs = [record.combinedMpg, record.cityMpg, record.highwayMpg].filter((m) => okNum(m, 1, 500));
  const fallback = mpgs[0] ?? 25;
  const fixed: EpaVehicleRecord = {
    ...record,
    cityMpg: okNum(record.cityMpg, 1, 500) ? record.cityMpg : fallback,
    highwayMpg: okNum(record.highwayMpg, 1, 500) ? record.highwayMpg : fallback,
    combinedMpg: okNum(record.combinedMpg, 1, 500) ? record.combinedMpg : fallback,
    displacementL: okNum(record.displacementL, 0.3, 12) ? record.displacementL : undefined,
    cylinders: okNum(record.cylinders, 1, 16) ? record.cylinders : undefined,
  };
  const owned: OwnerFacts | undefined = owner && {
    curbWeightLb: okNum(owner.curbWeightLb, 800, 26_000) ? owner.curbWeightLb : undefined,
    horsepower: okNum(owner.horsepower, 20, 2_500) ? owner.horsepower : undefined,
  };
  const profile: VehicleProfile = {
    ...sanitizeProfile(buildVehicleProfileRaw(fixed, vin, owned)),
    // Keep the raw MPG values on `epa` so rebuilding during tuning preserves missing/invalid rating provenance.
    epa: { ...fixed, cityMpg: record.cityMpg, highwayMpg: record.highwayMpg, combinedMpg: record.combinedMpg },
    curveBasis: 'lab' as const,
    ...(vin && { buildInput: { vin } }),
  };
  if (mpgs.length < 3) {
    profile.assumptions = [...profile.assumptions, FILLED_EPA_MPG_NOTE];
    if (profile.provenance) profile.provenance = { ...profile.provenance, ratings: mpgs.length ? 'derived' : 'class-default' };
  }
  return profile;
}

/**
 * Rebuilds an EPA profile from its stored record, keeping fallback rating provenance (`class-default` / `derived`)
 * for saves from older builds that stored filled-in MPG values on `v.epa`.
 */
export function rebuildEpaProfile(v: VehicleProfile, vin?: VinFacts, owner?: OwnerFacts): VehicleProfile {
  const epa = v.epa!;
  const r = v.provenance?.ratings;
  const note = v.assumptions.includes(FILLED_EPA_MPG_NOTE);
  const prior =
    r === 'class-default' || (!r && note && epa.cityMpg === 25 && epa.highwayMpg === 25 && epa.combinedMpg === 25)
      ? 'class-default'
      : r === 'derived' || (!r && note)
        ? 'derived'
        : undefined;
  const out = buildVehicleProfile(prior === 'class-default' ? { ...epa, cityMpg: 0, highwayMpg: 0, combinedMpg: 0 } : epa, vin, owner);
  if (prior === 'derived' && out.provenance?.ratings === 'epa') {
    out.provenance = { ...out.provenance, ratings: 'derived' };
    if (!out.assumptions.includes(FILLED_EPA_MPG_NOTE)) out.assumptions = [...out.assumptions, FILLED_EPA_MPG_NOTE];
  }
  return out;
}

export function buildManualProfile(input: ManualVehicleInput): VehicleProfile {
  const fixed: ManualVehicleInput = {
    ...input,
    curbWeightLb: okNum(input.curbWeightLb, 800, 26_000) ? input.curbWeightLb : undefined,
    horsepower: okNum(input.horsepower, 20, 2_500) ? input.horsepower : undefined,
    displacementL: okNum(input.displacementL, 0.3, 12) ? input.displacementL : undefined,
    combinedMpg: okNum(input.combinedMpg, 1, 500) ? input.combinedMpg : undefined,
    cityMpg: okNum(input.cityMpg, 1, 500) ? input.cityMpg : undefined,
    highwayMpg: okNum(input.highwayMpg, 1, 500) ? input.highwayMpg : undefined,
  };
  return { ...sanitizeProfile(buildManualProfileRaw(fixed)), curveBasis: 'lab' as const, buildInput: { manual: fixed } };
}

/** Clamps every physics field into a physically possible range and repairs the consumption curve. */
export function sanitizeProfile(p: VehicleProfile): VehicleProfile {
  const combined = clampTo(p.ratedCombinedMpg, 1, 500, 25);
  const curve = (p.constantSpeedConsumption ?? []).filter((c) => okNum(c.speedKmh, 1, 300) && okNum(c.per100km, 0.01, 500));
  // Per-100-km use at the rated combined figure, in the fuel's own unit (L, kWh or kg), not always liters.
  const flat = FUELS[p.fuel?.kind]?.unitsPerGge !== undefined ? per100kmFromRating(combined, p.fuel.kind) : 235.214583 / combined;
  return {
    ...p,
    massKg: clampTo(p.massKg, 400, 12_000, 1_600),
    dragCoefficient: clampTo(p.dragCoefficient, 0.15, 1.5, 0.32),
    frontalAreaM2: clampTo(p.frontalAreaM2, 1, 12, 2.3),
    rollingResistance: clampTo(p.rollingResistance, 0.005, 0.03, 0.01),
    peakPowerKw: clampTo(p.peakPowerKw, 20, 2_000, 120),
    drivetrainEfficiency: clampTo(p.drivetrainEfficiency, 0.1, 0.95, 0.28),
    ratedCityMpg: clampTo(p.ratedCityMpg, 1, 500, combined),
    ratedHighwayMpg: clampTo(p.ratedHighwayMpg, 1, 500, combined),
    ratedCombinedMpg: combined,
    fuel: { ...p.fuel, energyMjPerUnit: clampTo(p.fuel.energyMjPerUnit, 0.1, 200, 32) },
    sweetSpotSpeedMs: {
      min: clampTo(p.sweetSpotSpeedMs?.min ?? NaN, 5, 40, 20),
      max: clampTo(p.sweetSpotSpeedMs?.max ?? NaN, 5, 45, 26),
    },
    constantSpeedConsumption:
      curve.length >= 2
        ? curve
        : [20, 50, 70, 90, 110, 130].map((speedKmh) => ({ speedKmh, per100km: flat * (speedKmh > 90 ? 1 + (speedKmh - 90) / 120 : 1) })),
  };
}
