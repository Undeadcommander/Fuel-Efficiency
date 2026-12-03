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
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import { isInUnitedStates } from '../shared/usBoundary';
import type {
  DrivePlan,
  DrivingStyle,
  LatLng,
  Prices,
  RouteResponse,
  ScoredRoute,
  VehicleProfile,
  Waypoint,
} from '../shared/types';

export type Step = 'vehicle' | 'style' | 'route' | 'plan';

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
  lastFetchedAt?: string;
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
  setWaypoints: (waypoints: Waypoint[]) => void;
  setFixedPath: (path: LatLng[] | undefined) => void;
  setDepartAt: (iso: string | undefined) => void;
  setDepartTimeZone: (timeZone: string | undefined) => void;
  setLocation: (location: AppState['location']) => void;
  setTrafficAutoRefresh: (on: boolean) => void;
  dismissTrafficNotice: () => void;
  /** Fetch candidates, score them for the current style, build the plan. */
  planRoutes: (opts?: { isRefresh?: boolean }) => Promise<void>;
  /** Re-score and re-plan locally (no network), e.g. after a style change. */
  restyle: () => void;
  selectRoute: (routeId: string) => void;
}

export const DEFAULT_PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

let inflight: AbortController | undefined;

/** Identity that survives refetches (provider route ids change every call). */
const routeKey = (s: ScoredRoute | undefined) => (s ? `${s.route.flavor}|${s.route.label}` : '');

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      step: 'vehicle',
      style: DEFAULT_STYLE,
      prices: DEFAULT_PRICES,
      waypoints: [],
      location: { status: 'unknown' },
      routes: { status: 'idle', scored: [], userSelected: false },
      trafficAutoRefresh: true,

      setStep: (step) => set({ step }),
      setVehicle: (vehicle) => {
        set({ vehicle });
        get().restyle();
      },
      setStyle: (style) => {
        set({ style: withExhilaration(style, style.exhilaration) });
        get().restyle();
      },
      setExhilaration: (x) => get().setStyle(withExhilaration(get().style, x)),
      setStylePreferences: (prefs) =>
        get().setStyle({ ...get().style, preferences: { ...get().style.preferences, ...prefs } }),
      setPrices: (prices) => {
        set({ prices: { ...get().prices, ...prices } });
        get().restyle();
      },
      setWaypoints: (waypoints) => set({ waypoints }),
      setFixedPath: (fixedPath) => set({ fixedPath }),
      setDepartAt: (departAt) => set({ departAt }),
      setDepartTimeZone: (departTimeZone) => set({ departTimeZone }),
      setLocation: (location) => set({ location }),
      setTrafficAutoRefresh: (trafficAutoRefresh) => set({ trafficAutoRefresh }),
      dismissTrafficNotice: () => set({ trafficNotice: undefined }),

      planRoutes: async ({ isRefresh = false } = {}) => {
        const { vehicle, style, waypoints, fixedPath, departAt, prices } = get();
        if (!vehicle) {
          set({ routes: { ...get().routes, status: 'error', error: 'Pick your car first.' } });
          return;
        }
        const usable = waypoints.filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lng));
        if (usable.length < 2 && !(fixedPath && fixedPath.length >= 2)) {
          set({ routes: { ...get().routes, status: 'error', error: 'Add a start and a destination.' } });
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
        const before = get().routes;
        const prevBest = before.scored[0];
        const prevSelected = before.scored.find((s) => s.route.id === before.selectedRouteId);
        set({ routes: { ...before, status: 'loading', error: undefined } });

        try {
          const waypointsForRequest =
            usable.length >= 2 ? usable.map(({ lat, lng }) => ({ lat, lng })) : [fixedPath![0], fixedPath![fixedPath!.length - 1]];
          const response = await api.routes(
            { waypoints: waypointsForRequest, departAt, vehicle, style, fixedPath },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          const scored = scoreRoutes(response.candidates, vehicle, style, prices);
          const best = scored[0];
          const keep = isRefresh && before.userSelected ? scored.find((s) => routeKey(s) === routeKey(prevSelected)) : undefined;
          const selected = keep ?? best;
          const plan = selected ? buildDrivePlan(selected.route, vehicle, style, prices) : undefined;

          let trafficNotice: TrafficNotice | undefined = get().trafficNotice;
          if (isRefresh && prevBest && best) {
            const at = new Date().toISOString();
            if (routeKey(best) !== routeKey(prevBest)) {
              trafficNotice = {
                at,
                kind: 'route-changed',
                message: `Traffic changed: "${best.route.label}" is now the best route for your style${keep ? ' (you are still on your chosen route)' : ''}.`,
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
            },
            plan,
            trafficNotice,
            step: isRefresh ? get().step : 'plan',
          });
        } catch (err) {
          if (controller.signal.aborted) return;
          set({
            routes: {
              ...get().routes,
              status: 'error',
              error: err instanceof Error ? err.message : 'Could not plan the route.',
            },
          });
        } finally {
          if (inflight === controller) inflight = undefined;
        }
      },

      restyle: () => {
        const { vehicle, style, prices, routes } = get();
        if (!vehicle || !routes.response) return;
        const scored = scoreRoutes(routes.response.candidates, vehicle, style, prices);
        const selected =
          (routes.userSelected && scored.find((s) => s.route.id === routes.selectedRouteId)) || scored[0];
        set({
          routes: { ...routes, scored, selectedRouteId: selected?.route.id },
          plan: selected ? buildDrivePlan(selected.route, vehicle, style, prices) : undefined,
        });
      },

      selectRoute: (routeId) => {
        const { vehicle, style, prices, routes } = get();
        const chosen = routes.scored.find((s) => s.route.id === routeId);
        if (!vehicle || !chosen) return;
        set({
          routes: { ...routes, selectedRouteId: routeId, userSelected: routeId !== routes.scored[0]?.route.id },
          plan: buildDrivePlan(chosen.route, vehicle, style, prices),
        });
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
      partialize: (s) => ({ vehicle: s.vehicle, style: s.style, prices: s.prices, trafficAutoRefresh: s.trafficAutoRefresh }),
    },
  ),
);

/** Refresh interval for live-traffic re-planning while a plan is on screen. */
export const TRAFFIC_REFRESH_MS = 5 * 60 * 1000;
