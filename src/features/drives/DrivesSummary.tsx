/** The top bar's Area and Mix on Go for a drive. Loaded with that screen, so the bar itself stays small. */
import { useEffect, type ReactNode } from 'react';
import { shortPlace } from '../../shared/placeName';
import type { Popover } from '../../shell/TopBar';
import { boundsSizeLabel } from './driveFormat';
import { useDrivesStore } from './drivesStore';
import { useDrivesUi } from './drivesUiStore';
import { useMixes } from './presetState';

export interface DrivesSummaryProps {
  /** One part of the bar, which opens its panel (DrivesPanel). */
  item: (part: Popover, label: string, value: string) => ReactNode;
  /** The drives' own panel wants this one open. */
  onAsk: (part: Popover) => void;
}

export function DrivesSummary({ item, onAsk }: DrivesSummaryProps) {
  const center = useDrivesStore((s) => s.center);
  const bounds = useDrivesStore((s) => s.bounds);
  const radiusMi = useDrivesStore((s) => s.radiusMi);
  const mixes = useMixes();
  const asked = useDrivesUi((s) => s.askArea);
  useEffect(() => {
    if (!asked) return;
    useDrivesUi.setState({ askArea: false });
    onAsk('area');
  }, [asked, onAsk]);
  const area = !center ? 'Choose an area' : bounds ? `Drawn, ${boundsSizeLabel(bounds)}` : `${radiusMi} mi around ${shortPlace(center.label)}`;
  return (
    <>
      {item('area', 'Area', area)}
      {item('mix', 'Mix', mixes.options.find((o) => o.value === mixes.value)?.label ?? 'Your own')}
    </>
  );
}
