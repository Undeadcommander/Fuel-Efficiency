/**
 * The trip form's parts, shared by the start screen and the top bar's trip dropdown: start, stops and destination, when
 * to leave, and which roads to avoid. useTripForm() holds what both need to know about the trip.
 */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { haversineM } from '../../shared/geo';
import { rangeFill } from '../../shared/rangeFill';
import type { LatLng, Waypoint } from '../../shared/types';
import { knownOutsideUs, useUsBoundary } from '../../shared/usBoundaryLazy';
import type { SwitchRow } from '../../shell/SwitchRow';
import { isPlanStale, useAppStore, type TripUndo } from '../../state/store';
import { askMap } from '../map/mapDrawn';
import { AddressInput } from './AddressInput';
import { defaultDepartTime, departureProblem, describeDeparture, fromZonedInputValue, toZonedInputValue, zoneAbbreviation } from './departure';
import { reverseGeocode } from './geocodeApi';
import type { ImportedPath } from './GpxImport';
import { LocateIcon } from './LocateIcon';
import { usePlannerUi } from './plannerStore';
import { useStartTimeZone } from './useStartTimeZone';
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

export const current = () => ensureSlots(useAppStore.getState().waypoints);
const spots = (list: Waypoint[]) => list.filter(isFilled).map((w) => [w.lat, w.lng]).join();
const commit = (next: Waypoint[], undo?: Pick<TripUndo, 'note' | 'from'>) => {
  if (spots(next) !== spots(current())) askMap(); // (not for a better label or an empty field)
  useAppStore.getState().setWaypoints(withKinds(next), undo);
};
/** The same, with an offer to undo it: "Stop 2 removed." */
const commitUndoable = (next: Waypoint[], id: string, did: string, from: TripUndo['from'] = 'list') => {
  const list = current();
  const i = list.findIndex((w) => w.id === id);
  // Nothing is lost with an empty field.
  commit(next, i >= 0 && isFilled(list[i]) ? { note: `${slotName(list, i)} ${did}.`, from } : undefined);
};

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

export function placePoint(p: LatLng, prefix?: string): string | undefined {
  const list = current();
  // A map click with every slot filled inserts a new stop; the server rejects more than MAX_WAYPOINT_SLOTS points.
  if (list.length >= MAX_WAYPOINT_SLOTS && list.every(isFilled)) return undefined;
  const { waypoints, id } = fillNext(current(), p, prefix ?? `Dropped pin (${coordLabel(p)})`);
  commit(waypoints);
  void refineLabel(id, p, prefix);
  return id;
}

/** `undoFrom`: the user moved the point there, and is offered to undo it. */
export function setSlotPoint(id: string, p: LatLng, prefix?: string, undoFrom?: TripUndo['from']) {
  const next = updateSlot(current(), id, { lat: p.lat, lng: p.lng, label: prefix ?? `Dropped pin (${coordLabel(p)})` });
  if (undoFrom) commitUndoable(next, id, 'moved', undoFrom);
  else commit(next);
  void refineLabel(id, p, prefix);
}

/** The user dragged a pin. */
export const dragSlotPoint = (id: string, p: LatLng) => setSlotPoint(id, p, undefined, 'map');

export type TripForm = ReturnType<typeof useTripForm>;

/** `zone`: look up the start's time zone even while leaving now, for a list of times to pick from. */
export function useTripForm({ zone = false }: { zone?: boolean } = {}) {
  const storeWaypoints = useAppStore((s) => s.waypoints);
  const setWaypoints = useAppStore((s) => s.setWaypoints);
  const fixedPath = useAppStore((s) => s.fixedPath);
  const setFixedPath = useAppStore((s) => s.setFixedPath);
  const departAt = useAppStore((s) => s.departAt);
  const planRoutes = useAppStore((s) => s.planRoutes);
  // Only the route-request fields this screen shows: scoring updates must not re-render the planner (and its map).
  const routes = useAppStore(useShallow((s) => ({ status: s.routes.status, error: s.routes.error, response: s.routes.response })));
  const stale = useAppStore(isPlanStale);
  const vehicle = useAppStore((s) => s.vehicle);
  const { gpx: storedGpx, setGpx, departMode, setDepartMode } = usePlannerUi();
  // The imported file's details belong to the path that was imported; "Plan this drive" replaces fixedPath with another.
  const gpx = storedGpx && (!storedGpx.path || storedGpx.path === fixedPath) ? storedGpx : undefined;
  useEffect(() => {
    if (storedGpx && !gpx) setGpx(undefined);
  }, [storedGpx, gpx, setGpx]);

  const slots = useMemo(() => ensureSlots(storeWaypoints), [storeWaypoints]);
  const startSlot = slots.find((w) => w.kind === 'start');
  const { timeZone: departZone, pending: zonePending } = useStartTimeZone(startSlot && isFilled(startSlot) ? startSlot : undefined, zone || departMode === 'at');
  useEffect(() => {
    if (storeWaypoints.length < 2) setWaypoints(ensureSlots(storeWaypoints));
  }, [storeWaypoints, setWaypoints]);
  useEffect(() => {
    if (departAt && departMode === 'now') setDepartMode('at');
  }, [departAt, departMode, setDepartMode]);

  const locked = Boolean(fixedPath && fixedPath.length > 1);
  const atPointLimit = slots.length >= MAX_WAYPOINT_SLOTS && slots.every(isFilled);
  const filled = slots.filter(isFilled);
  useUsBoundary(filled.length > 0);
  const outside = filled.filter(knownOutsideUs);
  const departIssue = departMode === 'at' ? departureProblem(departAt) : undefined;
  const loading = routes.status === 'loading';
  const blocker = !vehicle
    ? 'Pick your car first.'
    : !locked && filled.length < 2
      ? 'Add a start and a destination.'
      : outside.length
        ? 'Move every point inside the United States.'
        : !locked && filled.length >= 2 && filled.every((w) => haversineM(w, filled[0]) < 30)
          ? 'The start and destination are the same place. Pick a different destination.'
          : departIssue;

  const onImport = ({ points, meta }: ImportedPath) => {
    askMap();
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
    askMap();
    setFixedPath(undefined);
    setGpx(undefined);
  };

  return {
    slots,
    filled,
    locked,
    atPointLimit,
    loading,
    blocker,
    routes,
    stale,
    gpx,
    vehicle,
    departZone,
    zonePending,
    departIssue,
    onImport,
    onRemoveGpx,
    onSubmit: (e: FormEvent) => {
      e.preventDefault();
      if (!blocker && !loading) void planRoutes();
    },
  };
}

export interface TripPointsProps {
  form: TripForm;
  location: { position?: LatLng };
  locate: () => Promise<LatLng | undefined>;
  /** With these icons: as one box with the points on a line (the top bar's dropdown); otherwise labeled fields one below the other. */
  joined?: { plus: ReactNode; swap: ReactNode };
  /** The offer to undo the last change is shown somewhere else. */
  undoElsewhere?: boolean;
}

/** "Stop 2 removed. Undo", until the trip changes again. */
export function TripUndoNote({ className = '', onUndone }: { className?: string; onUndone?: () => void }) {
  const note = useAppStore((s) => s.tripUndo?.note);
  return note ? (
    <div className={`row gap-sm muted ${className}`} role="status">
      {note}
      <button
        type="button"
        className="btn sm"
        onClick={() => {
          askMap();
          useAppStore.getState().undoTrip();
          onUndone?.();
        }}
      >
        Undo
      </button>
    </div>
  ) : null;
}

export function TripPoints({ form, location, locate, joined, undoElsewhere }: TripPointsProps) {
  const { slots, filled, locked } = form;
  const root = useRef<HTMLFieldSetElement>(null);
  const [locatingFor, setLocatingFor] = useState<string>();
  const locateInto = async (slotId: string) => {
    setLocatingFor(slotId);
    const p = await locate();
    setLocatingFor(undefined);
    if (p && !knownOutsideUs(p)) setSlotPoint(slotId, p, 'Current location', 'list');
  };

  const reverse = () => commit(reverseSlots(current()), filled.length ? { note: 'Trip reversed.', from: 'list' } : undefined);
  /** With no stops the box has room for it, beside the destination. */
  const reverseInside = joined && slots.length < 3;

  const points = slots.map((w, i) => (
        <AddressInput
          key={w.id}
          label={slotName(slots, i)}
          badge={<SlotBadge waypoint={w} slots={slots} index={i} />}
          value={w}
          near={location.position ?? filled[0]}
          disabled={locked}
          error={isFilled(w) && knownOutsideUs(w) ? OUTSIDE_US_POINT : undefined}
          placeholder={i === 0 ? 'Address or place' : i === slots.length - 1 ? 'Where to?' : 'Stop along the way'}
          onSelect={(r) => commit(updateSlot(current(), w.id, { lat: r.lat, lng: r.lng, label: r.label }))}
          onClear={() => commitUndoable(clearSlot(current(), w.id), w.id, 'cleared')}
          actions={
            locked || (i > 0 && slots.length < 3 && !reverseInside) ? null : (
              <div className="rp-actions">
                {i === 0 && (
                  <button
                    type="button"
                    className="btn icon"
                    onClick={() => void locateInto(w.id)}
                    disabled={locatingFor === w.id}
                    aria-label="Use my location for the start"
                    title="Use my location"
                  >
                    {locatingFor === w.id ? <span className="spinner" aria-hidden /> : <LocateIcon />}
                  </button>
                )}
                {reverseInside && i > 0 && (
                  <button type="button" className="btn icon" onClick={reverse} aria-label="Reverse" title="Reverse">
                    {joined.swap}
                  </button>
                )}
                {slots.length > 2 && (
                  <>
                    <button
                      type="button"
                      className="btn icon"
                      onClick={() => commitUndoable(moveSlot(current(), w.id, -1), w.id, 'moved up')}
                      disabled={i === 0}
                      aria-label={`Move ${slotName(slots, i).toLowerCase()} up`}
                      title="Move up"
                    >
                      <span aria-hidden>↑</span>
                    </button>
                    <button
                      type="button"
                      className="btn icon"
                      onClick={() => commitUndoable(moveSlot(current(), w.id, 1), w.id, 'moved down')}
                      disabled={i === slots.length - 1}
                      aria-label={`Move ${slotName(slots, i).toLowerCase()} down`}
                      title="Move down"
                    >
                      <span aria-hidden>↓</span>
                    </button>
                    <button
                      type="button"
                      className="btn icon"
                      onClick={() => commitUndoable(removeSlot(current(), w.id), w.id, 'removed')}
                      aria-label={`Remove ${slotName(slots, i).toLowerCase()}`}
                      title="Remove"
                    >
                      <span aria-hidden>×</span>
                    </button>
                  </>
                )}
              </div>
            )
          }
        />
  ));

  return (
    <fieldset className="rp-fieldset stack gap-sm" disabled={locked} ref={root} tabIndex={-1}>
      <legend className="sr-only">Route points</legend>
      {joined ? <div className="trip-route">{points}</div> : points}
      {/* Its button goes away when pressed: the keyboard stays with the points. */}
      {!locked && !undoElsewhere && <TripUndoNote onUndone={() => root.current?.focus({ preventScroll: true })} />}
      {!locked && joined && (
        <div className="tb-row-pair">
          <button type="button" className="tb-row" onClick={() => commit(addStop(current()))} disabled={slots.length >= MAX_WAYPOINT_SLOTS}>
            {joined.plus} <span className="tb-row-text">Add stop</span>
          </button>
          {!reverseInside && (
            <button type="button" className="tb-row" onClick={reverse}>
              {joined.swap} <span className="tb-row-text">Reverse</span>
            </button>
          )}
        </div>
      )}
      {!locked && !joined && (
        <div className="row wrap start-stops">
          <button type="button" className="btn ghost sm" onClick={() => commit(addStop(current()))} disabled={slots.length >= MAX_WAYPOINT_SLOTS}>
            + Add stop
          </button>
          <button type="button" className="btn ghost sm" onClick={reverse}>
            Reverse
          </button>
        </div>
      )}
    </fieldset>
  );
}

export function LeavingField({ form }: { form: TripForm }) {
  const { departZone, departIssue } = form;
  const departAt = useAppStore((s) => s.departAt);
  const setDepartAt = useAppStore((s) => s.setDepartAt);
  const { departMode, setDepartMode } = usePlannerUi();
  return (
    <fieldset className="rp-fieldset stack gap-sm">
      <legend className="label">Leaving</legend>
      <div className="rp-seg" role="radiogroup" aria-label="Departure time" style={{ '--seg-n': 2, '--seg-at': departMode === 'now' ? 0 : 1 } as CSSProperties}>
        <span className="seg-thumb" aria-hidden />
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
      {departMode === 'at' && (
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
      )}
    </fieldset>
  );
}

/** `Row`: drawn with this, as the top bar's dropdown does; otherwise as checkboxes. */
export function TripOptions({ Row }: { Row?: typeof SwitchRow }) {
  const prefs = useAppStore((s) => s.style.preferences);
  const setStylePreferences = useAppStore((s) => s.setStylePreferences);
  const extraTimeId = useId();
  return (
    <div className={`stack gap-xs ${Row ? 'rise' : ''}`}>
      {ROAD_CHOICES.map(([key, title]) =>
        Row ? (
          <Row key={key} title={title} checked={prefs[key]} onChange={(on) => setStylePreferences({ [key]: on })} />
        ) : (
          <label key={key} className="row gap-sm toggle">
            <input type="checkbox" checked={prefs[key]} onChange={(e) => setStylePreferences({ [key]: e.target.checked })} />
            <span>{title}</span>
          </label>
        ),
      )}
      <div className="field start-extra">
        <label htmlFor={extraTimeId}>
          Extra time you’ll accept: <strong>{prefs.maxExtraTimePct}%</strong> over the fastest route
        </label>
        <input
          id={extraTimeId}
          type="range"
          className="range"
          min={0}
          max={60}
          step={5}
          value={prefs.maxExtraTimePct}
          style={rangeFill(prefs.maxExtraTimePct, 0, 60)}
          aria-valuetext={`${prefs.maxExtraTimePct} percent`}
          onChange={(e) => setStylePreferences({ maxExtraTimePct: Number(e.target.value) })}
        />
      </div>
    </div>
  );
}

const ROAD_CHOICES = [
  ['avoidHighways', 'Avoid highways'],
  ['avoidTolls', 'Avoid tolls'],
  ['preferTwistyRoads', 'Prefer twisty roads'],
] as const;

function SlotBadge({ waypoint, slots, index }: { waypoint: Waypoint; slots: Waypoint[]; index: number }) {
  const n = slots.slice(0, index).filter((w) => w.kind === 'stop').length + 1;
  const text = waypoint.kind === 'start' ? '▶' : waypoint.kind === 'end' ? '⚑' : String(n);
  return (
    <span className={`rp-badge rp-badge--${waypoint.kind}`} aria-hidden>
      {text}
    </span>
  );
}
