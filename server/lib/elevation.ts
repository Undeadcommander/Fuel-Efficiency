/**
 * WORKSTREAM B: route elevation.
 *
 * With ELEVATION_PROVIDER=terrarium (production), AWS Terrarium DEM tiles come first and the APIs below are
 * the fallbacks, in order. Otherwise Open-Meteo is first.
 *
 * Open-Meteo Elevation API (https://open-meteo.com/en/docs/elevation-api,
 * Copernicus DEM 90 m, free, no key, up to 100 coordinates per call). Its free
 * tier is rate-limited per minute by coordinate count, so we:
 *  - sample each route about every 150 m, coarser on long trips so one
 *    request never asks for more than MAX_SAMPLES coordinates in total;
 *  - snap samples to a ~0.001 deg grid, so alternatives that share roads and
 *    15-minute traffic refreshes hit the cache instead of the API;
 *  - stop calling for a minute after a 429 (circuit breaker).
 * OpenTopoData public API (SRTM 90 m, 1 call/s, 100 points/call)
 * for batches the providers before it could not answer.
 *
 * Samples are lightly smoothed (DEM noise) and interpolated onto every route
 * point. Failures never throw: the caller gets a warning instead.
 */
import type { LatLng, RouteCandidate, RoutePoint } from '../../src/shared/types';
import { fetchJson, mapLimit, MinInterval, SharedInflight, TtlLru, UpstreamError } from './routingShared';
import { resetTerrariumState, terrariumBatchFetcher } from './terrarium';

const OPEN_METEO = 'https://api.open-meteo.com/v1/elevation';
const OPEN_TOPO = 'https://api.opentopodata.org/v1/srtm90m';
const BATCH = 100;
const BASE_SPACING_M = 150;
/** Upper bound on new coordinates fetched per route request (all candidates together). */
const MAX_SAMPLES = 500;
const MAX_SECONDARY_CALLS = 4;
const ELEVATION_DEADLINE_MS = 8_000;
const TIMEOUT_MS = 8000;
const GRID = 1000; // 1/1000 deg ~ 111 m north-south
/**
 * Primary batches in flight at once per request. Batches are capped at BATCH (100) coordinates and a request asks for
 * at most MAX_SAMPLES + BATCH coordinates, so a typical route goes out as one wave of parallel calls.
 */
const PRIMARY_CONCURRENCY = 6;

// ~100 B per entry (key string + number + map overhead): 100k entries is ~10 MB, safe in a 128 MB Worker isolate.
const cache = new TtlLru<number>(100_000, 30 * 24 * 3600 * 1000);
let primaryBlockedUntil = 0;
/**
 * Concurrent requests that need an identical batch (same rounded coordinates) share one provider call. One map per
 * fetcher function, so injected fetchers (tests) never share work with the real providers.
 */
let inflightByFetcher = new WeakMap<ElevationFetcher, SharedInflight<number[]>>();
const openTopoPace = new MinInterval(1100);

const snap = (p: LatLng): LatLng => ({ lat: Math.round(p.lat * GRID) / GRID, lng: Math.round(p.lng * GRID) / GRID });
const keyOf = (p: LatLng) => `${p.lat.toFixed(3)},${p.lng.toFixed(3)}`;

export type ElevationFetcher = (batch: LatLng[], signal?: AbortSignal) => Promise<number[]>;

export const openMeteoFetcher: ElevationFetcher = async (batch, signal) => {
  if (Date.now() < primaryBlockedUntil) throw new UpstreamError('Open-Meteo rate limit cool-down', 'Open-Meteo elevation', 429);
  const lat = batch.map((p) => p.lat.toFixed(4)).join(',');
  const lng = batch.map((p) => p.lng.toFixed(4)).join(',');
  try {
    const body = await fetchJson<{ elevation?: number[] }>(`${OPEN_METEO}?latitude=${lat}&longitude=${lng}`, {
      provider: 'Open-Meteo elevation',
      timeoutMs: TIMEOUT_MS,
      signal,
    });
    if (!Array.isArray(body.elevation) || body.elevation.length !== batch.length) throw new Error('Unexpected elevation response');
    return body.elevation;
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 429) primaryBlockedUntil = Date.now() + 60_000;
    throw err;
  }
};

export const openTopoFetcher: ElevationFetcher = async (batch, signal) => {
  await openTopoPace.wait(signal);
  const locations = batch.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join('|');
  const body = await fetchJson<{ results?: Array<{ elevation: number | null }> }>(`${OPEN_TOPO}?locations=${locations}`, {
    provider: 'OpenTopoData elevation',
    timeoutMs: TIMEOUT_MS,
    signal,
  });
  if (!Array.isArray(body.results) || body.results.length !== batch.length) throw new Error('Unexpected elevation response');
  return body.results.map((r) => (r.elevation === null ? NaN : r.elevation));
};

function inflightFor(fetcher: ElevationFetcher): SharedInflight<number[]> {
  let inflight = inflightByFetcher.get(fetcher);
  if (!inflight) {
    inflight = new SharedInflight<number[]>();
    inflightByFetcher.set(fetcher, inflight);
  }
  return inflight;
}

/** Distances (m) at which to sample a route of the given length (always includes both ends). */
export function sampleDistances(lengthM: number, spacingM: number): number[] {
  const out: number[] = [];
  const n = Math.max(1, Math.ceil(lengthM / spacingM));
  for (let i = 0; i <= n; i++) out.push((lengthM * i) / n);
  return out;
}

/** 5-sample median then 3-sample mean: removes single-cell DEM spikes without flattening real hills. */
export function smoothElevations(values: number[]): number[] {
  const n = values.length;
  if (n < 5) return [...values];
  const med = values.map((_, i) => {
    const w = values.slice(Math.max(0, i - 2), Math.min(n, i + 3)).sort((a, b) => a - b);
    return w[w.length >> 1];
  });
  return med.map((_, i) => (med[Math.max(0, i - 1)] + med[i] + med[Math.min(n - 1, i + 1)]) / 3);
}

interface SamplePlan {
  route: RouteCandidate;
  distances: number[];
  keys: string[];
  grid: LatLng[];
}

/** Samples snapped grid points at ascending `distances` in a single monotonic pass over `points`. */
function sampleRoutePoints(points: RoutePoint[], distances: number[]): LatLng[] {
  const out = new Array<LatLng>(distances.length);
  const last = points.length - 1;
  if (last < 0) return out;
  let i = 0;
  for (let s = 0; s < distances.length; s++) {
    const d = distances[s];
    if (d <= points[0].distanceM) {
      out[s] = snap({ lat: points[0].lat, lng: points[0].lng });
      continue;
    }
    if (d >= points[last].distanceM) {
      out[s] = snap({ lat: points[last].lat, lng: points[last].lng });
      continue;
    }
    while (i < last - 1 && points[i + 1].distanceM <= d) i++;
    const a = points[i];
    const b = points[i + 1];
    const span = b.distanceM - a.distanceM;
    const t = span > 0 ? Math.min(1, Math.max(0, (d - a.distanceM) / span)) : 0;
    out[s] = snap({
      lat: a.lat + (b.lat - a.lat) * t,
      lng: a.lng + (b.lng - a.lng) * t,
    });
  }
  return out;
}

const finiteOr0 = (v: number | undefined): number => (v !== undefined && Number.isFinite(v) && v >= 0 ? v : 0);

/** Picks a spacing that keeps uncached samples within budget and returns the sampled plans directly. */
function buildSamplePlans(routes: RouteCandidate[], maxSamples = MAX_SAMPLES): SamplePlan[] {
  // A non-finite/negative lengthM must not poison the spacing (NaN) for every route in the batch.
  const lengths = routes.map((r) => (Number.isFinite(r.lengthM) && r.lengthM >= 0 ? r.lengthM : finiteOr0(r.points.at(-1)?.distanceM)));
  const totalLen = lengths.reduce((s, l) => s + l, 0);
  const divisor = cache.size === 0 ? maxSamples : maxSamples * 3;
  let spacing = Math.max(BASE_SPACING_M, totalLen / divisor);
  for (let i = 0; ; i++) {
    const plans = routes.map((r, ri) => {
      const distances = sampleDistances(lengths[ri], spacing);
      const grid = sampleRoutePoints(r.points, distances);
      return { route: r, distances, keys: grid.map(keyOf), grid };
    });
    if (i >= 8) return plans;
    const missing = new Set<string>();
    for (const p of plans) {
      for (const k of p.keys) {
        if (cache.get(k) === undefined) missing.add(k);
      }
    }
    if (missing.size <= maxSamples) return plans;
    spacing *= Math.max(1.25, missing.size / maxSamples);
  }
}

/**
 * Adds elevationM to every point of every route (mutates the routes).
 * Returns a warning string when elevation is missing or partial.
 */
export async function addElevation(
  routes: RouteCandidate[],
  opts: { fetchers?: ElevationFetcher[]; signal?: AbortSignal; deadlineMs?: number; maxSamples?: number } = {},
): Promise<string | undefined> {
  const defaultFetchers =
    process.env.ELEVATION_PROVIDER === 'terrarium'
      ? [terrariumBatchFetcher, openMeteoFetcher, openTopoFetcher]
      : [openMeteoFetcher, openTopoFetcher];
  const [primary, ...fallbacks] = opts.fetchers ?? defaultFetchers;
  if (!routes.length || !primary) return undefined;
  // One overall budget for the whole stage: slow providers yield partial elevation, never a minute-long request.
  const deadline = AbortSignal.timeout(opts.deadlineMs ?? ELEVATION_DEADLINE_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;

  const maxSamples = Math.max(1, opts.maxSamples ?? MAX_SAMPLES);
  const plans = buildSamplePlans(routes, maxSamples);

  const missing = new Map<string, LatLng>();
  for (const p of plans) p.keys.forEach((k, i) => cache.get(k) === undefined && missing.set(k, p.grid[i]));
  const entries = [...missing.entries()].slice(0, maxSamples + BATCH);
  const batches: Array<Array<[string, LatLng]>> = [];
  for (let i = 0; i < entries.length; i += BATCH) batches.push(entries.slice(i, i + BATCH));

  const store = (batch: Array<[string, LatLng]>, values: number[]) =>
    batch.forEach(([k], i) => {
      const v = values[i];
      if (Number.isFinite(v) && v > -500 && v < 9000) cache.set(k, v);
    });

  const runFetcher = async (
    fetcher: ElevationFetcher,
    targetBatches: Array<Array<[string, LatLng]>>,
    concurrency: number,
  ): Promise<Array<Array<[string, LatLng]>>> => {
    const failed: Array<Array<[string, LatLng]>> = [];
    const inflight = inflightFor(fetcher);
    await mapLimit(targetBatches, concurrency, async (batch) => {
      try {
        if (signal.aborted) throw new Error('elevation deadline');
        const points = batch.map(([, p]) => p);
        const key = batch.map(([k]) => k).join('|');
        store(batch, await inflight.run(key, signal, (shared) => fetcher(points, shared)));
      } catch {
        failed.push(batch);
      }
    });
    return failed;
  };

  let leftovers = await runFetcher(primary, batches, PRIMARY_CONCURRENCY);
  for (const fallback of fallbacks) {
    if (!leftovers.length || signal.aborted) break;
    if (fallback === openTopoFetcher) {
      // All batches start together; OpenTopo's own pacer (openTopoPace) still spaces the actual requests.
      const nextLeftovers: Array<Array<[string, LatLng]>> = [];
      await Promise.all(
        leftovers.slice(0, MAX_SECONDARY_CALLS).map(async (batch) => {
          if (signal.aborted) return;
          try {
            store(batch, await fallback(batch.map(([, p]) => p), signal));
          } catch {
            nextLeftovers.push(batch);
          }
        }),
      );
      leftovers = nextLeftovers;
    } else {
      leftovers = await runFetcher(fallback, leftovers, PRIMARY_CONCURRENCY);
    }
  }

  let routesWithout = 0;
  let routesPartial = 0;
  for (const plan of plans) {
    const raw = plan.keys.map((k) => cache.get(k));
    const known = raw.flatMap((v, i) => (v === undefined ? [] : [i]));
    if (known.length < 2) {
      routesWithout++;
      for (const p of plan.route.points) delete p.elevationM;
      continue;
    }
    if (known.length < raw.length * 0.9) routesPartial++;
    // Fill gaps by linear interpolation between neighboring known samples.
    const filled: number[] = new Array(raw.length);
    let k = 0;
    for (let i = 0; i < raw.length; i++) {
      while (k < known.length - 1 && known[k + 1] <= i) k++;
      const v = raw[i];
      if (v !== undefined) {
        filled[i] = v;
        continue;
      }
      const prev = known[k] <= i ? known[k] : undefined;
      const next = known.find((j) => j > i);
      if (prev === undefined) filled[i] = raw[next!]!;
      else if (next === undefined) filled[i] = raw[prev]!;
      else {
        const t = (plan.distances[i] - plan.distances[prev]) / (plan.distances[next] - plan.distances[prev]);
        filled[i] = raw[prev]! + (raw[next]! - raw[prev]!) * t;
      }
    }
    interpolateOntoPoints(plan.route, plan.distances, smoothElevations(filled));
  }

  if (routesWithout === routes.length) return 'Elevation data is unavailable right now, so hills are not part of this plan.';
  if (routesWithout || routesPartial) return 'Elevation data is incomplete for part of the route; hill advice there may be less precise.';
  return undefined;
}

function interpolateOntoPoints(route: RouteCandidate, distances: number[], values: number[]): void {
  let j = 0;
  const last = distances.length - 1;
  for (const p of route.points) {
    while (j < last - 1 && distances[j + 1] < p.distanceM) j++;
    const d0 = distances[j];
    const d1 = distances[Math.min(j + 1, last)];
    const t = d1 > d0 ? Math.min(1, Math.max(0, (p.distanceM - d0) / (d1 - d0))) : 0;
    const v = values[j] + (values[Math.min(j + 1, last)] - values[j]) * t;
    p.elevationM = Math.round(v * 10) / 10;
  }
}

/** Test hook. */
export function resetElevationState(): void {
  cache.clear();
  primaryBlockedUntil = 0;
  inflightByFetcher = new WeakMap();
  resetTerrariumState();
}
