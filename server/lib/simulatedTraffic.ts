/**
 * WORKSTREAM B: simulated traffic for the keyless fallback (OSRM routes).
 *
 * Deterministic and explainable: congestion = time-of-day demand at the
 * departure's local time (weekday rush hours, weekend midday) x how
 * congestion-prone the road is (urban freeways worst, rural roads barely) x
 * metro size near that stretch, plus a small location-seeded variation so
 * jams sit in plausible, stable places. Output is ordinary TrafficSection[]
 * so the scoring and cue engines treat it exactly like live traffic; the
 * response is labeled trafficSource 'simulated'.
 */
import { haversineM, pointAtDistance } from '../../src/shared/geo';
import type { LatLng, RoadKind, RouteCandidate, TrafficSection, TrafficSeverity } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Local time
// ---------------------------------------------------------------------------

/** Coarse IANA zone for a US point (good enough to place rush hours). */
export function usTimeZoneAt(p: LatLng): string {
  const { lat, lng } = p;
  if (lat < 23.5 && lng < -154) return 'Pacific/Honolulu';
  if (lat > 50 && (lng < -129.9 || lng > 170)) return lng < -169.5 || lng > 0 ? 'America/Adak' : 'America/Anchorage';
  if (lat >= 31.3 && lat <= 37.0 && lng >= -114.8 && lng <= -109.05) return 'America/Phoenix';
  if (lng < -117) return 'America/Los_Angeles';
  if (lng < -114.05) return lat < 42 || lat > 45.5 ? 'America/Los_Angeles' : 'America/Denver';
  if (lng < -101.5) return 'America/Denver';
  // Central/Eastern line, by latitude band.
  const easternFrom = lat < 35 ? -85.0 : lat < 36.6 ? -85.3 : lat < 39 ? -86.0 : -87.2;
  return lng < easternFrom ? 'America/Chicago' : 'America/New_York';
}

export interface LocalTime {
  /** Fractional hour 0-24. */
  hour: number;
  /** 0 = Sunday. */
  weekday: number;
  timeZone: string;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

export function localTimeAt(date: Date, p: LatLng): LocalTime {
  const timeZone = usTimeZoneAt(p);
  let fmt = zoneFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
    zoneFormatters.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(date);
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? '0';
  return {
    hour: (Number(get('hour')) % 24) + Number(get('minute')) / 60,
    weekday: Math.max(0, WEEKDAYS.indexOf(get('weekday'))),
    timeZone,
  };
}

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

/** UTC offset of `timeZone` at instant `ms`, in ms (local = UTC + offset). One formatToParts call. */
export function utcOffsetMs(timeZone: string, ms: number): number {
  let fmt = offsetFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    offsetFormatters.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  // Whole seconds only: drop the instant's milliseconds before comparing.
  return asUtc - (ms - (((ms % 1000) + 1000) % 1000));
}

/**
 * Zone offsets only change on quarter-hour UTC boundaries (US DST switches happen on whole UTC hours), so one
 * offset per zone and UTC quarter hour is exact.
 */
const OFFSET_BUCKET_MS = 15 * 60 * 1000;

/**
 * Local wall-clock reader for one trip: one Intl call per time zone and quarter hour of the trip instead of one
 * per light or road chunk. Keep one per trip (its memo is per call site, never module-wide).
 */
export function createLocalClock(): (date: Date, timeZone: string) => LocalTime {
  const offsets = new Map<string, number>();
  return (date, timeZone) => {
    const ms = date.getTime();
    const key = `${timeZone}|${Math.floor(ms / OFFSET_BUCKET_MS)}`;
    let offset = offsets.get(key);
    if (offset === undefined) {
      offset = utcOffsetMs(timeZone, ms);
      offsets.set(key, offset);
    }
    const local = new Date(ms + offset);
    return { hour: local.getUTCHours() + local.getUTCMinutes() / 60, weekday: local.getUTCDay(), timeZone };
  };
}

// ---------------------------------------------------------------------------
// Demand & susceptibility
// ---------------------------------------------------------------------------

const bump = (h: number, center: number, width: number) => Math.exp(-(((h - center) / width) ** 2) / 2);

/** 0..~1.2 traffic demand for a local time (1 = typical weekday peak). */
export function demandAt({ hour, weekday }: Pick<LocalTime, 'hour' | 'weekday'>): number {
  const weekend = weekday === 0 || weekday === 6;
  if (weekend) return 0.08 + 0.5 * bump(hour, 13.5, 2.6);
  const friday = weekday === 5;
  return (
    0.06 +
    1.0 * bump(hour, 7.9, 1.05) + // AM peak (~6:30-9:30)
    0.32 * bump(hour, 12.5, 1.6) + // midday
    (friday ? 1.15 : 1.1) * bump(hour, 17.1, friday ? 1.7 : 1.45) // PM peak (~3:00-7:00)
  );
}

const SUSCEPTIBILITY: Record<RoadKind, number> = {
  motorway: 1.0,
  urban: 0.62,
  rural: 0.12,
  tunnel: 1.0,
  toll: 0.5,
  unpaved: 0,
};

/** Large US metros: [lat, lng, radius km, congestion weight]. */
const METROS: Array<[number, number, number, number]> = [
  [40.75, -73.98, 60, 1.0], // New York
  [34.05, -118.25, 70, 1.0], // Los Angeles
  [41.88, -87.63, 55, 0.95], // Chicago
  [37.6, -122.2, 55, 0.95], // SF Bay Area
  [37.34, -121.89, 30, 0.85], // San Jose
  [47.61, -122.33, 40, 0.9], // Seattle
  [38.9, -77.04, 45, 0.95], // Washington DC
  [42.36, -71.06, 45, 0.9], // Boston
  [33.75, -84.39, 50, 0.9], // Atlanta
  [29.76, -95.37, 55, 0.9], // Houston
  [32.78, -96.8, 55, 0.88], // Dallas-Fort Worth
  [32.76, -97.33, 30, 0.75], // Fort Worth
  [25.76, -80.19, 50, 0.85], // Miami
  [39.95, -75.17, 40, 0.85], // Philadelphia
  [33.45, -112.07, 45, 0.75], // Phoenix
  [42.33, -83.05, 40, 0.75], // Detroit
  [44.98, -93.27, 35, 0.75], // Minneapolis
  [32.72, -117.16, 35, 0.8], // San Diego
  [39.74, -104.99, 35, 0.8], // Denver
  [38.63, -90.2, 30, 0.65], // St. Louis
  [39.29, -76.61, 30, 0.75], // Baltimore
  [27.95, -82.46, 35, 0.72], // Tampa
  [28.54, -81.38, 35, 0.72], // Orlando
  [30.27, -97.74, 30, 0.85], // Austin
  [29.42, -98.49, 30, 0.7], // San Antonio
  [45.52, -122.68, 30, 0.78], // Portland
  [38.58, -121.49, 30, 0.65], // Sacramento
  [36.17, -115.14, 30, 0.7], // Las Vegas
  [40.44, -79.99, 25, 0.62], // Pittsburgh
  [39.1, -84.51, 25, 0.62], // Cincinnati
  [39.96, -82.99, 25, 0.6], // Columbus
  [41.5, -81.69, 25, 0.6], // Cleveland
  [39.77, -86.16, 25, 0.6], // Indianapolis
  [39.1, -94.58, 25, 0.6], // Kansas City
  [35.23, -80.84, 30, 0.72], // Charlotte
  [35.78, -78.64, 25, 0.62], // Raleigh
  [36.16, -86.78, 30, 0.72], // Nashville
  [30.33, -81.66, 25, 0.55], // Jacksonville
  [43.04, -87.91, 20, 0.55], // Milwaukee
  [40.76, -111.89, 25, 0.62], // Salt Lake City
  [35.47, -97.52, 20, 0.5], // Oklahoma City
  [35.15, -90.05, 20, 0.5], // Memphis
  [29.95, -90.07, 20, 0.6], // New Orleans
  [36.85, -76.29, 25, 0.62], // Hampton Roads
  [41.82, -71.41, 20, 0.55], // Providence
  [42.89, -78.88, 15, 0.45], // Buffalo
  [21.31, -157.86, 20, 0.8], // Honolulu
  [61.22, -149.9, 12, 0.35], // Anchorage
  [34.0, -117.4, 35, 0.8], // Inland Empire
  [33.7, -117.85, 30, 0.85], // Orange County
];

/** 0..1 metro congestion weight at a point (0.15 baseline for small towns/rural). */
export function metroWeightAt(p: LatLng): number {
  let w = 0.15;
  for (const [lat, lng, radiusKm, weight] of METROS) {
    if (Math.abs(p.lat - lat) > radiusKm / 80 || Math.abs(p.lng - lng) > radiusKm / 60) continue;
    const d = haversineM(p, { lat, lng }) / 1000;
    if (d < radiusKm) w = Math.max(w, weight * (1 - 0.55 * (d / radiusKm) ** 2));
  }
  return w;
}

/** Deterministic 0..1 noise from a location cell and a time bucket. */
function noise(p: LatLng, bucket: number): number {
  let h = Math.imul(Math.round(p.lat * 40) ^ 0x9e3779b1, 0x85ebca6b) ^ Math.imul(Math.round(p.lng * 40), 0xc2b2ae35) ^ bucket;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  return (h >>> 0) / 0xffffffff;
}

// ---------------------------------------------------------------------------
// Route simulation
// ---------------------------------------------------------------------------

export interface SimulatedTraffic {
  sections: TrafficSection[];
  delayS: number;
  /** Local departure time used for the model. */
  local: LocalTime;
}

function severityFor(ratio: number): TrafficSeverity {
  if (ratio < 0.22) return 'stationary';
  if (ratio < 0.5) return 'queuing';
  return 'slow';
}

const SEVERITY_TEXT: Record<TrafficSeverity, string> = {
  slow: 'Slow traffic',
  queuing: 'Queuing traffic',
  stationary: 'Stop-and-go traffic',
  closed: 'Road closed',
  roadwork: 'Roadwork',
  unknown: 'Traffic',
};

/**
 * Simulates congestion along a route that already has points, roadSections
 * and speedLimits. Chunks the route into ~800 m pieces, estimates a speed
 * ratio for each, and merges congested neighbors into TrafficSections.
 */
export function simulateTraffic(
  route: Pick<RouteCandidate, 'points' | 'lengthM' | 'roadSections' | 'speedLimits'>,
  departure: Date,
  roadNameAt?: (distanceM: number) => string | undefined,
): SimulatedTraffic {
  const start = route.points[0] ?? { lat: 39, lng: -98 };
  const chunkM = 800;
  const sections: TrafficSection[] = [];
  let delayS = 0;
  let elapsedS = 0;
  const clock = createLocalClock(); // one Intl call per zone and quarter hour, not one per 800 m chunk
  const localAt = (when: Date, p: LatLng) => clock(when, usTimeZoneAt(p));
  const local0 = localAt(departure, start);
  let open: { start: number; end: number; delay: number; freeTime: number; minRatio: number } | undefined;

  const close = () => {
    if (!open) return;
    const len = open.end - open.start;
    const congestedTime = open.freeTime + open.delay;
    if (len >= 300 && open.delay >= 8) {
      const avgSpeed = len / congestedTime;
      const ratio = open.freeTime / congestedTime;
      const severity = severityFor(Math.min(ratio, open.minRatio + 0.15));
      const road = roadNameAt?.((open.start + open.end) / 2);
      sections.push({
        startDistanceM: Math.round(open.start),
        endDistanceM: Math.round(open.end),
        delaySeconds: Math.round(open.delay),
        severity,
        averageSpeedMs: Math.round(avgSpeed * 10) / 10,
        description: `${SEVERITY_TEXT[severity]} (simulated)${road ? ` on ${road}` : ''}`,
      });
      delayS += open.delay;
    }
    open = undefined;
  };

  for (let d = 0; d < route.lengthM; d += chunkM) {
    const end = Math.min(route.lengthM, d + chunkM);
    const len = end - d;
    const mid = (d + end) / 2;
    const p = pointAtDistance(route.points, mid);
    const kind = roadKindAtMid(route.roadSections, mid);
    const limit = route.speedLimits.find((s) => mid >= s.startDistanceM && mid <= s.endDistanceM)?.limitMs ?? 20;
    const freeSpeed = limit * (kind === 'motorway' ? 0.97 : 0.85);
    const freeTime = len / freeSpeed;
    // Demand at the time the car actually reaches this chunk.
    const when = new Date(departure.getTime() + elapsedS * 1000);
    const local = localAt(when, p);
    const bucket = Math.floor(when.getTime() / (20 * 60 * 1000));
    const n = noise(p, bucket);
    const level = demandAt(local) * SUSCEPTIBILITY[kind] * metroWeightAt(p) * (0.6 + 0.8 * n);
    const ratio = speedRatioForLevel(level);
    const chunkDelay = ratio < 1 ? freeTime / ratio - freeTime : 0;
    elapsedS += freeTime + chunkDelay;
    if (ratio < 0.82) {
      if (!open) open = { start: d, end, delay: 0, freeTime: 0, minRatio: ratio };
      open.end = end;
      open.delay += chunkDelay;
      open.freeTime += freeTime;
      open.minRatio = Math.min(open.minRatio, ratio);
    } else {
      // Mild slowdowns still cost a little time but are not worth a section.
      if (ratio < 1) delayS += chunkDelay;
      close();
    }
  }
  close();
  return { sections, delayS: Math.round(delayS), local: local0 };
}

/**
 * Congested speed / free-flow speed for a congestion level. Below ~0.45
 * traffic flows; a typical big-city weekday peak (~1.0) roughly halves
 * freeway speed; only the worst spots (>= ~1.4) drop to stop-and-go.
 */
export function speedRatioForLevel(level: number): number {
  const x = Math.min(1, Math.max(0, (level - 0.45) / 0.95));
  const smooth = x * x * (3 - 2 * x);
  return Math.max(0.15, 1 - 0.82 * smooth);
}

function roadKindAtMid(sections: RouteCandidate['roadSections'], d: number): RoadKind {
  for (const s of sections) {
    if ((s.kind === 'motorway' || s.kind === 'urban' || s.kind === 'rural') && d >= s.startDistanceM && d <= s.endDistanceM) return s.kind;
  }
  return 'rural';
}
