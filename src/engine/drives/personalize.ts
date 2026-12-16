/**
 * Personalizes discovered spirited drives for one car and style (WORKSTREAM D, engine). Pure and synchronous; the
 * UI re-runs it whenever the car, style or prices change (no refetch).
 *
 * Fit model (all explainable, see fitModel.ts):
 *   fit = softCap( funW * (funScore + sum(fun factors)) + energyW * energyScore + sum(practical factors) )
 * - funScore is the objective, vehicle-independent road score from the server.
 * - fun factors adjust it for this car: tight corners vs agility, sweepers vs power (momentum), climbs vs power,
 *   motorway / town driving. They matter in proportion to how much the style cares about fun.
 * - practical factors always apply in full: heavy-vehicle descents, unpaved road, EV range.
 * - energyScore compares the drive's economy (from the shared route engine) with the car's rating and with the other
 *   drives. funW / energyW come from styleToWeights (fuel vs fun), so low exhilaration weighs energy more.
 */
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import { styleToWeights } from '../../shared/style';
import type { DriveFit, DrivingStyle, FuelEstimate, Prices, SignalSettings, SpiritedDrive, VehicleProfile } from '../../shared/types';
import { driveEnergyKey, estimateDriveEnergy } from './energy';
import { bandText } from '../vehicleData/confidence';
import { fuelSummaryBandText } from './fuelBandText';
import { carTraits, weightedModel, withArticle, type CarTraits } from './carTraits';
import { driveKey } from '../../shared/myDrive';
import { tasteFactor, type TasteModel } from './taste';
import { preferenceFactors, type RankingPreferences } from './preferences';
import { buildCautions, buildTips } from './driveTips';
import { roadFactors, roadMetrics, softCap, sumFactors, type Factor, type RoadMetrics } from './fitModel';

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const pct = (x: number) => `${Math.round(x * 100)}%`;

interface Evaluated {
  drive: SpiritedDrive;
  index: number;
  metrics: RoadMetrics;
  factors: Factor[];
  /** The "Your taste" factor (also in factors), shown on its own on the card. */
  tasteF?: Factor;
  fuel: FuelEstimate;
  timeS: number;
  energyScore: number;
  fit: number;
}

function fuelText(fuel: FuelEstimate, car: CarTraits): string {
  return fuelSummaryBandText(fuel, car.confidence);
}

function mpgText(fuel: FuelEstimate, car: CarTraits): string {
  return `${bandText(fuel.mpg, car.confidence)} ${car.isEv ? 'MPGe' : 'MPG'}`;
}

type RoadKind = 'technical' | 'flowing' | 'open' | 'mixed';

function roadKind(m: RoadMetrics): RoadKind {
  if (m.tightN >= 0.5) return 'technical';
  if (m.motorway >= 0.5) return 'open';
  if (m.sweepN >= 0.4) return 'flowing';
  return 'mixed';
}

function makeVerdict(
  e: Evaluated,
  car: CarTraits,
  best: Evaluated,
): string {
  const m = e.metrics;
  const model = car.model;
  if (car.evRangeMi && m.lengthMi / car.evRangeMi > 0.9) {
    return `Too long for one charge in your ${model}: charge fully first, or pick a shorter drive.`;
  }
  if (m.unpaved >= 0.15 && !car.offRoadCapable) {
    return `Includes a good stretch of unpaved road, which is not ideal for ${withArticle(model)}.`;
  }
  switch (roadKind(m)) {
    case 'technical':
      if (car.lowAgility) {
        const lead = m.climbN >= 0.4 ? 'Big climbs and hairpins are' : 'Tight bends and hairpins are';
        const alt =
          best.drive.id !== e.drive.id && best.fit - e.fit >= 5 ? `; the ${best.drive.name} suits it better` : '';
        return `${lead} a handful in ${weightedModel(car)}${alt}.`;
      }
      if (car.agility >= 0.6) return `Tight and technical: right in your ${model}'s wheelhouse.`;
      return `Tight and twisty: a rewarding challenge for your ${model} if you keep it smooth.`;
    case 'flowing':
      if (car.powerClass === 'low') return `Flowing sweepers reward momentum: just the kind of road ${withArticle(model)} shines on.`;
      if (car.lowAgility) return `Flowing, open bends: relaxed and enjoyable even in a big vehicle like your ${model}.`;
      return `Flowing, open bends: a great match for your ${model}.`;
    case 'open':
      return `Mostly open highway: easy miles in your ${model}, but not much of a driving road.`;
    default:
      return `A mix of road types: comfortable in your ${model}, with some good stretches.`;
  }
}

/** Fallback sentences when fewer than two factors stand out. */
function fallbackReasons(e: Evaluated, car: CarTraits): string[] {
  const c = e.drive.character;
  return [
    `About ${(c.cornersPerKm * 1.609).toFixed(1)} corners per mile, ${pct(c.tightCornerShare)} of them tight and ${pct(c.sweeperShare)} flowing sweepers.`,
    `Your ${car.displayName}: about ${car.hpText} and ${car.weightText} (${car.hpPer1000LbText} hp per 1,000 lb), ${car.drivetrain.toUpperCase()}, ${car.transmission === 'single-speed' ? 'single-speed' : car.transmission}.`,
  ];
}

function makeReasons(e: Evaluated, car: CarTraits, funW: number, energyW: number, maxMpg: number): string[] {
  // The taste factor has its own line on the card (DriveFit.taste), so it is not repeated here.
  const shown: Array<{ pts: number; text: string }> = e.factors.filter((f) => f.key !== 'taste').map((f) => ({
    pts: f.kind === 'fun' ? f.points * funW : f.points,
    text: f.text,
  }));
  const energyPts = energyW * (e.energyScore - 70);
  if (Math.abs(energyPts) >= 1) {
    const best = e.fuel.mpg >= maxMpg - 1e-9;
    const text = best
      ? `The most economical of these drives for your ${car.model}: about ${mpgText(e.fuel, car)} (${fuelText(e.fuel, car)}).`
      : !(e.fuel.mpg > 0)
        ? `Its energy use could not be estimated for your ${car.model}.`
        : `Uses about ${Math.round((maxMpg / e.fuel.mpg - 1) * 100)}% more energy per mile than the most economical option (about ${mpgText(e.fuel, car)}, ${fuelText(e.fuel, car)}).`;
    shown.push({ pts: energyPts, text });
  }
  shown.sort((a, b) => Math.abs(b.pts) - Math.abs(a.pts));
  const reasons = shown.filter((s) => Math.abs(s.pts) >= 1).slice(0, 4).map((s) => s.text);
  for (const fb of fallbackReasons(e, car)) {
    if (reasons.length >= 2) break;
    reasons.push(fb);
  }
  return reasons;
}

/** Returns one DriveFit per drive, sorted best fit first (rank 1 first). */
export function personalizeDrives(
  drives: readonly SpiritedDrive[],
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices,
  signals: SignalSettings = DEFAULT_SIGNAL_SETTINGS,
  /** Only the ranking preferences are read (a full DrivePreferences works too). */
  prefs?: RankingPreferences,
  /** The driver's taste learned from their ratings (Spirited drives V2); undefined = no ratings or learning off. */
  taste?: TasteModel,
): DriveFit[] {
  if (drives.length === 0) return [];
  const car = carTraits(vehicle);
  const w = styleToWeights(style);
  const funW = w.fun / (w.fun + w.fuel);
  const energyW = 1 - funW;

  const energyKey = driveEnergyKey(vehicle, style, prices, signals);
  const rows = drives.map((drive, index) => {
    const metrics = roadMetrics(drive);
    const { fuel, timeS } = estimateDriveEnergy(drive.route, vehicle, style, prices, signals, energyKey);
    const tasteF = tasteFactor(drive, taste, taste ? driveKey(drive) : undefined);
    const factors = [...roadFactors(drive, metrics, car), ...(prefs ? preferenceFactors(drive, metrics, prefs) : []), ...(tasteF ? [tasteF] : [])];
    return { drive, index, metrics, factors, tasteF, fuel, timeS };
  });

  // Economy: half against the car's own rating, half against the best of these drives.
  const mpgs = rows.map((r) => (Number.isFinite(r.fuel.mpg) && r.fuel.mpg > 0 ? r.fuel.mpg : 0));
  const maxMpg = Math.max(...mpgs, 1e-6);
  const rated = vehicle.ratedCombinedMpg;

  const evaluated: Evaluated[] = rows.map((r, i) => {
    const mpg = mpgs[i];
    const rel = (100 * mpg) / maxMpg;
    const abs = rated > 0 ? clamp((100 * (mpg / rated - 0.4)) / 0.8, 0, 100) : rel;
    const energyScore = 0.5 * rel + 0.5 * abs;
    const sums = sumFactors(r.factors);
    const blended =
      funW * (r.drive.character.funScore + sums.fun) + energyW * energyScore + sums.practical;
    return { ...r, energyScore, fit: Math.round(clamp(softCap(blended), 0, 100)) };
  });

  const sorted = [...evaluated].sort(
    (a, b) => b.fit - a.fit || b.drive.character.funScore - a.drive.character.funScore || a.index - b.index,
  );
  const best = sorted[0];

  return sorted.map((e, i) => ({
    driveId: e.drive.id,
    fitScore: e.fit,
    rank: i + 1,
    verdict: makeVerdict(e, car, best),
    reasons: makeReasons(e, car, funW, energyW, maxMpg),
    tips: buildTips(e.drive, e.metrics, car, style),
    cautions: buildCautions(e.drive, e.metrics, car),
    fuel: e.fuel,
    timeS: e.timeS,
    ...(e.tasteF ? { taste: { points: Math.round(e.tasteF.points * 10) / 10, text: e.tasteF.text } } : {}),
  }));
}
