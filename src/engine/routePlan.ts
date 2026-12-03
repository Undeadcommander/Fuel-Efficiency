/**
 * WORKSTREAM C (drive-plan engine) owns this file.
 * STUB: no cues yet. Replace with the speed-profile + cue generator.
 */
import type { DrivePlan, DrivingStyle, Prices, RouteCandidate, VehicleProfile } from '../shared/types';

export function buildDrivePlan(
  route: RouteCandidate,
  _vehicle: VehicleProfile,
  style: DrivingStyle,
  _prices: Prices,
): DrivePlan {
  const empty = { mpg: 0, costUsd: 0, co2Kg: 0 };
  return {
    routeId: route.id,
    style,
    profile: [],
    cues: [],
    estimate: empty,
    baselineEstimate: empty,
    travelTimeS: route.travelTimeS,
    summary: ['STUB drive plan'],
  };
}
