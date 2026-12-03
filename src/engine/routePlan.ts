/**
 * WORKSTREAM C: drive-plan engine.
 *
 * buildDrivePlan(route, vehicle, style, prices) samples the route every ~20 m,
 * plans a legal target speed (limit × style, curves, traffic, stops, hills),
 * runs acceleration/deceleration passes that prefer coasting, integrates fuel
 * with the calibrated physics model, and turns the result into driving cues.
 * A "typical driver" model on the same route provides the baseline.
 *
 * analyzeRoute() is shared with routeScoring and memoised per route object so
 * scoring all candidates and then building the selected plan costs one pass.
 */
import { formatDuration, formatUsd, metersToMiles, msToMph } from '../shared/units';
import { DEFAULT_SIGNAL_SETTINGS } from '../shared/signals';
import type { DrivePlan, DrivingCue, DrivingStyle, Prices, RouteCandidate, SignalSettings, SpeedProfilePoint, VehicleProfile } from '../shared/types';
import { detectHills, detectTwisty, maneuverConstraints, mergePoints, type Hill, type PlannedStop, type SlowPoint, type TwistySection } from './cues/features';
import { displayQuantity, fuelEstimate, isElectric, realWorldFactor } from './cues/estimate';
import { generateCues } from './cues/generate';
import { M_COAST, MODES, modeRuns, planConfig, planSpeeds, typicalConfig, type PlanInputs, type SpeedPlan } from './cues/profile';
import { buildGrid, gridIndex, type RouteGrid } from './cues/sampling';
import { cueContext, placeFromDescription } from './cues/text';
import { getPhysicsModel } from './physics';

export interface RouteFeatures {
  grid: RouteGrid;
  hills: Hill[];
  twisty: TwistySection[];
  stops: PlannedStop[];
  slows: SlowPoint[];
  merges: ReturnType<typeof mergePoints>;
  inputs: PlanInputs;
}

export interface RouteAnalysis {
  route: RouteCandidate;
  features: RouteFeatures;
  plan: SpeedPlan;
  base: SpeedPlan;
  /** Fuel in vehicle units (L / kWh / kg). */
  planFuel: number;
  baseFuel: number;
  /** Style-adjusted door-to-door time incl. traffic, s. */
  travelTimeS: number;
}

const featureCache = new WeakMap<RouteCandidate, RouteFeatures>();
const analysisCache = new WeakMap<RouteCandidate, Map<string, RouteAnalysis>>();
const vehicleIds = new WeakMap<VehicleProfile, number>();
let nextVehicleId = 1;

export function routeFeatures(route: RouteCandidate): RouteFeatures {
  const hit = featureCache.get(route);
  if (hit) return hit;
  const grid = buildGrid(route);
  const hills = detectHills(grid);
  const twisty = detectTwisty(grid);
  const { stops, slows } = maneuverConstraints(route, grid);
  const merges = mergePoints(route, grid);
  const trafficWaves = route.traffic
    .filter((t) => t.endDistanceM > t.startDistanceM && t.severity !== 'closed')
    .map((t) => {
      const startIdx = gridIndex(grid, t.startDistanceM);
      const endIdx = gridIndex(grid, t.endDistanceM);
      let speed = Infinity;
      for (let i = startIdx; i <= endIdx; i++) if (Number.isFinite(grid.trafficSpeed[i])) speed = Math.min(speed, grid.trafficSpeed[i]);
      return { startIdx, endIdx, speedMs: speed, limit: grid.limit[startIdx] };
    })
    .filter((w) => Number.isFinite(w.speedMs) && w.speedMs < w.limit * 0.55)
    .map(({ startIdx, endIdx, speedMs }) => ({ startIdx, endIdx, speedMs }));
  const features: RouteFeatures = {
    grid,
    hills,
    twisty,
    stops,
    slows,
    merges,
    inputs: { grid, hills, stops, slows, merges, trafficWaves },
  };
  featureCache.set(route, features);
  return features;
}

function vehicleKey(v: VehicleProfile): number {
  let id = vehicleIds.get(v);
  if (!id) {
    id = nextVehicleId++;
    vehicleIds.set(v, id);
  }
  return id;
}

/** The typical-driver baseline depends only on route + vehicle, not style: compute it once per pair. */
const baseCache = new WeakMap<RouteCandidate, Map<number, ReturnType<typeof planSpeeds>>>();

/** Plans the route for this vehicle & style (memoised; prices don't affect it). */
export function analyzeRoute(route: RouteCandidate, vehicle: VehicleProfile, style: DrivingStyle): RouteAnalysis {
  const key = `${vehicleKey(vehicle)}|${style.exhilaration}`;
  let perRoute = analysisCache.get(route);
  const hit = perRoute?.get(key);
  if (hit) return hit;

  const features = routeFeatures(route);
  const model = getPhysicsModel(vehicle);
  const plan = planSpeeds(features.inputs, model, planConfig(style, model));
  const vk = vehicleKey(vehicle);
  let perRouteBase = baseCache.get(route);
  if (!perRouteBase) baseCache.set(route, (perRouteBase = new Map()));
  let base = perRouteBase.get(vk);
  if (!base) {
    base = planSpeeds(features.inputs, model, typicalConfig(model));
    perRouteBase.set(vk, base);
    if (perRouteBase.size > 3) perRouteBase.delete(perRouteBase.keys().next().value as number);
  }
  // The provider's time assumes typical driving; shift it by how much slower/faster the plan is.
  const providerTime = route.travelTimeS > 0 ? route.travelTimeS : base.totalTimeS;
  const travelTimeS = Math.max(plan.totalTimeS * 0.6, providerTime + (plan.totalTimeS - base.totalTimeS));
  const analysis: RouteAnalysis = {
    route,
    features,
    plan,
    base,
    planFuel: plan.totalFuel,
    baseFuel: Math.max(base.totalFuel, plan.totalFuel * 0.5),
    travelTimeS: Math.round(travelTimeS),
  };
  if (!perRoute) {
    perRoute = new Map();
    analysisCache.set(route, perRoute);
  }
  perRoute.set(key, analysis);
  // A few recent styles per route is plenty (slider settles quickly); each analysis holds several MB on long routes.
  if (perRoute.size > 4) perRoute.delete(perRoute.keys().next().value as string);
  return analysis;
}

export function buildDrivePlan(
  route: RouteCandidate,
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices,
  // TODO(traffic controls): model stop signs + red lights with these settings.
  _signals: SignalSettings = DEFAULT_SIGNAL_SETTINGS,
): DrivePlan {
  if (!route.points || route.points.length < 2) {
    const empty = { mpg: 0, costUsd: 0, co2Kg: 0 };
    return {
      routeId: route.id,
      style,
      profile: [],
      cues: [],
      estimate: empty,
      baselineEstimate: empty,
      travelTimeS: route.travelTimeS,
      summary: ['This route has no geometry, so no drive plan could be built.'],
    };
  }
  const a = analyzeRoute(route, vehicle, style);
  const { grid } = a.features;
  const model = getPhysicsModel(vehicle);
  const ctx = cueContext(vehicle, model, style, a.plan.config);
  const estimate = fuelEstimate(vehicle, a.planFuel, grid.lengthM, prices);
  const baselineEstimate = fuelEstimate(vehicle, a.baseFuel, grid.lengthM, prices);

  const rawCues = generateCues({
    route,
    grid,
    hills: a.features.hills,
    twisty: a.features.twisty,
    stops: a.features.stops,
    slows: a.features.slows,
    merges: a.features.merges,
    plan: a.plan,
    base: a.base,
    ctx,
  });
  // Cue savings are simulated on the lab-level curve; report them in the same real-world terms as the estimates.
  const k = realWorldFactor(vehicle);
  const cues = k === 1 ? rawCues : rawCues.map((c) => (c.savedFuel ? { ...c, savedFuel: Math.round((c.savedFuel / k) * 10000) / 10000 } : c));

  const summary = buildSummary(a, vehicle, estimate, baselineEstimate, cues);
  const electric = isElectric(vehicle);
  const infoCue: DrivingCue = {
    id: 'info-start',
    kind: 'info',
    atDistanceM: 0,
    lat: route.points[0].lat,
    lng: route.points[0].lng,
    title: `${ctx.levelName} plan for your ${ctx.car}`,
    detail: `${summary[0]} ${ctx.fun ? 'Fun stays legal: engaging roads and technique, never speed over the limit.' : `Coast early, accelerate ${ctx.dyn.accelIntensity === 'gentle' ? 'gently' : 'smoothly'}, and let the plan pick your cruise speeds.`}`,
    savedFuel: Math.max(0, round4(electric ? (baselineEstimate.kWh ?? 0) - (estimate.kWh ?? 0) : (baselineEstimate.liters ?? 0) - (estimate.liters ?? 0))) || undefined,
  };

  return {
    routeId: route.id,
    style,
    profile: buildProfile(a),
    cues: [infoCue, ...cues],
    estimate,
    baselineEstimate,
    travelTimeS: a.travelTimeS,
    summary,
  };
}

function buildProfile(a: RouteAnalysis): SpeedProfilePoint[] {
  const { grid } = a.features;
  const { v, mode } = a.plan;
  const out: SpeedProfilePoint[] = new Array(grid.n);
  for (let i = 0; i < grid.n; i++) {
    const e = grid.elev[i];
    out[i] = {
      distanceM: Math.round(grid.dist[i] * 10) / 10,
      speedMs: Math.round(v[i] * 100) / 100,
      limitMs: Math.round(grid.limit[i] * 100) / 100,
      ...(Number.isFinite(e) ? { elevationM: Math.round(e * 10) / 10 } : {}),
      mode: MODES[mode[i]],
    };
  }
  return out;
}

function buildSummary(
  a: RouteAnalysis,
  vehicle: VehicleProfile,
  est: ReturnType<typeof fuelEstimate>,
  base: ReturnType<typeof fuelEstimate>,
  cues: DrivingCue[],
): string[] {
  const electric = isElectric(vehicle);
  const unit = electric ? 'MPGe' : 'MPG';
  const out: string[] = [];
  const savedQty = displayQuantity(vehicle, base) - displayQuantity(vehicle, est);
  const savedUsd = base.costUsd - est.costUsd;
  const qtyText = electric ? `${savedQty.toFixed(1)} kWh` : `${savedQty.toFixed(2)} gal`;
  if (savedUsd > 0.005)
    out.push(`Following this plan: ${Math.round(est.mpg)} ${unit} vs ${Math.round(base.mpg)} typical, saving ${formatUsd(savedUsd)} (${qtyText}).`);
  else out.push(`Following this plan: ${Math.round(est.mpg)} ${unit}, about the same as a typical driver (${Math.round(base.mpg)} ${unit}).`);

  const runs = modeRuns(a.plan, a.features.grid, 60);
  let coastM = 0;
  let zones = 0;
  for (const r of runs)
    if (r.mode === M_COAST) {
      const d = a.features.grid.dist[Math.min(a.features.grid.n - 1, r.endIdx + 1)] - a.features.grid.dist[r.startIdx];
      if (d >= 60) {
        coastM += d;
        zones++;
      }
    }
  const coastCues = cues.filter((c) => c.kind === 'coast').length;
  if (zones > 0)
    out.push(
      `${coastCues || zones} ${electric ? 'glide' : 'coast'} zone${(coastCues || zones) === 1 ? '' : 's'}: ${metersToMiles(coastM).toFixed(1)} mi ${electric ? 'at zero power' : vehicle.powertrain === 'hybrid' || vehicle.powertrain === 'plugin-hybrid' ? 'with the engine off' : 'on fuel cut-off'}.`,
    );

  const route = a.route;
  if (route.trafficDelayS >= 60) {
    const worst = [...route.traffic].sort((x, y) => y.delaySeconds - x.delaySeconds)[0];
    const place = placeFromDescription(worst?.description);
    out.push(`${formatDuration(route.trafficDelayS)} traffic delay${place ? ` near ${place}` : ''}: roll into it early and crawl steadily.`);
  }

  const climbs = a.features.hills.filter((h) => h.kind === 'climb');
  const gain = climbs.reduce((s, h) => s + h.deltaM, 0);
  if (gain >= 30) out.push(`${Math.round(gain * 3.28084).toLocaleString('en-US')} ft of climbing: follow the hill cues, and let gravity help on the way down.`);

  const dt = a.plan.totalTimeS - a.base.totalTimeS;
  const mins = Math.round(Math.abs(dt) / 60);
  out.push(
    `About ${formatDuration(a.travelTimeS)} door to door${mins >= 1 ? `, ${mins} min ${dt > 0 ? 'more' : 'less'} than a typical driver` : ', the same as a typical driver'}.`,
  );

  const co2 = base.co2Kg - est.co2Kg;
  if (co2 >= 0.05 && out.length < 6) out.push(`${co2.toFixed(1)} kg less CO₂ than a typical drive.`);
  // Cruise hint for the longest cruise.
  if (out.length < 6) {
    const cruise = cues.filter((c) => c.kind === 'cruise' && c.endDistanceM !== undefined).sort((x, y) => y.endDistanceM! - y.atDistanceM - (x.endDistanceM! - x.atDistanceM))[0];
    if (cruise?.targetSpeedMs) out.push(`Longest cruise: ${Math.round(msToMph(cruise.targetSpeedMs))} mph for ${metersToMiles(cruise.endDistanceM! - cruise.atDistanceM).toFixed(1)} mi.`);
  }
  return out.slice(0, 6);
}

const round4 = (x: number) => Math.round(x * 10000) / 10000;

