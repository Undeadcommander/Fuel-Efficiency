/** Pure display helpers for the Spirited drives UI (WORKSTREAM D). */
import type { DriveFit, DriveHighlight, DriveHighlightKind, DrivingCue, RoadCharacter, SpiritedDrive } from '../../shared/types';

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
