/** Text and class helpers for the spirited-drive risk UI (times are shown in the drive area's own time zone). */
import { localDay, type RiskBand, type RiskVerdict, type RiskWindow } from '../../../engine/drives/safety/risk';

export const BAND_BADGE: Record<RiskBand, string> = { low: 'ok', moderate: 'warn', elevated: 'fun', high: 'danger' };
export const VERDICT_ALERT: Record<RiskVerdict, string> = { go: 'info', care: 'warn', 'not-advised': 'danger', unknown: 'warn' };

const formats = new Map<string, Intl.DateTimeFormat>();

/** Formats with a cached formatter (an unknown time zone falls back to the browser's own). */
function fmt(t: number, timeZone: string | undefined, opts: Intl.DateTimeFormatOptions): string {
  const key = `${timeZone ?? ''}|${JSON.stringify(opts)}`;
  let f = formats.get(key);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone, ...opts });
    } catch {
      f = new Intl.DateTimeFormat('en-US', opts);
    }
    formats.set(key, f);
  }
  return f.format(new Date(t));
}

/** "3 PM" */
export const formatHour = (t: number, tz?: string) => fmt(t, tz, { hour: 'numeric' });
/** "Sat" */
export const formatWeekday = (t: number, tz?: string) => fmt(t, tz, { weekday: 'short' });

/** "today 3 PM", "tomorrow 9 AM" or "Sat 9 AM", relative to `now`. */
export function formatWhen(t: number, now: number, tz?: string): string {
  const day = localDay(t, tz);
  if (day === localDay(now, tz)) return `today ${formatHour(t, tz)}`;
  if (day === localDay(now + 86_400_000, tz)) return `tomorrow ${formatHour(t, tz)}`;
  return `${formatWeekday(t, tz)} ${formatHour(t, tz)}`;
}

/** A window of start times: "9 AM-1 PM", or one hour "9 AM" (prefixed with the day when not today). */
export function formatWindow(w: RiskWindow, now: number, tz?: string): string {
  const start = formatWhen(w.from, now, tz);
  if (w.to <= w.from) return start;
  const sameDay = localDay(w.from, tz) === localDay(w.to, tz);
  return `${start}–${sameDay ? formatHour(w.to, tz) : formatWhen(w.to, now, tz)}`;
}

export const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** "just now", "4 min ago" */
export function formatAge(at: number | undefined, now: number): string {
  if (at === undefined) return '';
  const min = Math.max(0, Math.round((now - at) / 60_000));
  return min < 1 ? 'just now' : `${min} min ago`;
}
