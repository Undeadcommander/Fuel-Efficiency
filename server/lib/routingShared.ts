/**
 * WORKSTREAM B: helpers shared by the routing providers (TomTom, OSRM,
 * Open-Meteo, Photon): HTTP with time-outs, small caches, route labels,
 * de-duplication and section utilities. Nothing here logs URLs, because
 * TomTom URLs carry the API key.
 */
import { haversineM, pointAtDistance } from '../../src/shared/geo';
import { mphToMs } from '../../src/shared/units';
import type {
  LatLng,
  RoadKind,
  RoadSection,
  RouteCandidate,
  RoutePoint,
  SpeedLimitSection,
  VehicleProfile,
} from '../../src/shared/types';

/** Generic client name for third-party services (no personal details). */
export const USER_AGENT = 'ThrottleCoach/1.0 (open-source driving coach; server-side requests)';

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly status?: number,
    /** Provider error code when one was returned (e.g. TomTom "MAP_MATCHING_FAILURE"). */
    readonly providerCode?: string,
    /** Provider error message (never contains our key). */
    readonly providerMessage?: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

// ---------------------------------------------------------------------------
// Circuit breaker: after a provider says "quota/rate limit" (429) or "key rejected"
// (403), stop calling it for a while instead of burning requests on every call.
// ---------------------------------------------------------------------------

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

function noteStatus(provider: string, status: number) {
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

/** Removes credentials from a URL before it is ever logged or put in an error. */
export function redactUrl(url: string): string {
  return url.replace(/([?&](?:key|apiKey|api_key)=)[^&]*/gi, '$1***');
}

interface FetchOptions {
  provider: string;
  timeoutMs: number;
  init?: RequestInit;
  signal?: AbortSignal;
}

async function doFetch(url: string, { provider, timeoutMs, init, signal }: FetchOptions): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  try {
    return await fetch(url, {
      ...init,
      signal: combined,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(init?.headers as Record<string, string>) },
    });
  } catch (err) {
    if (timeout.aborted) throw new UpstreamError(`${provider} did not answer within ${Math.round(timeoutMs / 1000)} s`, provider);
    if (signal?.aborted) throw new UpstreamError(`${provider} request was cancelled`, provider);
    const reason = err instanceof Error ? err.message : String(err);
    throw new UpstreamError(`${provider} is unreachable (${reason.replace(/https?:\/\/\S+/g, '[url]')})`, provider);
  }
}

/** Fetches JSON. Non-2xx responses become UpstreamError with the provider's error code/message when present. */
export async function fetchJson<T>(url: string, opts: FetchOptions): Promise<T> {
  const res = await doFetch(url, opts);
  const text = await res.text();
  if (!res.ok) {
    noteStatus(opts.provider, res.status);
    let code: string | undefined;
    let message: string | undefined;
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      const detailed = body.detailedError as { code?: string; message?: string } | undefined;
      const error = body.error as { description?: string } | string | undefined;
      code = detailed?.code ?? (typeof body.code === 'string' ? body.code : undefined);
      message =
        detailed?.message ??
        (typeof body.message === 'string' ? body.message : undefined) ??
        (typeof error === 'string' ? error : error?.description);
    } catch {
      message = text.slice(0, 200);
    }
    throw new UpstreamError(`${opts.provider} returned HTTP ${res.status}`, opts.provider, res.status, code, message);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpstreamError(`${opts.provider} returned invalid JSON`, opts.provider, res.status);
  }
}

/** Fetches a binary body (map tiles). */
export async function fetchBinary(url: string, opts: FetchOptions): Promise<{ body: Buffer; contentType: string }> {
  const res = await doFetch(url, { ...opts, init: { ...opts.init, headers: { Accept: 'image/*' } } });
  if (!res.ok) {
    noteStatus(opts.provider, res.status);
    throw new UpstreamError(`${opts.provider} returned HTTP ${res.status}`, opts.provider, res.status);
  }
  return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'image/png' };
}

// ---------------------------------------------------------------------------
// Caching & concurrency
// ---------------------------------------------------------------------------

/** Map-backed LRU with per-entry expiry and an optional byte budget. */
export class TtlLru<V> {
  private readonly map = new Map<string, { value: V; expires: number; size: number }>();
  private bytes = 0;
  private lastSweep = Date.now();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly maxBytes = Infinity,
    private readonly sizeOf: (v: V) => number = () => 0,
    /** Called whenever an entry leaves the cache (replaced, expired, evicted, deleted or cleared). */
    private readonly onEvict?: (key: string, value: V) => void,
  ) {}

  has(key: string): boolean {
    const hit = this.map.get(key);
    if (!hit) return false;
    if (hit.expires < Date.now()) {
      this.delete(key);
      return false;
    }
    return true;
  }

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      this.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: string, value: V, ttlMs = this.ttlMs): void {
    this.delete(key);
    this.sweepExpired();
    const size = this.sizeOf(value);
    if (size > this.maxBytes) {
      // Never fits: keeping it would throw out everything else, and then itself.
      this.onEvict?.(key, value);
      return;
    }
    this.map.set(key, { value, expires: Date.now() + ttlMs, size });
    this.bytes += size;
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }

  delete(key: string): void {
    const hit = this.map.get(key);
    if (!hit) return;
    this.bytes -= hit.size;
    this.map.delete(key);
    this.onEvict?.(key, hit.value);
  }

  /** Drops expired entries (at most every 5 s) so idle-but-expired values don't pin memory. */
  sweepExpired(now = Date.now(), force = false): void {
    if (!force && now - this.lastSweep < 5_000) return;
    this.lastSweep = now;
    for (const [k, v] of this.map) if (v.expires < now) this.delete(k);
  }

  get byteSize(): number {
    return this.bytes;
  }

  clear(): void {
    const entries = this.onEvict ? [...this.map] : [];
    this.map.clear();
    this.bytes = 0;
    for (const [k, v] of entries) this.onEvict!(k, v.value);
  }

  get size(): number {
    return this.map.size;
  }
}

/** Runs `fn` over `items` with at most `limit` in flight; preserves order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Sliding-window pacer: at most `limit` calls start in any `windowMs`, at
 * least `minGapMs` apart. Waiters are served FIFO; an aborted waiter leaves the
 * queue without taking a slot, so the callers behind it move up (cancelled
 * hedges never delay later calls). The backlog is capped, so a burst can't
 * queue minutes of work behind it.
 *
 * Every waiter arms its own timer (created in its own request's context) and
 * any of them drains the queue. On Cloudflare Workers a timer dies with the
 * request that created it, so one shared timer armed by an ended request
 * would strand every waiter behind it.
 */
export type PacerPriority = 'foreground' | 'background';

export class WindowPacer {
  /** Start times of recent grants, oldest first (at most `limit` kept). */
  private readonly grants: number[] = [];
  private readonly waiters: Array<{ priority: PacerPriority; grant: () => void }> = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxQueue = 8,
    private readonly minGapMs = 0,
  ) {}

  /** Earliest time a new call may start, from the recorded grants alone. */
  private nextFreeAt(now: number): number {
    while (this.grants.length > this.limit) this.grants.shift();
    let t = now;
    if (this.grants.length >= this.limit) t = Math.max(t, this.grants[this.grants.length - this.limit] + this.windowMs);
    const last = this.grants[this.grants.length - 1];
    if (last !== undefined) t = Math.max(t, last + this.minGapMs);
    return t;
  }

  /** Waiting callers (tests, diagnostics). */
  get queued(): number {
    return this.waiters.length;
  }

  wait(signal?: AbortSignal, priority: PacerPriority = 'foreground'): Promise<void> {
    if (signal?.aborted) return Promise.reject(new UpstreamError('request was cancelled', 'pacer'));
    const now = Date.now();
    const free = this.nextFreeAt(now);
    const hasHigherOrEqualQueued =
      priority === 'background' ? this.waiters.length > 0 : this.waiters.some((w) => w.priority === 'foreground');
    if (!hasHigherOrEqualQueued && free <= now) {
      this.grants.push(now);
      return Promise.resolve();
    }
    // Slots ahead of this caller: foreground callers only count foreground waiters so background prefetch can never
    // crowd out a user-initiated request with 503.
    const queuedAhead =
      priority === 'foreground' ? this.waiters.filter((w) => w.priority === 'foreground').length : this.waiters.length;
    if (queuedAhead + (free > now ? 1 : 0) >= this.maxQueue) {
      return Promise.reject(new UpstreamError('provider is busy; try again shortly', 'pacer', 503));
    }
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopTimer = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      };
      const waiter = {
        priority,
        grant: () => {
          stopTimer();
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const arm = () => {
        const at = Date.now();
        timer = setTimeout(
          () => {
            timer = undefined;
            this.drain();
            if (this.waiters.includes(waiter)) arm();
          },
          Math.max(0, this.nextFreeAt(at) - at),
        );
      };
      const onAbort = () => {
        stopTimer();
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1); // never granted: no slot is used
        reject(new UpstreamError('request was cancelled', 'pacer'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (priority === 'foreground') {
        // Insert behind existing foreground waiters, ahead of background waiters.
        const firstBg = this.waiters.findIndex((w) => w.priority === 'background');
        if (firstBg >= 0) this.waiters.splice(firstBg, 0, waiter);
        else this.waiters.push(waiter);
      } else {
        this.waiters.push(waiter);
      }
      arm();
    });
  }

  /** Grants every waiter whose slot has come, foreground FIFO before background FIFO. Any waiter's timer may call it. */
  private drain(): void {
    const now = Date.now();
    while (this.waiters.length && this.nextFreeAt(now) <= now) {
      this.grants.push(now);
      this.waiters.shift()!.grant();
    }
  }
}

/**
 * Spaces calls to a polite provider (e.g. Nominatim: 1 request/second): one
 * call per `intervalMs`, FIFO, abortable without leaking a slot, capped backlog.
 */
export class MinInterval extends WindowPacer {
  constructor(intervalMs: number, maxQueue = 8) {
    super(1, intervalMs, maxQueue);
  }
}

/**
 * De-duplicates identical concurrent work (e.g. two tabs planning the same
 * route). The shared task is aborted only when every waiting client has
 * aborted, so one client leaving doesn't cancel the others.
 *
 * On Workers a task ends with the request that started it, when that client goes away (a page reloaded while it plans):
 * its promise then never settles, not even its own `finally`, and waiting for it from another request throws. Whoever
 * joined it starts the task afresh.
 */
export class SharedInflight<T> {
  private readonly map = new Map<string, { promise: Promise<T>; controller: AbortController; refs: number; settled?: boolean }>();

  /**
   * Joins (or starts) the shared task for `key`. Rejects as soon as `clientSignal` aborts, even while other
   * callers keep the shared task alive, so every caller stays bounded by its own deadline.
   */
  run(key: string, clientSignal: AbortSignal, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (clientSignal.aborted) return Promise.reject(new UpstreamError('request was cancelled', 'shared'));
    let entry = this.map.get(key);
    let joined = true;
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const created: { promise: Promise<T>; controller: AbortController; refs: number; settled?: boolean } = {
        controller,
        refs: 0,
        promise: Promise.resolve() as unknown as Promise<T>,
      };
      let started: Promise<T>;
      try {
        started = task(controller.signal);
      } catch (err) {
        started = Promise.reject(err);
      }
      created.promise = started.finally(() => {
        created.settled = true;
        if (this.map.get(key) === created) this.map.delete(key);
      });
      this.map.set(key, created);
      entry = created;
      joined = false;
    }
    const shared = entry;
    shared.refs++;
    return new Promise<T>((resolve, reject) => {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        shared.refs--;
        if (shared.refs <= 0) shared.controller.abort();
      };
      const onAbort = () => {
        release();
        reject(new UpstreamError('request was cancelled', 'shared'));
      };
      clientSignal.addEventListener('abort', onAbort, { once: true });
      shared.promise.then(
        (v) => {
          clientSignal.removeEventListener('abort', onAbort);
          released = true;
          resolve(v);
        },
        (e: unknown) => {
          clientSignal.removeEventListener('abort', onAbort);
          released = true;
          if (joined && !shared.settled && !clientSignal.aborted) {
            // Not the task's own failure: the request it ran in is gone.
            if (this.map.get(key) === shared) this.map.delete(key);
            this.run(key, clientSignal, task).then(resolve, reject);
            return;
          }
          reject(e);
        },
      );
    });
  }

  get size(): number {
    return this.map.size;
  }
}

// ---------------------------------------------------------------------------
// Route labels
// ---------------------------------------------------------------------------

/** A stretch of the route driven on one named/numbered road. */
export interface RoadStretch {
  name?: string;
  /** Road number(s), e.g. "I-280" or "US 101;CA 82". */
  ref?: string;
  startDistanceM: number;
  endDistanceM: number;
  /** Side streets passed along this stretch (OSRM step intersections after the maneuver point). */
  crossings?: number; // added by B (OSRM road detail)
  /** Typical OSRM speed (m/s) before the limit estimate: keeps the residential (~25 km/h) vs faster-road difference. */
  rawSpeedMs?: number; // added by B (OSRM road detail)
}

const SUFFIXES: Array<[RegExp, string]> = [
  [/\bBoulevard\b/g, 'Blvd'],
  [/\bAvenue\b/g, 'Ave'],
  [/\bStreet\b/g, 'St'],
  [/\bRoad\b/g, 'Rd'],
  [/\bDrive\b/g, 'Dr'],
  [/\bParkway\b/g, 'Pkwy'],
  [/\bHighway\b/g, 'Hwy'],
  [/\bFreeway\b/g, 'Fwy'],
  [/\bExpressway\b/g, 'Expy'],
  [/\bLane\b/g, 'Ln'],
  [/\bNorth\b/g, 'N'],
  [/\bSouth\b/g, 'S'],
  [/\bEast\b/g, 'E'],
  [/\bWest\b/g, 'W'],
];

export function shortRoadName(name: string): string {
  let s = name.trim();
  for (const [re, rep] of SUFFIXES) s = s.replace(re, rep);
  return s;
}

/** "I 280" / "I-280" / "Interstate 280" -> "I-280"; "US 101" -> "US-101"; "CA 92" -> "CA-92"; "SR 9" -> "SR-9". */
export function normalizeRef(ref: string): string | undefined {
  const first = ref.split(/[;,/]/)[0]?.trim();
  if (!first) return undefined;
  const m = first.match(/^(Interstate|I|US|U\.S\.|[A-Z]{2}|SR|CR|Hwy|Route)[\s-]*(\d+[A-Z]?)(?:\s*(Business|Bus|Alt|Spur|Bypass))?/i);
  if (!m) return first.length <= 12 ? first : undefined;
  let prefix = m[1].toUpperCase().replace(/\./g, '');
  if (prefix === 'INTERSTATE') prefix = 'I';
  if (prefix === 'HWY' || prefix === 'ROUTE') prefix = 'SR';
  return `${prefix}-${m[2].toUpperCase()}${m[3] ? ` ${m[3][0].toUpperCase()}${m[3].slice(1).toLowerCase()}` : ''}`;
}

/**
 * Signed direction for a numbered road. Primary Interstates/US routes (1-2
 * digits) and state routes follow the parity rule (odd = N/S, even = E/W);
 * 3-digit Interstate/US spurs are signed by their own orientation, so use the
 * dominant axis of travel (N/S favored, as most diagonal spurs like US-101 or I-405 are signed).
 */
export function cardinal(ref: string | undefined, dLat: number, dLngScaled: number): string {
  const ns = dLat >= 0 ? 'N' : 'S';
  const ew = dLngScaled >= 0 ? 'E' : 'W';
  const m = ref?.match(/^([A-Z]+)-(\d+)/);
  if (m) {
    const n = Number(m[2]);
    const spur = (m[1] === 'I' || m[1] === 'US') && m[2].length >= 3;
    if (!spur) return n % 2 === 1 ? ns : ew;
  }
  return Math.abs(dLat) * 1.6 >= Math.abs(dLngScaled) ? ns : ew;
}

interface RoadShare {
  key: string;
  display: string;
  lengthM: number;
}

/** Total distance per road, longest first, with a cardinal direction for numbered highways. */
export function roadShares(stretches: readonly RoadStretch[], points: readonly RoutePoint[]): RoadShare[] {
  const acc = new Map<string, { display: string; lengthM: number; dLat: number; dLng: number; numbered: boolean }>();
  for (const s of stretches) {
    const len = s.endDistanceM - s.startDistanceM;
    if (!(len > 0)) continue;
    const ref = s.ref ? normalizeRef(s.ref) : undefined;
    const name = s.name?.trim() ? shortRoadName(s.name) : undefined;
    const display = ref ?? name;
    if (!display) continue;
    const key = display.toLowerCase();
    const a = points.length ? pointAtDistance(points as RoutePoint[], s.startDistanceM) : undefined;
    const b = points.length ? pointAtDistance(points as RoutePoint[], s.endDistanceM) : undefined;
    const cur = acc.get(key) ?? { display, lengthM: 0, dLat: 0, dLng: 0, numbered: Boolean(ref && /\d/.test(ref)) };
    cur.lengthM += len;
    if (a && b) {
      cur.dLat += b.lat - a.lat;
      cur.dLng += (b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180);
    }
    acc.set(key, cur);
  }
  return [...acc.entries()]
    .map(([key, v]) => ({
      key,
      lengthM: v.lengthM,
      display: v.numbered ? `${v.display} ${cardinal(v.display, v.dLat, v.dLng)}` : v.display,
    }))
    .sort((x, y) => y.lengthM - x.lengthM);
}

/** "Via I-280 N" or "Via I-280 N & CA-92 W" from the roads that carry most of the distance. */
export function labelFromShares(shares: readonly RoadShare[], totalM: number, fallback: string): string {
  const [first, second] = shares;
  if (!first || totalM <= 0) return fallback;
  if (first.lengthM / totalM < 0.55 && second && second.lengthM / totalM >= 0.12) return `Via ${first.display} & ${second.display}`;
  return `Via ${first.display}`;
}

/**
 * Makes labels unique within one response: duplicates get the road that best
 * distinguishes them ("Via I-280 N & Page Mill Rd"), then an ordinal.
 */
export function uniquifyLabels(items: Array<{ label: string; shares: RoadShare[] }>): string[] {
  const labels = items.map((i) => i.label);
  const groups = new Map<string, number[]>();
  labels.forEach((l, i) => groups.set(l, [...(groups.get(l) ?? []), i]));
  for (const idxs of groups.values()) {
    if (idxs.length < 2) continue;
    for (const i of idxs) {
      const others = idxs.filter((j) => j !== i);
      let best: RoadShare | undefined;
      let bestGain = 0;
      for (const s of items[i].shares) {
        if (labels[i].includes(s.display)) continue;
        const otherMax = Math.max(0, ...others.map((j) => items[j].shares.find((o) => o.key === s.key)?.lengthM ?? 0));
        const gain = s.lengthM - otherMax;
        if (gain > bestGain) {
          bestGain = gain;
          best = s;
        }
      }
      if (best && bestGain > 300) labels[i] = `${labels[i]} & ${best.display}`;
    }
  }
  const seen = new Map<string, number>();
  return labels.map((l) => {
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return n === 1 ? l : `${l} (${n})`;
  });
}

// ---------------------------------------------------------------------------
// Geometry comparison
// ---------------------------------------------------------------------------

function resample(points: readonly RoutePoint[], stepM: number): LatLng[] {
  const total = points.at(-1)?.distanceM ?? 0;
  if (points.length < 2 || !(total > 0)) return points.length ? [{ lat: points[0].lat, lng: points[0].lng }] : [];
  const out: LatLng[] = [];
  let j = 0;
  const lastIdx = points.length - 1;
  for (let d = 0; d <= total; d += stepM) {
    while (j < lastIdx - 1 && points[j + 1].distanceM < d) j++;
    const a = points[j];
    const b = points[Math.min(j + 1, lastIdx)];
    const span = b.distanceM - a.distanceM;
    const t = span > 0 ? Math.min(1, Math.max(0, (d - a.distanceM) / span)) : 0;
    out.push({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t });
  }
  out.push({ lat: points[lastIdx].lat, lng: points[lastIdx].lng });
  return out;
}

const CELL = 0.001; // ~100 m
const cellKey = (ci: number, cj: number) => ci * 400_000 + cj; // |cj| < 180_000 keeps keys unique

/**
 * Resampled geometry reused while comparing several routes. Scoped to one
 * comparison pass (never module-level): the grids are about twice the size of
 * the route itself, and a module-level WeakMap kept them alive for as long as
 * a cached response held the points array.
 */
export interface OverlapScratch {
  grids: Map<readonly RoutePoint[], Map<number, LatLng[]>>;
  samples: Map<readonly RoutePoint[], LatLng[]>;
}

const newScratch = (): OverlapScratch => ({ grids: new Map(), samples: new Map() });

function gridOf(points: readonly RoutePoint[], scratch: OverlapScratch): Map<number, LatLng[]> {
  let grid = scratch.grids.get(points);
  if (grid) return grid;
  grid = new Map();
  for (const p of resample(points, 20)) {
    const k = cellKey(Math.floor(p.lat / CELL), Math.floor(p.lng / CELL));
    const list = grid.get(k);
    if (list) list.push(p);
    else grid.set(k, [p]);
  }
  scratch.grids.set(points, grid);
  return grid;
}

function samplesOf(points: readonly RoutePoint[], scratch: OverlapScratch): LatLng[] {
  let s = scratch.samples.get(points);
  if (!s) scratch.samples.set(points, (s = resample(points, 100)));
  return s;
}

/** Fraction of `a` (sampled every 100 m) lying within `toleranceM` of `b`. */
export function overlapFraction(
  a: readonly RoutePoint[],
  b: readonly RoutePoint[],
  toleranceM = 40,
  scratch: OverlapScratch = newScratch(),
): number {
  if (a.length < 2 || b.length < 2) return 0;
  const grid = gridOf(b, scratch);
  const samples = samplesOf(a, scratch);
  let hits = 0;
  for (const p of samples) {
    const ci = Math.floor(p.lat / CELL);
    const cj = Math.floor(p.lng / CELL);
    let found = false;
    for (let di = -1; di <= 1 && !found; di++) {
      for (let dj = -1; dj <= 1 && !found; dj++) {
        for (const q of grid.get(cellKey(ci + di, cj + dj)) ?? []) {
          if (haversineM(p, q) <= toleranceM) {
            found = true;
            break;
          }
        }
      }
    }
    if (found) hits++;
  }
  return hits / samples.length;
}

/** Near-identical geometry: similar length and >= 95% mutual overlap. */
export function sameRoute(a: RouteCandidate, b: RouteCandidate, scratch: OverlapScratch = newScratch()): boolean {
  const ratio = a.lengthM / Math.max(1, b.lengthM);
  if (ratio < 0.97 || ratio > 1.03) return false;
  // Cheap reject across quartiles before allocating 20 m spatial grids: two >=95% overlapping routes
  // stay close at almost every fractional distance along their length.
  const threshold = Math.max(2_000, 0.1 * a.lengthM);
  let far = 0;
  for (const frac of [0.5, 0.2, 0.4, 0.6, 0.8]) {
    const pa = pointAtDistance(a.points, a.lengthM * frac);
    const pb = pointAtDistance(b.points, b.lengthM * frac);
    const gap = haversineM(pa, pb);
    if (frac === 0.5 && gap > threshold) return false;
    if (gap > Math.max(300, 0.03 * a.lengthM)) far++;
    if (far >= 2) return false;
  }
  return overlapFraction(a.points, b.points, 40, scratch) >= 0.95 && overlapFraction(b.points, a.points, 40, scratch) >= 0.95;
}

/** Drops near-duplicates, keeping the earliest candidate (callers order by flavor priority). */
export function dedupeRoutes(routes: readonly RouteCandidate[]): RouteCandidate[] {
  const kept: RouteCandidate[] = [];
  const scratch = newScratch();
  for (const r of routes) if (!kept.some((k) => sameRoute(k, r, scratch))) kept.push(r);
  return kept;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export interface Interval {
  start: number;
  end: number;
}

/** Merges overlapping/adjacent intervals (gap <= joinM). */
export function mergeIntervals(list: readonly Interval[], joinM = 1): Interval[] {
  const sorted = [...list].filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out.at(-1);
    if (last && i.start <= last.end + joinM) last.end = Math.max(last.end, i.end);
    else out.push({ ...i });
  }
  return out;
}

/**
 * Road sections: first a contiguous partition of the whole route into
 * motorway > urban > rural (so "the section at distance d" is always defined),
 * then overlay sections (tunnel / toll / unpaved) that may overlap it.
 */
export function buildRoadSections(
  lengthM: number,
  kinds: { motorway: Interval[]; urban: Interval[]; tunnel?: Interval[]; toll?: Interval[]; unpaved?: Interval[] },
): RoadSection[] {
  const motorway = mergeIntervals(kinds.motorway);
  const urban = mergeIntervals(kinds.urban);
  const cuts = new Set<number>([0, lengthM]);
  for (const i of [...motorway, ...urban]) {
    cuts.add(Math.max(0, Math.min(lengthM, i.start)));
    cuts.add(Math.max(0, Math.min(lengthM, i.end)));
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const inside = (list: Interval[], x: number) => list.some((i) => x >= i.start && x < i.end);
  const base: RoadSection[] = [];
  for (let k = 0; k < sorted.length - 1; k++) {
    const s = sorted[k];
    const e = sorted[k + 1];
    if (e - s < 0.5) {
      // Rounding slivers join the previous section instead of becoming their own.
      const prev = base.at(-1);
      if (prev) prev.endDistanceM = e;
      continue;
    }
    const mid = (s + e) / 2;
    const kind: RoadKind = inside(motorway, mid) ? 'motorway' : inside(urban, mid) ? 'urban' : 'rural';
    const last = base.at(-1);
    if (last && last.kind === kind) last.endDistanceM = e;
    else base.push({ startDistanceM: s, endDistanceM: e, kind });
  }
  if (!base.length && lengthM > 0) base.push({ startDistanceM: 0, endDistanceM: lengthM, kind: 'rural' });
  if (base.length) {
    base[0].startDistanceM = 0;
    base[base.length - 1].endDistanceM = lengthM;
  }
  const overlays: RoadSection[] = [];
  for (const kind of ['tunnel', 'toll', 'unpaved'] as const) {
    for (const i of mergeIntervals(kinds[kind] ?? [])) {
      overlays.push({ startDistanceM: Math.max(0, i.start), endDistanceM: Math.min(lengthM, i.end), kind });
    }
  }
  return [...base, ...overlays];
}

/** Road kind of the contiguous partition at distance d. */
export function roadKindAt(sections: readonly RoadSection[], d: number): RoadKind {
  for (const s of sections) {
    if (s.kind !== 'motorway' && s.kind !== 'urban' && s.kind !== 'rural') continue;
    if (d >= s.startDistanceM && d <= s.endDistanceM) return s.kind;
  }
  return 'rural';
}

/** Conservative US limits used only where the provider has no posted limit. */
export const DEFAULT_LIMIT_MS: Record<'motorway' | 'urban' | 'rural', number> = {
  motorway: mphToMs(55),
  urban: mphToMs(25),
  rural: mphToMs(45),
};

/**
 * Fills gaps in speed-limit coverage with conservative defaults for the road
 * kind, merges equal neighbors, and returns contiguous 0..lengthM sections.
 * Returns how many meters were estimated.
 */
export function completeSpeedLimits(
  known: readonly SpeedLimitSection[],
  roads: readonly RoadSection[],
  lengthM: number,
): { sections: SpeedLimitSection[]; estimatedM: number } {
  const sorted = [...known]
    .filter((s) => s.endDistanceM > s.startDistanceM && s.limitMs > 0)
    .sort((a, b) => a.startDistanceM - b.startDistanceM);
  const out: SpeedLimitSection[] = [];
  let estimatedM = 0;
  const push = (s: number, e: number, limitMs: number) => {
    if (e - s <= 0.01) return;
    const last = out.at(-1);
    if (last && Math.abs(last.limitMs - limitMs) < 0.05 && Math.abs(last.endDistanceM - s) < 0.5) last.endDistanceM = e;
    else out.push({ startDistanceM: s, endDistanceM: e, limitMs });
  };
  const fillGap = (s: number, e: number) => {
    // Split the gap by road kind so each part gets a sensible default.
    const base = roads.filter((r) => r.kind === 'motorway' || r.kind === 'urban' || r.kind === 'rural');
    let cursor = s;
    for (const r of base) {
      const a = Math.max(cursor, r.startDistanceM);
      const b = Math.min(e, r.endDistanceM);
      if (b > a) {
        if (a > cursor) push(cursor, a, DEFAULT_LIMIT_MS.rural);
        push(a, b, DEFAULT_LIMIT_MS[r.kind as 'motorway' | 'urban' | 'rural']);
        cursor = b;
      }
    }
    if (e > cursor) push(cursor, e, DEFAULT_LIMIT_MS.rural);
    estimatedM += e - s;
  };
  let cursor = 0;
  for (const s of sorted) {
    const start = Math.max(cursor, s.startDistanceM);
    const end = Math.min(lengthM, s.endDistanceM);
    if (end <= start) continue;
    if (start > cursor + 1) fillGap(cursor, start);
    push(Math.max(cursor, start), end, s.limitMs);
    cursor = end;
  }
  if (cursor < lengthM - 1) fillGap(cursor, lengthM);
  if (out.length) out[out.length - 1].endDistanceM = lengthM;
  return { sections: out, estimatedM };
}

// ---------------------------------------------------------------------------
// Rough fuel estimate (only used to name fallback candidates "eco")
// ---------------------------------------------------------------------------

function consumptionAt(curve: VehicleProfile['constantSpeedConsumption'], speedKmh: number): number {
  if (!curve.length) return 8;
  if (speedKmh <= curve[0].speedKmh) return curve[0].per100km;
  for (let i = 1; i < curve.length; i++) {
    if (speedKmh <= curve[i].speedKmh) {
      const a = curve[i - 1];
      const b = curve[i];
      const t = (speedKmh - a.speedKmh) / (b.speedKmh - a.speedKmh || 1);
      return a.per100km + (b.per100km - a.per100km) * t;
    }
  }
  return curve[curve.length - 1].per100km;
}

/** Steady-speed consumption over the route at ~95% of each section's limit, plus a stop penalty. */
export function roughFuelUse(route: RouteCandidate, vehicle: VehicleProfile | undefined): number {
  const curve = vehicle?.constantSpeedConsumption ?? [];
  let units = 0;
  for (const s of route.speedLimits) {
    const km = (s.endDistanceM - s.startDistanceM) / 1000;
    units += (km * consumptionAt(curve, s.limitMs * 3.6 * 0.95)) / 100;
  }
  // Each stop costs roughly the energy of ~250 m at 50 km/h.
  units += (route.maneuvers.filter((m) => m.likelyStop).length * 0.25 * consumptionAt(curve, 50)) / 100;
  // Traffic delay idling/creeping: ~0.6 L/h for ICE.
  units += (route.trafficDelayS / 3600) * (vehicle?.fuel.unit === 'kWh' ? 1.5 : 0.6);
  return units;
}

/** Heading change per km (degrees/km), a cheap curviness measure. */
export function curviness(points: readonly RoutePoint[]): number {
  const samples = resample(points, 50);
  let turn = 0;
  for (let i = 2; i < samples.length; i++) {
    const b1 = Math.atan2(samples[i - 1].lng - samples[i - 2].lng, samples[i - 1].lat - samples[i - 2].lat);
    const b2 = Math.atan2(samples[i].lng - samples[i - 1].lng, samples[i].lat - samples[i - 1].lat);
    let d = Math.abs(b2 - b1);
    if (d > Math.PI) d = 2 * Math.PI - d;
    turn += (d * 180) / Math.PI;
  }
  const km = (points.at(-1)?.distanceM ?? 0) / 1000;
  return km > 0 ? turn / km : 0;
}

/** Stable short hash for cache keys / ids. */
export function hashString(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
