/**
 * Overpass API client: per-endpoint pacing, latency EWMA, circuit breakers,
 * racing, hedging, and failover.
 */
import { MinInterval, UpstreamError, USER_AGENT } from '../routingShared';
import { OVERPASS_FAILURE_REMARK, type OverpassFetcher, type OverpassFetchHints, type OverpassResponse } from './types';

/**
 * Overpass endpoints in order of preference (ties in expected latency go to the earlier one). Each has its own
 * pacing and breaker. openstreetmap.fr is the most reliable mirror in practice; private.coffee often fails DNS,
 * so it is tried last.
 */
export const OVERPASS_ENDPOINTS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
] as const;

// Timing
const PACE_MS = 1_000;
export const MAX_ACTIVE_PER_ENDPOINT = 2;
const REQUEST_TIMEOUT_MS = 7_000;
/** A probe's longest wait for its turn and its answer, amply. */
const PROBE_MS = 30_000;

// Endpoint health & selection
const BREAKER_BASE_COOLDOWN_MS = 10_000;
const BREAKER_MAX_COOLDOWN_MS = 120_000;
const BREAKER_RATE_LIMIT_COOLDOWN_MS = 30_000;
const SLOW_CANCEL_MS = 3_000;
const SLOW_STRIKES_TO_TRIP = 2;
/**
 * When every endpoint is cooling down, one whose breaker was opened by a single strike at least this long ago
 * (not a 429) may take one early probe, so a stale strike never blanks the next request.
 */
const STALE_STRIKE_PROBE_MS = 3_000;
/** Strikes further apart than this are not "in a row": an hour-old slow query says nothing about the endpoint now. */
const STRIKE_DECAY_MS = 60_000;
const LATENCY_EWMA_ALPHA = 0.3;
const UNKNOWN_LATENCY_MS = 2_500;
/** Expected latency added per call already running on an endpoint (spreads concurrent chunks). */
const ACTIVE_PENALTY_MS = 400;
const RACE_FROM_START_ABOVE_MS = 2_000;
const HEDGE_MIN_MS = 1_000;
const HEDGE_MAX_MS = 2_500;
/**
 * Floor of the early-split trigger (see earlySplitDelayMs): an awaited chunk with no answer after this long (or a bit
 * longer when the mirrors are typically slow) also gets its two halves fetched (the original keeps running;
 * whichever covers the stretch first counts). A cold-area query can hang ~7 s on every mirror while its halves
 * answer in ~2 s. Fast chunks never reach it, so normal routes make no extra calls.
 */
export const EARLY_SPLIT_MS = 3_000;
/** Adaptive ceiling: a mirror that normally answers in ~3 s waits this long (halves keep ~2.5 s of the 6 s soft budget). */
const EARLY_SPLIT_MAX_MS = 3_500;
/** "Silent" means this many times slower than the best usable mirror's typical answer. */
const EARLY_SPLIT_LATENCY_FACTOR = 1.5;

interface EndpointState {
  url: string;
  rank: number;
  pace: MinInterval;
  active: number;
  /** Breaker: open until this time once `failures` > 0; half-open after it (one probe at a time). */
  blockedUntil: number;
  /** Consecutive breaker events (0 = closed); drives the escalating cool-down. */
  failures: number;
  /** Until when a probe is waited for (0: none). One that never reports back went with its request (Workers). */
  probeUntil: number;
  /** Increments per probe; only the latest probe may clear `probeUntil`. */
  probeSeq: number;
  /** EWMA of recent latencies, ms (successes, plus lower bounds from slow cancellations and time-outs). */
  ewmaMs?: number;
  /** Consecutive cancellations after SLOW_CANCEL_MS, time-outs and timed-out/out-of-memory remarks. */
  slowStrikes: number;
  /** When the last strike was recorded (strikes older than STRIKE_DECAY_MS are forgotten). */
  lastStrikeAt: number;
  /** When the breaker last opened, and whether a 429 opened it (rate limits are always respected). */
  openedAt: number;
  rateLimited: boolean;
}

const makeEndpoints = (paceMs: number): EndpointState[] =>
  OVERPASS_ENDPOINTS.map((url, rank) => ({
    url,
    rank,
    pace: new MinInterval(paceMs),
    active: 0,
    blockedUntil: 0,
    failures: 0,
    probeUntil: 0,
    probeSeq: 0,
    slowStrikes: 0,
    lastStrikeAt: 0,
    openedAt: 0,
    rateLimited: false,
  }));

let endpoints = makeEndpoints(PACE_MS);

export function resetOverpassEndpoints(paceMs?: number): void {
  endpoints = makeEndpoints(paceMs ?? PACE_MS);
}

export type EndpointBreakerState = 'closed' | 'open' | 'half-open';

const breakerState = (e: EndpointState, now = Date.now()): EndpointBreakerState =>
  e.failures === 0 ? 'closed' : e.blockedUntil > now ? 'open' : 'half-open';

/** Endpoint health (tests, diagnostics). `blocked` = no new call may start there right now. */
export function overpassEndpointStatus(now = Date.now()): Array<{
  url: string;
  blocked: boolean;
  state: EndpointBreakerState;
  active: number;
  failures: number;
  slowStrikes: number;
  ewmaMs?: number;
}> {
  return endpoints.map((e) => ({
    url: e.url,
    blocked: !isUsable(e, now),
    state: breakerState(e, now),
    active: e.active,
    failures: e.failures,
    slowStrikes: e.slowStrikes,
    ewmaMs: e.ewmaMs,
  }));
}

const isProbing = (e: EndpointState, now = Date.now()) => now < e.probeUntil;

/** Closed, or half-open with no probe running. */
function isUsable(e: EndpointState, now = Date.now()): boolean {
  const state = breakerState(e, now);
  return state === 'closed' || (state === 'half-open' && !isProbing(e, now));
}

const expectedLatencyMs = (e: EndpointState) => e.ewmaMs ?? UNKNOWN_LATENCY_MS;

/**
 * How long an awaited chunk may stay silent before its halves start: EARLY_SPLIT_MS, stretched up to
 * EARLY_SPLIT_MAX_MS when the best usable mirror is typically slow (so a normal 3.8 s answer doesn't cost two extra
 * calls on the public mirrors), never later than that (a real hang still gets its halves inside the budget).
 */
export function earlySplitDelayMs(now = Date.now()): number {
  // Only mirrors we have measured: an unmeasured one says nothing about how slow "normal" is.
  const measured = endpoints.filter((e) => isUsable(e, now) && e.ewmaMs !== undefined);
  if (!measured.length) return EARLY_SPLIT_MS;
  const typical = Math.min(...measured.map((e) => e.ewmaMs!));
  return Math.min(EARLY_SPLIT_MAX_MS, Math.max(EARLY_SPLIT_MS, typical * EARLY_SPLIT_LATENCY_FACTOR));
}

/** Usable endpoints, best first: closed before half-open, then expected latency + load, then preference. */
function rankedEndpoints(now = Date.now()): EndpointState[] {
  const score = (e: EndpointState) => expectedLatencyMs(e) + e.active * ACTIVE_PENALTY_MS;
  return endpoints
    .filter((e) => isUsable(e, now))
    .sort((a, b) => Number(a.failures > 0) - Number(b.failures > 0) || score(a) - score(b) || a.rank - b.rank);
}

/**
 * Every endpoint is cooling down: one opened by a single, not-recent strike that was not a rate limit may take one
 * early probe (the oldest strike first). Repeated failures and 429s keep their full cool-down.
 */
function earlyProbeEndpoint(now = Date.now()): EndpointState | undefined {
  // One early probe at a time across all endpoints: the rest wait out their cool-down.
  if (endpoints.some((e) => isProbing(e, now) && breakerState(e, now) === 'open')) return undefined;
  return endpoints
    .filter((e) => e.failures === 1 && !e.rateLimited && !isProbing(e, now) && breakerState(e, now) === 'open' && now - e.openedAt >= STALE_STRIKE_PROBE_MS)
    .sort((a, b) => a.openedAt - b.openedAt || a.rank - b.rank)[0];
}

export const availableEndpoints = (now = Date.now()) => endpoints.filter((e) => isUsable(e, now));

function allBlockedError(): UpstreamError {
  return new UpstreamError('Overpass API rate limit cool-down', 'Overpass', 429, 'ALL_BLOCKED');
}

export const isAllBlocked = (err: unknown) => err instanceof UpstreamError && err.providerCode === 'ALL_BLOCKED';

/** True for failures that say "this endpoint is unhealthy right now" (never for local pacing or our own cancellation). */
export function isOverpassBreakerEvent(err: unknown): boolean {
  if (!(err instanceof UpstreamError) || err.provider !== 'Overpass') return false;
  if (err.providerCode === 'CANCELLED' || err.providerCode === 'ALL_BLOCKED') return false;
  if (err.status === 429 || (err.status !== undefined && err.status >= 500)) return true;
  return err.providerCode === 'TIMEOUT' || err.providerCode === 'UNREACHABLE' || err.providerCode === 'BAD_BODY' || err.providerCode === 'REMARK';
}

/**
 * Failures that may say more about the query than the endpoint: no answer in time, or a timed-out / out-of-memory
 * remark. One of them is a strike (two in a row open the breaker), and the chunk may be split and retried.
 */
export function isQuerySpecificOverpassFailure(err: unknown): boolean {
  if (!(err instanceof UpstreamError) || err.provider !== 'Overpass') return false;
  return err.providerCode === 'TIMEOUT' || err.providerCode === 'REMARK' || err.status === 504;
}

const isCancellation = (err: unknown) => err instanceof UpstreamError && err.provider === 'Overpass' && err.providerCode === 'CANCELLED';

function blendLatency(e: EndpointState, sampleMs: number, lowerBound: boolean): void {
  if (e.ewmaMs === undefined) e.ewmaMs = sampleMs;
  else {
    const blended = LATENCY_EWMA_ALPHA * sampleMs + (1 - LATENCY_EWMA_ALPHA) * e.ewmaMs;
    // A lower bound (we never saw the answer) may only make the estimate worse.
    e.ewmaMs = lowerBound ? Math.max(e.ewmaMs, blended) : blended;
  }
}

function recordSuccess(e: EndpointState, latencyMs: number): void {
  e.failures = 0;
  e.blockedUntil = 0;
  e.slowStrikes = 0;
  blendLatency(e, latencyMs, false);
}

function openBreaker(e: EndpointState, err?: unknown): void {
  e.failures++;
  e.slowStrikes = 0;
  let cooldown = Math.min(BREAKER_MAX_COOLDOWN_MS, BREAKER_BASE_COOLDOWN_MS * 2 ** (e.failures - 1));
  const rateLimited = err instanceof UpstreamError && err.status === 429;
  if (rateLimited) cooldown = Math.max(cooldown, BREAKER_RATE_LIMIT_COOLDOWN_MS);
  e.rateLimited = rateLimited;
  e.openedAt = Date.now();
  e.blockedUntil = Math.max(e.blockedUntil, e.openedAt + cooldown);
}

/** A slow cancellation, time-out or timed-out remark: SLOW_STRIKES_TO_TRIP of them in a row open the breaker. */
function recordStrike(e: EndpointState, err?: unknown): void {
  const now = Date.now();
  if (now - e.lastStrikeAt > STRIKE_DECAY_MS) e.slowStrikes = 0;
  e.lastStrikeAt = now;
  if (++e.slowStrikes >= SLOW_STRIKES_TO_TRIP) openBreaker(e, err);
}

/** Our own cancellation of a sent call: not a failure, but a slow one is a health signal. */
function recordCancellation(e: EndpointState, elapsedMs: number): void {
  if (elapsedMs < SLOW_CANCEL_MS) return;
  blendLatency(e, elapsedMs * 1.25, true); // it would have taken longer than this
  recordStrike(e);
}

/** Rejects as soon as `signal` aborts, even when `p` ignores the signal. */
export function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(new Error('aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** One POST to one endpoint, with its own time-out. Validates the body before anyone can cache it. */
async function fetchOverpassOnce(url: string, query: string, signal: AbortSignal): Promise<OverpassResponse> {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, REQUEST_TIMEOUT_MS);
  const onAbort = () => ac.abort();
  if (signal.aborted) ac.abort();
  else signal.addEventListener('abort', onAbort, { once: true });

  let status = 0;
  let text = '';
  try {
    const res = await raceAbort(
      fetch(url, {
        method: 'POST',
        signal: ac.signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ data: query }).toString(),
      }),
      ac.signal,
    );
    status = res.status;
    text = await raceAbort(res.text(), ac.signal);
  } catch (err) {
    if (timedOut) {
      throw new UpstreamError(`Overpass did not answer within ${Math.round(REQUEST_TIMEOUT_MS / 1000)} s`, 'Overpass', undefined, 'TIMEOUT');
    }
    if (signal.aborted) throw new UpstreamError('Overpass request was cancelled', 'Overpass', undefined, 'CANCELLED');
    const reason = err instanceof Error ? err.message : String(err);
    throw new UpstreamError(`Overpass is unreachable (${reason.replace(/https?:\/\/\S+/g, '[url]')})`, 'Overpass', undefined, 'UNREACHABLE');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }

  if (status < 200 || status >= 300) {
    throw new UpstreamError(`Overpass returned HTTP ${status}`, 'Overpass', status, undefined, text.slice(0, 200));
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Overpass serves some overload/error pages as HTML with status 200.
    throw new UpstreamError('Overpass returned a page that is not JSON', 'Overpass', status, 'BAD_BODY');
  }
  if (!body || typeof body !== 'object' || !Array.isArray((body as OverpassResponse).elements)) {
    throw new UpstreamError('Overpass returned an unexpected response', 'Overpass', status, 'BAD_BODY');
  }
  const remark = (body as { remark?: unknown }).remark;
  if (typeof remark === 'string' && OVERPASS_FAILURE_REMARK.test(remark)) {
    // Time-outs and out-of-memory come back as 200 with partial elements and a remark: treat as a failure.
    throw new UpstreamError('Overpass could not finish the query', 'Overpass', status, 'REMARK', remark.slice(0, 200));
  }
  return body as OverpassResponse;
}

async function attemptEndpoint(ep: EndpointState, query: string, signal: AbortSignal, onSent: () => void): Promise<OverpassResponse> {
  ep.active++;
  const probe = ep.failures > 0; // half-open: this call is the probe
  // A token, so a stale probe settling late never clears the flag of a newer one.
  const probeToken = probe ? ++ep.probeSeq : 0;
  if (probe) ep.probeUntil = Date.now() + PROBE_MS;
  let sentAt: number | undefined;
  try {
    await ep.pace.wait(signal); // pacer rejections have provider 'pacer' and never trip the breaker
    sentAt = Date.now();
    onSent();
    const body = await fetchOverpassOnce(ep.url, query, signal);
    recordSuccess(ep, Date.now() - sentAt);
    return body;
  } catch (err) {
    if (isOverpassBreakerEvent(err)) {
      if (err instanceof UpstreamError && err.providerCode === 'TIMEOUT') blendLatency(ep, REQUEST_TIMEOUT_MS, true);
      // A probe that fails re-opens at once; otherwise one heavy query's time-out is a strike, not an outage.
      if (isQuerySpecificOverpassFailure(err) && (err as UpstreamError).status !== 504 && !probe) recordStrike(ep, err);
      else openBreaker(ep, err);
    } else if (sentAt !== undefined && isCancellation(err)) {
      recordCancellation(ep, Date.now() - sentAt);
    }
    throw err;
  } finally {
    ep.active--;
    if (probe && ep.probeSeq === probeToken) ep.probeUntil = 0;
  }
}

/** Delay before hedging to the next endpoint, from the leading endpoint's latency. */
const hedgeDelayMs = (e: EndpointState) => Math.min(HEDGE_MAX_MS, Math.max(HEDGE_MIN_MS, 2 * expectedLatencyMs(e)));

/** Race a second endpoint from t=0 when the leader's latency is unknown, slow or it is only being probed. */
const raceFromStart = (e: EndpointState) => e.ewmaMs === undefined || e.ewmaMs > RACE_FROM_START_ABOVE_MS || e.failures > 0;

/** More chunks in flight than usable endpoints: they fan out 1:1 instead of each doubling up on a second endpoint. */
const saturated = (hints: OverpassFetchHints | undefined) => (hints?.concurrent ?? 1) > availableEndpoints().length;

/**
 * Default fetcher: best endpoint first (latency EWMA + load), a second one raced
 * from t=0 when the first is unknown or slow, otherwise hedged after ~2x its
 * latency; failover on error. The first answer wins; the others are cancelled.
 */
export const defaultOverpassFetcher: OverpassFetcher = (query, signal, hints) => {
  const order = rankedEndpoints();
  /** Set when every endpoint is cooling down and a stale single strike gets one early probe. */
  let earlyProbe: EndpointState | undefined;
  if (!order.length) {
    earlyProbe = earlyProbeEndpoint();
    if (!earlyProbe) return Promise.reject(allBlockedError());
    order.push(earlyProbe);
  }
  if (signal?.aborted) return Promise.reject(new UpstreamError('Overpass request was cancelled', 'Overpass', undefined, 'CANCELLED'));

  return new Promise<OverpassResponse>((resolve, reject) => {
    let next = 0;
    let running = 0;
    let settled = false;
    let lastErr: unknown;
    let sentReported = false;
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    const attempts: AbortController[] = [];

    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      signal?.removeEventListener('abort', onAbort);
      for (const a of attempts) a.abort(); // losers (sent or still pacing) are cancelled
      done();
    };
    const onAbort = () => finish(() => reject(new UpstreamError('Overpass request was cancelled', 'Overpass', undefined, 'CANCELLED')));
    signal?.addEventListener('abort', onAbort, { once: true });

    /** Starts the next usable endpoint; returns false when none is left. */
    const launch = (): boolean => {
      if (settled) return true;
      clearTimeout(hedgeTimer);
      hedgeTimer = undefined;
      let ep: EndpointState | undefined;
      while (next < order.length && !ep) {
        const candidate = order[next++];
        if (isUsable(candidate) || (candidate === earlyProbe && !isProbing(candidate))) ep = candidate;
      }
      if (!ep) {
        if (running === 0) finish(() => reject(lastErr instanceof Error ? lastErr : allBlockedError()));
        return false;
      }
      const leader = ep;
      const ac = new AbortController();
      attempts.push(ac);
      running++;
      // The hedge clock starts when the request is actually sent, not while it waits for its pacing slot.
      const onSent = () => {
        if (!settled && !sentReported) {
          sentReported = true;
          hints?.onSent?.();
        }
        if (!settled && next < order.length && attempts[attempts.length - 1] === ac) hedgeTimer = setTimeout(launch, hedgeDelayMs(leader));
      };
      attemptEndpoint(ep, query, ac.signal, onSent).then(
        (body) => {
          running--;
          finish(() => resolve(body));
        },
        (err) => {
          running--;
          if (settled) return;
          // A time-out (the query may be too heavy) is reported over a later unrelated failure: it decides whether the chunk is split.
          if (!isQuerySpecificOverpassFailure(lastErr) || isQuerySpecificOverpassFailure(err)) lastErr = err;
          launch();
        },
      );
      return true;
    };

    const first = order[0];
    launch();
    if (raceFromStart(first) && !saturated(hints)) launch();
  });
};
