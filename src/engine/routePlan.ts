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
import { formatDuration, formatUsd, litersToGallons, metersToMiles, msToMph } from '../shared/units';
import { DEFAULT_SIGNAL_SETTINGS } from '../shared/signals';
import type { DrivePlan, DrivingCue, DrivingStyle, Prices, RouteCandidate, SignalSettings, SpeedProfilePoint, VehicleProfile } from '../shared/types';
import { computeControlDeltas, summarizeControlCosts, type ControlStopDelta } from './cues/controls';
import { detectHills, detectTwisty, maneuverConstraints, mergePoints, type Hill, type PlannedStop, type SlowPoint, type TwistySection } from './cues/features';
import { displayQuantity, fuelEstimate, isElectric, modelUnitsToRealWorld } from './cues/estimate';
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
  /** Fuel in vehicle units (L / kWh / kg), including probabilistic controls. */
  planFuel: number;
  baseFuel: number;
  /** Style-adjusted door-to-door time incl. traffic & expected control waits, s. */
  travelTimeS: number;
  /** Probabilistic expected control time added on top of plan.totalTimeS, s. */
  probPlanTimeS: number;
  /** Probabilistic expected control time added on top of base.totalTimeS, s. */
  probBaseTimeS: number;
  /** Expected probabilistic stops (for route flow scoring). */
  probExpectedStops: number;
  /** Traffic-control summary (undefined when route.trafficControls is undefined). */
  controls?: DrivePlan['controls'];
  /** Per-control full-stop deltas (shared with cue generation). */
  controlDeltas: ControlStopDelta[];
}

interface DeterministicPlans {
  features: RouteFeatures;
  plan: SpeedPlan;
  base: SpeedPlan;
}

const featureCache = new WeakMap<RouteCandidate, RouteFeatures>();
const detCache = new WeakMap<RouteCandidate, Map<string, DeterministicPlans>>();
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

/** Plans the route for this vehicle, style & signal settings (deterministic passes memoised; signals layer cheaply). */
export function analyzeRoute(
  route: RouteCandidate,
  vehicle: VehicleProfile,
  style: DrivingStyle,
  signals: SignalSettings = DEFAULT_SIGNAL_SETTINGS,
): RouteAnalysis {
  const key = `${vehicleKey(vehicle)}|${style.exhilaration}`;
  let perRoute = detCache.get(route);
  let det = perRoute?.get(key);
  const model = getPhysicsModel(vehicle);
  if (!det) {
    const features = routeFeatures(route);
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
    det = { features, plan, base };
    if (!perRoute) {
      perRoute = new Map();
      detCache.set(route, perRoute);
    }
    perRoute.set(key, det);
    // A few recent styles per route is plenty (slider settles quickly); each analysis holds several MB on long routes.
    if (perRoute.size > 4) perRoute.delete(perRoute.keys().next().value as string);
  }

  const { features, plan, base } = det;
  const controlDeltas = computeControlDeltas(route, features.grid, features.stops, plan, base, model);
  const controlSummary = summarizeControlCosts(route, controlDeltas, signals, plan.config.coastPreference, vehicle);

  const planFuel = plan.totalFuel + controlSummary.probPlanFuel;
  const baseFuel = Math.max(base.totalFuel + controlSummary.probBaseFuel, planFuel * 0.5);
  // The provider's time assumes typical driving; shift it by how much slower/faster the plan is, then add expected signal waits.
  const providerTime = route.travelTimeS > 0 ? route.travelTimeS : base.totalTimeS;
  const detTravelTimeS = Math.max(plan.totalTimeS * 0.6, providerTime + (plan.totalTimeS - base.totalTimeS));
  const travelTimeS = Math.round(detTravelTimeS + controlSummary.probPlanTimeS);

  return {
    route,
    features,
    plan,
    base,
    planFuel,
    baseFuel,
    travelTimeS,
    probPlanTimeS: controlSummary.probPlanTimeS,
    probBaseTimeS: controlSummary.probBaseTimeS,
    probExpectedStops: controlSummary.probExpectedStops,
    controls: controlSummary.controls,
    controlDeltas,
  };
}

export function buildDrivePlan(
  route: RouteCandidate,
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices,
  signals: SignalSettings = DEFAULT_SIGNAL_SETTINGS,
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
      ...(route.trafficControls !== undefined && {
        controls: {
          signals: 0,
          stopSigns: 0,
          yields: 0,
          pedestrianSignals: 0,
          expectedRedLights: 0,
          expectedFuel: 0,
          expectedTimeS: 0,
          expectedIdleS: 0,
          idleFuel: 0,
        },
      }),
    };
  }
  const a = analyzeRoute(route, vehicle, style, signals);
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
    signals,
    controlDeltas: a.controlDeltas,
  });
  // Cue savings are simulated on the lab-level curve; report them in the same real-world terms as the estimates.
  const cues = rawCues.map((c) => (c.savedFuel ? { ...c, savedFuel: round4(modelUnitsToRealWorld(vehicle, c.savedFuel)) } : c));

  const summary = buildSummary(a, vehicle, estimate, baselineEstimate, cues, signals);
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
    ...(a.controls !== undefined && { controls: a.controls }),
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

function controlsSummaryBullet(
  c: NonNullable<DrivePlan['controls']>,
  vehicle: VehicleProfile,
  signals: SignalSettings,
): string | undefined {
  const totalLights = c.signals + c.pedestrianSignals;
  const parts: string[] = [];
  if (totalLights > 0) {
    const uniformPct =
      c.pedestrianSignals === 0
        ? Math.round(signals.redChance * 100)
        : c.signals === 0
          ? Math.round(signals.pedestrianRedChance * 100)
          : signals.redChance > 0
            ? Math.round(signals.redChance * 100)
            : undefined;
    const rateNote = uniformPct !== undefined ? ` at ${uniformPct}%` : '';
    parts.push(`${totalLights} light${totalLights === 1 ? '' : 's'} (≈${c.expectedRedLights.toFixed(1)} red${rateNote})`);
  }
  if (c.stopSigns > 0) parts.push(`${c.stopSigns} stop sign${c.stopSigns === 1 ? '' : 's'}`);
  if (c.yields > 0) parts.push(`${c.yields} yield${c.yields === 1 ? '' : 's'}`);
  if (parts.length === 0) return undefined;

  const joined =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  const gal = litersToGallons(c.expectedFuel);
  const fuelStr = isElectric(vehicle)
    ? `${c.expectedFuel >= 1 ? c.expectedFuel.toFixed(1) : c.expectedFuel.toFixed(2)} kWh`
    : `${gal < 0.01 && gal > 0 ? gal.toFixed(3) : gal.toFixed(2)} gal`;
  const timeStr = c.expectedTimeS >= 45 ? formatDuration(c.expectedTimeS) : c.expectedTimeS >= 1 ? `${c.expectedTimeS} s` : '0 min';
  return `${joined} cost ≈${fuelStr} and ${timeStr}.`;
}

function buildSummary(
  a: RouteAnalysis,
  vehicle: VehicleProfile,
  est: ReturnType<typeof fuelEstimate>,
  base: ReturnType<typeof fuelEstimate>,
  cues: DrivingCue[],
  signals: SignalSettings,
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

  if (a.controls) {
    const bullet = controlsSummaryBullet(a.controls, vehicle, signals);
    if (bullet) out.push(bullet);
  }

  const route = a.route;
  if (route.trafficDelayS >= 60) {
    const worst = [...route.traffic].sort((x, y) => y.delaySeconds - x.delaySeconds)[0];
    const place = placeFromDescription(worst?.description);
    out.push(`${formatDuration(route.trafficDelayS)} traffic delay${place ? ` near ${place}` : ''}: roll into it early and crawl steadily.`);
  }

  const climbs = a.features.hills.filter((h) => h.kind === 'climb');
  const gain = climbs.reduce((s, h) => s + h.deltaM, 0);
  if (gain >= 30) out.push(`${Math.round(gain * 3.28084).toLocaleString('en-US')} ft of climbing: follow the hill cues, and let gravity help on the way down.`);

  const dt = a.plan.totalTimeS + a.probPlanTimeS - (a.base.totalTimeS + a.probBaseTimeS);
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

