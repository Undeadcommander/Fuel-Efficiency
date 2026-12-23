/**
 * App-wide state. PARENT-OWNED: workstreams use the selectors/actions below and
 * keep any extra UI state local to their own components.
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
import { DEFAULT_STYLE, thrillLevel, withExhilaration } from '../shared/style';
import { haversineM } from '../shared/geo';
import { DEFAULT_SIGNAL_SETTINGS, sanitizeSignalSettings } from '../shared/signals';
import { vehicleForRequest } from '../shared/vehicleRequest';
import { useOwnerData } from './ownerData';
import { isChunkLoadError, prefetchDisallowed, whenOnline } from '../lazyImport';

type PlanEngine = typeof import('./planEngine');
let planEngine: PlanEngine | undefined;
let planEnginePromise: Promise<PlanEngine> | undefined;

/** Loads the routing/scoring/cues/US-boundary engine chunk on demand (cached after first success; retries after failure). */
export function loadPlanEngine(): Promise<PlanEngine> {
  if (planEngine) return Promise.resolve(planEngine);
  return (planEnginePromise ??= import('./planEngine').then(
    (m) => {
      planEngine = m;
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
  setWaypoints: (waypoints: Waypoint[]) => void;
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

export const DEFAULT_PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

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
const ENRICH_MAX = 24;
const enrichCache = new Map<string, { value: Enrichment; expires: number }>();
const enrichPending = new Map<string, Promise<void>>();
/** In-flight enrichment requests and the trip (planInputsKey) each one was made for. */
const enrichControllers = new Map<AbortController, { inputsKey: string; keys: string[]; done?: Promise<void> }>();
/** Which geometries (geometryKey) are being enriched, for the UI. Its own store, so trip subscribers don't run for it. */
export const useEnrichmentStatus = create<{ pending: ReadonlySet<string> }>(() => ({ pending: new Set() }));
const publishEnrichPending = () => useEnrichmentStatus.setState({ pending: new Set(enrichPending.keys()) });
/** Candidate objects that already carry their cached enrichment (avoids re-merging the same object). */
const enrichedObjects = new WeakSet<RouteCandidate>();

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
  enrichCache.set(key, { value, expires: Date.now() + ENRICH_TTL_MS });
  while (enrichCache.size > ENRICH_MAX) {
    const oldest = enrichCache.keys().next().value;
    if (oldest === undefined) break;
    enrichCache.delete(oldest);
  }
}

function mergeEnrichment(c: RouteCandidate, e: Enrichment): RouteCandidate {
  const sameShape = e.points.length === c.points.length;
  const merged: RouteCandidate = {
    ...c,
    points: sameShape && e.points.some((p) => p.elevationM !== undefined) ? e.points : c.points,
    maneuvers: e.maneuvers && (sameShape || e.maneuvers.length === c.maneuvers.length) ? e.maneuvers : c.maneuvers,
    ...(e.trafficControls !== undefined ? { trafficControls: e.trafficControls } : {}),
    trafficControlsUnknownSpans: e.trafficControlsUnknownSpans,
  };
  if (e.trafficControlsUnknownSpans === undefined) delete merged.trafficControlsUnknownSpans;
  enrichedObjects.add(merged);
  return merged;
}

/** The candidate with any cached enrichment for its geometry applied (the same object when there is none). */
function withCachedEnrichment(c: RouteCandidate, departAt: string | undefined): RouteCandidate {
  if (enrichedObjects.has(c)) return c;
  const e = getEnrichment(geometryKey(c, departAt));
  return e ? mergeEnrichment(c, e) : c;
}

function needsEnrichment(c: RouteCandidate, departAt: string | undefined): boolean {
  if (enrichedObjects.has(c) || getEnrichment(geometryKey(c, departAt))) return false;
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

/** Fast synchronous trip validation (everything except the US polygon check, which lives in the lazy engine). */
function tripBasicProblem(s: Pick<AppState, 'vehicle' | 'waypoints' | 'fixedPath'>): string | undefined {
  if (!s.vehicle) return 'Pick your car first.';
  const usable = s.waypoints.filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lng));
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
  const usable = s.waypoints.filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lng));
  if ([...usable, ...(s.fixedPath ?? [])].some((p) => !isInUs(p))) {
    return 'Route planning only works inside the United States. Move every stop onto US roads.';
  }
  return undefined;
}

function routeRequestBody(s: AppState, vehicle: VehicleProfile, flavors?: RouteFlavor[]): RouteRequest {
  const usable = s.waypoints.filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lng));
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

/** Identity that survives refetches (provider route ids change every call). */
const routeKey = (s: ScoredRoute | undefined) => (s ? `${s.route.flavor}|${s.route.label}` : '');

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => {
      /**
       * Re-applies cached enrichment to the routes on screen and re-scores when anything changed. Selection follows
       * the usual rule: a route the user picked stays picked; otherwise the best route for the style is shown.
       */
      const applyEnrichmentToState = () => {
        const cur = get();
        const resp = cur.routes.response;
        if (!resp || !cur.vehicle || !planEngine) return;
        let changed = false;
        const warnings = new Set(resp.warnings);
        const candidates = resp.candidates.map((c) => {
          const m = withCachedEnrichment(c, cur.departAt);
          if (m !== c) {
            changed = true;
            for (const w of getEnrichment(geometryKey(c, cur.departAt))?.warnings ?? []) warnings.add(w);
          }
          return m;
        });
        if (!changed) return;
        const response: RouteResponse = { ...resp, candidates, warnings: [...warnings] };
        const scored = planEngine.scoreRoutes(candidates, cur.vehicle, cur.style, cur.prices, cur.signals);
        const curSel = cur.routes.scored.find((x) => x.route.id === cur.routes.selectedRouteId);
        const keep = cur.routes.userSelected ? scored.find((x) => x.route.id === curSel?.route.id) ?? scored.find((x) => routeKey(x) === routeKey(curSel)) : undefined;
        const selected = keep ?? scored[0];
        const plan = selected ? planEngine.buildDrivePlan(selected.route, cur.vehicle, cur.style, cur.prices, cur.signals) : cur.plan;
        const fetchedFor = cur.routes.fetchedFor;
        if (!cur.routes.streaming && fetchedFor && cur.routes.inputsKey && !candidates.some((c) => needsEnrichment(c, cur.departAt))) {
          setSessionCached(sessionCacheKey(cur.routes.inputsKey, fetchedFor, cur.vehicle.id), response, fetchedFor);
        }
        set({ routes: { ...cur.routes, response, scored, selectedRouteId: selected?.route.id }, plan });
      };

      /** Phase 2 for `targets` (skipping geometry that is cached or already being enriched); best-effort. Resolves when settled. */
      const requestEnrichment = (
        targets: RouteCandidate[],
        departAt: string | undefined,
        inputsKey: string,
      ): Promise<void> | undefined => {
        if (typeof api.enrichRoutes !== 'function') return undefined;
        const todo = targets.filter((c) => {
          const k = geometryKey(c, departAt);
          return k && needsEnrichment(c, departAt) && !enrichPending.has(k);
        });
        if (!todo.length) return undefined;
        const keys = todo.map((c) => geometryKey(c, departAt));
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
          .then((enriched) => {
            if (ac.signal.aborted) return;
            const byId = new Map(enriched.candidates.map((c) => [c.id, c]));
            todo.forEach((c, i) => {
              const e = byId.get(c.id);
              if (!e) return;
              putEnrichment(keys[i], {
                points: e.points,
                maneuvers: e.maneuvers,
                trafficControls: e.trafficControls,
                trafficControlsUnknownSpans: e.trafficControlsUnknownSpans,
                warnings: enriched.warnings,
              });
            });
            applyEnrichmentToState();
          })
          .catch(() => {
            // Phase 2 is best-effort: the phase-1 plan stays usable on screen.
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
              // Warm phase 2 as well (stop signs/lights, hills): it lands in the geometry cache for the plan.
              requestEnrichment(response.candidates, departAt, inputsKey);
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
      step: 'vehicle',
      style: DEFAULT_STYLE,
      prices: DEFAULT_PRICES,
      signals: DEFAULT_SIGNAL_SETTINGS,
      waypoints: [],
      location: { status: 'unknown' },
      routes: { status: 'idle', scored: [], userSelected: false },
      trafficAutoRefresh: true,

      setStep: (step) => {
        set({ step });
        // Warm the engine (once there is a connection: a failed chunk can't be retried in this page, see lazyImport.ts).
        if (step === 'route' || step === 'drives') void whenOnline().then(loadPlanEngine).catch(() => undefined);
        if (step === 'route') scheduleRoutePrefetch();
        // Style changes made off the plan step skip the silent re-fetch (see setStyle); catch up when the user
        // comes back to a current plan that was fetched for other avoid/thrill settings.
        const s = get();
        const fetchedFor = inflight ? inflightSig : s.routes.fetchedFor;
        if (step !== 'plan' || !s.routes.response || !fetchedFor || isPlanStale(s)) return;
        const fixed = Boolean(s.fixedPath?.length);
        if (needsRefetch(fetchedFor, s.style, fixed)) {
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
        get().restyle();
        // Avoid-highways/tolls and the "thrilling" level change which candidates the server returns.
        // Only re-fetch once a response exists so an initial in-flight plan finishes and scores with the latest style.
        // Also only while the user is looking at a current plan: off the plan step, or after the trip was edited
        // (stale), a silent re-fetch would spend routing/TomTom calls on a plan nobody sees; the next explicit
        // "Plan" fetches with the new style anyway.
        const fixed = Boolean(get().fixedPath?.length);
        const s = get();
        if (s.routes.response && s.step === 'plan' && !isPlanStale(s) && needsRefetch(baseline, s.style, fixed)) {
          const flavors = onlyThrillUpgraded(baseline, s.style, fixed) ? (['thrilling'] as RouteFlavor[]) : undefined;
          void get().planRoutes({ isRefresh: true, silent: true, flavors });
        }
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
      setWaypoints: (waypoints) => {
        set(clearNoticeIfInputsChanged(get(), { waypoints }));
        scheduleRoutePrefetch();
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

      planRoutes: async ({ isRefresh = false, silent = false, fresh = false, flavors } = {}) => {
        const state0 = get();
        const { vehicle, style } = state0;
        const basicProblem = tripBasicProblem(state0);
        if (basicProblem || !vehicle) {
          set({ routes: { ...get().routes, status: 'error', error: basicProblem ?? 'Pick your car first.' } });
          return;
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
          set({ routes: { ...before, status: 'loading', error: undefined } });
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
          set({ routes: { ...curBefore, status: 'error', error: problem ?? 'Pick your car first.' } });
          return;
        }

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
            const now = get();
            const v = now.vehicle ?? activeVehicle;
            const candidates = cached.response.candidates.map((c) => withCachedEnrichment(c, activeDepartAt));
            const response: RouteResponse = { ...cached.response, candidates };
            const scored = engine.scoreRoutes(candidates, v, now.style, now.prices, now.signals);
            const selected = scored[0];
            const plan = selected ? engine.buildDrivePlan(selected.route, v, now.style, now.prices, now.signals) : undefined;
            set({
              routes: {
                status: 'ready',
                response,
                scored,
                selectedRouteId: selected?.route.id,
                userSelected: false,
                lastFetchedAt: cached.response.fetchedAt,
                inputsKey,
                fetchedFor: cached.fetchedFor,
              },
              plan,
              trafficNotice: isRefresh ? now.trafficNotice : undefined,
              step: !isRefresh && now.step === 'route' ? 'plan' : now.step,
            });
            if (canTwoPhase) enrichSelectedFirst(candidates, selected?.route.id, activeDepartAt, inputsKey);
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
        set({ routes: { ...curBefore, status: 'loading', error: undefined } });

        // Progressive rendering: show (and start enriching) each route the moment it is streamed.
        const provisional: RouteCandidate[] = [];
        let finished = false;
        const onStreamed = (c: RouteCandidate) => {
          if (finished || controller.signal.aborted || inflight !== controller || isRefresh || flavors) return;
          if (planInputsKey(get()) !== inputsKey) return;
          provisional.push(c);
          const now = get();
          const v = now.vehicle ?? activeVehicle;
          const candidates = provisional.map((x) => withCachedEnrichment(x, activeDepartAt));
          const scored = engine.scoreRoutes(candidates, v, now.style, now.prices, now.signals);
          const cur = now.routes;
          const keepId = cur.streaming && cur.userSelected && cur.inputsKey === inputsKey ? cur.selectedRouteId : undefined;
          const keep = keepId ? scored.find((x) => x.route.id === keepId) : undefined;
          const selected = keep ?? scored[0];
          const plan = selected ? engine.buildDrivePlan(selected.route, v, now.style, now.prices, now.signals) : undefined;
          const fetchedAt = new Date().toISOString();
          set({
            routes: {
              status: 'ready',
              response: { candidates, fetchedAt, trafficSource: activeDepartAt ? 'tomtom-predicted' : 'tomtom-live', warnings: [] },
              scored,
              selectedRouteId: selected?.route.id,
              userSelected: Boolean(keep),
              lastFetchedAt: fetchedAt,
              inputsKey,
              fetchedFor: activeReqSig,
              streaming: true,
            },
            plan,
            trafficNotice: undefined,
            step: now.step === 'route' ? 'plan' : now.step,
          });
          if (canTwoPhase && provisional.length === 1) requestEnrichment([c], activeDepartAt, inputsKey);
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
            const keptExisting = existing.candidates.filter((c) => !replaced.has(c.flavor));
            const merged = [...keptExisting, ...fetched.candidates];
            response = {
              ...fetched,
              candidates: merged,
              warnings: [...new Set([...existing.warnings, ...fetched.warnings])],
            };
          }
          // Geometry the app already enriched (an unchanged road on refresh, a streamed route) gets it back at once.
          const enrichWarnings = new Set(response.warnings);
          const candidates = response.candidates.map((c) => {
            const m = withCachedEnrichment(c, activeDepartAt);
            if (m !== c) for (const w of getEnrichment(geometryKey(c, activeDepartAt))?.warnings ?? []) enrichWarnings.add(w);
            return m;
          });
          response = { ...response, candidates, warnings: [...enrichWarnings] };

          // Re-read everything the user may have changed while the request was in flight
          // (style slider, prices, a route they picked) so a late response never reverts it.
          const now = get();
          const v = now.vehicle ?? activeVehicle;
          const scored = engine.scoreRoutes(response.candidates, v, now.style, now.prices, now.signals);
          const best = scored[0];
          const cur = now.routes;
          const curSelected = cur.scored.find((s) => s.route.id === cur.selectedRouteId);
          const keep =
            cur.userSelected && (isRefresh || cur.streaming)
              ? (cur.streaming ? scored.find((s) => s.route.id === cur.selectedRouteId) : undefined) ??
                scored.find((s) => routeKey(s) === routeKey(curSelected))
              : undefined;
          const selected = keep ?? best;
          const plan = selected ? engine.buildDrivePlan(selected.route, v, now.style, now.prices, now.signals) : undefined;

          // A new (non-refresh) plan starts with a clean slate.
          let trafficNotice: TrafficNotice | undefined = isRefresh ? now.trafficNotice : undefined;
          if (isRefresh && !silent && prevBest && best) {
            const at = new Date().toISOString();
            const completeness = (r: ScoredRoute['route'] | undefined) =>
              r?.trafficControls === undefined ? 'none' : (r.trafficControlsUnknownSpans?.length ?? 0) > 0 ? 'partial' : 'full';
            const hadControls = (s: ScoredRoute) => completeness(curBefore.scored.find((o) => routeKey(o) === routeKey(s))?.route);
            const hasControls = (s: ScoredRoute) => completeness(scored.find((o) => routeKey(o) === routeKey(s))?.route);
            const controlsChanged = [best, prevBest].some((s) => hadControls(s) !== hasControls(s));
            if (routeKey(best) !== routeKey(prevBest) && controlsChanged) {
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
              const delta = best.route.trafficDelayS - prevBest.route.trafficDelayS;
              if (Math.abs(delta) >= 120) {
                trafficNotice = {
                  at,
                  kind: 'delay-changed',
                  message: `Traffic ${delta > 0 ? 'worsened' : 'eased'}: ${Math.round(Math.abs(delta) / 60)} min ${delta > 0 ? 'more' : 'less'} delay on "${best.route.label}". Your drive plan was updated.`,
                };
              }
            }
          }

          const needEnrich = canTwoPhase ? response.candidates.filter((c) => needsEnrichment(c, activeDepartAt)) : [];
          if (!needEnrich.length && now.vehicle?.id === activeVehicle.id) setSessionCached(activeSKey, response, activeReqSig);

          set({
            routes: {
              status: 'ready',
              response,
              scored,
              selectedRouteId: selected?.route.id,
              userSelected: Boolean(keep),
              lastFetchedAt: response.fetchedAt,
              inputsKey,
              fetchedFor: activeReqSig,
              streaming: false,
            },
            plan,
            trafficNotice,
            // Only jump to the plan if the user is still waiting on the route step.
            step: !isRefresh && get().step === 'route' ? 'plan' : get().step,
          });

          if (needEnrich.length) enrichSelectedFirst(needEnrich, selected?.route.id, activeDepartAt, inputsKey);
        } catch (err) {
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
        const { vehicle, style, prices, signals, routes } = get();
        if (!vehicle || !routes.response) return;
        const keep = routes.userSelected || opts?.keepSelection;
        const input: PlanComputeInput = {
          candidates: routes.response.candidates,
          vehicle,
          style,
          prices,
          signals,
          ...(keep && routes.selectedRouteId ? { preferRouteId: routes.selectedRouteId } : {}),
        };
        const apply = (r: PlanComputeResult) =>
          set({ routes: { ...get().routes, scored: r.scored, selectedRouteId: r.selectedRouteId }, plan: r.plan });
        const token = ++restyleToken;
        const runWith = (engine: PlanEngine) => {
          if (!engine.planWorkerAvailable()) return apply(engine.computePlanSync(input));
          // Off the main thread: sliders and inputs stay responsive while every candidate is re-scored.
          void engine.computePlan(input).then(
            (r) => {
              const cur = get();
              // A newer edit, a new response or enrichment already re-planned with fresher inputs.
              if (token !== restyleToken || cur.routes.response?.candidates !== input.candidates) return;
              if (cur.vehicle !== vehicle || cur.style !== style || cur.prices !== prices || cur.signals !== signals) return;
              // The user picked a route meanwhile (selectRoute already planned it with these inputs): keep their pick.
              if (cur.routes.selectedRouteId !== routes.selectedRouteId || cur.routes.userSelected !== routes.userSelected) {
                return set({ routes: { ...cur.routes, scored: r.scored } });
              }
              apply(r);
            },
            () => undefined,
          );
        };
        if (planEngine) runWith(planEngine);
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
        set({
          routes: { ...routes, selectedRouteId: routeId, userSelected: routeId !== routes.scored[0]?.route.id },
          plan: planEngine.buildDrivePlan(chosen.route, vehicle, style, prices, signals),
        });
      },
      planDrive: async (drive) => {
        const trip = driveTrip(drive);
        if (!trip) return false;
        const { path, waypoints } = trip;
        const start = path[0];
        const end = path[path.length - 1];
        const token = ++planDriveToken;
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
        const { vehicle, style, prices, signals, departAt } = get();
        if (!engine || !vehicle || !engine.isInUnitedStates(start) || !engine.isInUnitedStates(end)) {
          // Fall back to standard validation/error UI on the route step.
          get().setWaypoints(waypoints);
          get().setFixedPath(path);
          get().setStep('route');
          await get().planRoutes();
          const s = get();
          return s.routes.status === 'ready' && Boolean(s.plan) && s.routes.inputsKey === planInputsKey(s) && !isPlanStale(s);
        }

        // Fast path: reuse the already-acquired route geometry + elevation immediately (0 ms re-routing!)
        // instead of throwing it away and re-running TomTom supportingPoints / OSRM followPathWithOsrm.
        inflight?.abort();
        inflight = undefined;
        inflightSig = undefined;
        cancelRoutePrefetch();

        // Stop signs, lights and elevation prefetched while the drive was on screen apply at once.
        const candidate = withCachedEnrichment(trip.candidate, departAt);
        const fetchedAt = new Date().toISOString();
        const response: RouteResponse = {
          candidates: [candidate],
          fetchedAt,
          trafficSource: candidate.dataSource === 'tomtom' ? (departAt ? 'tomtom-predicted' : 'tomtom-live') : 'simulated',
          warnings: candidate === trip.candidate ? [] : [...(getEnrichment(geometryKey(candidate, departAt))?.warnings ?? [])],
        };
        const nextInputsKey = planInputsKey({ waypoints, fixedPath: path, departAt });
        const scored = engine.scoreRoutes([candidate], vehicle, style, prices, signals);
        const selected = scored[0];
        const plan = selected ? engine.buildDrivePlan(selected.route, vehicle, style, prices, signals) : undefined;
        if (!selected || !plan) return false;

        set({
          waypoints,
          fixedPath: path,
          routes: {
            status: 'ready',
            response,
            scored,
            selectedRouteId: selected.route.id,
            userSelected: false,
            lastFetchedAt: fetchedAt,
            inputsKey: nextInputsKey,
            fetchedFor: requestSignature(style),
          },
          plan,
          trafficNotice: undefined,
          step: 'plan',
        });

        // Enrich traffic controls (and elevation if missing) in the background without blocking navigation.
        abortEnrichment(nextInputsKey);
        requestEnrichment([candidate], departAt, nextInputsKey);
        return true;
      },

      prefetchDriveEnrichment: (drive) => {
        if (!prefetchEnabled || prefetchDisallowed() || (typeof document !== 'undefined' && document.hidden)) return;
        // Only while browsing drives: a drive still queued when the user plans another one (or leaves) is dropped.
        if (get().step !== 'drives') {
          driveEnrichQueued = undefined;
          return;
        }
        if (driveEnrichBusy) {
          driveEnrichQueued = drive;
          return;
        }
        driveEnrichQueued = undefined; // an older queued drive (still waiting for the tab) is superseded by this one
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
          get().prefetchDriveEnrichment(next);
        };
        void done.finally(() => {
          if (generation !== driveEnrichGeneration) return;
          driveEnrichBusy = false;
          drain();
        });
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
  const pts = s.waypoints.filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lng)).map((w) => `${w.lat.toFixed(5)},${w.lng.toFixed(5)}`);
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

// A function declaration (hoisted): persist hydrates synchronously inside create() above, before any
// module-level const below it is initialised. A `const` here made every reload drop the saved state.
function finite(x: unknown, lo = -Infinity, hi = Infinity): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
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
      st.exhilaration,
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
// Recovering from a code chunk that failed to load (see src/lazyImport.ts)
// ---------------------------------------------------------------------------

const RELOAD_TRIP_KEY = 'throttle-coach.reload-trip.v1';
const RELOADED_AT_KEY = 'throttle-coach.chunk-reload-at.v1';
/** A restore older than this belongs to some earlier visit. */
const RELOAD_TRIP_MAX_AGE_MS = 2 * 60_000;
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
    saveTripForReload(opts.autoPlan);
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
  try {
    window.sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

/** One reachability check at a time (a second caller just doesn't reload). */
let reloadCheck: Promise<boolean> | undefined;

function saveTripForReload(autoPlan?: boolean): boolean {
  const s = useAppStore.getState();
  const trip: ReloadTrip = {
    at: Date.now(),
    step: s.step,
    waypoints: s.waypoints.filter(isPoint),
    ...(s.fixedPath?.length ? { fixedPath: s.fixedPath } : {}),
    ...(s.departAt ? { departAt: s.departAt } : {}),
    ...(s.departTimeZone ? { departTimeZone: s.departTimeZone } : {}),
    ...(autoPlan ? { autoPlan: true } : {}),
  };
  try {
    window.sessionStorage.setItem(RELOAD_TRIP_KEY, JSON.stringify(trip));
    return true;
  } catch {
    return false;
  }
}

/** After a recovery reload: put the trip and step back (and plan, when that is what the user was doing). */
export function restoreTripAfterReload(): void {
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
    ? t.waypoints.filter(
        (w): w is Waypoint =>
          isPoint(w) && typeof w.id === 'string' && typeof w.label === 'string' && typeof w.kind === 'string',
      )
    : [];
  const fixedPath = Array.isArray(t.fixedPath) && t.fixedPath.every(isPoint) && t.fixedPath.length >= 2 ? t.fixedPath : undefined;
  const departAt = typeof t.departAt === 'string' && Number.isFinite(Date.parse(t.departAt)) ? t.departAt : undefined;
  const store = useAppStore.getState();
  if (!store.vehicle) return;
  const departTimeZone = departAt && typeof t.departTimeZone === 'string' ? t.departTimeZone : undefined;
  if (waypoints.length || fixedPath) useAppStore.setState({ waypoints, fixedPath, departAt, departTimeZone });
  const step = STEPS.includes(t.step as Step) ? (t.step as Step) : 'vehicle';
  // A plan isn't kept across the reload: go back to the route step and re-plan.
  store.setStep(step === 'plan' ? 'route' : step);
  if ((t.autoPlan || step === 'plan') && !tripBasicProblem(useAppStore.getState())) void useAppStore.getState().planRoutes();
}

if (typeof window !== 'undefined') restoreTripAfterReload();
