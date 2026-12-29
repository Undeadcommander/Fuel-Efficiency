/**
 * App-wide state. Components use the selectors/actions below and keep local UI
 * state in their own feature modules.
 *
 * Flow: vehicle -> style -> waypoints -> planRoutes() [server candidates ->
 * scoreRoutes() -> best route -> buildDrivePlan()]. Traffic refreshes re-run
 * planRoutes() and tell the user when the best route or plan changed.
 */
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { api } from '../api/client';
import type { PlanComputeInput, PlanComputeResult } from '../engine/planWorker/compute';
import { carKey, tuneVehicle } from '../engine/vehicleData/tuning';
import { buildVehicleProfile } from '../engine/vehicleProfile';
import { DEFAULT_STYLE, levelForExhilaration, thrillLevel, withExhilaration } from '../shared/style';
import { haversineM } from '../shared/geo';
import { finite } from '../shared/math';
import { DEFAULT_PRICES } from '../shared/priceDefaults';
import { DEFAULT_SIGNAL_SETTINGS, sanitizeSignalSettings } from '../shared/signals';
import { CONTROLS_WARNINGS } from '../shared/trafficWarnings';
import { vehicleForRequest } from '../shared/vehicleRequest';
import { useOwnerData } from './ownerData';
import { loadDrivePlanView } from '../lazyScreens';
import { morphSoon } from '../shell/morph';
import { connection, isChunkLoadError, prefetchDisallowed, whenOnline } from '../lazyImport';

type PlanEngine = typeof import('./planEngine');
let planEngine: PlanEngine | undefined;
let planEnginePromise: Promise<PlanEngine> | undefined;

/** Loads the routing/scoring/cues/US-boundary engine chunk on demand (cached after first success; retries after failure). */
export function loadPlanEngine(): Promise<PlanEngine> {
  if (planEngine) return Promise.resolve(planEngine);
  return (planEnginePromise ??= import('./planEngine').then(
    (m) => {
      planEngine = m;
      // Its worker is a second download: on a very slow connection the first plans are made without it.
      if (!prefetchDisallowed()) m.warmPlanWorker();
      return m;
    },
    (err) => {
      planEnginePromise = undefined;
      throw err;
    },
  ));
}
import type {
  DrivePlan,
  DrivingStyle,
  LatLng,
  Prices,
  RouteCandidate,
  RouteFlavor,
  RouteRequest,
  RouteResponse,
  ScoredRoute,
  SignalSettings,
  SpiritedDrive,
  VehicleProfile,
  Waypoint,
} from '../shared/types';

/** The four trip-planning steps, plus 'drives' (the Spirited drives finder, reachable from the stepper). */
export type Step = 'vehicle' | 'style' | 'route' | 'plan' | 'drives';

export type LocationStatus = 'unknown' | 'locating' | 'in-us' | 'outside-us' | 'denied' | 'unavailable';

export interface RoutesState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  response?: RouteResponse;
  /** Sorted best-first for the current style. */
  scored: ScoredRoute[];
  selectedRouteId?: string;
  /** True once the user picked a route by hand; refreshes then keep it when possible. */
  userSelected: boolean;
  error?: string;
  /** A background traffic refresh failed; the last good plan stays on screen. */
  refreshError?: string;
  /** planInputsKey() of the inputs this response was planned for (detects edits after planning). */
  inputsKey?: string;
  lastFetchedAt?: string;
  /** Style fields the current response was requested with (decides whether a style change needs a new request). */
  fetchedFor?: RequestSignature;
  /** True while routes are still arriving: the response holds the candidates streamed so far (provisional). */
  streaming?: boolean;
  /** The response lacks routes that had not arrived when loading stopped or began again: never cached as an answer. */
  partial?: boolean;
}

/** The parts of a style that change which candidates the server fetches from TomTom. */
export interface RequestSignature {
  avoidHighways: boolean;
  avoidTolls: boolean;
  thrill: 'off' | 'normal' | 'high';
}

export interface TrafficNotice {
  at: string;
  message: string;
  kind: 'route-changed' | 'delay-changed' | 'info';
}

const PLAN_SETTINGS = ['vehicle', 'style', 'prices', 'signals', 'departAt'] as const;

/** The last change to the trip's points that can be taken back, and what it changed. */
export interface TripUndo {
  /** What happened, for the user: "Stop 2 removed." */
  note: string;
  /** Where the user did it. */
  from: 'list' | 'map';
  waypoints: Waypoint[];
  /** The plan that went with a point taken away, and the settings it was made for. */
  dropped?: Pick<AppState, 'plan' | 'routes' | (typeof PLAN_SETTINGS)[number]>;
}

export interface AppState {
  step: Step;
  vehicle?: VehicleProfile;
  style: DrivingStyle;
  prices: Prices;
  /** How often traffic lights are red (user input); drives the MPG/time model. */
  signals: SignalSettings;
  waypoints: Waypoint[];
  /** Exact user-supplied path (GPX import). When set, routing follows it. */
  fixedPath?: LatLng[];
  /** ISO time; undefined = leave now. */
  departAt?: string;
  /** IANA zone at the route start; "Depart at" is entered and shown in it. Undefined = device zone. */
  departTimeZone?: string;
  location: { status: LocationStatus; position?: LatLng };
  routes: RoutesState;
  plan?: DrivePlan;
  trafficAutoRefresh: boolean;
  trafficNotice?: TrafficNotice;

  setStep: (step: Step) => void;
  setVehicle: (vehicle: VehicleProfile | undefined) => void;
  setStyle: (style: DrivingStyle) => void;
  setExhilaration: (exhilaration: number) => void;
  setStylePreferences: (prefs: Partial<DrivingStyle['preferences']>) => void;
  setPrices: (prices: Partial<Prices>) => void;
  /** Change the default red-light chances (0..1) and/or the average red-light wait (s). */
  setSignalChances: (chances: Partial<Pick<SignalSettings, 'redChance' | 'pedestrianRedChance' | 'redWaitS' | 'smartDefaults'>>) => void;
  /** Set one light's red chance (0..1) by signalKey(); `undefined` removes the override. */
  setSignalOverride: (key: string, redChance: number | undefined) => void;
  /** Set one light's red wait (s) by signalKey(); `undefined` removes the override. */
  setSignalWaitOverride: (key: string, waitS: number | undefined) => void;
  /** Clears both per-light red-chance and red-wait overrides. */
  clearSignalOverrides: () => void;
  /** Ask again now for stop signs and lights the plan on screen is missing. */
  retryControls: () => void;
  tripUndo?: TripUndo;

  /** `undo`: offer to take this change back. Any other change of the points ends the offer (a better label doesn't). */
  setWaypoints: (waypoints: Waypoint[], undo?: Pick<TripUndo, 'note' | 'from'>) => void;
  /** Takes back the change in `tripUndo`, together with the plan it cleared if nothing else changed since. */
  undoTrip: () => void;
  setFixedPath: (path: LatLng[] | undefined) => void;
  setDepartAt: (iso: string | undefined) => void;
  setDepartTimeZone: (timeZone: string | undefined) => void;
  setLocation: (location: AppState['location']) => void;
  setTrafficAutoRefresh: (on: boolean) => void;
  dismissTrafficNotice: () => void;
  /** Fetch candidates, score them for the current style, build the plan. */
  /** `fresh` bypasses the server's short-lived cache; `flavors` fetches only a subset (e.g. ['thrilling']). */
  planRoutes: (opts?: { isRefresh?: boolean; silent?: boolean; fresh?: boolean; flavors?: RouteFlavor[] }) => Promise<void>;
  /** Abort an in-flight plan (user pressed Cancel). */
  cancelPlanning: () => void;
  /**
   * Re-score and re-plan locally (no network), e.g. after a style change.
   * `keepSelection` keeps the route on screen even if another now scores higher (per-light edits).
   */
  restyle: (opts?: { keepSelection?: boolean }) => void;
  selectRoute: (routeId: string) => void;
  /**
   * Plans a route in the background so that selectRoute shows it at once. Resolves with the route's id (a refresh may
   * have replaced it meanwhile). Undefined when there is nothing to wait for.
   */
  preparePick: (routeId: string) => Promise<string | undefined> | undefined;
  /**
   * Load a discovered spirited drive as the trip (its exact path, start = end), switch to the route step and plan it.
   * Success moves on to the plan step and resolves true. Failure, Cancel or a newer plan resolve false; the route
   * step then shows the error or the newer plan.
   */
  planDrive: (drive: SpiritedDrive) => Promise<boolean>;
  /**
   * Warms a spirited drive's stop signs, lights and elevation (phase 2) while the user looks at it, so "Plan this
   * drive" opens a complete plan. Best-effort and speculative: one at a time (the latest drive waits its turn), only on
   * the Spirited drives step, skipped on Save-Data or 2G, in a hidden tab, and when the drive's enrichment is cached or
   * already loading.
   */
  prefetchDriveEnrichment: (drive: SpiritedDrive) => void;
}

/** Most path points sent for a planned spirited drive (the server accepts 20,000; fewer keeps requests small). */
export const MAX_DRIVE_PATH_POINTS = 3_000;

/** Evenly thins a path to at most `max` points, always keeping the first and last. */
export function thinPath(path: readonly LatLng[], max = MAX_DRIVE_PATH_POINTS): LatLng[] {
  const pts = path.map(({ lat, lng }) => ({ lat, lng }));
  if (pts.length <= max || max < 2) return pts;
  const out: LatLng[] = [];
  const step = (pts.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(pts[Math.round(i * step)]);
  return out;
}

export { DEFAULT_PRICES };

let inflight: AbortController | undefined;
let inflightSig: RequestSignature | undefined;

/** planInputsKey() fingerprints of fixed paths (declared before create(): persist hydrates synchronously). */
const fixedPathKeys = new WeakMap<readonly LatLng[], string>();

/** Short-lived browser-local session cache (same user only, compliant with TomTom §11.4). */
const SESSION_CACHE_TTL_MS = 60_000;
const SESSION_CACHE_MAX = 12;
const sessionRouteCache = new Map<string, { response: RouteResponse; expires: number; fetchedFor: RequestSignature }>();

/** Test hook: clear browser-local session route cache between isolated test cases. */
export function clearSessionRouteCache(): void {
  sessionRouteCache.clear();
}


function sessionCacheKey(inputsKey: string, sig: RequestSignature, vehicleId: string): string {
  return `${inputsKey}|${sig.avoidHighways ? 1 : 0}|${sig.avoidTolls ? 1 : 0}|${sig.thrill}|${vehicleId}`;
}

function getSessionCached(key: string): { response: RouteResponse; fetchedFor: RequestSignature } | undefined {
  const hit = sessionRouteCache.get(key);
  if (!hit) return undefined;
  if (hit.expires < Date.now()) {
    sessionRouteCache.delete(key);
    return undefined;
  }
  return { response: hit.response, fetchedFor: hit.fetchedFor };
}

function setSessionCached(key: string, response: RouteResponse, fetchedFor: RequestSignature, ttlMs = SESSION_CACHE_TTL_MS): void {
  sessionRouteCache.delete(key);
  sessionRouteCache.set(key, { response, expires: Date.now() + ttlMs, fetchedFor });
  while (sessionRouteCache.size > SESSION_CACHE_MAX) {
    const oldest = sessionRouteCache.keys().next().value;
    if (oldest === undefined) break;
    sessionRouteCache.delete(oldest);
  }
}

/** True when only the thrill level upgraded (avoid flags unchanged), so only 'thrilling' needs fetching. */
function onlyThrillUpgraded(fetchedFor: RequestSignature, style: DrivingStyle, fixedPath: boolean): boolean {
  const now = requestSignature(style);
  return (
    !fixedPath &&
    now.avoidHighways === fetchedFor.avoidHighways &&
    now.avoidTolls === fetchedFor.avoidTolls &&
    now.thrill !== fetchedFor.thrill &&
    now.thrill !== 'off'
  );
}

// ---------------------------------------------------------------------------
// Phase-2 enrichment (elevation, stop signs/lights, signal estimates), reused by route geometry.
// A refresh or a revisit that returns the same road geometry gets its enrichment back instantly instead of waiting
// on Overpass/elevation again; only new geometry is sent to /api/routes/enrich.
// ---------------------------------------------------------------------------

type Enrichment = Pick<RouteCandidate, 'points' | 'maneuvers' | 'trafficControls' | 'trafficControlsUnknownSpans'> & {
  warnings: string[];
};
const ENRICH_TTL_MS = 20 * 60_000;
/** Without all its stop signs and lights an answer is kept only briefly, so the next plan or refresh asks again. */
const ENRICH_INCOMPLETE_TTL_MS = 60_000;
const ENRICH_MAX = 24;
const enrichCache = new Map<string, { value: Enrichment; expires: number }>();
const enrichPending = new Map<string, Promise<void>>();
/** In-flight enrichment requests and the trip (planInputsKey) each one was made for. */
const enrichControllers = new Map<AbortController, { inputsKey: string; keys: string[]; done?: Promise<void> }>();
/** Which geometries (geometryKey) are being enriched, for the UI. Its own store, so trip subscribers don't run for it. */
export const useEnrichmentStatus = create<{ pending: ReadonlySet<string> }>(() => ({ pending: new Set() }));
const publishEnrichPending = () => useEnrichmentStatus.setState({ pending: new Set(enrichPending.keys()) });
/** Candidate objects that already carry enrichment: which one (avoids re-merging it) and the key it is cached under. */
const enrichedObjects = new WeakMap<RouteCandidate, { key: string; value: Enrichment }>();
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

function getEnrichment(key: string): Enrichment | undefined {
  if (!key) return undefined;
  const hit = enrichCache.get(key);
  if (!hit) return undefined;
  if (hit.expires < Date.now()) {
    enrichCache.delete(key);
    return undefined;
  }
  return hit.value;
}

function putEnrichment(key: string, value: Enrichment): void {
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

const unknownLengthM = (e: Pick<RouteCandidate, 'trafficControls' | 'trafficControlsUnknownSpans'>) =>
  e.trafficControls === undefined ? Infinity : (e.trafficControlsUnknownSpans ?? []).reduce((sum, s) => sum + (s.endM - s.startM), 0);

/** Waits before asking again for stop signs and lights that could not be loaded. */
const CONTROLS_RETRY_MS = [15_000, 45_000, 120_000] as const;
let controlsRetry: { timer: ReturnType<typeof setTimeout>; inputsKey: string } | undefined;
function cancelControlsRetry(): void {
  if (controlsRetry) clearTimeout(controlsRetry.timer);
  controlsRetry = undefined;
}
function hasControlsRetryFor(inputsKey: string): boolean {
  return controlsRetry?.inputsKey === inputsKey;
}
function scheduleControlsRetry(inputsKey: string, waitMs: number, run: () => void): void {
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
function withCachedEnrichment(c: RouteCandidate, departAt: string | undefined): RouteCandidate {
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

function needsEnrichment(c: RouteCandidate, departAt: string | undefined): boolean {
  if (enrichedObjects.has(c) || getEnrichment(enrichmentKey(c, departAt))) return false;
  return c.trafficControls === undefined || !c.points.some((p) => p.elevationM !== undefined);
}

/** Aborts enrichment requests made for other trips (requests for `keepInputsKey` keep running). */
function abortEnrichment(keepInputsKey?: string): void {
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

function clearDriveEnrichQueue(): void {
  driveEnrichQueued = undefined;
}

function enqueueDriveEnrichIfBusy(drive: SpiritedDrive): boolean {
  if (!driveEnrichBusy) return false;
  driveEnrichQueued = drive;
  return true;
}

function trackDriveEnrich(done: Promise<void>, runNext: (drive: SpiritedDrive) => void): void {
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

/**
 * The trip a spirited drive plans as. planDrive and prefetchDriveEnrichment both build it here, so a prefetch is made
 * for exactly the geometry and trip key the plan will use (and is joined, never aborted, by it).
 */
function driveTrip(drive: SpiritedDrive): { path: LatLng[]; waypoints: Waypoint[]; candidate: RouteCandidate } | undefined {
  const path = thinPath(drive.route.points);
  if (path.length < 2) return undefined;
  const start = path[0];
  const end = path[path.length - 1];
  return {
    path,
    waypoints: [
      { id: `drive-start-${drive.id}`, label: `${drive.name} (start)`, kind: 'start', lat: start.lat, lng: start.lng },
      { id: `drive-end-${drive.id}`, label: `${drive.name} (finish)`, kind: 'end', lat: end.lat, lng: end.lng },
    ],
    candidate: {
      ...drive.route,
      id: drive.route.id || `drive-${drive.id}`,
      flavor: 'fixed',
      label: drive.name || drive.route.label,
    },
  };
}

// ---------------------------------------------------------------------------
// Route acquisition jobs: speculative prefetch while the user fills in the trip, and streamed candidates.
// ---------------------------------------------------------------------------

interface RouteJob {
  key: string;
  controller: AbortController;
  /** Provisional candidates streamed so far, each delivered the moment its provider call settled. */
  streamed: RouteCandidate[];
  listeners: Set<(c: RouteCandidate) => void>;
  promise: Promise<RouteResponse>;
  failed: boolean;
  /** A real planRoutes() call took this job over (it is no longer a disposable prefetch). */
  adopted: boolean;
}

/** Latest restyle() request; older worker answers are dropped. */
let restyleToken = 0;
/** Latest planDrive() call; an older one still waiting for the engine gives way. */
let planDriveToken = 0;

const PREFETCH_DEBOUNCE_MS = 350;
/** Prefetched answers may wait a little longer than the 60 s revisit cache before the user presses Plan. */
const PREFETCH_CACHE_TTL_MS = 3 * 60_000;
let prefetchJob: RouteJob | undefined;
let prefetchTimer: ReturnType<typeof setTimeout> | undefined;
let prefetchEnabled = import.meta.env?.MODE !== 'test';

/**
 * Speculative prefetch: routes while the trip is filled in, and a looked-at spirited drive's enrichment (on by default
 * in the app, off under tests unless a test turns it on).
 */
export function setRoutePrefetchEnabled(on: boolean): void {
  prefetchEnabled = on;
  if (!on) cancelRoutePrefetch();
}

function cancelRoutePrefetch(): void {
  if (prefetchTimer !== undefined) clearTimeout(prefetchTimer);
  prefetchTimer = undefined;
  if (prefetchJob && !prefetchJob.adopted) prefetchJob.controller.abort();
  prefetchJob = undefined;
}

function startRouteJob(
  key: string,
  body: RouteRequest,
  opts: { fresh?: boolean; enrichNone: boolean; stream: boolean },
): RouteJob {
  const controller = new AbortController();
  const job = { key, controller, streamed: [], listeners: new Set(), failed: false, adopted: false } as unknown as RouteJob;
  const onCandidate = (c: RouteCandidate) => {
    if (controller.signal.aborted) return;
    job.streamed.push(c);
    for (const l of job.listeners) l(c);
  };
  job.promise = api.routes(body, controller.signal, {
    fresh: opts.fresh,
    ...(opts.enrichNone ? { enrich: 'none' as const } : {}),
    ...(opts.stream ? { onCandidate } : {}),
  });
  job.promise.catch(() => {
    job.failed = true;
  });
  return job;
}

/** The points that are filled in; an empty field is a waypoint without a place. */
const usablePoints = (list: readonly Waypoint[]) => list.filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lng));

const samePoint = (a: Waypoint, b: Waypoint) => a.id === b.id && Object.is(a.lat, b.lat) && Object.is(a.lng, b.lng);
const samePoints = (a: readonly Waypoint[], b: readonly Waypoint[]) => a.length === b.length && a.every((w, i) => samePoint(w, b[i]!));

/** Fast synchronous trip validation (everything except the US polygon check, which lives in the lazy engine). */
function tripBasicProblem(s: Pick<AppState, 'vehicle' | 'waypoints' | 'fixedPath'>): string | undefined {
  if (!s.vehicle) return 'Pick your car first.';
  const usable = usablePoints(s.waypoints);
  const fixed = s.fixedPath && s.fixedPath.length >= 2;
  if (usable.length < 2 && !fixed) return 'Add a start and a destination.';
  if (!fixed && usable.length >= 2 && usable.every((p) => haversineM(p, usable[0]) < 30)) {
    return 'The start and destination are the same place. Pick a different destination.';
  }
  return undefined;
}

/** Full trip validation including the US polygon check. */
function tripProblem(
  s: Pick<AppState, 'vehicle' | 'waypoints' | 'fixedPath'>,
  isInUs: (p: LatLng) => boolean,
): string | undefined {
  const basic = tripBasicProblem(s);
  if (basic) return basic;
  const usable = usablePoints(s.waypoints);
  if ([...usable, ...(s.fixedPath ?? [])].some((p) => !isInUs(p))) {
    return 'Route planning only works inside the United States. Move every stop onto US roads.';
  }
  return undefined;
}

function routeRequestBody(s: AppState, vehicle: VehicleProfile, flavors?: RouteFlavor[]): RouteRequest {
  const usable = usablePoints(s.waypoints);
  const fp = s.fixedPath;
  const waypoints = usable.length >= 2 ? usable.map(({ lat, lng }) => ({ lat, lng })) : [fp![0], fp![fp!.length - 1]];
  return {
    waypoints,
    departAt: s.departAt,
    vehicle: vehicleForRequest(vehicle),
    style: s.style,
    fixedPath: s.fixedPath,
    ...(flavors ? { flavors } : {}),
  };
}

/** How long a new style's own routes may take before the best of the ones already here is shown. */
const STYLE_ROUTES_WAIT_MS = 1500;

/** Ends that wait now; set only while a plan waits for its style's routes. */
let settleStyle: (() => void) | undefined;

/** Identity that survives refetches (provider route ids change every call). */
const roadOf = (r: RouteCandidate) => `${r.flavor}|${r.label}`;
const routeKey = (s: ScoredRoute | undefined) => (s ? roadOf(s.route) : '');

const SHAPE_POINTS = 9;
/** Points at even distances along a route: enough to know its road again among other routes. */
function shapeOf(r: Pick<RouteCandidate, 'points' | 'lengthM'>): LatLng[] {
  const out: LatLng[] = [];
  let i = 0;
  for (let k = 0; k < SHAPE_POINTS && r.points.length; k++) {
    const at = (r.lengthM * k) / (SHAPE_POINTS - 1);
    while (i < r.points.length - 1 && r.points[i]!.distanceM < at) i++;
    out.push({ lat: r.points[i]!.lat, lng: r.points[i]!.lng });
  }
  return out;
}
/** The route that follows this road, give or take a side street (the server drops near copies when all have arrived). */
function onShape(candidates: readonly RouteCandidate[], shape: readonly LatLng[]): RouteCandidate | undefined {
  let closest: RouteCandidate | undefined;
  let least = Infinity;
  for (const c of candidates) {
    const other = shapeOf(c);
    if (other.length !== shape.length) continue;
    const off = Math.max(...other.map((p, i) => haversineM(p, shape[i]!)));
    if (off < Math.max(150, c.lengthM * 0.01) && off < least) [closest, least] = [c, off];
  }
  return closest;
}
/** The same road in a later answer. `sameIds`: of the same request, so its routes keep their ids. */
const findRoad = (candidates: readonly RouteCandidate[], r: RouteCandidate, sameIds: boolean) =>
  (sameIds ? candidates.find((c) => c.id === r.id) : undefined) ?? candidates.find((c) => roadOf(c) === roadOf(r)) ?? onShape(candidates, shapeOf(r));

/** The road that was on screen before the page was reloaded: its trip's plan opens on it again. */
let wantedRoad: { inputsKey: string; shape: LatLng[]; picked: boolean } | undefined;

const sameInput = (a: PlanComputeInput, b: PlanComputeInput) =>
  a.vehicle === b.vehicle &&
  a.style === b.style &&
  a.prices === b.prices &&
  a.signals === b.signals &&
  a.preferRouteId === b.preferRouteId &&
  a.candidates.length === b.candidates.length &&
  a.candidates.every((c, i) => c === b.candidates[i]);

/**
 * Scores routes and plans one of them: in the Web Worker once that has loaded, so the page stays smooth, else at once
 * (`done` has then run when this returns undefined). `make` says what to plan from the state of the moment, or nothing
 * when the answer is no longer wanted; if that changed while the worker was busy, it is planned again.
 */
function planOff(
  engine: PlanEngine,
  make: () => PlanComputeInput | undefined,
  done: (r: PlanComputeResult, input: PlanComputeInput) => void,
): Promise<void> | undefined {
  const input = make();
  if (!input) return undefined;
  if (!engine.planWorkerReady()) {
    // For the next one, also after a worker that failed (nothing happens while one is loading).
    if (!prefetchDisallowed()) engine.warmPlanWorker();
    done(engine.computePlanSync(input), input);
    return undefined;
  }
  return engine.computePlan(input).then((r) => {
    const now = make();
    if (!now) return undefined;
    return sameInput(now, input) ? done(r, input) : planOff(engine, make, done);
  });
}

/** The plan of a route about to be picked (preparePick), for selectRoute to show if nothing changed since. */
let preparedPick: { input: PlanComputeInput; plan: DrivePlan | undefined } | undefined;

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => {
      /** Goes from the start screen to the plan that just arrived, if the user is still waiting there. */
      let opening: object | undefined;
      const openPlan = () => {
        // The step changes a moment later: another route streamed in before that must not restart the animation.
        if (opening || get().step !== 'route') return;
        const mine = (opening = {});
        /** Cancelled, or the user went somewhere else meanwhile. */
        const dropped = () => {
          if (opening !== mine) return true;
          if (get().step === 'route') return false;
          opening = undefined;
          return true;
        };
        const open = () => {
          if (dropped()) return;
          opening = undefined;
          set({ step: 'plan' });
        };
        morphSoon(loadDrivePlanView, open, 'screen', { dropped });
      };

      /**
       * The route on screen. It stays there while others arrive or its stop signs, lights and traffic change what is best:
       * the plan offers the better one (BetterRoute.tsx) and never swaps itself. Not while the plan is still opening.
       */
      const held = (): RouteCandidate | undefined => {
        const { selectedRouteId, scored, userSelected } = get().routes;
        return opening && !userSelected ? undefined : scored.find((x) => x.route.id === selectedRouteId)?.route;
      };

      /** What to plan with the car (or `vehicle`), style, prices and lights of this moment. */
      const withSettings = (candidates: RouteCandidate[], vehicle: VehicleProfile, preferRouteId?: string): PlanComputeInput => {
        const s = get();
        return { candidates, vehicle: s.vehicle ?? vehicle, style: s.style, prices: s.prices, signals: s.signals, preferRouteId };
      };

      /**
       * Re-applies cached enrichment to the routes on screen and re-scores when anything changed. The route on screen
       * stays (see `held`).
       */
      const applyEnrichmentToState = (): Promise<void> | undefined => {
        if (!planEngine) return undefined;
        const make = () => {
          const cur = get();
          const resp = cur.routes.response;
          if (!resp || !cur.vehicle) return undefined;
          const candidates = resp.candidates.map((c) => withCachedEnrichment(c, cur.departAt));
          if (candidates.every((c, i) => c === resp.candidates[i])) return undefined;
          const shown = held();
          const keep = shown && findRoad(candidates, shown, true);
          return withSettings(candidates, cur.vehicle, keep?.id);
        };
        return planOff(planEngine, make, ({ scored, selectedRouteId, plan }, { candidates }) => {
          const cur = get();
          const resp = cur.routes.response!;
          const warnings = new Set(resp.warnings);
          resp.candidates.forEach((c, i) => {
            if (candidates[i] !== c) for (const w of getEnrichment(enrichmentKey(c, cur.departAt))?.warnings ?? []) warnings.add(w);
          });
          if (!candidates.some(controlsMissing)) for (const w of CONTROLS_WARNINGS) warnings.delete(w);
          const response: RouteResponse = { ...resp, candidates, warnings: [...warnings] };
          const fetchedFor = cur.routes.fetchedFor;
          if (!cur.routes.partial && fetchedFor && cur.routes.inputsKey && !candidates.some((c) => needsEnrichment(c, cur.departAt))) {
            setSessionCached(sessionCacheKey(cur.routes.inputsKey, fetchedFor, cur.vehicle!.id), response, fetchedFor);
          }
          set({ routes: { ...cur.routes, response, scored, selectedRouteId }, plan: plan ?? cur.plan });
        });
      };

      /** Phase 2 for `targets` (skipping geometry that is cached or already being enriched); best-effort. Resolves when settled. */
      const requestEnrichment = (
        targets: RouteCandidate[],
        departAt: string | undefined,
        inputsKey: string,
        /** Which retry for missing stop signs and lights this is (0: the first request). */
        retry = 0,
      ): Promise<void> | undefined => {
        if (typeof api.enrichRoutes !== 'function') return undefined;
        const todo = targets.filter((c) => {
          const k = enrichmentKey(c, departAt);
          return k && (retry ? controlsMissing(c) : needsEnrichment(c, departAt)) && !enrichPending.has(k);
        });
        if (!todo.length) return undefined;
        const keys = todo.map((c) => enrichmentKey(c, departAt));
        const ac = new AbortController();
        const req: { inputsKey: string; keys: string[]; done?: Promise<void> } = { inputsKey, keys };
        enrichControllers.set(ac, req);
        let call: ReturnType<typeof api.enrichRoutes>;
        try {
          call = api.enrichRoutes({ candidates: todo, departAt }, ac.signal);
        } catch (err) {
          // A synchronous throw still has to settle, so the controller and pending keys are freed below.
          call = Promise.reject(err);
        }
        const done = call
          .then(async (enriched) => {
            if (ac.signal.aborted) return;
            const byId = new Map(enriched.candidates.map((c) => [c.id, c]));
            todo.forEach((c, i) => {
              const e = byId.get(c.id);
              if (!e) return;
              // A retry only replaces what we have when it found more.
              const have = retry ? enrichedObjects.get(c)?.value ?? getEnrichment(keys[i]) : undefined;
              if (have && unknownLengthM(e) >= unknownLengthM(have)) return;
              putEnrichment(keys[i], {
                points: e.points,
                maneuvers: e.maneuvers,
                trafficControls: e.trafficControls,
                trafficControlsUnknownSpans: e.trafficControlsUnknownSpans,
                warnings: enriched.warnings,
              });
            });
            const applied = applyEnrichmentToState();
            if (applied) await applied;
            if (enriched.candidates.some(controlsMissing)) retryControlsLater(inputsKey, retry);
          })
          .catch(() => {
            // Phase 2 is best-effort: the phase-1 plan stays usable on screen.
            if (!ac.signal.aborted) retryControlsLater(inputsKey, retry);
          })
          .finally(() => {
            enrichControllers.delete(ac);
            for (const k of keys) if (enrichPending.get(k) === done) enrichPending.delete(k);
            publishEnrichPending();
          });
        req.done = done;
        for (const k of keys) enrichPending.set(k, done);
        publishEnrichPending();
        return done;
      };

      /** Missing stop signs and lights are asked for again a few times while their plan is on screen. */
      const retryControlsLater = (inputsKey: string, tried: number) => {
        const wait = CONTROLS_RETRY_MS[tried];
        // One timer per trip: the routes are asked for together, whichever request noticed first.
        if (wait === undefined || hasControlsRetryFor(inputsKey)) return;
        scheduleControlsRetry(inputsKey, wait, () => {
          const s = get();
          if (s.step !== 'plan' || s.routes.inputsKey !== inputsKey || !s.routes.response) return;
          requestEnrichment(s.routes.response.candidates, s.departAt, inputsKey, tried + 1);
        });
      };

      /** Enrich what still needs it, the selected route on its own first so its lights and hills land soonest. */
      const enrichSelectedFirst = (candidates: RouteCandidate[], selectedId: string | undefined, departAt: string | undefined, inputsKey: string) => {
        const need = candidates.filter((c) => needsEnrichment(c, departAt));
        const first = need.find((c) => c.id === selectedId);
        if (first && need.length > 1) {
          requestEnrichment([first], departAt, inputsKey);
          requestEnrichment(need.filter((c) => c !== first), departAt, inputsKey);
        } else requestEnrichment(need, departAt, inputsKey);
      };

      /** Speculative fetch as soon as the trip is complete, so pressing Plan joins it (or hits the cache) instantly. */
      const runRoutePrefetch = () => {
        prefetchTimer = undefined;
        if (connection()?.saveData) return;
        const s0 = get();
        if (!prefetchEnabled || !s0.vehicle || (s0.step !== 'route' && s0.step !== 'plan') || tripBasicProblem(s0) || inflight) return;
        const start = (engine: PlanEngine) => {
          const s = get();
          if (!prefetchEnabled || !s.vehicle || (s.step !== 'route' && s.step !== 'plan') || tripProblem(s, engine.isInUnitedStates) || inflight) return;
          const inputsKey = planInputsKey(s);
          const sig = requestSignature(s.style);
          const fixed = Boolean(s.fixedPath?.length);
          if (s.routes.response && s.routes.inputsKey === inputsKey && s.routes.fetchedFor && !needsRefetch(s.routes.fetchedFor, s.style, fixed)) return;
          const key = sessionCacheKey(inputsKey, sig, s.vehicle.id);
          if (getSessionCached(key)) return;
          if (prefetchJob && prefetchJob.key === key && !prefetchJob.failed) return;
          if (prefetchJob && !prefetchJob.adopted) prefetchJob.controller.abort();
          const departAt = s.departAt;
          const job = startRouteJob(key, routeRequestBody(s, s.vehicle), {
            enrichNone: typeof api.enrichRoutes === 'function',
            stream: true,
          });
          prefetchJob = job;
          job.promise.then(
            (response) => {
              // Adopted by planRoutes: it caches the answer and enriches the selected route first itself.
              if (job.controller.signal.aborted || job.adopted) return;
              setSessionCached(key, response, sig, PREFETCH_CACHE_TTL_MS);
              // Warm phase 2 as well (stop signs/lights, hills): it lands in the geometry cache for the plan. Not on a
              // very slow link: for every route it would hold up the plan's screen.
              if (!prefetchDisallowed()) requestEnrichment(response.candidates, departAt, inputsKey);
            },
            () => undefined,
          );
        };
        if (planEngine) start(planEngine);
        // The engine import waits for a connection: a failed chunk can't be retried in this page (see lazyImport.ts).
        // start() re-checks the trip, so one that changed meanwhile is not fetched.
        else void whenOnline().then(loadPlanEngine).then(start, () => undefined);
      };

      const scheduleRoutePrefetch = () => {
        if (!prefetchEnabled) return;
        if (prefetchTimer !== undefined) clearTimeout(prefetchTimer);
        prefetchTimer = setTimeout(runRoutePrefetch, PREFETCH_DEBOUNCE_MS);
      };

      return {
      step: 'route',
      style: DEFAULT_STYLE,
      prices: DEFAULT_PRICES,
      signals: DEFAULT_SIGNAL_SETTINGS,
      waypoints: [],
      location: { status: 'unknown' },
      routes: { status: 'idle', scored: [], userSelected: false },
      trafficAutoRefresh: true,

      setStep: (step) => {
        opening = undefined; // a plan about to open must not take the user away from here
        set(step === get().step ? { step } : { step, tripUndo: undefined });
        // Warm the engine (once there is a connection: a failed chunk can't be retried in this page, see lazyImport.ts).
        if ((step === 'route' || step === 'drives') && !prefetchDisallowed()) void whenOnline().then(loadPlanEngine).catch(() => undefined);
        if (step === 'route') scheduleRoutePrefetch();
        // Style changes made off the plan step skip the silent re-fetch (see setStyle); catch up when the user
        // comes back to a current plan that was fetched for other avoid/thrill settings.
        const s = get();
        const fetchedFor = inflight ? inflightSig : s.routes.fetchedFor;
        if (step !== 'plan' || !s.routes.response || !fetchedFor || isPlanStale(s)) return;
        const fixed = Boolean(s.fixedPath?.length);
        // (Or routes were still on their way when the last request ended.)
        if (needsRefetch(fetchedFor, s.style, fixed) || (s.routes.partial && !inflight)) {
          const flavors = onlyThrillUpgraded(fetchedFor, s.style, fixed) ? (['thrilling'] as RouteFlavor[]) : undefined;
          void get().planRoutes({ isRefresh: true, silent: true, flavors });
        }
      },
      setVehicle: (vehicle) => {
        set({ vehicle: vehicle && withOwnerData(vehicle) });
        get().restyle();
        scheduleRoutePrefetch();
      },
      setStyle: (style) => {
        const baseline = (inflight ? inflightSig : get().routes.fetchedFor) ?? requestSignature(get().style);
        set({ style: withExhilaration(style, style.exhilaration) });
        // Avoid-highways/tolls and the "thrilling" level change which candidates the server returns.
        // Only re-fetch once a response exists so an initial in-flight plan finishes and scores with the latest style.
        // Also only while the user is looking at a current plan: off the plan step, or after the trip was edited
        // (stale), a silent re-fetch would spend routing/TomTom calls on a plan nobody sees; the next explicit
        // "Plan" fetches with the new style anyway.
        const fixed = Boolean(get().fixedPath?.length);
        const s = get();
        const refetch = Boolean(s.routes.response) && s.step === 'plan' && !isPlanStale(s) && needsRefetch(baseline, s.style, fixed);
        if (!refetch) return s.restyle();
        // Better routes for this style are on their way: the plan on screen waits for them, so that its road and time
        // change once and not twice.
        const flavors = onlyThrillUpgraded(baseline, s.style, fixed) ? (['thrilling'] as RouteFlavor[]) : undefined;
        const asked = s.style;
        const settle = () => {
          clearTimeout(slow);
          if (settleStyle !== settle) return;
          settleStyle = undefined;
          if (get().style === asked) get().restyle();
        };
        // A slow (or failed) answer doesn't hold back the best of the routes already here.
        const slow = setTimeout(settle, STYLE_ROUTES_WAIT_MS);
        settleStyle = settle;
        void s.planRoutes({ isRefresh: true, silent: true, flavors }).finally(() => {
          const { status, refreshError } = get().routes;
          // Another request took over: the timer still stands, in case that one fails.
          if (status === 'loading') return;
          if (refreshError) return settle();
          clearTimeout(slow);
          if (settleStyle === settle) settleStyle = undefined;
        });
      },
      retryControls: () => {
        const { response, inputsKey } = get().routes;
        if (!response || !inputsKey) return;
        cancelControlsRetry();
        requestEnrichment(response.candidates, get().departAt, inputsKey, 1);
      },
      setExhilaration: (x) => get().setStyle(withExhilaration(get().style, x)),
      setStylePreferences: (prefs) =>
        get().setStyle({ ...get().style, preferences: { ...get().style.preferences, ...prefs } }),
      setPrices: (prices) => {
        set({ prices: { ...get().prices, ...prices } });
        get().restyle();
      },
      setSignalChances: (chances) => {
        set({ signals: sanitizeSignalSettings({ ...get().signals, ...chances }) });
        get().restyle();
      },
      setSignalOverride: (key, redChance) => {
        const overrides = { ...get().signals.overrides };
        if (redChance === undefined) delete overrides[key];
        else overrides[key] = redChance;
        set({ signals: sanitizeSignalSettings({ ...get().signals, overrides }) });
        // Editing one light on the route you're looking at must not swap that route out from under the editor.
        get().restyle({ keepSelection: true });
      },
      setSignalWaitOverride: (key, waitS) => {
        const waitOverrides = { ...get().signals.waitOverrides };
        if (waitS === undefined) delete waitOverrides[key];
        else waitOverrides[key] = waitS;
        set({ signals: sanitizeSignalSettings({ ...get().signals, waitOverrides }) });
        get().restyle({ keepSelection: true });
      },
      clearSignalOverrides: () => {
        set({ signals: { ...get().signals, overrides: {}, waitOverrides: {} } });
        get().restyle();
      },
      // Editing the trip makes any traffic notice about the old plan meaningless.
      setWaypoints: (waypoints, undo) => {
        const s = get();
        // A point was taken away: the routes through it go with it. (A moved one keeps them until the trip is planned again.)
        const gone = Boolean(s.routes.response) && !s.fixedPath?.length && usablePoints(waypoints).length < usablePoints(s.waypoints).length;
        if (gone) s.cancelPlanning();
        // Read again: cancelling settles a request that was running.
        const dropped = gone ? get() : undefined;
        set({
          ...clearNoticeIfInputsChanged(s, { waypoints }),
          ...(undo ? { tripUndo: { ...undo, waypoints: s.waypoints, dropped } } : samePoints(waypoints, s.waypoints) ? {} : { tripUndo: undefined }),
          ...(gone ? { plan: undefined, routes: { status: 'idle' as const, scored: [], userSelected: false } } : {}),
        });
        scheduleRoutePrefetch();
      },
      undoTrip: () => {
        const s = get();
        const undo = s.tripUndo;
        if (!undo) return;
        // A point's address may have been looked up since.
        const waypoints = undo.waypoints.map((w) => {
          const now = s.waypoints.find((x) => samePoint(x, w));
          return now ? { ...w, label: now.label } : w;
        });
        const d = undo.dropped;
        const back =
          d && !s.routes.response && PLAN_SETTINGS.every((k) => d[k] === s[k]) ? { plan: d.plan, routes: d.routes } : undefined;
        if (back) s.cancelPlanning(); // a request for the shorter trip must not answer over it
        set({ ...clearNoticeIfInputsChanged(s, { waypoints }), ...back, tripUndo: undefined });
        scheduleRoutePrefetch();
        const { response, selectedRouteId, inputsKey, fetchedFor, partial } = get().routes;
        if (!back || !response || !inputsKey) return;
        // A setting changed just before the point went may not have reached the plan yet.
        get().restyle({ keepSelection: true });
        // Its stop signs, lights and hills may have arrived since, or their request ended with the plan.
        void applyEnrichmentToState()?.catch(() => undefined);
        if (typeof api.enrichRoutes === 'function') enrichSelectedFirst(response.candidates, selectedRouteId, s.departAt, inputsKey);
        // Routes for a new style, or the rest of them, were still on their way when the point went: ask again.
        if (s.step === 'plan' && !isPlanStale(get()) && (partial || (fetchedFor && needsRefetch(fetchedFor, s.style)))) {
          void get().planRoutes({ isRefresh: true, silent: true });
        }
      },
      setFixedPath: (fixedPath) => {
        set(clearNoticeIfInputsChanged(get(), { fixedPath }));
        scheduleRoutePrefetch();
      },
      setDepartAt: (departAt) => {
        set(clearNoticeIfInputsChanged(get(), { departAt }));
        scheduleRoutePrefetch();
      },
      setDepartTimeZone: (departTimeZone) => set({ departTimeZone }),
      setLocation: (location) => set({ location }),
      setTrafficAutoRefresh: (trafficAutoRefresh) => set({ trafficAutoRefresh }),
      dismissTrafficNotice: () => set({ trafficNotice: undefined }),

      planRoutes: async ({ isRefresh = false, silent = false, fresh = false, flavors: askedFlavors } = {}) => {
        /** Nothing to plan: also ends a request for the last trip, which would take the message away again. */
        const refuse = (error: string) => {
          inflight?.abort();
          inflight = undefined;
          inflightSig = undefined;
          set({ routes: { ...get().routes, status: 'error', streaming: false, error } });
        };
        if (!isRefresh) startToRelocate = undefined; // planned from: the start is the user's now
        // The changed trip is planned now, also by a refresh of the old plan.
        if (get().tripUndo && (!isRefresh || isPlanStale(get()))) set({ tripUndo: undefined });
        const state0 = get();
        const { vehicle, style } = state0;
        const basicProblem = tripBasicProblem(state0);
        if (basicProblem || !vehicle) {
          return refuse(basicProblem ?? 'Pick your car first.');
        }

        const before = get().routes;
        const inputsKey = planInputsKey(get());
        const reqSig = requestSignature(style);
        const sKey = sessionCacheKey(inputsKey, reqSig, vehicle.id);
        const canTwoPhase = typeof api.enrichRoutes === 'function';

        let engine = planEngine;
        if (!engine) {
          // Enter loading synchronously before awaiting the lazy engine so races and UI spinners match immediately.
          inflight?.abort();
          const loadGuard = new AbortController();
          inflight = loadGuard;
          inflightSig = reqSig;
          set({ routes: { ...before, status: 'loading', streaming: false, error: undefined } });
          try {
            engine = await loadPlanEngine();
          } catch (err) {
            if (loadGuard.signal.aborted || inflight !== loadGuard) return;
            inflight = undefined;
            inflightSig = undefined;
            const cur = get().routes;
            set({
              routes: {
                ...cur,
                status: 'error',
                streaming: false,
                error: 'Could not load the route planner. Check your connection and try again.',
              },
            });
            // The browser won't retry a failed chunk in this page: once the site answers again, reload (keeping
            // the trip) and plan straight away. Offline, the error stays and the next press checks again.
            if (isChunkLoadError(err)) {
              void reloadKeepingTrip({
                autoPlan: true,
                // Only if the user is still looking at this failed trip when the site answers.
                stillValid: () => {
                  const now = get();
                  return now.routes.status === 'error' && planInputsKey(now) === inputsKey && (now.step === 'route' || now.step === 'plan');
                },
              });
            }
            return;
          }
          if (loadGuard.signal.aborted || inflight !== loadGuard) return;
          if (planInputsKey(get()) !== inputsKey) {
            inflight = undefined;
            inflightSig = undefined;
            const cur = get().routes;
            if (cur.status === 'loading' || cur.streaming) {
              set({ routes: { ...cur, status: cur.response ? 'ready' : 'idle', streaming: false } });
            }
            return;
          }
          inflight = undefined;
          inflightSig = undefined;
        }

        // Re-read state after any async engine load so style/routes edits made during loading aren't stale.
        const freshState = get();
        const curBefore = freshState.routes;
        const activeVehicle = freshState.vehicle;
        const activeStyle = freshState.style;
        const activeDepartAt = freshState.departAt;
        const activeReqSig = requestSignature(activeStyle);
        const activeSKey = activeVehicle ? sessionCacheKey(inputsKey, activeReqSig, activeVehicle.id) : sKey;
        const activeSameAsCurrent =
          curBefore.inputsKey === inputsKey &&
          curBefore.fetchedFor?.avoidHighways === activeReqSig.avoidHighways &&
          curBefore.fetchedFor?.avoidTolls === activeReqSig.avoidTolls &&
          curBefore.fetchedFor?.thrill === activeReqSig.thrill;

        const problem = tripProblem(freshState, engine.isInUnitedStates);
        if (problem || !activeVehicle) {
          return refuse(problem ?? 'Pick your car first.');
        }
        // Routes are only added to a complete answer: this request ends the one that was still bringing the others.
        const flavors = curBefore.partial ? undefined : askedFlavors;

        // A new trip: work for other trips is no longer wanted (prefetches and enrichment for these inputs keep going).
        if (prefetchTimer !== undefined) clearTimeout(prefetchTimer);
        prefetchTimer = undefined;
        if (prefetchJob && prefetchJob.key !== activeSKey) cancelRoutePrefetch();
        abortEnrichment(inputsKey);

        // Browser-local session cache: recently fetched (or prefetched) inputs/style answer instantly.
        // Pressing "Plan my drive" on the already-shown route or requesting a manual/timer traffic refresh still fetches fresh data.
        if (!fresh && !flavors && !activeSameAsCurrent && (!isRefresh || silent)) {
          const cached = getSessionCached(activeSKey);
          if (cached) {
            inflight?.abort();
            inflight = undefined;
            inflightSig = undefined;
            const working = new AbortController();
            const failed = (err: unknown) =>
              set({ routes: { ...get().routes, status: 'error', streaming: false, error: err instanceof Error ? err.message : 'Could not plan the route.' } });
            const planCached = () => planOff(
              engine,
              () => {
                if (working.signal.aborted || planInputsKey(get()) !== inputsKey) return undefined;
                const candidates = cached.response.candidates.map((c) => withCachedEnrichment(c, activeDepartAt));
                const keep = !isRefresh && wantedRoad?.inputsKey === inputsKey ? onShape(candidates, wantedRoad.shape) : undefined;
                return withSettings(candidates, activeVehicle, keep?.id);
              },
              ({ scored, selectedRouteId, plan }, { candidates, preferRouteId }) => {
                const picked = preferRouteId !== undefined && Boolean(wantedRoad?.picked);
                wantedRoad = undefined;
                set({
                  routes: {
                    status: 'ready',
                    response: { ...cached.response, candidates },
                    scored,
                    selectedRouteId,
                    userSelected: picked,
                    lastFetchedAt: cached.response.fetchedAt,
                    inputsKey,
                    fetchedFor: cached.fetchedFor,
                  },
                  plan,
                  trafficNotice: isRefresh ? get().trafficNotice : undefined,
                });
                if (!isRefresh) openPlan();
                if (canTwoPhase) enrichSelectedFirst(candidates, selectedRouteId, activeDepartAt, inputsKey);
              },
            );
            let pending: Promise<void> | undefined;
            try {
              pending = planCached();
            } catch (err) {
              failed(err);
            }
            if (!pending) return;
            inflight = working;
            inflightSig = activeReqSig;
            // `streaming` was the previous request's, which ends here.
            set({ routes: { ...curBefore, status: 'loading', streaming: false, error: undefined } });
            try {
              await pending;
            } catch (err) {
              if (inflight === working) failed(err);
            } finally {
              if (inflight === working) {
                inflight = undefined;
                inflightSig = undefined;
                // The trip was edited meanwhile: this answer was dropped.
                const cur = get().routes;
                if (cur.status === 'loading') set({ routes: { ...cur, status: cur.response ? 'ready' : 'idle' } });
              }
            }
            return;
          }
        }

        inflight?.abort();
        // Join a speculative prefetch for exactly these inputs instead of starting over.
        const adoptable = !fresh && !flavors && prefetchJob && prefetchJob.key === activeSKey && !prefetchJob.failed && !prefetchJob.controller.signal.aborted;
        const job: RouteJob = adoptable
          ? prefetchJob!
          : startRouteJob(activeSKey, routeRequestBody(get(), activeVehicle, flavors), {
              fresh,
              enrichNone: canTwoPhase,
              // Stream only a brand-new plan; refreshes swap in the finished answer so the screen doesn't flicker.
              stream: !isRefresh && !flavors,
            });
        if (adoptable) {
          job.adopted = true;
          prefetchJob = undefined;
        }
        const controller = job.controller;
        inflight = controller;
        inflightSig = activeReqSig;
        const prevBest = curBefore.scored[0];
        set({ routes: { ...curBefore, status: 'loading', streaming: false, error: undefined } });

        // Progressive rendering: show (and start enriching) each route the moment it is streamed.
        const provisional: RouteCandidate[] = [];
        // After a reload the plan waits for the road that was on screen, rather than opening on another one first.
        if (wantedRoad && wantedRoad.inputsKey !== inputsKey) wantedRoad = undefined;
        const wanted = isRefresh ? undefined : wantedRoad;
        let finished = false;
        let showing = false;
        let enrichedFirst = false;
        const onStreamed = (c: RouteCandidate) => {
          if (finished || controller.signal.aborted || inflight !== controller || isRefresh || flavors) return;
          if (planInputsKey(get()) !== inputsKey) return;
          provisional.push(c);
          if (wanted && !onShape(provisional, wanted.shape)) return;
          showStreamed();
        };
        const showStreamed = (): Promise<void> | undefined => {
          // One at a time: a route that arrives while the worker is busy is planned right after, with the others.
          if (showing) return undefined;
          const pending = planOff(
            engine,
            () => {
              if (finished || controller.signal.aborted || inflight !== controller || planInputsKey(get()) !== inputsKey) return undefined;
              const cur = get().routes;
              const candidates = provisional.map((x) => withCachedEnrichment(x, activeDepartAt));
              const shown = cur.streaming && cur.inputsKey === inputsKey ? held() : undefined;
              const keep = shown ? candidates.find((x) => x.id === shown.id) : wanted && onShape(candidates, wanted.shape);
              return withSettings(candidates, activeVehicle, keep?.id);
            },
            ({ scored, selectedRouteId, plan }, { candidates, preferRouteId }) => {
              showing = false;
              const fetchedAt = new Date().toISOString();
              const before = get().routes;
              const picked = before.streaming && before.inputsKey === inputsKey ? before.userSelected : Boolean(wanted?.picked);
              set({
                routes: {
                  status: 'ready',
                  response: { candidates, fetchedAt, trafficSource: activeDepartAt ? 'tomtom-predicted' : 'tomtom-live', warnings: [] },
                  scored,
                  selectedRouteId,
                  userSelected: picked && preferRouteId !== undefined,
                  lastFetchedAt: fetchedAt,
                  inputsKey,
                  fetchedFor: activeReqSig,
                  streaming: true,
                  partial: true,
                },
                plan,
                trafficNotice: undefined,
              });
              openPlan();
              if (canTwoPhase && !enrichedFirst) {
                enrichedFirst = true;
                requestEnrichment([provisional.find((x) => x.id === selectedRouteId) ?? provisional[0]!], activeDepartAt, inputsKey);
              }
            },
          );
          if (!pending) return undefined;
          showing = true;
          // A route the engine can't plan is left to the finished answer, which reports the problem.
          return pending.catch(() => undefined).finally(() => (showing = false));
        };
        for (const c of job.streamed) onStreamed(c);
        job.listeners.add(onStreamed);

        /**
         * The user edited the trip while this request ran, so its answer belongs to another trip and is dropped.
         * Leave "loading"/streaming anyway: otherwise "Plan my drive" stays disabled and auto-refresh stays paused.
         */
        const settleSuperseded = () => {
          if (inflight !== controller) return;
          const cur = get().routes;
          if (cur.status === 'loading' || cur.streaming) {
            set({ routes: { ...cur, status: cur.response ? 'ready' : 'idle', streaming: false } });
          }
        };

        try {
          const fetched = await job.promise;
          finished = true;
          job.listeners.delete(onStreamed);
          if (controller.signal.aborted) return;
          // Ignore late responses if the user already edited the trip inputs while this request was in flight.
          if (planInputsKey(get()) !== inputsKey) return settleSuperseded();

          // When fetching only an incremental flavor (e.g. ['thrilling']), merge it with existing eco/fastest candidates.
          let response = fetched;
          const existing = get().routes.response;
          if (flavors && flavors.length > 0 && existing && get().routes.inputsKey === inputsKey) {
            const replaced = new Set(flavors);
            const fetchedIds = new Set(fetched.candidates.map((c) => c.id));
            const keptExisting = existing.candidates.filter((c) => !replaced.has(c.flavor) && !fetchedIds.has(c.id));
            const merged = [...keptExisting, ...fetched.candidates];
            response = {
              ...fetched,
              candidates: merged,
              warnings: [...new Set([...existing.warnings, ...fetched.warnings])],
            };
          }
          // Re-read everything the user may have changed while the request was in flight or being planned
          // (style slider, prices, a route they picked) so a late response never reverts it.
          const make = () => {
            if (controller.signal.aborted || planInputsKey(get()) !== inputsKey) return undefined;
            // Geometry the app already enriched (an unchanged road on refresh, a streamed route) gets it back at once.
            const candidates = response.candidates.map((c) => withCachedEnrichment(c, activeDepartAt));
            const cur = get().routes;
            // (A silent refresh follows a change of style, which asks for the best route again, or only brings the missing ones.)
            const onlyMissing = cur.partial && cur.fetchedFor && !needsRefetch(cur.fetchedFor, get().style);
            const stays = cur.streaming || (isRefresh && cur.inputsKey === inputsKey && (!silent || cur.userSelected || onlyMissing));
            const shown = stays ? held() : undefined;
            const keep = shown ? findRoad(candidates, shown, Boolean(cur.streaming)) : wanted && onShape(candidates, wanted.shape);
            return withSettings(candidates, activeVehicle, keep?.id);
          };
          const pending = planOff(engine, make, ({ scored, selectedRouteId, plan }, { candidates, preferRouteId }) => {
            const now = get();
            const enrichWarnings = new Set(response.warnings);
            response.candidates.forEach((c, i) => {
              if (candidates[i] !== c) for (const w of getEnrichment(enrichmentKey(c, activeDepartAt))?.warnings ?? []) enrichWarnings.add(w);
            });
            const shown: RouteResponse = { ...response, candidates, warnings: [...enrichWarnings] };
            const best = scored[0];
            const picked = now.routes.streaming || isRefresh ? now.routes.userSelected : Boolean(wanted?.picked);
            const keep = preferRouteId !== undefined ? scored.find((s) => s.route.id === preferRouteId) : undefined;

            // A new (non-refresh) plan starts with a clean slate.
            let trafficNotice: TrafficNotice | undefined = isRefresh ? now.trafficNotice : undefined;
            if (isRefresh && !silent && prevBest && best) {
              const at = new Date().toISOString();
              const completeness = (r: ScoredRoute['route'] | undefined) =>
                r?.trafficControls === undefined ? 'none' : (r.trafficControlsUnknownSpans?.length ?? 0) > 0 ? 'partial' : 'full';
              const hadControls = (s: ScoredRoute) => completeness(curBefore.scored.find((o) => routeKey(o) === routeKey(s))?.route);
              const hasControls = (s: ScoredRoute) => completeness(scored.find((o) => routeKey(o) === routeKey(s))?.route);
              const controlsChanged = [best, prevBest].some((s) => hadControls(s) !== hasControls(s));
              const was = curBefore.inputsKey === inputsKey ? curBefore.scored.find((s) => s.route.id === curBefore.selectedRouteId) : undefined;
              if (was && !keep && routeKey(was) !== routeKey(best)) {
                trafficNotice = {
                  at,
                  kind: 'route-changed',
                  message: `"${was.route.label}" is no longer among the routes. Your plan is now on "${best.route.label}".`,
                };
              } else if (routeKey(best) !== routeKey(prevBest) && controlsChanged) {
                trafficNotice = {
                  at,
                  kind: 'info',
                  message: `Stop-sign and traffic-light data updated: "${best.route.label}" is now the best route for your style${keep && routeKey(keep) !== routeKey(best) ? ` (you're still on "${keep.route.label}"; tap it to switch)` : ''}.`,
                };
              } else if (routeKey(best) !== routeKey(prevBest)) {
                trafficNotice = {
                  at,
                  kind: 'route-changed',
                  message: `Traffic changed: "${best.route.label}" is now the best route for your style${keep && routeKey(keep) !== routeKey(best) ? ` (you're still on "${keep.route.label}"; tap it to switch)` : ''}.`,
                };
              } else {
                const shownNow = keep ?? best;
                const before = curBefore.scored.find((s) => s.route.id === curBefore.selectedRouteId) ?? prevBest;
                const delta = routeKey(shownNow) === routeKey(before) ? shownNow.route.trafficDelayS - before.route.trafficDelayS : 0;
                if (Math.abs(delta) >= 120) {
                  trafficNotice = {
                    at,
                    kind: 'delay-changed',
                    message: `Traffic ${delta > 0 ? 'worsened' : 'eased'}: ${Math.round(Math.abs(delta) / 60)} min ${delta > 0 ? 'more' : 'less'} delay on "${shownNow.route.label}". Your drive plan was updated.`,
                  };
                }
              }
            }

            const needEnrich = canTwoPhase ? candidates.filter((c) => needsEnrichment(c, activeDepartAt)) : [];
            if (!needEnrich.length && now.vehicle?.id === activeVehicle.id) setSessionCached(activeSKey, shown, activeReqSig);

            set({
              routes: {
                status: 'ready',
                response: shown,
                scored,
                selectedRouteId,
                userSelected: picked && Boolean(keep),
                lastFetchedAt: shown.fetchedAt,
                inputsKey,
                fetchedFor: activeReqSig,
                streaming: false,
              },
              plan,
              trafficNotice,
            });
            wantedRoad = undefined;
            if (!isRefresh) openPlan();

            if (needEnrich.length) enrichSelectedFirst(needEnrich, selectedRouteId, activeDepartAt, inputsKey);
          });
          if (pending) {
            await pending;
            if (controller.signal.aborted) return;
            if (planInputsKey(get()) !== inputsKey) return settleSuperseded();
          }
        } catch (err) {
          job.listeners.delete(onStreamed);
          // Routes that arrived but aren't on screen yet (held back for the road from before a reload) are shown after all.
          if (provisional.length && !get().routes.streaming && !controller.signal.aborted) {
            wantedRoad = undefined;
            finished = false;
            showing = false;
            try {
              await showStreamed();
            } catch {
              // The engine can't plan them: the problem below is what there is to say.
            }
          }
          finished = true;
          if (controller.signal.aborted) return;
          // Ignore late responses if the user already edited the trip inputs while this request was in flight.
          if (planInputsKey(get()) !== inputsKey) return settleSuperseded();
          const message = err instanceof Error ? err.message : 'Could not plan the route.';
          const cur = get().routes;
          // Streamed routes stay on screen: give all of them their stop signs/lights and hills.
          if (cur.streaming && cur.response && canTwoPhase) {
            enrichSelectedFirst(cur.response.candidates, cur.selectedRouteId, activeDepartAt, inputsKey);
          }
          set({
            routes:
              (isRefresh || cur.streaming) && cur.response
                ? // Keep the last good (or partly streamed) plan usable; auto-refresh keeps trying.
                  { ...cur, status: 'ready', streaming: false, refreshError: message }
                : { ...cur, status: 'error', streaming: false, error: message },
          });
        } finally {
          job.listeners.delete(onStreamed);
          if (inflight === controller) {
            inflight = undefined;
            inflightSig = undefined;
          }
        }
      },

      cancelPlanning: () => {
        opening = undefined;
        wantedRoad = undefined;
        abortEnrichment();
        cancelRoutePrefetch();
        if (!inflight) return;
        inflight.abort();
        inflight = undefined;
        inflightSig = undefined;
        const cur = get().routes;
        set({ routes: { ...cur, status: cur.response ? 'ready' : 'idle', streaming: false, error: undefined } });
      },

      restyle: (opts) => {
        const candidates = get().routes.response?.candidates;
        if (!get().vehicle || !candidates) return;
        const token = ++restyleToken;
        const make = () => {
          const { vehicle, routes } = get();
          // A newer edit, a new response or enrichment already re-planned with fresher inputs.
          if (token !== restyleToken || !vehicle || routes.response?.candidates !== candidates) return undefined;
          const keep = routes.userSelected || opts?.keepSelection;
          return withSettings(candidates, vehicle, keep ? routes.selectedRouteId : undefined);
        };
        if (planEngine) {
          // Off the main thread: sliders and inputs stay responsive while every candidate is re-scored.
          void planOff(
            planEngine,
            make,
            ({ scored, selectedRouteId, plan }) => set({ routes: { ...get().routes, scored, selectedRouteId }, plan }),
          )?.catch(() => undefined);
        }
        // First use: re-run against the state current once the engine arrives (the captured input may be stale by then).
        else void loadPlanEngine().then(() => { if (token === restyleToken) get().restyle(opts); }, () => undefined);
      },

      selectRoute: (routeId) => {
        const { vehicle, style, prices, signals, routes } = get();
        const chosen = routes.scored.find((s) => s.route.id === routeId);
        if (!vehicle || !chosen) return;
        if (!planEngine) {
          // First use: pick again once the engine arrives, against the routes and settings current by then.
          void loadPlanEngine().then(() => get().selectRoute(routeId), () => undefined);
          return;
        }
        const input = withSettings(routes.response?.candidates ?? [chosen.route], vehicle, routeId);
        const prepared = preparedPick && sameInput(preparedPick.input, input) ? preparedPick.plan : undefined;
        preparedPick = undefined;
        set({
          routes: { ...routes, selectedRouteId: routeId, userSelected: routeId !== routes.scored[0]?.route.id },
          plan: prepared ?? planEngine.buildDrivePlan(chosen.route, vehicle, style, prices, signals),
        });
        // The picked road is already planned in the new style: so must be the list beside it.
        settleStyle?.();
      },

      preparePick: (routeId) => {
        const { routes } = get();
        const chosen = routes.scored.find((s) => s.route.id === routeId)?.route;
        if (!planEngine?.planWorkerReady() || !chosen) return undefined;
        let id = routeId;
        const make = () => {
          const { vehicle, routes: cur } = get();
          if (!vehicle || !cur.response || cur.inputsKey !== routes.inputsKey) return undefined;
          const now = cur.response.candidates.find((c) => c.id === id) ?? cur.response.candidates.find((c) => roadOf(c) === roadOf(chosen));
          if (!now) return undefined;
          id = now.id;
          return withSettings(cur.response.candidates, vehicle, id);
        };
        // Another trip meanwhile: its routes can have the same ids, but nobody picked one of them.
        const picked = () => {
          const { routes: cur } = get();
          return cur.inputsKey === routes.inputsKey && cur.scored.some((s) => s.route.id === id) ? id : undefined;
        };
        // After a failure too: selectRoute then plans it itself.
        return planOff(planEngine, make, ({ plan }, input) => (preparedPick = { input, plan }))?.then(picked, picked);
      },

      planDrive: async (drive) => {
        const trip = driveTrip(drive);
        if (!trip) return false;
        const { path, waypoints } = trip;
        const start = path[0];
        const end = path[path.length - 1];
        const token = ++planDriveToken;
        wantedRoad = undefined;
        const stepAtStart = get().step;
        let engine: PlanEngine | undefined;
        try {
          engine = await loadPlanEngine();
        } catch {
          // Offline or a stale deploy: fall through to the route step, where planRoutes shows the error and a retry
          // (left on the drives step, the error would be invisible and "Plan this drive" would just stop spinning).
        }
        // Another drive was picked, or the user moved on, while the engine loaded: that choice wins.
        if (token !== planDriveToken || get().step !== stepAtStart) return false;
        const { vehicle } = get();
        /** Falls back to the standard planning, validation and error UI on the route step. */
        const onRouteStep = async () => {
          get().setWaypoints(waypoints);
          get().setFixedPath(path);
          get().setStep('route');
          await get().planRoutes();
          const s = get();
          return s.routes.status === 'ready' && Boolean(s.plan) && s.routes.inputsKey === planInputsKey(s) && !isPlanStale(s);
        };
        if (!engine || !vehicle || !engine.isInUnitedStates(start) || !engine.isInUnitedStates(end)) return onRouteStep();

        // Fast path: reuse the already-acquired route geometry + elevation immediately (0 ms re-routing!)
        // instead of throwing it away and re-running TomTom supportingPoints / OSRM followPathWithOsrm.
        let planned = false;
        const planIt = () => planOff(
          engine,
          // Stop signs, lights and elevation prefetched while the drive was on screen apply at once.
          () =>
            token !== planDriveToken || get().step !== stepAtStart
              ? undefined
              : withSettings([withCachedEnrichment(trip.candidate, get().departAt)], vehicle),
          ({ scored, selectedRouteId, plan }, { candidates, style }) => {
            if (!plan) return;
            planned = true;
            inflight?.abort();
            inflight = undefined;
            inflightSig = undefined;
            cancelRoutePrefetch();

            const { departAt } = get();
            const candidate = candidates[0]!;
            const fetchedAt = new Date().toISOString();
            const inputsKey = planInputsKey({ waypoints, fixedPath: path, departAt });
            set({
              waypoints,
              tripUndo: undefined,
              fixedPath: path,
              routes: {
                status: 'ready',
                response: {
                  candidates,
                  fetchedAt,
                  trafficSource: candidate.dataSource === 'tomtom' ? (departAt ? 'tomtom-predicted' : 'tomtom-live') : 'simulated',
                  warnings: candidate === trip.candidate ? [] : [...(getEnrichment(enrichmentKey(candidate, departAt))?.warnings ?? [])],
                },
                scored,
                selectedRouteId,
                userSelected: false,
                lastFetchedAt: fetchedAt,
                inputsKey,
                fetchedFor: requestSignature(style),
              },
              plan,
              trafficNotice: undefined,
            });
            /** Another drive was picked, or the user went somewhere else meanwhile. */
            const dropped = () => token !== planDriveToken || get().step !== stepAtStart;
            const open = () => {
              if (!dropped()) set({ step: 'plan' });
            };
            morphSoon(loadDrivePlanView, open, 'screen', { dropped });

            // Enrich traffic controls (and elevation if missing) in the background without blocking navigation.
            abortEnrichment(inputsKey);
            requestEnrichment([candidate], departAt, inputsKey);
          },
        );
        try {
          await planIt();
        } catch {
          return token === planDriveToken && get().step === stepAtStart ? onRouteStep() : false;
        }
        return planned;
      },

      prefetchDriveEnrichment: (drive) => {
        if (!prefetchEnabled || prefetchDisallowed() || (typeof document !== 'undefined' && document.hidden)) return;
        // Only while browsing drives: a drive still queued when the user plans another one (or leaves) is dropped.
        if (get().step !== 'drives') {
          clearDriveEnrichQueue();
          return;
        }
        if (enqueueDriveEnrichIfBusy(drive)) return;
        clearDriveEnrichQueue(); // an older queued drive (still waiting for the tab) is superseded by this one
        const trip = driveTrip(drive);
        if (!trip) return;
        const { departAt } = get();
        const done = requestEnrichment(
          [trip.candidate],
          departAt,
          // The key planDrive will plan this drive under, so planning it joins this request instead of aborting it.
          planInputsKey({ waypoints: trip.waypoints, fixedPath: trip.path, departAt }),
        );
        if (!done) return;
        trackDriveEnrich(done, (next) => get().prefetchDriveEnrichment(next));
      },
    };
    },
    {
      name: 'throttle-coach',
      version: 1,
      storage: createJSONStorage(() => {
        try {
          const probe = '__tc_probe__';
          localStorage.setItem(probe, '1');
          localStorage.removeItem(probe);
          return localStorage;
        } catch {
          const mem = new Map<string, string>();
          return {
            getItem: (k: string) => mem.get(k) ?? null,
            setItem: (k: string, v: string) => void mem.set(k, v),
            removeItem: (k: string) => void mem.delete(k),
          };
        }
      }),
      partialize: (s) => ({ vehicle: s.vehicle, style: s.style, prices: s.prices, signals: s.signals, trafficAutoRefresh: s.trafficAutoRefresh }),
      // Saved data from an older build (or a corrupted entry) must never white-screen the app.
      merge: (persisted, current) => mergePersisted(persisted, current),
    },
  ),
);

/**
 * Refresh interval for live-traffic re-planning while a plan is on screen (and the tab is visible).
 * Each re-plan costs 2-3 TomTom calls against a free tier of 2,500 calls/day, so 15 min = 8-12 calls/hour per tab.
 */
export const TRAFFIC_REFRESH_MS = 15 * 60 * 1000;

/** FNV-1a fingerprint of a fixed path (every point at 1e-5 deg), memoized per array (paths are never mutated). */
function fixedPathKey(path: readonly LatLng[]): string {
  let key = fixedPathKeys.get(path);
  if (key === undefined) {
    let h = 0x811c9dc5;
    for (const p of path) {
      h = Math.imul(h ^ Math.round(p.lat * 1e5), 0x01000193);
      h = Math.imul(h ^ Math.round(p.lng * 1e5), 0x01000193);
    }
    // Two spirited loops from the same start, both thinned to MAX_DRIVE_PATH_POINTS, share length and ends:
    // only the full-path hash tells them apart.
    key = `${path.length}:${(h >>> 0).toString(36)}`;
    fixedPathKeys.set(path, key);
  }
  return key;
}

/** Identity of the trip inputs a plan was made for (points, imported path, departure). */
export function planInputsKey(s: Pick<AppState, 'waypoints' | 'fixedPath' | 'departAt'>): string {
  const pts = usablePoints(s.waypoints).map((w) => `${w.lat.toFixed(5)},${w.lng.toFixed(5)}`);
  const fp = s.fixedPath?.length ? fixedPathKey(s.fixedPath) : '';
  return `${pts.join(';')}|${fp}|${s.departAt ?? 'now'}`;
}

/** True when the trip was edited after the current plan was made (the plan no longer matches the map). */
export function isPlanStale(s: Pick<AppState, 'waypoints' | 'fixedPath' | 'departAt' | 'routes'>): boolean {
  return Boolean(s.routes.response && s.routes.inputsKey !== undefined && s.routes.inputsKey !== planInputsKey(s));
}

function clearNoticeIfInputsChanged(s: AppState, patch: Partial<AppState>): Partial<AppState> {
  const next = { ...s, ...patch };
  return planInputsKey(next) !== planInputsKey(s) ? { ...patch, trafficNotice: undefined } : patch;
}

/**
 * Re-exports shared `thrillLevel` so client request-signature checks never drift from server/lib/tomtom.ts.
 */
export const requestThrillLevel = thrillLevel;

export function requestSignature(s: DrivingStyle): RequestSignature {
  return { avoidHighways: s.preferences.avoidHighways, avoidTolls: s.preferences.avoidTolls, thrill: requestThrillLevel(s) };
}

/**
 * True when a style change needs new candidates from the server: the avoid flags differ from what the plan was
 * fetched with, or the style now wants a (different) thrilling route than the plan has. Dropping to 'off' doesn't:
 * the plan already holds every candidate an 'off' request returns (an extra thrilling route is just one more option),
 * so those TomTom calls are saved until the next refresh. An imported (fixed) route has no thrilling option at all.
 */
export function needsRefetch(fetchedFor: RequestSignature, style: DrivingStyle, fixedPath = false): boolean {
  const now = requestSignature(style);
  if (now.avoidHighways !== fetchedFor.avoidHighways || now.avoidTolls !== fetchedFor.avoidTolls) return true;
  return !fixedPath && now.thrill !== fetchedFor.thrill && now.thrill !== 'off';
}

/** Structural sanity check for a persisted VehicleProfile (bad physics can hang the engines). */
export function isUsableVehicle(v: unknown): v is VehicleProfile {
  if (!v || typeof v !== 'object') return false;
  const o = v as Partial<VehicleProfile>;
  return (
    typeof o.id === 'string' &&
    typeof o.label === 'string' &&
    !!o.selection &&
    typeof o.selection === 'object' &&
    !!o.fuel &&
    typeof o.fuel === 'object' &&
    finite(o.fuel.energyMjPerUnit, 0.1, 200) &&
    finite(o.massKg, 300, 12_000) &&
    finite(o.dragCoefficient, 0.05, 2) &&
    finite(o.frontalAreaM2, 0.5, 15) &&
    finite(o.rollingResistance, 0.001, 0.1) &&
    finite(o.peakPowerKw, 5, 2_500) &&
    finite(o.drivetrainEfficiency, 0.05, 1) &&
    finite(o.ratedCombinedMpg, 1, 500) &&
    !!o.sweetSpotSpeedMs &&
    finite(o.sweetSpotSpeedMs.min, 1, 60) &&
    finite(o.sweetSpotSpeedMs.max, 1, 60) &&
    Array.isArray(o.constantSpeedConsumption) &&
    o.constantSpeedConsumption.length >= 2 &&
    o.constantSpeedConsumption.every((p) => p && finite(p.speedKmh, 1, 300) && finite(p.per100km, 0.01, 500)) &&
    Array.isArray(o.assumptions)
  );
}

/**
 * Cars saved before EPA names were cleaned up ("2025 Mazda 3 5-Door 2WD", AWD shown as 4WD) are rebuilt from their
 * saved EPA record, keeping how the user picked them. Anything that fails to rebuild is kept as saved.
 */
function upgradeSavedVehicle(v: VehicleProfile): VehicleProfile {
  if (v.selection.source === 'manual' || !v.epa || v.selection.epaModel) return v;
  try {
    const rebuilt = buildVehicleProfile(v.epa);
    const next: VehicleProfile = { ...rebuilt, selection: { ...rebuilt.selection, source: v.selection.source, vin: v.selection.vin } };
    return isUsableVehicle(next) ? next : v;
  } catch {
    return v;
  }
}

function mergePersisted(persisted: unknown, current: AppState): AppState {
  const p = (persisted && typeof persisted === 'object' ? persisted : {}) as Partial<AppState>;
  const out: AppState = { ...current };
  if (isUsableVehicle(p.vehicle)) out.vehicle = upgradeSavedVehicle(p.vehicle);
  const st = p.style as Partial<DrivingStyle> | undefined;
  if (st && typeof st === 'object' && finite(st.exhilaration, 0, 100)) {
    const prefs = (st.preferences && typeof st.preferences === 'object' ? st.preferences : {}) as Partial<DrivingStyle['preferences']>;
    out.style = withExhilaration(
      {
        ...DEFAULT_STYLE,
        preferences: {
          preferTwistyRoads: typeof prefs.preferTwistyRoads === 'boolean' ? prefs.preferTwistyRoads : DEFAULT_STYLE.preferences.preferTwistyRoads,
          avoidHighways: typeof prefs.avoidHighways === 'boolean' ? prefs.avoidHighways : DEFAULT_STYLE.preferences.avoidHighways,
          avoidTolls: typeof prefs.avoidTolls === 'boolean' ? prefs.avoidTolls : DEFAULT_STYLE.preferences.avoidTolls,
          maxExtraTimePct: finite(prefs.maxExtraTimePct, 0, 500) ? prefs.maxExtraTimePct : DEFAULT_STYLE.preferences.maxExtraTimePct,
        },
      },
      // Older versions saved values between the five levels.
      levelForExhilaration(st.exhilaration).exhilaration,
    );
  }
  const pr = p.prices as Partial<Prices> | undefined;
  if (pr && typeof pr === 'object') {
    out.prices = {
      gasUsdPerGal: finite(pr.gasUsdPerGal, 0, 100) ? pr.gasUsdPerGal : current.prices.gasUsdPerGal,
      dieselUsdPerGal: finite(pr.dieselUsdPerGal, 0, 100) ? pr.dieselUsdPerGal : current.prices.dieselUsdPerGal,
      electricityUsdPerKwh: finite(pr.electricityUsdPerKwh, 0, 10) ? pr.electricityUsdPerKwh : current.prices.electricityUsdPerKwh,
    };
  }
  if (p.signals !== undefined) out.signals = sanitizeSignalSettings(p.signals);
  if (typeof p.trafficAutoRefresh === 'boolean') out.trafficAutoRefresh = p.trafficAutoRefresh;
  return out;
}

/**
 * The car with the owner's "Tune for my car" answers and fuel log applied (personalization phase 4). Anything
 * that fails, or comes out physically implausible, falls back to the car as given.
 */
export function withOwnerData(v: VehicleProfile): VehicleProfile {
  try {
    const key = carKey(v);
    const od = useOwnerData.getState();
    const tuned = tuneVehicle(v, od.tuning[key], od.fuelLog[key]);
    return isUsableVehicle(tuned) ? tuned : v;
  } catch {
    return v;
  }
}

// Saving answers or a fill-up re-applies them to the car on screen (and once at start-up, after both stores load).
function refreshOwnerData(): void {
  const v = useAppStore.getState().vehicle;
  if (!v) return;
  const next = withOwnerData(v);
  if (next.id !== v.id) useAppStore.getState().setVehicle(next);
}
useOwnerData.subscribe(refreshOwnerData);
refreshOwnerData();

/** The app settings that sync with an account: exactly the fields saved on this device. */
export function savedAppSettings(): Pick<AppState, 'vehicle' | 'style' | 'prices' | 'signals' | 'trafficAutoRefresh'> {
  const s = useAppStore.getState();
  return { vehicle: s.vehicle, style: s.style, prices: s.prices, signals: s.signals, trafficAutoRefresh: s.trafficAutoRefresh };
}

/**
 * Applies a synced copy of the saved settings, checked exactly like a device save (a bad copy never breaks the
 * app; a missing car keeps this device's). Only what differs is set, through the normal actions, so plans re-score.
 */
export function applySavedAppSettings(raw: unknown): void {
  const cur = useAppStore.getState();
  const next = mergePersisted(raw, cur);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (next.vehicle && !same(next.vehicle, cur.vehicle)) cur.setVehicle(next.vehicle);
  if (!same(next.style, cur.style)) cur.setStyle(next.style);
  if (!same(next.prices, cur.prices)) cur.setPrices(next.prices);
  if (!same(next.signals, cur.signals)) {
    useAppStore.setState({ signals: next.signals });
    useAppStore.getState().restyle();
  }
  if (next.trafficAutoRefresh !== cur.trafficAutoRefresh) cur.setTrafficAutoRefresh(next.trafficAutoRefresh);
}

// ---------------------------------------------------------------------------
// Keeping this tab's trip across a reload: the user's own, or one that recovers from a code chunk that failed to load
// (see src/lazyImport.ts). Session storage: it ends with the tab and never leaves the device.
// ---------------------------------------------------------------------------

export const RELOAD_TRIP_KEY = 'throttle-coach.reload-trip.v1';
const RELOADED_AT_KEY = 'throttle-coach.chunk-reload-at.v1';
/** A restore older than this belongs to some earlier visit. (Phones drop a tab in the background and reload it much later.) */
const RELOAD_TRIP_MAX_AGE_MS = 12 * 3_600_000;
/** At most one recovery reload per this window, so a chunk that is really gone can't cause a reload loop. */
const RELOAD_COOLDOWN_MS = 30_000;

interface ReloadTrip {
  at: number;
  step: Step;
  waypoints: Waypoint[];
  fixedPath?: LatLng[];
  departAt?: string;
  departTimeZone?: string;
  autoPlan?: boolean;
  /** The road of the plan on screen, and whether the user picked it. */
  road?: { shape: LatLng[]; picked: boolean };
}

const STEPS: readonly Step[] = ['vehicle', 'style', 'route', 'plan', 'drives'];
const isPoint = (p: unknown): p is LatLng =>
  typeof p === 'object' && p !== null && Number.isFinite((p as LatLng).lat) && Number.isFinite((p as LatLng).lng);

/**
 * Reloads the page to retry a code chunk that failed to load (in Chromium nothing else retries it), keeping this tab's
 * trip so nothing is lost. Does nothing, and resolves false, while the site is unreachable (a reload would show the
 * browser's offline page) or right after another recovery reload.
 */
export async function reloadKeepingTrip(
  opts: { autoPlan?: boolean; force?: boolean; stillValid?: () => boolean } = {},
): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  // An explicit "Reload page": keep the trip and reload whatever the checks below would say.
  if (opts.force) {
    recovering = saveTripForReload(opts.autoPlan);
    window.location.reload();
    return true;
  }
  if (reloadCheck) return false;
  try {
    const last = Number(window.sessionStorage.getItem(RELOADED_AT_KEY));
    if (Number.isFinite(last) && Date.now() - last >= 0 && Date.now() - last < RELOAD_COOLDOWN_MS) return false;
  } catch {
    return false; // without session storage the loop guard can't work
  }
  reloadCheck = fetch(window.location.href, { method: 'HEAD', cache: 'no-store' }).then(
    (res) => res.ok,
    () => false,
  );
  let reachable: boolean;
  try {
    reachable = await reloadCheck;
  } finally {
    reloadCheck = undefined;
  }
  if (!reachable || (opts.stillValid && !opts.stillValid())) return false;
  if (!saveTripForReload(opts.autoPlan)) return false;
  recovering = true;
  try {
    window.sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  } catch {
    recovering = false;
    return false;
  }
  window.location.reload();
  return true;
}

/** One reachability check at a time (a second caller just doesn't reload). */
let reloadCheck: Promise<boolean> | undefined;
/** The trip was just saved for a recovery reload, with what that should do: leaving the page must not save over it. */
let recovering = false;

/** The plan's routes, kept beside the trip: a reload then shows the same plan at once, without asking the server. */
const RELOAD_ROUTES_KEY = 'throttle-coach.reload-routes.v1';
/** (Traffic older than TRAFFIC_REFRESH_MS is fetched again right after.) */
const RELOAD_ROUTES_MAX_AGE_MS = 3_600_000;
/** Names the app's version. */
export const appScript = () => document.querySelector('script[type=module][src]')?.getAttribute('src') ?? '';

interface ReloadRoutes {
  app: string;
  key: string;
  fetchedFor: RequestSignature;
  response: RouteResponse;
}

function saveRoutesForReload(): void {
  const { routes, vehicle, step } = useAppStore.getState();
  const { response, fetchedFor, inputsKey } = routes;
  try {
    window.sessionStorage.removeItem(RELOAD_ROUTES_KEY);
    if (step !== 'plan' || !response || !fetchedFor || !vehicle || routes.streaming || routes.partial) return;
    if (inputsKey !== planInputsKey(useAppStore.getState())) return;
    const kept: ReloadRoutes = { app: appScript(), key: sessionCacheKey(inputsKey, fetchedFor, vehicle.id), fetchedFor, response };
    window.sessionStorage.setItem(RELOAD_ROUTES_KEY, JSON.stringify(kept));
  } catch {
    // Too much for the storage: the plan is made again.
  }
}

/** Has them ready for `planRoutes`, as if they had just been fetched (under the same conditions: car, style, trip). */
function restoreRoutesAfterReload(): void {
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(RELOAD_ROUTES_KEY) ?? 'null') as ReloadRoutes | null;
    window.sessionStorage.removeItem(RELOAD_ROUTES_KEY);
    const age = Date.now() - Date.parse(kept?.response?.fetchedAt ?? '');
    if (!kept?.response?.candidates?.length || kept.app !== appScript() || !(age >= 0 && age < RELOAD_ROUTES_MAX_AGE_MS)) return;
    setSessionCached(kept.key, kept.response, kept.fetchedFor);
  } catch {
    // The plan is made again.
  }
}

function saveTripForReload(autoPlan?: boolean): boolean {
  const s = useAppStore.getState();
  const inputsKey = planInputsKey(s);
  const shown = s.routes.inputsKey === inputsKey ? s.routes.scored.find((x) => x.route.id === s.routes.selectedRouteId)?.route : undefined;
  const road = shown ? { shape: shapeOf(shown), picked: s.routes.userSelected } : wantedRoad?.inputsKey === inputsKey ? wantedRoad : undefined;
  const trip: ReloadTrip = {
    at: Date.now(),
    step: s.step,
    waypoints: s.waypoints, // the empty ones too (their NaN becomes null): start and destination go by position
    ...(s.fixedPath?.length ? { fixedPath: s.fixedPath } : {}),
    ...(s.departAt ? { departAt: s.departAt } : {}),
    ...(s.departTimeZone ? { departTimeZone: s.departTimeZone } : {}),
    ...(autoPlan ? { autoPlan: true } : {}),
    ...(road ? { road: { shape: road.shape, picked: road.picked } } : {}),
  };
  try {
    window.sessionStorage.setItem(RELOAD_TRIP_KEY, JSON.stringify(trip));
    return true;
  } catch {
    return false;
  }
}

/** The page is being left, maybe to load again: keeps the trip, if there is anything to keep. */
export function keepTripOnLeave(): void {
  if (recovering) return;
  const s = useAppStore.getState();
  if (s.step !== 'route' || s.waypoints.some(isPoint) || s.fixedPath?.length) {
    // Left while "Plan my drive" was working: it goes on.
    if (saveTripForReload(s.step === 'route' && s.routes.status === 'loading')) return saveRoutesForReload();
  }
  try {
    window.sessionStorage.removeItem(RELOAD_TRIP_KEY); // an older one would come back instead
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** The start of a trip put back after a reload: if it says "Current location", that may be hours and miles ago. */
let startToRelocate: string | undefined;
/** Whether this is that start. Asked once: after that the start is the user's. */
export function takeRestoredStart(id: string): boolean {
  const is = id === startToRelocate;
  startToRelocate = undefined;
  return is;
}

/** After a reload: put the trip and step back (and plan, when that is what the user was doing). */
export function restoreTripAfterReload(): void {
  recovering = false;
  startToRelocate = undefined;
  let raw: string | null;
  try {
    raw = window.sessionStorage.getItem(RELOAD_TRIP_KEY);
    if (raw === null) return;
    window.sessionStorage.removeItem(RELOAD_TRIP_KEY);
  } catch {
    return;
  }
  let t: Partial<ReloadTrip>;
  try {
    t = JSON.parse(raw) as Partial<ReloadTrip>;
  } catch {
    return;
  }
  const age = Date.now() - Number(t.at);
  if (!(age >= 0 && age < RELOAD_TRIP_MAX_AGE_MS)) return;
  const waypoints = Array.isArray(t.waypoints)
    ? t.waypoints
        .filter((w) => typeof w?.id === 'string' && typeof w.label === 'string' && typeof w.kind === 'string')
        .map((w: Waypoint) => (Number.isFinite(w.lat) && Number.isFinite(w.lng) ? w : { ...w, label: '', lat: NaN, lng: NaN }))
    : [];
  const fixedPath = Array.isArray(t.fixedPath) && t.fixedPath.every(isPoint) && t.fixedPath.length >= 2 ? t.fixedPath : undefined;
  // (A departure that has passed meanwhile becomes "leave now".)
  const departAt = typeof t.departAt === 'string' && Date.parse(t.departAt) > Date.now() ? t.departAt : undefined;
  const store = useAppStore.getState();
  const departTimeZone = departAt && typeof t.departTimeZone === 'string' ? t.departTimeZone : undefined;
  if (waypoints.length || fixedPath) useAppStore.setState({ waypoints, fixedPath, departAt, departTimeZone });
  const step = STEPS.includes(t.step as Step) ? (t.step as Step) : 'route';
  // The plan itself isn't kept: it is made again, where the user was looking at it. (Not without a car: the trip can be
  // filled in before choosing one.)
  const canPlan = !tripBasicProblem(useAppStore.getState());
  store.setStep(step === 'plan' && !canPlan ? 'route' : step);
  // (Not under a plan being made again: that one is for the place it started from.)
  startToRelocate = canPlan && (t.autoPlan || step === 'plan') ? undefined : waypoints[0]?.id;
  if (!canPlan || !(t.autoPlan || step === 'plan')) return;
  const shape = t.road?.shape;
  if (Array.isArray(shape) && shape.length === SHAPE_POINTS && shape.every(isPoint)) {
    wantedRoad = { inputsKey: planInputsKey(useAppStore.getState()), shape, picked: t.road?.picked === true };
  }
  restoreRoutesAfterReload();
  void useAppStore.getState().planRoutes();
}

const leaving: Array<() => void> = [];
/**
 * Calls back when the page is left or hidden: a phone may drop a tab in the background without another word.
 * `last`: after all the others.
 */
export function onLeave(cb: () => void, last = false): void {
  if (last) leaving.push(cb);
  else leaving.unshift(cb);
  if (leaving.length > 1) return;
  const run = () => leaving.forEach((f) => f());
  let left = false; // a page that goes away is also hidden right after: once is enough
  window.addEventListener('pagehide', () => {
    left = true;
    run();
  });
  window.addEventListener('pageshow', () => (left = false));
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && !left && run());
}

/** What a reload is still bringing back besides the plan (the drives, `drivesStore.ts`): the last screen stays until then. */
export const bringingBack = new Set<string>();

if (typeof window !== 'undefined') {
  restoreTripAfterReload();
  onLeave(keepTripOnLeave);
}
