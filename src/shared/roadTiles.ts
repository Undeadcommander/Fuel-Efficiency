/**
 * Road tiles (Spirited drives V2): prebuilt from OpenStreetMap by scripts/build-road-tiles.ts and served as static
 * files at /road-tiles/v1/<key>.json. Each 0.5° x 0.5° tile lists the area's curvy road stretches and scenic stops.
 * The browser reads the tiles for a search area, sends the best stretches to discovery as seeds (loops are routed
 * through them) and shows scenic stops near each drive. An area without tiles simply searches the old way.
 *
 * Shared by the builder (Node) and the app (browser): no Node or DOM APIs here.
 */
import type { DriveArea, LatLng } from './types';
import { haversineM, inBounds } from './geo';

export const ROAD_TILES_VERSION = 1;
/** Tile size, degrees. */
export const ROAD_TILE_DEG = 0.5;
/** Points stored per stretch, evenly spaced along it (first = one end, last = the other). */
export const STRETCH_POINTS = 7;

/** OSM road class: trunk, primary, secondary, tertiary, unclassified. */
export type RoadClassCode = 'k' | 'p' | 's' | 't' | 'u';
export type ScenicKind = 'viewpoint' | 'waterfall' | 'picnic' | 'park';
export const SCENIC_KINDS: readonly ScenicKind[] = ['viewpoint', 'waterfall', 'picnic', 'park'];
export const SCENIC_KIND_LABEL: Record<ScenicKind, string> = {
  viewpoint: 'Viewpoint',
  waterfall: 'Waterfall',
  park: 'Park',
  picnic: 'Picnic area',
};

/** One curvy stretch of a named road. */
export interface CurvyStretch {
  /** Road name or ref ("" when OSM has neither). */
  name: string;
  cls: RoadClassCode;
  /**
   * Curvature score: meters of road weighted by how tight each bend is (radius under 175 m counts, tighter counts
   * more). About 300 is pleasant, 1,000 twisty, 2,000+ very twisty.
   */
  curvature: number;
  lengthM: number;
  /** Share of the curvy length in tight bends (radius under 60 m), 0-100. */
  tightPct: number;
  /** Mostly unpaved. */
  unpaved: boolean;
  /** STRETCH_POINTS points along the stretch, in order. */
  points: LatLng[];
}

export interface ScenicPoint extends LatLng {
  kind: ScenicKind;
  /** "" when unnamed (the app says "Viewpoint" etc.). */
  name: string;
}

export interface RoadTile {
  stretches: CurvyStretch[];
  scenic: ScenicPoint[];
}

/**
 * Wire format, kept small: {"v":1,"s":[[name,cls,curvature,lengthM,tightPct,unpaved01,[lat,lng,...]],...],
 * "p":[[kind,name,lat,lng],...]}. Coordinates have 5 decimals (about 1 m).
 */
export interface RoadTileWire {
  v: number;
  s: Array<[string, RoadClassCode, number, number, number, 0 | 1, number[]]>;
  p: Array<[ScenicKind, string, number, number]>;
}

const tileIndex = (deg: number) => Math.floor(deg / ROAD_TILE_DEG + 1e-9);

/** Tile key for a point, e.g. "71_-164" (indexes of 0.5° rows and columns). */
export function roadTileKey(p: LatLng): string {
  return `${tileIndex(p.lat)}_${tileIndex(p.lng)}`;
}

/** Keys of every tile that touches the search area (its circle, or its drawn box). */
export function roadTileKeysForArea(area: DriveArea): string[] {
  let south: number, north: number, west: number, east: number;
  if (area.bounds) {
    ({ south, north, west, east } = area.bounds);
  } else {
    const dLat = area.radiusM / 111_320;
    const dLng = area.radiusM / (111_320 * Math.max(0.05, Math.cos((area.lat * Math.PI) / 180)));
    south = area.lat - dLat;
    north = area.lat + dLat;
    west = area.lng - dLng;
    east = area.lng + dLng;
  }
  const keys: string[] = [];
  for (let r = tileIndex(south); r <= tileIndex(north); r++) {
    for (let c = tileIndex(west); c <= tileIndex(east); c++) keys.push(`${r}_${c}`);
  }
  return keys;
}

const round5 = (x: number) => Math.round(x * 1e5) / 1e5;

export function encodeRoadTile(tile: RoadTile): RoadTileWire {
  return {
    v: ROAD_TILES_VERSION,
    s: tile.stretches.map((s) => [
      s.name,
      s.cls,
      Math.round(s.curvature),
      Math.round(s.lengthM),
      Math.round(s.tightPct),
      s.unpaved ? 1 : 0,
      s.points.flatMap((p) => [round5(p.lat), round5(p.lng)]),
    ]),
    p: tile.scenic.map((p) => [p.kind, p.name, round5(p.lat), round5(p.lng)]),
  };
}

const CLASS_CODES = new Set<RoadClassCode>(['k', 'p', 's', 't', 'u']);
const isLat = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 90;
const isLng = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 180;
const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;

/**
 * Reads a tile from its wire format, dropping anything malformed. Returns undefined for something that is not a
 * tile at all (a static host may answer a missing file with its HTML page).
 */
export function decodeRoadTile(raw: unknown): RoadTile | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const w = raw as Partial<RoadTileWire>;
  if (w.v !== ROAD_TILES_VERSION || !Array.isArray(w.s) || !Array.isArray(w.p)) return undefined;
  const stretches: CurvyStretch[] = [];
  for (const row of w.s) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const [name, cls, curvature, lengthM, tightPct, unpaved, flat] = row;
    if (typeof name !== 'string' || !CLASS_CODES.has(cls) || !isCount(curvature) || !isCount(lengthM) || !isCount(tightPct)) continue;
    if (!Array.isArray(flat) || flat.length !== STRETCH_POINTS * 2) continue;
    const points: LatLng[] = [];
    for (let i = 0; i < flat.length; i += 2) {
      const lat = flat[i];
      const lng = flat[i + 1];
      if (!isLat(lat) || !isLng(lng)) break;
      points.push({ lat, lng });
    }
    if (points.length !== STRETCH_POINTS) continue;
    stretches.push({ name: name.slice(0, 120), cls, curvature, lengthM, tightPct: Math.min(100, tightPct), unpaved: unpaved === 1, points });
  }
  const scenic: ScenicPoint[] = [];
  for (const row of w.p) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const [kind, name, lat, lng] = row;
    if (!SCENIC_KINDS.includes(kind) || typeof name !== 'string' || !isLat(lat) || !isLng(lng)) continue;
    scenic.push({ kind, name: name.slice(0, 120), lat, lng });
  }
  return { stretches, scenic };
}

/** Whether a point is inside the search area (its drawn box, or its circle). */
export function inSearchArea(p: LatLng, area: DriveArea, slack = 1): boolean {
  if (area.bounds) return inBounds(p, area.bounds);
  return haversineM(p, area) <= area.radiusM * slack;
}
