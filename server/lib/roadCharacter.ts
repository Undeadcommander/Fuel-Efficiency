/**
 * Objective, vehicle-independent description of how good a drive's roads are to drive (WORKSTREAM D, server).
 * Pure functions over a RouteCandidate: corners (count, radius), elevation, road kinds, posted limits and stops,
 * a 0-100 fun score used to rank drives, and the drive's best stretches ("highlights").
 * The client personalizes these numbers for a specific car (src/engine/drives/personalize.ts).
 */
import { bearingDeg, pointAtDistance } from '../../src/shared/geo';
import { M_PER_FOOT, M_PER_MILE, mphToMs, msToMph } from '../../src/shared/units';
import type { DriveHighlight, DriveHighlightKind, RoadCharacter, RoadKind, RouteCandidate, RoutePoint } from '../../src/shared/types';
import { shortRoadName, type RoadStretch } from './routingShared';

/** Geometry is resampled this often: fine enough for hairpins, coarse enough that polyline jitter doesn't count. */
export const SAMPLE_SPACING_M = 20;
/** Per-sample heading changes below this are treated as straight (noise). */
const STRAIGHT_TURN_DEG = 1.5;
/** A bend counts as a corner once it turns this much in total. */
export const CORNER_MIN_DEG = 30;
/** Straight samples allowed inside one corner (a short straight between two halves of the same bend). */
const CORNER_GAP_SAMPLES = 2;
export const TIGHT_RADIUS_M = 60;
export const SWEEPER_MAX_RADIUS_M = 300;
/** Corners this close to a turn instruction are junction turns, not bends in the road. */
const JUNCTION_RADIUS_M = 45;
/** The flowing back-road band: 35-55 mph posted (with rounding slack). */
const FLOW_BAND_MS = { min: mphToMs(35) - 0.3, max: mphToMs(55) + 0.3 };
const ELEVATION_STEP_M = 100;
const GRADE_WINDOW_M = 200;

export interface Corner {
  /** Distance along the route of the corner's middle, m. */
  atM: number;
  startM: number;
  endM: number;
  /** Total heading change, degrees (absolute). */
  turnDeg: number;
  /** Approximate radius, m (arc length / turn angle). */
  radiusM: number;
}

interface Sample {
  d: number;
  lat: number;
  lng: number;
  elevationM?: number;
}

/** Monotonic interpolation cursor over route points (resets on backward queries). */
function pointCursor(points: RoutePoint[]): (d: number) => RoutePoint {
  let i = 0;
  let lastD = -Infinity;
  const last = points.length - 1;
  return (d: number) => {
    if (d < lastD) i = 0;
    lastD = d;
    if (d <= points[0].distanceM) i = 0;
    else {
      while (i < last && points[i + 1].distanceM <= d) i++;
    }
    const a = points[i];
    const b = points[Math.min(i + 1, last)];
    const span = b.distanceM - a.distanceM;
    const t = span > 0 ? Math.min(1, Math.max(0, (d - a.distanceM) / span)) : 0;
    const elev =
      a.elevationM !== undefined && b.elevationM !== undefined ? a.elevationM + (b.elevationM - a.elevationM) * t : a.elevationM;
    return {
      lat: a.lat + (b.lat - a.lat) * t,
      lng: a.lng + (b.lng - a.lng) * t,
      distanceM: d,
      ...(elev !== undefined ? { elevationM: elev } : {}),
    };
  };
}

function resample(route: RouteCandidate, spacing = SAMPLE_SPACING_M): Sample[] {
  const pts = route.points;
  if (pts.length < 2) return pts.map((p) => ({ d: p.distanceM, lat: p.lat, lng: p.lng, elevationM: p.elevationM }));
  const total = pts[pts.length - 1].distanceM;
  const at = pointCursor(pts);
  const out: Sample[] = [];
  for (let d = 0; d <= total; d += spacing) {
    const p = at(d);
    out.push({ d, lat: p.lat, lng: p.lng, elevationM: p.elevationM });
  }
  if (out[out.length - 1].d < total) {
    const p = pts[pts.length - 1];
    out.push({ d: total, lat: p.lat, lng: p.lng, elevationM: p.elevationM });
  }
  return out;
}

const wrap180 = (x: number) => ((((x + 180) % 360) + 360) % 360) - 180;

/** Signed heading change at each interior sample, degrees (index i = change between segment i-1 and i). */
function turns(samples: Sample[]): number[] {
  const headings: number[] = [];
  for (let i = 1; i < samples.length; i++) headings.push(bearingDeg(samples[i - 1], samples[i]));
  const out: number[] = [0];
  for (let i = 1; i < headings.length; i++) out.push(wrap180(headings[i] - headings[i - 1]));
  return out;
}

/** Distances of turn instructions (junction turns), so they are not counted as bends. */
function junctionDistances(route: RouteCandidate): number[] {
  const skip = new Set(['depart', 'arrive', 'straight', 'waypoint']);
  return route.maneuvers.filter((m) => !skip.has(m.type)).map((m) => m.distanceM);
}

/** The route's corners: runs of same-direction turning that add up to >= CORNER_MIN_DEG, junction turns excluded. */
export function findCorners(route: RouteCandidate, samples = resample(route), precomputedTurns?: number[]): Corner[] {
  if (samples.length < 3) return [];
  const t = precomputedTurns ?? turns(samples);
  const junctions = junctionDistances(route);
  const nearJunction = (d: number) => junctions.some((j) => Math.abs(j - d) <= JUNCTION_RADIUS_M);
  const corners: Corner[] = [];
  let i = 1;
  while (i < t.length) {
    if (Math.abs(t[i]) < STRAIGHT_TURN_DEG) {
      i++;
      continue;
    }
    const sign = Math.sign(t[i]);
    let sum = 0;
    let last = i;
    let gap = 0;
    let j = i;
    for (; j < t.length; j++) {
      if (Math.abs(t[j]) < STRAIGHT_TURN_DEG) {
        if (++gap > CORNER_GAP_SAMPLES) break;
        continue;
      }
      if (Math.sign(t[j]) !== sign) break;
      gap = 0;
      sum += t[j];
      last = j;
    }
    const turnDeg = Math.abs(sum);
    if (turnDeg >= CORNER_MIN_DEG) {
      // Turn sample k sits at samples[k] (between segments k-1 and k): the bend spans those samples.
      const startM = samples[i].d;
      const endM = samples[last].d;
      const arc = Math.max(SAMPLE_SPACING_M, endM - startM + SAMPLE_SPACING_M);
      const atM = (startM + endM) / 2;
      if (!nearJunction(atM)) corners.push({ atM, startM, endM, turnDeg, radiusM: arc / ((turnDeg * Math.PI) / 180) });
    }
    i = last + 1;
  }
  return corners;
}

/** Total heading change per km (noise excluded), degrees. */
function curvatureDegPerKm(t: number[], lengthM: number): number {
  let sum = 0;
  for (const x of t) if (Math.abs(x) >= STRAIGHT_TURN_DEG) sum += Math.abs(x);
  return lengthM > 0 ? sum / (lengthM / 1000) : 0;
}

interface ElevationStats {
  known: boolean;
  /** Elevation every ELEVATION_STEP_M (lightly smoothed), or [] when unknown. */
  series: number[];
  gainM: number;
  rangeM: number;
  maxGradePct: number;
}

function elevationStats(route: RouteCandidate): ElevationStats {
  const pts = route.points;
  const withElev = pts.filter((p) => typeof p.elevationM === 'number' && Number.isFinite(p.elevationM)).length;
  const lengthM = pts.at(-1)?.distanceM ?? 0;
  if (pts.length < 2 || withElev < pts.length * 0.8 || lengthM < ELEVATION_STEP_M) return { known: false, series: [], gainM: 0, rangeM: 0, maxGradePct: 0 };
  const at = pointCursor(pts);
  const raw: number[] = [];
  for (let d = 0; d <= lengthM; d += ELEVATION_STEP_M) raw.push(at(d).elevationM ?? NaN);
  // Fill gaps from neighbours, then a 3-point moving average so DEM noise doesn't read as climbing.
  for (let i = 0; i < raw.length; i++) if (!Number.isFinite(raw[i])) raw[i] = i > 0 ? raw[i - 1] : (raw.find(Number.isFinite) ?? 0);
  const series = raw.map((_, i) => {
    const a = raw[Math.max(0, i - 1)];
    const b = raw[i];
    const c = raw[Math.min(raw.length - 1, i + 1)];
    return (a + b + c) / 3;
  });
  let gain = 0;
  for (let i = 1; i < series.length; i++) gain += Math.max(0, series[i] - series[i - 1]);
  const rangeM = Math.max(...series) - Math.min(...series);
  const w = Math.round(GRADE_WINDOW_M / ELEVATION_STEP_M);
  let maxGrade = 0;
  for (let i = w; i < series.length; i++) maxGrade = Math.max(maxGrade, Math.abs(series[i] - series[i - w]) / GRADE_WINDOW_M);
  return { known: true, series, gainM: gain, rangeM, maxGradePct: Math.min(25, maxGrade * 100) };
}

/** Base road kind at each distance (motorway / urban / rural), plus whether it is unpaved. */
function roadKindLookup(route: RouteCandidate): (d: number) => { kind: 'motorway' | 'urban' | 'rural'; unpaved: boolean } {
  const base = route.roadSections.filter((s) => s.kind === 'motorway' || s.kind === 'urban' || s.kind === 'rural');
  const unpaved = route.roadSections.filter((s) => s.kind === 'unpaved');
  let bi = 0;
  let ui = 0;
  let lastD = -Infinity;
  return (d) => {
    if (d < lastD) bi = ui = 0;
    lastD = d;
    while (bi < base.length - 1 && base[bi].endDistanceM <= d) bi++;
    while (ui < unpaved.length - 1 && unpaved[ui].endDistanceM <= d) ui++;
    const b = base[bi];
    const u = unpaved[ui];
    const kind = (b && d >= b.startDistanceM && d < b.endDistanceM ? b.kind : 'rural') as Extract<RoadKind, 'motorway' | 'urban' | 'rural'>;
    return { kind, unpaved: Boolean(u && d >= u.startDistanceM && d < u.endDistanceM) };
  };
}

/** Expected full stops: stop-likely maneuvers (not the start/finish) plus known stop signs and lights. */
function stopDistances(route: RouteCandidate): number[] {
  const stops = route.maneuvers.filter((m) => m.likelyStop && m.type !== 'depart' && m.type !== 'arrive').map((m) => m.distanceM);
  for (const c of route.trafficControls ?? []) {
    if (c.kind !== 'signal' && c.kind !== 'stop-sign' && c.kind !== 'all-way-stop') continue;
    if (!stops.some((d) => Math.abs(d - c.distanceM) < 30)) stops.push(c.distanceM);
  }
  return stops.sort((a, b) => a - b);
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/**
 * Vehicle-independent 0-100 "how good a driving road" score. Rewards corners, the 35-55 mph band, elevation change
 * and rural roads; penalizes motorways, towns, frequent stops and dirt.
 */
export function funScoreOf(c: Omit<RoadCharacter, 'funScore'>, lengthM: number): number {
  const twist = clamp01(c.cornersPerKm / 2.5);
  const curvy = clamp01(c.curvatureDegPerKm / 300);
  const technical = 0.6 * twist + 0.4 * curvy;
  const terrain = c.elevationKnown ? 0.6 * clamp01(c.elevationGainM / Math.max(1, lengthM / 1000) / 25) + 0.4 * clamp01(c.elevationRangeM / 500) : 0.3;
  const penalty =
    0.3 * c.motorwayShare + 0.35 * c.urbanShare + 0.15 * clamp01(c.stopsPer10Km / 6) + 0.3 * c.unpavedShare;
  const raw = 0.4 * technical + 0.15 * c.flowBandShare + 0.2 * terrain + 0.25 * c.ruralShare - penalty;
  return Math.round(100 * clamp01(raw / 0.9));
}

export interface CharacterAnalysis {
  character: RoadCharacter;
  corners: Corner[];
  samples: Sample[];
  elevation: ElevationStats;
}

export function analyzeCharacter(route: RouteCandidate): CharacterAnalysis {
  const samples = resample(route);
  const lengthM = route.points.at(-1)?.distanceM ?? route.lengthM ?? 0;
  const km = Math.max(0.001, lengthM / 1000);
  const sampleTurns = samples.length >= 3 ? turns(samples) : [];
  const corners = findCorners(route, samples, sampleTurns);
  const tight = corners.filter((c) => c.radiusM < TIGHT_RADIUS_M).length;
  const sweepers = corners.filter((c) => c.radiusM >= TIGHT_RADIUS_M && c.radiusM <= SWEEPER_MAX_RADIUS_M).length;
  const elevation = elevationStats(route);

  const kindAt = roadKindLookup(route);
  let motorway = 0;
  let urban = 0;
  let rural = 0;
  let unpaved = 0;
  let sampled = 0;
  for (let i = 1; i < samples.length; i++) {
    const ds = samples[i].d - samples[i - 1].d;
    sampled += ds;
    const k = kindAt((samples[i].d + samples[i - 1].d) / 2);
    if (k.unpaved) unpaved += ds;
    if (k.kind === 'motorway') motorway += ds;
    else if (k.kind === 'urban') urban += ds;
    else if (!k.unpaved) rural += ds;
  }
  const total = Math.max(1, sampled);

  let limitSum = 0;
  let limitLen = 0;
  let flowLen = 0;
  for (const s of route.speedLimits) {
    const len = Math.max(0, Math.min(lengthM, s.endDistanceM) - Math.max(0, s.startDistanceM));
    if (!(len > 0) || !(s.limitMs > 0)) continue;
    limitSum += s.limitMs * len;
    limitLen += len;
    if (s.limitMs >= FLOW_BAND_MS.min && s.limitMs <= FLOW_BAND_MS.max) flowLen += len;
  }

  const partial: Omit<RoadCharacter, 'funScore'> = {
    curvatureDegPerKm: round(curvatureDegPerKm(sampleTurns, lengthM), 1),
    cornersPerKm: round(corners.length / km, 2),
    tightCornerShare: corners.length ? round(tight / corners.length, 3) : 0,
    sweeperShare: corners.length ? round(sweepers / corners.length, 3) : 0,
    elevationGainM: Math.round(elevation.gainM),
    elevationRangeM: Math.round(elevation.rangeM),
    maxGradePct: round(elevation.maxGradePct, 1),
    elevationKnown: elevation.known,
    motorwayShare: round(motorway / total, 3),
    urbanShare: round(urban / total, 3),
    ruralShare: round(rural / total, 3),
    unpavedShare: round(unpaved / total, 3),
    ...(limitLen > 0 ? { avgLimitMs: round(limitSum / limitLen, 2) } : {}),
    flowBandShare: lengthM > 0 ? round(flowLen / lengthM, 3) : 0,
    stopsPer10Km: round((stopDistances(route).length / km) * 10, 2),
  };
  const character: RoadCharacter = { ...partial, funScore: funScoreOf(partial, lengthM) };
  return { character, corners, samples, elevation };
}

export function computeRoadCharacter(route: RouteCandidate): RoadCharacter {
  return analyzeCharacter(route).character;
}

const round = (x: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
};

// ---------------------------------------------------------------------------
// Highlights
// ---------------------------------------------------------------------------

const WINDOW_M = 2_000;
const WINDOW_STEP_M = 500;
const MAX_HIGHLIGHTS = 5;
const MAX_PER_KIND = 2;
/** Qualifying stretches of one kind this close together read as one stretch. */
const MERGE_GAP_M = 1_000;

interface Stretch {
  kind: DriveHighlightKind;
  startM: number;
  endM: number;
  /** Ranking strength; comparable across kinds. */
  score: number;
}

/** Road name at a distance: from the provider's road stretches, else the last named maneuver before it. */
export function roadNameLookup(route: RouteCandidate, stretches: readonly RoadStretch[] = []): (d: number) => string | undefined {
  const namedStretches = stretches.filter((x) => x.ref || x.name);
  const named = route.maneuvers.filter((m) => m.street).sort((a, b) => a.distanceM - b.distanceM);
  let si = 0;
  let mi = 0;
  let lastD = -Infinity;
  return (d) => {
    if (d < lastD) {
      si = 0;
      mi = 0;
    }
    lastD = d;
    while (si < namedStretches.length - 1 && namedStretches[si].endDistanceM <= d) si++;
    const x = namedStretches[si];
    if (x && d >= x.startDistanceM && d < x.endDistanceM) {
      return x.name?.trim() ? shortRoadName(x.name) : x.ref?.split(/[;,]/)[0]?.trim();
    }
    while (mi < named.length && named[mi].distanceM <= d) mi++;
    return mi > 0 ? named[mi - 1].street : undefined;
  };
}

/**
 * The drive's best stretches (1-5): twisty sections, sweepers, big climbs/descents and open flowing road.
 * Windows of WINDOW_M slide along the route; qualifying windows of one kind merge into a stretch; the strongest
 * stretches that don't overlap each other much are kept, in route order.
 */
export function findHighlights(
  route: RouteCandidate,
  analysis: CharacterAnalysis = analyzeCharacter(route),
  stretches: readonly RoadStretch[] = [],
): DriveHighlight[] {
  const lengthM = route.points.at(-1)?.distanceM ?? 0;
  if (lengthM < WINDOW_M / 2) return [];
  const { corners, elevation } = analysis;
  const kindAt = roadKindLookup(route);
  const stops = stopDistances(route);
  const limits = route.speedLimits;
  let li = 0;
  let lastLimitD = -Infinity;
  const limitAt = (d: number) => {
    if (d < lastLimitD) li = 0;
    lastLimitD = d;
    while (li < limits.length - 1 && limits[li].endDistanceM <= d) li++;
    const s = limits[li];
    return s && d >= s.startDistanceM && d < s.endDistanceM ? s.limitMs : undefined;
  };

  const elevAt = (d: number) => {
    if (!elevation.known) return 0;
    const i = Math.min(elevation.series.length - 1, Math.max(0, Math.round(d / ELEVATION_STEP_M)));
    return elevation.series[i];
  };

  type Win = { start: number; end: number; qual: Partial<Record<DriveHighlightKind, number>> };
  const wins: Win[] = [];
  const winLen = Math.min(WINDOW_M, lengthM);
  let cStart = 0;
  let cEnd = 0;
  let sStart = 0;
  let sEnd = 0;
  for (let start = 0; start + winLen <= lengthM + 1; start += WINDOW_STEP_M) {
    const end = Math.min(lengthM, start + winLen);
    const km = (end - start) / 1000;
    while (cStart < corners.length && corners[cStart].atM < start) cStart++;
    if (cEnd < cStart) cEnd = cStart;
    while (cEnd < corners.length && corners[cEnd].atM < end) cEnd++;
    const inWinCount = cEnd - cStart;
    let tight = 0;
    let sweep = 0;
    for (let ci = cStart; ci < cEnd; ci++) {
      const r = corners[ci].radiusM;
      if (r < TIGHT_RADIUS_M) tight++;
      else if (r <= SWEEPER_MAX_RADIUS_M) sweep++;
    }
    let motor = 0;
    let urbanOrDirt = 0;
    const n = 8;
    for (let k = 0; k < n; k++) {
      const r = kindAt(start + ((k + 0.5) * (end - start)) / n);
      if (r.kind === 'motorway') motor++;
      if (r.kind === 'urban' || r.unpaved) urbanOrDirt++;
    }
    const qual: Win['qual'] = {};
    const cpk = inWinCount / km;
    // Bends on a motorway, or along town streets and dirt, are not what a driver comes for.
    const drivingRoad = motor <= n / 2 && urbanOrDirt <= n / 4;
    if (drivingRoad && cpk >= 2.5 && tight >= 2) qual.twisty = cpk / 2.5 + tight * 0.1;
    if (drivingRoad && cpk >= 1 && sweep >= Math.max(2, inWinCount * 0.6)) qual.sweepers = 0.7 + sweep * 0.08;
    if (elevation.known) {
      const delta = elevAt(end) - elevAt(start);
      if (delta >= 90) qual.climb = delta / 120;
      if (delta <= -90) qual.descent = -delta / 120;
    }
    const lim = limitAt((start + end) / 2);
    while (sStart < stops.length && stops[sStart] < start) sStart++;
    if (sEnd < sStart) sEnd = sStart;
    while (sEnd < stops.length && stops[sEnd] < end) sEnd++;
    const stopsIn = sEnd - sStart;
    if (!motor && !urbanOrDirt && stopsIn === 0 && lim !== undefined && lim >= mphToMs(45) - 0.3 && lim <= mphToMs(55) + 0.3 && cpk >= 0.3 && cpk < 2.5) {
      qual['open-road'] = 0.5;
    }
    wins.push({ start, end, qual });
  }

  // Merge consecutive qualifying windows of a kind into stretches.
  const found: Stretch[] = [];
  const kinds: DriveHighlightKind[] = ['twisty', 'sweepers', 'climb', 'descent', 'open-road'];
  for (const kind of kinds) {
    let cur: { startM: number; endM: number; sum: number; n: number } | undefined;
    const flush = () => {
      if (cur) found.push({ kind, startM: cur.startM, endM: cur.endM, score: (cur.sum / cur.n) * Math.sqrt((cur.endM - cur.startM) / 1000) });
      cur = undefined;
    };
    for (const w of wins) {
      const q = w.qual[kind];
      if (q === undefined) {
        flush();
        continue;
      }
      if (cur && w.start <= cur.endM + MERGE_GAP_M) {
        cur.endM = w.end;
        cur.sum += q;
        cur.n++;
      } else {
        flush();
        cur = { startM: w.start, endM: w.end, sum: q, n: 1 };
      }
    }
    flush();
  }

  // Strongest first, skipping stretches that mostly repeat one already picked.
  found.sort((a, b) => b.score - a.score);
  const picked: Stretch[] = [];
  for (const s of found) {
    if (picked.length >= MAX_HIGHLIGHTS) break;
    if (picked.filter((p) => p.kind === s.kind).length >= MAX_PER_KIND) continue;
    // A climb may overlap a twisty stretch (they describe different things); two corner highlights, or two
    // elevation highlights, may not mostly repeat each other.
    const overlaps = picked.some((p) => {
      const o = Math.min(p.endM, s.endM) - Math.max(p.startM, s.startM);
      const sameFamily = isElevationKind(p.kind) === isElevationKind(s.kind);
      return sameFamily && o > 0.5 * Math.min(p.endM - p.startM, s.endM - s.startM);
    });
    if (!overlaps) picked.push(s);
  }
  picked.sort((a, b) => a.startM - b.startM);

  const roadAt = roadNameLookup(route, stretches);
  return picked.map((s) => {
    const mid = pointAtDistance(route.points, (s.startM + s.endM) / 2);
    const road = roadAt((s.startM + s.endM) / 2);
    return {
      kind: s.kind,
      startDistanceM: Math.round(s.startM),
      endDistanceM: Math.round(s.endM),
      lat: mid.lat,
      lng: mid.lng,
      description: describe(s, corners, elevation, elevAt, limitAt),
      ...(road ? { road } : {}),
    };
  });
}

const isElevationKind = (k: DriveHighlightKind) => k === 'climb' || k === 'descent';

function miles(m: number): string {
  const mi = m / M_PER_MILE;
  return mi < 10 ? mi.toFixed(1) : String(Math.round(mi));
}

function describe(
  s: Stretch,
  corners: Corner[],
  elevation: ElevationStats,
  elevAt: (d: number) => number,
  limitAt: (d: number) => number | undefined,
): string {
  const len = s.endM - s.startM;
  const inside = corners.filter((c) => c.atM >= s.startM && c.atM < s.endM);
  switch (s.kind) {
    case 'twisty': {
      const tight = inside.filter((c) => c.radiusM < TIGHT_RADIUS_M).length;
      return `${inside.length} corners in ${miles(len)} mi${tight >= 3 ? `, ${tight} of them tight` : ''}`;
    }
    case 'sweepers': {
      const lim = limitAt((s.startM + s.endM) / 2);
      return `${miles(len)} mi of flowing sweepers${lim ? ` (posted ${Math.round(msToMph(lim) / 5) * 5} mph)` : ''}`;
    }
    case 'climb':
    case 'descent': {
      const delta = Math.abs(elevAt(s.endM) - elevAt(s.startM));
      const ft = Math.round(delta / M_PER_FOOT / 50) * 50;
      const grade = maxGradeIn(elevation, s.startM, s.endM);
      const verb = s.kind === 'climb' ? 'Climbs' : 'Descends';
      return `${verb} ${ft.toLocaleString('en-US')} ft in ${miles(len)} mi${grade >= 4 ? ` (up to ${Math.round(grade)}%)` : ''}`;
    }
    case 'open-road':
      return `${miles(len)} mi of open, flowing road with no stops`;
  }
}

function maxGradeIn(e: ElevationStats, startM: number, endM: number): number {
  if (!e.known) return 0;
  const w = Math.round(GRADE_WINDOW_M / ELEVATION_STEP_M);
  const a = Math.max(w, Math.floor(startM / ELEVATION_STEP_M));
  const b = Math.min(e.series.length - 1, Math.ceil(endM / ELEVATION_STEP_M));
  let max = 0;
  for (let i = a; i <= b; i++) max = Math.max(max, Math.abs(e.series[i] - e.series[i - w]) / GRADE_WINDOW_M);
  return Math.min(25, max * 100);
}
