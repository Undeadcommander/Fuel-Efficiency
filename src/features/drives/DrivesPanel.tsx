/** The top bar's dropdowns for Go for a drive: where to look, or the mix of roads. */
import { useState } from 'react';
import { isInUnitedStates } from '../../shared/usBoundary';
import { CheckIcon } from '../../shell/icons';
import '../../shell/panelParts.css';
import { useAppStore } from '../../state/store';
import { useLocationGate } from '../route/useLocationGate';
import { AreaPicker, OUTSIDE_US_MESSAGE } from './AreaPicker';
import './drives.css';
import { useDrivesStore } from './drivesStore';
import { useDrivesUi } from './drivesUiStore';
import { openPrefsFromBar, turn } from './panelTurn';
import { useMixes } from './presetState';

export interface DrivesPanelProps {
  part: 'area' | 'mix';
  /** Something was picked: the dropdown can close. */
  onDone: () => void;
}

export function DrivesPanel({ part, onDone }: DrivesPanelProps) {
  return part === 'area' ? <AreaPanel onDone={onDone} /> : <MixPanel onDone={onDone} />;
}

function AreaPanel({ onDone }: { onDone: () => void }) {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  const { center, bounds, radiusMi, avoidUnpaved, startAtCenter, status, setCenter, setRadiusMi, clearBounds, setAvoidUnpaved, setStartAtCenter, startDrawing, search } =
    useDrivesStore();
  const { location, locate } = useLocationGate();
  const [locating, setLocating] = useState(false);
  const loading = status === 'loading';
  const outside = Boolean(center) && !isInUnitedStates(center!);
  const canFind = Boolean(center && vehicle) && !outside;
  /** The drives it is about are in the list, not in Your drives or behind the preferences. */
  const go = (act: () => void) => {
    onDone();
    const { prefsOpen, showList } = useDrivesUi.getState();
    if (prefsOpen) turn(showList, 'back');
    else showList();
    act();
  };
  return (
    <div className="drive-panel">
      <h2 className="sr-only">Where to look for drives</h2>
      <AreaPicker
        center={center}
        bounds={bounds}
        centerError={outside ? OUTSIDE_US_MESSAGE : undefined}
        radiusMi={radiusMi}
        avoidUnpaved={avoidUnpaved}
        startAtCenter={startAtCenter}
        loading={loading}
        locating={locating || location.status === 'locating'}
        locationOff={location.status === 'denied'}
        canFind={canFind}
        onCenter={setCenter}
        onRadius={setRadiusMi}
        onClearBounds={clearBounds}
        onAvoidUnpaved={setAvoidUnpaved}
        onStartAtCenter={setStartAtCenter}
        onLocate={() => {
          setLocating(true);
          void locate().then((p) => {
            setLocating(false);
            if (p) setCenter({ lat: p.lat, lng: p.lng, label: 'Current location' });
          });
        }}
        onFind={() => vehicle && go(() => void search(vehicle, style))}
        foot={
          <>
            {!vehicle && <p className="subtle">Pick your car first.</p>}
            {/* Where the bar has no room for Mix. */}
            <button
              type="button"
              className="tb-row drive-panel-mix"
              disabled={!vehicle}
              onClick={() => {
                openPrefsFromBar();
                onDone();
              }}
            >
              <span className="tb-row-text">Mix and road preferences</span>
            </button>
            <div className="tb-foot">
              <button type="button" disabled={loading || !vehicle} onClick={() => go(startDrawing)}>
                Draw on the map
              </button>
              <button type="submit" className="is-main" disabled={!canFind || loading}>
                Find drives
              </button>
            </div>
          </>
        }
      />
    </div>
  );
}

function MixPanel({ onDone }: { onDone: () => void }) {
  const hasCar = useAppStore((s) => Boolean(s.vehicle));
  const { value, options, pick } = useMixes();
  return (
    <div className="drive-panel">
      <h2 className="sr-only">Mix of roads</h2>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className="tb-row drive-mix"
          aria-pressed={o.value === value}
          onClick={() => {
            pick(o.value);
            onDone();
          }}
        >
          <span className="tb-row-text">
            {o.label}
            <span>{o.note}</span>
          </span>
          <CheckIcon size={18} />
        </button>
      ))}
      <div className="tb-foot">
        <button
          type="button"
          disabled={!hasCar}
          onClick={() => {
            openPrefsFromBar();
            onDone();
          }}
        >
          Road preferences
        </button>
      </div>
    </div>
  );
}
