#!/usr/bin/env node
/**
 * Builds 0.1° x 0.1° gzipped JSON traffic-control tiles (`controls/v1/<latIdx>_<lngIdx>.json.gz`)
 * for Cloudflare R2 from newline-delimited OSM JSON elements or Overpass JSON.
 *
 * Usage:
 *   node scripts/build-controls-tiles.mjs <input.ndjson|input.json|-> <output-dir>
 *   node scripts/build-controls-tiles.mjs --help
 *
 * Zero external npm dependencies (uses only node:fs, node:path, node:readline, node:zlib).
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const EARTH_R_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

const WAY_TRIM_MARGIN_M = 30;
const CROSS_WALK_MAX_M = 30;
const MAX_BEARING_DIFF_DEG = 35;
/** ~55 m halo around tile seams so routes right along a 0.1° edge still get boundary controls & cross streets. */
const BOUNDARY_HALO_DEG = 0.0005;

const NON_INTERSECTION_SIGNALS = new Set(['level_crossing', 'emergency', 'ramp_meter', 'blinker']);
const NON_VEHICULAR_HIGHWAY = new Set([
  'footway',
  'cycleway',
  'path',
  'pedestrian',
  'steps',
  'bridleway',
  'corridor',
  'construction',
  'proposed',
  'platform',
  'elevator',
]);
const NODE_TAG_KEYS = [
  'highway',
  'stop',
  'direction',
  'stop:direction',
  'traffic_signals',
  'traffic_signals:direction',
  'crossing',
  'crossing:signals',
];
const WAY_TAG_KEYS = [
  'highway',
  'oneway',
  'junction',
  'name',
  'ref',
  'service',
  'lanes',
  'lanes:forward',
  'lanes:backward',
  'turn:lanes',
  'turn:lanes:forward',
  'turn:lanes:backward',
  'maxspeed',
];

const USAGE = `Usage:
  node scripts/build-controls-tiles.mjs <input.ndjson|input.json|-> <output-dir>

Options:
  -h, --help    Show this help message and exit

Input formats:
  1. Newline-delimited OSM JSON elements (one {"type":"node"|"way",...} per line).
     Ways may carry inline "geometry": [{"lat":...,"lon":...}] or reference earlier "node" IDs via "nodes".
  2. Overpass JSON ({"elements":[...]}) with way geometry ("out geom;").
  3. "-" to stream newline-delimited JSON from stdin.

Output:
  Writes 0.1° x 0.1° gzipped JSON tiles to:
    <output-dir>/controls/v1/<latIdx>_<lngIdx>.json.gz
  with ways trimmed to ±30 m around control nodes and nearby cross-street junctions.

Geofabrik US PBF pipeline (osmium-tool):
  # 1. Extract all vehicular highways and traffic-control nodes from a Geofabrik PBF:
  osmium tags-filter us-latest.osm.pbf \\
    w/highway \\
    n/highway=traffic_signals,stop,give_way,crossing \\
    -o us-controls-raw.osm.pbf

  # 2. Attach node coordinates to ways (so way geometry is self-contained):
  osmium add-locations-to-ways --keep-untagged-nodes \\
    us-controls-raw.osm.pbf -o us-controls-geom.osm.pbf

  # 3. Export OSM elements to NDJSON (one node/way object per line), then tile and upload to R2:
  node scripts/build-controls-tiles.mjs us-controls.ndjson ./dist-controls-tiles
  rclone copy ./dist-controls-tiles/controls r2:throttle-coach/controls --transfers 16
`;

function haversineM(a, b) {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * DEG_TO_RAD) * Math.cos(b.lat * DEG_TO_RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function bearingDeg(a, b) {
  const y = Math.sin((b.lng - a.lng) * DEG_TO_RAD) * Math.cos(b.lat * DEG_TO_RAD);
  const x =
    Math.cos(a.lat * DEG_TO_RAD) * Math.sin(b.lat * DEG_TO_RAD) -
    Math.sin(a.lat * DEG_TO_RAD) * Math.cos(b.lat * DEG_TO_RAD) * Math.cos((b.lng - a.lng) * DEG_TO_RAD);
  return ((Math.atan2(y, x) * RAD_TO_DEG) + 360) % 360;
}

function angleDiffDeg(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

const isFiniteNumber = (x) => typeof x === 'number' && Number.isFinite(x);
const validLat = (x) => isFiniteNumber(x) && Math.abs(x) <= 90;
const validLon = (x) => isFiniteNumber(x) && Math.abs(x) <= 180;

function pickTags(raw, keys) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  let out;
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === 'string' && v.length > 0 && v.length <= 200) (out ??= {})[k] = v;
  }
  return out;
}

function isControlNode(tags) {
  if (!tags) return false;
  const hw = tags.highway;
  if (hw === 'stop' || hw === 'give_way') return true;
  if (hw === 'traffic_signals') return !NON_INTERSECTION_SIGNALS.has(tags.traffic_signals ?? '');
  if (hw === 'crossing' && (tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes')) return true;
  return false;
}

function trimWay(nodes, geometry, keepIds) {
  let lo = -1;
  let hi = -1;
  for (let i = 0; i < nodes.length; i++) {
    if (!keepIds.has(nodes[i])) continue;
    if (lo < 0) lo = i;
    hi = i;
  }
  if (lo < 0) return undefined;
  const ll = (g) => ({ lat: g.lat, lng: g.lon });
  let a = lo;
  while (a > 0 && haversineM(ll(geometry[a - 1]), ll(geometry[lo])) < WAY_TRIM_MARGIN_M) a--;
  if (a > 0) a--;
  let b = hi;
  while (b < geometry.length - 1 && haversineM(ll(geometry[hi]), ll(geometry[b + 1])) < WAY_TRIM_MARGIN_M) b++;
  if (b < geometry.length - 1) b++;
  if (a === 0 && b === geometry.length - 1) return { nodes, geometry };
  return { nodes: nodes.slice(a, b + 1), geometry: geometry.slice(a, b + 1) };
}

function addNearbyJunctionIds(rawWays, priorityIds, keepIds) {
  const ll = (g) => ({ lat: g.lat, lng: g.lon });
  const waysByNode = new Map();
  for (const w of rawWays) {
    if (!w.nodes) continue;
    for (const nid of new Set(w.nodes)) {
      let list = waysByNode.get(nid);
      if (!list) waysByNode.set(nid, (list = []));
      list.push(w);
    }
  }

  let seen = new Set();
  const walk = (w, startIdx, step, startDistM, visitedWays) => {
    const visitKey = `${w.id}:${startIdx}:${step}`;
    if (seen.has(visitKey) || seen.size > 2_000) return;
    seen.add(visitKey);
    const nodes = w.nodes;
    const geom = w.geometry;
    let distM = startDistM;
    let idx = startIdx;
    while (true) {
      const nextIdx = idx + step;
      if (nextIdx < 0 || nextIdx >= nodes.length) {
        if (distM < CROSS_WALK_MAX_M && geom.length >= 2) {
          const prevIdx = idx - step;
          const inBrg = prevIdx >= 0 && prevIdx < geom.length ? bearingDeg(ll(geom[prevIdx]), ll(geom[idx])) : undefined;
          for (const nw of waysByNode.get(nodes[idx]) ?? []) {
            if (visitedWays.has(nw.id) || !nw.nodes) continue;
            for (let ni = 0; ni < nw.nodes.length; ni++) {
              if (nw.nodes[ni] !== nodes[idx]) continue;
              for (const nStep of [1, -1]) {
                const nNext = ni + nStep;
                if (nNext < 0 || nNext >= nw.nodes.length) continue;
                if (inBrg !== undefined) {
                  const outBrg = bearingDeg(ll(nw.geometry[ni]), ll(nw.geometry[nNext]));
                  if (angleDiffDeg(outBrg, inBrg) > MAX_BEARING_DIFF_DEG) continue;
                }
                visitedWays.add(nw.id);
                walk(nw, ni, nStep, distM, visitedWays);
              }
            }
          }
        }
        break;
      }
      distM += haversineM(ll(geom[idx]), ll(geom[nextIdx]));
      if (distM > CROSS_WALK_MAX_M) break;
      idx = nextIdx;
      const nid = nodes[idx];
      if ((waysByNode.get(nid)?.length ?? 0) >= 2) keepIds.add(nid);
    }
  };

  for (const w of rawWays) {
    if (!w.nodes) continue;
    for (let i = 0; i < w.nodes.length; i++) {
      if (!priorityIds.has(w.nodes[i])) continue;
      seen = new Set();
      walk(w, i, 1, 0, new Set([w.id]));
      seen = new Set();
      walk(w, i, -1, 0, new Set([w.id]));
    }
  }
}

function tileKeysForPoint(lat, lon) {
  const latMin = Math.floor((lat - BOUNDARY_HALO_DEG) * 10);
  const latMax = Math.floor((lat + BOUNDARY_HALO_DEG) * 10);
  const lngMin = Math.floor((lon - BOUNDARY_HALO_DEG) * 10);
  const lngMax = Math.floor((lon + BOUNDARY_HALO_DEG) * 10);
  const keys = [];
  for (let la = latMin; la <= latMax; la++) {
    for (let lo = lngMin; lo <= lngMax; lo++) {
      keys.push(`${la}_${lo}`);
    }
  }
  return keys;
}

/**
 * Processes an iterable of raw OSM/Overpass elements into trimmed `0.1° × 0.1°` tile payloads
 * keyed by `<latIdx>_<lngIdx>`.
 */
export function buildTilesFromElements(elements) {
  const nodes = [];
  const nodeCoords = new Map();
  const rawWaysInput = [];

  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    if (!isFiniteNumber(el.id)) continue;
    if (el.type === 'node') {
      if (!validLat(el.lat) || !validLon(el.lon)) continue;
      nodeCoords.set(el.id, { lat: el.lat, lon: el.lon });
      const tags = pickTags(el.tags, NODE_TAG_KEYS);
      if (isControlNode(tags)) {
        nodes.push({ type: 'node', id: el.id, lat: el.lat, lon: el.lon, tags });
      }
    } else if (el.type === 'way') {
      const tags = pickTags(el.tags, WAY_TAG_KEYS);
      if (!tags?.highway || NON_VEHICULAR_HIGHWAY.has(tags.highway)) continue;
      rawWaysInput.push({ el, tags });
    }
  }

  const rawWays = [];
  for (const { el, tags } of rawWaysInput) {
    const geometry = [];
    const nodeIds = [];
    let idsOk = false;

    if (Array.isArray(el.geometry)) {
      const rawNodes = Array.isArray(el.nodes) && el.nodes.length === el.geometry.length ? el.nodes : undefined;
      idsOk = Boolean(rawNodes);
      for (let i = 0; i < el.geometry.length; i++) {
        const g = el.geometry[i];
        if (!g || typeof g !== 'object' || !validLat(g.lat) || !validLon(g.lon)) continue;
        geometry.push({ lat: g.lat, lon: g.lon });
        if (rawNodes) {
          if (isFiniteNumber(rawNodes[i])) nodeIds.push(rawNodes[i]);
          else idsOk = false;
        }
      }
    } else if (Array.isArray(el.nodes)) {
      idsOk = true;
      for (const nid of el.nodes) {
        if (!isFiniteNumber(nid)) {
          idsOk = false;
          continue;
        }
        const pt = nodeCoords.get(nid);
        if (!pt) {
          idsOk = false;
          break;
        }
        nodeIds.push(nid);
        geometry.push(pt);
      }
    }

    if (geometry.length < 2) continue;
    rawWays.push({ id: el.id, geometry, tags, ...(idsOk ? { nodes: nodeIds } : {}) });
  }
  nodeCoords.clear();

  const controlIds = new Set(nodes.map((n) => n.id));
  const keepIds = new Set(controlIds);
  const priorityIds = new Set(
    nodes.filter((n) => n.tags?.highway === 'stop' || n.tags?.highway === 'give_way').map((n) => n.id),
  );
  if (priorityIds.size > 0) {
    addNearbyJunctionIds(rawWays, priorityIds, keepIds);
  }

  const ways = [];
  for (const w of rawWays) {
    if (w.nodes) {
      const trimmed = trimWay(w.nodes, w.geometry, keepIds);
      if (!trimmed) continue;
      ways.push({ type: 'way', id: w.id, nodes: trimmed.nodes, geometry: trimmed.geometry, tags: w.tags });
    } else {
      ways.push({ type: 'way', id: w.id, geometry: w.geometry, tags: w.tags });
    }
  }

  const tiles = new Map();
  const getBucket = (tileId) => {
    let b = tiles.get(tileId);
    if (!b) tiles.set(tileId, (b = { nodes: new Map(), ways: new Map() }));
    return b;
  };

  for (const n of nodes) {
    for (const tid of tileKeysForPoint(n.lat, n.lon)) {
      getBucket(tid).nodes.set(n.id, n);
    }
  }

  for (const w of ways) {
    const touched = new Set();
    for (const g of w.geometry) {
      for (const tid of tileKeysForPoint(g.lat, g.lon)) touched.add(tid);
    }
    for (const tid of touched) {
      const b = tiles.get(tid);
      // Only populate tiles that actually contain at least one control node (or vertex of a kept way).
      if (b) b.ways.set(w.id, w);
    }
  }

  const out = new Map();
  for (const [tid, b] of tiles) {
    if (b.nodes.size === 0) continue;
    out.set(tid, {
      nodes: [...b.nodes.values()],
      ways: [...b.ways.values()],
    });
  }
  return out;
}

async function readElements(inputPath) {
  const inputStream = inputPath === '-' ? process.stdin : fs.createReadStream(inputPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: inputStream, crlfDelay: Infinity });
  const elements = [];
  const bufferedLines = [];
  let mode = 'detect';

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    if (mode === 'detect') {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') {
          if (parsed.type === 'node' || parsed.type === 'way') {
            mode = 'ndjson';
            elements.push(parsed);
            continue;
          }
          if (Array.isArray(parsed.elements)) {
            mode = 'overpass-single';
            elements.push(...parsed.elements);
            continue;
          }
        }
      } catch {
        mode = 'json-doc';
      }
    }

    if (mode === 'ndjson') {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && (parsed.type === 'node' || parsed.type === 'way')) {
          elements.push(parsed);
        }
      } catch {
        // Ignore malformed NDJSON lines rather than aborting a multi-GB stream.
      }
    } else {
      bufferedLines.push(rawLine);
    }
  }

  if (mode === 'json-doc' && bufferedLines.length) {
    const doc = JSON.parse(bufferedLines.join('\n'));
    if (doc && typeof doc === 'object' && Array.isArray(doc.elements)) {
      elements.push(...doc.elements);
    } else {
      throw new Error('Input JSON does not contain an "elements" array.');
    }
  }

  return elements;
}

export function writeGzippedTiles(tiles, outDir) {
  const v1Dir = path.join(outDir, 'controls', 'v1');
  fs.mkdirSync(v1Dir, { recursive: true });
  let totalBytes = 0;
  let totalNodes = 0;
  let totalWays = 0;

  for (const [tid, payload] of tiles) {
    const json = JSON.stringify(payload);
    const gz = gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
    fs.writeFileSync(path.join(v1Dir, `${tid}.json.gz`), gz);
    totalBytes += gz.byteLength;
    totalNodes += payload.nodes.length;
    totalWays += payload.ways.length;
  }

  return { tileCount: tiles.size, totalBytes, totalNodes, totalWays, v1Dir };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }
  const [inputPath, outDir] = args;
  if (!inputPath || !outDir) {
    console.error(USAGE);
    process.exit(1);
  }

  const elements = await readElements(inputPath);
  const tiles = buildTilesFromElements(elements);
  const summary = writeGzippedTiles(tiles, outDir);
  console.log(
    `Wrote ${summary.tileCount} tiles (${summary.totalNodes} nodes, ${summary.totalWays} ways, ${(summary.totalBytes / 1024).toFixed(1)} KB gzipped) to ${summary.v1Dir}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
