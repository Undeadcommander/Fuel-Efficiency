import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { extract, mergeExtracts, type ExtractResult } from '../../scripts/lib/roadTiles/build';
import { bendWeight, chainWays, curvyStretches, MIN_STRETCH_CURVATURE, resample, roadClassOf, scenicKindOf, type RoadLine } from '../../scripts/lib/roadTiles/curvy';
import { readPbf } from '../../scripts/lib/roadTiles/pbf';
import { decodeRoadTile, encodeRoadTile, roadTileKey, roadTileKeysForArea, STRETCH_POINTS } from '../../src/shared/roadTiles';
import type { LatLng } from '../../src/shared/types';

// ----- A tiny OSM PBF writer, just for these tests -----

class W {
  b: number[] = [];
  varint(n: number): this {
    while (n >= 128) {
      this.b.push((n % 128) | 128);
      n = Math.floor(n / 128);
    }
    this.b.push(n);
    return this;
  }
  svarint(n: number): this {
    return this.varint(n < 0 ? -2 * n - 1 : 2 * n);
  }
  key(f: number, wt: number): this {
    return this.varint(f * 8 + wt);
  }
  bytes(f: number, data: ArrayLike<number>): this {
    this.key(f, 2).varint(data.length);
    for (let i = 0; i < data.length; i++) this.b.push(data[i]!);
    return this;
  }
  str(f: number, s: string): this {
    return this.bytes(f, Buffer.from(s, 'utf8'));
  }
  packed(f: number, nums: number[], zigzag = false): this {
    const w = new W();
    for (const n of nums) (zigzag ? w.svarint(n) : w.varint(n));
    return this.bytes(f, w.b);
  }
}

const delta = (xs: number[]) => xs.map((x, i) => x - (i ? xs[i - 1]! : 0));

interface TNode {
  id: number;
  lat: number;
  lng: number;
  tags?: Record<string, string>;
}
interface TWay {
  id: number;
  refs: number[];
  tags: Record<string, string>;
}

function writePbf(file: string, nodes: TNode[], ways: TWay[]): void {
  const strings = [''];
  const sid = (s: string) => {
    let i = strings.indexOf(s);
    if (i < 0) i = strings.push(s) - 1;
    return i;
  };
  const dense = new W()
    .packed(1, delta(nodes.map((n) => n.id)), true)
    .packed(8, delta(nodes.map((n) => Math.round(n.lat * 1e7))), true)
    .packed(9, delta(nodes.map((n) => Math.round(n.lng * 1e7))), true)
    .packed(10, nodes.flatMap((n) => [...Object.entries(n.tags ?? {}).flatMap(([k, v]) => [sid(k), sid(v)]), 0]));
  const nodeGroup = new W().bytes(2, dense.b);
  const wayGroup = new W();
  for (const w of ways) {
    const tags = Object.entries(w.tags);
    const way = new W()
      .key(1, 0)
      .varint(w.id)
      .packed(2, tags.map(([k]) => sid(k)))
      .packed(3, tags.map(([, v]) => sid(v)))
      .bytes(4, [8, 1]) // an Info message, to be skipped
      .packed(8, delta(w.refs), true);
    wayGroup.bytes(3, way.b);
  }
  const blockWith = (group: W) => {
    const table = new W();
    for (const s of strings) table.str(1, s);
    return new W().bytes(1, table.b).bytes(2, group.b);
  };
  // Build groups first so the string table is complete.
  const blocks = [blockWith(nodeGroup), blockWith(wayGroup)];
  const out: Buffer[] = [];
  const blob = (type: string, raw: number[]) => {
    const z = zlib.deflateSync(Buffer.from(raw));
    const body = new W().key(2, 0).varint(raw.length).bytes(3, z);
    const header = new W().str(1, type).key(3, 0).varint(body.b.length);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(header.b.length);
    out.push(len, Buffer.from(header.b), Buffer.from(body.b));
  };
  blob('OSMHeader', new W().str(4, 'OsmSchema-V0.6').b);
  for (const b of blocks) blob('OSMData', b.b);
  fs.writeFileSync(file, Buffer.concat(out));
}

// ----- Geometry helpers -----

const ORIGIN = { lat: 35.6, lng: -82.4 };
const M_LAT = 111_320;
const M_LNG = 111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180);
const at = (x: number, y: number, o = ORIGIN): LatLng => ({ lat: o.lat + y / M_LAT, lng: o.lng + x / M_LNG });
/** A road winding left and right: amplitude 60 m, a full S every 400 m (bend radius about 70 m). */
const wiggly = (lengthM: number, o = ORIGIN, step = 10) =>
  Array.from({ length: Math.floor(lengthM / step) + 1 }, (_, i) => at(i * step, 60 * Math.sin((2 * Math.PI * i * step) / 400), o));
const straight = (lengthM: number, o = ORIGIN, step = 50) => Array.from({ length: Math.floor(lengthM / step) + 1 }, (_, i) => at(i * step, 0, o));
const line = (points: LatLng[]): RoadLine => ({ points, cls: points.slice(1).map(() => 't'), unpaved: points.slice(1).map(() => false) });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'road-tiles-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('PBF reader', () => {
  it('reads dense nodes with tags and ways with refs, skipping the header block', () => {
    const file = path.join(tmp, 'tiny.osm.pbf');
    writePbf(
      file,
      [
        { id: 10, lat: 35.5, lng: -82.5 },
        { id: 12_000_000_000, lat: 35.51, lng: -82.49, tags: { tourism: 'viewpoint', name: 'Look Out' } },
      ],
      [{ id: 7, refs: [10, 12_000_000_000], tags: { highway: 'tertiary', name: 'A Rd' } }],
    );
    const nodes: Array<{ id: number; lat: number; tags?: string }> = [];
    const ways: Array<{ id: number; refs: number[]; name?: string }> = [];
    readPbf(file, {
      node: (n) => nodes.push({ id: n.id, lat: n.lat, tags: n.tags?.get('name') }),
      way: (w) => ways.push({ id: w.id, refs: w.refs, name: w.tags.get('name') }),
    });
    expect(nodes).toEqual([
      { id: 10, lat: expect.closeTo(35.5, 7) as number, tags: undefined },
      { id: 12_000_000_000, lat: expect.closeTo(35.51, 7) as number, tags: 'Look Out' },
    ]);
    expect(ways).toEqual([{ id: 7, refs: [10, 12_000_000_000], name: 'A Rd' }]);
  });
});

describe('curvature', () => {
  it('weights bends by radius, tighter counts more, gentle is straight', () => {
    expect([20, 45, 80, 150, 175, 1000].map(bendWeight)).toEqual([2, 1.6, 1.3, 1, 0, 0]);
  });

  it('resamples every 20 m and reads a wiggly road as bends, a straight one (with 1 m jitter) as straight', () => {
    const s = resample(line(wiggly(1000)));
    expect(s[1]!.d - s[0]!.d).toBeCloseTo(20, 5);
    expect(s.filter((p) => p.r < 175).length).toBeGreaterThan(s.length / 3);
    const jitter = straight(1000, ORIGIN, 10).map((p, i) => ({ ...p, lat: p.lat + ((i % 2) * 1) / M_LAT }));
    expect(resample(line(jitter)).filter((p) => p.r < 175)).toHaveLength(0);
  });

  it('keeps a twisty road as one stretch with its points, drops a straight one', () => {
    const [s, ...rest] = curvyStretches(line(wiggly(4000)), 'Twisty Rd');
    expect(rest).toEqual([]);
    expect(s!.curvature).toBeGreaterThan(2000);
    expect(s!.lengthM).toBeGreaterThan(3900);
    expect(s!.points).toHaveLength(STRETCH_POINTS);
    expect(s!.name).toBe('Twisty Rd');
    expect(curvyStretches(line(straight(5000)), 'Flat Rd')).toEqual([]);
  });

  it('does not count a right-angle junction between long straight legs as a curvy road', () => {
    const corner = [...straight(2000).reverse().map((p) => at(-(p.lng - ORIGIN.lng) * M_LNG, 0)), ...straight(2000).slice(1).map((p) => at(0, (p.lng - ORIGIN.lng) * M_LNG))];
    const s = curvyStretches(line(corner), 'Grid Rd');
    expect(s.every((x) => x.curvature < MIN_STRETCH_CURVATURE)).toBe(true);
  });

  it('splits a road at a long straight run into two stretches', () => {
    const a = wiggly(2000);
    const gapStart = a[a.length - 1]!;
    const gap = Array.from({ length: 41 }, (_, i) => ({ lat: gapStart.lat, lng: gapStart.lng + (i * 50) / M_LNG }));
    const b = wiggly(2000, gap[gap.length - 1]!);
    expect(curvyStretches(line([...a, ...gap.slice(1), ...b.slice(1)]), 'Two Parts Rd')).toHaveLength(2);
  });

  it('marks a mostly gravel stretch unpaved', () => {
    const l = line(wiggly(3000));
    l.unpaved = l.unpaved.map((_, i) => i > l.unpaved.length * 0.3);
    expect(curvyStretches(l, 'Gravel Rd')[0]!.unpaved).toBe(true);
  });
});

describe('road and stop selection', () => {
  it('takes public through-road classes only', () => {
    const t = (o: Record<string, string>) => roadClassOf(new Map(Object.entries(o)));
    expect(t({ highway: 'secondary' })).toBe('s');
    expect(t({ highway: 'unclassified' })).toBe('u');
    expect(t({ highway: 'residential' })).toBeUndefined();
    expect(t({ highway: 'motorway' })).toBeUndefined();
    expect(t({ highway: 'tertiary', access: 'private' })).toBeUndefined();
    expect(t({ highway: 'tertiary', junction: 'roundabout' })).toBeUndefined();
  });

  it('knows viewpoints, waterfalls, picnic sites and big parks, not city parks', () => {
    const k = (o: Record<string, string>) => scenicKindOf(new Map(Object.entries(o)));
    expect(k({ tourism: 'viewpoint' })).toBe('viewpoint');
    expect(k({ waterway: 'waterfall', name: 'Looking Glass Falls' })).toBe('waterfall');
    expect(k({ tourism: 'picnic_site', name: 'Pisgah Picnic Area' })).toBe('picnic');
    expect(k({ tourism: 'picnic_site' })).toBeUndefined();
    expect(k({ leisure: 'park', name: 'Mount Mitchell State Park' })).toBe('park');
    expect(k({ leisure: 'park', name: 'Pack Square Park' })).toBeUndefined();
    expect(k({ boundary: 'national_park', name: 'Great Smoky Mountains National Park' })).toBe('park');
  });

  it('joins ways of one road end to end, reversing as needed, and takes the straightest continuation at a fork', () => {
    const coords = new Map<number, LatLng>([
      [1, at(0, 0)],
      [2, at(100, 0)],
      [3, at(200, 0)],
      [4, at(300, 0)],
      [5, at(200, 100)],
    ]);
    const chains = chainWays(
      [
        { id: 100, key: 'a rd', refs: [1, 2] },
        { id: 101, key: 'a rd', refs: [3, 2] }, // drawn the other way
        { id: 102, key: 'a rd', refs: [3, 4] }, // straight on
        { id: 103, key: 'a rd', refs: [3, 5] }, // a branch
        { id: 104, key: 'b rd', refs: [4, 5] }, // another road
      ],
      (n) => coords.get(n),
    );
    const a = chains.find((c) => c.wayIds.includes(100))!;
    expect(a.nodes).toEqual(expect.arrayContaining([1, 2, 3, 4]));
    expect(a.nodes).not.toContain(5);
    expect(a.segWays).toHaveLength(a.nodes.length - 1);
    expect(chains.find((c) => c.wayIds.includes(103))!.wayIds).toEqual([103]);
    expect(chains.find((c) => c.wayIds.includes(104))!.wayIds).toEqual([104]);
  });
});

describe('extract and merge', () => {
  let nextId = 1;
  const nodesOf = (pts: LatLng[], tags?: Record<string, string>): TNode[] => pts.map((p) => ({ id: nextId++, ...p, ...(tags ? { tags } : {}) }));

  it('finds curvy roads and scenic stops in an extract', () => {
    const twistyA = nodesOf(wiggly(2000));
    const twistyB = nodesOf(wiggly(2000, at(2000, 0)).slice(1));
    const flat = nodesOf(straight(4000, at(0, 3000)));
    const round = nodesOf([at(0, 6000), at(30, 6030), at(0, 6060), at(-30, 6030)]);
    const priv = nodesOf(wiggly(3000, at(0, 9000)));
    const unnamed = nodesOf(wiggly(3000, at(0, 12000)));
    const view = nodesOf([at(500, 100)], { tourism: 'viewpoint', name: 'Craggy View' });
    const parkRing = nodesOf([at(0, -3000), at(400, -3000), at(400, -2600), at(0, -2600)]);
    const nodes = [...twistyA, ...twistyB, ...flat, ...round, ...priv, ...unnamed, ...view, ...parkRing];
    const file = path.join(tmp, 'state.osm.pbf');
    writePbf(file, nodes, [
      { id: 1, refs: twistyA.map((n) => n.id), tags: { highway: 'secondary', name: 'Craggy Pinnacle Rd' } },
      { id: 2, refs: [twistyA[twistyA.length - 1]!.id, ...twistyB.map((n) => n.id)].reverse(), tags: { highway: 'secondary', name: 'Craggy Pinnacle Rd' } },
      { id: 3, refs: flat.map((n) => n.id), tags: { highway: 'primary', name: 'Flat Hwy' } },
      { id: 4, refs: [...round.map((n) => n.id), round[0]!.id], tags: { highway: 'tertiary', junction: 'roundabout', name: 'Circle' } },
      { id: 5, refs: priv.map((n) => n.id), tags: { highway: 'tertiary', access: 'private', name: 'Estate Rd' } },
      { id: 6, refs: unnamed.map((n) => n.id), tags: { highway: 'unclassified' } },
      { id: 7, refs: [...parkRing.map((n) => n.id), parkRing[0]!.id], tags: { leisure: 'nature_reserve', name: 'Big Laurel Reserve' } },
    ]);
    const r = extract(file, () => {});
    expect(r.stretches.map((s) => [s.name, s.cls, s.wayIds.sort()])).toEqual([['Craggy Pinnacle Rd', 's', [1, 2]]]);
    expect(r.stretches[0]!.lengthM).toBeGreaterThan(3800);
    expect(r.scenic.map((s) => [s.kind, s.name])).toEqual(
      expect.arrayContaining([
        ['viewpoint', 'Craggy View'],
        ['park', 'Big Laurel Reserve'],
      ]),
    );
    const park = r.scenic.find((s) => s.kind === 'park')!;
    expect(park.lat).toBeCloseTo(at(200, -2800).lat, 3);
  });

  it('keeps a road found in two state extracts once, and tiles by midpoint', () => {
    const s = {
      name: 'Border Rd',
      cls: 't' as const,
      curvature: 900,
      lengthM: 5000,
      tightPct: 10,
      unpaved: false,
      points: Array.from({ length: STRETCH_POINTS }, (_, i) => at(i * 800, 0)),
    };
    const a: ExtractResult = { source: 'a', stretches: [{ ...s, wayIds: [1, 2, 3] }], scenic: [{ id: 'n1', kind: 'viewpoint', name: '', ...at(0, 0) }] };
    const b: ExtractResult = {
      source: 'b',
      stretches: [
        { ...s, lengthM: 4000, wayIds: [2, 3] },
        { ...s, name: 'Other Rd', wayIds: [9] },
      ],
      scenic: [{ id: 'n1', kind: 'viewpoint', name: '', ...at(0, 0) }],
    };
    const tiles = mergeExtracts([a, b]);
    const all = [...tiles.values()];
    expect(all.flatMap((t) => t.stretches.map((x) => x.name)).sort()).toEqual(['Border Rd', 'Other Rd']);
    expect(all.flatMap((t) => t.scenic)).toHaveLength(1);
    expect(tiles.has(roadTileKey(s.points[3]!))).toBe(true);
  });
});

describe('tile format', () => {
  it('round-trips a tile and rejects things that are not tiles', () => {
    const tile = {
      stretches: [
        { name: 'Skyline Dr', cls: 's' as const, curvature: 1234, lengthM: 8000, tightPct: 22, unpaved: false, points: Array.from({ length: STRETCH_POINTS }, (_, i) => at(i * 1000, 0)) },
      ],
      scenic: [{ kind: 'viewpoint' as const, name: 'Overlook', ...at(10, 10) }],
    };
    const back = decodeRoadTile(JSON.parse(JSON.stringify(encodeRoadTile(tile))));
    expect(back?.stretches[0]).toMatchObject({ name: 'Skyline Dr', cls: 's', curvature: 1234, tightPct: 22 });
    expect(back?.stretches[0]!.points[3]!.lat).toBeCloseTo(tile.stretches[0]!.points[3]!.lat, 5);
    expect(back?.scenic).toHaveLength(1);
    expect(decodeRoadTile('<!doctype html>')).toBeUndefined();
    expect(decodeRoadTile({ v: 2, s: [], p: [] })).toBeUndefined();
    expect(decodeRoadTile({ v: 1, s: [['x', 'z', 1, 1, 1, 0, []]], p: [['volcano', '', 1, 1]] })).toEqual({ stretches: [], scenic: [] });
  });

  it('lists the tiles a search area touches', () => {
    expect(roadTileKeysForArea({ lat: 35.6, lng: -82.4, radiusM: 1000 })).toEqual(['71_-165']);
    const keys = roadTileKeysForArea({ lat: 35.6, lng: -82.4, radiusM: 80_000 });
    expect(keys.length).toBeGreaterThanOrEqual(9);
    expect(keys).toContain('71_-165');
    expect(roadTileKeysForArea({ lat: 35.6, lng: -82.4, radiusM: 1, bounds: { south: 35.4, west: -82.6, north: 35.6, east: -82.4 } })).toEqual([
      '70_-166',
      '70_-165',
      '71_-166',
      '71_-165',
    ]);
  });
});
