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
import { DEFAULT_SIGNAL_SETTINGS, sanitizeSignalSettings } from '../shared/signals';
import type { DrivePlan, DrivingCue, DrivingStyle, Prices, RouteCandidate, SignalSettings, SpeedProfilePoint, VehicleProfile } from '../shared/types';
import { computeControlDeltas, summarizeControlCosts, withLikelyStops, type ControlStopDelta } from './cues/controls';
import type { ControlSite } from './cues/features';
import { detectHills, detectTwisty, maneuverConstraints, mergePoints, validControls, type Hill, type PlannedStop, type SlowPoint, type TwistySection } from './cues/features';
import { displayQuantity, fuelEstimate, isElectric, modelUnitsToRealWorld } from './cues/estimate';
import { generateCues } from './cues/generate';
import { M_COAST, MODES, etaReferenceConfig, modeRuns, planConfig, planSpeeds, typicalConfig, type PlanInputs, type SpeedPlan } from './cues/profile';
import { buildGrid, gridIndex, type RouteGrid } from './cues/sampling';
import { cueContext, placeFromDescription } from './cues/text';
import { getPhysicsModel } from './physics';

export interface RouteFeatures {
  grid: RouteGrid;
  hills: Hill[];
  twisty: TwistySection[];
  stops: PlannedStop[];
  slows: SlowPoint[];
  /** Traffic-control intersections (empty when unknown or none). */
  sites: ControlSite[];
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
  /**
   * Door-to-door time, s: the provider's time (which reflects a typical driver at typical intersection delays)
   * shifted by planTimeS − etaRefTimeS.
   */
  travelTimeS: number;
  /** Probabilistic expected control time added on top of plan.totalTimeS, s (user's settings). */
  probPlanTimeS: number;
  /** Probabilistic expected control time added on top of base.totalTimeS, s (user's settings). */
  probBaseTimeS: number;
  /** Simulated coached time incl. expected control costs at the user's settings, s. */
  planTimeS: number;
  /** Simulated typical-driver time incl. expected control costs at DEFAULT_SIGNAL_SETTINGS, s. */
  typicalTimeS: number;
  /** Simulated at-limit ETA reference time incl. expected control costs at DEFAULT_SIGNAL_SETTINGS, s. */
  etaRefTimeS?: number;
  /** Expected probabilistic control time for the at-limit ETA reference at DEFAULT_SIGNAL_SETTINGS, s. */
  etaRefProbTimeS?: number;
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
  etaRef: SpeedPlan;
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
  const { stops, slows, sites } = maneuverConstraints(route, grid);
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
    sites,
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

/** Control costs at DEFAULT_SIGNAL_SETTINGS (the ETA reference), per deltas array: independent of the user's settings. */
const typicalSummaryCache = new WeakMap<ControlStopDelta[], ReturnType<typeof summarizeControlCosts>>();

/** The typical-driver and at-limit ETA-reference baselines depend only on route + vehicle, not style. */
const baseCache = new WeakMap<RouteCandidate, Map<number, { base: SpeedPlan; etaRef: SpeedPlan }>>();

/** Plans the route for this vehicle, style & signal settings (deterministic passes memoised; signals layer cheaply). */
export function analyzeRoute(
  route: RouteCandidate,
  vehicle: VehicleProfile,
  style: DrivingStyle,
  signalsIn: SignalSettings = DEFAULT_SIGNAL_SETTINGS,
): RouteAnalysis {
  const signals = signalsIn === DEFAULT_SIGNAL_SETTINGS ? signalsIn : sanitizeSignalSettings(signalsIn);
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
    let cachedBase = perRouteBase.get(vk);
    if (!cachedBase) {
      cachedBase = {
        base: planSpeeds(features.inputs, model, typicalConfig(model)),
        etaRef: planSpeeds(features.inputs, model, etaReferenceConfig(model)),
      };
      perRouteBase.set(vk, cachedBase);
      if (perRouteBase.size > 3) perRouteBase.delete(perRouteBase.keys().next().value as number);
    }
    det = { features, plan, base: cachedBase.base, etaRef: cachedBase.etaRef };
    if (!perRoute) {
      perRoute = new Map();
      detCache.set(route, perRoute);
    }
    perRoute.set(key, det);
    // A few recent styles per route is plenty (slider settles quickly); each analysis holds several MB on long routes.
    if (perRoute.size > 4) perRoute.delete(perRoute.keys().next().value as string);
  }

  const { features, plan, base, etaRef } = det;
  const controlDeltas = computeControlDeltas(route, features.grid, features.stops, plan, base, model);
  const controlSummary = summarizeControlCosts(route, controlDeltas, signals, plan.config.coastPreference, vehicle, base.config.coastPreference);
  let typicalSummary = signals === DEFAULT_SIGNAL_SETTINGS ? controlSummary : typicalSummaryCache.get(controlDeltas);
  if (!typicalSummary) {
    typicalSummary = summarizeControlCosts(route, controlDeltas, DEFAULT_SIGNAL_SETTINGS, plan.config.coastPreference, vehicle, base.config.coastPreference);
    typicalSummaryCache.set(controlDeltas, typicalSummary);
  }

  const etaDeltas = computeControlDeltas(route, features.grid, features.stops, plan, etaRef, model);
  let etaSummary = typicalSummaryCache.get(etaDeltas);
  if (!etaSummary) {
    etaSummary = summarizeControlCosts(route, etaDeltas, DEFAULT_SIGNAL_SETTINGS, plan.config.coastPreference, vehicle, etaRef.config.coastPreference);
    typicalSummaryCache.set(etaDeltas, etaSummary);
  }

  const planFuel = plan.totalFuel + controlSummary.probPlanFuel;
  const baseFuel = Math.max(base.totalFuel + controlSummary.probBaseFuel, planFuel * 0.5);
  // The provider's time reflects an at-limit driver meeting typical intersection delays (etaReferenceConfig at
  // the default red chance and wait). Shift it by how the coached plan differs from that at-limit reference.
  const planTimeS = plan.totalTimeS + controlSummary.probPlanTimeS;
  const typicalTimeS = base.totalTimeS + typicalSummary.probBaseTimeS;
  const etaRefTimeS = etaRef.totalTimeS + etaSummary.probBaseTimeS;
  const providerTime = Number.isFinite(route.travelTimeS) && route.travelTimeS > 0 ? route.travelTimeS : etaRefTimeS;
  const travelTimeS = Math.round(Math.max(planTimeS * 0.6, providerTime + (planTimeS - etaRefTimeS)));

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
    planTimeS,
    typicalTimeS,
    etaRefTimeS,
    etaRefProbTimeS: etaSummary.probBaseTimeS,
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
  signalsIn: SignalSettings = DEFAULT_SIGNAL_SETTINGS,
): DrivePlan {
  const signals = signalsIn === DEFAULT_SIGNAL_SETTINGS ? signalsIn : sanitizeSignalSettings(signalsIn);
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
      ...(validControls(route) !== undefined && {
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
    profile: buildProfile(a, withLikelyStops(grid, a.plan, model, a.controlDeltas, signals)),
    cues: [infoCue, ...cues],
    estimate,
    baselineEstimate,
    travelTimeS: a.travelTimeS,
    summary,
    ...(a.controls !== undefined && { controls: a.controls }),
  };
}

/** Points the plan shows at most in full: roughly 150 to 250 miles. A longer trip's are thinned, to about this many plus what must stay. */
const MAX_FULL_PROFILE = 12_000;

/**
 * Which of the `n` points to keep. All on an ordinary trip; on a long one those where the mode or the limit changes (so
 * stretches and their lengths stay exact) and, of each short run between, its highest and lowest speed and ground.
 */
export function profilePoints(n: number, speed: ArrayLike<number>, elev: ArrayLike<number>, mode: ArrayLike<number>, limit: ArrayLike<number>): number[] {
  if (n <= MAX_FULL_PROFILE) return Array.from({ length: n }, (_, i) => i);
  const run = Math.ceil((4 * n) / MAX_FULL_PROFILE);
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  for (let a = 0; a < n; a += run) {
    let [vLo, vHi, eLo, eHi] = [a, a, a, a];
    for (let i = a; i < Math.min(n, a + run); i++) {
      if (i && (mode[i] !== mode[i - 1] || !Object.is(limit[i], limit[i - 1]))) keep[i] = 1;
      if (speed[i]! < speed[vLo]!) vLo = i;
      if (speed[i]! > speed[vHi]!) vHi = i;
      if (elev[i]! < elev[eLo]!) eLo = i;
      if (elev[i]! > elev[eHi]!) eHi = i;
    }
    keep[vLo] = keep[vHi] = keep[eLo] = keep[eHi] = 1;
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}

function buildProfile(a: RouteAnalysis, { v, mode }: Pick<SpeedPlan, 'v' | 'mode'>): SpeedProfilePoint[] {
  const { grid } = a.features;
  return profilePoints(grid.n, v, grid.elev, mode, grid.limit).map((i) => {
    const e = grid.elev[i];
    return {
      distanceM: Math.round(grid.dist[i] * 10) / 10,
      speedMs: Math.round(v[i] * 100) / 100,
      limitMs: Math.round(grid.limit[i] * 100) / 100,
      ...(Number.isFinite(e) ? { elevationM: Math.round(e * 10) / 10 } : {}),
      mode: MODES[mode[i]],
    };
  });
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
  const electric = isElectric(vehicle);
  const qty = (x: number): string => {
    if (electric) return `${x >= 1 ? x.toFixed(1) : x.toFixed(2)} kWh`;
    const gal = litersToGallons(x);
    return `${gal < 0.01 ? gal.toFixed(3) : gal.toFixed(2)} gal`;
  };
  const time = (s: number) => (s >= 45 ? formatDuration(s) : `${Math.round(s)} s`);
  // Below these the numbers would read "≈0.00 gal and 0 min": say it plainly instead.
  const negligible = (s: number, fuel: number) => s < 20 && (electric ? fuel < 0.02 : litersToGallons(fuel) < 0.002);
  if (negligible(c.expectedTimeS, c.expectedFuel)) return `${joined}: at these settings they barely slow you down.`;
  const idle = c.expectedIdleS >= 10 ? `, incl. ≈${time(c.expectedIdleS)} idling${negligible(0, c.idleFuel) ? '' : ` (${qty(c.idleFuel)})`}` : '';
  return `${joined}: stops and lights take ≈${time(c.expectedTimeS)} of the trip and ≈${qty(c.expectedFuel)}${idle}.`;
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
      `${coastCues || zones} ${electric ? 'glide' : 'coast'} zone${(coastCues || zones) === 1 ? '' : 's'}: ${metersToMiles(coastM).toFixed(1)} mi ${electric || vehicle.powertrain === 'extended-range-ev' ? 'at zero power' : vehicle.powertrain === 'hybrid' || vehicle.powertrain === 'plugin-hybrid' ? 'with the engine off' : 'on fuel cut-off'}.`,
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

  const etaExtraS = route.travelTimeS > 0 ? a.travelTimeS - route.travelTimeS : 0;
  if (etaExtraS > 60) {
    out.push(etaExtraReasonBullet(a, etaExtraS));
  }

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

function etaExtraReasonBullet(a: RouteAnalysis, extraS: number): string {
  const extraMin = Math.max(1, Math.round(extraS / 60));
  const { grid } = a.features;
  const { v, mode } = a.plan;
  // Find the dominant posted-limit zone where the plan cruises below the limit.
  const byZone = new Map<number, { distM: number; weightedSpeed: number }>();
  for (let i = 0; i < grid.n - 1; i++) {
    if (mode[i] !== 1) continue; // M_CRUISE
    if (Number.isFinite(grid.trafficSpeed[i])) continue;
    const limMph = Math.round(msToMph(grid.limit[i]));
    const speedMph = msToMph(v[i]);
    if (limMph - speedMph < 1.5) continue;
    const ds = grid.dist[i + 1] - grid.dist[i];
    const entry = byZone.get(limMph) ?? { distM: 0, weightedSpeed: 0 };
    entry.distM += ds;
    entry.weightedSpeed += speedMph * ds;
    byZone.set(limMph, entry);
  }
  let bestLim = 0;
  let bestDist = 0;
  let bestSpeed = 0;
  for (const [limMph, entry] of byZone) {
    if (entry.distM > bestDist) {
      bestDist = entry.distM;
      bestLim = limMph;
      bestSpeed = entry.weightedSpeed / entry.distM;
    }
  }
  const extraSignalS = a.probPlanTimeS - (a.etaRefProbTimeS ?? a.probPlanTimeS);
  if (bestDist >= 200) {
    return `About ${extraMin} min longer than the traffic ETA because you cruise at ~${Math.round(bestSpeed)} mph in ${bestLim} zones; that's where the fuel savings come from.`;
  }
  if (extraSignalS > 45) {
    return `About ${extraMin} min longer than the traffic ETA due to your red-light settings.`;
  }
  return `About ${extraMin} min longer than the traffic ETA from gentler launches and early coasting; that's where the fuel savings come from.`;
}

const round4 = (x: number) => Math.round(x * 10000) / 10000;

