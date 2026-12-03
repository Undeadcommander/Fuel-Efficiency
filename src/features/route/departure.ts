/** Departure-time helpers for the planner (WORKSTREAM B). */

const pad = (n: number) => String(n).padStart(2, '0');

/** Date -> "YYYY-MM-DDTHH:mm" in the browser's local time (the datetime-local format). */
export function toLocalInputValue(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

export function describeDeparture(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
