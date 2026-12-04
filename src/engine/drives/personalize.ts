/**
 * Personalizes discovered spirited drives for one car and style (WORKSTREAM D, engine). STUB: replaced by the
 * engine worker. Pure and synchronous; the UI re-runs it whenever the car, style or prices change (no refetch).
 */
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import type { DriveFit, DrivingStyle, Prices, SignalSettings, SpiritedDrive, VehicleProfile } from '../../shared/types';

/** Returns one DriveFit per drive, sorted best fit first (rank 1 first). */
export function personalizeDrives(
  drives: readonly SpiritedDrive[],
  vehicle: VehicleProfile,
  style: DrivingStyle,
  prices: Prices,
  signals: SignalSettings = DEFAULT_SIGNAL_SETTINGS,
): DriveFit[] {
  void vehicle;
  void style;
  void prices;
  void signals;
  return drives.map((d, i) => ({
    driveId: d.id,
    fitScore: d.character.funScore,
    rank: i + 1,
    verdict: d.name,
    reasons: [],
    tips: [],
    cautions: [],
    fuel: { mpg: 0, costUsd: 0, co2Kg: 0 },
    timeS: d.route.travelTimeS,
  }));
}
