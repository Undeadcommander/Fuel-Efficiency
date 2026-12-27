/**
 * fueleconomy.gov REST client (https://www.fueleconomy.gov/feg/ws/). WORKSTREAM A.
 *
 * - Menus: vehicle/menu/{year,make,model,options}. `menuItem` is an array, a
 *   single object (one entry), or the whole body is `null` (empty menu).
 * - Records: vehicle/{id}, a flat object whose values are all strings.
 *
 * Also exports the small upstream toolkit (timeouts, retries, TTL cache, circuit breaker,
 * UpstreamError) that server/lib/vpic.ts shares.
 *
 * When fueleconomy.gov fails (and the persistent cache has nothing), menus and records come from the static vehicle
 * catalog (./vehicleCatalogSource.ts). Its "down for maintenance" page is answered at once instead of retried, and
 * repeated failures pause calls to it for a minute (the catalog and caches answer meanwhile).
 */
import { disambiguateOptions } from '../../src/engine/vehicleData/optionLabels';
import type { VehicleOption } from '../../src/shared/api';
import type { EpaVehicleRecord } from '../../src/shared/types';
import { catalogMakes, catalogModels, catalogOptions } from '../../src/shared/vehicleCatalog';
import type { EdgeCacheStore } from './edgeCache';
import { keepAlive } from './keepAlive';
import { catalogIndex, catalogYear, heldCatalogRecord } from './vehicleCatalogSource';

export const FUELECONOMY_BASE = 'https://www.fueleconomy.gov/ws/rest';
/** Generic client id: never include personal details here. */
export const USER_AGENT = 'ThrottleCoach/1.0 (fuel-economy coaching app)';
export const UPSTREAM_TIMEOUT_MS = 8000;
/** Menu lookups are small and the API usually answers in ~200 ms. */
export const MENU_TIMEOUT_MS = 4000;
export const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * fueleconomy.gov regularly stalls a request for ~20 s (TLS hiccups) and then
 * answers the next one in 200 ms, so its record calls get two retries.
 */
export const FUELECONOMY_RETRIES = 2;
/** Menus are tiny: a stalled attempt is cut off after MENU_TIMEOUT_MS and retried once (worst case ~8 s, was ~24 s). */
export const MENU_RETRIES = 1;

// ---------------------------------------------------------------------------
// Upstream toolkit
// ---------------------------------------------------------------------------

/** An upstream failure, already mapped to the HTTP status + ApiError code we return. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/**
 * Pauses calls to an upstream that keeps failing: after `threshold` failed lookups in a row (or one "down for
 * maintenance" answer) calls fail at once for `cooldownMs`. After that one call (the probe) tries the upstream while
 * the others keep failing fast; its success closes the breaker, its failure pauses again.
 */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private openError: UpstreamError | undefined;
  /** Until when a probe is waited for (0: none). One that never reports back went with its request (Workers). */
  private probeUntil = 0;

  constructor(
    private readonly service: string,
    private readonly threshold = 3,
    private readonly cooldownMs = 60_000,
  ) {}

  /** Throws the "unavailable" error while paused; after the pause, lets one probe through at a time. */
  check(): void {
    if (!this.openError) return;
    if (Date.now() < this.openUntil || Date.now() < this.probeUntil) throw this.openError;
    this.probeUntil = Date.now() + this.cooldownMs;
  }

  /** The upstream answered (a "no such record" answer counts: it is reachable). */
  success(): void {
    this.failures = 0;
    this.openUntil = 0;
    this.openError = undefined;
    this.probeUntil = 0;
  }

  failure(err: UpstreamError): void {
    if (err.code === 'NOT_FOUND') return this.success();
    // A failed probe (the breaker was already open) pauses again, whatever the count.
    const probeFailed = !!this.openError;
    this.probeUntil = 0;
    this.failures++;
    const maintenance = err.code === 'UPSTREAM_MAINTENANCE';
    if (!maintenance && !probeFailed && this.failures < this.threshold) return;
    this.openUntil = Date.now() + this.cooldownMs;
    // Keep saying "maintenance" while a probe fails differently during it.
    this.openError = maintenance
      ? err
      : this.openError ??
        new UpstreamError(`${this.service} is not responding right now. Try again in a minute.`, 503, 'UPSTREAM_UNAVAILABLE');
  }

  /** Calls currently fail fast (paused, or a probe is in flight). */
  get isOpen(): boolean {
    return !!this.openError && (Date.now() < this.openUntil || Date.now() < this.probeUntil);
  }

  reset(): void {
    this.success();
  }
}

/** Tiny TTL cache that also de-duplicates concurrent lookups of the same key. */
export class TtlCache<V> {
  private readonly entries = new Map<string, { expires: number; value: Promise<V>; settled?: boolean }>();
  private lastSweep = Date.now();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 2000,
  ) {}

  /** `keep` decides whether a successful value is worth caching (e.g. not an empty menu from a hiccup). */
  get(key: string, load: () => Promise<V>, keep: (v: V) => boolean = () => true): Promise<V> {
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && hit.expires > now) {
      if (hit.settled) return hit.value;
      return hit.value.catch((err: unknown) => {
        if (hit.settled) throw err;
        // Not the lookup's own failure: the request it ran in is gone (Workers; see SharedInflight).
        if (this.entries.get(key) === hit) this.entries.delete(key);
        return this.get(key, load, keep);
      });
    }
    if (hit) this.entries.delete(key);
    if (now - this.lastSweep > 60_000) {
      this.lastSweep = now;
      for (const [k, e] of this.entries) if (e.expires <= now) this.entries.delete(k);
    }

    const value = load();
    const entry: { expires: number; value: Promise<V>; settled?: boolean } = { expires: now + this.ttlMs, value };
    this.entries.set(key, entry);
    const forget = () => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    };
    // Never cache failures, or values the caller says not to keep.
    value.then(
      (v) => {
        entry.settled = true;
        if (!keep(v)) forget();
      },
      () => {
        entry.settled = true;
        forget();
      },
    );
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return value;
  }

  /** Replaces a key's value (e.g. after a background refresh), restarting its TTL. */
  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { expires: Date.now() + this.ttlMs, value: Promise.resolve(value), settled: true });
  }

  clear() {
    this.entries.clear();
  }

  get size() {
    return this.entries.size;
  }
}

export interface FetchJsonOptions {
  /** Name shown in error messages, e.g. "fueleconomy.gov". */
  service: string;
  timeoutMs?: number;
  /** Extra attempts after a timeout, network error or 5xx. */
  retries?: number;
  /** Pauses calls after repeated failures (see CircuitBreaker). */
  breaker?: CircuitBreaker;
}

/** fueleconomy.gov's maintenance page is an HTML 503 that says so. */
const MAINTENANCE_RE = /down for maintenance|scheduled maintenance|under maintenance/i;

/**
 * GET a JSON document with a per-attempt timeout and a retry for transient
 * failures. Resolves `null` for an empty body or a literal `null`.
 * 404 -> UpstreamError(404, NOT_FOUND); a "down for maintenance" 503 page -> 503 UPSTREAM_MAINTENANCE (not retried);
 * a paused `breaker` -> 503 UPSTREAM_UNAVAILABLE (no request); everything else -> 502 UPSTREAM_FAILED.
 */
export async function fetchJson(url: string, opts: FetchJsonOptions): Promise<unknown> {
  const { breaker } = opts;
  if (!breaker) return fetchJsonAttempts(url, opts);
  breaker.check();
  try {
    const body = await fetchJsonAttempts(url, opts);
    breaker.success();
    return body;
  } catch (err) {
    breaker.failure(err instanceof UpstreamError ? err : new UpstreamError(`Could not reach ${opts.service}`, 502, 'UPSTREAM_FAILED'));
    throw err;
  }
}

async function fetchJsonAttempts(url: string, opts: FetchJsonOptions): Promise<unknown> {
  const { service, timeoutMs = UPSTREAM_TIMEOUT_MS, retries = 1 } = opts;
  let lastError: UpstreamError | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: controller.signal,
      });
      // A 503 body is read too: it tells fueleconomy.gov's maintenance page from a passing hiccup.
      text = res.ok || res.status === 503 ? (await res.text()).trim() : '';
    } catch {
      // Network failure or our timeout: transient, so try again.
      lastError = new UpstreamError(
        controller.signal.aborted ? `${service} did not respond in time` : `Could not reach ${service}`,
        502,
        'UPSTREAM_FAILED',
      );
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 404) throw new UpstreamError(`${service} has no such record`, 404, 'NOT_FOUND');
    if (res.status === 503 && MAINTENANCE_RE.test(text)) {
      // Maintenance lasts minutes to hours: retrying now only slows the answer down.
      throw new UpstreamError(`${service} is down for maintenance right now. Try again later.`, 503, 'UPSTREAM_MAINTENANCE');
    }
    if (!res.ok) {
      lastError = new UpstreamError(`${service} is having trouble right now (HTTP ${res.status})`, 502, 'UPSTREAM_FAILED');
      if (res.status >= 500) continue;
      throw lastError;
    }
    if (!text || text === 'null') return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new UpstreamError(`${service} sent a response we could not read`, 502, 'UPSTREAM_FAILED');
    }
  }
  throw lastError ?? new UpstreamError(`Could not reach ${service}`, 502, 'UPSTREAM_FAILED');
}

// ---------------------------------------------------------------------------
// Menus
// ---------------------------------------------------------------------------

export interface MenuItem {
  text: string;
  value: string;
}

/** `{menuItem: [...]}`, `{menuItem: {...}}` and `null` all become MenuItem[]. */
export function normalizeMenu(body: unknown): MenuItem[] {
  if (!body || typeof body !== 'object') return [];
  const raw = (body as { menuItem?: unknown }).menuItem;
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const items: MenuItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const { text, value } = entry as { text?: unknown; value?: unknown };
    if (text === undefined || value === undefined || text === null || value === null) continue;
    items.push({ text: String(text).trim(), value: String(value).trim() });
  }
  return items;
}

const menuCache = new TtlCache<MenuItem[]>(DAY_MS);
const recordCache = new TtlCache<EpaVehicleRecord>(DAY_MS);
/** Shared by every fueleconomy.gov call (menus and records). */
const breaker = new CircuitBreaker('fueleconomy.gov');

// ---------------------------------------------------------------------------
// Persistent cache (Cloudflare KV on the Worker; unbound on Node)
// ---------------------------------------------------------------------------

/**
 * Menus and records survive Worker restarts in a persistent store (the Worker binds KV; the Cache API does nothing on
 * *.workers.dev). Entries are served for a day, then served stale while one background request refreshes them, so
 * a slow or failing fueleconomy.gov rarely reaches users. Bump the key version when the stored shape changes.
 */
const PERSIST_PREFIX = 'fe:v1:';
export const PERSIST_FRESH_MS = DAY_MS;
/** Store expiry (KV `expirationTtl`): long enough to bridge a fueleconomy.gov outage. */
const PERSIST_TTL_S = 30 * 24 * 60 * 60;

let persistentStore: EdgeCacheStore | undefined;

/** Binds the persistent store (the Worker passes its VEHICLE_CACHE KV namespace); `undefined` unbinds. */
export function setVehicleCacheStore(store: EdgeCacheStore | undefined): void {
  persistentStore = store;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Persisted<T> {
  t: number;
  d: T;
}

async function readPersisted<T>(store: EdgeCacheStore, key: string): Promise<Persisted<T> | undefined> {
  try {
    const bytes = await store.get(key);
    if (!bytes) return undefined;
    const parsed = JSON.parse(decoder.decode(bytes)) as Partial<Persisted<T>>;
    return typeof parsed.t === 'number' && parsed.d !== undefined ? { t: parsed.t, d: parsed.d } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `load` behind the persistent store: fresh hit -> stored value; stale hit -> stored value + background refresh.
 * `onRefreshed` receives a background-refreshed value so the in-memory cache does not keep serving the stale one.
 */
async function persisted<T>(
  key: string,
  load: () => Promise<T>,
  keep: (v: T) => boolean,
  onRefreshed?: (v: T) => void,
): Promise<T> {
  const store = persistentStore;
  if (!store) return load();
  const fullKey = PERSIST_PREFIX + key;
  const save = (d: T) => {
    if (!keep(d)) return;
    try {
      const entry: Persisted<T> = { t: Date.now(), d };
      keepAlive(Promise.resolve(store.put(fullKey, encoder.encode(JSON.stringify(entry)), PERSIST_TTL_S)));
    } catch {
      // A store that throws synchronously must never fail a successful upstream answer.
    }
  };
  const hit = await readPersisted<T>(store, fullKey);
  if (hit && Date.now() - hit.t < PERSIST_FRESH_MS) return hit.d;
  if (hit) {
    keepAlive(
      load().then((d) => {
        save(d);
        if (keep(d)) onRefreshed?.(d);
      }),
    );
    return hit.d;
  }
  const fresh = await load();
  save(fresh);
  return fresh;
}

/** For tests. */
export function clearFueleconomyCaches() {
  menuCache.clear();
  recordCache.clear();
  breaker.reset();
}

/** Answers that came from the static catalog snapshot instead of fueleconomy.gov. */
const catalogAnswers = new WeakSet<object>();

/** True for a value getYears/getMakes/getModels/getOptions/getVehicle answered from the catalog snapshot (don't cache it long). */
export function isCatalogAnswer(value: unknown): boolean {
  return typeof value === 'object' && value !== null && catalogAnswers.has(value);
}

/** Marks a value built from catalog answers (e.g. a VIN match) so the route does not cache it long either. */
export function markCatalogAnswer<T extends object>(value: T): T {
  catalogAnswers.add(value);
  return value;
}

/**
 * `live`, or when fueleconomy.gov fails (not "no such record"), the static catalog's answer, marked for
 * isCatalogAnswer. The catalog value is not cached here (the catalog source keeps its files), so the next call tries
 * fueleconomy.gov again. With no catalog answer the original error stands.
 */
async function orCatalog<T extends object>(live: () => Promise<T>, fromCatalog: () => Promise<T | undefined>): Promise<T> {
  try {
    return await live();
  } catch (err) {
    if (!(err instanceof UpstreamError) || err.code === 'NOT_FOUND') throw err;
    let fallback: T | undefined;
    try {
      fallback = await fromCatalog();
    } catch {
      fallback = undefined;
    }
    if (fallback === undefined || (Array.isArray(fallback) && fallback.length === 0)) throw err;
    catalogAnswers.add(fallback);
    return fallback;
  }
}

function menu(path: string, params: Record<string, string | number> = {}): Promise<MenuItem[]> {
  const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  const url = `${FUELECONOMY_BASE}/vehicle/menu/${path}${query ? `?${query}` : ''}`;
  // An empty menu is usually a transient blank 200 from fueleconomy.gov; don't pin it.
  const keep = (items: MenuItem[]) => items.length > 0;
  return menuCache.get(
    url,
    () =>
      persisted(
        `menu/${path}${query ? `?${query}` : ''}`,
        async () =>
          normalizeMenu(
            await fetchJson(url, { service: 'fueleconomy.gov', timeoutMs: MENU_TIMEOUT_MS, retries: MENU_RETRIES, breaker }),
          ),
        keep,
        (items) => menuCache.set(url, items),
      ),
    keep,
  );
}

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** Model years, newest first. */
export function getYears(): Promise<number[]> {
  return orCatalog(
    async () => {
      const items = await menu('year');
      const years = items.map((i) => Number(i.value)).filter((y) => Number.isInteger(y) && y > 1900);
      return [...new Set(years)].sort((a, b) => b - a);
    },
    async () => (await catalogIndex())?.years.slice().sort((a, b) => b - a),
  );
}

export function getMakes(year: number): Promise<string[]> {
  return orCatalog(
    async () => {
      const items = await menu('make', { year });
      return [...new Set(items.map((i) => i.value).filter(Boolean))].sort(collator.compare);
    },
    async () => {
      const file = await catalogYear(year);
      return file ? catalogMakes(file) : undefined;
    },
  );
}

export function getModels(year: number, make: string): Promise<string[]> {
  return orCatalog(
    async () => {
      const items = await menu('model', { year, make });
      return [...new Set(items.map((i) => i.value).filter(Boolean))].sort(collator.compare);
    },
    async () => {
      const file = await catalogYear(year);
      return file ? catalogModels(file, make) : undefined;
    },
  );
}

export function getOptions(year: number, make: string, model: string): Promise<VehicleOption[]> {
  return orCatalog(
    () => liveOptions(year, make, model),
    async () => {
      const file = await catalogYear(year);
      return file ? catalogOptions(file, make, model) : undefined;
    },
  );
}

async function liveOptions(year: number, make: string, model: string): Promise<VehicleOption[]> {
  const items = await menu('options', { year, make, model });
  const options = items
    .map((i) => ({ id: Number(i.value), label: i.text }))
    .filter((o) => Number.isInteger(o.id) && o.id > 0 && o.label.length > 0);

  // Several EPA versions often share one menu label: load just those records so the labels can tell them apart.
  const counts = new Map<string, number>();
  for (const o of options) {
    const k = o.label.trim().toLowerCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const colliding = options.filter((o) => (counts.get(o.label.trim().toLowerCase()) ?? 0) > 1);
  if (colliding.length === 0) return options;

  const records = new Map<number, EpaVehicleRecord>();
  await Promise.all(
    colliding.map(async (o) => {
      try {
        records.set(o.id, await getVehicle(o.id, year));
      } catch {
        // A failed record fetch must not fail the menu: that option falls back to "EPA #<id>".
      }
    }),
  );
  return disambiguateOptions(options, records);
}

// ---------------------------------------------------------------------------
// Vehicle records
// ---------------------------------------------------------------------------

type RawRecord = Record<string, unknown>;

const str = (raw: RawRecord, key: string): string => {
  const v = raw[key];
  return v === undefined || v === null ? '' : String(v).trim();
};
const optStr = (raw: RawRecord, key: string): string | undefined => str(raw, key) || undefined;
const num = (raw: RawRecord, key: string): number | undefined => {
  const s = str(raw, key);
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};
/** Leading number in strings like "25", "11/12", "~30". */
const leadingNumber = (s: string): number | undefined => {
  const m = /(\d+(?:\.\d+)?)/.exec(s);
  return m ? Number(m[1]) : undefined;
};
const positive = (n: number | undefined): number | undefined => (n !== undefined && n > 0 ? n : undefined);
const flag = (raw: RawRecord, key: string, yes: string[]): boolean => yes.includes(str(raw, key).toUpperCase());

/** Map a raw fueleconomy.gov record (all-string fields) to our normalized record. */
export function mapEpaRecord(raw: RawRecord): EpaVehicleRecord {
  const id = num(raw, 'id');
  const year = num(raw, 'year');
  if (!id || !year) throw new UpstreamError('fueleconomy.gov sent an incomplete vehicle record', 502, 'UPSTREAM_FAILED');

  const atvType = optStr(raw, 'atvType');
  const isPhev = /plug-in/i.test(atvType ?? '') || (str(raw, 'fuelType2') === 'Electricity' && atvType !== 'EV');
  const isEv = atvType === 'EV' || str(raw, 'fuelType1') === 'Electricity';

  // EVs: `range` is the electric range. PHEVs: `rangeA` is the electric (all-electric) range.
  const evRangeMi = isEv ? positive(num(raw, 'range')) : isPhev ? positive(leadingNumber(str(raw, 'rangeA'))) : undefined;
  // combE is kWh/100 mi for EVs and PHEVs only (fuel-cell cars reuse it for a miles-per-kg figure).
  const kwhPer100Mi = isEv || isPhev ? positive(num(raw, 'combE')) : undefined;
  const co2 = num(raw, 'co2TailpipeGpm');

  const record: EpaVehicleRecord = {
    id,
    year,
    make: str(raw, 'make'),
    model: str(raw, 'model'),
    baseModel: optStr(raw, 'baseModel'),
    vehicleClass: str(raw, 'VClass'),
    fuelType: str(raw, 'fuelType') || str(raw, 'fuelType1'),
    atvType,
    cityMpg: num(raw, 'city08') ?? 0,
    highwayMpg: num(raw, 'highway08') ?? 0,
    combinedMpg: num(raw, 'comb08') ?? 0,
    cylinders: positive(num(raw, 'cylinders')),
    displacementL: positive(num(raw, 'displ')),
    transmission: str(raw, 'trany'),
    drive: str(raw, 'drive'),
    turbo: flag(raw, 'tCharger', ['T', 'TRUE', 'Y', 'YES']),
    supercharged: flag(raw, 'sCharger', ['S', 'SC', 'TRUE', 'Y', 'YES']),
    startStop: flag(raw, 'startStop', ['Y', 'YES', 'TRUE']),
    engineDescription: optStr(raw, 'eng_dscr'),
    evMotor: optStr(raw, 'evMotor'),
    evRangeMi,
    kwhPer100Mi,
    // Zero tailpipe CO2 is real for EVs and fuel-cell cars; elsewhere 0 means "not reported".
    co2GramsPerMile: co2 !== undefined && co2 >= 0 && (co2 > 0 || isEv || /fcv/i.test(atvType ?? '')) ? co2 : undefined,
  };

  // Optional extras (added by workstream A, see src/shared/types.ts).
  const cityA = positive(num(raw, 'cityA08'));
  const hwyA = positive(num(raw, 'highwayA08'));
  const combA = positive(num(raw, 'combA08'));
  if (isPhev && cityA && hwyA && combA) record.electricMpge = { city: cityA, highway: hwyA, combined: combA };
  if (isPhev) record.phevBlended = str(raw, 'phevBlended').toLowerCase() === 'true';
  if (flag(raw, 'cylDeact', ['Y', 'YES', 'TRUE'])) record.cylinderDeactivation = true;

  return record;
}

/** `year`, when known, lets a failed lookup fall back to that year's catalog file. */
export function getVehicle(id: number, year?: number): Promise<EpaVehicleRecord> {
  return orCatalog(
    () => liveVehicle(id),
    async () => (year !== undefined ? (await catalogYear(year))?.records[String(id)] : undefined) ?? heldCatalogRecord(id),
  );
}

function liveVehicle(id: number): Promise<EpaVehicleRecord> {
  return recordCache.get(String(id), () =>
    persisted(
      `vehicle/${id}`,
      async () => {
        const body = await fetchJson(`${FUELECONOMY_BASE}/vehicle/${id}`, {
          service: 'fueleconomy.gov',
          retries: FUELECONOMY_RETRIES,
          breaker,
        });
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new UpstreamError(`No vehicle with id ${id} on fueleconomy.gov`, 404, 'NOT_FOUND');
        }
        return mapEpaRecord(body as RawRecord);
      },
      () => true,
      (record) => recordCache.set(String(id), record),
    ),
  );
}
