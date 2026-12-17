/**
 * WORKSTREAM B owns src/features/route/**. The route planner:
 *  (a) location gate + "Unsupported area" banner outside the US,
 *  (b) start / stops / destination with US-only typeahead, locate, reorder,
 *      remove and a per-point "outside the US" error,
 *  (c) click the map to fill the next empty point (or add a via stop),
 *  (d) GPX import ("follow my exact route"),
 *  (e) leave now vs depart at (predicted traffic),
 *  (f) avoid highways / tolls,
 *  (g) "Plan my drive" with loading/error, traffic source and warnings.
 */
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isInUnitedStates } from '../../shared/usBoundary';
import type { LatLng, TrafficSource, Waypoint } from '../../shared/types';
import { isPlanStale, useAppStore } from '../../state/store';
import { RouteMap } from '../map/RouteMap';
import { AddressInput } from './AddressInput';
import { LocateIcon } from './LocateIcon';
import { defaultDepartTime, departureProblem, describeDeparture, fromZonedInputValue, toZonedInputValue, zoneAbbreviation } from './departure';
import { useStartTimeZone } from './useStartTimeZone';
import { haversineM } from '../../shared/geo';
import { reverseGeocode } from './geocodeApi';
import { GpxImport, type ImportedPath } from './GpxImport';
import { usePlannerUi } from './plannerStore';
import { useLocationGate } from './useLocationGate';
import {
  addStop,
  clearSlot,
  coordLabel,
  ensureSlots,
  fillNext,
  isFilled,
  MAX_WAYPOINT_SLOTS,
  moveSlot,
  removeSlot,
  reverseSlots,
  slotName,
  updateSlot,
  withKinds,
} from './waypoints';
import './RoutePlanner.css';

export const OUTSIDE_US_POINT = 'Outside the US, not supported';

const current = () => ensureSlots(useAppStore.getState().waypoints);
const commit = (next: Waypoint[]) => useAppStore.getState().setWaypoints(withKinds(next));

/** Replaces a slot's placeholder label with a reverse-geocoded one, if the slot hasn't moved since. */
async function refineLabel(id: string, p: LatLng, prefix?: string) {
  try {
    const r = await reverseGeocode(p);
    const w = current().find((x) => x.id === id);
    if (w && w.lat === p.lat && w.lng === p.lng) commit(updateSlot(current(), id, { label: prefix ? `${prefix} (${r.label})` : r.label }));
  } catch {
    /* keep the coordinate label */
  }
}

function placePoint(p: LatLng, prefix?: string): string | undefined {
  const list = current();
  // A map click with every slot filled inserts a new stop; the server rejects more than MAX_WAYPOINT_SLOTS points.
  if (list.length >= MAX_WAYPOINT_SLOTS && list.every(isFilled)) return undefined;
  const { waypoints, id } = fillNext(current(), p, prefix ?? `Dropped pin (${coordLabel(p)})`);
  commit(waypoints);
  void refineLabel(id, p, prefix);
  return id;
}

function setSlotPoint(id: string, p: LatLng, prefix?: string) {
  commit(updateSlot(current(), id, { lat: p.lat, lng: p.lng, label: prefix ?? `Dropped pin (${coordLabel(p)})` }));
  void refineLabel(id, p, prefix);
}

export function RoutePlanner() {
  const storeWaypoints = useAppStore((s) => s.waypoints);
  const setWaypoints = useAppStore((s) => s.setWaypoints);
  const fixedPath = useAppStore((s) => s.fixedPath);
  const setFixedPath = useAppStore((s) => s.setFixedPath);
  const departAt = useAppStore((s) => s.departAt);
  const setDepartAt = useAppStore((s) => s.setDepartAt);
  const prefs = useAppStore((s) => s.style.preferences);
  const setStylePreferences = useAppStore((s) => s.setStylePreferences);
  const planRoutes = useAppStore((s) => s.planRoutes);
  const cancelPlanning = useAppStore((s) => s.cancelPlanning);
  // Only the route-request fields this screen shows: scoring updates must not re-render the planner (and its map).
  const routes = useAppStore(useShallow((s) => ({ status: s.routes.status, error: s.routes.error, response: s.routes.response })));
  const stale = useAppStore(isPlanStale);
  const vehicle = useAppStore((s) => s.vehicle);
  const setStep = useAppStore((s) => s.setStep);
  const { gpx: storedGpx, setGpx, departMode, setDepartMode } = usePlannerUi();
  // The imported file's details belong to the path that was imported; "Plan this drive" replaces fixedPath with another.
  const gpx = storedGpx && (!storedGpx.path || storedGpx.path === fixedPath) ? storedGpx : undefined;
  useEffect(() => {
    if (storedGpx && !gpx) setGpx(undefined);
  }, [storedGpx, gpx, setGpx]);

  const slots = useMemo(() => ensureSlots(storeWaypoints), [storeWaypoints]);
  const startSlot = slots.find((w) => w.kind === 'start');
  const departZone = useStartTimeZone(startSlot && isFilled(startSlot) ? startSlot : undefined, departMode === 'at');
  useEffect(() => {
    if (storeWaypoints.length < 2) setWaypoints(ensureSlots(storeWaypoints));
  }, [storeWaypoints, setWaypoints]);
  useEffect(() => {
    if (departAt && departMode === 'now') setDepartMode('at');
  }, [departAt, departMode, setDepartMode]);

  const { location, locate } = useLocationGate({
    onAutoLocated: (p) => {
      const start = current()[0];
      if (isInUnitedStates(p) && !isFilled(start) && !useAppStore.getState().fixedPath) setSlotPoint(start.id, p, 'Current location');
    },
  });
  const [locatingFor, setLocatingFor] = useState<string>();

  const locateInto = async (slotId: string) => {
    setLocatingFor(slotId);
    const p = await locate();
    setLocatingFor(undefined);
    if (p && isInUnitedStates(p)) setSlotPoint(slotId, p, 'Current location');
  };

  const locked = Boolean(fixedPath && fixedPath.length > 1);
  const atPointLimit = slots.length >= MAX_WAYPOINT_SLOTS && slots.every(isFilled);
  const filled = slots.filter(isFilled);
  const outside = filled.filter((w) => !isInUnitedStates(w));
  const departIssue = departMode === 'at' ? departureProblem(departAt) : undefined;
  const loading = routes.status === 'loading';
  const blocker = !vehicle
    ? 'Pick your car first.'
    : !locked && filled.length < 2
      ? 'Add a start and a destination (type, click the map, or import a GPX).'
      : outside.length
        ? 'Move every point inside the United States.'
        : !locked && filled.length >= 2 && filled.every((w) => haversineM(w, filled[0]) < 30)
          ? 'The start and destination are the same place. Pick a different destination.'
          : departIssue;

  // Stable between renders (until `locked` flips) so the memoized map keeps its Leaflet listeners.
  const onMapClick = useMemo(() => (locked ? undefined : (p: LatLng) => void placePoint(p)), [locked]);
  const onWaypointMove = useMemo(() => (locked ? undefined : (id: string, p: LatLng) => setSlotPoint(id, p)), [locked]);

  const onImport = ({ points, meta }: ImportedPath) => {
    setFixedPath(points);
    setGpx(meta);
    const first = points[0];
    const last = points[points.length - 1];
    const base = ensureSlots([]);
    const name = meta.name ? `${meta.name}: ` : '';
    commit([
      { ...base[0], lat: first.lat, lng: first.lng, label: `${name}start` },
      { ...base[1], lat: last.lat, lng: last.lng, label: `${name}finish` },
    ]);
    void refineLabel(base[0].id, first, `${meta.name ?? 'GPX'} start`);
    void refineLabel(base[1].id, last, `${meta.name ?? 'GPX'} finish`);
  };

  const onRemoveGpx = () => {
    setFixedPath(undefined);
    setGpx(undefined);
  };

  const mapHint = locked
    ? 'Showing your imported path. Remove it to place points on the map.'
    : atPointLimit
      ? `You have reached the ${MAX_WAYPOINT_SLOTS}-point limit. Remove a stop to add another.`
      : !isFilled(slots[0])
        ? 'Click the map to set your start.'
        : !isFilled(slots[slots.length - 1])
          ? 'Click the map to set your destination.'
          : 'Click the map to add a stop along the way. Drag a pin to move it.';

  return (
    <section className="card rp" aria-labelledby="rp-title">
      <div className="row between wrap gap-sm">
        <div className="stack gap-xs">
          <h2 id="rp-title">Plan your route</h2>
          <p className="subtle">Type addresses, click the map, or import your exact route. US roads only.</p>
        </div>
        <LocationStatusChip status={location.status} onLocate={() => void locateInto(slots[0].id)} />
      </div>

      <LocationBanner status={location.status} />

      <div className="rp-layout">
        <div className="rp-map">
          <RouteMap
            waypoints={slots}
            onMapClick={onMapClick}
            onWaypointMove={onWaypointMove}
            guidePath={locked ? fixedPath : undefined}
            initialCenter={location.position && isInUnitedStates(location.position) ? location.position : undefined}
            height="var(--rp-map-h)"
            ariaLabel="Route planning map. Click to place points."
          />
          <p className="subtle rp-map-hint" aria-live="polite">
            {mapHint}
          </p>
        </div>

        <form
          className="rp-form stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (!blocker && !loading) void planRoutes();
          }}
          noValidate
        >
          <fieldset className="rp-fieldset stack gap-sm" disabled={locked}>
            <legend className="eyebrow">Route points</legend>
            {slots.map((w, i) => (
              <AddressInput
                key={w.id}
                label={slotName(slots, i)}
                badge={<SlotBadge waypoint={w} slots={slots} index={i} />}
                value={w}
                near={location.position ?? filled[0]}
                disabled={locked}
                error={isFilled(w) && !isInUnitedStates(w) ? OUTSIDE_US_POINT : undefined}
                placeholder={i === 0 ? 'Start: address, place, or "lat, lng"' : i === slots.length - 1 ? 'Destination' : 'Stop along the way'}
                onSelect={(r) => commit(updateSlot(current(), w.id, { lat: r.lat, lng: r.lng, label: r.label }))}
                onClear={() => commit(clearSlot(current(), w.id))}
                actions={
                  locked ? null : (
                    <div className="rp-actions">
                      {i === 0 && (
                        <button
                          type="button"
                          className="btn icon sm"
                          onClick={() => void locateInto(w.id)}
                          disabled={locatingFor === w.id}
                          aria-label="Use my location for the start"
                          title="Use my location"
                        >
                          {locatingFor === w.id ? <span className="spinner" aria-hidden /> : <LocateIcon />}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn icon sm"
                        onClick={() => commit(moveSlot(current(), w.id, -1))}
                        disabled={i === 0}
                        aria-label={`Move ${slotName(slots, i).toLowerCase()} up`}
                        title="Move up"
                      >
                        <span aria-hidden>↑</span>
                      </button>
                      <button
                        type="button"
                        className="btn icon sm"
                        onClick={() => commit(moveSlot(current(), w.id, 1))}
                        disabled={i === slots.length - 1}
                        aria-label={`Move ${slotName(slots, i).toLowerCase()} down`}
                        title="Move down"
                      >
                        <span aria-hidden>↓</span>
                      </button>
                      {slots.length > 2 && (
                        <button
                          type="button"
                          className="btn icon sm danger"
                          onClick={() => commit(removeSlot(current(), w.id))}
                          aria-label={`Remove ${slotName(slots, i).toLowerCase()}`}
                          title="Remove"
                        >
                          <span aria-hidden>×</span>
                        </button>
                      )}
                    </div>
                  )
                }
              />
            ))}
            {!locked && (
              <div className="row wrap gap-sm">
                <button type="button" className="btn sm" onClick={() => commit(addStop(current()))} disabled={slots.length >= MAX_WAYPOINT_SLOTS}>
                  + Add stop
                </button>
                <button type="button" className="btn sm ghost" onClick={() => commit(reverseSlots(current()))}>
                  ⇅ Reverse route
                </button>
              </div>
            )}
          </fieldset>

          <GpxImport fixedPath={fixedPath} meta={gpx} onImport={onImport} onRemove={onRemoveGpx} />

          <fieldset className="rp-fieldset stack gap-sm">
            <legend className="eyebrow">Departure</legend>
            <div className="rp-seg" role="radiogroup" aria-label="Departure time">
              <label className={`rp-seg-opt ${departMode === 'now' ? 'is-on' : ''}`}>
                <input
                  type="radio"
                  name="rp-depart"
                  checked={departMode === 'now'}
                  onChange={() => {
                    setDepartMode('now');
                    setDepartAt(undefined);
                  }}
                />
                Leave now
              </label>
              <label className={`rp-seg-opt ${departMode === 'at' ? 'is-on' : ''}`}>
                <input
                  type="radio"
                  name="rp-depart"
                  checked={departMode === 'at'}
                  onChange={() => {
                    setDepartMode('at');
                    if (!departAt) setDepartAt(defaultDepartTime().toISOString());
                  }}
                />
                Depart at…
              </label>
            </div>
            {departMode === 'at' ? (
              <div className="field">
                <label className="label" htmlFor="rp-depart-at">
                  Departure date and time{departZone ? ` (${zoneAbbreviation(departZone, departAt ? new Date(departAt) : undefined)}, local time at your start)` : ''}
                </label>
                <input
                  id="rp-depart-at"
                  className="input"
                  type="datetime-local"
                  min={toZonedInputValue(new Date(), departZone)}
                  value={departAt ? toZonedInputValue(new Date(departAt), departZone) : ''}
                  onChange={(e) => setDepartAt(fromZonedInputValue(e.target.value, departZone))}
                  aria-invalid={Boolean(departIssue) || undefined}
                  aria-describedby="rp-depart-help"
                />
                <span id="rp-depart-help" className={departIssue ? 'ai-error' : 'subtle'}>
                  {departIssue ?? `Uses predicted traffic for ${describeDeparture(departAt!, departZone)}.`}
                </span>
              </div>
            ) : (
              <span className="subtle">Uses live traffic right now.</span>
            )}
          </fieldset>

          <fieldset className="rp-fieldset stack gap-xs">
            <legend className="eyebrow">Road preferences</legend>
            <label className="row gap-sm toggle">
              <input
                type="checkbox"
                checked={prefs.avoidHighways}
                onChange={(e) => setStylePreferences({ avoidHighways: e.target.checked })}
              />
              <span>Avoid highways</span>
            </label>
            <label className="row gap-sm toggle">
              <input type="checkbox" checked={prefs.avoidTolls} onChange={(e) => setStylePreferences({ avoidTolls: e.target.checked })} />
              <span>Avoid tolls</span>
            </label>
          </fieldset>

          {!vehicle && (
            <div className="alert warn">
              <span className="grow">Pick your car first so the plan fits it.</span>
              <button type="button" className="btn sm" onClick={() => setStep('vehicle')}>
                Choose car
              </button>
            </div>
          )}
          {routes.status === 'error' && routes.error && (
            <div className="alert danger" role="alert">
              {routes.error}
            </div>
          )}

          <div className="stack gap-xs">
            <button type="submit" className="btn primary rp-go" disabled={Boolean(blocker) || loading} aria-describedby="rp-go-help">
              {loading ? (
                <>
                  <span className="spinner" aria-hidden /> Finding routes &amp; checking traffic…
                </>
              ) : (
                'Plan my drive'
              )}
            </button>
            {loading && (
              <button type="button" className="btn ghost sm" onClick={cancelPlanning}>
                Cancel
              </button>
            )}
            <span id="rp-go-help" className="subtle" aria-live="polite">
              {blocker ?? (locked ? 'The plan will follow your imported route.' : 'Compares eco, fastest and fun routes with traffic.')}
            </span>
          </div>

          {stale && (
            <div className="alert info" role="status">
              You changed the trip after planning. Press “Plan my drive” to update the route and the drive plan.
            </div>
          )}
          {routes.status === 'ready' && routes.response && !stale && (
            <div className="stack gap-sm">
              <div className="row wrap gap-sm">
                <TrafficSourceBadge source={routes.response.trafficSource} departAt={departAt} timeZone={departZone} />
                <button type="button" className="btn sm" onClick={() => setStep('plan')}>
                  View drive plan →
                </button>
              </div>
              {routes.response.warnings.length > 0 && (
                <div className="alert warn">
                  <ul className="rp-warnings">
                    {routes.response.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </form>
      </div>
    </section>
  );
}

function SlotBadge({ waypoint, slots, index }: { waypoint: Waypoint; slots: Waypoint[]; index: number }) {
  const n = slots.slice(0, index).filter((w) => w.kind === 'stop').length + 1;
  const text = waypoint.kind === 'start' ? '▶' : waypoint.kind === 'end' ? '⚑' : String(n);
  return (
    <span className={`rp-badge rp-badge--${waypoint.kind}`} aria-hidden>
      {text}
    </span>
  );
}

export function TrafficSourceBadge({ source, departAt, timeZone }: { source: TrafficSource; departAt?: string; timeZone?: string }) {
  if (source === 'tomtom-live') return <span className="badge ok rp-source">● Live traffic (TomTom)</span>;
  if (source === 'tomtom-predicted')
    return <span className="badge info rp-source">● Predicted traffic{departAt ? ` for ${describeDeparture(departAt, timeZone)}` : ''} (TomTom)</span>;
  return (
    <span className="badge warn rp-source" title="Add a TomTom API key on the server for live traffic">
      ● Simulated traffic
    </span>
  );
}

function LocationStatusChip({ status, onLocate }: { status: string; onLocate: () => void }) {
  if (status === 'locating') {
    return (
      <span className="chip" role="status">
        <span className="spinner" aria-hidden /> Finding your location…
      </span>
    );
  }
  return (
    <div className="row gap-sm wrap">
      {status === 'in-us' && <span className="badge ok">● In a supported area (US)</span>}
      <button type="button" className="btn sm" onClick={onLocate}>
        <LocateIcon size={16} /> Use my location
      </button>
    </div>
  );
}

export function LocationBanner({ status }: { status: string }) {
  if (status === 'outside-us') {
    return (
      <div className="alert danger rp-unsupported" role="alert">
        <span className="rp-unsupported-icon" aria-hidden>
          ⚠
        </span>
        <div className="stack gap-xs">
          <strong>Unsupported area: route planning works only in the United States.</strong>
          <span>
            Your location appears to be outside the US. You can still plan a drive between US addresses, but traffic,
            routing and coaching are not available where you are.
          </span>
        </div>
      </div>
    );
  }
  if (status === 'denied') {
    return (
      <div className="alert info" role="status">
        Location access is off, which is fine. Type an address or click the map to set your start.
      </div>
    );
  }
  if (status === 'unavailable') {
    return (
      <div className="alert info" role="status">
        We couldn&apos;t determine your location. Type an address or click the map instead.
      </div>
    );
  }
  return null;
}
