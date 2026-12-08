/**
 * Pure plan computation shared by the main thread (sync fallback) and the plan Web Worker.
 * Same selection rule everywhere: the preferred route if present, else the best-scored one.
 */
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import type { DrivePlan, DrivingStyle, Prices, RouteCandidate, ScoredRoute, SignalSettings, VehicleProfile } from '../../shared/types';
import { buildDrivePlan } from '../routePlan';
import { scoreRoutes } from '../routeScoring';

export interface PlanComputeInput {
  candidates: RouteCandidate[];
  vehicle: VehicleProfile;
  style: DrivingStyle;
  prices: Prices;
  signals: SignalSettings;
  /** keep this route selected if present */
  preferRouteId?: string;
}

export interface PlanComputeResult {
  scored: ScoredRoute[];
  selectedRouteId?: string;
  plan?: DrivePlan;
}

export function computePlanSync(input: PlanComputeInput): PlanComputeResult {
  const { candidates, vehicle, style, prices } = input;
  const signals = input.signals ?? DEFAULT_SIGNAL_SETTINGS;
  const scored = scoreRoutes(candidates, vehicle, style, prices, signals);
  const selected = (input.preferRouteId !== undefined && scored.find((s) => s.route.id === input.preferRouteId)) || scored[0];
  return {
    scored,
    selectedRouteId: selected?.route.id,
    plan: selected ? buildDrivePlan(selected.route, vehicle, style, prices, signals) : undefined,
  };
}
