#!/usr/bin/env node
/**
 * Builds server/lib/populationGridData.ts: a coarse US population-density grid used by spirited-drive discovery
 * ("allow moderately populated areas" off) to aim loops away from towns and to measure how built-up a loop is.
 *
 * Source: US Census Bureau, 2020 Census Centers of Population by block group (public domain)
 *   https://www2.census.gov/geo/docs/reference/cenpop2020/blkgrp/CenPop2020_Mean_BG.txt
 *
 * Usage: node scripts/build-population-grid.mjs <path to CenPop2020_Mean_BG.txt> [out.ts]
 *
 * Method: each block group's population sits at its population-weighted mean center. Block groups hold
 * roughly 600-3000 people, so the spacing between neighboring centers tracks how spread out those people are.
 * Each block group's population is spread evenly over a disc whose radius is the distance to its 3rd-nearest
 * neighboring center (clamped to 0.4-12 km), then summed into CELL_DEG x CELL_DEG cells and divided by the
 * cell's true area. Cells are classed by people per km2 and only classes >= 1 are stored.
 */
import fs from 'node:fs';
import path from 'node:path';

const CELL_DEG = 0.02;
const LAT0 = 18;
const LNG0 = -180;
const COLS = Math.round(360 / CELL_DEG);
/** People per km2 at which a cell becomes class 1 (rural-residential), 2 (town/suburb), 3 (urban). */
const CLASS_MIN = [Infinity, 40, 150, 600];
const KNN = 3;
const R_MIN_KM = 0.4;
const R_MAX_KM = 12;

const [, , input, outArg] = process.argv;
if (!input) {
  console.error('usage: node scripts/build-population-grid.mjs <CenPop2020_Mean_BG.txt> [out.ts]');
  process.exit(1);
}
const out = outArg ?? path.resolve('server/lib/populationGridData.ts');

const rows = fs.readFileSync(input, 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/).slice(1);
const pts = [];
for (const line of rows) {
  const f = line.split(',');
  const pop = Number(f[4]);
  const lat = Number(f[5]);
  const lng = Number(f[6]);
  const state = f[0];
  if (state === '72') continue; // Puerto Rico: routing is 50 states + DC only
  if (!(pop > 0) || !Number.isFinite(lat) || !Number.isFinite(lng) || lng > 0) continue;
  pts.push({ lat, lng, pop });
}
console.log(`block groups: ${pts.length}`);

const KM_PER_DEG = 111.32;
// Spatial hash for neighbor search.
const BUCKET = 0.1;
const buckets = new Map();
const bkey = (r, c) => r * 100000 + c;
for (const [i, p] of pts.entries()) {
  const k = bkey(Math.floor(p.lat / BUCKET), Math.floor(p.lng / BUCKET));
  let b = buckets.get(k);
  if (!b) buckets.set(k, (b = []));
  b.push(i);
}
function kthNeighborKm(i) {
  const p = pts[i];
  const r0 = Math.floor(p.lat / BUCKET);
  const c0 = Math.floor(p.lng / BUCKET);
  const cos = Math.cos((p.lat * Math.PI) / 180);
  const best = [];
  for (let ring = 0; ring < 40; ring++) {
    for (let dr = -ring; dr <= ring; dr++) {
      for (let dc = -ring; dc <= ring; dc++) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== ring) continue;
        const b = buckets.get(bkey(r0 + dr, c0 + dc));
        if (!b) continue;
        for (const j of b) {
          if (j === i) continue;
          const q = pts[j];
          const d = Math.hypot((q.lat - p.lat) * KM_PER_DEG, (q.lng - p.lng) * KM_PER_DEG * cos);
          best.push(d);
        }
      }
    }
    // Any point outside the searched rings is at least ring*BUCKET degrees of latitude-equivalent away (lower bound).
    const reach = ring * BUCKET * KM_PER_DEG * Math.min(1, cos);
    if (best.length >= KNN) {
      best.sort((a, b) => a - b);
      if (best[KNN - 1] <= reach) return best[KNN - 1];
    }
    if (reach > R_MAX_KM) return best.length >= KNN ? best[KNN - 1] : R_MAX_KM;
  }
  return R_MAX_KM;
}

const sums = new Map(); // cell id -> people
const cellOf = (lat, lng) => Math.floor((lat - LAT0) / CELL_DEG) * COLS + Math.floor((lng - LNG0) / CELL_DEG);
for (let i = 0; i < pts.length; i++) {
  const p = pts[i];
  const r = Math.min(R_MAX_KM, Math.max(R_MIN_KM, kthNeighborKm(i)));
  const cos = Math.cos((p.lat * Math.PI) / 180);
  const dLat = r / KM_PER_DEG;
  const dLng = r / (KM_PER_DEG * cos);
  // Sample the disc on a sub-grid finer than a cell so small discs still land in the right cell(s).
  const step = Math.min(CELL_DEG / 3, dLat / 2);
  const samples = [];
  for (let la = p.lat - dLat; la <= p.lat + dLat + 1e-12; la += step) {
    for (let ln = p.lng - dLng; ln <= p.lng + dLng + 1e-12; ln += step / cos) {
      const d = Math.hypot((la - p.lat) * KM_PER_DEG, (ln - p.lng) * KM_PER_DEG * cos);
      if (d <= r) samples.push(cellOf(la, ln));
    }
  }
  if (!samples.length) samples.push(cellOf(p.lat, p.lng));
  const share = p.pop / samples.length;
  for (const c of samples) sums.set(c, (sums.get(c) ?? 0) + share);
}

const counts = [0, 0, 0, 0];
const cells = []; // [id, class]
for (const [id, people] of sums) {
  const row = Math.floor(id / COLS);
  const lat = LAT0 + (row + 0.5) * CELL_DEG;
  const areaKm2 = (CELL_DEG * KM_PER_DEG) ** 2 * Math.cos((lat * Math.PI) / 180);
  const density = people / areaKm2;
  let cls = 0;
  for (let k = 3; k >= 1; k--) if (density >= CLASS_MIN[k]) { cls = k; break; }
  counts[cls]++;
  if (cls >= 1) cells.push([id, cls]);
}
cells.sort((a, b) => a[0] - b[0]);
console.log(`cells by class (0..3): ${counts.join(' / ')}`);

// Encoding: for each stored cell, varint((delta from previous id) * 4 + (class - 1)), base64.
const bytes = [];
let prev = -1;
for (const [id, cls] of cells) {
  let v = (id - prev) * 4 + (cls - 1);
  prev = id;
  while (v >= 0x80) {
    bytes.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  bytes.push(v);
}
const b64 = Buffer.from(bytes).toString('base64');
const chunks = b64.match(/.{1,120}/g) ?? [];
const generated = new Date().toISOString().slice(0, 10);
const ts = `/**
 * GENERATED by scripts/build-population-grid.mjs. Do not edit by hand.
 *
 * Coarse US population-density grid. Source: US Census Bureau, 2020 Census Centers of Population by block group
 * (public domain), https://www2.census.gov/geo/docs/reference/cenpop2020/blkgrp/CenPop2020_Mean_BG.txt
 * Generated: ${generated}. ${cells.length} stored cells.
 *
 * Cell id = floor((lat - ${LAT0}) / ${CELL_DEG}) * ${COLS} + floor((lng - (${LNG0})) / ${CELL_DEG}).
 * Classes by people per km2: 1 >= ${CLASS_MIN[1]} (rural residential), 2 >= ${CLASS_MIN[2]} (town / suburb), 3 >= ${CLASS_MIN[3]} (urban).
 * Cells not stored are class 0. Data: base64 of varints, each (id - previous id) * 4 + (class - 1), previous id starting at -1.
 */
export const POP_GRID_CELL_DEG = ${CELL_DEG};
export const POP_GRID_LAT0 = ${LAT0};
export const POP_GRID_LNG0 = ${LNG0};
export const POP_GRID_COLS = ${COLS};
export const POP_GRID_CLASS_MIN_PER_KM2 = [0, ${CLASS_MIN[1]}, ${CLASS_MIN[2]}, ${CLASS_MIN[3]}] as const;
export const POP_GRID_DATA =
${chunks.map((c) => `  '${c}'`).join(' +\n')};
`;
fs.writeFileSync(out, ts);
console.log(`wrote ${out}: ${(ts.length / 1024).toFixed(0)} KB (${bytes.length} bytes binary)`);
