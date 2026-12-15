/**
 * Checks a saved/driven drive (MyDrive) from untrusted places: a request body on the server, the account or device
 * storage in the browser. Rebuilds the entire record (including the embedded SpiritedDrive) from an allow-list of
 * known fields only, dropping any arbitrary extra properties. Shared by both sides so they agree.
 */
import { DRIVE_TAGS, type DriveRating, type DriveTag, type MyDrive } from './api';
import type {
  DriveHighlight,
  DriveHighlightKind,
  Maneuver,
  ManeuverType,
  RoadCharacter,
  RoadKind,
  RoadSection,
  RouteCandidate,
  RouteFlavor,
  RoutePoint,
  SpeedLimitSection,
  SpiritedDrive,
} from './types';

/** Saved drives keep at most this many path points (enough to plan the drive again; see thinPath). */
export const MY_DRIVE_MAX_POINTS = 1_500;
export const MY_DRIVE_ID = /^d_[a-z0-9]{6,40}$/;

const MAX_HIGHLIGHTS = 20;
const MAX_SPEED_LIMITS = 400;
const MAX_ROAD_SECTIONS = 400;
const MAX_MANEUVERS = 300;

const ROUTE_FLAVORS = new Set<RouteFlavor>(['eco', 'fastest', 'thrilling', 'shortest', 'fixed']);
const HIGHLIGHT_KINDS = new Set<DriveHighlightKind>(['twisty', 'sweepers', 'climb', 'descent', 'open-road']);
const ROAD_KINDS = new Set<RoadKind>(['motorway', 'urban', 'rural', 'tunnel', 'toll', 'unpaved']);
const MANEUVER_TYPES = new Set<ManeuverType>([
  'depart',
  'arrive',
  'waypoint',
  'turn-left',
  'turn-right',
  'sharp-left',
  'sharp-right',
  'keep-left',
  'keep-right',
  'merge',
  'exit',
  'roundabout',
  'uturn',
  'straight',
  'other',
]);

const finite = (x: unknown, lo = -Infinity, hi = Infinity): x is number =>
  typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
const time = (x: unknown): number | undefined => (finite(x, 1, 8.64e15) ? Math.round(x) : undefined);
const clampStr = (x: unknown, max: number): string | undefined =>
  typeof x === 'string' && x.length > 0 ? x.slice(0, max) : undefined;
const numOr = (x: unknown, fallback: number, lo: number, hi: number): number => (finite(x, lo, hi) ? x : fallback);

function sanitizeRating(raw: unknown): DriveRating | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<DriveRating>;
  if (!finite(r.stars, 1, 5) || !Number.isInteger(r.stars)) return undefined;
  const tags = Array.isArray(r.tags) ? [...new Set(r.tags.filter((t): t is DriveTag => (DRIVE_TAGS as readonly unknown[]).includes(t)))] : [];
  const at = time(r.at);
  return at ? { stars: r.stars as DriveRating['stars'], tags, at } : undefined;
}

function sanitizeCharacter(raw: unknown): RoadCharacter | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Partial<RoadCharacter>;
  if (!finite(c.funScore, 0, 100)) return undefined;
  const out: RoadCharacter = {
    curvatureDegPerKm: numOr(c.curvatureDegPerKm, 0, 0, 1e5),
    cornersPerKm: numOr(c.cornersPerKm, 0, 0, 1e3),
    tightCornerShare: numOr(c.tightCornerShare, 0, 0, 1),
    sweeperShare: numOr(c.sweeperShare, 0, 0, 1),
    elevationGainM: numOr(c.elevationGainM, 0, 0, 1e6),
    elevationRangeM: numOr(c.elevationRangeM, 0, 0, 1e5),
    maxGradePct: numOr(c.maxGradePct, 0, 0, 100),
    elevationKnown: c.elevationKnown === true,
    motorwayShare: numOr(c.motorwayShare, 0, 0, 1),
    urbanShare: numOr(c.urbanShare, 0, 0, 1),
    ruralShare: numOr(c.ruralShare, 0, 0, 1),
    unpavedShare: numOr(c.unpavedShare, 0, 0, 1),
    flowBandShare: numOr(c.flowBandShare, 0, 0, 1),
    stopsPer10Km: numOr(c.stopsPer10Km, 0, 0, 1e3),
    funScore: c.funScore,
  };
  if (finite(c.avgLimitMs, 0, 100)) out.avgLimitMs = c.avgLimitMs;
  if (finite(c.populatedShare, 0, 1)) out.populatedShare = c.populatedShare;
  return out;
}

function sanitizeHighlights(raw: unknown): DriveHighlight[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: DriveHighlight[] = [];
  for (const h of raw.slice(0, MAX_HIGHLIGHTS)) {
    if (!h || typeof h !== 'object') continue;
    const o = h as Partial<DriveHighlight>;
    if (!HIGHLIGHT_KINDS.has(o.kind as DriveHighlightKind)) continue;
    if (!finite(o.startDistanceM, 0, 2e7) || !finite(o.endDistanceM, 0, 2e7)) continue;
    if (!finite(o.lat, -90, 90) || !finite(o.lng, -180, 180)) continue;
    if (typeof o.description !== 'string') continue;
    const road = clampStr(o.road, 120);
    out.push({
      kind: o.kind as DriveHighlightKind,
      startDistanceM: o.startDistanceM,
      endDistanceM: o.endDistanceM,
      lat: o.lat,
      lng: o.lng,
      description: o.description.slice(0, 200),
      ...(road ? { road } : {}),
    });
  }
  return out;
}

function sanitizeRoute(raw: unknown, fallbackLabel: string): RouteCandidate | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<RouteCandidate>;
  if (!Array.isArray(r.points) || r.points.length < 2 || r.points.length > MY_DRIVE_MAX_POINTS) return undefined;
  if (!finite(r.lengthM, 1, 2e7) || !finite(r.travelTimeS, 0, 1e6)) return undefined;
  const points: RoutePoint[] = [];
  for (const pt of r.points) {
    if (!pt || typeof pt !== 'object') return undefined;
    const p = pt as Partial<RoutePoint>;
    if (!finite(p.lat, -90, 90) || !finite(p.lng, -180, 180) || !finite(p.distanceM, 0, 2e7)) return undefined;
    points.push({
      lat: p.lat,
      lng: p.lng,
      distanceM: p.distanceM,
      ...(finite(p.elevationM, -1000, 10_000) ? { elevationM: p.elevationM } : {}),
    });
  }
  const speedLimits: SpeedLimitSection[] = [];
  if (Array.isArray(r.speedLimits)) {
    for (const s of r.speedLimits.slice(0, MAX_SPEED_LIMITS)) {
      if (!s || typeof s !== 'object') continue;
      const o = s as Partial<SpeedLimitSection>;
      if (!finite(o.startDistanceM, 0, 2e7) || !finite(o.endDistanceM, 0, 2e7) || !finite(o.limitMs, 0, 100)) continue;
      speedLimits.push({
        startDistanceM: o.startDistanceM,
        endDistanceM: o.endDistanceM,
        limitMs: o.limitMs,
      });
    }
  }
  const roadSections: RoadSection[] = [];
  if (Array.isArray(r.roadSections)) {
    for (const s of r.roadSections.slice(0, MAX_ROAD_SECTIONS)) {
      if (!s || typeof s !== 'object') continue;
      const o = s as Partial<RoadSection>;
      if (!ROAD_KINDS.has(o.kind as RoadKind)) continue;
      if (!finite(o.startDistanceM, 0, 2e7) || !finite(o.endDistanceM, 0, 2e7)) continue;
      roadSections.push({
        kind: o.kind as RoadKind,
        startDistanceM: o.startDistanceM,
        endDistanceM: o.endDistanceM,
      });
    }
  }
  const maneuvers: Maneuver[] = [];
  if (Array.isArray(r.maneuvers)) {
    for (const m of r.maneuvers.slice(0, MAX_MANEUVERS)) {
      if (!m || typeof m !== 'object') continue;
      const o = m as Partial<Maneuver>;
      if (!finite(o.distanceM, 0, 2e7) || typeof o.instruction !== 'string') continue;
      const type: ManeuverType = MANEUVER_TYPES.has(o.type as ManeuverType) ? (o.type as ManeuverType) : 'other';
      const street = clampStr(o.street, 120);
      maneuvers.push({
        distanceM: o.distanceM,
        type,
        instruction: o.instruction.slice(0, 200),
        likelyStop: o.likelyStop === true,
        ...(street ? { street } : {}),
      });
    }
  }
  const id = clampStr(r.id, 120) ?? 'saved';
  const flavor: RouteFlavor = ROUTE_FLAVORS.has(r.flavor as RouteFlavor) ? (r.flavor as RouteFlavor) : 'thrilling';
  const label = clampStr(r.label, 200) ?? fallbackLabel;
  const noTrafficTravelTimeS = finite(r.noTrafficTravelTimeS, 0, 1e6) ? r.noTrafficTravelTimeS : r.travelTimeS;
  const departureTime = clampStr(r.departureTime, 40) ?? '';
  const arrivalTime = clampStr(r.arrivalTime, 40) ?? '';
  const dataSource: 'tomtom' | 'simulated' = r.dataSource === 'tomtom' ? 'tomtom' : 'simulated';
  return {
    id,
    flavor,
    label,
    lengthM: r.lengthM,
    travelTimeS: r.travelTimeS,
    noTrafficTravelTimeS,
    trafficDelayS: 0,
    departureTime,
    arrivalTime,
    points,
    speedLimits,
    roadSections,
    traffic: [],
    maneuvers,
    dataSource,
  };
}

/** Rebuilds an untrusted SpiritedDrive from an allow-list of fields only. */
function sanitizeDrive(d: unknown): SpiritedDrive | undefined {
  if (!d || typeof d !== 'object') return undefined;
  const o = d as Partial<SpiritedDrive>;
  if (typeof o.id !== 'string' || !o.id || o.id.length > 120) return undefined;
  if (typeof o.name !== 'string' || o.name.length > 200) return undefined;
  if (o.shape !== 'loop' && o.shape !== 'out-and-back') return undefined;
  const route = sanitizeRoute(o.route, o.name);
  const character = sanitizeCharacter(o.character);
  const highlights = sanitizeHighlights(o.highlights);
  if (!route || !character || !highlights) return undefined;
  const startRoad = clampStr(o.startRoad, 120);
  return {
    id: o.id,
    name: o.name,
    shape: o.shape,
    route,
    character,
    highlights,
    ...(finite(o.startDistanceM, 0, 2e7) ? { startDistanceM: o.startDistanceM } : {}),
    ...(startRoad ? { startRoad } : {}),
  };
}

export function sanitizeMyDrive(raw: unknown): MyDrive | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<MyDrive>;
  if (typeof r.id !== 'string' || !MY_DRIVE_ID.test(r.id)) return undefined;
  const drive = sanitizeDrive(r.drive);
  if (!drive) return undefined;
  const updatedAt = time(r.updatedAt);
  const drivenCount = finite(r.drivenCount, 0, 100_000) ? Math.floor(r.drivenCount) : 0;
  const saved = r.saved === true;
  if (!updatedAt || (!saved && drivenCount === 0)) return undefined;
  const rating = sanitizeRating(r.rating);
  const savedAt = saved ? time(r.savedAt) : undefined;
  const lastDrivenAt = drivenCount > 0 ? time(r.lastDrivenAt) : undefined;
  return {
    id: r.id,
    drive,
    saved,
    ...(savedAt ? { savedAt } : {}),
    drivenCount,
    ...(lastDrivenAt ? { lastDrivenAt } : {}),
    ...(rating && drivenCount > 0 ? { rating } : {}),
    updatedAt,
  };
}

/**
 * Stable id for a drive from its path, so the same drive found in a later search matches what was saved or rated.
 * FNV-1a over the shape and 64 evenly spaced points rounded to ~10 m.
 */
export function driveKey(drive: Pick<SpiritedDrive, 'shape' | 'route'>): string {
  const pts = drive.route.points;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x5bd1e995;
  const mix = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
  };
  mix(drive.shape);
  const n = Math.min(64, pts.length);
  for (let i = 0; i < n; i++) {
    const p = pts[Math.round((i * (pts.length - 1)) / Math.max(1, n - 1))];
    mix(`${Math.round(p.lat * 1e4)},${Math.round(p.lng * 1e4)};`);
  }
  return `d_${h1.toString(36)}${h2.toString(36)}`.slice(0, 40);
}
