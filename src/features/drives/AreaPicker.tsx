/** Area picker for the Spirited drives finder: center (typeahead / location / map click), radius, options (WORKSTREAM D). */
import { useId, type FormEvent, type ReactNode } from 'react';
import { DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import type { GeoBounds, Waypoint } from '../../shared/types';
import { AddressInput } from '../route/AddressInput';
import { LocateIcon } from '../route/LocateIcon';
import { RadioSeg } from '../../shell/RadioSeg';
import { SwitchRow } from '../../shell/SwitchRow';
import '../route/RoutePlanner.css';
import { boundsSizeLabel } from './driveFormat';
import type { DriveCenter } from './drivesStore';

export const OUTSIDE_US_MESSAGE = 'Finding drives works only inside the United States.';

const RADII = DRIVE_RADIUS_PRESETS_MI.map((mi) => [String(mi), `${mi} mi`] as const);

export interface AreaPickerProps {
  center?: DriveCenter;
  /** A drawn box (adjusted); replaces the radius presets. */
  bounds?: GeoBounds;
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
  onClearBounds: () => void;
  onAvoidUnpaved: (on: boolean) => void;
  onStartAtCenter: (on: boolean) => void;
  onLocate: () => void;
  onFind: () => void;
  /** In place of the button at the end. */
  foot?: ReactNode;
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
        label="Around"
        value={value}
        error={p.centerError}
        placeholder="Town, address or place"
        disabled={p.loading}
        onSelect={(r) => p.onCenter({ lat: r.lat, lng: r.lng, label: r.label })}
        onClear={() => p.onCenter(undefined)}
        actions={
          <button
            type="button"
            className="btn icon"
            onClick={p.onLocate}
            disabled={p.locating || p.loading}
            aria-label="Use my location"
            title="Use my location"
          >
            {p.locating ? <span className="spinner" aria-hidden /> : <LocateIcon />}
          </button>
        }
      />
      {p.locationOff && <p className="muted">Location access is off. Type a place or pick one on the map instead.</p>}

      {p.bounds ? (
        <div className="row between gap-sm">
          <p>
            <strong>Drawn area</strong>, about {boundsSizeLabel(p.bounds)}
          </p>
          <button type="button" className="btn sm" onClick={p.onClearBounds} disabled={p.loading}>
            Clear drawn area
          </button>
        </div>
      ) : (
        <fieldset className="rp-fieldset" disabled={p.loading}>
          <legend className="label" id={`${uid}-radius`}>
            Within
          </legend>
          <RadioSeg labelledBy={`${uid}-radius`} options={RADII} value={String(p.radiusMi)} onChange={(mi) => p.onRadius(Number(mi))} />
        </fieldset>
      )}

      <SwitchRow title="Paved roads only" checked={p.avoidUnpaved} disabled={p.loading} onChange={p.onAvoidUnpaved} />
      {!p.bounds && (
        <SwitchRow
          title="Start right here"
          detail="Otherwise a drive may start elsewhere in the area"
          checked={p.startAtCenter}
          disabled={p.loading}
          onChange={p.onStartAtCenter}
        />
      )}

      {p.foot ?? (
        <button type="submit" className="btn primary sd-go" disabled={!p.canFind || p.loading}>
          Find drives
        </button>
      )}
      {!p.center && !p.foot && <p className="muted">Type a place, use your location, pick a spot on the map, or draw an area on it.</p>}
    </form>
  );
}
