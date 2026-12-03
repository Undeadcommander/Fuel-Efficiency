import { describe, expect, it } from 'vitest';
import type { Waypoint } from '../../shared/types';
import {
  addStop,
  clearSlot,
  ensureSlots,
  fillNext,
  isFilled,
  moveSlot,
  removeSlot,
  reverseSlots,
  slotName,
  withKinds,
} from './waypoints';

const PA = { lat: 37.4419, lng: -122.143 };
const SM = { lat: 37.5507, lng: -122.3138 };
const MID = { lat: 37.49, lng: -122.22 };
const FAR = { lat: 38.58, lng: -121.49 }; // Sacramento

const kinds = (l: Waypoint[]) => l.map((w) => w.kind);

describe('waypoint slots', () => {
  it('ensureSlots pads to a start and a destination', () => {
    const l = ensureSlots([]);
    expect(kinds(l)).toEqual(['start', 'end']);
    expect(l.every((w) => !isFilled(w))).toBe(true);
  });

  it('fills start, then destination, then inserts via stops at the cheapest position', () => {
    let l = ensureSlots([]);
    l = fillNext(l, PA, 'A').waypoints;
    expect(l[0]).toMatchObject({ ...PA, label: 'A', kind: 'start' });
    l = fillNext(l, SM, 'B').waypoints;
    expect(l[1]).toMatchObject({ ...SM, label: 'B', kind: 'end' });
    const r = fillNext(l, MID, 'C');
    expect(kinds(r.waypoints)).toEqual(['start', 'stop', 'end']);
    expect(r.waypoints[1]).toMatchObject({ ...MID, id: r.id });
  });

  it('fills an empty stop slot before inserting new ones', () => {
    let l = fillNext(fillNext(ensureSlots([]), PA, 'A').waypoints, SM, 'B').waypoints;
    l = addStop(l);
    expect(kinds(l)).toEqual(['start', 'stop', 'end']);
    const r = fillNext(l, FAR, 'F');
    expect(r.waypoints).toHaveLength(3);
    expect(r.waypoints[1]).toMatchObject(FAR);
  });

  it('refills a cleared start before adding stops', () => {
    const l = fillNext(fillNext(ensureSlots([]), PA, 'A').waypoints, SM, 'B').waypoints;
    const r = fillNext(clearSlot(l, l[0].id), MID, 'C');
    expect(r.waypoints).toHaveLength(2);
    expect(r.waypoints[0]).toMatchObject({ ...MID, kind: 'start' });
  });

  it('removes stops and clears instead of removing when only two remain', () => {
    let l = fillNext(fillNext(ensureSlots([]), PA, 'A').waypoints, SM, 'B').waypoints;
    l = fillNext(l, MID, 'C').waypoints;
    const stopId = l[1].id;
    l = removeSlot(l, stopId);
    expect(kinds(l)).toEqual(['start', 'end']);
    l = removeSlot(l, l[0].id);
    expect(l).toHaveLength(2);
    expect(isFilled(l[0])).toBe(false);
    expect(isFilled(l[1])).toBe(true);
  });

  it('moves and reverses while keeping kinds positional', () => {
    let l = fillNext(fillNext(ensureSlots([]), PA, 'A').waypoints, SM, 'B').waypoints;
    l = fillNext(l, MID, 'C').waypoints;
    const moved = moveSlot(l, l[1].id, -1);
    expect(moved.map((w) => w.label)).toEqual(['C', 'A', 'B']);
    expect(kinds(moved)).toEqual(['start', 'stop', 'end']);
    expect(moveSlot(l, l[0].id, -1).map((w) => w.label)).toEqual(['A', 'C', 'B']);
    expect(reverseSlots(l).map((w) => w.label)).toEqual(['B', 'C', 'A']);
    expect(kinds(withKinds(reverseSlots(l)))).toEqual(['start', 'stop', 'end']);
  });

  it('names slots by position', () => {
    const l = addStop(addStop(ensureSlots([])));
    expect(l.map((_, i) => slotName(l, i))).toEqual(['Start', 'Stop 1', 'Stop 2', 'Destination']);
  });
});
