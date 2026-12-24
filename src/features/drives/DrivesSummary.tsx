/** The top bar's Area and Mix on Go for a drive. Loaded with that screen, so the bar itself stays small. */
import { DRIVE_PRESETS } from '../../engine/drives/preferences';
import { shortPlace } from '../../shared/placeName';
import { SummaryItem } from '../../shell/TopBar';
import { boundsSizeLabel } from './driveFormat';
import { useDrivesStore } from './drivesStore';
import { useDrivesUi } from './drivesUiStore';
import { usePresetState } from './presetState';

export function DrivesSummary({ onAct }: { onAct: () => void }) {
  const center = useDrivesStore((s) => s.center);
  const bounds = useDrivesStore((s) => s.bounds);
  const radiusMi = useDrivesStore((s) => s.radiusMi);
  const { value } = usePresetState();
  const { openArea, openPrefs } = useDrivesUi.getState();
  const place = shortPlace(center?.label);
  const area = !center ? 'Choose an area' : bounds ? `Drawn, ${boundsSizeLabel(bounds)}` : `${radiusMi} mi around ${place}`;
  const mix = DRIVE_PRESETS.find((p) => p.id === value)?.label ?? 'Your own';
  const act = (fn: () => void) => () => {
    fn();
    onAct();
  };
  return (
    <>
      <SummaryItem label="Area" value={area} wide onClick={act(openArea)} />
      <SummaryItem label="Mix" value={mix} extra onClick={act(openPrefs)} />
    </>
  );
}
