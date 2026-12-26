/**
 * WORKSTREAM C: ranks candidate routes for the user's car and style.
 *
 * Per candidate: fuel (from the drive-plan estimate for this car & style),
 * time (provider time incl. traffic, adjusted for the style's speeds), a
 * 0-100 funScore (curvature, elevation change, share of 35-55 mph rural road,
 * few stops/jams) and a 0-100 efficiencyScore relative to the other
 * candidates. The total is the styleToWeights()-weighted sum of normalized
 * scores, minus penalties for exceeding the user's extra-time allowance and
 * for highways/tolls they asked to avoid.
 */
import { styleToWeights } from '../shared/style';
import { DEFAULT_SIGNAL_SETTINGS, sanitizeSignalSettings } from '../shared/signals';
import type { DrivingStyle, FuelEstimate, Prices, RouteCandidate, ScoredRoute, SignalSettings, VehicleProfile } from '../shared/types';
import { formatDuration, metersToFeet, metersToMiles, msToMph } from '../shared/units';
import { siteExpectation } from './cues/controls';
import { displayQuantity, fuelEstimate, isElectric } from './cues/estimate';
import { unknownControlSpans, validControls, type UnknownSpan } from './cues/features';
import { kindAt, type RouteGrid } from './cues/sampling';
import { getPhysicsModel, stoppedFuel } from './physics';
import { placeFromDescription } from './cues/text';
import { fuelBand, rangeText, vehicleConfidence } from './vehicleData/confidence';
import { analyzeRoute, type RouteAnalysis } from './routePlan';

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export interface FunBreakdown {
  score: number;
  /** Total heading change per km, degrees. */
  turningDegPerKm: number;
  twistyM: number;
  /** Total climb + descent, m. */
  elevationChangeM: number;
  /** Share of distance on 35-55 mph non-motorway road (rural weighted 1, town 0.35). */
  roadShare: number;
  stopsPer10Km: number;
  delayFraction: number;
}

/** How engaging a route is to drive, 0-100. Independent of vehicle and style. */
export function funBreakdown(a: RouteAnalysis): FunBreakdown {
  const { grid, hills, twisty, stops } = a.features;
  const km = Math.max(0.2, grid.lengthM / 1000);
  let turning = 0;
  let roadM = 0;
  for (let i = 0; i < grid.n - 1; i++) {
    const ds = grid.dist[i + 1] - grid.dist[i];
    turning += grid.curvature[i] * ds;
    const mph = msToMph(grid.limit[i]);
    const kind = kindAt(grid, i);
    if (mph >= 34 && mph <= 56 && kind !== 'motorway' && !grid.tunnel[i]) roadM += ds * (grid.unpaved[i] ? 0.2 : kind === 'rural' ? 1 : 0.35);
  }
  const turningDegPerKm = ((turning * 180) / Math.PI) / km;
  const twistyM = twisty.reduce((s, t) => s + (t.endM - t.startM), 0);
  let elevationChangeM = hills.reduce((s, h) => s + Math.abs(h.deltaM), 0);
  if (elevationChangeM === 0 && grid.hasElevation) {
    for (let i = 1; i < grid.n; i++) {
      const d = grid.elev[i] - grid.elev[i - 1];
      if (Number.isFinite(d)) elevationChangeM += Math.abs(d);
    }
    elevationChangeM *= 0.5; // unsmoothed noise
  }
  const roadShare = roadM / grid.lengthM;
  const stopsPer10Km = ((stops.filter((s) => !s.arrival).length + a.probExpectedStops) / km) * 10;
  const route = a.route;
  const delayS = Number.isFinite(route.trafficDelayS) ? route.trafficDelayS : 0;
  const delayFraction = route.travelTimeS > 0 ? delayS / route.travelTimeS : 0;

  const curv = 1 - Math.exp(-turningDegPerKm / 150);
  const tw = clamp01(twistyM / grid.lengthM);
  const elev = 1 - Math.exp(-elevationChangeM / km / 25);
  const flow = 1 - 0.5 * clamp01(stopsPer10Km / 8) - 0.5 * clamp01(delayFraction * 3);
  const score = 100 * clamp01(0.3 * curv + 0.13 * tw + 0.22 * elev + 0.23 * clamp01(roadShare) + 0.12 * flow);
  return {
    score: Math.round(score),
    turningDegPerKm,
    twistyM,
    elevationChangeM,
    roadShare,
    stopsPer10Km,
    delayFraction,
  };
}

interface Row {
  route: RouteCandidate;
  analysis: RouteAnalysis;
  fuel: FuelEstimate;
  qty: number;
  timeS: number;
  fun: FunBreakdown;
  motorwayShare: number;
  tollShare: number;
  /** Control costs were estimated from sibling routes (this route's lookup failed). */
  imputed: boolean;
}

/** Road buckets for control density: towns vs open road. Motorways have no at-grade controls. */
type DensityBucket = 'urban' | 'rural';
const bucketAt = (grid: RouteGrid, i: number): DensityBucket | undefined => {
  const k = kindAt(grid, i);
  if (k === 'motorway') return undefined;
  return k === 'urban' && !grid.unpaved[i] ? 'urban' : 'rural';
};

/** Meters of [a, b] inside `spans`. */
function overlapM(a: number, b: number, spans: readonly UnknownSpan[]): number {
  let m = 0;
  for (const s of spans) m += Math.max(0, Math.min(b, s.endM) - Math.max(a, s.startM));
  return m;
}

/** Road km by bucket: the whole route, or only its part inside / outside `spans` (the unknown-controls stretches). */
function bucketKm(grid: RouteGrid, spans: readonly UnknownSpan[] = [], part: 'all' | 'inside' | 'outside' = 'all'): Record<DensityBucket, number> {
  const km = { urban: 0, rural: 0 };
  for (let i = 0; i < grid.n - 1; i++) {
    const b = bucketAt(grid, i);
    if (!b) continue;
    const segM = grid.dist[i + 1] - grid.dist[i];
    const inM = part !== 'all' && spans.length ? Math.min(segM, overlapM(grid.dist[i], grid.dist[i + 1], spans)) : 0;
    km[b] += (part === 'all' ? segM : part === 'inside' ? inM : segM - inM) / 1000;
  }
  return km;
}

/** The stretches of a route whose controls are unknown: everything when the lookup failed, else its unknown spans. */
const unknownPart = (route: RouteCandidate): 'all' | readonly UnknownSpan[] =>
  validControls(route) === undefined ? 'all' : unknownControlSpans(route);
const hasUnknown = (u: 'all' | readonly UnknownSpan[]) => u === 'all' || u.length > 0;

interface ControlRate {
  /** Expected control fuel (model units), ETA shift (s) and stops per km. */
  fuel: number;
  timeS: number;
  stops: number;
}

/**
 * Control cost per km (by road bucket) on the candidates whose controls are known: expected fuel at the user's
 * settings, ETA shift vs the provider's typical delays (plan at the user's settings − typical driver at the
 * defaults, as in analyzeRoute), and expected stops. Intersections at a provider turn are left out: a route
 * without control data already stops at its turns.
 */
/** Known road below this is too small a sample to learn a per-km control rate from (one light in 60 m ≈ 16/km). */
const MIN_RATE_SAMPLE_KM = 1;

function controlRates(rows: Row[], signals: SignalSettings, vehicle: VehicleProfile): Record<DensityBucket, ControlRate> | undefined {
  const idleRate = stoppedFuel(getPhysicsModel(vehicle), 1);
  const sum = { urban: { fuel: 0, timeS: 0, stops: 0, km: 0 }, rural: { fuel: 0, timeS: 0, stops: 0, km: 0 } };
  let known = 0;
  for (const r of rows) {
    const unknown = unknownPart(r.route);
    if (unknown === 'all') continue;
    known++;
    const a = r.analysis;
    const { grid } = a.features;
    // Only the stretches whose controls were actually looked up count towards the rate.
    const km = bucketKm(grid, unknown, 'outside');
    sum.urban.km += km.urban;
    sum.rural.km += km.rural;
    for (const d of a.controlDeltas) {
      if (d.site.atManeuver) continue;
      const at = grid.dist[Math.min(grid.n - 1, d.idx)];
      if (unknown.some((s) => at >= s.startM && at <= s.endM)) continue;
      const b = bucketAt(grid, Math.min(grid.n - 2, d.idx));
      if (!b) continue;
      const e = siteExpectation(d, signals, a.plan.config.coastPreference, idleRate);
      const typical = siteExpectation(d, DEFAULT_SIGNAL_SETTINGS, a.plan.config.coastPreference, idleRate);
      sum[b].fuel += e.planFuel;
      sum[b].timeS += e.planTimeS - typical.baseTimeS;
      sum[b].stops += e.p;
    }
  }
  if (known === 0) return undefined;
  const rate = (s: { fuel: number; timeS: number; stops: number; km: number }): ControlRate =>
    s.km >= MIN_RATE_SAMPLE_KM ? { fuel: s.fuel / s.km, timeS: s.timeS / s.km, stops: s.stops / s.km } : { fuel: 0, timeS: 0, stops: 0 };
  return { urban: rate(sum.urban), rural: rate(sum.rural) };
}

export function scoreRoutes(
  candidates: RouteCandidate[],
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices,
  signalsIn: SignalSettings = DEFAULT_SIGNAL_SETTINGS,
): ScoredRoute[] {
  const signals = signalsIn === DEFAULT_SIGNAL_SETTINGS ? signalsIn : sanitizeSignalSettings(signalsIn);
  const usable = candidates.filter((r) => r.points && r.points.length >= 2);
  if (usable.length === 0) return [];
  const rows: Row[] = usable.map((route) => {
    const analysis = analyzeRoute(route, vehicle, style, signals);
    const fuel = fuelEstimate(vehicle, analysis.planFuel, analysis.features.grid.lengthM, prices);
    const { grid } = analysis.features;
    let motorway = 0;
    let toll = 0;
    for (let i = 0; i < grid.n - 1; i++) {
      const k = kindAt(grid, i);
      const ds = grid.dist[i + 1] - grid.dist[i];
      if (k === 'motorway') motorway += ds;
      if (grid.toll[i]) toll += ds;
    }
    return {
      route,
      analysis,
      fuel,
      qty: Math.max(1e-6, displayQuantity(vehicle, fuel)),
      timeS: analysis.travelTimeS,
      fun: funBreakdown(analysis),
      motorwayShare: motorway / grid.lengthM,
      tollShare: toll / grid.lengthM,
      imputed: false,
    };
  });

  // Mixed candidates: a route whose control lookup failed (wholly, or on some stretches) would look light-free there
  // and win as the red chance rises. Give those stretches the known control costs per km of similar road (towns /
  // open road) instead, pro rata.
  if (rows.some((r) => hasUnknown(unknownPart(r.route)))) {
    const rates = controlRates(rows, signals, vehicle);
    if (rates) {
      for (const r of rows) {
        const unknown = unknownPart(r.route);
        if (!hasUnknown(unknown)) continue;
        const km = unknown === 'all' ? bucketKm(r.analysis.features.grid) : bucketKm(r.analysis.features.grid, unknown, 'inside');
        const fuel = rates.urban.fuel * km.urban + rates.rural.fuel * km.rural;
        const timeS = rates.urban.timeS * km.urban + rates.rural.timeS * km.rural;
        const stops = rates.urban.stops * km.urban + rates.rural.stops * km.rural;
        r.fuel = fuelEstimate(vehicle, r.analysis.planFuel + fuel, r.analysis.features.grid.lengthM, prices);
        r.qty = Math.max(1e-6, displayQuantity(vehicle, r.fuel));
        r.timeS = Math.round(Math.max(r.timeS * 0.6, r.timeS + timeS));
        r.fun = funBreakdown({ ...r.analysis, probExpectedStops: r.analysis.probExpectedStops + stops });
        r.imputed = true;
      }
    }
  }

  const t = clamp01(style.exhilaration / 100);
  const w = styleToWeights(style);
  const qMin = Math.min(...rows.map((r) => r.qty));
  // Robust references: one outlier (e.g. a net-regen downhill EV route, or a 5 m "route") must not
  // flatten every other candidate to zero, and zero-time routes must not produce NaN.
  const qSorted = rows.map((r) => r.qty).sort((a, b) => a - b);
  const qMedian = qSorted[Math.floor(qSorted.length / 2)];
  const qRef = Math.max(qMin, 0.25 * qMedian, 1e-6);
  const tMin = Math.max(60, Math.min(...rows.map((r) => r.timeS)));
  const funMax = Math.max(...rows.map((r) => r.fun.score));
  const fastest = rows.reduce((a, b) => (b.timeS < a.timeS ? b : a));
  const mostEfficient = rows.reduce((a, b) => (b.qty < a.qty ? b : a));
  const mostFun = rows.reduce((a, b) => (b.fun.score > a.fun.score ? b : a));
  const electric = isElectric(vehicle);
  const allowance = Math.max(0, style.preferences.maxExtraTimePct);

  const scored = rows.map((r) => {
    const fuelNorm = clamp01(1 - 1.5 * (r.qty / qRef - 1));
    // Extra time inside the user's stated allowance costs half: they told us it's acceptable,
    // so a fun/efficient route within it can win. Beyond the allowance it costs in full (plus the penalty below).
    const extra = Math.min(3, Math.max(0, r.timeS / tMin - 1));
    const withinAllowance = Math.min(extra, allowance / 100);
    const timeNorm = clamp01(1 - (0.5 * withinAllowance + Math.max(0, extra - allowance / 100)));
    const funNorm = 0.5 * (r.fun.score / 100) + 0.5 * (funMax > 0 ? r.fun.score / funMax : 0);
    let total = w.fuel * fuelNorm + w.time * timeNorm + w.fun * funNorm;
    const penalties: string[] = [];

    const extraPct = extra * 100;
    if (extraPct > allowance + 0.5) {
      // Fun-weighted drivers implicitly accept more time for a better road.
      const softness = 1 - 0.75 * t;
      total -= ((extraPct - allowance) / 100) * 0.6 * softness;
      const overMin = Math.round(((extraPct - allowance) / 100) * tMin / 60);
      penalties.push(
        `${overMin >= 1 ? `${overMin} min` : 'A little'} over your ${allowance}% extra-time limit${t >= 0.55 && r === mostFun ? ' (worth it for the road at your style)' : ''}`,
      );
    }
    if (style.preferences.avoidHighways && r.motorwayShare > 0.02) {
      total -= 0.15 + 0.6 * r.motorwayShare;
      penalties.push(`Uses ${metersToMiles(r.motorwayShare * r.route.lengthM).toFixed(1)} mi of highway (you asked to avoid highways)`);
    }
    if (style.preferences.avoidTolls && r.tollShare > 0) {
      total -= 0.3 + 0.5 * r.tollShare;
      penalties.push('Includes toll roads (you asked to avoid tolls)');
    }
    return { r, total, penalties };
  });

  scored.sort((a, b) => b.total - a.total || a.r.timeS - b.r.timeS);

  return scored.map(({ r, total, penalties }, i) => {
    const reasons: string[] = [];
    // Time
    if (r === fastest) reasons.push(`Fastest: ${formatDuration(r.timeS)} with traffic`);
    else {
      const dt = Math.round((r.timeS - fastest.timeS) / 60);
      reasons.push(dt >= 1 ? `${dt} min slower than the fastest route` : 'About as fast as the fastest route');
    }
    // Fuel
    const diffVsFastest = displayQuantity(vehicle, fastest.fuel) - r.qty;
    const unit = (x: number) => (electric ? `${Math.abs(x).toFixed(1)} kWh` : `${Math.abs(x).toFixed(2)} gal`);
    const meaningful = electric ? 0.05 : 0.01;
    if (r !== fastest && diffVsFastest >= meaningful) reasons.push(`Saves ${unit(diffVsFastest)} vs fastest`);
    else if (r !== fastest && diffVsFastest <= -meaningful) reasons.push(`Uses ${unit(diffVsFastest)} more than the fastest route`);
    if (r === mostEfficient && rows.length > 1) {
      const band = fuelBand(r.qty, vehicleConfidence(vehicle));
      const amount = band ? `${rangeText(band.lo, band.hi, electric ? 1 : 2)} ${electric ? 'kWh' : 'gal'}` : unit(r.qty);
      reasons.push(`Least ${electric ? 'energy' : 'fuel'} for your car: ${amount}`);
    }
    // Traffic
    if (r.route.trafficDelayS >= 60) {
      const worst = [...r.route.traffic].sort((a, b) => b.delaySeconds - a.delaySeconds)[0];
      const place = placeFromDescription(worst?.description);
      reasons.push(`${Math.round(r.route.trafficDelayS / 60)} min traffic delay${place ? ` near ${place}` : ''}`);
    } else if (r.route.traffic.length === 0 && r.route.dataSource === 'tomtom') reasons.push('No traffic delays right now');
    // Fun
    if (r === mostFun && r.fun.score >= 35 && rows.length > 1) {
      if (r.fun.twistyM >= 1609) reasons.push(`Most engaging: ${Math.round(metersToMiles(r.fun.twistyM))} mi of twisty road`);
      else if (r.fun.elevationChangeM >= 60) reasons.push(`Most engaging: ${Math.round(metersToFeet(r.fun.elevationChangeM) / 10) * 10} ft of elevation change`);
      else reasons.push('Most engaging roads of the options');
    }
    // Caveats and penalties always make the cut; the descriptive reasons fill the remaining slots.
    const tail = [...(r.imputed ? ['Stop/light data missing; estimated from similar roads'] : []), ...penalties];
    const shown = [...reasons.slice(0, Math.max(1, 5 - tail.length)), ...tail];
    return {
      route: r.route,
      controls: r.analysis.controls,
      fuel: r.fuel,
      timeS: r.timeS,
      funScore: r.fun.score,
      efficiencyScore: Math.round(100 * clamp01(1 - 1.5 * (r.qty / qMin - 1))),
      totalScore: Math.round(total * 1000) / 10,
      rank: i + 1,
      reasons: shown.slice(0, 5),
    };
  });
}
