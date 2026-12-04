/**
 * Deterministic spirited-drive fixtures shaped exactly like a real DriveDiscoveryResponse, so the drives engine and
 * UI can be built and tested before live discovery exists. PARENT-OWNED. Character numbers are hand-set to match
 * each route's synthetic shape (they are what the server would report, not recomputed here).
 */
import type { DriveDiscoveryResponse, SpiritedDrive } from '../types';
import { makeSyntheticRoute } from './routes';

/** Los Gatos, CA: the center of the sample search. */
export const SAMPLE_DRIVE_CENTER = { lat: 37.2358, lng: -121.9624 };

const center = SAMPLE_DRIVE_CENTER;

/** Tight, technical mountain loop: hairpins, a big climb and a long descent. */
export const SAMPLE_TWISTY_DRIVE: SpiritedDrive = {
  id: 'drive-twisty',
  name: 'Old Santa Cruz Hwy & Summit Rd loop',
  shape: 'loop',
  route: makeSyntheticRoute({
    id: 'drive-twisty-route',
    flavor: 'thrilling',
    label: 'Via Old Santa Cruz Hwy & Summit Rd',
    anchors: [center, { lat: 37.17, lng: -121.99 }, { lat: 37.12, lng: -121.97 }, { lat: 37.15, lng: -121.91 }, center],
    wiggle: { amplitudeM: 35, wavelengthM: 260 },
    hills: [{ atM: 14000, widthM: 16000, heightM: 650 }],
    baseElevationM: 120,
    speedLimitsMph: [
      { untilM: 2000, mph: 35 },
      { untilM: 26000, mph: 40 },
      { untilM: 99999, mph: 35 },
    ],
    roads: [
      { untilM: 2000, kind: 'urban' },
      { untilM: 26000, kind: 'rural' },
      { untilM: 99999, kind: 'urban' },
    ],
    traffic: [],
    maneuvers: [
      { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head south on Santa Cruz Ave' },
      { distanceM: 2000, type: 'turn-right', likelyStop: true, street: 'Old Santa Cruz Hwy' },
      { distanceM: 11000, type: 'turn-left', likelyStop: true, street: 'Summit Rd' },
      { distanceM: 99999, type: 'arrive', likelyStop: true, instruction: 'Arrive back in Los Gatos' },
    ],
  }),
  character: {
    curvatureDegPerKm: 410,
    cornersPerKm: 3.1,
    tightCornerShare: 0.42,
    sweeperShare: 0.45,
    elevationGainM: 690,
    elevationRangeM: 650,
    maxGradePct: 9.5,
    elevationKnown: true,
    motorwayShare: 0,
    urbanShare: 0.12,
    ruralShare: 0.88,
    unpavedShare: 0,
    avgLimitMs: 17.4,
    flowBandShare: 1,
    stopsPer10Km: 1.1,
    funScore: 88,
  },
  highlights: [
    {
      kind: 'twisty',
      startDistanceM: 4000,
      endDistanceM: 9500,
      lat: 37.19,
      lng: -121.985,
      description: '19 corners in 3.4 mi, several hairpins',
      road: 'Old Santa Cruz Hwy',
    },
    {
      kind: 'climb',
      startDistanceM: 6000,
      endDistanceM: 14000,
      lat: 37.16,
      lng: -121.985,
      description: 'Climbs 2,100 ft at up to 9%',
      road: 'Old Santa Cruz Hwy',
    },
    {
      kind: 'descent',
      startDistanceM: 16000,
      endDistanceM: 24000,
      lat: 37.14,
      lng: -121.93,
      description: 'Long 8% descent with tight bends',
      road: 'Summit Rd',
    },
  ],
};

/** Fast, flowing sweepers over rolling hills: momentum road. */
export const SAMPLE_SWEEPER_DRIVE: SpiritedDrive = {
  id: 'drive-sweepers',
  name: 'Uvas & McKean Rd loop',
  shape: 'loop',
  route: makeSyntheticRoute({
    id: 'drive-sweepers-route',
    flavor: 'thrilling',
    label: 'Via Uvas Rd & McKean Rd',
    anchors: [center, { lat: 37.17, lng: -121.84 }, { lat: 37.09, lng: -121.78 }, { lat: 37.13, lng: -121.88 }, center],
    wiggle: { amplitudeM: 60, wavelengthM: 900 },
    hills: [
      { atM: 12000, widthM: 6000, heightM: 120 },
      { atM: 24000, widthM: 7000, heightM: 160 },
    ],
    baseElevationM: 90,
    speedLimitsMph: [
      { untilM: 3000, mph: 35 },
      { untilM: 32000, mph: 50 },
      { untilM: 99999, mph: 35 },
    ],
    roads: [
      { untilM: 3000, kind: 'urban' },
      { untilM: 32000, kind: 'rural' },
      { untilM: 99999, kind: 'urban' },
    ],
    traffic: [],
    maneuvers: [
      { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head east on Blossom Hill Rd' },
      { distanceM: 3000, type: 'turn-right', likelyStop: true, street: 'McKean Rd' },
      { distanceM: 18000, type: 'turn-right', likelyStop: true, street: 'Uvas Rd' },
      { distanceM: 99999, type: 'arrive', likelyStop: true, instruction: 'Arrive back in Los Gatos' },
    ],
  }),
  character: {
    curvatureDegPerKm: 150,
    cornersPerKm: 1.3,
    tightCornerShare: 0.05,
    sweeperShare: 0.75,
    elevationGainM: 300,
    elevationRangeM: 160,
    maxGradePct: 5,
    elevationKnown: true,
    motorwayShare: 0,
    urbanShare: 0.15,
    ruralShare: 0.85,
    unpavedShare: 0,
    avgLimitMs: 21.1,
    flowBandShare: 1,
    stopsPer10Km: 0.8,
    funScore: 74,
  },
  highlights: [
    {
      kind: 'sweepers',
      startDistanceM: 18000,
      endDistanceM: 30000,
      lat: 37.11,
      lng: -121.82,
      description: 'Flowing 50 mph sweepers along the reservoirs',
      road: 'Uvas Rd',
    },
  ],
};

/** Mostly straight, open highway with a little elevation: easy cruise, low fun. */
export const SAMPLE_OPEN_ROAD_DRIVE: SpiritedDrive = {
  id: 'drive-open-road',
  name: 'CA-17 & CA-85 out-and-back',
  shape: 'out-and-back',
  route: makeSyntheticRoute({
    id: 'drive-open-road-route',
    flavor: 'thrilling',
    label: 'Via CA-17',
    anchors: [center, { lat: 37.12, lng: -122.0 }, center],
    hills: [{ atM: 9000, widthM: 9000, heightM: 300 }],
    baseElevationM: 120,
    speedLimitsMph: [{ untilM: 99999, mph: 55 }],
    roads: [{ untilM: 99999, kind: 'motorway' }],
    traffic: [],
    maneuvers: [
      { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Merge onto CA-17 S' },
      { distanceM: 13000, type: 'uturn', likelyStop: true, instruction: 'Turn around at Summit Rd' },
      { distanceM: 99999, type: 'arrive', likelyStop: true, instruction: 'Arrive back in Los Gatos' },
    ],
  }),
  character: {
    curvatureDegPerKm: 45,
    cornersPerKm: 0.4,
    tightCornerShare: 0,
    sweeperShare: 0.6,
    elevationGainM: 300,
    elevationRangeM: 300,
    maxGradePct: 6,
    elevationKnown: true,
    motorwayShare: 1,
    urbanShare: 0,
    ruralShare: 0,
    unpavedShare: 0,
    avgLimitMs: 24.6,
    flowBandShare: 0.2,
    stopsPer10Km: 0.4,
    funScore: 31,
  },
  highlights: [
    {
      kind: 'open-road',
      startDistanceM: 2000,
      endDistanceM: 12000,
      lat: 37.18,
      lng: -121.98,
      description: 'Steady 55 mph climb over the summit',
      road: 'CA-17',
    },
  ],
};

export const SAMPLE_DRIVE_RESPONSE: DriveDiscoveryResponse = {
  drives: [SAMPLE_TWISTY_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_OPEN_ROAD_DRIVE],
  area: { ...SAMPLE_DRIVE_CENTER, radiusM: 32_187, label: 'Los Gatos, CA' },
  dataSource: 'osm',
  fetchedAt: '2026-12-04T18:00:00.000Z',
  warnings: [],
};
