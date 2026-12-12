/**
 * Traffic conditions for spirited drives (POST /api/drives/conditions): what the risk score needs about traffic.
 *
 * - Now: live incidents (TomTom Incident Details over the drives' box, 1-4 calls) and the live delay on each drive's
 *   own path (one TomTom fixed-path routing call per drive).
 * - Later: a time-of-day busyness model per drive (the same demand curve as the simulated traffic, scaled by how
 *   exposed the drive's roads are to it). No API calls, so it works without a key.
 *
 * Without a TomTom key (or when TomTom is unavailable) the answer is still 200: busyness only, trafficSource
 * 'simulated', and a warning saying live traffic was not checked. Nothing here is cached server-side.
 *
 * Discovery runs the area's incident lookup alongside its own search (`startDiscoveryConditions`), so the drives
 * arrive with their incidents and busyness; the client then asks this endpoint only for the live delay on each drive
 * (`liveOnly`), which needs the final paths.
 */
import { BUSYNESS_HOURS, DRIVE_RADIUS_LIMITS_M, MAX_CONDITIONS_DRIVES, MAX_CONDITIONS_PATH_POINTS } from '../../src/shared/api';
import { haversineM } from '../../src/shared/geo';
import { DEFAULT_STYLE } from '../../src/shared/style';
import type {
  AreaIncident,
  DriveArea,
  DriveConditionsDrive,
  DriveConditionsResponse,
  DriveTrafficNow,
  IncidentCategory,
  LatLng,
  RouteCandidate,
  SpiritedDrive,
} from '../../src/shared/types';
import { demandAt, localTimeAt, metroWeightAt } from './simulatedTraffic';
import {
  buildRouteQuery,
  calculateRoute,
  describeRoutingError,
  INCIDENT_BBOX_MAX_KM2,
  isNoRouteError,
  isTomTomUnavailable,
  normalizeTomTomRoute,
  tomtomIncidentDetails,
  tomtomKey,
  type TomTomIncident,
} from './tomtom';

const HOUR_MS = 3_600_000;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const bump = (h: number, center: number, width: number) => Math.exp(-(((h - center) / width) ** 2) / 2);

/** An incident this close to a drive's path is "on" the drive. */
export const ON_DRIVE_M = 80;
/** A line incident is on a drive when at least this much of it (or half of it, if shorter) runs along the path. */
const ON_DRIVE_ALONG_M = 250;
/** Incidents farther than this from every drive are dropped. */
const NEARBY_M = 2_000;
const MAX_INCIDENTS = 40;
/** At most this many incident boxes per request (each is one TomTom call). */
const MAX_INCIDENT_BOXES = 4;

// ---------------------------------------------------------------------------
// Busyness model
// ---------------------------------------------------------------------------

/**
 * 0..1 expected traffic on a drive's roads for each hour from `hourStartMs` (BUSYNESS_HOURS values). Weekday rush
 * hours and weekend middays from the shared demand curve, scaled by how exposed the roads are (urban and highway
 * shares, nearby metro). Quiet rural roads still get a weekend-midday "leisure" bump: other drivers, riders and
 * cyclists out enjoying the same roads.
 */
export function busynessFor(drive: Pick<DriveConditionsDrive, 'path' | 'motorwayShare' | 'urbanShare'>, hourStartMs: number): number[] {
  const start = drive.path[0];
  const mid = drive.path[Math.floor(drive.path.length / 2)] ?? start;
  const metro = Math.max(metroWeightAt(start), metroWeightAt(mid));
  const motorway = clamp01(drive.motorwayShare);
  const urban = clamp01(drive.urbanShare);
  const rural = clamp01(1 - motorway - urban);
  const exposure = clamp01(0.25 + 0.5 * urban + 0.45 * motorway + 0.35 * ((metro - 0.15) / 0.85));
  const out: number[] = [];
  for (let i = 0; i < BUSYNESS_HOURS; i++) {
    const lt = localTimeAt(new Date(hourStartMs + i * HOUR_MS + HOUR_MS / 2), start);
    const weekend = lt.weekday === 0 || lt.weekday === 6;
    const demand = demandAt(lt) / 1.15;
    const leisure = weekend ? 0.35 * bump(lt.hour, 13, 3) * rural : 0;
    out.push(Math.round(clamp01(demand * exposure + leisure) * 100) / 100);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Geometry helpers (equirectangular, fine at drive scale)
// ---------------------------------------------------------------------------

interface PathIndex {
  points: LatLng[];
  /** Cumulative distance at each point, m. */
  cum: number[];
}

function indexPath(path: LatLng[]): PathIndex {
  const cum = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + haversineM(path[i - 1], path[i]));
  return { points: path, cum };
}

/** Distance from p to the path (m) and the distance along the path of the nearest point. */
export function nearestOnPath(p: LatLng, idx: PathIndex): { offM: number; alongM: number } {
  let best = { offM: Infinity, alongM: 0 };
  const kx = 111_320 * Math.cos((p.lat * Math.PI) / 180);
  const ky = 110_574;
  for (let i = 1; i < idx.points.length; i++) {
    const a = idx.points[i - 1];
    const b = idx.points[i];
    const ax = (a.lng - p.lng) * kx;
    const ay = (a.lat - p.lat) * ky;
    const bx = (b.lng - p.lng) * kx;
    const by = (b.lat - p.lat) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? clamp01(-(ax * dx + ay * dy) / len2) : 0;
    const x = ax + t * dx;
    const y = ay + t * dy;
    const d = Math.hypot(x, y);
    if (d < best.offM) best = { offM: d, alongM: idx.cum[i - 1] + t * (idx.cum[i] - idx.cum[i - 1]) };
  }
  if (idx.points.length === 1) best = { offM: haversineM(p, idx.points[0]), alongM: 0 };
  return best;
}

type BBox = [number, number, number, number];

function bboxOf(points: LatLng[], padDeg = 0.01): BBox {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const p of points) {
    w = Math.min(w, p.lng);
    e = Math.max(e, p.lng);
    s = Math.min(s, p.lat);
    n = Math.max(n, p.lat);
  }
  return [w - padDeg, s - padDeg, e + padDeg, n + padDeg];
}

export function bboxAreaKm2([w, s, e, n]: BBox): number {
  const midLat = ((s + n) / 2) * (Math.PI / 180);
  return (n - s) * 111 * ((e - w) * 111 * Math.cos(midLat));
}

/** Splits a box into an n x n grid whose cells each fit TomTom's area limit. */
function splitBox(b: BBox): BBox[] {
  const area = bboxAreaKm2(b);
  if (area <= INCIDENT_BBOX_MAX_KM2) return [b];
  const n = Math.ceil(Math.sqrt(area / (INCIDENT_BBOX_MAX_KM2 * 0.95)));
  const [w, s, e, nn] = b;
  const out: BBox[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      out.push([w + ((e - w) * i) / n, s + ((nn - s) * j) / n, w + ((e - w) * (i + 1)) / n, s + ((nn - s) * (j + 1)) / n]);
    }
  }
  return out;
}

/**
 * The boxes to ask for incidents: one box around every drive when it fits TomTom's limit, else one per drive (split
 * further when a single drive is huge). Capped at MAX_INCIDENT_BOXES; the rest are skipped (with a warning).
 */
export function incidentBoxes(drives: Array<Pick<DriveConditionsDrive, 'path'>>): { boxes: BBox[]; truncated: boolean } {
  const all = bboxOf(drives.flatMap((d) => d.path));
  if (bboxAreaKm2(all) <= INCIDENT_BBOX_MAX_KM2) return { boxes: [all], truncated: false };
  const boxes = drives.flatMap((d) => splitBox(bboxOf(d.path)));
  return { boxes: boxes.slice(0, MAX_INCIDENT_BOXES), truncated: boxes.length > MAX_INCIDENT_BOXES };
}

// ---------------------------------------------------------------------------
// Incident normalization
// ---------------------------------------------------------------------------

/** TomTom Maps numeric iconCategory (also accepts the Orbis string names). */
const ICON_CATEGORY: Record<string, IncidentCategory> = {
  '0': 'other',
  '1': 'accident',
  '2': 'fog',
  '3': 'dangerous',
  '4': 'rain',
  '5': 'ice',
  '6': 'jam',
  '7': 'lane-closed',
  '8': 'road-closed',
  '9': 'roadworks',
  '10': 'wind',
  '11': 'flooding',
  '14': 'broken-down',
  unknown: 'other',
  accident: 'accident',
  fog: 'fog',
  dangerousconditions: 'dangerous',
  rain: 'rain',
  ice: 'ice',
  jam: 'jam',
  laneclosed: 'lane-closed',
  roadclosed: 'road-closed',
  roadworks: 'roadworks',
  wind: 'wind',
  flooding: 'flooding',
  brokendownvehicle: 'broken-down',
};

const CATEGORY_TEXT: Record<IncidentCategory, string> = {
  accident: 'Accident',
  fog: 'Fog',
  dangerous: 'Dangerous conditions',
  rain: 'Heavy rain',
  ice: 'Ice',
  jam: 'Traffic jam',
  'lane-closed': 'Lane closed',
  'road-closed': 'Road closed',
  roadworks: 'Roadworks',
  wind: 'Strong wind',
  flooding: 'Flooding',
  'broken-down': 'Broken-down vehicle',
  other: 'Traffic incident',
};

export function incidentCategory(raw: number | string | undefined): IncidentCategory {
  if (raw === undefined || raw === null) return 'other';
  return ICON_CATEGORY[String(raw).toLowerCase().replace(/[^a-z0-9]/g, '')] ?? 'other';
}

function magnitude(raw: number | string | undefined, category: IncidentCategory): AreaIncident['magnitude'] {
  if (category === 'road-closed') return 'closure';
  switch (String(raw ?? '').toLowerCase()) {
    case '1':
    case 'minor':
      return 'minor';
    case '2':
    case 'moderate':
      return 'moderate';
    case '3':
    case 'major':
      return 'major';
    case '4':
    case 'undefined':
      return 'closure';
    default:
      return 'unknown';
  }
}

/** [lng, lat] pairs from a Point or LineString geometry (anything else: none). */
function coordsOf(geometry: TomTomIncident['geometry']): LatLng[] {
  const c = geometry?.coordinates;
  const toLL = (v: unknown): LatLng | undefined =>
    Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'number' && Number.isFinite(v[0]) && Number.isFinite(v[1])
      ? { lat: v[1], lng: v[0] }
      : undefined;
  if (geometry?.type === 'Point') {
    const p = toLL(c);
    return p ? [p] : [];
  }
  if (geometry?.type === 'LineString' && Array.isArray(c)) return c.map(toLL).filter((p): p is LatLng => p !== undefined);
  return [];
}

const clean = (s: unknown, max = 160) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/**
 * Normalizes raw incidents and pins them to the drives they sit on. Drops duplicates (same id), incidents with no
 * geometry and incidents more than NEARBY_M from every drive. Incidents on a drive come first.
 */
export function normalizeIncidents(raw: TomTomIncident[], drives: Array<Pick<DriveConditionsDrive, 'id' | 'path'>>): AreaIncident[] {
  const indexes = drives.map((d) => ({ id: d.id, idx: indexPath(d.path) }));
  const seen = new Set<string>();
  const byKey = new Map<string, AreaIncident>();
  const out: AreaIncident[] = [];
  for (const inc of raw) {
    const props = inc.properties ?? {};
    const coords = coordsOf(inc.geometry);
    if (!coords.length) continue;
    const id = clean(props.id, 80) || `${coords[0].lat.toFixed(5)},${coords[0].lng.toFixed(5)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // Long incidents: sample up to ~30 of their points.
    const step = Math.max(1, Math.floor(coords.length / 30));
    const samples = coords.filter((_, i) => i % step === 0 || i === coords.length - 1);
    let anchor = coords[0];
    let nearest = Infinity;
    const onDrives: AreaIncident['onDrives'] = [];
    for (const { id: driveId, idx } of indexes) {
      let best = { offM: Infinity, alongM: 0 };
      let bestPt = coords[0];
      // How much of the incident runs along the drive (both ends of a stretch near the path) vs its whole length.
      let alongM = 0;
      let totalM = 0;
      let prevNear = false;
      samples.forEach((p, k) => {
        const r = nearestOnPath(p, idx);
        const near = r.offM <= ON_DRIVE_M;
        if (k > 0) {
          const seg = haversineM(samples[k - 1], p);
          totalM += seg;
          if (near && prevNear) alongM += seg;
        }
        prevNear = near;
        if (r.offM < best.offM) {
          best = r;
          bestPt = p;
        }
      });
      if (best.offM < nearest) {
        nearest = best.offM;
        anchor = bestPt;
      }
      // A point incident is on the drive when it is near the path. A line incident must also run along it: a closure
      // on a road that only crosses the loop touches the path at the junction but doesn't close the drive.
      const isPoint = totalM < 1;
      const runsAlong = alongM >= Math.min(ON_DRIVE_ALONG_M, 0.5 * totalM);
      if (best.offM <= ON_DRIVE_M && (isPoint || runsAlong)) onDrives.push({ driveId, distanceM: Math.round(best.alongM) });
    }
    if (nearest > NEARBY_M) continue;
    const category = incidentCategory(props.iconCategory);
    const event = clean(props.events?.find((e) => clean(e.description))?.description);
    const from = clean(props.from, 60);
    const to = clean(props.to, 60);
    const road = clean(props.roadNumbers?.[0], 30) || undefined;
    const base = event ? event.charAt(0).toUpperCase() + event.slice(1) : CATEGORY_TEXT[category];
    const where = from && to && from !== to ? ` between ${from} and ${to}` : from ? ` near ${from}` : '';
    // TomTom reports one roadwork or closure once per direction (from/to swapped): keep one, with both drives' hits.
    const sameKey = `${category}|${base}|${road ?? ''}|${[from, to].sort().join('|')}`;
    const twin = from && to ? byKey.get(sameKey) : undefined;
    if (twin) {
      for (const d of onDrives) {
        const hit = twin.onDrives.find((o) => o.driveId === d.driveId);
        if (!hit) twin.onDrives.push(d);
        else hit.distanceM = Math.min(hit.distanceM, d.distanceM);
      }
      continue;
    }
    out.push({
      id,
      category,
      lat: anchor.lat,
      lng: anchor.lng,
      description: `${base}${road ? ` on ${road}` : ''}${where}`,
      ...(road ? { road } : {}),
      ...(typeof props.delay === 'number' && Number.isFinite(props.delay) && props.delay > 0 ? { delayS: Math.round(props.delay) } : {}),
      magnitude: magnitude(props.magnitudeOfDelay, category),
      onDrives,
    });
    if (from && to) byKey.set(sameKey, out[out.length - 1]);
  }
  out.sort((a, b) => b.onDrives.length - a.onDrives.length);
  return out.slice(0, MAX_INCIDENTS);
}

// ---------------------------------------------------------------------------
// Live traffic on each drive
// ---------------------------------------------------------------------------

/** Live traffic on a drive from a TomTom route of it with traffic: delay, congested share, closures and the worst section. */
export function summarizeRouteTraffic(c: Pick<RouteCandidate, 'traffic' | 'lengthM' | 'travelTimeS' | 'trafficDelayS'>, driveId: string): DriveTrafficNow {
  const len = Math.max(1, c.lengthM);
  let congested = 0;
  let closed = false;
  // The section to name: a full closure always beats a delay (the closure note quotes it), then the longest delay.
  let worst: { closure: boolean; delay: number; text: string } | undefined;
  for (const t of c.traffic) {
    const span = Math.max(0, t.endDistanceM - t.startDistanceM);
    // TomTom files some lane closures under ROAD_CLOSURE ("Road closed (lane closure)"). The road is still open, so
    // that counts as congestion, not as a closure (which would force High risk).
    const laneOnly = /lane closure/i.test(t.description ?? '');
    const fullClosure = t.severity === 'closed' && !laneOnly;
    if (fullClosure) closed = true;
    if (t.severity === 'slow' || t.severity === 'queuing' || t.severity === 'stationary' || (t.severity === 'closed' && laneOnly)) congested += span;
    const text = laneOnly ? (t.description ?? 'Lane closure').replace(/^Road closed \(lane closure\)/i, 'Lane closure') : (t.description ?? (fullClosure ? 'Road closed' : 'Slow traffic'));
    const beats = !worst || (fullClosure && !worst.closure) || (fullClosure === worst.closure && t.delaySeconds > worst.delay);
    if (beats) worst = { closure: fullClosure, delay: t.delaySeconds, text };
  }
  return {
    driveId,
    liveTravelTimeS: Math.round(c.travelTimeS),
    liveDelayS: Math.max(0, Math.round(c.trafficDelayS)),
    congestedShare: Math.round(clamp01(congested / len) * 100) / 100,
    closed,
    ...(worst ? { worst: worst.text } : {}),
  };
}

/** Waypoints in the fallback route (TomTom allows up to 150; 9 follows a loop closely enough for a delay check). */
const LIVE_FALLBACK_STOPS = 9;

/** Stops for the fallback route: evenly spaced along the path, start and end included. */
export function stopsAlong(path: LatLng[], n = LIVE_FALLBACK_STOPS): LatLng[] {
  if (path.length <= n) return path.slice();
  const out: LatLng[] = [];
  for (let i = 0; i < n; i++) out.push(path[Math.round((i * (path.length - 1)) / (n - 1))]);
  return out;
}

/** Fallback routings allowed per conditions request (bounds the TomTom calls one request can make). */
const MAX_LIVE_FALLBACKS = 3;
/** A fallback route longer or shorter than the drive by more than this share took other roads. */
const FALLBACK_LENGTH_TOLERANCE = 0.15;

async function liveTrafficFor(drive: DriveConditionsDrive, signal: AbortSignal, budget: { fallbacks: number }): Promise<DriveTrafficNow> {
  const path = drive.path;
  const opts = { signal, priority: 'background' as const };
  let resp;
  let fallback = false;
  try {
    const query = buildRouteQuery({ flavor: 'fixed', style: DEFAULT_STYLE, includeConsumption: false });
    resp = await calculateRoute([path[0], path[path.length - 1]], query, { ...opts, supportingPoints: path });
  } catch (err) {
    // TomTom sometimes can't rebuild a loop from its supporting points (CANNOT_RESTORE_BASEROUTE). Routing through
    // evenly spaced stops on the loop follows the same roads closely enough to read the live delay.
    if (!isNoRouteError(err) || budget.fallbacks <= 0) throw err;
    budget.fallbacks--;
    const query = buildRouteQuery({ flavor: 'fastest', style: DEFAULT_STYLE, includeConsumption: false });
    resp = await calculateRoute(stopsAlong(path), query, opts);
    fallback = true;
  }
  const route = resp.routes?.[0];
  if (!route) throw new Error('no route');
  const { candidate: c } = normalizeTomTomRoute(route, { id: `cond-${drive.id}`, flavor: 'fixed', departure: new Date() });
  // The fallback is free to pick its own roads between stops (and routes around closures). If it strays far from the
  // drive's length it took other roads, so its traffic would describe the wrong roads: report nothing instead.
  if (fallback && drive.lengthM > 0 && Math.abs(c.lengthM - drive.lengthM) / drive.lengthM > FALLBACK_LENGTH_TOLERANCE) {
    throw new Error('fallback route left the drive');
  }
  return summarizeRouteTraffic(c, drive.id);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const NO_LIVE_WARNING = 'Live traffic was not checked (no TomTom connection): traffic risk uses typical time-of-day traffic only.';

function busynessOf(drives: Array<Pick<DriveConditionsDrive, 'id' | 'path' | 'motorwayShare' | 'urbanShare'>>, hourStartMs: number) {
  const busyness: Record<string, number[]> = {};
  for (const d of drives) busyness[d.id] = busynessFor(d, hourStartMs);
  return busyness;
}

/** The incidents found (pinned to the drives) and what to warn about the lookups that failed. */
function incidentOutcome(
  results: PromiseSettledResult<TomTomIncident[]>[],
  truncated: boolean,
  drives: Array<Pick<DriveConditionsDrive, 'id' | 'path'>>,
  signal: AbortSignal,
): { incidents: AreaIncident[]; warnings: string[]; anyOk: boolean } {
  const raw: TomTomIncident[] = [];
  let failures = 0;
  for (const r of results) {
    if (r.status === 'fulfilled') raw.push(...r.value);
    else {
      failures++;
      if (!signal.aborted) console.warn('[conditions] incidents failed:', describeRoutingError(r.reason));
    }
  }
  const warnings: string[] = [];
  if (failures === results.length) warnings.push("Couldn't load live traffic incidents right now.");
  else if (failures > 0 || truncated) warnings.push('Live incidents were checked for only part of the area.');
  return { incidents: normalizeIncidents(raw, drives), warnings, anyOk: failures < results.length };
}

/**
 * Traffic conditions for these drives. `liveOnly` skips the incident lookup (the client already has the incidents
 * from discovery) and returns no incidents.
 */
export async function driveConditions(
  drives: DriveConditionsDrive[],
  signal: AbortSignal,
  now = Date.now(),
  opts: { liveOnly?: boolean } = {},
): Promise<DriveConditionsResponse> {
  const hourStartMs = Math.floor(now / HOUR_MS) * HOUR_MS;
  const warnings: string[] = [];
  const base = { fetchedAt: new Date(now).toISOString(), hourStart: new Date(hourStartMs).toISOString(), busyness: busynessOf(drives, hourStartMs) };

  if (!tomtomKey()) {
    warnings.push(NO_LIVE_WARNING);
    return { ...base, trafficSource: 'simulated', traffic: drives.map((d) => ({ driveId: d.id, closed: false })), incidents: [], warnings };
  }

  const { boxes, truncated } = opts.liveOnly ? { boxes: [], truncated: false } : incidentBoxes(drives);
  const incidentJob = Promise.allSettled(boxes.map((b) => tomtomIncidentDetails(b, signal)));
  // Fixed-path routing calls go through the shared pacer (background priority: never ahead of someone's plan).
  // Worst case per request: 4 incident boxes + 8 drives + 3 fallbacks = 15 TomTom calls.
  const budget = { fallbacks: MAX_LIVE_FALLBACKS };
  const trafficJobs = Promise.allSettled(drives.map((d) => liveTrafficFor(d, signal, budget)));
  const [incidentResults, trafficResults] = await Promise.all([incidentJob, trafficJobs]);

  const found = opts.liveOnly ? { incidents: [], warnings: [], anyOk: false } : incidentOutcome(incidentResults, truncated, drives, signal);
  warnings.push(...found.warnings);

  let trafficFailures = 0;
  let unavailable = false;
  const traffic: DriveTrafficNow[] = trafficResults.map((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    trafficFailures++;
    if (isTomTomUnavailable(r.reason)) unavailable = true;
    if (!signal.aborted) console.warn('[conditions] live traffic failed:', describeRoutingError(r.reason));
    return { driveId: drives[i].id, closed: false };
  });
  if (trafficFailures > 0) {
    warnings.push(
      trafficFailures === drives.length
        ? unavailable
          ? 'Live traffic is busy right now: traffic risk uses typical time-of-day traffic only.'
          : "Couldn't check live traffic on these drives: traffic risk uses typical time-of-day traffic only."
        : "Couldn't check live traffic on every drive.",
    );
  }

  const anyLive = trafficFailures < drives.length || found.anyOk;
  return { ...base, trafficSource: anyLive ? 'tomtom-live' : 'simulated', traffic, incidents: found.incidents, warnings };
}

// ---------------------------------------------------------------------------
// Conditions that arrive with the drives (discovery)
// ---------------------------------------------------------------------------

/** Margin around a search area for its incident boxes, m (loops stay inside the area; this covers the edges). */
const AREA_INCIDENT_PAD_M = 3_000;
const M_PER_DEG_LAT = 111_320;

/**
 * The incident boxes covering a whole search area, or undefined when that takes more than MAX_INCIDENT_BOXES calls.
 * The margin is dropped when it alone would need more boxes (the largest radius).
 */
export function areaIncidentBoxes(area: DriveArea): BBox[] | undefined {
  const cosLat = Math.max(0.01, Math.cos((area.lat * Math.PI) / 180));
  for (const padM of [AREA_INCIDENT_PAD_M, 0]) {
    const padLat = padM / M_PER_DEG_LAT;
    let box: BBox;
    if (area.bounds) {
      const b = area.bounds;
      box = [b.west - padLat / cosLat, b.south - padLat, b.east + padLat / cosLat, b.north + padLat];
    } else {
      const r = Math.min(DRIVE_RADIUS_LIMITS_M.max, Math.max(DRIVE_RADIUS_LIMITS_M.min, area.radiusM)) / M_PER_DEG_LAT + padLat;
      box = [area.lng - r / cosLat, area.lat - r, area.lng + r / cosLat, area.lat + r];
    }
    const boxes = splitBox(box);
    if (boxes.length <= MAX_INCIDENT_BOXES) return boxes;
  }
  return undefined;
}

const inBox = (p: LatLng, [w, s, e, n]: BBox) => p.lng >= w && p.lng <= e && p.lat >= s && p.lat <= n;

/** A drive as the conditions code sees it: its path thinned the way the client thins it for /conditions. */
export function conditionsDrive(d: SpiritedDrive): DriveConditionsDrive {
  const pts = d.route.points;
  const max = Math.min(MAX_CONDITIONS_PATH_POINTS, 300);
  const step = Math.max(1, Math.ceil(pts.length / max));
  const path: LatLng[] = [];
  for (let i = 0; i < pts.length; i += step) path.push({ lat: pts[i].lat, lng: pts[i].lng });
  const last = pts[pts.length - 1];
  if (last && (path.length < 2 || path[path.length - 1].lat !== last.lat || path[path.length - 1].lng !== last.lng)) path.push({ lat: last.lat, lng: last.lng });
  return {
    id: d.id,
    path: path.slice(-max),
    lengthM: d.route.lengthM,
    travelTimeS: d.route.travelTimeS,
    motorwayShare: d.character.motorwayShare,
    urbanShare: d.character.urbanShare,
  };
}

export interface DiscoveryConditions {
  /**
   * Conditions for the drives found: busyness and the area's incidents, with no live per-drive delay yet (the client
   * asks /conditions with `liveOnly` for that). Undefined when the incident lookup hasn't finished, failed to start
   * or doesn't cover every drive: the client then loads conditions the usual way. Never waits.
   */
  finish(drives: SpiritedDrive[], now?: number): DriveConditionsResponse | undefined;
  /** Stops the lookup (discovery failed or the client left). */
  cancel(): void;
}

/** An area's incident lookup, shared by the searches of that area that start within AREA_LOOKUP_TTL_MS. */
interface AreaLookup {
  /** When the lookup started, ms (the data's age). */
  at: number;
  results?: PromiseSettledResult<TomTomIncident[]>[];
  /** Searches still waiting to use it; the last one to give up aborts it while it is still running. */
  users: number;
  ac: AbortController;
}

/**
 * A search and the background search for its other "populated areas" variant (1.5 s later, same area) share one
 * lookup, so the variant costs no extra incident calls. Module state: per server process / Worker isolate.
 */
const AREA_LOOKUP_TTL_MS = 2 * 60_000;
const MAX_AREA_LOOKUPS = 16;
const areaLookups = new Map<string, AreaLookup>();

/** Test hook. */
export function resetAreaLookups(): void {
  areaLookups.clear();
}

function areaLookup(boxes: BBox[]): AreaLookup {
  const key = boxes.map((b) => b.map((v) => v.toFixed(4)).join(',')).join(';');
  const now = Date.now();
  const hit = areaLookups.get(key);
  if (hit && now - hit.at < AREA_LOOKUP_TTL_MS && !hit.ac.signal.aborted) {
    hit.users++;
    return hit;
  }
  const lookup: AreaLookup = { at: now, users: 1, ac: new AbortController() };
  void Promise.allSettled(boxes.map((b) => tomtomIncidentDetails(b, lookup.ac.signal))).then((r) => {
    lookup.results = r;
    // A lookup where every call failed is not worth sharing: the next search tries again.
    if (r.every((x) => x.status === 'rejected') && areaLookups.get(key) === lookup) areaLookups.delete(key);
  });
  areaLookups.delete(key);
  areaLookups.set(key, lookup);
  while (areaLookups.size > MAX_AREA_LOOKUPS) areaLookups.delete(areaLookups.keys().next().value as string);
  return lookup;
}

/**
 * Starts the incident lookup for a search area as discovery starts, so it runs in the shadow of the (much longer)
 * loop search instead of after it. Uses TomTom's traffic API (one call per box, at most MAX_INCIDENT_BOXES), never
 * the routing pacer, so it doesn't slow discovery down.
 */
export function startDiscoveryConditions(area: DriveArea, signal: AbortSignal): DiscoveryConditions {
  const keyed = Boolean(tomtomKey());
  const boxes = keyed && !signal.aborted ? areaIncidentBoxes(area) : undefined;
  const lookup = boxes ? areaLookup(boxes) : undefined;
  // Stamped with the lookup's own time: a discovery answer can come from the server's cache, but these are fresh.
  const lookedUpAt = lookup?.at ?? Date.now();
  let released = false;
  const release = () => {
    if (released || !lookup) return;
    released = true;
    signal.removeEventListener('abort', release);
    lookup.users--;
    if (lookup.users <= 0 && !lookup.results) {
      // On Workers the lookup may belong to another (finished) request, whose I/O is already gone.
      try {
        lookup.ac.abort();
      } catch {
        /* nothing left to stop */
      }
    }
  };
  signal.addEventListener('abort', release, { once: true });
  return {
    cancel: release,
    finish: (found, now = Date.now()) => {
      const results = lookup?.results;
      release();
      const drives = found.slice(0, MAX_CONDITIONS_DRIVES).map(conditionsDrive);
      if (!drives.length) return undefined;
      const hourStartMs = Math.floor(now / HOUR_MS) * HOUR_MS;
      const base = { fetchedAt: new Date(Math.min(lookedUpAt, now)).toISOString(), hourStart: new Date(hourStartMs).toISOString(), busyness: busynessOf(drives, hourStartMs) };
      const noLive = drives.map((d) => ({ driveId: d.id, closed: false }));
      if (!keyed) return { ...base, trafficSource: 'simulated', traffic: noLive, incidents: [], warnings: [NO_LIVE_WARNING] };
      if (!boxes || !results || !drives.every((d) => d.path.every((p) => boxes.some((b) => inBox(p, b))))) return undefined;
      // Every call failed (or was cut off with a request that ended): let the client's own check try again.
      if (results.every((r) => r.status === 'rejected')) return undefined;
      const out = incidentOutcome(results, false, drives, signal);
      return {
        ...base,
        trafficSource: out.anyOk ? 'tomtom-live' : 'simulated',
        traffic: noLive,
        incidents: out.incidents,
        warnings: out.warnings,
        pendingLive: true,
      };
    },
  };
}
