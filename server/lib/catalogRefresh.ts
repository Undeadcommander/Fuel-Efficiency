/**
 * Daily check (the API Worker's Cron Trigger, worker/index.ts) that rebuilds the frontend only when the static vehicle
 * catalog needs it, so nobody has to push to refresh it:
 *
 * - fueleconomy.gov is reachable again but the live catalog is empty, unreadable or was carried over during an outage;
 * - fueleconomy.gov published a newer dataset than the one the live catalog was built from.
 *
 * A rebuild is a POST to the Cloudflare Pages deploy hook (`PAGES_DEPLOY_HOOK_URL`, a Worker secret: anyone holding
 * the URL can start builds, so it is never logged). At most one build per run, so a daily schedule costs at most ~31
 * of the Pages free plan's 500 builds a month. Guards keep it from rebuilding every day for nothing: an empty or
 * carried-over catalog is retried at most every other day (the Pages build may fail to download what this Worker can
 * reach), a catalog without the dataset's date is compared by its build time, a live index that cannot be read for
 * reasons other than being absent starts nothing, and an HTML page in place of the dataset is "not reachable".
 */
import { isCatalogIndex } from '../../src/shared/vehicleCatalog';

/** The bulk dataset scripts/build-vehicle-catalog.ts downloads. */
export const EPA_DATASET_URL = 'https://www.fueleconomy.gov/feg/epadata/vehicles.csv.zip';
const USER_AGENT = 'ThrottleCoach/1.0 (fuel-economy coaching app)';
const TIMEOUT_MS = 15_000;
/** An empty or carried-over catalog built more recently than this is not retried yet. */
export const CARRY_OVER_RETRY_MS = 36 * 3600_000;

export interface CatalogRebuildDecision {
  rebuild: boolean;
  reason: string;
}

interface DatasetProbe {
  reachable: boolean;
  lastModified?: string;
  detail: string;
}

/** HEAD the EPA dataset (falling back to a 1-byte GET where HEAD is refused) without downloading it. */
async function probeDataset(fetchImpl: typeof fetch): Promise<DatasetProbe> {
  const attempt = (method: 'HEAD' | 'GET') =>
    fetchImpl(EPA_DATASET_URL, {
      method,
      headers: { 'User-Agent': USER_AGENT, ...(method === 'GET' ? { Range: 'bytes=0-0' } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  try {
    let res = await attempt('HEAD');
    if (res.status === 405 || res.status === 501) {
      res = await attempt('GET');
      await res.body?.cancel().catch(() => undefined);
    }
    // A maintenance page served with 200 (directly or after a redirect) is not the dataset.
    const html = (res.headers.get('content-type') ?? '').includes('text/html');
    const reachable = (res.status === 200 || res.status === 206) && !html;
    return {
      reachable,
      lastModified: res.headers.get('last-modified') ?? undefined,
      detail: html ? `HTTP ${res.status}, HTML instead of the dataset` : `HTTP ${res.status}`,
    };
  } catch (err) {
    return { reachable: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

type LiveIndex = { kind: 'ok'; value: unknown } | { kind: 'missing'; detail: string } | { kind: 'error'; detail: string };

async function readLiveIndex(catalogUrl: string, fetchImpl: typeof fetch, now: number): Promise<LiveIndex> {
  try {
    // The query string keeps any cache between here and Pages from answering with a pre-deploy index.
    const res = await fetchImpl(`${catalogUrl.replace(/\/+$/, '')}/index.json?check=${now}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // 404, or Pages' SPA fallback (index.html with 200): the build shipped no catalog. Other failures say nothing
    // about the deployed files, so they never start a build.
    if (res.status === 404) return { kind: 'missing', detail: 'HTTP 404' };
    if (!res.ok) return { kind: 'error', detail: `HTTP ${res.status}` };
    if (!(res.headers.get('content-type') ?? '').includes('json')) return { kind: 'missing', detail: 'not JSON' };
    return { kind: 'ok', value: (await res.json()) as unknown };
  } catch (err) {
    return { kind: 'error', detail: err instanceof Error ? err.name : 'error' };
  }
}

const time = (s: string | undefined): number => (s ? Date.parse(s) : Number.NaN);

/** Whether the frontend should be rebuilt to refresh the vehicle catalog. Never throws. */
export async function decideCatalogRebuild(opts: {
  catalogUrl: string;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<CatalogRebuildDecision> {
  const fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
  const now = opts.now ?? Date.now();
  const [dataset, live] = await Promise.all([probeDataset(fetchImpl), readLiveIndex(opts.catalogUrl, fetchImpl, now)]);

  // A build now could not download the dataset either: it would only carry the same catalog over again.
  if (!dataset.reachable) return { rebuild: false, reason: `fueleconomy.gov dataset not reachable (${dataset.detail})` };

  if (live.kind === 'error') return { rebuild: false, reason: `the live catalog could not be read (${live.detail})` };
  const index = live.kind === 'ok' ? live.value : undefined;
  if (!isCatalogIndex(index)) {
    return { rebuild: true, reason: `the live catalog index is missing or unreadable (${live.kind === 'missing' ? live.detail : 'invalid'})` };
  }
  // An empty or carried-over catalog means a build could not download the dataset. If that build was recent, wait before
  // trying again: the Pages build may fail to reach what this Worker can.
  const outage =
    index.years.length === 0
      ? { what: 'empty', at: index.builtAt }
      : index.carriedOver
        ? { what: 'carried over', at: index.carriedOver.at }
        : undefined;
  if (outage) {
    const age = now - time(outage.at);
    if (age < CARRY_OVER_RETRY_MS) {
      return { rebuild: false, reason: `the live catalog is ${outage.what} (built ${Math.round(age / 3600_000)} h ago); retrying later` };
    }
    return {
      rebuild: true,
      reason: index.carriedOver ? `the live catalog was carried over (${index.carriedOver.reason})` : 'the live catalog is empty',
    };
  }

  const published = time(dataset.lastModified);
  // Without the dataset's own date (the build's download had no Last-Modified), the build time stands in for it, so a
  // dated HEAD does not look newer every day.
  const built = Number.isFinite(time(index.sourceModified)) ? time(index.sourceModified) : time(index.builtAt);
  if (Number.isFinite(published) && Number.isFinite(built) && published > built) {
    return {
      rebuild: true,
      reason: `fueleconomy.gov published newer data (${dataset.lastModified}; live catalog has ${index.sourceModified ?? `a build of ${index.builtAt}`})`,
    };
  }
  if (!Number.isFinite(published)) {
    return { rebuild: false, reason: 'fueleconomy.gov sent no usable Last-Modified date, so newer data cannot be detected' };
  }
  return { rebuild: false, reason: `the live catalog is up to date (EPA data of ${index.sourceModified ?? 'unknown date'})` };
}

export interface CatalogRefreshResult {
  decision: CatalogRebuildDecision;
  /** True when the deploy hook accepted the build request. */
  triggered: boolean;
}

/** The daily job: decide, then start a Pages build through the deploy hook when needed. Never throws. */
export async function runCatalogRefresh(opts: {
  catalogUrl: string | undefined;
  deployHookUrl: string | undefined;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  now?: number;
}): Promise<CatalogRefreshResult> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
  if (!opts.catalogUrl) {
    const decision = { rebuild: false, reason: 'VEHICLE_CATALOG_URL is not set' };
    log(`[catalog-refresh] skipped: ${decision.reason}`);
    return { decision, triggered: false };
  }

  const decision = await decideCatalogRebuild({ catalogUrl: opts.catalogUrl, fetchImpl, now: opts.now });
  if (!decision.rebuild) {
    log(`[catalog-refresh] no rebuild: ${decision.reason}`);
    return { decision, triggered: false };
  }
  if (!opts.deployHookUrl) {
    log(`[catalog-refresh] rebuild needed but PAGES_DEPLOY_HOOK_URL is not set: ${decision.reason}`);
    return { decision, triggered: false };
  }
  try {
    const res = await fetchImpl(opts.deployHookUrl, { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS) });
    // Never log the hook URL itself: it is the credential.
    log(`[catalog-refresh] ${res.ok ? 'rebuild started' : `deploy hook refused (HTTP ${res.status})`}: ${decision.reason}`);
    return { decision, triggered: res.ok };
  } catch (err) {
    // Only the error's kind: a network error message could quote the hook URL.
    log(`[catalog-refresh] deploy hook request failed (${err instanceof Error ? err.name : 'error'}): ${decision.reason}`);
    return { decision, triggered: false };
  }
}
