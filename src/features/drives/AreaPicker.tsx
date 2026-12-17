/** Area picker for the Spirited drives finder: center (typeahead / location / map click), radius, options (WORKSTREAM D). */
import { useId, type FormEvent } from 'react';
import { DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { haversineM } from '../../shared/geo';
import { metersToMiles } from '../../shared/units';
import type { GeoBounds, Waypoint } from '../../shared/types';
import { AddressInput } from '../route/AddressInput';
import { LocateIcon } from '../route/LocateIcon';
import '../route/RoutePlanner.css';
import type { DriveCenter } from './drivesStore';
import { Tip } from './PreferencesPanel';

export const OUTSIDE_US_MESSAGE = 'Spirited-drive search works only inside the United States.';

/** "about 18 × 11 mi": the drawn box's east-west and north-south extent. */
export function boundsSizeLabel(b: GeoBounds): string {
  const midLat = (b.south + b.north) / 2;
  const midLng = (b.west + b.east) / 2;
  const w = metersToMiles(haversineM({ lat: midLat, lng: b.west }, { lat: midLat, lng: b.east }));
  const h = metersToMiles(haversineM({ lat: b.south, lng: midLng }, { lat: b.north, lng: midLng }));
  return `about ${Math.max(1, Math.round(w))} × ${Math.max(1, Math.round(h))} mi`;
}

export interface AreaPickerProps {
  center?: DriveCenter;
  /** A drawn box (adjusted); replaces the radius presets. */
  bounds?: GeoBounds;
  /** The map is waiting for the user to drag out a box. */
  drawing: boolean;
  /** Inline error for the center (outside the US). */
  centerError?: string;
  radiusMi: number;
  avoidUnpaved: boolean;
  startAtCenter: boolean;
  loading: boolean;
  locating: boolean;
  locationOff: boolean;
  canFind: boolean;
  onCenter: (center: DriveCenter | undefined) => void;
  onRadius: (mi: number) => void;
  onStartDrawing: () => void;
  onCancelDrawing: () => void;
  onClearBounds: () => void;
  onAvoidUnpaved: (on: boolean) => void;
  onStartAtCenter: (on: boolean) => void;
  onLocate: () => void;
  onFind: () => void;
}

export function AreaPicker(p: AreaPickerProps) {
  const uid = useId();
  const value: Waypoint = {
    id: 'drive-center',
    kind: 'start',
    label: p.center?.label ?? '',
    lat: p.center?.lat ?? NaN,
    lng: p.center?.lng ?? NaN,
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (p.canFind && !p.loading) p.onFind();
  };

  return (
    <form className="sd-form stack" onSubmit={submit} noValidate aria-label="Search area">
      <AddressInput
        label="Center of the area"
        value={value}
        error={p.centerError}
        placeholder="Address, town or place (or click the map)"
        disabled={p.loading}
        onSelect={(r) => p.onCenter({ lat: r.lat, lng: r.lng, label: r.label })}
        onClear={() => p.onCenter(undefined)}
        actions={
          // The tooltip repeats the button's name, so it isn't also wired up as its description.
          <Tip text="Use my location">
            {() => (
              <button
                type="button"
                className="btn icon sd-locate"
                onClick={p.onLocate}
                disabled={p.locating || p.loading}
                aria-label="Use my location"
              >
                {p.locating ? <span className="spinner" aria-hidden /> : <LocateIcon />}
              </button>
            )}
          </Tip>
        }
      />
      {p.locationOff && <p className="subtle">Location access is off. Type a place or click the map instead.</p>}

      <div className="stack gap-xs">
        <button
          type="button"
          className="btn sd-draw"
          onClick={p.drawing ? p.onCancelDrawing : p.onStartDrawing}
          disabled={p.loading}
        >
          {p.drawing ? 'Cancel drawing' : 'Draw area on map'}
        </button>
        {p.drawing && (
          <p className="alert info" role="status">
            Drag on the map to draw the area to search. Press Escape to cancel.
          </p>
        )}
      </div>

      {p.bounds ? (
        <div className="sd-drawn row gap-sm">
          <p className="sd-grow">
            <strong>Drawn area</strong> · {boundsSizeLabel(p.bounds)}
          </p>
          <button type="button" className="btn sm" onClick={p.onClearBounds} disabled={p.loading}>
            Clear drawn area
          </button>
        </div>
      ) : (
        <fieldset className="sd-fieldset stack gap-xs" disabled={p.loading}>
          <legend className="eyebrow">Search radius</legend>
          <div className="sd-seg" role="radiogroup" aria-label="Search radius in miles">
            {DRIVE_RADIUS_PRESETS_MI.map((mi) => (
              <label key={mi} className={`sd-seg-opt ${p.radiusMi === mi ? 'is-on' : ''}`}>
                <input type="radio" name={`${uid}-radius`} value={mi} checked={p.radiusMi === mi} onChange={() => p.onRadius(mi)} />
                {mi} mi
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <label className="row gap-sm toggle">
        <input type="checkbox" checked={p.avoidUnpaved} disabled={p.loading} onChange={(e) => p.onAvoidUnpaved(e.target.checked)} />
        <span>Avoid unpaved roads</span>
      </label>

      {!p.bounds && (
        <label className="row gap-sm toggle">
          <input type="checkbox" checked={p.startAtCenter} disabled={p.loading} onChange={(e) => p.onStartAtCenter(e.target.checked)} />
          <span>Start loops at this location</span>
        </label>
      )}

      <button type="submit" className="btn primary sd-go" disabled={!p.canFind || p.loading}>
        Find spirited drives
      </button>
      {!p.center && <span className="subtle">Pick a center first: type a place, use your location, click the map, or draw an area.</span>}
    </form>
  );
}
