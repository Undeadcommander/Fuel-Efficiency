/**
 * Geocoding and offline time-zone endpoints (contract: src/shared/api.ts),
 * mounted on routingRouter.
 *
 *   GET /api/geocode/search?q=&lat=&lng= -> GeocodeResult[] (US only)
 *   GET /api/geocode/reverse?lat=&lng=   -> ReverseGeocodeResult
 *   GET /api/geocode/timezone?lat=&lng=  -> TimeZoneResult
 */
import tzlookup from '@photostructure/tz-lookup';
import { Router, type Request, type Response } from 'express';
import type { GeocodeResult, ReverseGeocodeResult, TimeZoneResult } from '../../src/shared/api';
import type { LatLng } from '../../src/shared/types';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import { edgeCacheGetJson, edgeCachePutJson } from '../lib/edgeCache';
import { fetchJson, MinInterval, SharedInflight, TtlLru, UpstreamError } from '../lib/routingShared';
import { tomtomKey, tomtomReverse, tomtomSearch } from '../lib/tomtom';
import { clientAbort, fmt, parseLatLng, sendError } from './http';

export const geocodeRouter = Router();

const PHOTON = process.env.PHOTON_BASE_URL || 'https://photon.komoot.io';
const NOMINATIM = 'https://nominatim.openstreetmap.org';
const photonPace = new MinInterval(150, 20);
const nominatimPace = new MinInterval(1100, 4);
const searchInflight = new SharedInflight<GeocodeResult[] | undefined>();
const reverseInflight = new SharedInflight<ReverseGeocodeResult>();
const searchCache = new TtlLru<GeocodeResult[]>(2000, 15 * 60_000);
const reverseCache = new TtlLru<ReverseGeocodeResult>(5000, 24 * 3600_000);

const STATE_ABBR: Record<string, string> = {
  Alabama: 'AL', Alaska: 'AK', Arizona: 'AZ', Arkansas: 'AR', California: 'CA', Colorado: 'CO', Connecticut: 'CT',
  Delaware: 'DE', 'District of Columbia': 'DC', Florida: 'FL', Georgia: 'GA', Hawaii: 'HI', Idaho: 'ID', Illinois: 'IL',
  Indiana: 'IN', Iowa: 'IA', Kansas: 'KS', Kentucky: 'KY', Louisiana: 'LA', Maine: 'ME', Maryland: 'MD',
  Massachusetts: 'MA', Michigan: 'MI', Minnesota: 'MN', Mississippi: 'MS', Missouri: 'MO', Montana: 'MT', Nebraska: 'NE',
  Nevada: 'NV', 'New Hampshire': 'NH', 'New Jersey': 'NJ', 'New Mexico': 'NM', 'New York': 'NY', 'North Carolina': 'NC',
  'North Dakota': 'ND', Ohio: 'OH', Oklahoma: 'OK', Oregon: 'OR', Pennsylvania: 'PA', 'Rhode Island': 'RI',
  'South Carolina': 'SC', 'South Dakota': 'SD', Tennessee: 'TN', Texas: 'TX', Utah: 'UT', Vermont: 'VT', Virginia: 'VA',
  Washington: 'WA', 'West Virginia': 'WV', Wisconsin: 'WI', Wyoming: 'WY',
};

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    osm_id?: number;
    osm_type?: string;
    osm_key?: string;
    osm_value?: string;
    type?: string;
    name?: string;
    housenumber?: string;
    street?: string;
    city?: string;
    town?: string;
    village?: string;
    district?: string;
    county?: string;
    state?: string;
    postcode?: string;
    countrycode?: string;
  };
}

function photonLabel(p: NonNullable<PhotonFeature['properties']>): string {
  const street = p.street ? `${p.housenumber ? `${p.housenumber} ` : ''}${p.street}` : undefined;
  const place = p.city ?? p.town ?? p.village ?? p.district;
  const state = p.state ? (STATE_ABBR[p.state] ?? p.state) : undefined;
  const statePost = [state, p.postcode].filter(Boolean).join(' ');
  const parts = [p.name, street, p.name === place ? undefined : place, p.name === p.state ? undefined : statePost].filter(
    (x): x is string => Boolean(x && x.trim()),
  );
  return [...new Set(parts)].join(', ') || 'Unnamed place';
}

function photonKind(p: NonNullable<PhotonFeature['properties']>): string {
  if (p.osm_key === 'place' || ['city', 'county', 'state', 'district', 'locality'].includes(p.type ?? '')) return 'Place';
  if (p.type === 'street' || p.osm_key === 'highway') return 'Street';
  if (p.housenumber && (!p.name || p.osm_key === 'building')) return 'Address';
  return p.name ? 'POI' : 'Address';
}

function normalizePhoton(features: PhotonFeature[]): GeocodeResult[] {
  const out: GeocodeResult[] = [];
  for (const f of features) {
    const c = f.geometry?.coordinates;
    const p = f.properties;
    if (!c || !p || p.countrycode?.toUpperCase() !== 'US') continue;
    const point = { lat: c[1], lng: c[0] };
    if (!isInUnitedStates(point)) continue;
    out.push({ id: `osm-${p.osm_type ?? ''}${p.osm_id ?? out.length}`, label: photonLabel(p), kind: photonKind(p), ...point });
  }
  return out;
}

async function photonSearch(q: string, near: LatLng | undefined, signal: AbortSignal): Promise<GeocodeResult[]> {
  await photonPace.wait(signal);
  const params = new URLSearchParams({ q, limit: '12', lang: 'en', bbox: '-179.9,17.5,-65,72' });
  if (near) {
    params.set('lat', near.lat.toFixed(4));
    params.set('lon', near.lng.toFixed(4));
  }
  const body = await fetchJson<{ features?: PhotonFeature[] }>(`${PHOTON}/api/?${params}`, {
    provider: 'Photon geocoder',
    timeoutMs: 6000,
    signal,
  });
  return normalizePhoton(body.features ?? []).slice(0, 6);
}

const COORDS = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

geocodeRouter.get('/geocode/search', async (req: Request, res: Response) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 2) return res.json([]);
  if (q.length > 200) return sendError(res, 400, 'BAD_REQUEST', 'Search text is too long.');
  const near = parseLatLng({ lat: req.query.lat, lng: req.query.lng });

  const m = q.match(COORDS);
  if (m) {
    const p = parseLatLng({ lat: m[1], lng: m[2] });
    const body: GeocodeResult[] = p && isInUnitedStates(p) ? [{ id: `coords-${fmt(p)}`, label: fmt(p), kind: 'Coordinates', ...p }] : [];
    return res.json(body);
  }

  const key = `${q.toLowerCase()}|${near ? `${near.lat.toFixed(1)},${near.lng.toFixed(1)}` : ''}`;
  const signal = clientAbort(res);
  // TomTom results are never shared between users (TomTom terms §11.4): search each request on its own.
  if (tomtomKey()) {
    let own: GeocodeResult[] | undefined;
    try {
      own = await tomtomSearch(q, near, signal);
    } catch {
      own = undefined;
    }
    if (own) {
      if (signal.aborted || res.headersSent) return;
      return res.json(own.filter((r) => isInUnitedStates(r)));
    }
  }
  const cached = searchCache.get(key);
  if (cached) return res.json(cached);
  let results: GeocodeResult[] | undefined;
  try {
    results = await searchInflight.run(key, signal, async (shared) => {
      let found: GeocodeResult[];
      try {
        found = await photonSearch(q, near, shared);
      } catch {
        return undefined;
      }
      const usOnly = found.filter((r) => isInUnitedStates(r));
      if (!shared.aborted) searchCache.set(key, usOnly);
      return usOnly;
    });
  } catch {
    results = undefined;
  }
  if (signal.aborted || res.headersSent) return;
  if (!results) {
    return sendError(res, 502, 'UPSTREAM_FAILED', 'Address search is unavailable right now. You can still click the map to place points.');
  }
  res.json(results);
});

const REVERSE_TIMEOUT_MS = 3_000;
const REVERSE_HEDGE_MS = 1_000;

async function photonReverse(p: LatLng, signal: AbortSignal): Promise<{ label?: string; countryCode?: string }> {
  await photonPace.wait(signal);
  const body = await fetchJson<{ features?: PhotonFeature[] }>(
    `${PHOTON}/reverse?lat=${p.lat.toFixed(6)}&lon=${p.lng.toFixed(6)}&lang=en`,
    { provider: 'Photon geocoder', timeoutMs: REVERSE_TIMEOUT_MS, signal },
  );
  const f = body.features?.[0]?.properties;
  return f ? { label: photonLabel(f), countryCode: f.countrycode?.toUpperCase() } : {};
}

async function nominatimReverse(p: LatLng, signal: AbortSignal): Promise<{ label?: string; countryCode?: string }> {
  await nominatimPace.wait(signal);
  const body = await fetchJson<{ display_name?: string; address?: Record<string, string> }>(
    `${NOMINATIM}/reverse?format=jsonv2&lat=${p.lat.toFixed(6)}&lon=${p.lng.toFixed(6)}&zoom=18&addressdetails=1`,
    { provider: 'Nominatim', timeoutMs: REVERSE_TIMEOUT_MS, signal },
  );
  const a = body.address ?? {};
  const street = a.road ? `${a.house_number ? `${a.house_number} ` : ''}${a.road}` : undefined;
  const place = a.city ?? a.town ?? a.village ?? a.hamlet;
  const state = a.state ? (STATE_ABBR[a.state] ?? a.state) : undefined;
  const label = [street, place, state].filter(Boolean).join(', ') || body.display_name;
  return { label, countryCode: a.country_code?.toUpperCase() };
}

/** Runs ordered reverse-geocode providers, hedging the next provider after `REVERSE_HEDGE_MS` so slow upstreams never stall. */
async function hedgedReverse(
  providers: Array<{ isTomTom: boolean; run: (sig: AbortSignal) => Promise<{ label?: string; countryCode?: string }> }>,
  signal: AbortSignal,
): Promise<{ found: { label?: string; countryCode?: string }; fromTomTom: boolean }> {
  if (!providers.length) return { found: {}, fromTomTom: false };
  const raceAc = new AbortController();
  const onAbort = () => raceAc.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const cleanup = () => {
    for (const t of timers) clearTimeout(t);
    signal.removeEventListener('abort', onAbort);
    raceAc.abort();
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let started = 0;
    let finished = 0;

    const launch = (idx: number) => {
      if (settled || idx >= providers.length || idx < started) return;
      started = idx + 1;
      const p = providers[idx];
      // Schedule a hedge for the next provider if this one hasn't answered quickly.
      if (idx + 1 < providers.length) {
        timers.push(setTimeout(() => launch(idx + 1), REVERSE_HEDGE_MS));
      }
      void p
        .run(raceAc.signal)
        .then((res) => {
          finished++;
          if (settled) return;
          if (res.label) {
            settled = true;
            cleanup();
            resolve({ found: res, fromTomTom: p.isTomTom });
            return;
          }
          if (started < providers.length) launch(started);
          else if (finished >= providers.length) {
            settled = true;
            cleanup();
            resolve({ found: {}, fromTomTom: false });
          }
        })
        .catch(() => {
          finished++;
          if (settled) return;
          if (signal.aborted) {
            settled = true;
            cleanup();
            reject(new UpstreamError('reverse geocode cancelled', 'geocode'));
            return;
          }
          if (started < providers.length) launch(started);
          else if (finished >= providers.length) {
            settled = true;
            cleanup();
            resolve({ found: {}, fromTomTom: false });
          }
        });
    };

    launch(0);
  });
}

geocodeRouter.get('/geocode/reverse', async (req: Request, res: Response) => {
  const p = parseLatLng({ lat: req.query.lat, lng: req.query.lng });
  if (!p) return sendError(res, 400, 'BAD_REQUEST', 'Provide numeric lat and lng.');
  const key = `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
  const edgeKey = `reverse:v1:${key}`;
  // Only OpenStreetMap-sourced labels are ever in this cache.
  const cached = reverseCache.get(key);
  if (cached) return res.json(cached);
  const signal = clientAbort(res);
  const edgeHit = await edgeCacheGetJson<ReverseGeocodeResult>(edgeKey);
  if (signal.aborted || res.headersSent) return;
  if (edgeHit) {
    reverseCache.set(key, edgeHit);
    return res.json(edgeHit);
  }
  const inUnitedStates = isInUnitedStates(p);
  const resolveReverse = async (sig: AbortSignal): Promise<ReverseGeocodeResult> => {
    const providers: Array<{ isTomTom: boolean; run: (s: AbortSignal) => Promise<{ label?: string; countryCode?: string }> }> = [];
    if (tomtomKey()) providers.push({ isTomTom: true, run: (s) => tomtomReverse(p, s) });
    providers.push(
      { isTomTom: false, run: (s) => photonReverse(p, s) },
      { isTomTom: false, run: (s) => nominatimReverse(p, s) },
    );
    const { found, fromTomTom } = await hedgedReverse(providers, sig);
    const body: ReverseGeocodeResult = {
      ...p,
      label: found.label ?? `Dropped pin (${fmt(p)})`,
      ...(found.countryCode ? { countryCode: found.countryCode } : {}),
      inUnitedStates,
    };
    // TomTom results are not cached for other users (TomTom terms §11.4); OpenStreetMap ones may be.
    if (found.label && !fromTomTom) {
      reverseCache.set(key, body);
      edgeCachePutJson(edgeKey, body, 24 * 3600);
    }
    return body;
  };
  try {
    const body = tomtomKey() ? await resolveReverse(signal) : await reverseInflight.run(key, signal, resolveReverse);
    if (!signal.aborted && !res.headersSent) res.json(body);
  } catch {
    // Aborted by client: nothing to send.
  }
});

/** Offline IANA time-zone lookup so "Depart at" is read in the route's local time, not the browser's. */
geocodeRouter.get('/geocode/timezone', (req: Request, res: Response) => {
  const p = parseLatLng({ lat: req.query.lat, lng: req.query.lng });
  if (!p) return sendError(res, 400, 'BAD_REQUEST', 'Provide numeric lat and lng.');
  let timeZone: string;
  try {
    timeZone = tzlookup(p.lat, p.lng);
  } catch {
    return sendError(res, 400, 'BAD_REQUEST', 'No time zone for that point.');
  }
  const body: TimeZoneResult = { ...p, timeZone };
  res.set('Cache-Control', 'public, max-age=86400').json(body);
});
