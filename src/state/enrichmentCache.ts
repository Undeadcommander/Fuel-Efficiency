/**
 * Phase-2 enrichment cache (elevation, stop signs/lights, signal estimates),
 * reused by route geometry, along with its retry timer and drive-enrichment
 * prefetch queue state.
 *
 * A refresh or a revisit that returns the same road geometry gets its enrichment
 * back instantly instead of waiting on Overpass/elevation again; only new
 * geometry is sent to /api/routes/enrich.
 */
import { create } from 'zustand';
import type { RouteCandidate, SpiritedDrive } from '../shared/types';

type Enrichment = Pick<RouteCandidate, 'points' | 'maneuvers' | 'trafficControls' | 'trafficControlsUnknownSpans'> & {
  warnings: string[];
};
const ENRICH_TTL_MS = 20 * 60_000;
/** Without all its stop signs and lights an answer is kept only briefly, so the next plan or refresh asks again. */
const ENRICH_INCOMPLETE_TTL_MS = 60_000;
const ENRICH_MAX = 24;
const enrichCache = new Map<string, { value: Enrichment; expires: number }>();
export const enrichPending = new Map<string, Promise<void>>();
/** In-flight enrichment requests and the trip (planInputsKey) each one was made for. */
export const enrichControllers = new Map<AbortController, { inputsKey: string; keys: string[]; done?: Promise<void> }>();
/** Which geometries (geometryKey) are being enriched, for the UI. Its own store, so trip subscribers don't run for it. */
export const useEnrichmentStatus = create<{ pending: ReadonlySet<string> }>(() => ({ pending: new Set() }));
export const publishEnrichPending = () => useEnrichmentStatus.setState({ pending: new Set(enrichPending.keys()) });
/** Candidate objects that already carry enrichment: which one (avoids re-merging it) and the key it is cached under. */
export const enrichedObjects = new WeakMap<RouteCandidate, { key: string; value: Enrichment }>();
/** The merged form of a candidate: asked for again, it is the same object, so the engine's work on it is kept. */
const mergedFrom = new WeakMap<RouteCandidate, { value: Enrichment; merged: RouteCandidate }>();

/** Identity of a route's geometry (plus departure, which signal estimates depend on). */
export function geometryKey(c: RouteCandidate, departAt: string | undefined): string {
  const pts = c.points;
  const n = pts?.length ?? 0;
  if (n < 2) return '';
  // FNV-1a over every coordinate (1e-5 deg): two different roads with the same ends, length and point count differ.
  let h = 0x811c9dc5;
  for (const p of pts) {
    h = Math.imul(h ^ Math.round(p.lat * 1e5), 0x01000193);
    h = Math.imul(h ^ Math.round(p.lng * 1e5), 0x01000193);
  }
  return `${c.dataSource ?? ''}|${n}|${Math.round(c.lengthM)}|${(h >>> 0).toString(36)}|${departAt ?? 'now'}`;
}

export function getEnrichment(key: string): Enrichment | undefined {
  if (!key) return undefined;
  const hit = enrichCache.get(key);
  if (!hit) return undefined;
  if (hit.expires < Date.now()) {
    enrichCache.delete(key);
    return undefined;
  }
  return hit.value;
}

export function putEnrichment(key: string, value: Enrichment): void {
  if (!key) return;
  enrichCache.delete(key);
  enrichCache.set(key, { value, expires: Date.now() + (unknownLengthM(value) > 0 ? ENRICH_INCOMPLETE_TTL_MS : ENRICH_TTL_MS) });
  while (enrichCache.size > ENRICH_MAX) {
    const oldest = enrichCache.keys().next().value;
    if (oldest === undefined) break;
    enrichCache.delete(oldest);
  }
}

/** The key a candidate's enrichment is cached under, also after merging (which may swap in the server's points). */
export const enrichmentKey = (c: RouteCandidate, departAt: string | undefined) => enrichedObjects.get(c)?.key ?? geometryKey(c, departAt);

/** Stop signs and lights are missing on some or all of the route (simulated routes never have them). */
export function controlsMissing(c: Pick<RouteCandidate, 'id' | 'trafficControls' | 'trafficControlsUnknownSpans'>): boolean {
  return !c.id.startsWith('syn-') && (c.trafficControls === undefined || Boolean(c.trafficControlsUnknownSpans?.length));
}

export const unknownLengthM = (e: Pick<RouteCandidate, 'trafficControls' | 'trafficControlsUnknownSpans'>) =>
  e.trafficControls === undefined ? Infinity : (e.trafficControlsUnknownSpans ?? []).reduce((sum, s) => sum + (s.endM - s.startM), 0);

/** Waits before asking again for stop signs and lights that could not be loaded. */
export const CONTROLS_RETRY_MS = [15_000, 45_000, 120_000] as const;
let controlsRetry: { timer: ReturnType<typeof setTimeout>; inputsKey: string } | undefined;
export function cancelControlsRetry(): void {
  if (controlsRetry) clearTimeout(controlsRetry.timer);
  controlsRetry = undefined;
}
export function hasControlsRetryFor(inputsKey: string): boolean {
  return controlsRetry?.inputsKey === inputsKey;
}
export function scheduleControlsRetry(inputsKey: string, waitMs: number, run: () => void): void {
  cancelControlsRetry();
  const timer = setTimeout(() => {
    controlsRetry = undefined;
    run();
  }, waitMs);
  controlsRetry = { timer, inputsKey };
}

function mergeEnrichment(c: RouteCandidate, e: Enrichment, key: string): RouteCandidate {
  const sameShape = e.points.length === c.points.length;
  const merged: RouteCandidate = {
    ...c,
    points: sameShape && e.points.some((p) => p.elevationM !== undefined) ? e.points : c.points,
    maneuvers: e.maneuvers && (sameShape || e.maneuvers.length === c.maneuvers.length) ? e.maneuvers : c.maneuvers,
    ...(e.trafficControls !== undefined ? { trafficControls: e.trafficControls } : {}),
    trafficControlsUnknownSpans: e.trafficControlsUnknownSpans,
  };
  if (e.trafficControlsUnknownSpans === undefined) delete merged.trafficControlsUnknownSpans;
  enrichedObjects.set(merged, { key, value: e });
  return merged;
}

/** The candidate with any cached enrichment for its geometry applied (the same object when there is none). */
export function withCachedEnrichment(c: RouteCandidate, departAt: string | undefined): RouteCandidate {
  const key = enrichmentKey(c, departAt);
  const e = getEnrichment(key);
  // A retry may have brought stop signs since this object was merged.
  if (!e || enrichedObjects.get(c)?.value === e) return c;
  const before = mergedFrom.get(c);
  if (before?.value === e) return before.merged;
  const merged = mergeEnrichment(c, e, key);
  mergedFrom.set(c, { value: e, merged });
  return merged;
}

export function needsEnrichment(c: RouteCandidate, departAt: string | undefined): boolean {
  if (enrichedObjects.has(c) || getEnrichment(enrichmentKey(c, departAt))) return false;
  return c.trafficControls === undefined || !c.points.some((p) => p.elevationM !== undefined);
}

/** Aborts enrichment requests made for other trips (requests for `keepInputsKey` keep running). */
export function abortEnrichment(keepInputsKey?: string): void {
  for (const [ac, req] of enrichControllers) {
    if (keepInputsKey === undefined || req.inputsKey !== keepInputsKey) {
      ac.abort();
      enrichControllers.delete(ac);
      // Free its geometry now, not when the aborted fetch settles: a request for the same roads in between would
      // otherwise be skipped as "already loading" and never enrich.
      for (const k of req.keys) if (req.done && enrichPending.get(k) === req.done) enrichPending.delete(k);
    }
  }
  publishEnrichPending();
}

/** Test hook: forget cached enrichment between isolated test cases. */
export function clearEnrichmentCache(): void {
  abortEnrichment();
  cancelControlsRetry();
  enrichCache.clear();
  enrichPending.clear();
  publishEnrichPending();
  driveEnrichBusy = false;
  driveEnrichQueued = undefined;
  driveEnrichGeneration++;
}

/** A drive-enrichment prefetch is in flight (one at a time); the latest drive asked for meanwhile waits here. */
let driveEnrichBusy = false;
let driveEnrichQueued: SpiritedDrive | undefined;
/** Bumped by clearEnrichmentCache so a request from before the reset can't free or drain the new queue. */
let driveEnrichGeneration = 0;

export function clearDriveEnrichQueue(): void {
  driveEnrichQueued = undefined;
}

export function enqueueDriveEnrichIfBusy(drive: SpiritedDrive): boolean {
  if (!driveEnrichBusy) return false;
  driveEnrichQueued = drive;
  return true;
}

export function trackDriveEnrich(done: Promise<void>, runNext: (drive: SpiritedDrive) => void): void {
  driveEnrichBusy = true;
  const generation = driveEnrichGeneration;
  // The queued drive waits for the tab to be shown again rather than being dropped (nothing else re-asks for it).
  const drain = () => {
    if (generation !== driveEnrichGeneration || driveEnrichBusy) return;
    const next = driveEnrichQueued;
    if (!next) return;
    if (typeof document !== 'undefined' && document.hidden) {
      document.addEventListener('visibilitychange', drain, { once: true });
      return;
    }
    driveEnrichQueued = undefined;
    runNext(next);
  };
  void done.finally(() => {
    if (generation !== driveEnrichGeneration) return;
    driveEnrichBusy = false;
    drain();
  });
}
