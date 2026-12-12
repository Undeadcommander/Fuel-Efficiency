/**
 * The stretches of one drive that carry its risk at a given start time, for the map: sun glare, near-freezing high
 * ground, wet tight corners and descents, and live incidents on the drive. Pure.
 */
import { bearingDeg } from '../../../shared/geo';
import { formatTempF } from '../../../shared/units';
import type { DriveConditionsResponse, SpiritedDrive } from '../../../shared/types';
import type { CarTraits } from '../carTraits';
import { incidentsOnDrive, type DriveRisk } from './risk';
import { glareAt, sunPosition } from './sun';
import { hourAt, nearestLocation, type WeatherData } from './weather';

export type RiskSegmentKind = 'glare' | 'freezing' | 'wet-corners' | 'descent' | 'incident';

export interface RiskSegment {
  id: string;
  kind: RiskSegmentKind;
  startDistanceM: number;
  endDistanceM: number;
  severity: 'caution' | 'danger';
  label: string;
}

const STEP_M = 150;
const MIN_RUN_M = 300;
const LAPSE_C_PER_M = 0.0065;

/** Merges flagged sample distances into runs (gaps shorter than one step are bridged). */
function runs(flags: Array<{ d: number; on: boolean }>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let start: number | undefined;
  let last = 0;
  for (const f of flags) {
    if (f.on) {
      if (start === undefined) start = f.d;
      last = f.d;
    } else if (start !== undefined) {
      out.push([start, last + STEP_M / 2]);
      start = undefined;
    }
  }
  if (start !== undefined) out.push([start, last + STEP_M / 2]);
  return out.map(([a, b]) => [Math.max(0, a - STEP_M / 2), b]).filter(([a, b]) => b - a >= MIN_RUN_M) as Array<[number, number]>;
}

export function riskSegments(
  drive: SpiritedDrive,
  risk: DriveRisk,
  car: CarTraits,
  timeS: number,
  weather: WeatherData | undefined,
  traffic: DriveConditionsResponse | undefined,
  now: number,
): RiskSegment[] {
  const pts = drive.route.points;
  const len = Math.max(1, drive.route.lengthM || pts[pts.length - 1]?.distanceM || 1);
  const out: RiskSegment[] = [];
  if (pts.length >= 2) {
    const glare: Array<{ d: number; on: boolean }> = [];
    const cold: Array<{ d: number; on: boolean }> = [];
    let j = 0;
    let coldest: number | undefined;
    for (let d = 0; d <= len; d += STEP_M) {
      while (j < pts.length - 2 && pts[j + 1].distanceM < d) j++;
      const a = pts[j];
      const b = pts[j + 1];
      const t = risk.startT + timeS * 1000 * (d / len);
      glare.push({ d, on: glareAt(sunPosition(a, t), bearingDeg(a, b)) });
      const loc = weather ? nearestLocation(weather, a) : undefined;
      const h = hourAt(loc, t);
      let temp = h?.tempC;
      if (temp !== undefined && loc?.elevationM !== undefined && a.elevationM !== undefined) temp += (loc.elevationM - a.elevationM) * LAPSE_C_PER_M;
      const freezing = temp !== undefined && temp <= 2 && (risk.flags.wet >= 0.15 || risk.flags.snow);
      if (freezing) coldest = coldest === undefined ? temp : Math.min(coldest, temp!);
      cold.push({ d, on: freezing });
    }
    runs(glare).forEach(([s, e], i) =>
      out.push({ id: `glare-${i}`, kind: 'glare', startDistanceM: s, endDistanceM: e, severity: 'caution', label: 'Low sun straight ahead: glare' }),
    );
    runs(cold).forEach(([s, e], i) =>
      out.push({
        id: `freezing-${i}`,
        kind: 'freezing',
        startDistanceM: s,
        endDistanceM: e,
        severity: 'danger',
        label: `Near freezing on a wet road${coldest !== undefined ? ` (about ${formatTempF(coldest)})` : ''}: ice possible`,
      }),
    );
  }

  const slippery = risk.flags.wet >= 0.3 || risk.flags.snow || risk.flags.ice || risk.flags.coldTireLoss >= 0.2;
  drive.highlights.forEach((h, i) => {
    if (h.kind === 'twisty' && slippery) {
      out.push({
        id: `wet-${i}`,
        kind: 'wet-corners',
        startDistanceM: h.startDistanceM,
        endDistanceM: h.endDistanceM,
        severity: risk.flags.ice || risk.flags.snow ? 'danger' : 'caution',
        label: `${risk.flags.wet >= 0.3 ? 'Wet' : 'Low-grip'} tight corners: brake earlier, smooth inputs`,
      });
    } else if (h.kind === 'descent' && (slippery || car.heavy)) {
      out.push({
        id: `descent-${i}`,
        kind: 'descent',
        startDistanceM: h.startDistanceM,
        endDistanceM: h.endDistanceM,
        severity: slippery && car.heavy ? 'danger' : 'caution',
        label: slippery ? 'Descent on a slippery road: low gear, gentle brakes' : 'Long descent in a heavy vehicle: use a low gear so the brakes stay cool',
      });
    }
  });

  // Live incidents describe when they were fetched; they may well be cleared two hours on.
  const fetched = traffic ? Date.parse(traffic.fetchedAt) : NaN;
  const observedAt = Number.isFinite(fetched) ? Math.min(fetched, now) : now;
  if (risk.startT - observedAt < 2 * 3_600_000) {
    incidentsOnDrive(traffic, drive.id).forEach((inc, i) => {
      const at = inc.onDrives.find((o) => o.driveId === drive.id)?.distanceM ?? 0;
      out.push({
        id: `incident-${i}`,
        kind: 'incident',
        startDistanceM: Math.max(0, at - 150),
        endDistanceM: Math.min(len, at + 150),
        severity: inc.category === 'road-closed' || inc.category === 'accident' || inc.category === 'ice' || inc.category === 'flooding' ? 'danger' : 'caution',
        label: inc.description,
      });
    });
  }
  return out.sort((a, b) => a.startDistanceM - b.startDistanceM);
}
