import { describe, expect, it } from 'vitest';
import type { LatLng } from '../../shared/types';
import { haversineM } from '../../shared/geo';
import { importGpxText } from './GpxImport';
import { GpxParseError, downsamplePath, parseGpx, pathLengthM, simplifyPath } from './gpx';

const SF_GPX_11_TWO_SEGMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ThrottleCoachTest" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>Presidio to Embarcadero</name>
    <author><name>Ignored Author Name</name></author>
  </metadata>
  <trk>
    <name>Track Fallback Name</name>
    <trkseg>
      <trkpt lat="37.7989" lon="-122.4662"><ele>55.1</ele><time>2026-01-10T08:00:00Z</time></trkpt>
      <trkpt lat="37.8024" lon="-122.4486"><ele>12.0</ele><time>2026-01-10T08:02:00Z</time></trkpt>
    </trkseg>
    <trkseg>
      <trkpt lat="37.8065" lon="-122.4209"><ele>6.4</ele></trkpt>
      <trkpt lat="37.7955" lon="-122.3937"><ele>3.2</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

const SF_GPX_10 = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.0" creator="LegacyGPS" xmlns="http://www.topografix.com/GPX/1/0">
  <name>Golden Gate Crossing</name>
  <trk>
    <name>Bridge Run</name>
    <trkseg>
      <trkpt lat="37.8077" lon="-122.4750"><ele>60</ele></trkpt>
      <trkpt lat="37.8199" lon="-122.4783"><ele>68</ele></trkpt>
      <trkpt lat="37.8324" lon="-122.4795"><ele>52</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

const SF_ROUTE_ONLY = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <rte>
    <name>Twin Peaks Scenic</name>
    <rtept lat="37.7648" lon="-122.4330"><name>Start</name></rtept>
    <rtept lat="37.7544" lon="-122.4477"><name>Summit</name></rtept>
  </rte>
  <rte>
    <name>Descent</name>
    <rtept lat="37.7431" lon="-122.4534"/>
  </rte>
</gpx>`;

const SF_WAYPOINTS_ONLY = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="37.7749" lon="-122.4194"><name>Civic Center</name></wpt>
  <wpt lat="37.7897" lon="-122.4014"><name>Financial District</name></wpt>
  <wpt lat="37.7786" lon="-122.3893"><name>Mission Bay</name></wpt>
</gpx>`;

const SF_TRACKS_AND_WAYPOINTS = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="37.7000" lon="-122.4000"><name>POI 1</name></wpt>
  <wpt lat="37.7100" lon="-122.4100"><name>POI 2</name></wpt>
  <trk>
    <name>Actual Drive</name>
    <trkseg>
      <trkpt lat="37.7749" lon="-122.4194"/>
      <trkpt lat="37.7805" lon="-122.4120"/>
    </trkseg>
  </trk>
</gpx>`;

function pointToSegmentDistM(p: LatLng, a: LatLng, b: LatLng): number {
  const rad = Math.PI / 180;
  const r = 6_371_008.8;
  const cosLat = Math.cos(p.lat * rad);
  const ax = (a.lng - p.lng) * rad * r * cosLat;
  const ay = (a.lat - p.lat) * rad * r;
  const bx = (b.lng - p.lng) * rad * r * cosLat;
  const by = (b.lat - p.lat) * rad * r;
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(ax, ay);
  const t = Math.max(0, Math.min(1, (-ax * dx + -ay * dy) / lenSq));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

function maxPolylineDeviationM(original: readonly LatLng[], simplified: readonly LatLng[]): number {
  let maxDist = 0;
  for (const p of original) {
    let best = Infinity;
    for (let i = 1; i < simplified.length; i++) {
      const d = pointToSegmentDistM(p, simplified[i - 1], simplified[i]);
      if (d < best) best = d;
    }
    if (best > maxDist) maxDist = best;
  }
  return maxDist;
}

describe('parseGpx', () => {
  it('parses a GPX 1.1 track with 2 segments and preserves metadata name', () => {
    const res = parseGpx(SF_GPX_11_TWO_SEGMENTS);
    expect(res.name).toBe('Presidio to Embarcadero');
    expect(res.source).toBe('track');
    expect(res.segments).toBe(2);
    expect(res.rawPointCount).toBe(4);
    expect(res.points).toEqual([
      { lat: 37.7989, lng: -122.4662 },
      { lat: 37.8024, lng: -122.4486 },
      { lat: 37.8065, lng: -122.4209 },
      { lat: 37.7955, lng: -122.3937 },
    ]);
  });

  it('parses a GPX 1.0 file and falls back to trk name over root name', () => {
    const res = parseGpx(SF_GPX_10);
    expect(res.name).toBe('Bridge Run');
    expect(res.source).toBe('track');
    expect(res.segments).toBe(1);
    expect(res.rawPointCount).toBe(3);
    expect(res.points).toHaveLength(3);
  });

  it('parses a route-only GPX file across multiple <rte> elements', () => {
    const res = parseGpx(SF_ROUTE_ONLY);
    expect(res.name).toBe('Twin Peaks Scenic');
    expect(res.source).toBe('route');
    expect(res.segments).toBe(2);
    expect(res.rawPointCount).toBe(3);
    expect(res.points[1]).toEqual({ lat: 37.7544, lng: -122.4477 });
  });

  it('parses waypoints-only GPX file with segments = 1', () => {
    const res = parseGpx(SF_WAYPOINTS_ONLY);
    expect(res.name).toBeUndefined();
    expect(res.source).toBe('waypoints');
    expect(res.segments).toBe(1);
    expect(res.rawPointCount).toBe(3);
    expect(res.points[0]).toEqual({ lat: 37.7749, lng: -122.4194 });
  });

  it('prefers tracks over waypoints when both exist', () => {
    const res = parseGpx(SF_TRACKS_AND_WAYPOINTS);
    expect(res.source).toBe('track');
    expect(res.name).toBe('Actual Drive');
    expect(res.points).toEqual([
      { lat: 37.7749, lng: -122.4194 },
      { lat: 37.7805, lng: -122.412 },
    ]);
  });

  it('handles namespace-prefixed elements', () => {
    const xml = `<?xml version="1.0"?>
      <gpx:gpx xmlns:gpx="http://www.topografix.com/GPX/1/1" version="1.1">
        <gpx:metadata><gpx:name>Marin Loop</gpx:name></gpx:metadata>
        <gpx:trk>
          <gpx:trkseg>
            <gpx:trkpt lat="37.8324" lon="-122.4795"><gpx:ele>40</gpx:ele></gpx:trkpt>
            <gpx:trkpt lat="37.8590" lon="-122.4853"/>
          </gpx:trkseg>
        </gpx:trk>
      </gpx:gpx>`;
    const res = parseGpx(xml);
    expect(res.name).toBe('Marin Loop');
    expect(res.source).toBe('track');
    expect(res.points).toEqual([
      { lat: 37.8324, lng: -122.4795 },
      { lat: 37.859, lng: -122.4853 },
    ]);
  });

  it('handles lon before lat, single quotes, extra whitespace/newlines, and self-closing points', () => {
    const xml = `<gpx version="1.1">
      <trk>
        <trkseg>
          <trkpt
            lon = '-122.5107'
            lat = '37.7694'
          />
          <trkpt lon='-122.4862'   lat='37.7690'><ele>14</ele></trkpt>
        </trkseg>
      </trk>
    </gpx>`;
    const res = parseGpx(xml);
    expect(res.points).toEqual([
      { lat: 37.7694, lng: -122.5107 },
      { lat: 37.769, lng: -122.4862 },
    ]);
  });

  it('ignores XML comments including fake trkpt tags inside comments', () => {
    const xml = `<?xml version="1.0"?>
      <!-- <trkpt lat="10.0" lon="10.0"/> -->
      <gpx version="1.1">
        <trk>
          <trkseg>
            <!-- <trkpt lat="37.0" lon="-122.0"/> -->
            <trkpt lat="37.7600" lon="-122.4350"/>
            <!--
              <trkpt lat="37.1111" lon="-122.1111"/>
            -->
            <trkpt lat="37.7700" lon="-122.4250"/>
          </trkseg>
        </trk>
      </gpx>`;
    const res = parseGpx(xml);
    expect(res.rawPointCount).toBe(2);
    expect(res.points).toEqual([
      { lat: 37.76, lng: -122.435 },
      { lat: 37.77, lng: -122.425 },
    ]);
  });

  it('unwraps CDATA and decodes XML entities with metadata name winning over trk name', () => {
    const xml = `<gpx version="1.1">
      <metadata>
        <name>  <![CDATA[SF <-> Marin]]> &amp; &lt;Bridge&gt; &quot;Run&quot; &apos;26 &#8212; &#x27;West&#x27;  </name>
      </metadata>
      <trk>
        <name>Should Not Win</name>
        <trkseg>
          <trkpt lat="37.8077" lon="-122.4750"/>
          <trkpt lat="37.8324" lon="-122.4795"/>
        </trkseg>
      </trk>
    </gpx>`;
    const res = parseGpx(xml);
    expect(res.name).toBe(`SF <-> Marin & <Bridge> "Run" '26 — 'West'`);
  });

  it('skips missing, non-numeric, out-of-range, and (0,0) null-island points', () => {
    const xml = `<gpx version="1.1">
      <trk>
        <trkseg>
          <trkpt lat="0" lon="0"/>
          <trkpt lat="90.001" lon="-122.4"/>
          <trkpt lat="-90.1" lon="-122.4"/>
          <trkpt lat="37.7" lon="180.5"/>
          <trkpt lat="37.7" lon="-180.5"/>
          <trkpt lat="abc" lon="-122.4"/>
          <trkpt lat="" lon="-122.4"/>
          <trkpt lat="37.7"/>
          <trkpt lat="37.7749" lon="-122.4194"/>
          <trkpt lat="37.7849" lon="-122.4094"/>
        </trkseg>
      </trk>
    </gpx>`;
    const res = parseGpx(xml);
    expect(res.rawPointCount).toBe(2);
    expect(res.points).toEqual([
      { lat: 37.7749, lng: -122.4194 },
      { lat: 37.7849, lng: -122.4094 },
    ]);
  });

  it('removes consecutive duplicate points within 1e-7 deg while keeping non-consecutive revisits', () => {
    const xml = `<gpx version="1.1">
      <trk>
        <trkseg>
          <trkpt lat="37.7749000" lon="-122.4194000"/>
          <trkpt lat="37.77490005" lon="-122.41940004"/>
          <trkpt lat="37.7749000" lon="-122.4194000"/>
          <trkpt lat="37.7849000" lon="-122.4094000"/>
          <trkpt lat="37.7749000" lon="-122.4194000"/>
        </trkseg>
      </trk>
    </gpx>`;
    const res = parseGpx(xml);
    expect(res.rawPointCount).toBe(5);
    expect(res.points).toEqual([
      { lat: 37.7749, lng: -122.4194 },
      { lat: 37.7849, lng: -122.4094 },
      { lat: 37.7749, lng: -122.4194 },
    ]);
  });

  it('handles UTF-8 BOM and XML declaration', () => {
    const xml = `\uFEFF<?xml version="1.0" encoding="utf-8"?>\n<gpx version="1.1"><trk><trkseg><trkpt lat="37.75" lon="-122.45"/><trkpt lat="37.76" lon="-122.44"/></trkseg></trk></gpx>`;
    const res = parseGpx(xml);
    expect(res.points).toHaveLength(2);
  });

  it('throws GpxParseError on invalid inputs and insufficient points', () => {
    const cases: Array<[string, string]> = [
      ['empty string', ''],
      ['whitespace only', '   \n\t  '],
      ['HTML page', '<!DOCTYPE html><html><body>Not a GPX</body></html>'],
      ['KML file', '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>'],
      ['JSON string', '{"routes": [{"lat": 37.7, "lng": -122.4}]}'],
      [
        'single valid point',
        '<gpx version="1.1"><trk><trkseg><trkpt lat="37.7749" lon="-122.4194"/></trkseg></trk></gpx>',
      ],
      [
        'two duplicate points',
        '<gpx version="1.1"><trk><trkseg><trkpt lat="37.7749" lon="-122.4194"/><trkpt lat="37.7749" lon="-122.4194"/></trkseg></trk></gpx>',
      ],
    ];

    for (const [, input] of cases) {
      expect(() => parseGpx(input)).toThrowError(GpxParseError);
      try {
        parseGpx(input);
      } catch (err) {
        expect(err).toBeInstanceOf(GpxParseError);
        expect((err as Error).name).toBe('GpxParseError');
        expect((err as Error).message.length).toBeGreaterThan(10);
      }
    }

    expect(() => parseGpx(' '.repeat(25_000_001))).toThrowError(GpxParseError);
  });

  it('parses a 50,000-point track in under 1.5 s', () => {
    const chunks: string[] = [
      '<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1"><trk><name>Big Bay Drive</name><trkseg>',
    ];
    for (let i = 0; i < 50_000; i++) {
      const lat = (37.5 + i * 0.00001).toFixed(6);
      const lon = (-122.4 + Math.sin(i * 0.01) * 0.005).toFixed(6);
      chunks.push(`<trkpt lat="${lat}" lon="${lon}"><ele>15.0</ele></trkpt>`);
    }
    chunks.push('</trkseg></trk></gpx>');
    const bigGpx = chunks.join('\n');

    const start = performance.now();
    const res = parseGpx(bigGpx);
    const elapsedMs = performance.now() - start;

    expect(res.source).toBe('track');
    expect(res.name).toBe('Big Bay Drive');
    expect(res.points).toHaveLength(50_000);
    expect(elapsedMs).toBeLessThan(1500);
  });
});

describe('path utilities', () => {
  it('computes pathLengthM matching haversineM', () => {
    expect(pathLengthM([])).toBe(0);
    expect(pathLengthM([{ lat: 37.7749, lng: -122.4194 }])).toBe(0);

    const a = { lat: 37.7749, lng: -122.4194 };
    const b = { lat: 37.8044, lng: -122.2712 };
    expect(pathLengthM([a, b])).toBeCloseTo(haversineM(a, b), 6);

    const c = { lat: 37.6879, lng: -122.4702 };
    expect(pathLengthM([a, b, c])).toBeCloseTo(haversineM(a, b) + haversineM(b, c), 6);
  });

  it('simplifies a straight line with sub-tolerance jitter down to endpoints', () => {
    const pts: LatLng[] = [];
    for (let i = 0; i <= 50; i++) {
      // ~11 km eastbound line with +/- 0.00002 deg (~2.2 m) jitter
      const jitter = i === 0 || i === 50 ? 0 : (i % 2 === 0 ? 1 : -1) * 0.00002;
      pts.push({ lat: 37.77 + jitter, lng: -122.45 + i * 0.002 });
    }
    const simplified = simplifyPath(pts, 10);
    expect(simplified).toEqual([pts[0], pts[pts.length - 1]]);
    expect(simplified).not.toBe(pts);
  });

  it('keeps a sharp corner during simplifyPath', () => {
    const start = { lat: 37.75, lng: -122.45 };
    const corner = { lat: 37.78, lng: -122.45 }; // ~3.3 km north
    const end = { lat: 37.78, lng: -122.41 }; // ~3.5 km east
    const pts: LatLng[] = [
      start,
      { lat: 37.765, lng: -122.45 },
      corner,
      { lat: 37.78, lng: -122.43 },
      end,
    ];
    const simplified = simplifyPath(pts, 50);
    expect(simplified).toEqual([start, corner, end]);
  });

  it('downsamplePath returns a copy when already within maxPoints', () => {
    const pts: LatLng[] = [
      { lat: 37.77, lng: -122.42 },
      { lat: 37.78, lng: -122.41 },
      { lat: 37.79, lng: -122.4 },
    ];
    const out = downsamplePath(pts, 5);
    expect(out).toEqual(pts);
    expect(out).not.toBe(pts);
    expect(out[0]).not.toBe(pts[0]);
  });

  it('downsamples a 20,000-point wiggly path to <= 500 points while keeping endpoints and small deviation', () => {
    const pts: LatLng[] = [];
    for (let i = 0; i < 20_000; i++) {
      const t = i / 19_999;
      // ~5.5 km path with multi-frequency wiggles (~150 m amplitude)
      const lat = 37.74 + t * 0.04 + Math.sin(t * 25 * Math.PI) * 0.0012;
      const lng = -122.46 + t * 0.04 + Math.cos(t * 17 * Math.PI) * 0.0012;
      pts.push({ lat, lng });
    }

    const downsampled = downsamplePath(pts, 500);
    expect(downsampled.length).toBeGreaterThanOrEqual(2);
    expect(downsampled.length).toBeLessThanOrEqual(500);
    expect(downsampled[0]).toEqual(pts[0]);
    expect(downsampled[downsampled.length - 1]).toEqual(pts[pts.length - 1]);

    const maxDev = maxPolylineDeviationM(pts, downsampled);
    expect(maxDev).toBeLessThan(200);
  });

  // A correctness test (no stack overflow), not a speed test: under full-suite load it ran ~5 s.
  it('handles 200,000 points without stack overflow', { timeout: 20_000 }, () => {
    const pts: LatLng[] = new Array<LatLng>(200_000);
    for (let i = 0; i < 200_000; i++) {
      const t = i / 199_999;
      pts[i] = {
        lat: 37.5 + t * 0.5 + Math.sin(i * 0.05) * 0.001,
        lng: -122.5 + t * 0.5,
      };
    }
    const simplified = simplifyPath(pts, 100);
    expect(simplified.length).toBeGreaterThanOrEqual(2);
    expect(simplified[0]).toEqual(pts[0]);
    expect(simplified[simplified.length - 1]).toEqual(pts[pts.length - 1]);

    const downsampled = downsamplePath(pts, 300);
    expect(downsampled.length).toBeGreaterThanOrEqual(2);
    expect(downsampled.length).toBeLessThanOrEqual(300);
    expect(downsampled[0]).toEqual(pts[0]);
    expect(downsampled[downsampled.length - 1]).toEqual(pts[pts.length - 1]);
  });
});

describe('parseGpx source fallback', () => {
  it('uses the route when the track is a one-point stub', () => {
    const gpx = `<gpx version="1.1"><trk><trkseg><trkpt lat="37.7" lon="-122.4"/></trkseg></trk>
      <rte><rtept lat="37.70" lon="-122.40"/><rtept lat="37.75" lon="-122.45"/><rtept lat="37.80" lon="-122.50"/></rte></gpx>`;
    const r = parseGpx(gpx);
    expect(r.source).toBe('route');
    expect(r.points).toHaveLength(3);
  });

  it('uses waypoints when both the track and the route are unusable stubs', () => {
    const gpx = `<gpx version="1.1"><trk><trkseg><trkpt lat="37.7" lon="-122.4"/><trkpt lat="37.7" lon="-122.4"/></trkseg></trk>
      <wpt lat="37.70" lon="-122.40"/><wpt lat="37.75" lon="-122.45"/></gpx>`;
    const r = parseGpx(gpx);
    expect(r.source).toBe('waypoints');
    expect(r.points).toHaveLength(2);
  });

  it('still reports a clear error when nothing yields two distinct points', () => {
    expect(() => parseGpx(`<gpx version="1.1"><trk><trkseg><trkpt lat="37.7" lon="-122.4"/></trkseg></trk></gpx>`)).toThrow(/at least 2 distinct/);
    expect(() => parseGpx(`<gpx version="1.1"></gpx>`)).toThrow(/no valid coordinates/);
  });
});

describe('importGpxText', () => {
  it('says so when the route is outside the United States, in the words the form shows', () => {
    const paris = SF_GPX_11_TWO_SEGMENTS.replace(/lat="[\d.]+" lon="-[\d.]+"/g, 'lat="48.85" lon="2.35"').replace('lat="48.85"', 'lat="48.95"');
    expect(() => importGpxText(paris, 'paris.gpx')).toThrow(GpxParseError);
    expect(() => importGpxText(paris, 'paris.gpx')).toThrow(/leaves the United States/);
  });
});
