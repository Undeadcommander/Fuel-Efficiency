/** Departure-time helpers for the planner (WORKSTREAM B). */

const pad = (n: number) => String(n).padStart(2, '0');
const pad4 = (n: number) => String(n).padStart(4, '0');

/** Date -> "YYYY-MM-DDTHH:mm" in the browser's local time (the datetime-local format). */
export function toLocalInputValue(d: Date): string {
  return `${pad4(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** datetime-local value -> ISO string, or undefined when empty/invalid. */
export function fromLocalInputValue(value: string): string | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Default "depart at": 30 minutes from now, rounded up to 5 minutes. */
export function defaultDepartTime(now = new Date()): Date {
  const d = new Date(now.getTime() + 30 * 60_000);
  d.setSeconds(0, 0);
  d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5);
  return d;
}

/** Validation message for a chosen departure, or undefined when fine. */
export function departureProblem(iso: string | undefined, now = new Date()): string | undefined {
  if (!iso) return 'Pick a date and time.';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return 'Pick a valid date and time.';
  if (t < now.getTime() - 60_000) return 'That time has passed. Pick a future time or choose "Leave now".';
  if (t > now.getTime() + 365 * 24 * 3600_000) return 'Pick a time within the next year.';
  return undefined;
}

/** "Fri 5:30 PM", as the top bar says it. */
export const shortDeparture = (iso: string, timeZone?: string) =>
  new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', ...(timeZone ? { timeZone } : {}) });

export function describeDeparture(iso: string, timeZone?: string): string {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}),
  });
}

// ---------------------------------------------------------------------------
// Route-local time zones (parent integration). "Depart at" is entered in the
// time zone of the route's start, not the browser's, so planning a San
// Francisco drive from a New York laptop means San Francisco wall-clock time.
// ---------------------------------------------------------------------------

interface WallClock {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function wallClockIn(date: Date, timeZone: string): WallClock {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsFormatters.set(timeZone, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(date)) p[part.type] = part.value;
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
}

/** UTC offset of `timeZone` at instant `date`, in ms (wall clock minus UTC). */
export function zoneOffsetMs(date: Date, timeZone: string): number {
  const w = wallClockIn(date, timeZone);
  // Date.UTC maps years 0-99 to 1900-1999, so set the year explicitly.
  const wall = new Date(0);
  wall.setUTCFullYear(w.y, w.mo - 1, w.d);
  wall.setUTCHours(w.h, w.mi, w.s, 0);
  return wall.getTime() - Math.floor(date.getTime() / 1000) * 1000;
}

/** Instant -> datetime-local value as seen in `timeZone` (device zone when omitted). */
export function toZonedInputValue(d: Date, timeZone?: string): string {
  if (!timeZone) return toLocalInputValue(d);
  const w = wallClockIn(d, timeZone);
  return `${pad4(w.y)}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}`;
}

/** datetime-local value read as wall-clock time in `timeZone` -> ISO instant. Handles DST. */
export function fromZonedInputValue(value: string, timeZone?: string): string | undefined {
  if (!timeZone) return fromLocalInputValue(value);
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return undefined;
  // Date.UTC maps years 0-99 to 1900-1999, so set the year explicitly.
  const wallDate = new Date(0);
  wallDate.setUTCFullYear(+m[1], +m[2] - 1, +m[3]);
  wallDate.setUTCHours(+m[4], +m[5], m[6] ? +m[6] : 0, 0);
  const wall = wallDate.getTime();
  if (Number.isNaN(wall)) return undefined;
  // Two passes: the offset is taken at the guessed instant, which settles across DST edges.
  const t1 = wall - zoneOffsetMs(new Date(wall), timeZone);
  let t = wall - zoneOffsetMs(new Date(t1), timeZone);
  if (t !== t1) {
    // The passes disagree: either the wall time falls in a spring-forward gap (it does not exist) or an
    // ambiguous fall-back hour. In a gap, take the later instant so an hour spinner moves forward, not back.
    const exists = toZonedInputValue(new Date(t), timeZone) === value.slice(0, 16);
    if (!exists) t = Math.max(t, t1);
  }
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

/** Short zone name such as "PST" for display. */
export function zoneAbbreviation(timeZone: string, at = new Date()): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
    .formatToParts(at)
    .find((p) => p.type === 'timeZoneName');
  return part?.value ?? timeZone;
}

/** The device's IANA zone. */
export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
