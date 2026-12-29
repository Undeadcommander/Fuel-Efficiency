/**
 * Shared types, cross-module constants, and per-control WeakMaps for
 * server/lib/trafficControls/.
 */
import type { LatLng, TrafficControl } from '../../../src/shared/types';
import type { LightOsmFeatures, TurnOnRedSource } from '../signalEstimates';

export const CHUNK_MAX_M = 15_000;
export const CHUNK_MAX_POINTS = 80;
export const SIMPLIFY_TOLERANCE_M = 8;
export const COVER_SAMPLE_M = 8;
export const COVER_TOL_M = 9;
export const MAX_MATCH_DIST_M = 12;
export const CORRIDOR_MARGIN_M = COVER_TOL_M + COVER_SAMPLE_M / 2;
export const OVERPASS_FAILURE_REMARK = /runtime error|timed out|out of memory/i;

export const M_PER_DEG = 111_195.08;
export const DEG = Math.PI / 180;

// ---------------------------------------------------------------------------
// Overpass types
// ---------------------------------------------------------------------------

export interface OverpassNode {
  type: 'node';
  id: number;
  lat: number;
  lon: number;
  tags?: Record<string, string>;
}

export interface OverpassWay {
  type: 'way';
  id: number;
  nodes?: number[];
  geometry?: Array<{ lat: number; lon: number }>;
  tags?: Record<string, string>;
}

export type OverpassElement = OverpassNode | OverpassWay;

export interface OverpassResponse {
  elements?: OverpassElement[];
  remark?: string;
}

export interface OverpassFetchHints {
  /**
   * Chunk fetches this stage has running or queued, this one included. When there are more of them than usable
   * endpoints, every endpoint already gets its own chunk, so a second endpoint is not raced from t=0 (the hedge
   * timer still covers a slow leader).
   */
  concurrent?: number;
  /** Called once, when the first attempt actually leaves (after pacing): until then a cancellation costs the mirror nothing. */
  onSent?: () => void;
}

export type OverpassFetcher = (query: string, signal?: AbortSignal, hints?: OverpassFetchHints) => Promise<OverpassResponse>;

export interface ParsedChunk {
  nodes: OverpassNode[];
  ways: OverpassWay[];
  /** Query polyline pieces as flat [lat, lng, lat, lng, ...] (indexed for corridor coverage). */
  corridor: Float64Array[];
  /** Estimated heap bytes, including this chunk's share of the corridor index. */
  bytes: number;
}

export interface Span {
  start: number;
  end: number;
}

export interface ChunkSpec {
  id: number;
  pieces: LatLng[][];
  pts: number;
  lenM: number;
  key: string;
  query: string;
  corridor: Float64Array[];
}

/** Per-control OSM metadata and right-on-red provenance kept out of the wire contract. */
export const controlOsmFeatures = new WeakMap<TrafficControl, LightOsmFeatures>();
export const controlTurnOnRedSources = new WeakMap<TrafficControl, TurnOnRedSource>();
