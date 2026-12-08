import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_STYLE } from '../../src/shared/style';
import { CIVIC_2020, MODEL3_2022 } from '../../src/shared/fixtures/vehicles';
import { mphToMs } from '../../src/shared/units';
import type { DrivingStyle, ManeuverType, RoadSection, SpeedLimitSection, VehicleProfile } from '../../src/shared/types';
import {
  buildRouteQuery,
  congestionFromProgress,
  consumptionParams,
  likelyStopFor,
  mapTomTomManeuver,
  normalizeTomTomRoute,
  normalizeTomTomSearch,
  THRILL_MIN_EXHILARATION,
  thrillLevel,
  tomtomTileUrl,
  trafficSeverity,
  type TomTomRoute,
  type TomTomRouteResponse,
} from './tomtom';

// ---------------------------------------------------------------------------
// Realistic Bay Area TomTom Routing API v1 fixture (61 distinct points, 2 legs)
// ---------------------------------------------------------------------------

function makeBayAreaPoints(count: number): Array<{ latitude: number; longitude: number }> {
  const start = { lat: 37.4419, lng: -122.143 };
  const end = { lat: 37.5507, lng: -122.3138 };
  return Array.from({ length: count }, (_, i) => {
    const t = i / (count - 1);
    return {
      latitude: Number((start.lat + (end.lat - start.lat) * t).toFixed(6)),
      longitude: Number((start.lng + (end.lng - start.lng) * t).toFixed(6)),
    };
  });
}

const ALL_POINTS = makeBayAreaPoints(61);
// Leg 0: indices 0..30 (31 points). Leg 1: indices 30..60 (31 points), repeating leg 0's last point at index 31.
// Concatenated polyline has 62 points (indices 0..61); indices 30 and 31 share the exact same coordinates.
const LEG0_POINTS = ALL_POINTS.slice(0, 31);
const LEG1_POINTS = ALL_POINTS.slice(30);

const ROUTE_RESPONSE: TomTomRouteResponse = {
  formatVersion: '0.0.12',
  routes: [
    {
      summary: {
        lengthInMeters: 19350,
        travelTimeInSeconds: 1120,
        trafficDelayInSeconds: 330,
        trafficLengthInMeters: 3100,
        departureTime: '2026-12-03T17:30:00-08:00',
        arrivalTime: '2026-12-03T17:48:40-08:00',
        noTrafficTravelTimeInSeconds: 790,
        historicTrafficTravelTimeInSeconds: 980,
        liveTrafficIncidentsTravelTimeInSeconds: 240,
        fuelConsumptionInLiters: 1.42,
      },
      legs: [
        {
          summary: {
            lengthInMeters: 9675,
            travelTimeInSeconds: 560,
            trafficDelayInSeconds: 240,
            trafficLengthInMeters: 1900,
            departureTime: '2026-12-03T17:30:00-08:00',
            arrivalTime: '2026-12-03T17:39:20-08:00',
            noTrafficTravelTimeInSeconds: 320,
          },
          points: LEG0_POINTS,
        },
        {
          summary: {
            lengthInMeters: 9675,
            travelTimeInSeconds: 560,
            trafficDelayInSeconds: 90,
            trafficLengthInMeters: 1200,
            departureTime: '2026-12-03T17:39:20-08:00',
            arrivalTime: '2026-12-03T17:48:40-08:00',
            noTrafficTravelTimeInSeconds: 470,
          },
          points: LEG1_POINTS,
        },
      ],
      sections: [
        { startPointIndex: 0, endPointIndex: 61, sectionType: 'TRAVEL_MODE' },
        { startPointIndex: 0, endPointIndex: 10, sectionType: 'URBAN' },
        { startPointIndex: 10, endPointIndex: 50, sectionType: 'MOTORWAY' },
        { startPointIndex: 50, endPointIndex: 61, sectionType: 'URBAN' },
        { startPointIndex: 20, endPointIndex: 28, sectionType: 'TOLL' },
        { startPointIndex: 35, endPointIndex: 38, sectionType: 'TUNNEL' },
        {
          startPointIndex: 14,
          endPointIndex: 20,
          sectionType: 'TRAFFIC',
          simpleCategory: 'JAM',
          magnitudeOfDelay: 3,
          effectiveSpeedInKmh: 12,
          delayInSeconds: 240,
          tec: { effectCode: 1, causes: [{ mainCauseCode: 2 }] },
        },
        {
          startPointIndex: 40,
          endPointIndex: 44,
          sectionType: 'TRAFFIC',
          simpleCategory: 'ROAD_WORK',
          delayInSeconds: 90,
        },
        // Speed limits intentionally leave a gap between pointIndex 8 and 12 (2 urban + 2 motorway segments).
        { startPointIndex: 0, endPointIndex: 8, sectionType: 'SPEED_LIMIT', maxSpeedLimitInKmh: 56.327 },
        { startPointIndex: 12, endPointIndex: 50, sectionType: 'SPEED_LIMIT', maxSpeedLimitInKmh: 104.607 },
        { startPointIndex: 50, endPointIndex: 61, sectionType: 'SPEED_LIMIT', maxSpeedLimitInKmh: 56.327 },
        {
          startPointIndex: 0,
          endPointIndex: 10,
          sectionType: 'IMPORTANT_ROAD_STRETCH',
          importantRoadStretchIndex: 0,
          streetName: { text: 'Page Mill Road' },
        },
        {
          startPointIndex: 10,
          endPointIndex: 50,
          sectionType: 'IMPORTANT_ROAD_STRETCH',
          importantRoadStretchIndex: 1,
          roadNumbers: [{ text: 'I-280' }],
          streetName: { text: 'Junipero Serra Freeway' },
        },
      ],
      guidance: {
        instructions: [
          {
            routeOffsetInMeters: 0,
            pointIndex: 0,
            instructionType: 'LOCATION_DEPARTURE',
            maneuver: 'DEPART',
            street: 'El Camino Real',
            message: 'Head north on <street>El Camino Real</street>',
          },
          {
            routeOffsetInMeters: 1280,
            pointIndex: 4,
            instructionType: 'TURN',
            maneuver: 'TURN_RIGHT',
            junctionType: 'REGULAR',
            street: 'Page Mill Road',
            message: 'Turn right onto Page Mill Road',
          },
          {
            routeOffsetInMeters: 3200,
            pointIndex: 10,
            instructionType: 'TURN',
            maneuver: 'ENTER_MOTORWAY',
            junctionType: 'BIFURCATION',
            roadNumbers: ['I-280'],
            street: 'Junipero Serra Freeway',
            message: 'Merge onto I-280 N',
          },
          {
            routeOffsetInMeters: 8000,
            pointIndex: 25,
            instructionType: 'DIRECTION_INFO',
            maneuver: 'STRAIGHT',
            roadNumbers: ['I-280'],
            street: 'Junipero Serra Freeway',
            message: 'Continue on I-280',
          },
          {
            routeOffsetInMeters: 9675,
            pointIndex: 30,
            instructionType: 'LOCATION_WAYPOINT',
            maneuver: 'WAYPOINT_REACHED',
            street: 'Junipero Serra Freeway',
            message: 'Arrive at waypoint 1',
          },
          {
            routeOffsetInMeters: 16000,
            pointIndex: 50,
            instructionType: 'TURN',
            maneuver: 'TAKE_EXIT',
            junctionType: 'BIFURCATION',
            street: 'CA-92 E',
            roadNumbers: ['CA-92'],
            message: 'Take exit onto CA-92 E',
          },
          {
            routeOffsetInMeters: 16640,
            pointIndex: 52,
            instructionType: 'TURN',
            maneuver: 'TURN_LEFT',
            junctionType: 'REGULAR',
            street: 'South Delaware Street',
            message: 'Turn left onto South Delaware Street',
          },
          {
            routeOffsetInMeters: 17600,
            pointIndex: 55,
            instructionType: 'TURN',
            maneuver: 'ROUNDABOUT_RIGHT',
            junctionType: 'ROUNDABOUT',
            street: 'Concar Drive',
            message: 'At the roundabout, take the 1st exit onto Concar Drive',
          },
          {
            routeOffsetInMeters: 18500,
            pointIndex: 58,
            instructionType: 'TURN',
            maneuver: 'MAKE_UTURN',
            junctionType: 'REGULAR',
            street: 'Concar Drive',
            message: 'Make a U-turn on Concar Drive',
          },
          {
            routeOffsetInMeters: 19350,
            pointIndex: 61,
            instructionType: 'LOCATION_ARRIVAL',
            maneuver: 'ARRIVE',
            street: 'Bovet Road',
            message: 'Arrive at your destination',
          },
        ],
      },
    },
  ],
};

function assertContiguousPartition(sections: RoadSection[], lengthM: number) {
  const base = sections.filter((s) => s.kind === 'motorway' || s.kind === 'urban' || s.kind === 'rural');
  expect(base.length).toBeGreaterThan(0);
  expect(base[0].startDistanceM).toBe(0);
  for (let i = 1; i < base.length; i++) {
    expect(base[i].startDistanceM).toBeCloseTo(base[i - 1].endDistanceM, 6);
    expect(base[i].endDistanceM).toBeGreaterThan(base[i].startDistanceM);
  }
  expect(base.at(-1)!.endDistanceM).toBeCloseTo(lengthM, 6);
}

function assertContiguousSpeedLimits(sections: SpeedLimitSection[], lengthM: number) {
  expect(sections.length).toBeGreaterThan(0);
  expect(sections[0].startDistanceM).toBe(0);
  for (let i = 1; i < sections.length; i++) {
    expect(sections[i].startDistanceM).toBeCloseTo(sections[i - 1].endDistanceM, 6);
    expect(sections[i].endDistanceM).toBeGreaterThan(sections[i].startDistanceM);
  }
  expect(sections.at(-1)!.endDistanceM).toBeCloseTo(lengthM, 6);
}

describe('normalizeTomTomRoute', () => {
  const fallbackDeparture = new Date('2026-12-03T12:00:00Z');

  it('normalizes geometry, summary, fuel, road sections, traffic, speed limits, maneuvers, and label', () => {
    const route = ROUTE_RESPONSE.routes[0];
    const { candidate } = normalizeTomTomRoute(route, {
      id: 'tt-eco',
      flavor: 'eco',
      departure: fallbackDeparture,
    });

    // Points & cumulative distance
    expect(candidate.points).toHaveLength(LEG0_POINTS.length + LEG1_POINTS.length);
    expect(candidate.points[0].distanceM).toBe(0);
    for (let i = 1; i < candidate.points.length; i++) {
      expect(candidate.points[i].distanceM).toBeGreaterThanOrEqual(candidate.points[i - 1].distanceM);
    }
    expect(candidate.points.at(-1)!.distanceM).toBe(candidate.lengthM);
    expect(candidate.lengthM).toBeGreaterThan(15_000);

    // Summary & timestamps & fuel
    expect(candidate.travelTimeS).toBe(1120);
    expect(candidate.noTrafficTravelTimeS).toBe(790);
    expect(candidate.trafficDelayS).toBe(330);
    expect(candidate.departureTime).toBe(new Date('2026-12-03T17:30:00-08:00').toISOString());
    expect(candidate.arrivalTime).toBe(new Date('2026-12-03T17:48:40-08:00').toISOString());
    expect(candidate.providerFuelEstimate).toEqual({ liters: 1.42 });
    expect(candidate.dataSource).toBe('tomtom');

    // Road sections: contiguous partition of base kinds + overlays
    assertContiguousPartition(candidate.roadSections, candidate.lengthM);
    const baseKinds = candidate.roadSections.filter(
      (s) => s.kind === 'motorway' || s.kind === 'urban' || s.kind === 'rural',
    );
    expect(baseKinds.map((s) => s.kind)).toEqual(['urban', 'motorway', 'urban']);
    const overlays = candidate.roadSections.filter(
      (s) => s.kind === 'toll' || s.kind === 'tunnel' || s.kind === 'unpaved',
    );
    expect(overlays).toHaveLength(2);
    expect(overlays.some((s) => s.kind === 'toll')).toBe(true);
    expect(overlays.some((s) => s.kind === 'tunnel')).toBe(true);
    const baseCount = baseKinds.length;
    expect(candidate.roadSections.slice(baseCount)).toEqual(overlays);

    // Traffic sections
    expect(candidate.traffic).toHaveLength(2);
    const jam = candidate.traffic[0];
    expect(jam.severity).toBe('stationary');
    expect(jam.averageSpeedMs).toBeCloseTo(12 / 3.6, 1);
    expect(jam.delaySeconds).toBe(240);
    expect(jam.description?.toLowerCase()).toContain('accident');
    expect(jam.startDistanceM).toBe(candidate.points[14].distanceM);
    expect(jam.endDistanceM).toBe(candidate.points[20].distanceM);

    const work = candidate.traffic[1];
    expect(work.severity).toBe('roadwork');
    expect(work.delaySeconds).toBe(90);
    expect(work.startDistanceM).toBe(candidate.points[40].distanceM);
    expect(work.endDistanceM).toBe(candidate.points[44].distanceM);

    // Speed limits
    assertContiguousSpeedLimits(candidate.speedLimits, candidate.lengthM);
    expect(candidate.speedLimits[0].limitMs).toBeCloseTo(56.327 / 3.6, 4);
    const highwayLimit = candidate.speedLimits.find((s) => Math.abs(s.limitMs - 104.607 / 3.6) < 0.01);
    expect(highwayLimit).toBeDefined();
    // Gap between point 8 and point 12 should be filled conservatively (<= 55 mph = 24.59 m/s)
    const gapStart = candidate.points[8].distanceM;
    const gapEnd = candidate.points[12].distanceM;
    const gapSections = candidate.speedLimits.filter(
      (s) => s.endDistanceM > gapStart + 1 && s.startDistanceM < gapEnd - 1,
    );
    expect(gapSections.length).toBeGreaterThanOrEqual(1);
    for (const s of gapSections) {
      expect(s.limitMs).toBeLessThanOrEqual(mphToMs(55) + 0.01);
      expect(s.limitMs).toBeLessThanOrEqual(24.59);
    }

    // Maneuvers
    const types = candidate.maneuvers.map((m) => m.type);
    expect(types).not.toContain('straight'); // DIRECTION_INFO was dropped
    expect(candidate.maneuvers).toHaveLength(9); // 10 instructions minus DIRECTION_INFO
    expect(types).toEqual([
      'depart',
      'turn-right',
      'merge',
      'waypoint',
      'exit',
      'turn-left',
      'roundabout',
      'uturn',
      'arrive',
    ]);
    expect(candidate.maneuvers[0].instruction).toBe('Head north on El Camino Real');
    expect(candidate.maneuvers.at(-1)!.type).toBe('arrive');
    expect(candidate.maneuvers.at(-1)!.distanceM).toBe(candidate.lengthM);

    const byType = (t: ManeuverType) => candidate.maneuvers.find((m) => m.type === t)!;
    expect(byType('turn-right').likelyStop).toBe(true); // urban regular turn
    expect(byType('merge').likelyStop).toBe(false);
    expect(byType('waypoint').likelyStop).toBe(true);
    expect(byType('exit').likelyStop).toBe(false);
    expect(byType('turn-left').likelyStop).toBe(true);
    expect(byType('roundabout').likelyStop).toBe(false);
    expect(byType('uturn').likelyStop).toBe(true);
    expect(byType('arrive').likelyStop).toBe(true);

    for (let i = 1; i < candidate.maneuvers.length; i++) {
      expect(candidate.maneuvers[i].distanceM).toBeGreaterThanOrEqual(candidate.maneuvers[i - 1].distanceM);
    }

    // Label prefers IMPORTANT_ROAD_STRETCH
    expect(candidate.label.startsWith('Via I-280')).toBe(true);
  });

  it('extracts batteryConsumptionInkWh when fuelConsumptionInLiters is omitted', () => {
    const base = ROUTE_RESPONSE.routes[0];
    const evRoute: TomTomRoute = {
      ...base,
      summary: {
        lengthInMeters: base.summary.lengthInMeters,
        travelTimeInSeconds: base.summary.travelTimeInSeconds,
        trafficDelayInSeconds: base.summary.trafficDelayInSeconds,
        noTrafficTravelTimeInSeconds: base.summary.noTrafficTravelTimeInSeconds,
        departureTime: base.summary.departureTime,
        arrivalTime: base.summary.arrivalTime,
        batteryConsumptionInkWh: 3.15,
      },
    };
    const { candidate } = normalizeTomTomRoute(evRoute, {
      id: 'tt-ev',
      flavor: 'eco',
      departure: fallbackDeparture,
    });
    expect(candidate.providerFuelEstimate).toEqual({ kWh: 3.15 });
  });
});

describe('mapTomTomManeuver', () => {
  const cases: Array<[string | undefined, ManeuverType]> = [
    ['DEPART', 'depart'],
    ['ARRIVE', 'arrive'],
    ['ARRIVE_LEFT', 'arrive'],
    ['ARRIVE_RIGHT', 'arrive'],
    ['WAYPOINT_REACHED', 'waypoint'],
    ['WAYPOINT_LEFT', 'waypoint'],
    ['WAYPOINT_RIGHT', 'waypoint'],
    ['STRAIGHT', 'straight'],
    ['FOLLOW', 'straight'],
    ['KEEP_RIGHT', 'keep-right'],
    ['BEAR_RIGHT', 'keep-right'],
    ['KEEP_LEFT', 'keep-left'],
    ['BEAR_LEFT', 'keep-left'],
    ['TURN_RIGHT', 'turn-right'],
    ['TURN_LEFT', 'turn-left'],
    ['SHARP_RIGHT', 'sharp-right'],
    ['SHARP_LEFT', 'sharp-left'],
    ['MAKE_UTURN', 'uturn'],
    ['TRY_MAKE_UTURN', 'uturn'],
    ['ENTER_MOTORWAY', 'merge'],
    ['ENTER_FREEWAY', 'merge'],
    ['ENTER_HIGHWAY', 'merge'],
    ['ENTRANCE_RAMP', 'merge'],
    ['TAKE_EXIT', 'exit'],
    ['MOTORWAY_EXIT_LEFT', 'exit'],
    ['MOTORWAY_EXIT_RIGHT', 'exit'],
    ['ROUNDABOUT_CROSS', 'roundabout'],
    ['ROUNDABOUT_RIGHT', 'roundabout'],
    ['ROUNDABOUT_LEFT', 'roundabout'],
    ['ROUNDABOUT_BACK', 'roundabout'],
    ['TAKE_FERRY', 'other'],
    ['SWITCH_PARALLEL_ROAD', 'other'],
    ['SWITCH_MAIN_ROAD', 'other'],
    ['UNKNOWN_MANEUVER_CODE', 'other'],
    [undefined, 'other'],
  ];

  it.each(cases)('maps %s -> %s', (code, expected) => {
    expect(mapTomTomManeuver(code)).toBe(expected);
  });
});

describe('trafficSeverity', () => {
  it('maps ROAD_CLOSURE and ROAD_WORK categories first', () => {
    expect(trafficSeverity({ simpleCategory: 'ROAD_CLOSURE', magnitudeOfDelay: 1 })).toBe('closed');
    expect(trafficSeverity({ simpleCategory: 'ROAD_WORK', magnitudeOfDelay: 3 })).toBe('roadwork');
  });

  it('maps magnitudeOfDelay 1..4', () => {
    expect(trafficSeverity({ simpleCategory: 'JAM', magnitudeOfDelay: 1 })).toBe('slow');
    expect(trafficSeverity({ simpleCategory: 'JAM', magnitudeOfDelay: 2 })).toBe('queuing');
    expect(trafficSeverity({ simpleCategory: 'JAM', magnitudeOfDelay: 3 })).toBe('stationary');
    expect(trafficSeverity({ simpleCategory: 'JAM', magnitudeOfDelay: 4 })).toBe('stationary');
    expect(trafficSeverity({ simpleCategory: 'OTHER', magnitudeOfDelay: 4 })).toBe('closed');
  });

  it('handles magnitude 0 and undefined with and without effectiveSpeedInKmh', () => {
    expect(trafficSeverity({ simpleCategory: 'JAM', magnitudeOfDelay: 0 })).toBe('queuing');
    expect(trafficSeverity({ simpleCategory: 'OTHER', magnitudeOfDelay: 0 })).toBe('unknown');
    expect(trafficSeverity({ simpleCategory: 'JAM', magnitudeOfDelay: undefined })).toBe('queuing');
    expect(trafficSeverity({ simpleCategory: 'OTHER', magnitudeOfDelay: undefined })).toBe('unknown');
    expect(trafficSeverity({ magnitudeOfDelay: undefined, effectiveSpeedInKmh: 5 })).toBe('stationary');
    expect(trafficSeverity({ magnitudeOfDelay: 0, effectiveSpeedInKmh: 20 })).toBe('queuing');
    expect(trafficSeverity({ magnitudeOfDelay: undefined, effectiveSpeedInKmh: 45 })).toBe('slow');
  });
});

describe('likelyStopFor', () => {
  it('follows the stop matrix across maneuver type, junction type, and urban context', () => {
    expect(likelyStopFor('arrive', undefined, false)).toBe(true);
    expect(likelyStopFor('waypoint', 'ROUNDABOUT', false)).toBe(true);
    expect(likelyStopFor('uturn', 'REGULAR', false)).toBe(true);

    expect(likelyStopFor('depart', 'REGULAR', true)).toBe(false);
    expect(likelyStopFor('merge', 'REGULAR', true)).toBe(false);
    expect(likelyStopFor('exit', 'BIFURCATION', true)).toBe(false);
    expect(likelyStopFor('roundabout', 'ROUNDABOUT', true)).toBe(false);

    // Turns at roundabout/bifurcation never stop
    expect(likelyStopFor('turn-left', 'ROUNDABOUT', true)).toBe(false);
    expect(likelyStopFor('turn-right', 'BIFURCATION', true)).toBe(false);

    // Left/sharp-left stop even outside urban areas
    expect(likelyStopFor('turn-left', 'REGULAR', false)).toBe(true);
    expect(likelyStopFor('sharp-left', undefined, false)).toBe(true);

    // Right/sharp-right stop only in urban areas
    expect(likelyStopFor('turn-right', 'REGULAR', true)).toBe(true);
    expect(likelyStopFor('turn-right', 'REGULAR', false)).toBe(false);
    expect(likelyStopFor('sharp-right', undefined, true)).toBe(true);
    expect(likelyStopFor('sharp-right', undefined, false)).toBe(false);
  });
});

describe('buildRouteQuery', () => {
  it('builds query params for eco, fastest, and thrilling flavors with repeated sectionTypes', () => {
    const eco = buildRouteQuery({
      flavor: 'eco',
      style: DEFAULT_STYLE,
      vehicle: CIVIC_2020,
      includeConsumption: false,
    });
    expect(eco.get('routeType')).toBe('eco');
    expect(eco.get('hilliness')).toBeNull();
    expect(eco.get('windingness')).toBeNull();
    expect(eco.get('traffic')).toBe('true');
    expect(eco.get('computeTravelTimeFor')).toBe('all');
    expect(eco.get('routeRepresentation')).toBe('encodedPolyline');
    expect(eco.get('instructionsType')).toBe('text');
    expect(eco.get('language')).toBe('en-US');
    expect(eco.get('vehicleEngineType')).toBe('combustion');
    expect(eco.get('constantSpeedConsumptionInLitersPerHundredkm')).toBeNull();

    const sections = eco.getAll('sectionType');
    expect(sections).toEqual(
      expect.arrayContaining(['traffic', 'speedLimit', 'motorway', 'urban', 'tunnel', 'toll']),
    );
    expect(sections).not.toContain('tollRoad');

    const fastest = buildRouteQuery({
      flavor: 'fastest',
      style: DEFAULT_STYLE,
      vehicle: MODEL3_2022,
      departAt: '2026-12-03T17:30:00Z',
      maxAlternatives: 2,
      includeConsumption: true,
    });
    expect(fastest.get('routeType')).toBe('fastest');
    expect(fastest.get('departAt')).toBe('2026-12-03T17:30:00Z');
    expect(fastest.get('maxAlternatives')).toBe('2');
    expect(fastest.get('vehicleEngineType')).toBe('electric');
    expect(fastest.get('constantSpeedConsumptionInkWhPerHundredkm')).toBeTruthy();

    const thrillingNormal = buildRouteQuery({
      flavor: 'thrilling',
      style: { ...DEFAULT_STYLE, exhilaration: 50 },
      includeConsumption: false,
    });
    expect(thrillingNormal.get('routeType')).toBe('thrilling');
    expect(thrillingNormal.get('hilliness')).toBe('normal');
    expect(thrillingNormal.get('windingness')).toBe('normal');

    const thrillingHighExhilaration = buildRouteQuery({
      flavor: 'thrilling',
      style: { ...DEFAULT_STYLE, exhilaration: 75 },
      includeConsumption: false,
    });
    expect(thrillingHighExhilaration.get('hilliness')).toBe('high');
    expect(thrillingHighExhilaration.get('windingness')).toBe('high');

    const thrillingTwisty: DrivingStyle = {
      ...DEFAULT_STYLE,
      exhilaration: 25,
      preferences: { ...DEFAULT_STYLE.preferences, preferTwistyRoads: true },
    };
    const thrillingTwistyQ = buildRouteQuery({
      flavor: 'thrilling',
      style: thrillingTwisty,
      includeConsumption: false,
    });
    expect(thrillingTwistyQ.get('hilliness')).toBe('high');
    expect(thrillingTwistyQ.get('windingness')).toBe('high');

    // A thrilling request for an 'off' style (callers normally skip it) still sends valid values.
    const thrillingOff = buildRouteQuery({ flavor: 'thrilling', style: DEFAULT_STYLE, includeConsumption: false });
    expect(thrillingOff.get('hilliness')).toBe('normal');
    expect(thrillingOff.get('windingness')).toBe('normal');
  });

  it('thrillLevel: off below exhilaration 50 (unless twisty roads are preferred), normal 50-74, high from 75', () => {
    const at = (exhilaration: number, preferTwistyRoads = false): DrivingStyle => ({
      ...DEFAULT_STYLE,
      exhilaration,
      preferences: { ...DEFAULT_STYLE.preferences, preferTwistyRoads },
    });
    expect(thrillLevel(at(0))).toBe('off');
    expect(thrillLevel(at(25))).toBe('off');
    expect(thrillLevel(at(THRILL_MIN_EXHILARATION - 1))).toBe('off');
    expect(thrillLevel(at(THRILL_MIN_EXHILARATION))).toBe('normal');
    expect(thrillLevel(at(74))).toBe('normal');
    expect(thrillLevel(at(75))).toBe('high');
    expect(thrillLevel(at(100))).toBe('high');
    expect(thrillLevel(at(0, true))).toBe('high');
  });

  it('always avoids border crossings; adds motorway/toll avoidance only when preferences request it', () => {
    const base = buildRouteQuery({
      flavor: 'fastest',
      style: DEFAULT_STYLE,
      includeConsumption: false,
    });
    expect(base.getAll('avoid')).toEqual(['borderCrossings']);

    const both = buildRouteQuery({
      flavor: 'fastest',
      style: {
        ...DEFAULT_STYLE,
        preferences: { ...DEFAULT_STYLE.preferences, avoidHighways: true, avoidTolls: true },
      },
      includeConsumption: false,
    });
    expect(both.getAll('avoid')).toEqual(['borderCrossings', 'motorways', 'tollRoads']);
  });
});

describe('consumptionParams', () => {
  it('formats combustion parameters and keeps efficiency products <= 1', () => {
    const params = Object.fromEntries(consumptionParams(CIVIC_2020));
    expect(params.vehicleWeight).toBe(String(CIVIC_2020.massKg));
    expect(params.fuelEnergyDensityInMJoulesPerLiter).toBe(String(CIVIC_2020.fuel.energyMjPerUnit));
    expect(params.constantSpeedConsumptionInkWhPerHundredkm).toBeUndefined();

    const pairs = params.constantSpeedConsumptionInLitersPerHundredkm.split(':');
    expect(pairs.length).toBeGreaterThan(0);
    expect(pairs.length).toBeLessThanOrEqual(25);
    const speeds = pairs.map((p) => Number(p.split(',')[0]));
    for (let i = 1; i < speeds.length; i++) {
      expect(speeds[i]).toBeGreaterThan(speeds[i - 1]);
    }

    expect(Number(params.accelerationEfficiency) * Number(params.decelerationEfficiency)).toBeLessThanOrEqual(1);
    expect(Number(params.uphillEfficiency) * Number(params.downhillEfficiency)).toBeLessThanOrEqual(1);
  });

  it('formats electric parameters without fuelEnergyDensityInMJoulesPerLiter', () => {
    const params = Object.fromEntries(consumptionParams(MODEL3_2022));
    expect(params.constantSpeedConsumptionInkWhPerHundredkm).toBeTruthy();
    expect(params.constantSpeedConsumptionInLitersPerHundredkm).toBeUndefined();
    expect(params.fuelEnergyDensityInMJoulesPerLiter).toBeUndefined();
    expect(Number(params.accelerationEfficiency) * Number(params.decelerationEfficiency)).toBeLessThanOrEqual(1);
    expect(Number(params.uphillEfficiency) * Number(params.downhillEfficiency)).toBeLessThanOrEqual(1);
  });

  it('raises last curve value to at least penultimate and caps to <= 25 points', () => {
    const longDroppingCurve: VehicleProfile = {
      ...CIVIC_2020,
      constantSpeedConsumption: Array.from({ length: 30 }, (_, i) => ({
        speedKmh: 10 + i * 4,
        per100km: i === 29 ? 2.0 : 5.0 + i * 0.1,
      })),
    };
    const params = Object.fromEntries(consumptionParams(longDroppingCurve));
    const pairs = params.constantSpeedConsumptionInLitersPerHundredkm.split(':').map((p) => p.split(',').map(Number));
    expect(pairs.length).toBeLessThanOrEqual(25);
    expect(pairs.at(-1)![1]).toBeGreaterThanOrEqual(pairs.at(-2)![1]);
  });

  it('returns [] for CNG vehicles (fuel.unit === "kg")', () => {
    const cngVehicle: VehicleProfile = {
      ...CIVIC_2020,
      powertrain: 'cng',
      fuel: { kind: 'cng', energyMjPerUnit: 50, unit: 'kg' },
    };
    expect(consumptionParams(cngVehicle)).toEqual([]);
  });
});

describe('normalizeTomTomSearch', () => {
  it('maps TomTom result types, builds labels, maps position.lon -> lng, and drops non-US results', () => {
    const out = normalizeTomTomSearch([
      {
        type: 'POI',
        id: 'poi-1',
        poi: { name: 'Philz Coffee' },
        address: { freeformAddress: '101 Forest Ave, Palo Alto, CA', countryCode: 'US' },
        position: { lat: 37.442, lon: -122.161 },
      },
      {
        type: 'Point Address',
        id: 'addr-1',
        address: { freeformAddress: '1600 Amphitheatre Pkwy, Mountain View, CA', countryCode: 'US' },
        position: { lat: 37.422, lon: -122.084 },
      },
      {
        type: 'Street',
        id: 'st-1',
        address: { freeformAddress: 'El Camino Real, Palo Alto, CA', countryCode: 'US' },
        position: { lat: 37.445, lon: -122.165 },
      },
      {
        type: 'Geography',
        id: 'geo-1',
        address: { freeformAddress: 'San Mateo, CA', countryCode: 'US' },
        position: { lat: 37.563, lon: -122.325 },
      },
      {
        type: 'Cross Street',
        id: 'cs-1',
        address: { freeformAddress: 'Page Mill Rd & El Camino Real, Palo Alto, CA' },
        position: { lat: 37.426, lon: -122.144 },
      },
      {
        type: 'POI',
        id: 'ca-1',
        poi: { name: 'CN Tower' },
        address: { freeformAddress: 'Toronto, ON', countryCode: 'CA' },
        position: { lat: 43.6426, lon: -79.3871 },
      },
    ]);

    expect(out).toHaveLength(5);
    expect(out[0]).toEqual({
      id: 'poi-1',
      label: 'Philz Coffee, 101 Forest Ave, Palo Alto, CA',
      kind: 'POI',
      lat: 37.442,
      lng: -122.161,
    });
    expect(out[1].kind).toBe('Address');
    expect(out[2].kind).toBe('Street');
    expect(out[3].kind).toBe('Place');
    expect(out[4].kind).toBe('Intersection');
  });
});

describe('tomtomTileUrl', () => {
  beforeEach(() => {
    process.env.TOMTOM_API_KEY = 'test-key';
  });

  afterEach(() => {
    delete process.env.TOMTOM_API_KEY;
  });

  it('builds URLs for all 4 tile layers in light and dark variants', () => {
    expect(tomtomTileUrl('basemap', 12, 655, 1583, false)).toContain('/map/1/tile/basic/main/12/655/1583.png?key=test-key');
    expect(tomtomTileUrl('basemap-night', 12, 655, 1583, true)).toContain('/map/1/tile/basic/night/12/655/1583.png?key=test-key');
    expect(tomtomTileUrl('traffic-flow', 12, 655, 1583, false)).toContain('/traffic/map/4/tile/flow/relative0/12/655/1583.png?key=test-key');
    expect(tomtomTileUrl('traffic-flow', 12, 655, 1583, true)).toContain('/traffic/map/4/tile/flow/relative0-dark/12/655/1583.png?key=test-key');
    expect(tomtomTileUrl('traffic-incidents', 12, 655, 1583, false)).toContain('/traffic/map/4/tile/incidents/s0/12/655/1583.png?key=test-key');
    expect(tomtomTileUrl('traffic-incidents', 12, 655, 1583, true)).toContain('/traffic/map/4/tile/incidents/s0-dark/12/655/1583.png?key=test-key');
  });
});

describe('congestionFromProgress (typical / predicted traffic)', () => {
  // 10 km route, 101 points every 100 m; motorway 0-8 km, urban 8-10 km.
  const dAt = (i: number) => i * 100;
  const roads: RoadSection[] = [
    { startDistanceM: 0, endDistanceM: 8000, kind: 'motorway' },
    { startDistanceM: 8000, endDistanceM: 10_000, kind: 'urban' },
  ];
  const limits: SpeedLimitSection[] = [
    { startDistanceM: 0, endDistanceM: 8000, limitMs: mphToMs(65) },
    { startDistanceM: 8000, endDistanceM: 10_000, limitMs: mphToMs(30) },
  ];
  // Free flow 0-3 km (~28 m/s), crawl 3-6 km at 8 m/s, free 6-8 km, city 8-10 km at 7 m/s (signals, not a jam).
  const progress = [
    { pointIndex: 0, distanceInMeters: 0, travelTimeInSeconds: 0 },
    { pointIndex: 30, distanceInMeters: 3000, travelTimeInSeconds: 107 },
    { pointIndex: 60, distanceInMeters: 6000, travelTimeInSeconds: 482 },
    { pointIndex: 80, distanceInMeters: 8000, travelTimeInSeconds: 554 },
    { pointIndex: 100, distanceInMeters: 10_000, travelTimeInSeconds: 840 },
  ];
  const ctx = {
    distanceAtIndex: dAt,
    providerToRoute: 1,
    speedLimits: limits,
    roadSections: roads,
    incidents: [],
    roadNameAt: () => 'I-280',
  };

  it('flags the slow motorway stretch only, with delay and severity', () => {
    const out = congestionFromProgress(progress, ctx);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ startDistanceM: 3000, endDistanceM: 6000, severity: 'queuing' });
    expect(out[0].averageSpeedMs).toBeCloseTo(8, 1);
    expect(out[0].delaySeconds).toBeGreaterThan(250);
    expect(out[0].description).toMatch(/expected on I-280/);
  });

  it('defers to incident sections that already cover the stretch', () => {
    const incident = { startDistanceM: 3500, endDistanceM: 4500, delaySeconds: 120, severity: 'stationary' as const };
    expect(congestionFromProgress(progress, { ...ctx, incidents: [incident] })).toEqual([]);
    expect(congestionFromProgress([], ctx)).toEqual([]);
  });

  it('requests per-point travel times', () => {
    const q = buildRouteQuery({ flavor: 'eco', style: DEFAULT_STYLE, includeConsumption: false });
    expect(q.getAll('extendedRouteRepresentation').sort()).toEqual(['distance', 'travelTime']);
  });
});

describe('encodedPolyline decoding', () => {
  it('decodes TomTom legs[].encodedPolyline at precision 5 and 6 and preserves section indices', async () => {
    const { decodeTomTomPolyline } = await import('./tomtom');
    const { encodePolyline } = await import('../../src/shared/usBoundary');
    const coords: Array<[number, number]> = [
      [37.4419, -122.143],
      [37.485, -122.21],
      [37.5507, -122.3138],
    ];
    const p5 = encodePolyline(coords, 5);
    const decoded5 = decodeTomTomPolyline(p5, 5);
    expect(decoded5).toHaveLength(3);
    expect(decoded5[0].lat).toBeCloseTo(37.4419, 4);
    expect(decoded5[2].lng).toBeCloseTo(-122.3138, 4);

    const p6 = encodePolyline(coords, 6);
    const norm = normalizeTomTomRoute(
      {
        summary: { lengthInMeters: 19_000, travelTimeInSeconds: 1200 },
        legs: [{ encodedPolyline: p6, encodedPolylinePrecision: 6 }],
        sections: [{ startPointIndex: 0, endPointIndex: 2, sectionType: 'MOTORWAY' }],
      },
      { id: 'tt-enc', flavor: 'eco', departure: new Date('2026-12-07T12:00:00Z') },
    );
    expect(norm.candidate.points).toHaveLength(3);
    expect(norm.candidate.points[1].lat).toBeCloseTo(37.485, 5);
    expect(norm.candidate.roadSections[0].kind).toBe('motorway');
  });
});
