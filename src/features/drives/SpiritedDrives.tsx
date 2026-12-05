/**
 * "Spirited drives" section (WORKSTREAM D, UI): pick an area (center + radius), find fun driving loops there and see
 * how well each suits the user's specific car at their current style. Discovery state lives in drivesStore;
 * personalization is re-run locally (useMemo) whenever the car, style, prices or signal settings change.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { personalizeDrives } from '../../engine/drives/personalize';
import { DRIVE_RADIUS_PRESETS_MI } from '../../shared/api';
import { levelById } from '../../shared/style';
import { milesToMeters } from '../../shared/units';
import { isInUnitedStates } from '../../shared/usBoundary';
import type { LatLng, SpiritedDrive, Waypoint } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { RouteMap } from '../map/RouteMap';
import { prefersReducedMotion } from '../map/mapEnv';
import { reverseGeocode } from '../route/geocodeApi';
import { useLocationGate } from '../route/useLocationGate';
import { AreaPicker, OUTSIDE_US_MESSAGE } from './AreaPicker';
import { DriveCard } from './DriveCard';
import { highlightCues, orderByFit } from './driveFormat';
import { useDrivesStore, type DriveCenter } from './drivesStore';
import './drives.css';

const DATA_SOURCE_NOTE = {
  tomtom: 'Roads found with TomTom "thrilling" route planning.',
  osm: 'Roads found with OpenStreetMap routing (no live traffic).',
} as const;

export function SpiritedDrives() {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  const prices = useAppStore((s) => s.prices);
  const signals = useAppStore((s) => s.signals);
  const setStep = useAppStore((s) => s.setStep);
  const planDrive = useAppStore((s) => s.planDrive);

  const { center, radiusMi, avoidUnpaved, status, response, error, selectedDriveId } = useDrivesStore();
  const { setCenter, setRadiusMi, setAvoidUnpaved, select, search, cancel } = useDrivesStore.getState();

  const [planningId, setPlanningId] = useState<string>();
  const [locating, setLocating] = useState(false);
  const mapRef = useRef<HTMLDivElement>(null);

  const { location, locate } = useLocationGate({
    onAutoLocated: (p) => {
      if (!useDrivesStore.getState().center && isInUnitedStates(p)) setCenter({ ...p, label: 'Current location' });
    },
  });

  /** Sets the center now and swaps in a street-level label when the reverse geocode comes back. */
  const placeCenter = useCallback(
    (p: LatLng, label: string, refine: boolean) => {
      setCenter({ lat: p.lat, lng: p.lng, label });
      if (!refine) return;
      void reverseGeocode(p).then(
        (r) => {
          const now = useDrivesStore.getState().center;
          if (now && now.lat === p.lat && now.lng === p.lng && r.label) setCenter({ ...now, label: r.label });
        },
        () => undefined,
      );
    },
    [setCenter],
  );

  const onLocate = async () => {
    setLocating(true);
    const p = await locate();
    setLocating(false);
    if (p) placeCenter(p, 'Current location', false);
  };

  const fits = useMemo(
    () => (vehicle && response ? personalizeDrives(response.drives, vehicle, style, prices, signals) : []),
    [vehicle, response, style, prices, signals],
  );
  const ordered = useMemo(() => (response ? orderByFit(response.drives, fits) : []), [response, fits]);

  const selectedDrive: SpiritedDrive | undefined = useMemo(
    () => (ordered.find((o) => o.drive.id === selectedDriveId) ?? ordered[0])?.drive,
    [ordered, selectedDriveId],
  );
  const cues = useMemo(() => (selectedDrive ? highlightCues(selectedDrive) : []), [selectedDrive]);
  const routes = useMemo(() => ordered.map((o) => o.drive.route), [ordered]);

  // A new car or a new result set must not keep a card selected that no longer exists.
  useEffect(() => {
    if (selectedDriveId && !ordered.some((o) => o.drive.id === selectedDriveId)) select(undefined);
  }, [ordered, selectedDriveId, select]);

  if (!vehicle) {
    return (
      <section className="card stack" aria-labelledby="sd-title">
        <h2 id="sd-title">Spirited drives</h2>
        <p className="muted">Pick your car first: spirited-drive suggestions are ranked for your specific car.</p>
        <div>
          <button type="button" className="btn primary" onClick={() => setStep('vehicle')}>
            Pick your car
          </button>
        </div>
      </section>
    );
  }

  const carName = `${vehicle.selection.year} ${vehicle.selection.make} ${vehicle.selection.model}`;
  const outside = center ? !isInUnitedStates(center) : false;
  const loading = status === 'loading';
  const canFind = Boolean(center) && !outside;
  const waypoints: Waypoint[] = center ? [{ id: 'drive-center', kind: 'start', label: center.label, lat: center.lat, lng: center.lng }] : [];
  const area = center ? { center: { lat: center.lat, lng: center.lng }, radiusM: milesToMeters(radiusMi) } : undefined;
  const searched = response?.area;
  const stale =
    Boolean(response && searched && center) &&
    (Math.abs(searched!.lat - center!.lat) > 1e-6 || Math.abs(searched!.lng - center!.lng) > 1e-6 || Math.abs(searched!.radiusM - milesToMeters(radiusMi)) > 100);

  const find = () => void search(vehicle, style);

  const showOnMap = (id: string) => {
    select(id);
    mapRef.current?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
  };

  const plan = async (drive: SpiritedDrive) => {
    setPlanningId(drive.id);
    try {
      await planDrive(drive);
    } finally {
      setPlanningId(undefined);
    }
  };

  const maxPreset = DRIVE_RADIUS_PRESETS_MI[DRIVE_RADIUS_PRESETS_MI.length - 1];

  return (
    <section className="card sd stack" aria-labelledby="sd-title">
      <div className="stack gap-xs">
        <h2 id="sd-title">Spirited drives</h2>
        <p className="subtle sd-intro">
          Find fun roads near a place, ranked for your {carName} at your current style: <strong>{levelById(style.levelId).name}</strong>.{' '}
          <button type="button" className="btn sm ghost" onClick={() => setStep('style')}>
            Adjust style
          </button>
        </p>
      </div>

      <div className="sd-layout">
        <div className="sd-form-area">
          <AreaPicker
            center={center}
            centerError={outside ? OUTSIDE_US_MESSAGE : undefined}
            radiusMi={radiusMi}
            avoidUnpaved={avoidUnpaved}
            loading={loading}
            locating={locating || location.status === 'locating'}
            locationOff={location.status === 'denied'}
            canFind={canFind}
            onCenter={(c: DriveCenter | undefined) => setCenter(c)}
            onRadius={setRadiusMi}
            onAvoidUnpaved={setAvoidUnpaved}
            onLocate={() => void onLocate()}
            onFind={find}
          />
        </div>

        <div className="sd-map" ref={mapRef}>
          <RouteMap
            waypoints={waypoints}
            routes={routes}
            selectedRouteId={selectedDrive?.route.id}
            onSelectRoute={(routeId) => {
              const hit = ordered.find((o) => o.drive.route.id === routeId);
              if (hit) select(hit.drive.id);
            }}
            cues={cues}
            area={area}
            onMapClick={loading ? undefined : (p) => placeCenter(p, 'Dropped pin', true)}
            initialCenter={center ?? (location.position && isInUnitedStates(location.position) ? location.position : undefined)}
            height="var(--sd-map-h)"
            ariaLabel="Spirited drives map. Click to set the center of the search area."
          />
          <p className="subtle sd-map-hint">
            {center ? 'Click the map to move the center of the area.' : 'Click the map to set the center of the area.'}
          </p>
        </div>

        <div className="sd-results stack">
          {/* Announce only the outcome of a search, not the whole card list. */}
          <p className="sr-only" role="status">
            {!loading && response
              ? response.drives.length
                ? `${response.drives.length} ${response.drives.length === 1 ? 'drive' : 'drives'} found.`
                : 'Search finished with no drives in this area.'
              : ''}
          </p>
          {loading && (
            <div className="alert info sd-loading" role="status">
              <span className="spinner" aria-hidden />
              <span className="sd-grow">Scouting roads… this can take up to a minute.</span>
              <button type="button" className="btn sm" onClick={cancel}>
                Cancel
              </button>
            </div>
          )}

          {status === 'error' && (
            <div className="alert danger sd-error" role="alert">
              <span className="sd-grow">{error}</span>
              <button type="button" className="btn sm" onClick={find} disabled={!canFind}>
                Retry
              </button>
            </div>
          )}

          {!loading && response && (
            <>
              {stale && (
                <p className="alert info" role="note">
                  You changed the area. Press "Find spirited drives" to update these results.
                </p>
              )}
              {response.warnings.length > 0 && (
                <div className="alert info" role="note">
                  <ul className="sd-list">
                    {response.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {response.drives.length === 0 ? (
                <div className="card stack sd-empty">
                  <strong>No spirited drives found in this area.</strong>
                  <p className="subtle">
                    {radiusMi < maxPreset
                      ? 'Try a bigger radius, or move the center toward hillier, more rural roads.'
                      : 'Try moving the center toward hillier, more rural roads.'}
                  </p>
                </div>
              ) : (
                <>
                  <p className="subtle sd-source">
                    {response.drives.length} {response.drives.length === 1 ? 'drive' : 'drives'}, best fit for your {vehicle.selection.model} first.{' '}
                    {DATA_SOURCE_NOTE[response.dataSource]}
                  </p>
                  <div className="stack sd-cards">
                    {ordered.map(({ drive, fit }, i) => (
                      <DriveCard
                        key={drive.id}
                        drive={drive}
                        fit={fit}
                        rank={fit?.rank ?? i + 1}
                        vehicle={vehicle}
                        selected={drive.id === selectedDrive?.id}
                        planning={planningId === drive.id}
                        planDisabled={planningId !== undefined}
                        onShowOnMap={() => showOnMap(drive.id)}
                        onPlan={() => void plan(drive)}
                      />
                    ))}
                  </div>
                </>
              )}
            </>
          )}

          {!loading && !response && status !== 'error' && (
            <p className="subtle sd-hint">Choose an area and press "Find spirited drives". We look for twisty, flowing, scenic roads you can enjoy legally and safely.</p>
          )}

          <p className="subtle sd-fineprint">Suggestions follow public roads; always drive within the posted limit and to the conditions.</p>
        </div>
      </div>
    </section>
  );
}
