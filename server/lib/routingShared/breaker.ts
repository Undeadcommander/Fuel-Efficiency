/**
 * Per-provider-family circuit breaker: pauses calls after repeated 429s or a 403.
 */

const breakerUntil = new Map<string, number>();

/** Provider family used for breaker state, e.g. "TomTom routing" -> "tomtom". */
const breakerFamily = (provider: string) => provider.trim().split(/\s+/)[0].toLowerCase();

export function breakerOpen(family: string, now = Date.now()): boolean {
  return (breakerUntil.get(family) ?? 0) > now;
}

/** Seconds until the breaker closes (0 when closed). */
export function breakerRemainingS(family: string, now = Date.now()): number {
  return Math.max(0, Math.ceil(((breakerUntil.get(family) ?? 0) - now) / 1000));
}

/** Last 429 per family: a single per-second rate-limit blip must not pause a provider for everyone. */
const lastRateLimited = new Map<string, number>();

export function noteStatus(provider: string, status: number) {
  const family = breakerFamily(provider);
  const now = Date.now();
  if (status === 429) {
    // Two strikes within 15 s (e.g. the retry also failed, or a real quota) open the breaker.
    if (now - (lastRateLimited.get(family) ?? -Infinity) <= 15_000) breakerUntil.set(family, now + 60_000);
    lastRateLimited.set(family, now);
  } else if (status === 403) breakerUntil.set(family, now + 15 * 60_000);
}

/** Test helper. */
export function resetBreakers() {
  breakerUntil.clear();
  lastRateLimited.clear();
}
