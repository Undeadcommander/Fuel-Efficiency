/**
 * Spirited-drive traffic conditions: busyness model, incident boxes and matching, live traffic, keyless fallback, and
 * the incident lookup that runs alongside discovery.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUSYNESS_HOURS } from '../../src/shared/api';
import { destination, withCumulativeDistance } from '../../src/shared/geo';
import type { DriveConditionsDrive, LatLng, SpiritedDrive } from '../../src/shared/types';
import {
  areaIncidentBoxes,
  bboxAreaKm2,
  busynessFor,
  driveConditions,
  incidentBoxes,
  incidentCategory,
  normalizeIncidents,
  ON_DRIVE_M,
  resetAreaLookups,
  startDiscoveryConditions,
  stopsAlong,
} from './driveConditions';
import { resetBreakers } from './routingShared';
import { INCIDENT_BBOX_MAX_KM2, resetTomTomPacer, type TomTomIncident } from './tomtom';

const START: LatLng = { lat: 37.2358, lng: -121.9624 };

/** A square loop about `sideM` on a side, eastward first. */
function loop(id: string, from: LatLng = START, sideM = 4000, extra: Partial<DriveConditionsDrive> = {}): DriveConditionsDrive {
  const path: LatLng[] = [from];
  for (const bearing of [90, 180, 270, 0]) {
    const last = path[path.length - 1];
    for (let k = 1; k <= 10; k++) path.push(destination(last, bearing, (sideM * k) / 10));
  }
  return { id, path, lengthM: sideM * 4, travelTimeS: 900, motorwayShare: 0, urbanShare: 0.1, ...extra };
}

describe('busynessFor', () => {
  // Wed 2026-12-09 00:00 PST = 08:00 UTC.
  const wedMidnight = Date.parse('2026-12-09T08:00:00Z');

  it('peaks at weekday rush hours and is quiet overnight', () => {
    const b = busynessFor(loop('a', START, 4000, { urbanShare: 0.6 }), wedMidnight);
    expect(b).toHaveLength(BUSYNESS_HOURS);
    const at = (h: number) => b[h];
    expect(at(17)).toBeGreaterThan(at(3) + 0.3); // 5 PM vs 3 AM
    expect(at(8)).toBeGreaterThan(at(11)); // 8 AM rush vs late morning
    for (const x of b) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1);
    }
  });

  it('is lower on quiet rural roads than on urban ones at the same hour', () => {
    const urban = busynessFor(loop('u', START, 4000, { urbanShare: 0.8 }), wedMidnight);
    const rural = busynessFor(loop('r', { lat: 41.5, lng: -117.5 }, 4000, { urbanShare: 0 }), wedMidnight);
    expect(urban[17]).toBeGreaterThan(rural[17]);
  });

  it('gives rural roads a weekend-midday leisure bump', () => {
    const satMidnight = Date.parse('2026-12-12T08:00:00Z');
    const rural = loop('r', { lat: 41.5, lng: -117.5 }, 4000, { urbanShare: 0 });
    const sat = busynessFor(rural, satMidnight);
    expect(sat[13]).toBeGreaterThan(sat[3] + 0.2);
  });
});

describe('incident boxes', () => {
  it('uses one box around all drives when it fits TomTom’s limit', () => {
    const { boxes, truncated } = incidentBoxes([loop('a'), loop('b', destination(START, 45, 5000))]);
    expect(boxes).toHaveLength(1);
    expect(truncated).toBe(false);
  });

  it('splits far-apart drives into per-drive boxes under the limit, capped', () => {
    const far = [loop('a'), loop('b', destination(START, 90, 150_000)), loop('c', destination(START, 180, 150_000))];
    const { boxes } = incidentBoxes(far);
    expect(boxes.length).toBeGreaterThan(1);
    expect(boxes.length).toBeLessThanOrEqual(4);
    for (const b of boxes) expect(bboxAreaKm2(b)).toBeLessThanOrEqual(INCIDENT_BBOX_MAX_KM2);
  });
});

describe('normalizeIncidents', () => {
  const drive = loop('d');
  const onRoad = drive.path[5]; // on the first (eastward) side
  const incident = (p: LatLng, props: TomTomIncident['properties'] = {}): TomTomIncident => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
    properties: { id: Math.random().toString(36), iconCategory: 1, magnitudeOfDelay: 3, events: [{ description: 'accident' }], from: 'A St', to: 'B St', roadNumbers: ['CA-9'], ...props },
  });

  it('pins incidents to the drives they sit on, with the distance along', () => {
    const out = normalizeIncidents([incident(onRoad)], [drive]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ category: 'accident', magnitude: 'major', road: 'CA-9', description: 'Accident on CA-9 between A St and B St' });
    expect(out[0].onDrives).toEqual([{ driveId: 'd', distanceM: expect.any(Number) }]);
    expect(Math.abs(out[0].onDrives[0].distanceM - 2000)).toBeLessThan(50);
    // TomTom sometimes names the same road at both ends.
    expect(normalizeIncidents([incident(onRoad, { from: 'Summit Rd', to: 'Summit Rd' })], [drive])[0].description).toBe('Accident on CA-9 near Summit Rd');
  });

  it('keeps nearby incidents off the drive, drops far ones and duplicates', () => {
    const near = destination(onRoad, 0, ON_DRIVE_M + 400);
    const far = destination(onRoad, 0, 20_000);
    const dup = incident(onRoad, { id: 'same' });
    const out = normalizeIncidents([incident(near, { from: 'C St' }), incident(far, { from: 'E St' }), dup, { ...dup }], [drive]);
    expect(out).toHaveLength(2);
    expect(out[0].onDrives).toHaveLength(1); // on-drive first
    expect(out[1].onDrives).toEqual([]);
  });

  it('does not pin a closure on a road that only crosses the drive', () => {
    // A 2 km north-south closure crossing the loop's first (eastward) side at path[5].
    const crossing: TomTomIncident = {
      geometry: { type: 'LineString', coordinates: Array.from({ length: 41 }, (_, k) => destination(destination(onRoad, 180, 1000), 0, k * 50)).map((p) => [p.lng, p.lat]) },
      properties: { id: 'x', iconCategory: 8 },
    };
    const out = normalizeIncidents([crossing], [drive]);
    expect(out).toHaveLength(1);
    expect(out[0].onDrives).toEqual([]);
    // The same closure running along the drive is on it.
    const along: TomTomIncident = {
      geometry: { type: 'LineString', coordinates: drive.path.slice(3, 9).map((p) => [p.lng, p.lat]) },
      properties: { id: 'y', iconCategory: 8 },
    };
    expect(normalizeIncidents([along], [drive])[0].onDrives).toHaveLength(1);
  });

  it('keeps one report of an incident TomTom lists once per direction', () => {
    const other = loop('o', destination(START, 180, 300));
    const out = normalizeIncidents(
      [
        incident(onRoad, { iconCategory: 9, events: [{ description: 'single alternate line traffic' }] }),
        incident(drive.path[6], { iconCategory: 9, events: [{ description: 'single alternate line traffic' }], from: 'B St', to: 'A St' }),
        incident(drive.path[8], { iconCategory: 9, events: [{ description: 'single alternate line traffic' }], from: 'B St', to: 'C St' }),
      ],
      [drive, other],
    );
    expect(out).toHaveLength(2);
    expect(out[0].description).toBe('Single alternate line traffic on CA-9 between A St and B St');
    expect(out[0].onDrives.filter((o) => o.driveId === 'd')).toHaveLength(1);
  });

  it('reads line geometry and both icon category styles', () => {
    const line: TomTomIncident = {
      geometry: { type: 'LineString', coordinates: drive.path.slice(2, 8).map((p) => [p.lng, p.lat]) },
      properties: { id: 'l', iconCategory: 'roadClosed' },
    };
    const out = normalizeIncidents([line, { geometry: { type: 'Polygon', coordinates: [] } }], [drive]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ category: 'road-closed', magnitude: 'closure', description: 'Road closed' });
    expect(incidentCategory(5)).toBe('ice');
    expect(incidentCategory('11')).toBe('flooding');
    expect(incidentCategory(undefined)).toBe('other');
  });
});

describe('driveConditions', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  let calls: URL[] = [];

  beforeEach(() => {
    calls = [];
    resetTomTomPacer();
    resetBreakers();
  });
  afterEach(() => {
    delete process.env.TOMTOM_API_KEY;
    vi.restoreAllMocks();
  });

  it('answers with the busyness model only (simulated) without a TomTom key', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const out = await driveConditions([loop('a')], new AbortController().signal, Date.parse('2026-12-12T18:20:00Z'));
    expect(spy).not.toHaveBeenCalled();
    expect(out.trafficSource).toBe('simulated');
    expect(out.hourStart).toBe('2026-12-12T18:00:00.000Z');
    expect(out.busyness.a).toHaveLength(BUSYNESS_HOURS);
    expect(out.traffic).toEqual([{ driveId: 'a', closed: false }]);
    expect(out.warnings[0]).toMatch(/not checked/);
  });

  it('checks live incidents and live traffic on each drive with TomTom', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    const drive = loop('a');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push(url);
      if (url.pathname.includes('incidentDetails')) {
        return json({
          incidents: [
            { geometry: { type: 'Point', coordinates: [drive.path[5].lng, drive.path[5].lat] }, properties: { id: 'i1', iconCategory: 6, magnitudeOfDelay: 2 } },
          ],
        });
      }
      if (url.pathname.includes('calculateRoute')) {
        const pts = drive.path.map((p) => ({ latitude: p.lat, longitude: p.lng }));
        return json({
          routes: [
            {
              summary: { lengthInMeters: 16000, travelTimeInSeconds: 1500, trafficDelayInSeconds: 300, noTrafficTravelTimeInSeconds: 1200 },
              legs: [{ points: pts }],
              sections: [{ sectionType: 'TRAFFIC', startPointIndex: 2, endPointIndex: 8, simpleCategory: 'JAM', magnitudeOfDelay: 2, delayInSeconds: 300 }],
            },
          ],
        });
      }
      return json({}, 404);
    });
    const out = await driveConditions([drive], new AbortController().signal);
    expect(calls.some((u) => u.pathname.includes('/traffic/services/5/incidentDetails'))).toBe(true);
    expect(calls.find((u) => u.pathname.includes('incidentDetails'))!.searchParams.get('timeValidityFilter')).toBe('present');
    expect(out.trafficSource).toBe('tomtom-live');
    expect(out.incidents).toHaveLength(1);
    expect(out.incidents[0]).toMatchObject({ category: 'jam', onDrives: [{ driveId: 'a' }] });
    expect(out.traffic[0]).toMatchObject({ driveId: 'a', liveDelayS: 300, closed: false });
    expect(out.traffic[0].congestedShare).toBeGreaterThan(0.1);
    expect(out.warnings).toEqual([]);
  });

  it('routes through stops on the loop when TomTom cannot rebuild it from supporting points', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    const drive = loop('a');
    const routeCalls: Array<{ url: URL; post: boolean }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.includes('incidentDetails')) return json({ incidents: [] });
      if (url.pathname.includes('calculateRoute')) {
        const post = init?.method === 'POST';
        routeCalls.push({ url, post });
        if (post) return json({ error: { code: 'CANNOT_RESTORE_BASEROUTE', description: 'nope' } }, 400);
        const pts = drive.path.map((p) => ({ latitude: p.lat, longitude: p.lng }));
        return json({
          routes: [
            {
              summary: { lengthInMeters: 16000, travelTimeInSeconds: 1000, trafficDelayInSeconds: 60, noTrafficTravelTimeInSeconds: 940 },
              legs: [{ points: pts }],
              sections: [],
            },
          ],
        });
      }
      return json({}, 404);
    });
    const out = await driveConditions([drive], new AbortController().signal);
    expect(routeCalls).toHaveLength(2);
    expect(routeCalls[1].post).toBe(false);
    // 9 stops along the loop, joined with ':' in the path.
    expect(decodeURIComponent(routeCalls[1].url.pathname).split('/calculateRoute/')[1].split('/')[0].split(':')).toHaveLength(9);
    expect(out.traffic[0]).toMatchObject({ driveId: 'a', liveDelayS: 60, closed: false });
    expect(out.trafficSource).toBe('tomtom-live');
    expect(out.warnings).toEqual([]);
  });

  it('treats a TomTom "road closure" for a lane closure as congestion, and a real closure as closed', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    const run = async (mainCauseCode?: number, jam = true) => {
      const drive = loop('a');
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.includes('incidentDetails')) return json({ incidents: [] });
        const pts = drive.path.map((p) => ({ latitude: p.lat, longitude: p.lng }));
        return json({
          routes: [
            {
              summary: { lengthInMeters: 16000, travelTimeInSeconds: 1000, trafficDelayInSeconds: 0, noTrafficTravelTimeInSeconds: 1000 },
              legs: [{ points: pts }],
              sections: [
                {
                  sectionType: 'TRAFFIC',
                  startPointIndex: 2,
                  endPointIndex: 8,
                  simpleCategory: 'ROAD_CLOSURE',
                  magnitudeOfDelay: 4,
                  ...(mainCauseCode ? { tec: { causes: [{ mainCauseCode }] } } : {}),
                },
                // A slow stretch with a longer delay after it must not take over the closure's description.
                ...(jam ? [{ sectionType: 'TRAFFIC', startPointIndex: 12, endPointIndex: 20, simpleCategory: 'JAM', magnitudeOfDelay: 2, delayInSeconds: 780 }] : []),
              ],
            },
          ],
        });
      });
      const out = await driveConditions([drive], new AbortController().signal);
      vi.restoreAllMocks();
      return out.traffic[0];
    };
    const lane = await run(4);
    expect(lane.closed).toBe(false);
    expect(lane.congestedShare).toBeGreaterThan(0.1);
    // The lane closure is relabeled and counts as congestion; the longer jam is the section named.
    expect(lane.worst).toMatch(/^Queuing traffic/);
    expect((await run(4, false)).worst).toMatch(/^Lane closure/);
    const full = await run();
    expect(full.closed).toBe(true);
    expect(full.worst).toMatch(/^Road closed/);
  });

  it('drops a fallback route that strays onto other roads', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    const drive = loop('a');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.includes('incidentDetails')) return json({ incidents: [] });
      if (init?.method === 'POST') return json({ error: { code: 'CANNOT_RESTORE_BASEROUTE', description: 'nope' } }, 400);
      // 16 km loop, but the fallback is 24 km long.
      const pts = loop('wide', START, 6000).path.map((p) => ({ latitude: p.lat, longitude: p.lng }));
      return json({ routes: [{ summary: { lengthInMeters: 24000, travelTimeInSeconds: 1500, trafficDelayInSeconds: 600 }, legs: [{ points: pts }], sections: [] }] });
    });
    const out = await driveConditions([drive], new AbortController().signal);
    expect(out.traffic[0]).toEqual({ driveId: 'a', closed: false });
    expect(out.warnings.join(' ')).toMatch(/Couldn't check live traffic/);
  });

  it('caps the fallback routings per request', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    const drives = ['a', 'b', 'c', 'd', 'e'].map((id, i) => loop(id, destination(START, 90, i * 500)));
    let fallbacks = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.includes('incidentDetails')) return json({ incidents: [] });
      if (init?.method === 'POST') return json({ error: { code: 'CANNOT_RESTORE_BASEROUTE', description: 'nope' } }, 400);
      fallbacks++;
      const pts = drives[0].path.map((p) => ({ latitude: p.lat, longitude: p.lng }));
      return json({ routes: [{ summary: { lengthInMeters: 16000, travelTimeInSeconds: 1000, trafficDelayInSeconds: 0 }, legs: [{ points: pts }], sections: [] }] });
    });
    const out = await driveConditions(drives, new AbortController().signal);
    expect(fallbacks).toBe(3);
    expect(out.traffic.filter((t) => t.liveTravelTimeS !== undefined)).toHaveLength(3);
    expect(out.warnings).toContain("Couldn't check live traffic on every drive.");
  });

  it('picks evenly spaced stops, start and end included', () => {
    const path = loop('a').path;
    const stops = stopsAlong(path, 5);
    expect(stops).toHaveLength(5);
    expect(stops[0]).toBe(path[0]);
    expect(stops[4]).toBe(path[path.length - 1]);
    expect(stopsAlong(path.slice(0, 3), 5)).toHaveLength(3);
  });

  it('falls back to the model with a warning when TomTom fails', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ error: 'nope' }, 403));
    const out = await driveConditions([loop('a')], new AbortController().signal);
    expect(out.trafficSource).toBe('simulated');
    expect(out.incidents).toEqual([]);
    expect(out.busyness.a).toHaveLength(BUSYNESS_HOURS);
    expect(out.warnings.join(' ')).toMatch(/incidents/);
    expect(out.warnings.join(' ')).toMatch(/typical time-of-day traffic/);
  });
});

describe('conditions alongside discovery', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const AREA = { ...START, radiusM: 20_000 };
  const asDrive = (d: DriveConditionsDrive): SpiritedDrive =>
    ({
      id: d.id,
      route: { points: withCumulativeDistance(d.path), lengthM: d.lengthM, travelTimeS: d.travelTimeS },
      character: { motorwayShare: d.motorwayShare, urbanShare: d.urbanShare },
    }) as unknown as SpiritedDrive;
  const urlOf = (input: Parameters<typeof fetch>[0]) => new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const tick = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    resetTomTomPacer();
    resetBreakers();
    resetAreaLookups();
  });
  afterEach(() => {
    delete process.env.TOMTOM_API_KEY;
    vi.restoreAllMocks();
  });

  it('covers a search area with at most four incident boxes, each within TomTom’s limit', () => {
    const small = areaIncidentBoxes(AREA)!;
    expect(small).toHaveLength(1);
    const [w, s, e, n] = small[0];
    expect(w).toBeLessThan(START.lng);
    expect(e).toBeGreaterThan(START.lng);
    expect(n - s).toBeGreaterThan((2 * 20_000) / 111_320);
    const largest = areaIncidentBoxes({ ...START, radiusM: 96_561 })!;
    expect(largest.length).toBeGreaterThan(1);
    expect(largest.length).toBeLessThanOrEqual(4);
    for (const b of largest) expect(bboxAreaKm2(b)).toBeLessThanOrEqual(INCIDENT_BBOX_MAX_KM2);
    const box = areaIncidentBoxes({ ...START, radiusM: 10_000, bounds: { south: 37.2, west: -122.0, north: 37.3, east: -121.9 } })!;
    expect(box[0][1]).toBeLessThan(37.2);
    expect(box[0][3]).toBeGreaterThan(37.3);
  });

  it('sends the area’s incidents and busyness with the drives, leaving only the live delay to check', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    const drive = loop('a');
    const calls: URL[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = urlOf(input);
      calls.push(url);
      if (url.pathname.includes('incidentDetails')) {
        return json({ incidents: [{ geometry: { type: 'Point', coordinates: [drive.path[5].lng, drive.path[5].lat] }, properties: { id: 'i1', iconCategory: 8 } }] });
      }
      return json({}, 404);
    });
    const job = startDiscoveryConditions(AREA, new AbortController().signal);
    await tick();
    const out = job.finish([asDrive(drive)])!;
    expect(calls).toHaveLength(1);
    expect(out).toMatchObject({ trafficSource: 'tomtom-live', pendingLive: true, warnings: [] });
    expect(Date.now() - Date.parse(out.fetchedAt)).toBeLessThan(5_000);
    expect(out.incidents[0]).toMatchObject({ category: 'road-closed', onDrives: [{ driveId: 'a' }] });
    expect(out.traffic).toEqual([{ driveId: 'a', closed: false }]);
    expect(out.busyness.a).toHaveLength(BUSYNESS_HOURS);
  });

  it('never waits: a lookup still running (or one that misses a drive) is dropped and the client loads conditions itself', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    let aborted = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => {
            aborted++;
            reject(new DOMException('Aborted', 'AbortError'));
          }),
        ),
    );
    const slow = startDiscoveryConditions(AREA, new AbortController().signal);
    expect(slow.finish([asDrive(loop('a'))])).toBeUndefined();
    await tick();
    expect(aborted).toBe(1);

    vi.mocked(globalThis.fetch).mockImplementation(async () => json({ incidents: [] }));
    const far = startDiscoveryConditions(AREA, new AbortController().signal);
    await tick();
    expect(far.finish([asDrive(loop('far', destination(START, 90, 60_000)))])).toBeUndefined();
  });

  it('sends nothing when every incident call failed, so the client checks again itself', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ error: 'nope' }, 403));
    const job = startDiscoveryConditions(AREA, new AbortController().signal);
    await tick();
    await tick();
    expect(job.finish([asDrive(loop('a'))])).toBeUndefined();
  });

  it('without a TomTom key sends the time-of-day model with no calls and nothing left to check', () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const out = startDiscoveryConditions(AREA, new AbortController().signal).finish([asDrive(loop('a'))])!;
    expect(spy).not.toHaveBeenCalled();
    expect(out.trafficSource).toBe('simulated');
    expect(out.pendingLive).toBeUndefined();
    expect(out.warnings[0]).toMatch(/not checked/);
  });

  it('checks only the live delay when asked (liveOnly): no incident lookup', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    const drive = loop('a');
    const calls: URL[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = urlOf(input);
      calls.push(url);
      const pts = drive.path.map((p) => ({ latitude: p.lat, longitude: p.lng }));
      return json({ routes: [{ summary: { lengthInMeters: 16000, travelTimeInSeconds: 1500, trafficDelayInSeconds: 300 }, legs: [{ points: pts }], sections: [] }] });
    });
    const out = await driveConditions([drive], new AbortController().signal, Date.now(), { liveOnly: true });
    expect(calls.every((u) => u.pathname.includes('calculateRoute'))).toBe(true);
    expect(out).toMatchObject({ trafficSource: 'tomtom-live', incidents: [], warnings: [] });
    expect(out.traffic[0]).toMatchObject({ driveId: 'a', liveDelayS: 300 });
  });

  it('shares one lookup between searches of the same area, and lets the last one waiting stop it', async () => {
    process.env.TOMTOM_API_KEY = 'k';
    const drive = loop('a');
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++;
      return json({ incidents: [] });
    });
    const first = startDiscoveryConditions(AREA, new AbortController().signal);
    const variant = startDiscoveryConditions(AREA, new AbortController().signal);
    await tick();
    expect(calls).toBe(1);
    expect(first.finish([asDrive(drive)])).toMatchObject({ pendingLive: true });
    expect(variant.finish([asDrive(drive)])).toMatchObject({ pendingLive: true });

    // Still running: one search leaving doesn't stop it for the other; the last one leaving does.
    resetAreaLookups();
    let aborted = 0;
    vi.mocked(globalThis.fetch).mockImplementation(
      (_input, init) => new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => (aborted++, reject(new DOMException('Aborted', 'AbortError'))))),
    );
    const left = new AbortController();
    const a = startDiscoveryConditions(AREA, left.signal);
    const b = startDiscoveryConditions(AREA, new AbortController().signal);
    left.abort();
    a.cancel();
    await tick();
    expect(aborted).toBe(0);
    b.cancel();
    await tick();
    expect(aborted).toBe(1);

    // A request already gone starts nothing.
    const before = vi.mocked(globalThis.fetch).mock.calls.length;
    const gone = new AbortController();
    gone.abort();
    expect(startDiscoveryConditions({ ...AREA, lat: 38 }, gone.signal).finish([asDrive(drive)])).toBeUndefined();
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(before);
  });
});
