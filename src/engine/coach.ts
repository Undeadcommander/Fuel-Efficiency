/**
 * WORKSTREAM A (vehicle & coach) owns this file.
 * STUB: replace with the personalized recommendation engine. Keep the signature.
 */
import type { CoachReport, DrivingStyle, VehicleProfile } from '../shared/types';
import { levelById } from '../shared/style';

export function buildCoachReport(vehicle: VehicleProfile, style: DrivingStyle): CoachReport {
  const level = levelById(style.levelId);
  return {
    vehicleId: vehicle.id,
    style,
    headline: `${level.name} driving in your ${vehicle.label}`,
    overview: 'Personalized coaching is coming soon.',
    accelerationGuide: 'Accelerate smoothly.',
    targetCruiseMph: { min: 50, max: 60 },
    expectedMpg: { city: vehicle.ratedCityMpg, highway: vehicle.ratedHighwayMpg, combined: vehicle.ratedCombinedMpg },
    tradeoff: level.tagline,
    tips: [],
  };
}
