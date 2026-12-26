/**
 * Keeps the store's departTimeZone in sync with the route's start point
 * (parent integration). When the zone changes while a departure is set, the
 * same wall-clock time is kept in the new zone ("5:30 PM" stays 5:30 PM).
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';
import { useAppStore } from '../../state/store';
import type { LatLng } from '../../shared/types';
import { fromZonedInputValue, toZonedInputValue } from './departure';

/** `pending`: the zone of this start is still being looked up. Not `pending` and no zone: it could not be found. */
export function useStartTimeZone(start: LatLng | undefined, enabled = true): { timeZone: string | undefined; pending: boolean } {
  const timeZone = useAppStore((s) => s.departTimeZone);
  const setDepartTimeZone = useAppStore((s) => s.setDepartTimeZone);
  // ~1 km precision: dragging a pin a few meters shouldn't refetch.
  const lat = start && Number.isFinite(start.lat) ? Math.round(start.lat * 100) / 100 : undefined;
  const lng = start && Number.isFinite(start.lng) ? Math.round(start.lng * 100) / 100 : undefined;

  const spot = enabled && lat !== undefined && lng !== undefined ? `${lat},${lng}` : undefined;
  const [settled, setSettled] = useState<string>();

  useEffect(() => {
    if (!enabled || lat === undefined || lng === undefined) {
      if (useAppStore.getState().departTimeZone !== undefined) setDepartTimeZone(undefined);
      return;
    }
    const controller = new AbortController();
    api.timeZone({ lat, lng }, controller.signal).then(
      (r) => {
        setDepartTimeZone(r.timeZone);
        setSettled(`${lat},${lng}`);
      },
      () => {
        if (controller.signal.aborted) return;
        setDepartTimeZone(undefined);
        setSettled(`${lat},${lng}`);
      },
    );
    return () => controller.abort();
  }, [lat, lng, enabled, setDepartTimeZone]);

  // Re-anchor an already-chosen departure to the new zone's wall clock (only between two known zones).
  const previous = useRef(timeZone);
  useEffect(() => {
    const before = previous.current;
    previous.current = timeZone;
    if (before === timeZone) return;
    // No zone known yet: the instant was chosen against the device clock (e.g. the default time), so keep it.
    if (before === undefined) return;
    const { departAt, setDepartAt } = useAppStore.getState();
    if (!departAt) return;
    const wall = toZonedInputValue(new Date(departAt), before);
    const moved = fromZonedInputValue(wall, timeZone);
    if (moved && moved !== departAt) setDepartAt(moved);
  }, [timeZone]);

  return { timeZone, pending: spot !== undefined && settled !== spot };
}
