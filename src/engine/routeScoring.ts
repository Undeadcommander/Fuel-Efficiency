/**
 * WORKSTREAM C (drive-plan engine) owns this file.
 * STUB: ranks by travel time. Replace with weighted fuel/time/fun scoring.
 */
import type { DrivingStyle, Prices, RouteCandidate, ScoredRoute, VehicleProfile } from '../shared/types';

export function scoreRoutes(
  candidates: RouteCandidate[],
  _vehicle: VehicleProfile,
  _style: DrivingStyle,
  _prices: Prices,
): ScoredRoute[] {
  return [...candidates]
    .sort((a, b) => a.travelTimeS - b.travelTimeS)
    .map((route, i) => ({
      route,
      fuel: { mpg: 0, costUsd: 0, co2Kg: 0 },
      timeS: route.travelTimeS,
      funScore: 50,
      efficiencyScore: 50,
      totalScore: 100 - i,
      rank: i + 1,
      reasons: ['STUB ranking by travel time'],
    }));
}
