/** Pure display helpers for the Spirited drives UI (WORKSTREAM D). */
import { bearingDeg, haversineM } from '../../shared/geo';
import { formatMiles } from '../../shared/units';
import type { DriveFit, DriveHighlight, DriveHighlightKind, DrivingCue, LatLng, RoadCharacter, SpiritedDrive } from '../../shared/types';

export const REMOTE_START_THRESHOLD_M = 800;

const COMPASS_8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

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

/** Fit badge class: high fit is "fun", middling "ok", low "warn". */
export function fitBadgeClass(score: number): 'fun' | 'ok' | 'warn' {
  return score >= 75 ? 'fun' : score >= 50 ? 'ok' : 'warn';
}

export const HIGHLIGHT_LABEL: Record<DriveHighlightKind, string> = {
  twisty: 'Twisty',
  sweepers: 'Sweepers',
  climb: 'Climb',
  descent: 'Descent',
  'open-road': 'Open road',
};

/** Highlights as map markers: fun-star for the road-character kinds, hill glyphs for climbs and descents. */
export function highlightCues(drive: SpiritedDrive): DrivingCue[] {
  return drive.highlights.map((h: DriveHighlight, i) => ({
    id: `${drive.id}-hl-${i}`,
    kind: h.kind === 'climb' ? 'hill-climb' : h.kind === 'descent' ? 'hill-descent' : 'fun',
    atDistanceM: h.startDistanceM,
    endDistanceM: h.endDistanceM,
    lat: h.lat,
    lng: h.lng,
    title: h.description,
    detail: h.road ? `${HIGHLIGHT_LABEL[h.kind]} on ${h.road}.` : `${HIGHLIGHT_LABEL[h.kind]} stretch.`,
  }));
}

/** Drives ordered by their fit rank; drives without a fit (should not happen) go last in server order. */
export function orderByFit(drives: readonly SpiritedDrive[], fits: readonly DriveFit[]): { drive: SpiritedDrive; fit?: DriveFit }[] {
  const fitById = new Map(fits.map((f) => [f.driveId, f] as const));
  return drives
    .map((drive, i) => ({ drive, fit: fitById.get(drive.id), i }))
    .sort((a, b) => (a.fit?.rank ?? Infinity) - (b.fit?.rank ?? Infinity) || a.i - b.i)
    .map(({ drive, fit }) => ({ drive, fit }));
}
