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
import { buildDrivePlan } from '../engine/routePlan';
import { scoreRoutes } from '../engine/routeScoring';
import { DEFAULT_STYLE, thrillLevel, withExhilaration } from '../shared/style';
import { haversineM } from '../shared/geo';
import { DEFAULT_SIGNAL_SETTINGS, sanitizeSignalSettings } from '../shared/signals';
import { isInUnitedStates } from '../shared/usBoundary';
import type {
  DrivePlan,
  DrivingStyle,
  LatLng,
  Prices,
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
  /** `fresh` bypasses the server's short-lived cache (manual "Refresh traffic now"). */
  planRoutes: (opts?: { isRefresh?: boolean; silent?: boolean; fresh?: boolean }) => Promise<void>;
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

/** Identity that survives refetches (provider route ids change every call). */
const routeKey = (s: ScoredRoute | undefined) => (s ? `${s.route.flavor}|${s.route.label}` : '');

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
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
        // Style changes made off the plan step skip the silent re-fetch (see setStyle); catch up when the user
        // comes back to a current plan that was fetched for other avoid/thrill settings.
        const s = get();
        const fetchedFor = inflight ? inflightSig : s.routes.fetchedFor;
        if (step !== 'plan' || !s.routes.response || !fetchedFor || isPlanStale(s)) return;
        if (needsRefetch(fetchedFor, s.style, Boolean(s.fixedPath?.length))) void get().planRoutes({ isRefresh: true, silent: true });
      },
      setVehicle: (vehicle) => {
        set({ vehicle });
        get().restyle();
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
          void get().planRoutes({ isRefresh: true, silent: true });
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
      setWaypoints: (waypoints) => set(clearNoticeIfInputsChanged(get(), { waypoints })),
      setFixedPath: (fixedPath) => set(clearNoticeIfInputsChanged(get(), { fixedPath })),
      setDepartAt: (departAt) => set(clearNoticeIfInputsChanged(get(), { departAt })),
      setDepartTimeZone: (departTimeZone) => set({ departTimeZone }),
      setLocation: (location) => set({ location }),
      setTrafficAutoRefresh: (trafficAutoRefresh) => set({ trafficAutoRefresh }),
      dismissTrafficNotice: () => set({ trafficNotice: undefined }),

      planRoutes: async ({ isRefresh = false, silent = false, fresh = false } = {}) => {
        const { vehicle, style, waypoints, fixedPath, departAt } = get();
        if (!vehicle) {
          set({ routes: { ...get().routes, status: 'error', error: 'Pick your car first.' } });
          return;
        }
        const usable = waypoints.filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lng));
        if (usable.length < 2 && !(fixedPath && fixedPath.length >= 2)) {
          set({ routes: { ...get().routes, status: 'error', error: 'Add a start and a destination.' } });
          return;
        }
        if (!(fixedPath && fixedPath.length >= 2) && usable.length >= 2 && usable.every((p) => haversineM(p, usable[0]) < 30)) {
          set({ routes: { ...get().routes, status: 'error', error: 'The start and destination are the same place. Pick a different destination.' } });
          return;
        }
        const outside = [...usable, ...(fixedPath ?? [])].some((p) => !isInUnitedStates(p));
        if (outside) {
          set({
            routes: {
              ...get().routes,
              status: 'error',
              error: 'Route planning only works inside the United States. Move every stop onto US roads.',
            },
          });
          return;
        }

        inflight?.abort();
        const controller = new AbortController();
        inflight = controller;
        inflightSig = requestSignature(style);
        const before = get().routes;
        const prevBest = before.scored[0];
        const inputsKey = planInputsKey(get());
        set({ routes: { ...before, status: 'loading', error: undefined } });

        try {
          const waypointsForRequest =
            usable.length >= 2 ? usable.map(({ lat, lng }) => ({ lat, lng })) : [fixedPath![0], fixedPath![fixedPath!.length - 1]];
          const response = await api.routes(
            { waypoints: waypointsForRequest, departAt, vehicle, style, fixedPath },
            controller.signal,
            { fresh },
          );
          if (controller.signal.aborted) return;
          // Re-read everything the user may have changed while the request was in flight
          // (style slider, prices, a route they picked) so a late response never reverts it.
          const now = get();
          const v = now.vehicle ?? vehicle;
          const scored = scoreRoutes(response.candidates, v, now.style, now.prices, now.signals);
          const best = scored[0];
          const cur = now.routes;
          const curSelected = cur.scored.find((s) => s.route.id === cur.selectedRouteId);
          const keep = isRefresh && cur.userSelected ? scored.find((s) => routeKey(s) === routeKey(curSelected)) : undefined;
          const selected = keep ?? best;
          const plan = selected ? buildDrivePlan(selected.route, v, now.style, now.prices, now.signals) : undefined;

          // A new (non-refresh) plan starts with a clean slate.
          let trafficNotice: TrafficNotice | undefined = isRefresh ? now.trafficNotice : undefined;
          if (isRefresh && !silent && prevBest && best) {
            const at = new Date().toISOString();
            // Did the best route change only because stop-sign/light data arrived (or went missing) for it?
            // Completeness, not just presence: partial data filling in counts as a data change too.
            const completeness = (r: ScoredRoute['route'] | undefined) =>
              r?.trafficControls === undefined ? 'none' : (r.trafficControlsUnknownSpans?.length ?? 0) > 0 ? 'partial' : 'full';
            const hadControls = (s: ScoredRoute) => completeness(before.scored.find((o) => routeKey(o) === routeKey(s))?.route);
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

          set({
            routes: {
              status: 'ready',
              response,
              scored,
              selectedRouteId: selected?.route.id,
              userSelected: Boolean(keep),
              lastFetchedAt: response.fetchedAt,
              inputsKey,
              fetchedFor: requestSignature(style),
            },
            plan,
            trafficNotice,
            // Only jump to the plan if the user is still waiting on the route step.
            step: !isRefresh && get().step === 'route' ? 'plan' : get().step,
          });
        } catch (err) {
          if (controller.signal.aborted) return;
          const message = err instanceof Error ? err.message : 'Could not plan the route.';
          const cur = get().routes;
          set({
            routes:
              isRefresh && cur.response
                ? // Keep the last good plan usable; auto-refresh keeps trying.
                  { ...cur, status: 'ready', refreshError: message }
                : { ...cur, status: 'error', error: message },
          });
        } finally {
          if (inflight === controller) {
            inflight = undefined;
            inflightSig = undefined;
          }
        }
      },

      cancelPlanning: () => {
        if (!inflight) return;
        inflight.abort();
        inflight = undefined;
        inflightSig = undefined;
        const cur = get().routes;
        set({ routes: { ...cur, status: cur.response ? 'ready' : 'idle', error: undefined } });
      },

      restyle: (opts) => {
        const { vehicle, style, prices, signals, routes } = get();
        if (!vehicle || !routes.response) return;
        const scored = scoreRoutes(routes.response.candidates, vehicle, style, prices, signals);
        const keep = routes.userSelected || opts?.keepSelection;
        const selected = (keep && scored.find((s) => s.route.id === routes.selectedRouteId)) || scored[0];
        set({
          routes: { ...routes, scored, selectedRouteId: selected?.route.id },
          plan: selected ? buildDrivePlan(selected.route, vehicle, style, prices, signals) : undefined,
        });
      },

      selectRoute: (routeId) => {
        const { vehicle, style, prices, signals, routes } = get();
        const chosen = routes.scored.find((s) => s.route.id === routeId);
        if (!vehicle || !chosen) return;
        set({
          routes: { ...routes, selectedRouteId: routeId, userSelected: routeId !== routes.scored[0]?.route.id },
          plan: buildDrivePlan(chosen.route, vehicle, style, prices, signals),
        });
      },
      planDrive: async (drive) => {
        const path = thinPath(drive.route.points);
        if (path.length < 2) return false;
        const start = path[0];
        const end = path[path.length - 1];
        get().setWaypoints([
          { id: `drive-start-${drive.id}`, label: `${drive.name} (start)`, kind: 'start', lat: start.lat, lng: start.lng },
          { id: `drive-end-${drive.id}`, label: `${drive.name} (finish)`, kind: 'end', lat: end.lat, lng: end.lng },
        ]);
        get().setFixedPath(path);
        // The route step shows planning progress, Cancel and any error; planRoutes() moves on to the plan step itself
        // when it succeeds while the user is still waiting there.
        get().setStep('route');
        await get().planRoutes();
        const s = get();
        return s.routes.status === 'ready' && Boolean(s.plan) && s.routes.inputsKey === planInputsKey(s) && !isPlanStale(s);
      },
    }),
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

/** Identity of the trip inputs a plan was made for (points, imported path, departure). */
export function planInputsKey(s: Pick<AppState, 'waypoints' | 'fixedPath' | 'departAt'>): string {
  const pts = s.waypoints.filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lng)).map((w) => `${w.lat.toFixed(5)},${w.lng.toFixed(5)}`);
  const fp = s.fixedPath?.length ? `${s.fixedPath.length}:${s.fixedPath[0].lat.toFixed(5)}:${s.fixedPath[s.fixedPath.length - 1].lng.toFixed(5)}` : '';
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

function mergePersisted(persisted: unknown, current: AppState): AppState {
  const p = (persisted && typeof persisted === 'object' ? persisted : {}) as Partial<AppState>;
  const out: AppState = { ...current };
  if (isUsableVehicle(p.vehicle)) out.vehicle = p.vehicle;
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
