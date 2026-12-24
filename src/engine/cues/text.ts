/**
 * WORKSTREAM C: vehicle- and style-specific phrasing for driving cues.
 * Everything here stays legal: speeds are never above the posted limit and
 * "fun" means engaging technique, not speed.
 */
import { isMotorDriven } from '../../shared/powertrain';
import { levelById, styleDynamics } from '../../shared/style';
import type { DrivingStyle, StyleDynamics, VehicleProfile } from '../../shared/types';
import { formatMiles, metersToFeet, msToMph } from '../../shared/units';
import { approxPower, isCeiling, approxRpm, approxSeconds, ifFeature, vehicleConfidence, type VehicleConfidence } from '../vehicleData/confidence';
import { vehicleDisplayName } from '../vehicleData/modelNames';
import { cruiseRpm, wheelPowerW, type DriveKind, type PhysicsModel } from '../physics';
import type { DriverConfig } from './profile';

export interface CueContext {
  vehicle: VehicleProfile;
  /** How precisely car-specific numbers may be quoted (tier 0-3). Road numbers are never softened. */
  conf: VehicleConfidence;
  model: PhysicsModel;
  style: DrivingStyle;
  dyn: StyleDynamics;
  cfg: DriverConfig;
  /**
   * How the car is driven, for wording: 'ev' for every motor-driven car, including extended-range EVs whose energy
   * model is a hybrid's (`model.kind`). Use `model.kind` for energy math, this for advice.
   */
  kind: DriveKind;
  /** 0..1 exhilaration. */
  t: number;
  levelName: string;
  /** Short car name, e.g. "MX-5 Miata". */
  car: string;
  fun: boolean;
}

export function cueContext(vehicle: VehicleProfile, model: PhysicsModel, style: DrivingStyle, cfg: DriverConfig): CueContext {
  const t = Math.min(1, Math.max(0, style.exhilaration / 100));
  return {
    vehicle,
    conf: vehicleConfidence(vehicle),
    model,
    style,
    dyn: styleDynamics(style),
    cfg,
    kind: isMotorDriven(vehicle.powertrain) ? 'ev' : model.kind,
    t,
    levelName: levelById(style.levelId).name,
    car: vehicle.selection?.model ? vehicleDisplayName(undefined, vehicle.selection.make, vehicle.selection.model) : vehicle.label,
    fun: t >= 0.55,
  };
}

export const mph = (ms: number) => Math.round(msToMph(ms));
export const dist = (m: number) => formatMiles(m);
export const feet = (m: number) => `${Math.round(metersToFeet(Math.abs(m)) / 10) * 10} ft`;
export const rpmText = (rpm: number) => `${(Math.round(rpm / 100) * 100).toLocaleString('en-US')} rpm`;

/** A car-specific rpm for cue text: "~2,500 rpm" when exact (the leading "~" only then), "2,200-2,800 rpm" as a range. */
export function rpmIn(c: Pick<CueContext, 'conf'>, rpm: number, tilde = false): string {
  const t = approxRpm(rpm, c.conf);
  return tilde && c.conf.numbers === 'exact' ? `~${t}` : t;
}

/** Whole seconds exact, a range ("6-8") otherwise; callers add " s". */
function secondsIn(c: Pick<CueContext, 'conf'>, s: number): string {
  return c.conf.numbers === 'exact' ? String(Math.round(s)) : approxSeconds(s, c.conf);
}
export const pct = (g: number) => `${Math.abs(g * 100).toFixed(Math.abs(g) < 0.1 ? 1 : 0)}%`;

const PEDAL: Record<StyleDynamics['accelIntensity'], string> = {
  gentle: 'about a quarter',
  moderate: 'about a third',
  brisk: 'about half',
  spirited: 'two-thirds or more',
};

const ADVERB: Record<StyleDynamics['accelIntensity'], string> = {
  gentle: 'gently',
  moderate: 'smoothly',
  brisk: 'briskly',
  spirited: 'with a strong, legal pull',
};

export function adverb(c: CueContext): string {
  return ADVERB[c.dyn.accelIntensity];
}

export const ordinal = (k: number) => (k === 1 ? '1st' : k === 2 ? '2nd' : k === 3 ? '3rd' : `${k}th`);

/** Estimated gear (manual/DCT/auto) and rpm while cruising at v. */
export function gearAt(c: CueContext, v: number): { gear: number; rpm: number } | undefined {
  const gears = c.vehicle.gears ?? (c.vehicle.transmission === 'manual' ? 6 : undefined);
  if (c.kind === 'ev' || !gears || c.vehicle.transmission === 'cvt') return undefined;
  const top = v * c.model.topGearRpmPerMs;
  const minRpm = Math.max(c.model.minCruiseRpm, (c.vehicle.efficientRpm?.min ?? 1500) * 0.9);
  for (let g = gears; g >= 1; g--) {
    const rpm = top * Math.pow(1.22, gears - g);
    if (rpm >= minRpm || g === 1) return { gear: g, rpm };
  }
  return undefined;
}

/** Motor power (kW) for an EV/hybrid power meter at speed v with acceleration a. */
export function powerKw(c: CueContext, v: number, a = 0, grade = 0): number {
  return Math.max(0, wheelPowerW(c.model, v, grade, a) / (c.model.drivelineEff * 0.9) / 1000);
}

/** How to accelerate this car at this style. */
export function accelerateHow(
  c: CueContext,
  opts: { fromStop: boolean; targetMs: number; seconds: number; accelMs2: number; merge?: boolean },
): string {
  const { vehicle } = c;
  const intensity = opts.merge && c.dyn.accelIntensity === 'gentle' ? 'moderate' : c.dyn.accelIntensity;
  const pedal = PEDAL[intensity];
  const target = mph(opts.targetMs);
  const shift = c.cfg.shiftRpm;
  const parts: string[] = [];
  if (c.kind === 'ev') {
    const kwValue = Math.round(powerKw(c, opts.targetMs * 0.6, opts.accelMs2) / 5) * 5;
    const kw = approxPower(kwValue, 'kW', c.conf);
    parts.push(
      intensity === 'spirited'
        ? `Use the instant torque with one progressive press to ${c.conf.numbers === 'exact' ? '~' : ''}${kw} on the power meter, then ease back to hold ${target} mph.`
        : `Squeeze ${pedal} of the pedal and keep the power meter ${isCeiling(kw) ? kw : `near ${kw}`}; instant torque makes it easy to overdo.`,
    );
  } else if (c.kind === 'hybrid') {
    parts.push(
      opts.fromStop && intensity !== 'spirited'
        ? `Pull away on battery: a light pedal to ~15 mph keeps the engine off (EV light on), then ${pedal} pedal to ${target} mph, keeping the hybrid meter in the Eco band.`
        : `${capitalize(pedal)} pedal; keep the hybrid meter out of the Power zone${intensity === 'spirited' ? ' except for the merge itself' : ''}.`,
    );
  } else if (vehicle.transmission === 'manual') {
    parts.push(
      intensity === 'spirited' || intensity === 'brisk'
        ? `${capitalize(pedal)} throttle; run each gear to ${rpmIn(c, shift, true)} with quick, smooth upshifts.`
        : `${capitalize(pedal)} throttle and upshift at ${rpmIn(c, shift, true)}; skipping a gear is fine if revs stay above ${rpmIn(c, c.model.minCruiseRpm)}.`,
    );
  } else if (vehicle.transmission === 'cvt') {
    parts.push(
      `Press ${pedal} of the pedal and hold it there so revs settle near ${rpmIn(c, shift)}; pushing harder only flares the revs, not the speed.`,
    );
  } else {
    const box = vehicle.gears ? `${vehicle.gears}-speed` : 'gearbox';
    parts.push(
      intensity === 'spirited' || intensity === 'brisk'
        ? ifFeature(
            vehicle,
            'paddle-shift',
            `Sport/manual mode or the paddles: hold each gear to ${rpmIn(c, shift, true)}, then upshift.`,
            `If your car has Sport/manual mode or paddles: hold each gear to ${rpmIn(c, shift, true)}, then upshift.`,
            `Press firmly and steadily so the ${box} holds each gear to about ${rpmIn(c, shift, true)} before it upshifts.`,
          )
        : `Press ${pedal} of the pedal and hold it steady so the ${box} upshifts by ${rpmIn(c, shift, true)}; avoid kick-down.`,
    );
  }
  if (c.kind === 'ice' && vehicle.forcedInduction && (intensity === 'gentle' || intensity === 'moderate')) {
    parts.push('Stay out of boost: no turbo surge needed.');
  }
  if (opts.seconds > 1) parts.push(`About ${secondsIn(c, opts.seconds)} s to ${target} mph.`);
  if (opts.merge) parts.push('Signal, check your mirror and blind spot, and match traffic speed by the end of the ramp.');
  return parts.join(' ');
}

/** What to do while lifted off, per powertrain. */
export function coastHow(c: CueContext, v0: number, v1: number): string {
  const from = mph(v0);
  const to = mph(v1);
  const range = to > 2 ? `from ${from} to ~${to} mph` : `from ${from} mph`;
  if (c.kind === 'ev')
    return `Feather the pedal to the zero-power point (no draw, no regen) and glide ${range}. Gliding keeps all your momentum; regen only gets back ~60-70%.`;
  if (c.kind === 'hybrid')
    return `Lift off and let the light lift-off regen slow you ${range}, keeping the meter in the Charge zone; the engine stays off.`;
  const gear = gearAt(c, v0);
  const inGear = c.vehicle.transmission === 'manual' ? `Stay in gear${gear ? ` (${ordinal(gear.gear)})` : ''}, not neutral` : 'Stay in Drive';
  return `${inGear}, foot off both pedals: fuel cut-off means this stretch burns no fuel. You'll roll ${range}.`;
}

export function brakeHow(c: CueContext): string {
  if (c.kind === 'ev') return 'press the brake lightly so regen does the work';
  if (c.kind === 'hybrid') return 'brake lightly so regen does most of the work';
  return 'brake gently';
}

export function cruiseHow(c: CueContext, v: number, opts: { motorway: boolean; flat: boolean; traffic: boolean; limitMs: number; sweetSpot: boolean }): string {
  const parts: string[] = [];
  const target = mph(v);
  const limit = mph(opts.limitMs);
  if (limit - target >= 2) {
    parts.push(
      opts.sweetSpot
        ? `${limit - target} mph under the ${limit} mph limit, ${target <= mph(c.vehicle.sweetSpotSpeedMs.max) + 1 ? 'inside' : 'as close as traffic allows to'} your ${c.car}'s efficiency sweet spot (${mph(c.vehicle.sweetSpotSpeedMs.min)}-${mph(c.vehicle.sweetSpotSpeedMs.max)} mph). Keep right and never go more than 10 mph under the flow.`
        : `A few mph under the ${limit} mph limit costs seconds and saves fuel.`,
    );
  } else parts.push(`Hold the ${limit} mph limit, no higher.`);
  if (opts.motorway && opts.flat && !opts.traffic) parts.push(`Flat and steady: set cruise control at ${target} mph.`);
  else if (opts.motorway && !opts.flat) parts.push('Rolling hills: skip cruise control (it over-throttles on climbs). Hold a steady pedal and let speed float a couple of mph.');
  if (c.kind === 'ev') {
    const kw = approxPower(Math.max(1, Math.round(powerKw(c, v))), 'kW', c.conf);
    parts.push(isCeiling(kw) ? `${kw.charAt(0).toUpperCase()}${kw.slice(1)} on the power meter.` : `About ${kw} on the power meter.`);
  }
  else {
    const g = gearAt(c, v);
    if (g && c.vehicle.transmission === 'manual') parts.push(`${ordinal(g.gear)} gear, ${rpmIn(c, g.rpm, true)}.`);
    else if (c.kind === 'ice') parts.push(`A light, steady pedal keeps it near ${rpmIn(c, cruiseRpm(c.model, v))}.`);
  }
  return parts.join(' ');
}

export function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** "Edgewood Rd" from a traffic description like "Slow traffic near Edgewood Rd". */
export function placeFromDescription(desc: string | undefined): string | undefined {
  if (!desc) return undefined;
  const m = /\b(?:near|on|at|before|after)\s+(.+)$/i.exec(desc.trim());
  // Provider descriptions may end with their own delay ("+4 min") or a "(simulated)" tag; callers add their own.
  return m
    ? m[1]
        .replace(/\s*\(simulated\)\s*$/i, '')
        .replace(/\s*\+\s*\d+\s*min\s*$/i, '')
        .replace(/[.\s]+$/, '') || undefined
    : undefined;
}

export function streetOf(m: { street?: string; instruction?: string } | undefined): string | undefined {
  if (!m) return undefined;
  if (m.street) return m.street;
  const x = /\b(?:onto|on|to)\s+([A-Z0-9][^,.]*)/.exec(m.instruction ?? '');
  return x ? x[1].trim() : undefined;
}
