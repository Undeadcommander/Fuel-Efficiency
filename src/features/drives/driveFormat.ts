/** Pure display helpers for the Spirited drives UI. */
import { REMOTE_START_THRESHOLD_M } from '../../shared/driveConstants';
import { bearingDeg, haversineM } from '../../shared/geo';
import { formatMiles, metersToMiles } from '../../shared/units';
import type { DriveFit, DriveHighlightKind, GeoBounds, LatLng, RoadCharacter, SpiritedDrive } from '../../shared/types';

export { REMOTE_START_THRESHOLD_M };

const COMPASS_8 = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'] as const;

const COUNT_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];

/** "Four good drives", "One drive" ("good" once the best of them suits the car). */
export function drivesTitle(count: number, bestFit: number | undefined): string {
  return `${COUNT_WORDS[count] ?? count} ${count > 0 && (bestFit ?? 0) >= 50 ? 'good ' : ''}${count === 1 ? 'drive' : 'drives'}`;
}

/** "18 × 11 mi": the drawn box's east-west and north-south extent. */
export function boundsSizeLabel(b: GeoBounds): string {
  const midLat = (b.south + b.north) / 2;
  const midLng = (b.west + b.east) / 2;
  const w = metersToMiles(haversineM({ lat: midLat, lng: b.west }, { lat: midLat, lng: b.east }));
  const h = metersToMiles(haversineM({ lat: b.south, lng: midLng }, { lat: b.north, lng: midLng }));
  return `${Math.max(1, Math.round(w))} × ${Math.max(1, Math.round(h))} mi`;
}

/** Plain-English note when a loop starts noticeably away from `origin` (or `drive.startDistanceM`). */
export function remoteStartLabel(drive: SpiritedDrive, origin?: LatLng): string | undefined {
  const startPt = drive.route.points[0];
  const d = origin && startPt ? haversineM(origin, startPt) : drive.startDistanceM;
  if (d === undefined || !Number.isFinite(d) || d <= REMOTE_START_THRESHOLD_M) return undefined;
  let base: string;
  if (origin && startPt) {
    const dir = COMPASS_8[Math.round(bearingDeg(origin, startPt) / 45) % 8];
    base = `Starts ${formatMiles(d)} ${dir}`;
  } else {
    base = `Starts ${formatMiles(d)} away`;
  }
  const road = drive.startRoad?.trim();
  return road ? `${base} on ${road}` : base;
}

export interface CharacterChip {
  id: string;
  label: string;
}

/** "Loop, starts 5.7 mi west on Skyline Blvd". */
export function shapeAndStart(drive: SpiritedDrive, origin?: LatLng): string {
  const start = remoteStartLabel(drive, origin);
  return `${drive.shape === 'loop' ? 'Loop' : 'Out and back'}${start ? `, ${start.charAt(0).toLowerCase()}${start.slice(1)}` : ''}`;
}

/** Plain-English chips for what a drive's roads are like. */
export function characterChips(c: RoadCharacter): CharacterChip[] {
  const chips: CharacterChip[] = [];
  if (c.cornersPerKm >= 0.8 && c.tightCornerShare >= 0.25) chips.push({ id: 'tight', label: 'Tight corners' });
  if (c.cornersPerKm >= 0.5 && c.sweeperShare >= 0.3) chips.push({ id: 'sweepers', label: 'Sweepers' });
  if (c.elevationKnown && (c.elevationGainM >= 400 || c.maxGradePct >= 8)) chips.push({ id: 'climbs', label: 'Big climbs' });
  if (c.ruralShare >= 0.5) chips.push({ id: 'rural', label: 'Rural' });
  if (c.motorwayShare >= 0.15) chips.push({ id: 'motorway', label: 'Some motorway' });
  if (c.urbanShare >= 0.4) chips.push({ id: 'urban', label: 'Urban stretches' });
  if (c.unpavedShare >= 0.03) chips.push({ id: 'unpaved', label: 'Unpaved' });
  return chips;
}

export const HIGHLIGHT_LABEL: Record<DriveHighlightKind, string> = {
  twisty: 'Twisty',
  sweepers: 'Sweepers',
  climb: 'Climb',
  descent: 'Descent',
  'open-road': 'Open road',
};

/** Drives ordered by their fit rank; drives without a fit (should not happen) go last in server order. */
export function orderByFit(drives: readonly SpiritedDrive[], fits: readonly DriveFit[]): { drive: SpiritedDrive; fit?: DriveFit }[] {
  const fitById = new Map(fits.map((f) => [f.driveId, f] as const));
  return drives
    .map((drive, i) => ({ drive, fit: fitById.get(drive.id), i }))
    .sort((a, b) => (a.fit?.rank ?? Infinity) - (b.fit?.rank ?? Infinity) || a.i - b.i)
    .map(({ drive, fit }) => ({ drive, fit }));
}
