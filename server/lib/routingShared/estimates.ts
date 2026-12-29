/**
 * Rough fuel-use estimate (for labeling fallback eco candidates), curviness,
 * and short FNV-1a string hashing.
 */
import type { RouteCandidate, RoutePoint, VehicleProfile } from '../../../src/shared/types';
import { resample } from './geometry';

function consumptionAt(curve: VehicleProfile['constantSpeedConsumption'], speedKmh: number): number {
  if (!curve.length) return 8;
  if (speedKmh <= curve[0].speedKmh) return curve[0].per100km;
  for (let i = 1; i < curve.length; i++) {
    if (speedKmh <= curve[i].speedKmh) {
      const a = curve[i - 1];
      const b = curve[i];
      const t = (speedKmh - a.speedKmh) / (b.speedKmh - a.speedKmh || 1);
      return a.per100km + (b.per100km - a.per100km) * t;
    }
  }
  return curve[curve.length - 1].per100km;
}

/** Steady-speed consumption over the route at ~95% of each section's limit, plus a stop penalty. */
export function roughFuelUse(route: RouteCandidate, vehicle: VehicleProfile | undefined): number {
  const curve = vehicle?.constantSpeedConsumption ?? [];
  let units = 0;
  for (const s of route.speedLimits) {
    const km = (s.endDistanceM - s.startDistanceM) / 1000;
    units += (km * consumptionAt(curve, s.limitMs * 3.6 * 0.95)) / 100;
  }
  // Each stop costs roughly the energy of ~250 m at 50 km/h.
  units += (route.maneuvers.filter((m) => m.likelyStop).length * 0.25 * consumptionAt(curve, 50)) / 100;
  // Traffic delay idling/creeping: ~0.6 L/h for ICE.
  units += (route.trafficDelayS / 3600) * (vehicle?.fuel.unit === 'kWh' ? 1.5 : 0.6);
  return units;
}

/** Heading change per km (degrees/km), a cheap curviness measure. */
export function curviness(points: readonly RoutePoint[]): number {
  const samples = resample(points, 50);
  let turn = 0;
  for (let i = 2; i < samples.length; i++) {
    const b1 = Math.atan2(samples[i - 1].lng - samples[i - 2].lng, samples[i - 1].lat - samples[i - 2].lat);
    const b2 = Math.atan2(samples[i].lng - samples[i - 1].lng, samples[i].lat - samples[i - 1].lat);
    let d = Math.abs(b2 - b1);
    if (d > Math.PI) d = 2 * Math.PI - d;
    turn += (d * 180) / Math.PI;
  }
  const km = (points.at(-1)?.distanceM ?? 0) / 1000;
  return km > 0 ? turn / km : 0;
}

/** Stable short hash for cache keys / ids. */
export function hashString(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

