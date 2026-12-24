/**
 * WORKSTREAM A (vehicle & coach): personalized coaching for one car at one
 * point on the efficiency <-> exhilaration scale. Every number in the text is
 * computed from the car's own profile (energy model, power, weight, gearing).
 *
 * Safety: advice never exceeds posted limits; "fun" means engaging roads,
 * brisk legal acceleration and carrying momentum smoothly.
 */
import type {
  CoachCategory,
  CoachReport,
  CoachTip,
  DrivingStyle,
  EfficiencyLevelId,
  Prices,
  VehicleProfile,
} from '../shared/types';
import { isHybridDrive, isMotorDriven, isPluggable as pluggable } from '../shared/powertrain';
import { DEFAULT_STYLE, EFFICIENCY_LEVELS, levelById, withExhilaration } from '../shared/style';
import { MS_PER_MPH } from '../shared/units';
import { aeroShare, roadLoadN, steadyPer100km, type EnergyModel } from './vehicleData/energyModel';
import { FUELS, costPer100Mi, idleFuelPerHour, per100kmToRating } from './vehicleData/fuels';
import {
  approxRange,
  approxFeet,
  approxPercent,
  approxPower,
  approxRpm,
  approxRpmBand,
  approxSeconds,
  approxWeightLb,
  bandText,
  costBand,
  fuelBand,
  ifFeature,
  type NumberStyle,
  ratingWord,
  vehicleConfidence,
} from './vehicleData/confidence';
import { vehicleDisplayName } from './vehicleData/modelNames';
import { type StyleOutcome, TYPICAL_HIGHWAY_LIMIT_MPH, carTraits, evaluateStyle } from './vehicleData/styleModel';
import { describeTransmission, energyModelFor } from './vehicleProfile';

/** Mirrors DEFAULT_PRICES in src/state/store.ts (kept here so the engine has no store dependency). */
export const COACH_DEFAULT_PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const models = new WeakMap<VehicleProfile, EnergyModel>();
function modelOf(v: VehicleProfile): EnergyModel {
  let m = models.get(v);
  if (!m) models.set(v, (m = energyModelFor(v)));
  return m;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const rpmNum = (rpm: number) => (Math.round(rpm / 100) * 100).toLocaleString('en-US');
const rpmText = (rpm: number) => `${rpmNum(rpm)} rpm`;
const rpmRange = (lo: number, hi: number) => `${rpmNum(lo)}-${rpmNum(hi)} rpm`;
const pct = (x: number) => `${Math.round(x)}%`;
const lb = (kg: number) => `${(Math.round(kg / 0.45359237 / 50) * 50).toLocaleString('en-US')} lb`;
const roundTo = (x: number, step: number) => Math.round(x / step) * step;
const secs = (s: number) => (s < 10 ? s.toFixed(1) : String(Math.round(s)));

/**
 * Car-specific number formatters for one report, by the car's confidence tier: exact at tiers 2-3 (identical to the
 * module helpers above), ranges at tier 1, ranges and plain-language distances at tier 0. Road facts (mph, grades)
 * never go through these.
 */
interface Fmt {
  numbers: NumberStyle['numbers'];
  rpmText: (rpm: number) => string;
  rpmRange: (lo: number, hi: number) => string;
  secs: (s: number) => string;
  lb: (kg: number) => string;
  /** A car-specific distance in feet, already rounded to `step`. */
  ft: (ft: number, step?: number) => string;
  pedal: (pct: number) => string;
  kw: (kw: number) => string;
}

function fmtFor(style: NumberStyle): Fmt {
  if (style.numbers === 'exact') {
    return {
      numbers: 'exact',
      rpmText,
      rpmRange,
      secs,
      lb,
      ft: (ft) => `${ft.toLocaleString('en-US')} ft`,
      pedal: (p) => `${Math.round(p)}%`,
      kw: (kw) => `${Math.round(kw)} kW`,
    };
  }
  return {
    numbers: style.numbers,
    rpmText: (rpm) => approxRpm(rpm, style),
    rpmRange: (lo, hi) => approxRpmBand(lo, hi, style),
    secs: (s) => approxSeconds(s, style),
    lb: (kg) => approxWeightLb(kg, style),
    ft: (ft, step = 50) => approxFeet(ft, style, step),
    pedal: (p) => approxPercent(p, style),
    kw: (kw) => approxPower(kw, 'kW', style),
  };
}

/** "~1,900-2,500 rpm" reads oddly; a range already says "roughly". */
const tidyRanges = (text: string) => text.replace(/~(?=\$?\d[\d,.]*-\$?\d)/g, '').replace(/(about|around) about /g, '$1 ').replace(/~under /g, 'under ');

/** A short name: "2021 Toyota Camry LE/SE". */
const shortName = (v: VehicleProfile) => vehicleDisplayName(v.selection.year, v.selection.make, v.selection.model);
/** The nameplate alone: "Camry LE/SE". */
const nameplate = (v: VehicleProfile) => v.selection.model;

const CLASS_WORD: Record<VehicleProfile['vehicleClass'], string> = {
  compact: 'compact',
  midsize: 'midsize car',
  large: 'large car',
  wagon: 'wagon',
  sports: 'sports car',
  'suv-small': 'small SUV',
  'suv-large': 'full-size SUV',
  pickup: 'pickup',
  minivan: 'minivan',
  van: 'van',
};

/** Motors alone drive the wheels: EVs, fuel-cell cars and extended-range EVs (whose engine only charges). */
const isElectric = (v: VehicleProfile) => isMotorDriven(v.powertrain);
const isHybrid = (v: VehicleProfile) => isHybridDrive(v.powertrain);
/** Charges from a plug: EVs, plug-in hybrids and extended-range EVs (hydrogen cars are electric to drive but never plug in). */
const isPluggable = (v: VehicleProfile) => pluggable(v.powertrain);
/** "an EV" / "a fuel-cell car", for copy shared by every electric drive. */
const electricNoun = (v: VehicleProfile) => (v.powertrain === 'hydrogen' ? 'a fuel-cell car' : 'an EV');
const isEngineOnly = (v: VehicleProfile) => !isElectric(v) && !isHybrid(v);
const bigBody = (v: VehicleProfile) => ['pickup', 'suv-large', 'van', 'minivan'].includes(v.vehicleClass);

function fuelWord(v: VehicleProfile): string {
  switch (v.fuel.kind) {
    case 'electricity':
      return 'energy';
    case 'hydrogen':
      return 'hydrogen';
    case 'diesel':
      return 'diesel';
    default:
      return 'fuel';
  }
}

function engineWord(v: VehicleProfile): string {
  if (v.powertrain === 'electric' || v.powertrain === 'extended-range-ev') return 'electric drive';
  if (v.powertrain === 'hydrogen') return 'fuel-cell drive';
  const d = v.epa?.displacementL;
  const size = d ? `${d.toFixed(1)} L ` : '';
  if (v.fuel.kind === 'diesel') return `${size}turbo-diesel`;
  if (v.epa?.supercharged) return `supercharged ${size}engine`;
  if (v.forcedInduction) return `${size}turbo engine`;
  if (isHybrid(v)) return `${size}hybrid engine`;
  const cyl = v.epa?.cylinders;
  const layout = cyl && cyl >= 6 && cyl % 2 === 0 ? `V${cyl}` : cyl === 4 ? 'four-cylinder' : cyl === 3 ? 'three-cylinder' : 'engine';
  return `${size}${layout}`.trim();
}

/** Steady-speed rating (MPG/MPGe) at a speed in mph. */
function steadyRating(v: VehicleProfile, m: EnergyModel, mph: number): number {
  return per100kmToRating(steadyPer100km(m, mph * MS_PER_MPH), v.fuel.kind);
}

/** % more fuel per mile at `hi` mph than at `lo` mph, steady. */
function speedPenaltyPct(m: EnergyModel, lo: number, hi: number): number {
  return (steadyPer100km(m, hi * MS_PER_MPH) / steadyPer100km(m, lo * MS_PER_MPH) - 1) * 100;
}

/** Distance (ft) to glide from `fromMph` down to ~10 mph by lifting off (engine braking / regen + road load). */
function liftOffDistanceFt(m: EnergyModel, fromMph: number): number {
  let v = fromMph * MS_PER_MPH;
  let d = 0;
  const dt = 0.1;
  for (let guard = 0; v > 10 * MS_PER_MPH && guard < 100_000; guard++) {
    const a = Math.max(0.05, roadLoadN(m, v) / m.massKg + m.liftOffDecelMs2 || 0.05);
    d += v * dt;
    v -= a * dt;
  }
  return d / 0.3048;
}

/** Distance (ft) to stop from `mph` at a gentle, fully regenerative ~0.12 g. */
const gentleStopFt = (mph: number) => (mph * MS_PER_MPH) ** 2 / (2 * 1.2) / 0.3048;

/** Strong torque band for fun advice. */
function torqueBand(v: VehicleProfile, redline: number | undefined, f: Pick<Fmt, 'rpmRange'> = { rpmRange }): string {
  if (v.fuel.kind === 'diesel') return f.rpmRange(1600, 3200);
  if (v.forcedInduction) return f.rpmRange(1800, (redline ?? 6000) * 0.78);
  const top = redline ?? 6500;
  const cyl = v.epa?.cylinders ?? 4;
  const lo = cyl >= 8 ? 3000 : 3500;
  return f.rpmRange(lo, top * 0.92);
}

function idleFuelText(m: EnergyModel, v: VehicleProfile): string {
  const idle = idleFuelPerHour(m.baseKw, v.fuel.kind);
  return `${idle.amount.toFixed(2)} ${idle.unit}`;
}

// ---------------------------------------------------------------------------
// Level comparison (what extra fun costs)
// ---------------------------------------------------------------------------

export interface StyleEstimate {
  exhilaration: number;
  levelId: EfficiencyLevelId;
  /** "MPG" or "MPGe". */
  ratingUnit: 'MPG' | 'MPGe';
  expectedMpg: { city: number; highway: number; combined: number };
  costPer100Mi: number;
  zeroTo45S: number;
  /** Flat-out 0-45 mph for this car. */
  maxZeroTo45S: number;
  highwayCruiseMph: { min: number; max: number };
}

export interface LevelComparison extends StyleEstimate {
  name: string;
  /** Differences vs. Hypermiler (positive = more MPG / more cost / slower). */
  vsHypermile: { mpgPct: number; costPer100Mi: number; zeroTo45S: number };
}

function toEstimate(v: VehicleProfile, o: StyleOutcome, exhilaration: number): StyleEstimate {
  return {
    exhilaration,
    levelId: withExhilaration(DEFAULT_STYLE, exhilaration).levelId,
    ratingUnit: FUELS[v.fuel.kind].rating,
    expectedMpg: {
      city: Math.round(o.expectedMpg.city),
      highway: Math.round(o.expectedMpg.highway),
      combined: Math.round(o.expectedMpg.combined),
    },
    costPer100Mi: Math.round(o.costPer100Mi * 100) / 100,
    zeroTo45S: Math.round(o.zeroTo45S * 10) / 10,
    maxZeroTo45S: Math.round(o.maxZeroTo45S * 10) / 10,
    highwayCruiseMph: o.highwayCruiseMph,
  };
}

/** Expected MPG, cost and 0-45 time for any point on the 0-100 scale. */
export function estimateStyle(vehicle: VehicleProfile, exhilaration: number, prices: Prices = COACH_DEFAULT_PRICES): StyleEstimate {
  const x = clamp(Math.round(exhilaration), 0, 100);
  return toEstimate(vehicle, evaluateStyle(vehicle, modelOf(vehicle), { exhilaration: x }, prices), x);
}

/** The five presets for this car, with deltas vs. Hypermiler. */
export function compareLevels(vehicle: VehicleProfile, prices: Prices = COACH_DEFAULT_PRICES): LevelComparison[] {
  const rows = EFFICIENCY_LEVELS.map((level) => ({ level, est: estimateStyle(vehicle, level.exhilaration, prices) }));
  const base = rows[0].est;
  return rows.map(({ level, est }) => ({
    ...est,
    levelId: level.id,
    name: level.name,
    vsHypermile: {
      mpgPct: Math.round((est.expectedMpg.combined / base.expectedMpg.combined - 1) * 100),
      costPer100Mi: Math.round((est.costPer100Mi - base.costPer100Mi) * 100) / 100,
      zeroTo45S: Math.round((est.zeroTo45S - base.zeroTo45S) * 10) / 10,
    },
  }));
}

// ---------------------------------------------------------------------------
// Tips
// ---------------------------------------------------------------------------

interface Ctx {
  v: VehicleProfile;
  m: EnergyModel;
  style: DrivingStyle;
  t: number;
  o: StyleOutcome;
  hyper: StyleOutcome;
  unit: 'MPG' | 'MPGe';
  redline?: number;
  prices: Prices;
  fmt: Fmt;
}

/**
 * eff  = saves fuel/energy; fades out as exhilaration rises.
 * free = saves fuel without costing any fun; kept at every level.
 * fun  = makes the drive more engaging (legally); fades in with exhilaration.
 */
type TipKind = 'eff' | 'free' | 'fun';

interface TipCandidate extends CoachTip {
  kind: TipKind;
  /** Importance before style weighting, 1-10. */
  base: number;
}

function tip(
  kind: TipKind,
  base: number,
  id: string,
  category: CoachCategory,
  impact: CoachTip['impact'],
  title: string,
  body: string,
  estSavingsPct?: number,
): TipCandidate {
  return {
    kind,
    base,
    id,
    category,
    impact,
    title,
    body,
    estSavingsPct: estSavingsPct === undefined ? undefined : Math.max(0, Math.round(estSavingsPct * 10) / 10),
  };
}

function candidateTips(c: Ctx): TipCandidate[] {
  const { v, m, t, o, hyper, unit } = c;
  const { rpmText, rpmRange, secs, lb } = c.fmt;
  const tips: TipCandidate[] = [];
  const name = nameplate(v);
  const eff = v.efficientRpm;
  const rpmLo = eff?.min ?? 1500;
  const rpmHi = eff?.max ?? 2500;
  const ev = isElectric(v);
  const hybrid = isHybrid(v);
  const engine = isEngineOnly(v);
  const regen = v.regenCapable;
  const fw = fuelWord(v);
  // Efficiency launches quote this style's own launch at eco levels, Hypermiler's otherwise.
  const launch = t < 0.4 ? o : hyper;
  const hyperThrottle = Math.round(clamp(launch.throttleFraction, 0.1, 1) * 20) * 5;

  // ----- acceleration -----
  if (engine) {
    tips.push(
      tip(
        'eff',
        8,
        'accel-moderate',
        'acceleration',
        'high',
        'Launch briskly but smoothly, then settle',
        `Creeping away from lights doesn't save fuel in your ${engineWord(v)}: at very light load the engine runs throttled and inefficient for longer. About ${secs(launch.zeroTo45S)} s to 45 mph (~${c.fmt.pedal(hyperThrottle)} pedal), ${v.transmission === 'manual' ? `upshifting by ~${rpmText(rpmHi - 300)}` : `easing off slightly once moving so it upshifts by ~${rpmText(rpmHi - 300)}`}, then holding a steady speed is the sweet spot.`,
        4,
      ),
    );
  }
  if (engine && v.forcedInduction && v.fuel.kind !== 'diesel') {
    tips.push(
      tip(
        'eff',
        6,
        'accel-turbo-boost',
        'acceleration',
        'medium',
        'Stay off boost unless you want it',
        `Your ${engineWord(v)} earns its EPA numbers off boost. Below roughly ${c.fmt.pedal(Math.min(hyperThrottle + 10, 45))} pedal the turbo barely spools; past that it adds power and fuel together, and runs a richer mixture to protect itself. Use boost for merging and passing, not for everyday launches.`,
        4,
      ),
    );
  }
  if (engine && v.fuel.kind === 'diesel') {
    tips.push(
      tip(
        'eff',
        6,
        'accel-diesel-torque',
        'acceleration',
        'medium',
        'Ride the low-rpm torque',
        c.fmt.numbers === 'exact'
          ? `Your diesel makes its torque low, from about 1,500 to 2,500 rpm. Upshift by ~${rpmText(Math.min(rpmHi, 2000))} and let the torque pull; revving past 3,000 rpm adds noise and ${fw} for very little extra shove.`
          : `Diesels make their torque low, typically about 1,500-2,500 rpm. Upshift by ${rpmText(Math.min(rpmHi, 2000))} and let the torque pull; revving high adds noise and ${fw} for very little extra shove.`,
        4,
      ),
    );
  }
  if (hybrid) {
    const evMph = Math.round(m.evCruiseKmh / 1.609);
    tips.push(
      tip(
        'eff',
        9,
        'accel-hybrid-ev',
        'hybrid',
        'high',
        'Feather away from stops on electric power',
        `Below ~${evMph} mph your ${name} can move on its motor alone if you press gently (~${c.fmt.pedal(hyperThrottle)} pedal; keep the power meter in its Eco zone or the EV light on). Once rolling, accelerate moderately to your speed and then ease off: the engine is most efficient when it works briefly and then shuts off.`,
        8,
      ),
    );
  }
  if (ev) {
    tips.push(
      tip(
        'eff',
        5,
        'accel-ev-smooth',
        'acceleration',
        'medium',
        'Smooth launches stretch range',
        `Your ${name} has full torque from zero, so hard launches are tempting. They aren't hugely wasteful (regen returns much of it), but they push more current through the battery and motor and usually end in harder braking. Around ${
          Math.abs(hyper.zeroTo45S - o.zeroTo45S) < 1
            ? secs(o.zeroTo45S)
            : c.fmt.numbers === 'exact'
              ? `${secs(o.zeroTo45S)}-${secs(hyper.zeroTo45S)}`
              : `${secs(Math.min(o.zeroTo45S, hyper.zeroTo45S)).split('-')[0]}-${secs(Math.max(o.zeroTo45S, hyper.zeroTo45S)).split('-').pop()}`
        } s to 45 mph is plenty in traffic.`,
        3,
      ),
    );
  }
  tips.push(
    tip(
      t >= 0.5 ? 'fun' : 'free',
      4,
      'accel-onramp',
      'acceleration',
      'low',
      'Merge decisively, then settle',
      `On an on-ramp, use a firm, steady pull to match traffic speed by the end of the ramp (never above the limit), then lift to your cruise speed. Your ${name} can reach 45 mph in ~${secs(o.maxZeroTo45S)} s flat out, so it never needs a run-up.`,
    ),
  );

  // ----- shifting -----
  if (!ev && v.transmission === 'manual') {
    tips.push(
      tip(
        'eff',
        8,
        'shift-manual-early',
        'shifting',
        'high',
        'Short-shift and skip gears',
        `Upshift around ${rpmText(rpmHi - 300)}; your ${engineWord(v)} pulls cleanly from ~${rpmText(rpmLo)}. On gentle, level acceleration you can skip a gear (2→4 or 3→5) as long as the revs stay above ~${rpmText(rpmLo)} and the engine doesn't shudder. Lower rpm means less friction and pumping loss.`,
        5,
      ),
      tip(
        'free',
        6,
        'shift-manual-coast-in-gear',
        'coasting',
        'medium',
        'Coast in gear, not in neutral',
        `Lifting off in gear triggers fuel cut-off: zero fuel down to about ${rpmText(1200)}, plus engine braking for control. Neutral keeps the engine idling (and some states ban coasting downhill in neutral). Press the clutch only as you near the stop.`,
        3,
      ),
    );
  }
  if (!ev && (v.transmission === 'automatic' || v.transmission === 'dct')) {
    const gearWord = v.gears ? `${v.gears}-speed ${v.transmission === 'dct' ? 'dual-clutch' : 'automatic'}` : 'transmission';
    tips.push(
      tip(
        'eff',
        6,
        'shift-auto-early',
        'shifting',
        'medium',
        'Let it upshift early',
        `Your ${gearWord} upshifts as soon as you ease the pedal slightly once moving; by 40 mph it should be in a tall gear around ${rpmRange(rpmLo, rpmHi)}. ${ifFeature(v, 'eco-mode', 'Use Eco (or Normal) mode for everyday driving so it shifts up early.', 'If your car has drive modes, use Eco or Normal for everyday driving; Sport holds gears longer and costs a few percent.', 'A light, steady pedal is what lets it shift up early.')}`,
        3,
      ),
    );
  }
  if (!ev && v.transmission === 'dct') {
    tips.push(
      tip(
        'free',
        3,
        'shift-dct-creep',
        'traffic',
        'low',
        'Avoid throttle-creeping in traffic',
        'A dual-clutch box slips a clutch at walking pace. In a crawl, leave a gap and move in short, smooth steps instead of holding a sliver of throttle; it is smoother and kinder to the clutches.',
      ),
    );
  }
  if (!ev && v.transmission === 'cvt' && !hybrid) {
    tips.push(
      tip(
        'eff',
        7,
        'shift-cvt-steady',
        'shifting',
        'medium',
        'Steady pedal keeps the CVT calm',
        `The CVT sets engine speed from your pedal position. Light, steady pressure lets it settle around ${rpmRange(rpmLo, rpmHi)}; stabbing the pedal makes it flare toward 4,000+ rpm before the car catches up.`,
        4,
      ),
    );
  }
  if (!ev && v.transmission !== 'manual' && v.transmission !== 'single-speed') {
    tips.push(
      tip(
        'fun',
        6,
        'shift-sport-mode',
        'fun',
        'medium',
        ifFeature(v, 'sport-mode', 'Sport mode for the twisty bits', 'Hold a lower gear on the twisty bits', ifFeature(v, 'paddle-shift', 'Hold a lower gear on the twisty bits', 'Keep the engine ready on the twisty bits', 'Keep the engine ready on the twisty bits')),
        `On a winding road, ${ifFeature(v, 'sport-mode', 'Sport mode (or the paddles/manual gate if fitted)', 'Sport mode or the paddles/manual gate, if your car has them,', ifFeature(v, 'paddle-shift', 'the paddles or manual gate', 'the paddles or manual gate, if your car has them,', 'a slightly firmer pedal before the bend'))} holds a lower gear so the engine is ready at ${torqueBand(v, c.redline, c.fmt)} for corner exits. Switch back to Normal on the highway, where holding revs just costs ${fw}.`,
      ),
    );
  }
  if (!ev && v.transmission === 'manual') {
    tips.push(
      tip(
        'fun',
        7,
        'fun-rev-match',
        'fun',
        'medium',
        'Rev-match your downshifts',
        `Blip the throttle as you downshift (heel-and-toe if you're braking) so the car stays settled into the corner. Smooth, matched shifts are what make a manual ${name} feel quick at any legal speed.`,
      ),
    );
  }

  // ----- cruising -----
  const p75 = speedPenaltyPct(m, 65, 75);
  const r65 = steadyRating(v, m, 65);
  const r75 = steadyRating(v, m, 75);
  tips.push(
    tip(
      'eff',
      9,
      'cruise-speed',
      'cruising',
      'high',
      ev ? 'Speed is your biggest range lever' : 'Cruise at the limit, not above it',
      `At a steady 75 mph your ${name} uses about ${pct(p75)} more ${fw} per mile than at 65 (≈${Math.round(r75)} vs ${Math.round(r65)} ${unit} steady), because drag grows with the square of speed. So hold the posted limit (70 on a 70 mph interstate) instead of going over it; dropping well below it saves little and puts you out of step with traffic.`,
      clamp(p75 * 0.5, 2, 15),
    ),
  );
  if (t >= 0.55) {
    tips.push(
      tip(
        'free',
        6,
        'cruise-straights',
        'cruising',
        'medium',
        'Save the fun for the bends, not the straights',
        `On straight highways, hold the limit (${o.highwayCruiseMph.max} mph on a 70 mph road) rather than pushing past it. That's where extra speed costs the most ${fw} and gives the least enjoyment.`,
        3,
      ),
    );
  }
  tips.push(
    tip(
      'eff',
      5,
      'cruise-control',
      'cruising',
      'medium',
      'Cruise control on flat roads, not on hills',
      `On level highways cruise control holds speed more steadily than most feet. On rolling hills switch it off and let speed sag a few mph on climbs, recovering on the descent (without passing the limit): cruise control fights to hold speed uphill${engine ? ', often with a downshift' : ''}.`,
      3,
    ),
  );
  if (bigBody(v)) {
    const share = aeroShare(m, 70 * MS_PER_MPH) * 100;
    tips.push(
      tip(
        'free',
        7,
        'cruise-aero',
        'cruising',
        'high',
        'Drag is your biggest load at speed',
        `At 70 mph about ${pct(share)} of your ${CLASS_WORD[v.vehicleClass]}'s road load is air resistance. Take roof racks and cargo boxes off when unused (a roof box can cost 10-25% at highway speeds)${v.vehicleClass === 'pickup' ? ', keep the tailgate up, and consider a tonneau cover' : ''}.`,
        5,
      ),
    );
  }
  if (v.epa?.cylinderDeactivation) {
    tips.push(
      tip(
        'eff',
        6,
        'cruise-cylinder-deactivation',
        'cruising',
        'medium',
        'Help it run on half its cylinders',
        'Your engine shuts off cylinders at light load. Once at speed, hold a light, steady throttle: small, slow corrections keep it in economy mode, while pumping the pedal wakes every cylinder.',
        4,
      ),
    );
  }

  // ----- coasting & braking -----
  const glideFt = roundTo(liftOffDistanceFt(m, 45), 50);
  const glideText = `${c.fmt.ft(glideFt)}${c.fmt.numbers === 'exact' && glideFt >= 1100 ? ' (about a quarter mile)' : ''}`;
  tips.push(
    tip(
      'eff',
      9,
      'coast-anticipate',
      'coasting',
      'high',
      'Lift early for red lights',
      `From 45 mph, lifting off ${c.fmt.numbers === 'general' ? glideText : `about ${glideText}`} before a stop lets your ${name} ${regen ? 'slow mostly on regen' : 'glide with the fuel cut off'}; the brakes only finish the job. Look 10-15 seconds ahead: arriving as a light turns green turns a full stop into a roll, and every stop throws away the ${fw} it took to reach that speed.`,
      8,
    ),
  );
  tips.push(
    tip(
      'free',
      t >= 0.5 ? 9 : 5,
      'coast-corners',
      'coasting',
      t >= 0.5 ? 'high' : 'medium',
      'Coast into corners instead of braking late',
      `Lift off early on the approach so most of the slowing happens by ${regen ? 'regen' : 'coasting'}, finish braking in a straight line before you turn in, then roll through and squeeze back on the power from the apex. It feels faster and wastes less ${fw} than charging in and braking hard.`,
      3,
    ),
  );
  if (hybrid && t < 0.35) {
    tips.push(
      tip(
        'eff',
        7,
        'coast-pulse-glide',
        'hybrid',
        'medium',
        'Pulse and glide (quiet roads only)',
        `On empty, level roads under ~40 mph: accelerate moderately up to your target speed (never above the limit), then ease off until the power meter reads zero so the engine shuts down, and glide a few mph slower before the next gentle pulse. Skip it whenever it would hold up traffic.`,
        8,
      ),
    );
  }
  if (regen) {
    const stopFt = roundTo(gentleStopFt(45), 25);
    tips.push(
      tip(
        'eff',
        8,
        'brake-regen-gentle',
        'braking',
        'high',
        'Brake gently so the motor does the braking',
        `Light braking lets the motor recover energy (about ${pct(m.regenFraction * 100)} of it comes back on a gentle stop); a hard stop blends in the friction brakes and turns that energy into heat. From 45 mph, start a gentle stop ${c.fmt.numbers === 'general' ? c.fmt.ft(stopFt, 25) : `about ${c.fmt.ft(stopFt, 25)}`} out.`,
        6,
      ),
    );
  }
  if (v.powertrain === 'electric' || v.powertrain === 'extended-range-ev') {
    tips.push(
      tip(
        'free',
        7,
        'coast-one-pedal',
        'ev',
        'medium',
        ifFeature(v, 'one-pedal', 'Use one-pedal or strong regen', 'Lean on regenerative braking', 'Lean on regenerative braking'),
        `${ifFeature(v, 'one-pedal', 'Strong regen', 'If your car has a one-pedal or strong-regen setting, use it: strong regen', ifFeature(v, 'regen-levels', 'Your car’s strongest regen level', 'Regen', 'Regen'))} makes smooth driving easy: ease off early and let the motor slow you instead of the brake pedal. On long downhills it tops the battery back up.`,
        4,
      ),
    );
  }

  // ----- hills -----
  const gradeKw = (m.massKg * 9.81 * 0.06 * 60 * MS_PER_MPH) / 1000;
  tips.push(
    tip(
      'eff',
      6,
      'hills-momentum',
      'hills',
      'medium',
      'Let speed sag on climbs, recover on descents',
      `Holding 60 mph up a 6% grade takes ~${c.fmt.kw(gradeKw)} more than on the flat for your ${lb(m.massKg)} ${CLASS_WORD[v.vehicleClass]}. Build a little momentum before the hill (within the limit), let a few mph go on the climb instead of pressing harder${engine ? ' (which forces a downshift' + (v.forcedInduction ? ' and boost)' : ')') : ''}, and let gravity bring you back up on the way down${regen ? ' while regen banks the excess' : ''}.`,
      4,
    ),
  );

  // ----- traffic -----
  tips.push(
    tip(
      'free',
      7,
      'traffic-gap',
      'traffic',
      'high',
      'Leave a 3-second gap',
      'A bigger gap lets you match the flow instead of braking for every brake light, and in stop-and-go traffic it turns many stops into slow rolls. It is also the single safest habit on this list.',
      5,
    ),
  );
  if (!ev && !hybrid) {
    if (v.startStop) {
      tips.push(
        tip(
          'free',
          4,
          'traffic-start-stop',
          'traffic',
          'low',
          'Leave auto start-stop on',
          'Your engine shuts itself off at stops, which saves roughly 3-5% in city driving. Restarts are fast, and the starter and battery are built for it.',
          3,
        ),
      );
    } else {
      tips.push(
        tip(
          'free',
          4,
          'traffic-idle',
          'traffic',
          'low',
          "Don't idle when parked",
          `Your ${engineWord(v)} burns ~${idleFuelText(m, v)} at idle. When parked or waiting (not in traffic), switch off after ~10 seconds; restarting a warm engine uses less ${fw} than that.`,
          2,
        ),
      );
    }
  }

  // ----- hybrid / plug-in / EV specifics -----
  if (v.powertrain === 'extended-range-ev') {
    const e = v.epa?.electricMpge;
    const kwh100 = v.epa?.kwhPer100Mi;
    const evCost = kwh100 ? kwh100 * c.prices.electricityUsdPerKwh : undefined;
    const gasCost = costPer100Mi(v.ratedCombinedMpg, v.fuel.kind, c.prices);
    tips.push(
      tip(
        'free',
        10,
        'erev-plug-in',
        'hybrid',
        'high',
        'Plug in every night; the engine is only a backup',
        `${v.epa?.evRangeMi ? `Your ${v.epa.evRangeMi} mi of electric range` : 'Electric driving'}${e ? ` (${e.combined} MPGe)` : ''} costs about ${evCost ? `$${evCost.toFixed(2)}` : 'a third as much'} per 100 mi at home rates, vs ~$${gasCost.toFixed(2)} once the range extender runs. Start each day charged and most trips never start the engine.`,
        40,
      ),
      tip(
        'eff',
        6,
        'erev-climbs',
        'hills',
        'medium',
        'Start long climbs with charge in the battery',
        `The range extender only charges the battery. On a long, steep climb with the battery low it may not keep up, so your ${name} can lose power near the top. Before a mountain drive, charge up (or use a charge-hold mode if your car has one) instead of relying on the engine.`,
        3,
      ),
    );
  }
  if (v.powertrain === 'plugin-hybrid') {
    const e = v.epa?.electricMpge;
    const kwh100 = v.epa?.kwhPer100Mi;
    const prices = c.prices;
    const evCost = kwh100 ? kwh100 * prices.electricityUsdPerKwh : undefined;
    const gasCost = costPer100Mi(v.ratedCombinedMpg, v.fuel.kind, prices);
    tips.push(
      tip(
        'free',
        10,
        'phev-plug-in',
        'hybrid',
        'high',
        'Plug in every night; use EV mode in town',
        `${v.epa?.evRangeMi ? `Your ${v.epa.evRangeMi} mi of electric range` : 'Electric driving'}${e ? ` (${e.combined} MPGe)` : ''} costs about ${evCost ? `$${evCost.toFixed(2)}` : 'a third as much'} per 100 mi at home rates, vs ~$${gasCost.toFixed(2)} on gas. Use EV mode for town driving and save the battery (${ifFeature(v, 'charge-hold', 'Hold mode', 'Hold or Save mode, if your car has one', 'as far as your car lets you')}) for the slow end of a long highway trip, where electric driving pays off most.`,
        40,
      ),
    );
    if (v.epa?.phevBlended) {
      tips.push(
        tip(
          'eff',
          6,
          'phev-blended',
          'hybrid',
          'medium',
          'Stay gentle to stay electric',
          `In EV mode your ${name} still wakes the engine under hard acceleration or at high speed. Keep launches gentle and speeds moderate to stay fully electric.`,
          5,
        ),
      );
    }
  }
  if (hybrid && v.powertrain === 'hybrid') {
    tips.push(
      tip(
        'eff',
        5,
        'hybrid-meter',
        'hybrid',
        'medium',
        'Drive by the power meter',
        "The hybrid power meter shows when the engine is about to start. Keep the needle in the Eco zone while accelerating and at zero while gliding; that's when the engine is off or working at its most efficient.",
        4,
      ),
    );
  }
  if (isPluggable(v)) {
    const heaterShare = (4 / (4 + (roadLoadN(m, 30 * MS_PER_MPH) * 30 * MS_PER_MPH) / 1000 / m.marginalEff + m.baseKw)) * 100;
    tips.push(
      tip(
        'free',
        6,
        'ev-precondition',
        'climate',
        'medium',
        'Precondition while plugged in',
        'Heat or cool the cabin (and battery) from the wall before you leave. It saves several percent on hot or cold days and gives you full regen from the first stop.',
        5,
      ),
      tip(
        'free',
        5,
        'ev-seat-heat',
        'climate',
        'medium',
        'Heat yourself, not the cabin',
        `A resistive cabin heater can draw 3-6 kW; at 30 mph a 4 kW heater is about ${pct(heaterShare)} of your ${name}'s energy use. Seat and steering-wheel heaters use ~50-100 W and feel warm faster.`,
        6,
      ),
    );
  }

  // ----- climate & maintenance -----
  if (!ev) {
    tips.push(
      tip(
        'free',
        4,
        'climate-ac-windows',
        'climate',
        'low',
        'Windows in town, A/C on the highway',
        `Above ~45-50 mph, open windows add drag that costs more than the A/C compressor; below that, windows are cheaper. A/C can cut mileage by 5-10% or more in heat, so use recirculate and a moderate setting.`,
        3,
      ),
    );
  }
  const rollShare = (1 - aeroShare(m, 45 * MS_PER_MPH)) * 100;
  tips.push(
    tip(
      'free',
      5,
      'maint-tires',
      'maintenance',
      'low',
      'Check tire pressure monthly',
      `Rolling resistance is about ${pct(rollShare)} of your ${name}'s road load at 45 mph, and under-inflation raises it. Inflate (cold) to the door-jamb placard pressure: roughly 0.6% better ${unit} on average, up to 3%, plus better grip and braking.`,
      1,
    ),
    tip(
      'free',
      3,
      'maint-weight',
      'maintenance',
      'low',
      'Carry less, especially on the roof',
      `Every extra 100 lb costs ~1% of your ${unit}, more in town. Clear out heavy cargo you don't need, and remove empty roof racks.`,
      1,
    ),
  );

  // ----- fun (legal) -----
  tips.push(
    tip(
      'fun',
      9,
      'fun-momentum',
      'fun',
      'high',
      'Drive for momentum',
      `The most satisfying quick drive is about keeping speed, not making it: look far ahead, brake once and early, roll through the bend and be back on the power smoothly from the apex. Your ${lb(m.massKg)} ${CLASS_WORD[v.vehicleClass]} ${m.massKg < 1500 ? 'rewards this beautifully' : 'feels far more composed when you drive it smoothly'}.`,
    ),
    tip(
      'fun',
      8,
      'fun-twisty-roads',
      'fun',
      'medium',
      c.style.preferences.preferTwistyRoads ? 'Twisty routes: on' : 'Choose the twisty route',
      c.style.preferences.preferTwistyRoads
        ? "Route planning will favor engaging roads. At moderate, legal speeds a winding back road is more fun than a fast straight one, and it often uses less fuel than the interstate."
        : 'Turn on "Prefer twisty roads" and route planning will favor engaging roads. At moderate, legal speeds a winding back road is more fun than a fast straight one, and it often uses less fuel than the interstate.',
    ),
    tip(
      'fun',
      7,
      'fun-smooth-exits',
      'fun',
      'medium',
      'Smooth, progressive corner exits',
      `Squeeze the throttle progressively from the apex, never stab it. ${
        v.drivetrain === 'fwd'
          ? 'In a front-driver, that avoids wheelspin and understeer.'
          : v.drivetrain === 'rwd'
            ? 'In a rear-driver, that keeps the rear settled and the car pointing where you look.'
            : 'With all-wheel drive, it lets the system put the power where it can use it.'
      } Smooth inputs are quicker, safer and cheaper.`,
    ),
  );
  if (ev) {
    tips.push(
      tip(
        'fun',
        8,
        'fun-instant-torque',
        'fun',
        'medium',
        'Enjoy the instant torque, in short bursts',
        `A brisk 30-50 mph pull to merge or pass is the fun part of ${electricNoun(v)} and costs little, because regen returns much of it when you slow down. Sustained high speed drains range, not quick pulls (0-45 mph in ~${secs(o.maxZeroTo45S)} s flat out).`,
      ),
    );
  } else if (!hybrid) {
    tips.push(
      tip(
        'fun',
        8,
        'fun-torque-band',
        'fun',
        'medium',
        'Use the meaty part of the rev range',
        `Your ${engineWord(v)} pulls hardest around ${torqueBand(v, c.redline, c.fmt)}. On a clear on-ramp or a corner exit, hold the gear into that band, then upshift. It's brisk, legal and over in seconds; just stop accelerating at the limit.`,
      ),
    );
  } else {
    tips.push(
      tip(
        'fun',
        6,
        'fun-hybrid-boost',
        'fun',
        'medium',
        'Use the electric boost',
        `Your hybrid's motor adds instant torque off the line. ${ifFeature(v, 'sport-mode', 'In Sport or Power mode, a brisk pull', 'A brisk pull (in Sport or Power mode, if your car has one)', 'A brisk pull')} to merge uses energy you recovered while braking, so it costs less than it feels.`,
      ),
    );
  }
  return tips;
}

function selectTips(all: TipCandidate[], t: number): CoachTip[] {
  const weight = (k: TipKind) => (k === 'eff' ? Math.pow(1 - t, 1.2) + 0.05 : k === 'fun' ? Math.pow(t, 1.2) + 0.02 : 0.75);
  // At fun-first levels, efficiency habits that cost fun drop out entirely.
  const pool = all.filter((x) => !(x.kind === 'eff' && t >= 0.65) && !(x.kind === 'fun' && t < 0.3));
  const scored = pool.map((x) => ({ x, score: x.base * weight(x.kind) })).sort((a, b) => b.score - a.score);
  let picked = scored.filter((s) => s.score >= 2.2);
  if (picked.length < 8) picked = scored.slice(0, 8);
  if (picked.length > 14) picked = picked.slice(0, 14);
  return picked.map(({ x }) => {
    const { id, category, title, body, impact, estSavingsPct } = x;
    return { id, category, title, body, impact, estSavingsPct };
  });
}

// ---------------------------------------------------------------------------
// Report text
// ---------------------------------------------------------------------------

function overviewText(c: Ctx): string {
  const { v, m, t, unit } = c;
  const { rpmRange, lb } = c.fmt;
  const name = nameplate(v);
  const parts: string[] = [];
  const p75 = speedPenaltyPct(m, 65, 75);

  // Powertrain: why this car behaves the way it does.
  switch (v.powertrain) {
    case 'electric': {
      const share65 = aeroShare(m, 65 * MS_PER_MPH) * 100;
      parts.push(
        `Your ${name} spends most of its energy pushing air at highway speed: about ${pct(share65)} of its road load at 65 mph is drag, which grows with the square of speed, so 75 mph costs ~${pct(p75)} more per mile than 65. In town it's the opposite: regen recovers much of every gentle stop, so smooth regen beats coasting then braking hard. Cold weather and cabin heat are the other big costs; precondition while plugged in.`,
      );
      break;
    }
    case 'hydrogen':
      parts.push(
        `Your ${name} is an electric car that makes its own power from hydrogen. Like an EV it recovers braking energy, and speed is the biggest cost: 75 mph uses ~${pct(p75)} more hydrogen per mile than 65. Hydrogen is expensive, so smooth driving pays off quickly.`,
      );
      break;
    case 'hybrid':
      parts.push(
        `Your ${name} saves fuel by shutting the engine off at low speed and recapturing braking energy. The two big levers are gentle throttle at low speed (so it stays in EV mode) and long, gentle braking (so the motor, not the brake pads, slows you).`,
      );
      break;
    case 'extended-range-ev': {
      const range = v.epa?.evRangeMi;
      parts.push(
        `Your ${name} always drives on its electric motors${range ? ` (${range} mi of battery range)` : ''}; once the battery runs low a small gas engine charges it, at ~${v.ratedCombinedMpg} MPG. Drive it like an EV: smooth pedal, gentle regen braking, and moderate highway speeds. Plugging in daily keeps the engine off, and charging before long climbs keeps full power on hand.`,
      );
      break;
    }
    case 'plugin-hybrid': {
      const range = v.epa?.evRangeMi;
      const e = v.epa?.electricMpge?.combined;
      parts.push(
        `On battery your ${name} is an EV${range ? ` (${range} mi rated${e ? `, ${e} MPGe` : ''})` : ''}; once the battery is used it drives like a hybrid at ~${v.ratedCombinedMpg} MPG. Plugging in daily matters more than any driving technique, and the hybrid habits below cover the rest.`,
      );
      break;
    }
    default: {
      const eng = engineWord(v);
      const band = v.efficientRpm ? rpmRange(v.efficientRpm.min, v.efficientRpm.max) : 'low rpm';
      if (v.fuel.kind === 'diesel') {
        parts.push(
          `Your ${eng} is happiest working hard at low rpm (${band}), where diesels are remarkably efficient. Shift early, use its torque, and avoid idling: diesels waste little at part load but nothing at all when switched off.`,
        );
      } else if (v.forcedInduction) {
        parts.push(
          `Your ${eng} is efficient off boost at low rpm (${band}) and thirsty on boost. Boost is fine when you want the power; the EPA numbers assume you mostly stay out of it.`,
        );
      } else {
        parts.push(
          `Your ${eng} is most efficient when it works moderately hard at low rpm (${band}). It wastes fuel idling, revving high, and whenever you brake away speed you paid for.`,
        );
      }
    }
  }

  // Transmission.
  if (!isElectric(v)) {
    if (v.transmission === 'manual') {
      parts.push(
        `With the ${v.gears ? `${v.gears}-speed ` : ''}manual you control rpm directly: shift up early, skip gears on gentle acceleration, and coast in gear so the fuel cut-off works for you.`,
      );
    } else if (v.transmission === 'cvt' && !isHybrid(v)) {
      parts.push('The CVT holds whatever rpm your right foot asks for: light, steady pressure keeps it low; quick stabs make it flare.');
    } else if (v.transmission === 'dct') {
      parts.push(`The ${v.gears ? `${v.gears}-speed ` : ''}dual-clutch shifts quickly; ease the pedal slightly and it grabs a tall gear almost at once.`);
    } else if (v.transmission === 'automatic') {
      parts.push(
        `The ${v.gears ? `${v.gears}-speed ` : ''}automatic upshifts early if you ease the pedal a little once moving${v.gears && v.gears >= 8 ? '; with that many gears it can keep the engine near idle speed at a cruise' : ''}.`,
      );
    }
  }

  // Body & equipment.
  if (bigBody(v) && !isElectric(v)) {
    parts.push(
      `As a ${CLASS_WORD[v.vehicleClass]} it's tall and heavy (~${lb(m.massKg)}), so speed (drag) and stops (momentum) are your biggest costs: 75 mph uses ~${pct(p75)} more ${fuelWord(v)} than 65.`,
    );
  } else if (v.vehicleClass === 'sports') {
    parts.push(`It's built to be enjoyed, and the good news is that smooth, momentum-carrying driving is both the most fun and the most efficient way to drive it.`);
  }
  if (v.epa?.cylinderDeactivation) parts.push('At light, steady throttle it runs on half its cylinders, which rewards a calm right foot.');
  if (v.startStop && isEngineOnly(v)) parts.push('Auto start-stop already cuts idling at lights; leave it on.');

  // Style emphasis.
  const level = levelById(c.style.levelId);
  if (t < 0.15) {
    parts.push(
      `At ${level.name} you're squeezing out every ${unit === 'MPGe' ? 'mile of range' : 'mile per gallon'}: anticipate everything, launch patiently, and coast whenever you can.`,
    );
  } else if (t < 0.4) {
    parts.push(`At ${level.name} you keep the habits that save the most and drop the ones that make driving tedious.`);
  } else if (t < 0.65) {
    parts.push(`At ${level.name} you drive briskly and smoothly; the savings come from anticipation and smart speeds rather than slow launches.`);
  } else if (t < 0.9) {
    parts.push(
      isElectric(v)
        ? `At ${level.name} you enjoy the drive: brisk pulls, better roads, and momentum carried through bends, while still wasting nothing on late braking or straight-line speed. Everything stays within posted limits.`
        : `At ${level.name} you enjoy the drive: brisk pulls into the engine's strong range, better roads, and momentum carried through bends, while still wasting nothing on idling, late braking or straight-line speed. Everything stays within posted limits.`,
    );
  } else {
    parts.push(
      `At ${level.name} we put enjoyment first: brisk, legal acceleration, carrying momentum through bends, and engaging roads. Efficiency stays only where it costs no fun, and every suggestion stays within posted limits.`,
    );
  }
  return parts.join(' ');
}

function accelerationGuideText(c: Ctx): string {
  const { v, t, o } = c;
  const { rpmText, secs } = c.fmt;
  const thr = c.fmt.pedal(Math.round(clamp(o.throttleFraction, 0.1, 1) * 20) * 5);
  const name = nameplate(v);
  const time = `${secs(o.zeroTo45S)} s to 45 mph`;
  const cap = `(it can do it in ~${secs(o.maxZeroTo45S)} s flat out)`;

  if (isElectric(v)) {
    if (t < 0.4) {
      return `Press smoothly to about ${thr} pedal for roughly ${time} ${cap}. Acceleration costs ${electricNoun(v)} little because regen returns much of it, but gentle launches avoid the hard braking that usually follows. Let off early and let regen do the slowing.`;
    }
    return `Use about ${thr} pedal for ~${time} ${cap}. Short, brisk pulls are cheap in ${electricNoun(v)}; just ease off at the limit and let regen handle the slowing.`;
  }
  if (isHybrid(v)) {
    const evMph = Math.round(c.m.evCruiseKmh / 1.609);
    if (t < 0.4) {
      return `From a stop, press gently (~${thr} pedal) so the motor does the work until ~${evMph} mph, about ${time}${t < 0.15 ? ' where traffic allows, without holding anyone up' : ''}. Then accelerate moderately to your speed and ease off so the engine can shut down.`;
    }
    return `Press to about ${thr} pedal for ~${time} ${cap}; the motor fills in low-speed torque, so the engine can stay near ${rpmText(o.shiftRpm ?? 2500)}. Ease off once at speed so it can switch back to electric.`;
  }

  // Engine cars.
  const shift = o.shiftRpm ?? 2500;
  const manual = v.transmission === 'manual';
  const shiftText = manual ? `upshift at ~${rpmText(shift)}` : `let the ${describeTransmission(v.transmission, v.gears)} shift by ~${rpmText(shift)}`;
  if (t < 0.4) {
    const turbo = v.forcedInduction && v.fuel.kind !== 'diesel' ? ' This keeps the turbo off boost.' : '';
    return `Accelerate at about ${thr} pedal, reaching 45 mph in ~${secs(o.zeroTo45S)} s ${cap}, and ${shiftText}. That's not the gentlest possible launch on purpose: engines are most efficient at moderate load and low rpm, so a smooth, purposeful launch and an early upshift beats creeping away in a low gear.${turbo}`;
  }
  if (t < 0.65) {
    return `Use about ${thr} pedal for ~${time} ${cap} and ${shiftText}. Brisk enough to lead traffic, smooth enough that passengers don't notice the shifts.`;
  }
  return `On a clear road, use about ${thr} pedal for ~${time} ${cap} and ${manual ? `hold each gear to ~${rpmText(shift)}` : `let it hold gears to ~${rpmText(shift)} (${ifFeature(v, 'sport-mode', 'Sport mode helps', 'Sport mode helps, if your car has it', 'a firm, steady pedal keeps it there')})`}, where your ${name} pulls hardest. Save full pulls for on-ramps and corner exits, and stop accelerating at the limit.`;
}

/** The acceleration guide as figures: what the page shows as three numbers and a rev band. */
export interface LaunchGuide {
  /** "20-30%" of the pedal. */
  pedal: string;
  /** "12-15" seconds to 45 mph. */
  seconds: string;
  /** Engine cars whose rev range is known well enough to draw. */
  revs?: {
    /** A CVT has no gears to change: `shift` is where it should hold the engine. */
    stepless: boolean;
    shiftText: string;
    shift: { lo: number; hi: number };
    thrifty: { lo: number; hi: number };
    strong?: { lo: number; hi: number };
    redline: number;
  };
}

export function launchGuide(vehicle: VehicleProfile, exhilaration: number, prices: Prices = COACH_DEFAULT_PRICES): LaunchGuide {
  const o = evaluateStyle(vehicle, modelOf(vehicle), { exhilaration: clamp(Math.round(exhilaration), 0, 100) }, prices);
  const conf = vehicleConfidence(vehicle);
  const fmt = fmtFor(conf);
  const out: LaunchGuide = { pedal: fmt.pedal(Math.round(clamp(o.throttleFraction, 0.1, 1) * 20) * 5), seconds: fmt.secs(o.zeroTo45S) };
  const redline = carTraits(vehicle).redlineRpm;
  const eff = vehicle.efficientRpm;
  // A class-average car gets advice in words, not a rev range drawn from averages.
  if (conf.tier >= 1 && isEngineOnly(vehicle) && redline && eff && o.shiftRpm) {
    const r = approxRange(o.shiftRpm, conf, 100, 300) ?? { lo: o.shiftRpm - 150, hi: o.shiftRpm + 150 };
    out.revs = {
      stepless: vehicle.transmission === 'cvt',
      shiftText: fmt.rpmText(o.shiftRpm).replace(/ rpm$/, ''),
      shift: { lo: r.lo, hi: Math.min(redline, r.hi) },
      thrifty: { lo: eff.min, hi: eff.max },
      // The band spirited launches hold gears into (styleModel); diesels pull low, inside their thrifty band.
      strong: vehicle.fuel.kind === 'diesel' ? undefined : { lo: redline * 0.5, hi: redline * 0.92 },
      redline,
    };
  }
  return out;
}

/** One sentence on what this style trades away. */
function tradeoffText(c: Ctx, rows: LevelComparison[]): string {
  const { secs } = c.fmt;
  const { t, unit } = c;
  const est = estimateStyle(c.v, c.style.exhilaration, c.prices);
  const hyper = rows[0];
  const fun = rows[rows.length - 1];
  const usd = (x: number) => `$${Math.max(0, x).toFixed(2)}`;
  const conf = vehicleConfidence(c.v);
  const launch =
    Math.abs(est.zeroTo45S - hyper.zeroTo45S) < 0.5
      ? 'with the same fuel-optimal launches'
      : `for 0-45 mph in ${secs(est.zeroTo45S)} s instead of ${secs(hyper.zeroTo45S)} s`;
  if (t < 0.05) {
    return `Lowest cost (${costBand(est.costPer100Mi, conf)} per 100 mi, ~${bandText(est.expectedMpg.combined, conf)} ${unit}) in exchange for patient launches (${secs(est.zeroTo45S)} s to 45 mph) and early, long coasts; Exhilarating would cost ~${usd(fun.costPer100Mi - est.costPer100Mi)} more per 100 mi.`;
  }
  if (t > 0.95) {
    return `The most fun this car offers legally, for ~${usd(est.costPer100Mi - hyper.costPer100Mi)} more per 100 mi than Hypermiler (${est.expectedMpg.combined} vs ${hyper.expectedMpg.combined} ${unit}), with 0-45 mph in ${secs(est.zeroTo45S)} s instead of ${secs(hyper.zeroTo45S)} s.`;
  }
  return `Compared with Hypermiler you spend ~${usd(est.costPer100Mi - hyper.costPer100Mi)} more per 100 mi (${est.expectedMpg.combined} vs ${hyper.expectedMpg.combined} ${unit}) ${launch}; going full Exhilarating would add another ~${usd(fun.costPer100Mi - est.costPer100Mi)}.`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function buildCoachReport(
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices = COACH_DEFAULT_PRICES,
  /** compareLevels(vehicle, prices) when the caller already has it (it does not depend on the style). */
  levelRows?: LevelComparison[],
): CoachReport {
  const synced = withExhilaration(style, style.exhilaration);
  const m = modelOf(vehicle);
  const t = clamp(synced.exhilaration / 100, 0, 1);
  const o = evaluateStyle(vehicle, m, synced, prices);
  const hyper = evaluateStyle(vehicle, m, { exhilaration: 0 }, prices);
  const unit = FUELS[vehicle.fuel.kind].rating;
  const traits = carTraits(vehicle);
  const conf = vehicleConfidence(vehicle);
  const c: Ctx = { v: vehicle, m, style: synced, t, o, hyper, unit, redline: traits.redlineRpm, prices, fmt: fmtFor(conf) };
  const rows = levelRows ?? compareLevels(vehicle, prices);
  const level = levelById(synced.levelId);

  const combined = Math.round(o.expectedMpg.combined);
  const vsEpa = combined - vehicle.ratedCombinedMpg;
  const band = fuelBand(o.expectedMpg.combined, conf);
  // Tiers 0-1: a band, and "EPA" only when the rating really is EPA's.
  const ratedBy = ratingWord(vehicle);
  const headline = band
    ? `${level.name} driving in your ${shortName(vehicle)}: about ${bandText(combined, conf)} ${unit} combined${
        conf.tier === 0 ? ' (estimated)' : ` (${ratedBy} ${vehicle.ratedCombinedMpg})`
      }`
    : `${level.name} driving in your ${shortName(vehicle)}: about ${combined} ${unit} combined${
        vsEpa === 0 ? `, right on its ${ratedBy === 'EPA' ? 'EPA ' : ''}rating` : ` (${ratedBy} ${vehicle.ratedCombinedMpg})`
      }`;
  const tidy = conf.numbers === 'exact' ? (x: string) => x : tidyRanges;

  return {
    vehicleId: vehicle.id,
    style: synced,
    headline,
    overview: tidy(overviewText(c)),
    accelerationGuide: tidy(accelerationGuideText(c)),
    targetCruiseMph: o.highwayCruiseMph,
    expectedMpg: {
      city: Math.round(o.expectedMpg.city),
      highway: Math.round(o.expectedMpg.highway),
      combined,
    },
    tradeoff: tidy(tradeoffText(c, rows)),
    tips: selectTips(candidateTips(c), t).map((tp) => (conf.numbers === 'exact' ? tp : { ...tp, body: tidy(tp.body) })),
    tier: conf.tier,
    confidenceLabel: conf.label,
  };
}

/** Highway limit the cruise band assumes (shown in the UI). */
export const CRUISE_BAND_LIMIT_MPH = TYPICAL_HIGHWAY_LIMIT_MPH;
