/**
 * Optional keyless Valhalla routing adapter (configured via `VALHALLA_BASE_URL`).
 *
 * Uses Valhalla's `/route` JSON POST endpoint (`costing: 'auto'`) with polyline6 geometry,
 * maneuver metadata (`highway`, `toll`, `rough`, `street_names`, optional `speed_limit`),
 * and optional `VALHALLA_API_KEY` (passed as `?api_key=` and `x-api-key`).
 */
import { withCumulativeDistance } from '../../src/shared/geo';
import type {
  LatLng,
  Maneuver,
  ManeuverType,
  RouteCandidate,
  RouteFlavor,
  SpeedLimitSection,
} from '../../src/shared/types';
import { kmhToMs, M_PER_MILE, mphToMs, msToMph } from '../../src/shared/units';
import { decodePolyline6 } from './osrm';
import {
  breakerOpen,
  buildRoadSections,
  completeSpeedLimits,
  fetchJson,
  labelFromShares,
  normalizeRef,
  roadShares,
  shortRoadName,
  type Interval,
  type RoadStretch,
} from './routingShared';

const TIMEOUT_MS = 12_000;
const US_LIMITS_MPH = [15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75];
const snapLimit = (mph: number) => US_LIMITS_MPH.reduce((best, v) => (Math.abs(v - mph) < Math.abs(best - mph) ? v : best));
const MOTORWAY_NAME = /\b(Freeway|Fwy|Expressway|Expy|Interstate|Turnpike|Tpke|Tollway|Thruway|Beltway)\b/i;
const REF_CANDIDATE = /^(?:Interstate|I|US|U\.S\.|[A-Z]{2}|SR|CR|Hwy|Route)[\s-]*\d+[A-Z]?(?:\s*(?:Business|Bus|Alt|Spur|Bypass))?$/i;

export interface ValhallaManeuver {
  type: number;
  instruction: string;
  verbal_succinct_transition_instruction?: string;
  street_names?: string[];
  begin_street_names?: string[];
  length: number;
  time: number;
  begin_shape_index?: number;
  end_shape_index?: number;
  toll?: boolean;
  highway?: boolean;
  rough?: boolean;
  unpaved?: boolean;
  roundabout_exit_count?: number;
  speed_limit?: number;
  max_speed?: number;
}

export interface ValhallaLeg {
  shape: string;
  summary: {
    length: number;
    time: number;
    has_toll?: boolean;
    has_highway?: boolean;
    has_ferry?: boolean;
  };
  maneuvers: ValhallaManeuver[];
}

export interface ValhallaTrip {
  units?: 'kilometers' | 'miles';
  summary: {
    length: number;
    time: number;
    has_toll?: boolean;
    has_highway?: boolean;
    has_ferry?: boolean;
  };
  legs: ValhallaLeg[];
}

export interface ValhallaRouteResponse {
  trip?: ValhallaTrip;
  alternates?: Array<{ trip?: ValhallaTrip }>;
}

export interface ValhallaRouteOptions {
  avoidHighways?: boolean;
  avoidTolls?: boolean;
  avoidUnpaved?: boolean;
  alternatives?: number | boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface NormalizedValhalla {
  candidate: RouteCandidate;
  stretches: RoadStretch[];
  estimatedLimitM: number;
}

/** True when `VALHALLA_BASE_URL` is configured and its circuit breaker is closed. */
export function valhallaConfigured(): boolean {
  return Boolean(process.env.VALHALLA_BASE_URL?.trim()) && !breakerOpen('valhalla');
}

/** Fetches one or more driving routes from a Valhalla `/route` server. */
export async function fetchValhallaRoutes(coords: LatLng[], opts: ValhallaRouteOptions = {}): Promise<ValhallaTrip[]> {
  const base = process.env.VALHALLA_BASE_URL?.trim().replace(/\/+$/, '');
  if (!base) throw new Error('Valhalla is not configured (set VALHALLA_BASE_URL)');

  const apiKey = process.env.VALHALLA_API_KEY?.trim();
  const url = apiKey ? `${base}/route?api_key=${encodeURIComponent(apiKey)}` : `${base}/route`;

  const autoOptions: Record<string, number | boolean> = {};
  if (opts.avoidHighways) autoOptions.use_highways = 0;
  if (opts.avoidTolls) autoOptions.use_tolls = 0;
  if (opts.avoidUnpaved) autoOptions.exclude_unpaved = true;

  const alternates = typeof opts.alternatives === 'number' ? opts.alternatives : opts.alternatives ? 2 : 0;
  const body: Record<string, unknown> = {
    locations: coords.map((p) => ({ lat: p.lat, lon: p.lng, type: 'break' })),
    costing: 'auto',
    directions_options: { units: 'kilometers' },
  };
  if (Object.keys(autoOptions).length) body.costing_options = { auto: autoOptions };
  if (alternates > 0 && coords.length === 2) body.alternates = alternates;

  const res = await fetchJson<ValhallaRouteResponse>(url, {
    provider: 'Valhalla routing',
    timeoutMs: opts.timeoutMs ?? TIMEOUT_MS,
    signal: opts.signal,
    init: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      body: JSON.stringify(body),
    },
  });

  const trips = [res.trip, ...(res.alternates?.map((a) => a.trip) ?? [])].filter(
    (t): t is ValhallaTrip => Boolean(t && Array.isArray(t.legs) && t.legs.length > 0),
  );
  if (!trips.length) throw new Error('Valhalla returned no routes');
  return trips;
}

/** Maps a Valhalla numeric maneuver type (`0..38`) to our normalized `ManeuverType`. */
export function mapValhallaManeuver(type: number): ManeuverType {
  switch (type) {
    case 1:
    case 2:
    case 3:
      return 'depart';
    case 4:
    case 5:
    case 6:
      return 'arrive';
    case 7:
    case 8:
    case 22:
    case 36:
      return 'straight';
    case 9:
    case 23:
      return 'keep-right';
    case 10:
      return 'turn-right';
    case 11:
      return 'sharp-right';
    case 12:
    case 13:
      return 'uturn';
    case 14:
      return 'sharp-left';
    case 15:
      return 'turn-left';
    case 16:
    case 24:
      return 'keep-left';
    case 17:
    case 18:
    case 19:
    case 25:
    case 37:
    case 38:
      return 'merge';
    case 20:
    case 21:
      return 'exit';
    case 26:
    case 27:
      return 'roundabout';
    default:
      return 'other';
  }
}

function splitStreetNames(names: string[] | undefined): { name?: string; ref?: string } {
  if (!names?.length) return {};
  const refs: string[] = [];
  const plain: string[] = [];
  for (const raw of names) {
    const s = raw.trim();
    if (!s) continue;
    if (REF_CANDIDATE.test(s)) {
      const norm = normalizeRef(s);
      if (norm) refs.push(norm);
    } else {
      plain.push(s);
    }
  }
  return {
    ...(plain.length ? { name: plain[0] } : {}),
    ...(refs.length ? { ref: refs.join(';') } : {}),
  };
}

function formatStreet(name?: string, ref?: string): string | undefined {
  const normRef = ref ? normalizeRef(ref) : undefined;
  const shortName = name?.trim() ? shortRoadName(name) : undefined;
  if (normRef && shortName && !shortName.includes(normRef)) return `${shortName} (${normRef})`;
  return shortName ?? normRef;
}

/**
 * Converts one Valhalla `trip` into a normalized `RouteCandidate` with `RoadStretch[]`
 * and `estimatedLimitM`, decoding each leg's polyline6 geometry.
 */
export function normalizeValhallaRoute(
  trip: ValhallaTrip,
  ctx: { id: string; flavor: RouteFlavor; departure: Date; label?: string },
): NormalizedValhalla {
  const allCoords: LatLng[] = [];
  const legOffsets: number[] = [];

  for (const leg of trip.legs) {
    const decoded = decodePolyline6(leg.shape);
    if (!decoded.length) {
      legOffsets.push(Math.max(0, allCoords.length - 1));
      continue;
    }
    const prev = allCoords.at(-1);
    const first = decoded[0];
    const sameJunction = prev && Math.abs(prev.lat - first.lat) < 1e-5 && Math.abs(prev.lng - first.lng) < 1e-5;
    if (sameJunction) {
      legOffsets.push(allCoords.length - 1);
      for (let i = 1; i < decoded.length; i++) allCoords.push(decoded[i]);
    } else {
      legOffsets.push(allCoords.length);
      for (const p of decoded) allCoords.push(p);
    }
  }

  const points = withCumulativeDistance(allCoords);
  const lengthM = points.at(-1)?.distanceM ?? 0;
  const unitMeters = trip.units === 'miles' ? M_PER_MILE : 1000;
  const rawLengthM = (trip.summary?.length ?? trip.legs.reduce((s, l) => s + (l.summary?.length ?? 0), 0)) * unitMeters;
  const scale = rawLengthM > 0 ? lengthM / rawLengthM : 1;

  interface SpanInfo {
    m: ValhallaManeuver;
    legIndex: number;
    start: number;
    end: number;
    name?: string;
    ref?: string;
  }

  const spans: SpanInfo[] = [];
  let cursor = 0;
  trip.legs.forEach((leg, legIndex) => {
    const baseOffset = legOffsets[legIndex] ?? 0;
    for (const m of leg.maneuvers) {
      let start = cursor;
      let end = cursor + Math.max(0, m.length) * unitMeters * scale;
      if (
        m.begin_shape_index !== undefined &&
        m.end_shape_index !== undefined &&
        m.begin_shape_index >= 0 &&
        m.end_shape_index >= m.begin_shape_index &&
        baseOffset + m.end_shape_index < points.length
      ) {
        start = points[baseOffset + m.begin_shape_index].distanceM;
        end = points[baseOffset + m.end_shape_index].distanceM;
      }
      cursor = end;
      const { name, ref } = splitStreetNames(m.street_names);
      spans.push({ m, legIndex, start, end, name, ref });
    }
  });

  const knownLimits: SpeedLimitSection[] = [];
  const motorway: Interval[] = [];
  const urban: Interval[] = [];
  const tunnel: Interval[] = [];
  const toll: Interval[] = [];
  const unpaved: Interval[] = [];
  const stretches: RoadStretch[] = [];
  const limitAt: Array<{ start: number; end: number; mph: number }> = [];
  let estimatedSpanM = 0;

  for (const s of spans) {
    const spanLen = s.end - s.start;
    if (spanLen < 0.5) continue;
    const isRamp = s.m.type >= 17 && s.m.type <= 21;
    const avgSpeedMs = spanLen / Math.max(1, s.m.time);
    const postedRaw = s.m.speed_limit ?? s.m.max_speed;
    let mph: number;
    let limitMs: number;

    if (typeof postedRaw === 'number' && Number.isFinite(postedRaw) && postedRaw > 0) {
      limitMs = trip.units === 'miles' ? mphToMs(postedRaw) : kmhToMs(postedRaw);
      mph = snapLimit(msToMph(limitMs));
    } else {
      mph = snapLimit(msToMph(avgSpeedMs / 0.85));
      const isMwHint = Boolean(s.m.highway || s.ref?.startsWith('I-') || (s.name && MOTORWAY_NAME.test(s.name)) || mph >= 60);
      if (isMwHint && !isRamp) mph = Math.min(Math.max(mph, 55), 70);
      else mph = Math.max(mph, 25);
      if (isRamp) mph = Math.min(mph, 45);
      limitMs = mphToMs(mph);
      estimatedSpanM += spanLen;
    }

    const isMw = Boolean(s.m.highway || s.ref?.startsWith('I-') || isRamp || (s.name && MOTORWAY_NAME.test(s.name)) || mph >= 60);
    knownLimits.push({ startDistanceM: s.start, endDistanceM: s.end, limitMs });
    limitAt.push({ start: s.start, end: s.end, mph });

    if (isMw) motorway.push({ start: s.start, end: s.end });
    else if (mph <= 40) urban.push({ start: s.start, end: s.end });
    if (s.m.toll || (s.name && /\b(Toll|Turnpike|Tollway)\b/i.test(s.name))) toll.push({ start: s.start, end: s.end });
    if (s.m.rough || s.m.unpaved) unpaved.push({ start: s.start, end: s.end });
    if (s.name && /\bTunnel\b/i.test(s.name)) tunnel.push({ start: s.start, end: s.end });

    stretches.push({
      ...(s.name ? { name: s.name } : {}),
      ...(s.ref ? { ref: s.ref } : {}),
      startDistanceM: s.start,
      endDistanceM: s.end,
      ...(Number.isFinite(avgSpeedMs) ? { rawSpeedMs: avgSpeedMs } : {}),
    });
  }

  const roadSections = buildRoadSections(lengthM, { motorway, urban, tunnel, toll, unpaved });
  const { sections: speedLimits, estimatedM: gapEstimatedM } = completeSpeedLimits(knownLimits, roadSections, lengthM);
  const mphAt = (d: number) => limitAt.find((x) => d >= x.start && d <= x.end)?.mph ?? 35;

  const maneuvers: Maneuver[] = [];
  const legCount = trip.legs.length;
  for (const s of spans) {
    const t = s.m.type;
    if ((t === 1 || t === 2 || t === 3) && s.legIndex > 0) continue;
    let type = mapValhallaManeuver(t);
    const isArrive = t === 4 || t === 5 || t === 6;
    const isLastArrive = isArrive && s.legIndex === legCount - 1;
    if (isArrive && !isLastArrive) type = 'waypoint';
    if (type === 'straight' && (t === 7 || t === 8 || t === 22)) continue;

    const d = Math.min(lengthM, s.start);
    const urbanHere = mphAt(Math.max(0, d - 30)) <= 45;
    let likelyStop = false;
    if (isArrive || type === 'uturn') likelyStop = true;
    else if (type === 'turn-left' || type === 'sharp-left') likelyStop = true;
    else if (type === 'turn-right' || type === 'sharp-right') likelyStop = urbanHere;

    const street = formatStreet(s.name, s.ref);
    maneuvers.push({
      distanceM: d,
      type,
      instruction: s.m.instruction,
      ...(street ? { street } : {}),
      likelyStop,
    });
  }
  if (!maneuvers.length || maneuvers.at(-1)!.type !== 'arrive') {
    maneuvers.push({ distanceM: lengthM, type: 'arrive', instruction: 'Arrive at your destination', likelyStop: true });
  }
  maneuvers[maneuvers.length - 1].distanceM = lengthM;

  const duration = Math.round(trip.summary?.time ?? trip.legs.reduce((s, l) => s + (l.summary?.time ?? 0), 0));
  const arrival = new Date(ctx.departure.getTime() + duration * 1000);
  const shares = roadShares(stretches, points);

  return {
    candidate: {
      id: ctx.id,
      flavor: ctx.flavor,
      label: ctx.label ?? labelFromShares(shares, lengthM, 'Valhalla route'),
      points,
      lengthM,
      travelTimeS: duration,
      noTrafficTravelTimeS: duration,
      trafficDelayS: 0,
      departureTime: ctx.departure.toISOString(),
      arrivalTime: arrival.toISOString(),
      traffic: [],
      speedLimits,
      maneuvers,
      roadSections,
      dataSource: 'simulated',
    },
    stretches,
    estimatedLimitM: Math.min(lengthM, estimatedSpanM + gapEstimatedM),
  };
}
