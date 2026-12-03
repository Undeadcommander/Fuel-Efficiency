/**
 * Deterministic synthetic routes shaped exactly like real RouteCandidates, so
 * the plan engine and UI can be built before live routing exists.
 * PARENT-OWNED.
 */
import { bearingDeg, destination, haversineM, pointAtDistance } from '../geo';
import { mphToMs } from '../units';
import type {
  LatLng,
  Maneuver,
  RoadSection,
  RouteCandidate,
  RouteFlavor,
  RouteResponse,
  SpeedLimitSection,
  TrafficControl,
  TrafficSection,
} from '../types';

interface SyntheticSpec {
  id: string;
  flavor: RouteFlavor;
  label: string;
  anchors: LatLng[];
  /** Lateral wiggle amplitude (m) and wavelength (m) -> curvature. */
  wiggle?: { amplitudeM: number; wavelengthM: number };
  /** Hills: center (m along route), width (m), height (m, negative for valleys). */
  hills: Array<{ atM: number; widthM: number; heightM: number }>;
  baseElevationM: number;
  speedLimitsMph: Array<{ untilM: number; mph: number }>;
  roads: Array<{ untilM: number; kind: RoadSection['kind'] }>;
  traffic: TrafficSection[];
  maneuvers: Array<Omit<Maneuver, 'instruction'> & { instruction?: string }>;
  spacingM?: number;
  /** Stop signs / traffic lights along the route (omit = unknown, like a failed lookup). */
  controls?: Array<{ atM: number; kind: TrafficControl['kind']; crossStreet?: string }>;
}

/** Typical delay per control for a typical driver at default settings (≈ chance × wait + slowing/pulling away). */
const TYPICAL_CONTROL_DELAY_S: Record<TrafficControl['kind'], number> = {
  signal: 17,
  'pedestrian-signal': 4,
  'stop-sign': 13,
  'all-way-stop': 15,
  yield: 3,
};

function sampleLine(anchors: LatLng[], spacingM: number): LatLng[] {
  const out: LatLng[] = [anchors[0]];
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1];
    const b = anchors[i];
    const len = haversineM(a, b);
    const brg = bearingDeg(a, b);
    const n = Math.max(1, Math.round(len / spacingM));
    for (let k = 1; k <= n; k++) out.push(destination(a, brg, (len * k) / n));
  }
  return out;
}

function sectionsFrom<T extends { untilM: number }>(rows: T[], total: number) {
  let start = 0;
  return rows.map((r) => {
    const s = { start, end: Math.min(r.untilM, total), row: r };
    start = s.end;
    return s;
  });
}

export function makeSyntheticRoute(spec: SyntheticSpec, departure = new Date('2026-12-02T16:30:00-08:00')): RouteCandidate {
  const spacing = spec.spacingM ?? 25;
  let pts = sampleLine(spec.anchors, spacing);
  if (spec.wiggle) {
    const { amplitudeM, wavelengthM } = spec.wiggle;
    let along = 0;
    pts = pts.map((p, i) => {
      if (i === 0 || i === pts.length - 1) return p;
      along += haversineM(pts[i - 1], p);
      const brg = bearingDeg(pts[i - 1], pts[i + 1]);
      const offset = amplitudeM * Math.sin((2 * Math.PI * along) / wavelengthM);
      return destination(p, brg + 90, offset);
    });
  }
  let total = 0;
  const points = pts.map((p, i) => {
    if (i > 0) total += haversineM(pts[i - 1], p);
    let elevationM = spec.baseElevationM;
    for (const h of spec.hills) {
      const x = (total - h.atM) / (h.widthM / 2);
      if (Math.abs(x) < 1) elevationM += (h.heightM * (1 + Math.cos(Math.PI * x))) / 2;
    }
    return { lat: p.lat, lng: p.lng, distanceM: total, elevationM: Math.round(elevationM * 10) / 10 };
  });
  const lengthM = total;

  const speedLimits: SpeedLimitSection[] = sectionsFrom(spec.speedLimitsMph, lengthM).map((s) => ({
    startDistanceM: s.start,
    endDistanceM: s.end,
    limitMs: mphToMs(s.row.mph),
  }));
  const roadSections: RoadSection[] = sectionsFrom(spec.roads, lengthM).map((s) => ({
    startDistanceM: s.start,
    endDistanceM: s.end,
    kind: s.row.kind,
  }));

  // Free-flow time at 90% of the limit plus 20 s per likely stop.
  let freeFlow = 0;
  for (const s of speedLimits) freeFlow += (s.endDistanceM - s.startDistanceM) / (s.limitMs * 0.9);
  freeFlow += spec.maneuvers.filter((m) => m.likelyStop).length * 20;
  // Like a real provider's ETA, include typical waits at stop signs and lights (expected red wait + slowing and
  // pulling away), except where a likely-stop turn at the same spot is already counted above.
  const turnStops = spec.maneuvers.filter((m) => m.likelyStop).map((m) => m.distanceM);
  for (const c of spec.controls ?? []) {
    if (turnStops.some((d) => Math.abs(d - c.atM) <= 90)) continue;
    freeFlow += TYPICAL_CONTROL_DELAY_S[c.kind];
  }
  const trafficDelayS = spec.traffic.reduce((sum, t) => sum + t.delaySeconds, 0);
  const travelTimeS = Math.round(freeFlow + trafficDelayS);
  const arrival = new Date(departure.getTime() + travelTimeS * 1000);

  const maneuvers: Maneuver[] = spec.maneuvers.map((m) => ({
    ...m,
    distanceM: Math.min(m.distanceM, lengthM),
    instruction: m.instruction ?? `${m.type.replace('-', ' ')}${m.street ? ` onto ${m.street}` : ''}`,
  }));

  return {
    id: spec.id,
    flavor: spec.flavor,
    label: spec.label,
    points,
    lengthM,
    travelTimeS,
    noTrafficTravelTimeS: Math.round(freeFlow),
    trafficDelayS,
    departureTime: departure.toISOString(),
    arrivalTime: arrival.toISOString(),
    traffic: spec.traffic,
    speedLimits,
    maneuvers,
    roadSections,
    dataSource: 'simulated',
    ...(spec.controls && {
      trafficControls: spec.controls
        .filter((c) => c.atM > 0 && c.atM < lengthM)
        .sort((a, b) => a.atM - b.atM)
        .map((c): TrafficControl => {
          const at = pointAtDistance(points, c.atM);
          return { lat: at.lat, lng: at.lng, distanceM: c.atM, kind: c.kind, ...(c.crossStreet && { crossStreet: c.crossStreet }) };
        }),
    }),
  };
}

const PALO_ALTO: LatLng = { lat: 37.4419, lng: -122.143 };
const WOODSIDE: LatLng = { lat: 37.4299, lng: -122.2539 };
const SAN_MATEO: LatLng = { lat: 37.5507, lng: -122.3138 };

/** ~20 km commute: city streets -> freeway (with a jam) -> city. */
export const SAMPLE_ECO_ROUTE = makeSyntheticRoute({
  id: 'sample-eco',
  flavor: 'eco',
  label: 'Via El Camino & I-280 N',
  anchors: [PALO_ALTO, { lat: 37.4512, lng: -122.1702 }, { lat: 37.4687, lng: -122.2316 }, { lat: 37.5254, lng: -122.2905 }, SAN_MATEO],
  hills: [
    { atM: 9500, widthM: 3500, heightM: 70 },
    { atM: 14500, widthM: 2500, heightM: -25 },
  ],
  baseElevationM: 25,
  speedLimitsMph: [
    { untilM: 2600, mph: 35 },
    { untilM: 4000, mph: 45 },
    { untilM: 16500, mph: 65 },
    { untilM: 99999, mph: 35 },
  ],
  roads: [
    { untilM: 4000, kind: 'urban' },
    { untilM: 16500, kind: 'motorway' },
    { untilM: 99999, kind: 'urban' },
  ],
  traffic: [
    { startDistanceM: 11200, endDistanceM: 12600, delaySeconds: 150, severity: 'queuing', averageSpeedMs: mphToMs(22), description: 'Slow traffic near Edgewood Rd' },
  ],
  maneuvers: [
    { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head west on University Ave' },
    { distanceM: 1200, type: 'turn-right', likelyStop: true, street: 'El Camino Real' },
    { distanceM: 2600, type: 'turn-left', likelyStop: true, street: 'Sand Hill Rd' },
    { distanceM: 4000, type: 'merge', likelyStop: false, street: 'I-280 N' },
    { distanceM: 16500, type: 'exit', likelyStop: false, street: 'CA-92 E' },
    { distanceM: 18200, type: 'turn-right', likelyStop: true, street: 'El Camino Real' },
    { distanceM: 99999, type: 'arrive', likelyStop: true, instruction: 'Arrive in San Mateo' },
  ],
  controls: [
    { atM: 450, kind: 'stop-sign', crossStreet: 'Waverley St' },
    { atM: 800, kind: 'signal', crossStreet: 'Alma St' },
    { atM: 1200, kind: 'signal', crossStreet: 'El Camino Real' },
    { atM: 1750, kind: 'pedestrian-signal' },
    { atM: 2100, kind: 'signal', crossStreet: 'Cambridge Ave' },
    { atM: 2600, kind: 'signal', crossStreet: 'Sand Hill Rd' },
    { atM: 17400, kind: 'signal', crossStreet: '3rd Ave' },
    { atM: 18200, kind: 'signal', crossStreet: 'El Camino Real' },
    { atM: 18900, kind: 'all-way-stop', crossStreet: 'Elm St' },
  ],
});

/** Shorter in time, slightly longer distance, higher freeway speed, bigger jam. */
export const SAMPLE_FASTEST_ROUTE = makeSyntheticRoute({
  id: 'sample-fastest',
  flavor: 'fastest',
  label: 'Via US-101 N',
  anchors: [PALO_ALTO, { lat: 37.4602, lng: -122.1352 }, { lat: 37.5165, lng: -122.2241 }, SAN_MATEO],
  hills: [],
  baseElevationM: 8,
  speedLimitsMph: [
    { untilM: 1800, mph: 30 },
    { untilM: 17000, mph: 65 },
    { untilM: 99999, mph: 35 },
  ],
  roads: [
    { untilM: 1800, kind: 'urban' },
    { untilM: 17000, kind: 'motorway' },
    { untilM: 99999, kind: 'urban' },
  ],
  traffic: [
    { startDistanceM: 6000, endDistanceM: 9800, delaySeconds: 420, severity: 'stationary', averageSpeedMs: mphToMs(9), description: 'Stop-and-go near Whipple Ave' },
  ],
  maneuvers: [
    { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head east on University Ave' },
    { distanceM: 1800, type: 'merge', likelyStop: false, street: 'US-101 N' },
    { distanceM: 17000, type: 'exit', likelyStop: false, street: '3rd Ave' },
    { distanceM: 18400, type: 'turn-left', likelyStop: true, street: 'El Camino Real' },
    { distanceM: 99999, type: 'arrive', likelyStop: true, instruction: 'Arrive in San Mateo' },
  ],
});

/** Twisty, hilly back-road option for fun-weighted styles. */
export const SAMPLE_THRILLING_ROUTE = makeSyntheticRoute({
  id: 'sample-thrilling',
  flavor: 'thrilling',
  label: 'Via Woodside & Skyline Blvd',
  anchors: [PALO_ALTO, WOODSIDE, { lat: 37.4573, lng: -122.3138 }, { lat: 37.5011, lng: -122.3396 }, SAN_MATEO],
  wiggle: { amplitudeM: 45, wavelengthM: 600 },
  hills: [
    { atM: 13000, widthM: 9000, heightM: 520 },
    { atM: 24000, widthM: 5000, heightM: 150 },
  ],
  baseElevationM: 60,
  speedLimitsMph: [
    { untilM: 3000, mph: 35 },
    { untilM: 9000, mph: 40 },
    { untilM: 28000, mph: 45 },
    { untilM: 99999, mph: 35 },
  ],
  roads: [
    { untilM: 3000, kind: 'urban' },
    { untilM: 28000, kind: 'rural' },
    { untilM: 99999, kind: 'urban' },
  ],
  traffic: [],
  maneuvers: [
    { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head west on University Ave' },
    { distanceM: 3000, type: 'turn-right', likelyStop: true, street: 'Woodside Rd' },
    { distanceM: 9000, type: 'turn-right', likelyStop: true, street: 'Skyline Blvd' },
    { distanceM: 28000, type: 'turn-right', likelyStop: true, street: 'CA-92 E' },
    { distanceM: 99999, type: 'arrive', likelyStop: true, instruction: 'Arrive in San Mateo' },
  ],
  controls: [
    { atM: 1500, kind: 'signal', crossStreet: 'Middlefield Rd' },
    { atM: 3000, kind: 'signal', crossStreet: 'Woodside Rd' },
    { atM: 9000, kind: 'stop-sign', crossStreet: 'Skyline Blvd' },
    { atM: 20500, kind: 'yield', crossStreet: 'Kings Mountain Rd' },
    { atM: 28000, kind: 'stop-sign', crossStreet: 'CA-92' },
  ],
});

export const SAMPLE_ROUTE_RESPONSE: RouteResponse = {
  candidates: [SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE, SAMPLE_THRILLING_ROUTE],
  fetchedAt: '2026-12-03T00:30:00.000Z',
  trafficSource: 'simulated',
  warnings: [],
};
