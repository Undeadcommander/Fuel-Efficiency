/**
 * Spirited-drive risk score: how risky it is to take one drive, in one car, starting at one time.
 *
 * Four categories, each 0-100 with plain-English reasons (weather, traffic, light, road & car), combined with the
 * driver's weights into a 0-100 score. A short list of severe hazards (ice or freezing rain, an NWS warning about a
 * driving hazard, thunderstorms, fog under ~200 m, a closure or flooding on the drive) forces "High risk" whatever the
 * weights. Missing data never reads as safe: the score says what is missing and "Good to go" becomes "Can't confirm".
 *
 * Every number here is an explainable rule of thumb, not a crash statistic. Pure.
 */
import { bearingDeg } from '../../../shared/geo';
import { formatRainIn, formatSnowIn, formatTempF, kmhToMph, metersToFeet } from '../../../shared/units';
import type { AreaIncident, DriveConditionsResponse, RoutePoint, SpiritedDrive } from '../../../shared/types';
import type { CarTraits } from '../carTraits';
import type { RoadMetrics } from '../fitModel';
import { glareAt, lightLevel, sunPosition } from './sun';
import { coldGripLoss, snowGripLoss, tireKindText, type TireAssumption } from './tires';
import {
  alertActiveAt,
  CONDITION_TEXT,
  confidenceOf,
  HOUR_MS,
  hourAt,
  hoursBetween,
  nearestLocation,
  type ForecastConfidence,
  type WeatherAlert,
  type WeatherData,
  type WeatherHour,
  type WeatherLocation,
} from './weather';
import { SAFETY_CATEGORIES, type SafetyCategory, type SafetyWeights } from './weights';

export type RiskBand = 'low' | 'moderate' | 'elevated' | 'high';
export type RiskVerdict = 'go' | 'care' | 'not-advised' | 'unknown';
export type OverrideKey = 'ice' | 'warning' | 'thunder' | 'fog' | 'closure' | 'flooding';

export const BAND_LABEL: Record<RiskBand, string> = { low: 'Low', moderate: 'Moderate', elevated: 'Elevated', high: 'High' };
export const VERDICT_TEXT: Record<RiskVerdict, string> = {
  go: 'Good to go',
  care: 'OK with extra care',
  'not-advised': 'Not advised',
  unknown: "Can't confirm",
};
/** Floor applied to the score when a severe hazard fires. */
export const OVERRIDE_FLOOR = 80;

export function bandOf(score: number): RiskBand {
  return score >= 75 ? 'high' : score >= 50 ? 'elevated' : score >= 25 ? 'moderate' : 'low';
}

export interface CategoryRisk {
  category: SafetyCategory;
  /** 0-100 risk in this category (before weighting). */
  risk: number;
  /** The driver's weight for it, percent. */
  weight: number;
  /** risk x weight / 100: this category's share of the score. */
  points: number;
  /** Most important first; empty when nothing stands out. */
  reasons: string[];
  /** False when its data could not be loaded (it then adds nothing and the score is incomplete). */
  available: boolean;
}

export interface RiskOverride {
  key: OverrideKey;
  text: string;
}

/** What the conditions are along the drive (drives the conditions-aware tips and the map overlay). */
export interface ConditionFlags {
  /** 0..1 how wet the road is likely to be (rain now or lingering from earlier). */
  wet: number;
  /** Coldest air temperature along the drive, °C (altitude-adjusted), when known. */
  minTempC?: number;
  snow: boolean;
  ice: boolean;
  dark: boolean;
  dusk: boolean;
  glare: boolean;
  fog: boolean;
  wind: boolean;
  /** 0..1 grip lost to the tires' temperature (cold summer tires). */
  coldTireLoss: number;
}

export interface DriveRisk {
  driveId: string;
  /** Start time evaluated, ms. */
  startT: number;
  score: number;
  band: RiskBand;
  verdict: RiskVerdict;
  categories: CategoryRisk[];
  overrides: RiskOverride[];
  /** Data that was missing, e.g. "weather". Non-empty = incomplete score. */
  missing: string[];
  flags: ConditionFlags;
  /** Model agreement for the weather during the drive. */
  confidence: ForecastConfidence;
}

export interface RiskSubject {
  drive: SpiritedDrive;
  metrics: RoadMetrics;
  car: CarTraits;
  tires: TireAssumption;
  /** Style exhilaration 0-100 (pushing harder raises the road & car risk a little). */
  exhilaration: number;
  /** Expected drive time, s. */
  timeS: number;
}

export interface RiskConditions {
  /** undefined = weather unavailable. */
  weather?: WeatherData;
  /** NWS alerts that apply to this drive; undefined = alerts unavailable. */
  alerts?: WeatherAlert[];
  /** undefined = traffic unavailable. */
  traffic?: DriveConditionsResponse;
  /** The current time, ms. */
  now: number;
  /** The forecast is still on its way (not failed): says so instead of "couldn't load". */
  weatherLoading?: boolean;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** Probabilistic OR: several independent hazards add up without exceeding 1. */
const combine = (xs: number[]) => 1 - xs.reduce((p, x) => p * (1 - clamp01(x)), 1);
const LAPSE_C_PER_M = 0.0065;

/** When the live traffic data was observed (its fetch time, never later than now): live reports age from here. */
function liveAt(cond: RiskConditions): number {
  const t = cond.traffic ? Date.parse(cond.traffic.fetchedAt) : NaN;
  return Number.isFinite(t) ? Math.min(t, cond.now) : cond.now;
}

interface SamplePoint {
  p: RoutePoint;
  /** Share of the drive done when the car reaches this point, 0..1. */
  frac: number;
  headingDeg: number;
  /** The weather location this point uses (for lingering-rain lookups); -1 without weather. */
  locIndex: number;
  loc?: WeatherLocation;
}

interface Sample extends SamplePoint {
  t: number;
  hour?: WeatherHour;
  /** Altitude-adjusted temperature, °C. */
  tempC?: number;
}

/** ~12 points along the drive (the same for every start time, so they are found once per timeline). */
function samplePoints(drive: SpiritedDrive, weather?: WeatherData): SamplePoint[] {
  const pts = drive.route.points;
  if (!pts.length) return [];
  const len = Math.max(1, drive.route.lengthM || pts[pts.length - 1].distanceM || 1);
  const n = Math.min(12, pts.length);
  const out: SamplePoint[] = [];
  for (let k = 0; k < n; k++) {
    const i = Math.round((k * (pts.length - 1)) / Math.max(1, n - 1));
    const p = pts[i];
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const loc = weather ? nearestLocation(weather, p) : undefined;
    out.push({ p, frac: clamp01(p.distanceM / len), headingDeg: a === b ? 0 : bearingDeg(a, b), locIndex: loc && weather ? weather.locations.indexOf(loc) : -1, loc });
  }
  return out;
}

/** The sample points with the time the car reaches each when it leaves at `startT`, and the weather then. */
function samplesAt(points: SamplePoint[], startT: number, timeS: number): Sample[] {
  return points.map((sp) => {
    const t = startT + timeS * 1000 * sp.frac;
    const hour = hourAt(sp.loc, t);
    let tempC = hour?.tempC;
    if (tempC !== undefined && sp.loc?.elevationM !== undefined && sp.p.elevationM !== undefined) {
      tempC += (sp.loc.elevationM - sp.p.elevationM) * LAPSE_C_PER_M;
    }
    return { ...sp, t, hour, tempC };
  });
}

function rainToWet(mm: number | undefined): number {
  if (mm === undefined || mm < 0.05) return 0;
  return Math.min(1, 0.3 + 0.7 * Math.sqrt(Math.min(mm, 5) / 5));
}

/** 0..0.7 wetness left from the last 6 h of rain (dries slower when cold or humid). */
function lingeringWet(hours: WeatherHour[], t: number): { wet: number; mm: number } {
  let sum = 0;
  let mm = 0;
  for (const h of hours) {
    const ageH = (t - (h.t + HOUR_MS)) / HOUR_MS;
    if (ageH < 0 || ageH > 6 || !h.precipMm) continue;
    const slowDry = (h.tempC !== undefined && h.tempC < 8) || (h.tempC !== undefined && h.dewPointC !== undefined && h.tempC - h.dewPointC < 2);
    sum += h.precipMm * Math.exp(-ageH / (slowDry ? 5 : 2.5));
    mm += h.precipMm;
  }
  return { wet: Math.min(0.7, sum / 2), mm };
}

const fmtF = formatTempF;

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

interface WeatherEval {
  risk: number;
  reasons: string[];
  overrides: RiskOverride[];
  flags: Pick<ConditionFlags, 'wet' | 'minTempC' | 'snow' | 'ice' | 'fog' | 'wind'>;
  confidence: ForecastConfidence;
}

/** Live ice/flooding reports count as a hazard for starts within this many hours of now (they get cleared). */
const REPORTED_HAZARD_HOURS = 2;
/** After that, a live report still adds a caution (no override) up to this many hours ahead. */
const REPORTED_CAUTION_HOURS = 6;

/**
 * Hazards someone reported rather than forecast: TomTom ice/flooding incidents on the drive (fading with time) and
 * NWS alerts in effect during the drive. These apply even when the forecast couldn't load.
 */
function reportedHazards(cond: RiskConditions, startT: number, endT: number, incidents: AreaIncident[], observedAt: number) {
  const factors: Array<[number, string]> = [];
  const overrides: RiskOverride[] = [];
  // Hours between the report and this start (a report fetched an hour ago is already an hour old).
  const hoursAhead = (startT - observedAt) / HOUR_MS;
  const later = hoursAhead > REPORTED_HAZARD_HOURS;
  const ice = hoursAhead <= REPORTED_CAUTION_HOURS ? incidents.find((i) => i.category === 'ice') : undefined;
  if (ice) {
    if (later) factors.push([0.5, `Ice reported on the drive now: ${ice.description} (may be cleared by then).`]);
    else {
      factors.push([0.95, `Ice reported on the drive: ${ice.description}.`]);
      overrides.push({ key: 'ice', text: `Ice reported on the drive: ${ice.description}.` });
    }
  }
  const flood = hoursAhead <= REPORTED_CAUTION_HOURS ? incidents.find((i) => i.category === 'flooding') : undefined;
  if (flood) {
    if (later) factors.push([0.6, `Flooding reported on the drive now: ${flood.description} (may have drained by then).`]);
    else {
      factors.push([1, `Flooding reported on the drive: ${flood.description}.`]);
      overrides.push({ key: 'flooding', text: `Flooding reported on the drive: ${flood.description}.` });
    }
  }
  for (const a of cond.alerts ?? []) {
    if (!alertActiveAt(a, startT, endT)) continue;
    if (a.drivingWarning) {
      factors.push([1, `${a.event} in effect (National Weather Service).`]);
      overrides.push({ key: 'warning', text: `${a.event} in effect for this area (National Weather Service).` });
    } else if (a.severity === 'Severe' || a.severity === 'Extreme') {
      factors.push([0.5, `${a.event} in effect (National Weather Service).`]);
    } else if (/advisory/i.test(a.event) && /(winter|fog|wind|freez|frost|snow|flood|ice|dust)/i.test(a.event)) {
      factors.push([0.4, `${a.event} in effect (National Weather Service).`]);
    }
  }
  return { factors, overrides, reportedIce: Boolean(ice && !later) };
}

function evalWeather(samples: Sample[], cond: RiskConditions, startT: number, endT: number, incidents: AreaIncident[], observedAt: number): WeatherEval {
  const weather = cond.weather!;
  const factors: Array<[number, string]> = [];
  const overrides: RiskOverride[] = [];
  let wetNow = 0;
  let wetLinger = 0;
  let lingerMm = 0;
  let maxPrecip = 0;
  let minTemp: number | undefined;
  let snowNow = false;
  let snowOnRoad = false;
  let snowCm = 0;
  let minVis: number | undefined;
  let fogCode = false;
  let maxGust = 0;
  let thunder = false;
  let freezingRain = false;
  let worstConf: ForecastConfidence = 'high';
  const confRank = { high: 0, medium: 1, low: 2 } as const;

  for (const s of samples) {
    const h = s.hour;
    if (!h) continue;
    const loc = weather.locations[s.locIndex];
    const recent = hoursBetween(loc, s.t - 12 * HOUR_MS, s.t);
    const c = confidenceOf(h);
    if (h.t >= cond.now - HOUR_MS && confRank[c] > confRank[worstConf]) worstConf = c;
    const precip = h.precipMm ?? 0;
    maxPrecip = Math.max(maxPrecip, precip);
    let wet = rainToWet(precip);
    if (h.condition === 'drizzle') wet = Math.max(wet, 0.35);
    if (h.condition === 'rain') wet = Math.max(wet, 0.5);
    wetNow = Math.max(wetNow, wet);
    const linger = lingeringWet(recent, s.t);
    if (linger.wet > wetLinger) {
      wetLinger = linger.wet;
      lingerMm = linger.mm;
    }
    if (s.tempC !== undefined) minTemp = minTemp === undefined ? s.tempC : Math.min(minTemp, s.tempC);
    if ((h.snowCm ?? 0) > 0.05 || h.condition === 'snow') snowNow = true;
    const recentSnow = recent.reduce((acc, x) => acc + (x.snowCm ?? 0), 0);
    if (recentSnow >= 1 && (s.tempC ?? 0) <= 2) {
      snowOnRoad = true;
      snowCm = Math.max(snowCm, recentSnow);
    }
    if (h.visibilityM !== undefined) minVis = minVis === undefined ? h.visibilityM : Math.min(minVis, h.visibilityM);
    if (h.condition === 'fog') fogCode = true;
    maxGust = Math.max(maxGust, h.gustKmh ?? 0);
    if (h.condition === 'thunder' || h.condition === 'hail') thunder = true;
    if (h.condition === 'freezing-rain') freezingRain = true;
  }

  const wet = Math.max(wetNow, wetLinger);
  if (wetNow >= 0.3) {
    factors.push([wetNow, `Rain during the drive (up to ${formatRainIn(maxPrecip)} an hour): wet roads, longer stopping distances.`]);
  } else if (wetLinger >= 0.15) {
    factors.push([wetLinger, `Rain earlier (${formatRainIn(lingerMm)} in the last 6 h): roads may still be wet, especially in shaded corners.`]);
  }

  // Ice: freezing rain, or freezing air on a wet or snowy road.
  const wetOrSnow = wet >= 0.15 || snowNow || snowOnRoad;
  let ice = false;
  if (freezingRain) {
    ice = true;
    factors.push([1, 'Freezing rain: glaze ice on the road.']);
    overrides.push({ key: 'ice', text: 'Freezing rain forecast during the drive: roads will be icy.' });
  } else if (minTemp !== undefined && minTemp <= 1 && wetOrSnow) {
    ice = true;
    factors.push([0.95, `About ${fmtF(minTemp)} on a wet road: ice is likely.`]);
    overrides.push({ key: 'ice', text: `Freezing temperatures (${fmtF(minTemp)}) on wet roads: ice is likely.` });
  } else if (minTemp !== undefined && minTemp <= 3 && wetOrSnow) {
    factors.push([0.6, `Near freezing (${fmtF(minTemp)}) on a damp road: black ice possible on bridges and shaded corners.`]);
  } else if (minTemp !== undefined && minTemp <= 0) {
    factors.push([0.3, `Below freezing (${fmtF(minTemp)}): watch for frost and leftover ice in the shade.`]);
  }
  const forecastIce = ice;
  const reported = reportedHazards(cond, startT, endT, incidents, observedAt);
  if (reported.reportedIce) ice = true;

  if (snowNow) factors.push([0.8, 'Snow falling during the drive.']);
  else if (snowOnRoad) factors.push([0.7, `About ${formatSnowIn(snowCm)} of snow in the last 12 h: snow or slush likely on the road.`]);

  if (minVis !== undefined && minVis < 1000) {
    const ft = Math.round(metersToFeet(minVis) / 50) * 50;
    if (minVis < 200) {
      factors.push([1, `Dense fog: visibility down to about ${ft} ft.`]);
      overrides.push({ key: 'fog', text: `Dense fog: visibility down to about ${ft} ft.` });
    } else {
      factors.push([minVis < 400 ? 0.75 : 0.5, `Fog: visibility down to about ${ft < 1000 ? `${ft} ft` : `${(minVis / 1609).toFixed(1)} mi`}.`]);
    }
  } else if (fogCode) {
    factors.push([0.55, 'Fog forecast: reduced visibility.']);
  }

  if (maxGust >= 50) {
    const mph = Math.round(kmhToMph(maxGust));
    factors.push([maxGust >= 80 ? 0.9 : maxGust >= 65 ? 0.6 : 0.3, `Gusts up to ${mph} mph: expect sudden pushes and debris on the road.`]);
  }

  if (thunder) {
    factors.push([1, 'Thunderstorms: lightning, downpours and possible hail.']);
    overrides.push({ key: 'thunder', text: 'Thunderstorms forecast during the drive.' });
  }

  // Reported ice/flooding and NWS alerts. When the forecast already explains ice, a reported-ice line would repeat it.
  for (const f of reported.factors) if (!(forecastIce && f[1].startsWith('Ice reported'))) factors.push(f);
  overrides.push(...reported.overrides);

  if (!factors.length) {
    const h = samples.find((s) => s.hour)?.hour;
    const desc = h?.condition ? CONDITION_TEXT[h.condition] : 'Dry';
    factors.push([0, `${desc}${minTemp !== undefined ? `, about ${fmtF(minTemp)}` : ''}: no weather hazards expected.`]);
  }
  factors.sort((a, b) => b[0] - a[0]);
  return {
    risk: Math.round(combine(factors.map((f) => f[0])) * 100),
    reasons: factors.map((f) => f[1]),
    overrides,
    flags: { wet, minTempC: minTemp, snow: snowNow || snowOnRoad, ice, fog: fogCode || (minVis !== undefined && minVis < 1000), wind: maxGust >= 50 },
    confidence: worstConf,
  };
}

interface TrafficEval {
  risk: number;
  reasons: string[];
  overrides: RiskOverride[];
}

/** Incident categories that are about traffic (ice and flooding count under weather). */
const TRAFFIC_INCIDENT: Partial<Record<AreaIncident['category'], [number, string]>> = {
  accident: [0.6, 'Accident'],
  jam: [0.4, 'Traffic jam'],
  'lane-closed': [0.35, 'Lane closed'],
  roadworks: [0.3, 'Roadworks'],
  'broken-down': [0.25, 'Broken-down vehicle'],
  dangerous: [0.5, 'Dangerous conditions'],
  fog: [0.3, 'Fog reported'],
  rain: [0.25, 'Heavy rain reported'],
  wind: [0.25, 'Strong wind reported'],
  other: [0.2, 'Traffic incident'],
};

function evalTraffic(
  drive: SpiritedDrive,
  traffic: DriveConditionsResponse,
  startT: number,
  observedAt: number,
  hourStartMs: number,
  incidents: AreaIncident[],
): TrafficEval {
  const factors: Array<[number, string]> = [];
  const overrides: RiskOverride[] = [];
  const hoursAhead = (startT - observedAt) / HOUR_MS;
  // Live data describes when it was fetched; it fades out over the next two hours (crashes get cleared, jams ease).
  const liveWeight = hoursAhead <= 1 ? 1 : hoursAhead <= 2 ? 0.5 : 0;

  const idx = Math.floor((startT - hourStartMs) / HOUR_MS);
  const busy = traffic.busyness[drive.id]?.[Math.max(0, idx)];
  if (busy !== undefined) {
    const level = busy >= 0.6 ? 'Busy' : busy >= 0.35 ? 'Moderate' : 'Light';
    factors.push([0.7 * busy, `${level} traffic expected at this hour on these roads${busy >= 0.35 ? ': more cars, riders and cyclists to share them with' : ''}.`]);
  }

  if (liveWeight > 0) {
    const live = traffic.traffic.find((t) => t.driveId === drive.id);
    if (live?.closed) {
      overrides.push({ key: 'closure', text: `Part of the drive is closed right now${live.worst ? ` (${live.worst})` : ''}.` });
      // A closure incident below names the same closure in more detail; otherwise say it here.
      if (!incidents.some((i) => i.category === 'road-closed')) {
        factors.push([1, `Road closed on part of the drive right now${live.worst ? ` (${live.worst})` : ''}.`]);
      }
    }
    if (live?.liveDelayS !== undefined && live.liveTravelTimeS) {
      const ratio = live.liveDelayS / Math.max(60, live.liveTravelTimeS - live.liveDelayS);
      if (live.liveDelayS >= 120) {
        factors.push([liveWeight * clamp01(ratio * 2), `Live traffic adds about ${Math.round(live.liveDelayS / 60)} min${live.worst ? ` (${live.worst})` : ''}.`]);
      }
    }
    if (live?.congestedShare !== undefined && live.congestedShare >= 0.05) {
      factors.push([liveWeight * 0.8 * live.congestedShare, `About ${Math.round(live.congestedShare * 100)}% of the drive is in slow traffic right now.`]);
    }
    for (const inc of incidents) {
      if (inc.category === 'road-closed') {
        if (!overrides.some((o) => o.key === 'closure')) overrides.push({ key: 'closure', text: `Road closed on the drive: ${inc.description}.` });
        factors.push([1, `Road closed: ${inc.description}.`]);
        continue;
      }
      const w = TRAFFIC_INCIDENT[inc.category];
      if (w) factors.push([liveWeight * w[0], `${inc.description}${liveWeight < 1 ? ' (reported now; may clear)' : ''}.`]);
    }
  }

  factors.sort((a, b) => b[0] - a[0]);
  return {
    risk: Math.round(combine(factors.map((f) => f[0])) * 100),
    reasons: factors.filter((f) => f[0] > 0 || factors.length === 1).map((f) => f[1]),
    overrides,
  };
}

interface LightEval {
  risk: number;
  reasons: string[];
  flags: Pick<ConditionFlags, 'dark' | 'dusk' | 'glare'>;
}

function evalLight(samples: Sample[], m: RoadMetrics, rural: number): LightEval {
  let night = 0;
  let twilight = 0;
  let glare = 0;
  const values: number[] = [];
  for (const s of samples) {
    const sun = sunPosition(s.p, s.t);
    const lvl = lightLevel(sun.elevationDeg);
    let v = 0;
    if (lvl === 'night') {
      night++;
      v = 0.55 + 0.35 * m.tightN + 0.1 * rural;
    } else if (lvl === 'twilight') {
      twilight++;
      v = 0.35 + 0.2 * rural;
    } else if (glareAt(sun, s.headingDeg)) {
      glare++;
      v = 0.5;
    }
    values.push(clamp01(v));
  }
  const n = Math.max(1, samples.length);
  const max = values.length ? Math.max(...values) : 0;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const reasons: string[] = [];
  if (night) {
    reasons.push(
      night === n
        ? `Dark for the whole drive${m.tightN >= 0.3 ? ': tight corners are much harder to read at night' : ''}.`
        : `Dark for about ${Math.round((night / n) * 100)}% of the drive.`,
    );
  }
  if (twilight) reasons.push(`Dusk or dawn on part of the drive${rural >= 0.4 ? ': deer and other wildlife are most active then' : ''}.`);
  if (glare) reasons.push('Low sun straight ahead on some stretches: glare can hide corners and oncoming cars.');
  if (!reasons.length) reasons.push('Daylight the whole way.');
  return { risk: Math.round(100 * (0.5 * max + 0.5 * mean)), reasons, flags: { dark: night > 0, dusk: twilight > 0, glare: glare > 0 } };
}

interface RoadEval {
  risk: number;
  reasons: string[];
  coldTireLoss: number;
}

function evalRoad(subject: RiskSubject, flags: Pick<ConditionFlags, 'wet' | 'minTempC' | 'snow'>, weatherKnown: boolean): RoadEval {
  const { metrics: m, car, tires, exhilaration } = subject;
  const reasons: string[] = [];
  const base = clamp01(0.45 * m.tightN + 0.25 * m.descentSeverity + (m.hairpins ? 0.1 : 0) + 0.6 * m.unpaved);
  if (m.tightN >= 0.4) reasons.push(m.hairpins ? 'Tight, technical road with hairpins: little room for mistakes.' : 'Tight, technical corners: little room for mistakes.');
  if (m.steepDescent) reasons.push(`Long, steep descents (up to ${Math.round(m.gradePct)}%).`);
  if (m.unpaved > 0.02) reasons.push('Has unpaved stretches: loose surface, less grip.');

  let mismatch = 0;
  if (car.lowAgility && m.tightN >= 0.3) {
    mismatch += 0.15 * m.tightN;
    reasons.push(`Your ${car.model} is big for tight corners: slow right down for them.`);
  }
  if (car.heavy && m.steepDescent) {
    mismatch += 0.12;
    reasons.push(`Heavy vehicle (${car.weightText}) on long descents: brakes can overheat.`);
  }
  if (car.longBody && m.hairpins) mismatch += 0.08;

  const wet = flags.wet;
  const coldLoss = flags.minTempC !== undefined ? coldGripLoss(tires.kind, flags.minTempC) : 0;
  const snowLoss = flags.snow ? snowGripLoss(tires.kind) : 0;
  const grip = combine([0.5 * wet, coldLoss, snowLoss]);
  if (coldLoss >= 0.2 && flags.minTempC !== undefined) {
    reasons.unshift(
      `${tires.kind === 'performance' ? 'Performance (summer) tires' : `${tireKindText(tires.kind)} tires`} at ${fmtF(flags.minTempC)}: the rubber goes hard below about 45°F and grips far less. Tires matter more than anything else for grip.`,
    );
  }
  if (snowLoss >= 0.5) reasons.unshift(`Snow on ${tireKindText(tires.kind)} tires: very little grip. Winter tires make the biggest difference here.`);
  else if (snowLoss > 0) reasons.unshift('Snow on the road: even with good tires, allow far more room to stop.');

  // Power and traction: lots of power through one axle on a slippery road.
  let traction = 0;
  if ((wet >= 0.3 || coldLoss >= 0.2 || flags.snow) && !car.allWheel && car.powerClass === 'high') {
    traction = car.drivetrain === 'rwd' ? 0.15 : 0.1;
    const why = wet >= 0.3 || flags.snow ? 'on a slippery road' : 'on cold tires';
    reasons.push(
      car.drivetrain === 'rwd'
        ? `Lots of power through the rear wheels ${why}: the tail can step out on throttle.`
        : `Lots of power through the front wheels ${why}: expect wheelspin and push wide on throttle.`,
    );
  }
  if (wet >= 0.3 && m.tightN >= 0.3) reasons.unshift('Wet, tight corners: grip is much lower, so brake earlier and keep inputs smooth.');

  const exh = clamp01(exhilaration / 100);
  const raw = base * 0.45 * (1 + 1.2 * grip) + mismatch + grip * 0.3 * (0.4 + m.tightN) + traction;
  const scaled = clamp01(raw * (0.85 + 0.3 * exh));
  if (exh >= 0.7 && scaled >= 0.25) reasons.push('Your spirited style adds a little risk: leave extra margin today.');
  if (!weatherKnown) reasons.push("Weather unknown: this doesn't include wet or cold roads.");
  if (!reasons.length) reasons.push(`An easy road for your ${car.model}.`);
  return { risk: Math.round(scaled * 100), reasons, coldTireLoss: coldLoss };
}

// ---------------------------------------------------------------------------
// The score
// ---------------------------------------------------------------------------

/** The incidents that sit on this drive. */
export function incidentsOnDrive(traffic: DriveConditionsResponse | undefined, driveId: string): AreaIncident[] {
  return traffic ? traffic.incidents.filter((i) => i.onDrives.some((o) => o.driveId === driveId)) : [];
}

/**
 * One start time scored before the driver's weights are applied (the expensive part). Weights only combine these, so
 * changing them re-weighs a timeline without re-evaluating it (`weighRisk`).
 */
export interface RawDriveRisk {
  driveId: string;
  startT: number;
  raw: Record<SafetyCategory, { risk: number; reasons: string[]; available: boolean }>;
  overrides: RiskOverride[];
  missing: string[];
  flags: ConditionFlags;
  confidence: ForecastConfidence;
}

/** Work shared by every start time of one drive under one set of conditions. */
interface DriveContext {
  points: SamplePoint[];
  incidents: AreaIncident[];
  /** When the live data was observed, ms (see liveAt). */
  observedAt: number;
  /** traffic.hourStart, ms. */
  hourStartMs: number;
}

function driveContext(drive: SpiritedDrive, cond: RiskConditions): DriveContext {
  return {
    points: samplePoints(drive, cond.weather),
    incidents: incidentsOnDrive(cond.traffic, drive.id),
    observedAt: liveAt(cond),
    hourStartMs: cond.traffic ? Date.parse(cond.traffic.hourStart) : NaN,
  };
}

function evaluateStart(subject: RiskSubject, cond: RiskConditions, startT: number, ctx: DriveContext): RawDriveRisk {
  const { drive } = subject;
  const endT = startT + subject.timeS * 1000;
  const samples = samplesAt(ctx.points, startT, subject.timeS);
  const weatherKnown = Boolean(cond.weather) && samples.some((s) => s.hour);
  const { incidents, observedAt } = ctx;
  const missing: string[] = [];
  const overrides: RiskOverride[] = [];
  const rural = clamp01(drive.character.ruralShare);

  let weather: WeatherEval | undefined;
  let reportedOnly: string[] | undefined;
  if (weatherKnown) {
    weather = evalWeather(samples, cond, startT, endT, incidents, observedAt);
    overrides.push(...weather.overrides);
    if (cond.alerts === undefined) missing.push('weather alerts');
  } else {
    missing.push('weather');
    // No forecast, but reported hazards (NWS warnings, ice or flooding on the drive) still force High.
    const reported = reportedHazards(cond, startT, endT, incidents, observedAt);
    overrides.push(...reported.overrides);
    if (reported.factors.length) reportedOnly = reported.factors.sort((a, b) => b[0] - a[0]).map((f) => f[1]);
  }

  let traffic: TrafficEval | undefined;
  if (cond.traffic) {
    traffic = evalTraffic(drive, cond.traffic, startT, observedAt, ctx.hourStartMs, incidents);
    overrides.push(...traffic.overrides);
  } else missing.push('traffic');

  const light = evalLight(samples, subject.metrics, rural);
  const road = evalRoad(subject, { wet: weather?.flags.wet ?? 0, minTempC: weather?.flags.minTempC, snow: weather?.flags.snow ?? false }, weatherKnown);

  return {
    driveId: drive.id,
    startT,
    raw: {
      weather: weather
        ? { risk: weather.risk, reasons: weather.reasons, available: true }
        : {
            risk: 0,
            reasons: [cond.weatherLoading ? 'Still loading the weather forecast.' : "Couldn't load the weather forecast.", ...(reportedOnly ?? [])],
            available: false,
          },
      traffic: traffic ? { risk: traffic.risk, reasons: traffic.reasons, available: true } : { risk: 0, reasons: ["Couldn't load traffic."], available: false },
      light: { risk: light.risk, reasons: light.reasons, available: true },
      road: { risk: road.risk, reasons: road.reasons, available: true },
    },
    overrides: overrides.filter((o, i) => overrides.findIndex((x) => x.key === o.key) === i),
    missing,
    flags: {
      wet: weather?.flags.wet ?? 0,
      minTempC: weather?.flags.minTempC,
      snow: weather?.flags.snow ?? false,
      ice: weather?.flags.ice ?? false,
      fog: weather?.flags.fog ?? false,
      wind: weather?.flags.wind ?? false,
      ...light.flags,
      coldTireLoss: road.coldTireLoss,
    },
    confidence: weather?.confidence ?? 'low',
  };
}

/** Applies the driver's weights to one evaluated start time. Cheap. */
export function weighRisk(r: RawDriveRisk, weights: SafetyWeights): DriveRisk {
  const { raw, overrides, missing } = r;
  const availableWeight = SAFETY_CATEGORIES.reduce((s, c) => s + (raw[c].available ? weights[c] : 0), 0);
  const categories: CategoryRisk[] = SAFETY_CATEGORIES.map((c) => {
    const x = raw[c];
    const points = x.available ? (x.risk * weights[c]) / 100 : 0;
    return { category: c, risk: x.risk, weight: weights[c], points: Math.round(points * 10) / 10, reasons: x.reasons, available: x.available };
  });
  // Missing categories don't count as zero risk: the score is the weighted mean of what is known.
  const weighted = availableWeight > 0 ? categories.reduce((s, c) => s + c.points, 0) * (100 / availableWeight) : 0;
  const score = Math.round(overrides.length ? Math.max(weighted, OVERRIDE_FLOOR) : weighted);
  const band = overrides.length ? 'high' : bandOf(score);
  let verdict: RiskVerdict = band === 'high' ? 'not-advised' : band === 'elevated' ? 'care' : 'go';
  if (verdict === 'go' && missing.some((x) => x === 'weather' || x === 'traffic')) verdict = 'unknown';

  return {
    driveId: r.driveId,
    startT: r.startT,
    score: Math.min(100, score),
    band,
    verdict,
    categories,
    overrides,
    missing,
    flags: r.flags,
    confidence: r.confidence,
  };
}

export function scoreDriveRisk(subject: RiskSubject, cond: RiskConditions, weights: SafetyWeights, startT: number): DriveRisk {
  return weighRisk(evaluateStart(subject, cond, startT, driveContext(subject.drive, cond)), weights);
}

// ---------------------------------------------------------------------------
// Timeline and best windows
// ---------------------------------------------------------------------------

export const TIMELINE_HOURS = 48;

/**
 * Risk for leaving now, then at the top of each following hour, for as long as the whole drive still ends inside
 * the 48 h horizon, before weights (see `weighRisk`). Entry 0 is "leave now".
 */
export function rawRiskTimeline(subject: RiskSubject, cond: RiskConditions): RawDriveRisk[] {
  const ctx = driveContext(subject.drive, cond);
  const out: RawDriveRisk[] = [evaluateStart(subject, cond, cond.now, ctx)];
  const firstHour = Math.floor(cond.now / HOUR_MS) * HOUR_MS + HOUR_MS;
  const horizon = cond.now + TIMELINE_HOURS * HOUR_MS;
  for (let t = firstHour; t + subject.timeS * 1000 <= horizon; t += HOUR_MS) out.push(evaluateStart(subject, cond, t, ctx));
  return out;
}

/** The weighted timeline: entry 0 is "leave now", then each following hour. */
export function riskTimeline(subject: RiskSubject, cond: RiskConditions, weights: SafetyWeights): DriveRisk[] {
  return rawRiskTimeline(subject, cond).map((r) => weighRisk(r, weights));
}

export interface RiskWindow {
  /** First and last start time in the window, ms. */
  from: number;
  to: number;
  /** Lowest score in the window and its band. */
  score: number;
  band: RiskBand;
}

const acceptable = (r: DriveRisk) => !r.overrides.length && (r.band === 'low' || r.band === 'moderate');

/** How far above the best score a start time can be and still belong to the "safest" window around it. */
export const WINDOW_SLACK = 8;

/**
 * The window around the best start (entry i): the contiguous acceptable start times scoring within WINDOW_SLACK of it,
 * and only those that pass `within` (e.g. the same local day). A long acceptable stretch is not one "safest" window.
 */
function runAround(timeline: DriveRisk[], i: number, within: (r: DriveRisk) => boolean = () => true): RiskWindow {
  const best = timeline[i];
  const fits = (r: DriveRisk) => acceptable(r) && !r.missing.includes('weather') && within(r) && r.score <= best.score + WINDOW_SLACK;
  let a = i;
  let b = i;
  while (a > 0 && fits(timeline[a - 1])) a--;
  while (b < timeline.length - 1 && fits(timeline[b + 1])) b++;
  return { from: timeline[a].startT, to: timeline[b].startT, score: best.score, band: best.band };
}

export interface BestTimes {
  now: DriveRisk;
  /** Best acceptable window starting later today (local day), if any. */
  today?: RiskWindow;
  /** Best acceptable window in the next 48 h, if any. */
  next48h?: RiskWindow;
  /** When nothing is acceptable: the lowest-risk start time that has a forecast (none when the weather is missing). */
  leastRisky?: DriveRisk;
}

const dayFormats = new Map<string, Intl.DateTimeFormat | null>();

/** Day key (yyyy-mm-dd) in a time zone (UTC date when the zone is unknown to this browser). */
export function localDay(t: number, timeZone?: string): string {
  const key = timeZone ?? '';
  let f = dayFormats.get(key);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    } catch {
      f = null;
    }
    dayFormats.set(key, f);
  }
  return f ? f.format(new Date(t)) : new Date(t).toISOString().slice(0, 10);
}

/**
 * The safest times to go: the lowest-scoring acceptable start (no severe hazard, Low or Moderate) today and over the
 * next 48 h. Incomplete entries (missing weather) never count as acceptable.
 */
export function bestTimes(timeline: DriveRisk[], timeZone?: string): BestTimes | undefined {
  if (!timeline.length) return undefined;
  const now = timeline[0];
  // Without weather a score is only low because half of it is unknown.
  const forecast = timeline.filter((r) => !r.missing.includes('weather'));
  const ok = (r: DriveRisk) => acceptable(r) && !r.missing.includes('weather');
  const pick = (xs: DriveRisk[]) => xs.reduce<DriveRisk | undefined>((m, r) => (ok(r) && (!m || r.score < m.score) ? r : m), undefined);
  // Start times only increase, so "today" is a prefix of the timeline: find where it ends once.
  const today = localDay(now.startT, timeZone);
  let todayEnd = 1;
  while (todayEnd < timeline.length && localDay(timeline[todayEnd].startT, timeZone) === today) todayEnd++;
  const tomorrowT = todayEnd < timeline.length ? timeline[todayEnd].startT : Infinity;
  const isToday = (r: DriveRisk) => r.startT < tomorrowT;
  const bestToday = pick(timeline.filter(isToday));
  const bestAll = pick(timeline);
  return {
    now,
    ...(bestToday ? { today: runAround(timeline, timeline.indexOf(bestToday), isToday) } : {}),
    ...(bestAll ? { next48h: runAround(timeline, timeline.indexOf(bestAll)) } : {}),
    ...(!bestAll && forecast.length ? { leastRisky: forecast.reduce((m, r) => (r.score < m.score ? r : m)) } : {}),
  };
}
