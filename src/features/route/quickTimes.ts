/** The one-tap times of the top bar's Leaving dropdown. */
import { fromZonedInputValue, toZonedInputValue } from './departure';

export interface QuickTime {
  label: string;
  /** Undefined: now. */
  iso?: string;
  /** A time on the clock, so another one in another time zone. */
  wall?: boolean;
}

/** The departures one tap away, in order; the wall-clock ones are in `timeZone` (the start's; the device's when omitted). */
export function quickTimes(now = new Date(), timeZone?: string): QuickTime[] {
  const inMinutes = (n: number) => new Date(Math.ceil((now.getTime() + n * 60_000) / 300_000) * 300_000).toISOString();
  const [today, clock] = toZonedInputValue(now, timeZone).split('T') as [string, string];
  const next = new Date(`${today}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const tomorrow = next.toISOString().slice(0, 10);
  const wall = (label: string, day: string, time: string): QuickTime => ({ label, iso: fromZonedInputValue(`${day}T${time}`, timeZone), wall: true });
  const later = [
    clock < '17:00' ? wall('This evening', today, '18:00') : wall('Tomorrow evening', tomorrow, '18:00'),
    wall('Tomorrow morning', tomorrow, '08:00'),
  ].sort((a, b) => a.iso!.localeCompare(b.iso!));
  return [{ label: 'Now' }, { label: 'In 30 minutes', iso: inMinutes(30) }, { label: 'In 1 hour', iso: inMinutes(60) }, ...later];
}
