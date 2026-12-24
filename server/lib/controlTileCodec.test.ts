import { describe, expect, it } from 'vitest';
import { compactTile, packTile, unpackTile, type PlainTile } from './controlTileCodec';

const expandTile = (raw: unknown) => {
  const packed = packTile(raw);
  return packed && unpackTile(packed);
};

const TILE: PlainTile = {
  nodes: [{ id: 9_000_000_123, lat: 39.683712, lon: -75.749321, tags: { highway: 'stop' } }],
  ways: [
    {
      id: 777,
      // Out of id order, and one vertex shared with the control.
      nodes: [55, 9_000_000_123, 12],
      geometry: [
        { lat: 39.683, lon: -75.75 },
        { lat: 39.683712, lon: -75.749321 },
        { lat: 39.684001, lon: -75.748 },
      ],
      tags: { highway: 'residential', name: 'Elm St' },
    },
    { id: 778, nodes: [12, 55], geometry: [{ lat: 39.684001, lon: -75.748 }, { lat: 39.683, lon: -75.75 }], tags: { highway: 'residential', name: 'Elm St' } },
  ],
};

describe('compact control tiles', () => {
  it('come back exactly as they went in', () => {
    const c = compactTile(TILE);
    expect(c.t).toHaveLength(2);
    expect(expandTile(JSON.parse(JSON.stringify(c)))).toEqual(TILE);
    expect(expandTile(compactTile({ nodes: [], ways: [] }))).toEqual({ nodes: [], ways: [] });
  });

  it('leave the plain form alone and refuse damaged data', () => {
    expect(expandTile(TILE)).toBeUndefined();
    const c = compactTile(TILE);
    expect(expandTile({ ...c, n: [99, 0] })).toBeUndefined();
    expect(expandTile({ ...c, w: [[1, 0, 0, 99]] })).toBeUndefined();
    expect(expandTile({ ...c, p: [c.p[0], c.p[1]] })).toBeUndefined();
    expect(expandTile({ ...c, p: [c.p[0], [95e6, 0, 0], c.p[2]] })).toBeUndefined();
    expect(expandTile({ ...c, n: [0, 7] })).toBeUndefined();
    expect(expandTile({ ...c, w: [[1, 0, null as unknown as number]] })).toBeUndefined();
  });

  it('unpack only what is near a place', () => {
    const packed = packTile(compactTile(TILE))!;
    // Only the last vertex of the first road, which the second shares.
    const end = unpackTile(packed, (lat) => lat > 39.684);
    expect(end.nodes).toEqual([]);
    expect(end.ways).toEqual(TILE.ways);
    // The middle vertex: the control, and the whole first road.
    expect(unpackTile(packed, (lat) => lat > 39.6837 && lat < 39.684)).toEqual({ nodes: TILE.nodes, ways: [TILE.ways[0]] });
    expect(unpackTile(packed, () => false)).toEqual({ nodes: [], ways: [] });
  });
});
