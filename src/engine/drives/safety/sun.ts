/**
 * Sun position (NOAA's simplified solar equations, accurate to well under a degree) for darkness, dusk and glare.
 * Pure; no network.
 */
import type { LatLng } from '../../../shared/types';

const RAD = Math.PI / 180;

export interface SunPosition {
  /** Degrees above the horizon (negative below). */
  elevationDeg: number;
  /** Compass bearing of the sun, degrees clockwise from north. */
  azimuthDeg: number;
}

export function sunPosition(p: LatLng, t: number): SunPosition {
  const jd = t / 86_400_000 + 2_440_587.5;
  const jc = (jd - 2_451_545) / 36_525;
  const l0 = (280.46646 + jc * (36_000.76983 + jc * 0.0003032)) % 360;
  const m = 357.52911 + jc * (35_999.05029 - 0.0001537 * jc);
  const e = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc);
  const c =
    Math.sin(m * RAD) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) +
    Math.sin(2 * m * RAD) * (0.019993 - 0.000101 * jc) +
    Math.sin(3 * m * RAD) * 0.000289;
  const trueLong = l0 + c;
  const omega = 125.04 - 1934.136 * jc;
  const appLong = trueLong - 0.00569 - 0.00478 * Math.sin(omega * RAD);
  const meanObliq = 23 + (26 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60) / 60;
  const obliq = meanObliq + 0.00256 * Math.cos(omega * RAD);
  const decl = Math.asin(Math.sin(obliq * RAD) * Math.sin(appLong * RAD));
  const y = Math.tan((obliq / 2) * RAD) ** 2;
  const eqTime =
    4 *
    (y * Math.sin(2 * l0 * RAD) -
      2 * e * Math.sin(m * RAD) +
      4 * e * y * Math.sin(m * RAD) * Math.cos(2 * l0 * RAD) -
      0.5 * y * y * Math.sin(4 * l0 * RAD) -
      1.25 * e * e * Math.sin(2 * m * RAD)) /
    RAD;
  const minutesUtc = (((t % 86_400_000) + 86_400_000) % 86_400_000) / 60_000;
  const trueSolarTime = (((minutesUtc + eqTime + 4 * p.lng) % 1440) + 1440) % 1440;
  const hourAngle = trueSolarTime / 4 < 0 ? trueSolarTime / 4 + 180 : trueSolarTime / 4 - 180;
  const lat = p.lat * RAD;
  const cosZen = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(hourAngle * RAD);
  const zenith = Math.acos(Math.min(1, Math.max(-1, cosZen)));
  const elevationDeg = 90 - zenith / RAD;
  const az = Math.acos(Math.min(1, Math.max(-1, (Math.sin(lat) * Math.cos(zenith) - Math.sin(decl)) / (Math.cos(lat) * Math.sin(zenith) || 1e-9)))) / RAD;
  const azimuthDeg = hourAngle > 0 ? (az + 180) % 360 : (540 - az) % 360;
  return { elevationDeg, azimuthDeg };
}

export type LightLevel = 'day' | 'low-sun' | 'twilight' | 'night';

/** Day above 15°, low sun 0-15° (glare possible), civil twilight 0 to -6°, night below. */
export function lightLevel(elevationDeg: number): LightLevel {
  if (elevationDeg >= 15) return 'day';
  if (elevationDeg >= 0) return 'low-sun';
  if (elevationDeg >= -6) return 'twilight';
  return 'night';
}

/** Smallest angle between two compass bearings, degrees (0..180). */
export function bearingGap(a: number, b: number): number {
  const d = Math.abs(((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}

/** True when a low sun sits within ~25° of the direction of travel: it shines straight into the driver's eyes. */
export function glareAt(sun: SunPosition, headingDeg: number): boolean {
  return sun.elevationDeg > 0 && sun.elevationDeg < 15 && bearingGap(sun.azimuthDeg, headingDeg) <= 25;
}
