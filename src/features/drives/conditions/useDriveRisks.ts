/**
 * Risk timelines for the drives on screen (recomputed when conditions, car, style, weights or the clock change).
 * Pure engine work (a few ms for a full result set on a desktop); weight changes only re-weigh the evaluated timelines.
 */
import { useEffect, useMemo, useState } from 'react';
import { carTraits, type CarTraits } from '../../../engine/drives/carTraits';
import { roadMetrics } from '../../../engine/drives/fitModel';
import { bestTimes, rawRiskTimeline, weighRisk, type BestTimes, type DriveRisk, type RiskConditions } from '../../../engine/drives/safety/risk';
import { tireAssumption, type TireAssumption } from '../../../engine/drives/safety/tires';
import type { SafetyWeights } from '../../../engine/drives/safety/weights';
import type { DriveFit, DrivingStyle, SpiritedDrive, VehicleProfile } from '../../../shared/types';
import { useConditionsStore } from './conditionsStore';
import { alertsForDrive } from './weatherApi';

export interface DriveRiskView {
  driveId: string;
  timeline: DriveRisk[];
  best?: BestTimes;
  /** Drive time used for the windows, s. */
  timeS: number;
}

export interface DriveRisksResult {
  byDrive: Map<string, DriveRiskView>;
  car?: CarTraits;
  tires?: TireAssumption;
  timeZone?: string;
  /** The clock the timelines were computed at, ms. */
  now: number;
  /** True once a source has answered (ready or failed) or has data to show: before that there is nothing to score. */
  started: boolean;
}

/** A clock that ticks every `ms` (so "now" and "leave now" stay current while the page is open). */
export function useNow(ms = 5 * 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

export function useDriveRisks(
  drives: SpiritedDrive[],
  fits: DriveFit[],
  vehicle: VehicleProfile | undefined,
  style: DrivingStyle,
  weights: SafetyWeights,
): DriveRisksResult {
  const weather = useConditionsStore((s) => s.weather);
  const alerts = useConditionsStore((s) => s.alerts);
  const traffic = useConditionsStore((s) => s.traffic);
  const tick = useNow();
  // Re-anchor "now" when new data lands, too.
  const now = Math.max(tick, weather.at ?? 0, traffic.at ?? 0);

  const settled = (s: { status: string }) => s.status === 'ready' || s.status === 'error';
  // Incidents sent with the drives count: a closure shows even while the forecast is still on its way.
  const started = settled(weather) || settled(traffic) || traffic.data !== undefined;
  const weatherLoading = weather.status === 'loading' && !weather.data;
  const weatherData = weather.data;
  const alertsData = alerts.status === 'error' && !alerts.data ? undefined : alerts.data;
  const alertsFailed = alerts.status === 'error' && !alerts.data;
  const trafficData = traffic.data;

  // Evaluating the conditions is the expensive part; the weights only combine the result, so changing a weight
  // re-weighs the timelines without re-evaluating them.
  const evaluated = useMemo(() => {
    if (!vehicle || !started) return undefined;
    const car = carTraits(vehicle);
    const tires = tireAssumption(vehicle);
    const fitById = new Map(fits.map((f) => [f.driveId, f] as const));
    const raw = drives.map((drive) => {
      const timeS = fitById.get(drive.id)?.timeS ?? drive.route.travelTimeS;
      const cond: RiskConditions = {
        weather: weatherData,
        alerts: alertsFailed ? undefined : (alertsForDrive(alertsData, drive) ?? (alertsData ? [] : undefined)),
        traffic: trafficData,
        now,
        weatherLoading,
      };
      const subject = { drive, metrics: roadMetrics(drive), car, tires, exhilaration: style.exhilaration, timeS };
      return { driveId: drive.id, timeS, timeline: rawRiskTimeline(subject, cond) };
    });
    return { raw, car, tires };
  }, [drives, fits, vehicle, style.exhilaration, weatherData, alertsData, alertsFailed, trafficData, now, started, weatherLoading]);

  return useMemo(() => {
    const byDrive = new Map<string, DriveRiskView>();
    if (!evaluated) return { byDrive, now, started };
    const timeZone = weatherData?.timeZone;
    for (const d of evaluated.raw) {
      const timeline = d.timeline.map((r) => weighRisk(r, weights));
      byDrive.set(d.driveId, { driveId: d.driveId, timeline, best: bestTimes(timeline, timeZone), timeS: d.timeS });
    }
    return { byDrive, car: evaluated.car, tires: evaluated.tires, timeZone, now, started };
  }, [evaluated, weights, weatherData, now, started]);
}
