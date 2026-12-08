/**
 * fueleconomy.gov REST client (https://www.fueleconomy.gov/feg/ws/). WORKSTREAM A.
 *
 * - Menus: vehicle/menu/{year,make,model,options}. `menuItem` is an array, a
 *   single object (one entry), or the whole body is `null` (empty menu).
 * - Records: vehicle/{id}, a flat object whose values are all strings.
 *
 * Also exports the small upstream toolkit (timeouts, retries, TTL cache,
 * UpstreamError) that server/lib/vpic.ts shares.
 */
import { disambiguateOptions } from '../../src/engine/vehicleData/optionLabels';
import type { VehicleOption } from '../../src/shared/api';
import type { EpaVehicleRecord } from '../../src/shared/types';
import type { EdgeCacheStore } from './edgeCache';
import { keepAlive } from './keepAlive';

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

/** Tiny TTL cache that also de-duplicates concurrent lookups of the same key. */
export class TtlCache<V> {
  private readonly entries = new Map<string, { expires: number; value: Promise<V> }>();
  private lastSweep = Date.now();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 2000,
  ) {}

  /** `keep` decides whether a successful value is worth caching (e.g. not an empty menu from a hiccup). */
  get(key: string, load: () => Promise<V>, keep: (v: V) => boolean = () => true): Promise<V> {
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && hit.expires > now) return hit.value;
    if (hit) this.entries.delete(key);
    if (now - this.lastSweep > 60_000) {
      this.lastSweep = now;
      for (const [k, e] of this.entries) if (e.expires <= now) this.entries.delete(k);
    }

    const value = load();
    this.entries.set(key, { expires: now + this.ttlMs, value });
    const forget = () => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    };
    // Never cache failures, or values the caller says not to keep.
    value.then((v) => {
      if (!keep(v)) forget();
    }, forget);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return value;
  }

  /** Replaces a key's value (e.g. after a background refresh), restarting its TTL. */
  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { expires: Date.now() + this.ttlMs, value: Promise.resolve(value) });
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
}

/**
 * GET a JSON document with a per-attempt timeout and a retry for transient
 * failures. Resolves `null` for an empty body or a literal `null`.
 * 404 -> UpstreamError(404, NOT_FOUND); everything else -> 502 UPSTREAM_FAILED.
 */
export async function fetchJson(url: string, opts: FetchJsonOptions): Promise<unknown> {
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
      text = res.ok ? (await res.text()).trim() : '';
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
    if (!res.ok) {
      lastError = new UpstreamError(`${service} returned HTTP ${res.status}`, 502, 'UPSTREAM_FAILED');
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
            await fetchJson(url, { service: 'fueleconomy.gov', timeoutMs: MENU_TIMEOUT_MS, retries: MENU_RETRIES }),
          ),
        keep,
        (items) => menuCache.set(url, items),
      ),
    keep,
  );
}

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** Model years, newest first. */
export async function getYears(): Promise<number[]> {
  const items = await menu('year');
  const years = items.map((i) => Number(i.value)).filter((y) => Number.isInteger(y) && y > 1900);
  return [...new Set(years)].sort((a, b) => b - a);
}

export async function getMakes(year: number): Promise<string[]> {
  const items = await menu('make', { year });
  return [...new Set(items.map((i) => i.value).filter(Boolean))].sort(collator.compare);
}

export async function getModels(year: number, make: string): Promise<string[]> {
  const items = await menu('model', { year, make });
  return [...new Set(items.map((i) => i.value).filter(Boolean))].sort(collator.compare);
}

export async function getOptions(year: number, make: string, model: string): Promise<VehicleOption[]> {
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
        records.set(o.id, await getVehicle(o.id));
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

export async function getVehicle(id: number): Promise<EpaVehicleRecord> {
  return recordCache.get(String(id), () =>
    persisted(
      `vehicle/${id}`,
      async () => {
        const body = await fetchJson(`${FUELECONOMY_BASE}/vehicle/${id}`, { service: 'fueleconomy.gov', retries: FUELECONOMY_RETRIES });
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
