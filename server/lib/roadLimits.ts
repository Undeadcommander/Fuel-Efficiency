/** US speed-limit snapping and motorway-name heuristics shared by keyless routing adapters (OSRM, Valhalla). */

export const US_LIMITS_MPH = [15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75] as const;

export const snapLimit = (mph: number): number =>
  US_LIMITS_MPH.reduce((best, v) => (Math.abs(v - mph) < Math.abs(best - mph) ? v : best));

export const MOTORWAY_NAME = /\b(Freeway|Fwy|Expressway|Expy|Interstate|Turnpike|Tpke|Tollway|Thruway|Beltway)\b/i;
