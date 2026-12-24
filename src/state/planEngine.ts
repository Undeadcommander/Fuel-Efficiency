/**
 * Lazy-loaded route scoring, drive-plan generation, worker client, and US boundary checks.
 * Kept in its own chunk so initial boot on the Vehicle step doesn't download or parse the
 * routing/cues/physics/US-boundary code until the user reaches Route, Plan, or Spirited drives.
 */
export { buildDrivePlan } from '../engine/routePlan';
export { scoreRoutes } from '../engine/routeScoring';
export { computePlan, computePlanSync, planWorkerAvailable, planWorkerReady, warmPlanWorker, type PlanComputeInput, type PlanComputeResult } from '../engine/planWorker/client';
export { isInUnitedStates } from '../shared/usBoundary';
