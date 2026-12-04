/**
 * The explainable part of the spirited-drive fit model: how well one drive's roads suit one car. Each factor is a
 * signed number of points with a plain-English sentence, so the same data feeds the score and the "reasons".
 * Pure; no physics (fuel and time come from the shared route engine in personalize.ts).
 */
import { metersToFeet, metersToMiles } from '../../shared/units';
import type { SpiritedDrive } from '../../shared/types';
import { formatInt, withArticle, type CarTraits } from './carTraits';

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** 'fun' factors are scaled by how much the style cares about fun; 'practical' ones always apply in full. */
export interface Factor {
  key: string;
  kind: 'fun' | 'practical';
  /** Signed points (before the style blend for 'fun'). */
  points: number;
  text: string;
}

/** Objective numbers derived from a drive's RoadCharacter, normalized to 0..1 where useful. */
export interface RoadMetrics {
  lengthKm: number;
  lengthMi: number;
  /** Tight corners per km, as a fraction of "relentless" (1.2/km). */
  tightN: number;
  /** Flowing-bend share (sweepers on the 35-55 mph band). */
  sweepN: number;
  climbPerKm: number;
  climbN: number;
  gradeN: number;
  /** 0..1 how serious the descent is (drop and steepness). */
  descentSeverity: number;
  /** A descent worth a note: a descent highlight or noticeable severity. */
  hasDescent: boolean;
  /** A long steep descent: the brake-heat caution for heavy cars. */
  steepDescent: boolean;
  gradePct: number;
  hairpins: boolean;
  motorway: number;
  urban: number;
  stopsN: number;
  expectedStops: number;
  unpaved: number;
}

export function roadMetrics(drive: SpiritedDrive): RoadMetrics {
  const c = drive.character;
  const lengthM = drive.route.lengthM > 0 ? drive.route.lengthM : 10_000;
  const lengthKm = lengthM / 1000;
  const tightPerKm = c.tightCornerShare * c.cornersPerKm;
  const climbPerKm = c.elevationKnown ? c.elevationGainM / lengthKm : 0;
  const hasDescentHighlight = drive.highlights.some((h) => h.kind === 'descent');
  const descentSeverity = c.elevationKnown ? clamp01(c.elevationRangeM / 600) * clamp01(c.maxGradePct / 9) : 0;
  return {
    lengthKm,
    lengthMi: metersToMiles(lengthM),
    tightN: clamp01(tightPerKm / 1.2),
    sweepN: clamp01(c.sweeperShare * c.flowBandShare),
    climbPerKm,
    climbN: clamp01(climbPerKm / 20),
    gradeN: clamp01(c.maxGradePct / 8),
    descentSeverity,
    hasDescent: hasDescentHighlight || descentSeverity >= 0.15,
    steepDescent: hasDescentHighlight || descentSeverity >= 0.4,
    gradePct: c.maxGradePct,
    hairpins: tightPerKm >= 0.5,
    motorway: clamp01(c.motorwayShare),
    urban: clamp01(c.urbanShare),
    stopsN: clamp01(c.stopsPer10Km / 4),
    expectedStops: (c.stopsPer10Km * lengthKm) / 10,
    unpaved: clamp01(c.unpavedShare),
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** All factors with a non-trivial effect, in no particular order. */
export function roadFactors(drive: SpiritedDrive, m: RoadMetrics, car: CarTraits): Factor[] {
  const c = drive.character;
  const out: Factor[] = [];
  const add = (key: string, kind: Factor['kind'], points: number, text: string) => {
    if (Math.abs(points) >= 0.05) out.push({ key, kind, points, text });
  };

  // Tight corners: reward agile cars, penalize big ones.
  const cornerPts = m.tightN * (car.agility - 0.5) * 2 * 14;
  if (m.tightN >= 0.15) {
    add(
      'corners',
      'fun',
      cornerPts,
      cornerPts >= 0
        ? `At about ${formatInt(car.massLbRounded)} lb with ${formatInt(car.hp)} hp (${car.hpPer1000Lb} hp per 1,000 lb), your ${car.displayName} is nimble enough to enjoy the many tight corners.`
        : `Weighing about ${formatInt(car.massLbRounded)} lb with a big ${car.classLabel} body, ${withArticle(car.model)} is a handful through this many tight corners.`,
    );
  }

  // Sweepers suit nearly every car; low-power cars especially like momentum roads.
  if (m.sweepN >= 0.2) {
    const lowPower = car.powerClass === 'low';
    add(
      'flow',
      'fun',
      m.sweepN * (4 + (lowPower ? 5 : 0)),
      lowPower
        ? `A flowing road rewards momentum, which is where a modest ${car.hpPer1000Lb} hp per 1,000 lb ${car.model} shines.`
        : `Wide, flowing bends (${pct(c.sweeperShare)} sweepers) suit almost any car, including your ${car.model}.`,
    );
  }

  // Climbs: power helps, a lack of it hurts on long steep grades.
  if (m.climbN >= 0.2) {
    const climbFt = formatInt(metersToFeet(c.elevationGainM));
    if (car.powerClass === 'high') {
      add(
        'climb',
        'fun',
        5 * m.climbN,
        `Strong power-to-weight (${car.hpPer1000Lb} hp per 1,000 lb) makes the ${climbFt} ft of climbing easy work.`,
      );
    } else if (car.powerClass === 'low') {
      add(
        'climb',
        'fun',
        -8 * m.climbN * m.gradeN,
        `Modest power-to-weight (${car.hpPer1000Lb} hp per 1,000 lb) means the ${climbFt} ft of climbing, up to ${Math.round(m.gradePct)}%, will feel slow.`,
      );
    }
  }

  // Long, steep descents: brake heat in heavy cars, free energy back in regen cars.
  if (m.hasDescent) {
    if (car.heavy && !car.regen) {
      add(
        'descent',
        'practical',
        -8 * m.descentSeverity,
        `At about ${formatInt(car.massLbRounded)} lb, the long descent (up to ${Math.round(m.gradePct)}%) puts a lot of heat into the brakes.`,
      );
    } else if (car.regen) {
      add(
        'regen',
        'practical',
        3 * m.descentSeverity,
        `Regenerative braking in your ${car.model} recovers energy on the long descent and saves the brakes.`,
      );
    }
  }

  // Roads that are not "driving roads": motorway, towns and stop-and-go.
  if (m.motorway >= 0.1) {
    add('motorway', 'fun', -10 * m.motorway, `Mostly motorway (${pct(m.motorway)}): easy miles, but little to enjoy.`);
  }
  const townPts = -(6 * m.urban + 4 * m.stopsN);
  if (m.urban >= 0.3 || m.stopsN >= 0.5) {
    add(
      'town',
      'fun',
      townPts,
      `Around ${Math.max(1, Math.round(m.expectedStops))} expected stops and ${pct(m.urban)} town streets keep it from flowing.`,
    );
  }

  // Unpaved: never good for a road car; mild for a capable 4x4.
  if (m.unpaved > 0) {
    add(
      'unpaved',
      'practical',
      car.offRoadCapable ? -4 * m.unpaved : -40 * m.unpaved,
      car.offRoadCapable
        ? `${pct(m.unpaved)} of the route is unpaved, which ${withArticle(`${car.drivetrain === '4wd' ? '4WD' : 'AWD'} ${car.classLabel}`)} can handle.`
        : `${pct(m.unpaved)} of the route is unpaved, which is not ideal for ${withArticle(`${car.drivetrain.toUpperCase()} ${car.classLabel}`)} like your ${car.model}.`,
    );
  }

  // EV range.
  if (car.evRangeMi) {
    const ratio = m.lengthMi / car.evRangeMi;
    if (ratio > 0.7) {
      const pts = ratio > 0.9 ? -(25 + Math.min(15, (ratio - 0.9) * 50)) : -(10 + (15 * (ratio - 0.7)) / 0.2);
      add(
        'range',
        'practical',
        pts,
        `At ${Math.round(m.lengthMi)} mi, this drive is ${pct(ratio)} of your ${car.model}'s ${Math.round(car.evRangeMi)} mi EPA range, which leaves little margin.`,
      );
    }
  }
  return out;
}

/** Sum of factor points split into style-scaled fun points and unscaled practical points. */
export function sumFactors(factors: readonly Factor[]): { fun: number; practical: number } {
  let fun = 0;
  let practical = 0;
  for (const f of factors) {
    if (f.kind === 'fun') fun += f.points;
    else practical += f.points;
  }
  return { fun, practical };
}

/** Gentle ceiling so a perfect match approaches but rarely pins at 100, and ranking stays monotonic. */
export function softCap(x: number): number {
  if (x <= 85) return Math.max(0, x);
  return 85 + 15 * Math.tanh((x - 85) / 15);
}
