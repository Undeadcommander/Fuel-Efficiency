import { describe, expect, it } from 'vitest';
import { parseGpx } from '../features/route/gpx';
import { SAMPLE_TWISTY_DRIVE } from './fixtures/drives';
import { haversineM, withCumulativeDistance } from './geo';
import { gpxFileName, routeToGpx } from './gpxExport';

describe('routeToGpx', () => {
  it('writes every route point as one track that our own importer reads back', () => {
    const route = SAMPLE_TWISTY_DRIVE.route;
    const xml = routeToGpx(route.points, { name: SAMPLE_TWISTY_DRIVE.name, description: 'Planned with Throttle Coach' });
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<gpx version="1.1" creator="Throttle Coach" xmlns="http://www.topografix.com/GPX/1/1"');
    expect(xml.match(/<trk>/g)).toHaveLength(1);
    expect(xml).not.toContain('<rte>');
    const back = parseGpx(xml);
    expect(back.source).toBe('track');
    expect(back.name).toBe(SAMPLE_TWISTY_DRIVE.name);
    expect(back.points.length).toBe(route.points.length);
    back.points.forEach((p, i) => expect(haversineM(p, route.points[i])).toBeLessThan(0.2));
  });

  it('writes elevation when known and leaves it out otherwise', () => {
    const pts = withCumulativeDistance([
      { lat: 37.1, lng: -122.1, elevationM: 123.456 },
      { lat: 37.2, lng: -122.2 },
    ]);
    const xml = routeToGpx(pts, { name: 'x' });
    expect(xml).toContain('<trkpt lat="37.1" lon="-122.1"><ele>123.5</ele></trkpt>');
    expect(xml).toContain('<trkpt lat="37.2" lon="-122.2"/>');
  });

  it('drops repeated and invalid points', () => {
    const pts = withCumulativeDistance([
      { lat: 37.1, lng: -122.1 },
      { lat: 37.1000000001, lng: -122.1 },
      { lat: 37.2, lng: -122.2 },
    ]);
    pts.push({ lat: Number.NaN, lng: 1, distanceM: 1e6 });
    expect(routeToGpx(pts, { name: 'x' }).match(/<trkpt /g)).toHaveLength(2);
  });

  it('escapes names so they cannot break the XML', () => {
    const xml = routeToGpx(SAMPLE_TWISTY_DRIVE.route.points, { name: `Hicks Rd & "Mt" <Umunhum>'s\u0007 loop`, description: 'a < b' });
    expect(xml).toContain('<name>Hicks Rd &amp; &quot;Mt&quot; &lt;Umunhum&gt;&apos;s loop</name>');
    expect(xml).toContain('<desc>a &lt; b</desc>');
    expect(parseGpx(xml).name).toBe(`Hicks Rd & "Mt" <Umunhum>'s loop`);
    expect(routeToGpx(SAMPLE_TWISTY_DRIVE.route.points, { name: '  ' })).toContain('<name>Route</name>');
  });
});

describe('gpxFileName', () => {
  it('makes short, safe file names', () => {
    expect(gpxFileName('Hicks Rd & Mt Umunhum loop')).toBe('hicks-rd-mt-umunhum-loop.gpx');
    expect(gpxFileName('Café / Ñandú Road (2)')).toBe('cafe-nandu-road-2.gpx');
    expect(gpxFileName('***')).toBe('route.gpx');
    const long = gpxFileName('a very long name '.repeat(10));
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long).toMatch(/^[a-z0-9-]+[a-z0-9]\.gpx$/);
  });
});
