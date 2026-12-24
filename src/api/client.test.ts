import { afterEach, describe, expect, it, vi } from 'vitest';
import { compactDriveDiscoveryResponse, compactRouteResponse } from '../shared/compactRoute';
import { SAMPLE_ECO_ROUTE } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../shared/style';
import type { DriveDiscoveryRequest, DriveDiscoveryResponse, RouteRequest, RouteResponse } from '../shared/types';
import { api, ApiRequestError } from './client';

const SAMPLE_DRIVE_RESPONSE: DriveDiscoveryResponse = {
  drives: [
    {
      id: 'd1',
      name: 'Skyline loop',
      shape: 'loop',
      route: SAMPLE_ECO_ROUTE,
      character: {
        curvatureDegPerKm: 55,
        cornersPerKm: 1.6,
        tightCornerShare: 0.25,
        sweeperShare: 0.55,
        elevationGainM: 120,
        elevationRangeM: 90,
        maxGradePct: 5,
        elevationKnown: true,
        motorwayShare: 0,
        urbanShare: 0.05,
        ruralShare: 0.95,
        unpavedShare: 0,
        flowBandShare: 0.8,
        stopsPer10Km: 0.4,
        funScore: 76,
      },
      highlights: [],
    },
  ],
  area: { lat: 37.3382, lng: -121.8863, radiusM: 24_140 },
  dataSource: 'tomtom',
  fetchedAt: '2026-12-07T12:00:00.000Z',
  warnings: [],
};

const SAMPLE_DRIVE_REQ: DriveDiscoveryRequest = {
  area: { lat: 37.3382, lng: -121.8863, radiusM: 24_140, label: 'San Jose, CA' },
  style: DEFAULT_STYLE,
  avoidUnpaved: true,
  avoidPopulated: true,
};

const SAMPLE_ROUTE_RESPONSE: RouteResponse = {
  candidates: [SAMPLE_ECO_ROUTE],
  fetchedAt: '2026-12-07T12:00:00.000Z',
  trafficSource: 'tomtom-live',
  warnings: [],
};

const SAMPLE_ROUTE_REQ: RouteRequest = {
  waypoints: [
    { lat: 37.3382, lng: -121.8863 },
    { lat: 37.4419, lng: -122.143 },
  ],
  vehicle: CIVIC_2020,
  style: DEFAULT_STYLE,
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('api client CORS-safe compact negotiation', () => {
  it('discoverDrives negotiates compact wire format via ?compact=1 without custom CORS headers', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(compactDriveDiscoveryResponse(SAMPLE_DRIVE_RESPONSE)),
    );

    const res = await api.discoverDrives(SAMPLE_DRIVE_REQ);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/drives\/discover\?compact=1$/);
    const headers = init?.headers as Record<string, string>;
    expect(Object.keys(headers).map((k) => k.toLowerCase()).sort()).toEqual(['accept', 'content-type']);
    expect(res.drives[0].route.points).toHaveLength(SAMPLE_ECO_ROUTE.points.length);
  });

  it('discoverDrives transparently accepts legacy uncompacted responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(SAMPLE_DRIVE_RESPONSE));

    const res = await api.discoverDrives(SAMPLE_DRIVE_REQ);

    expect(res.drives[0].route.points).toEqual(SAMPLE_ECO_ROUTE.points);
  });

  it('routes and enrichRoutes negotiate compact wire format via ?compact=1 without custom CORS headers', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(compactRouteResponse(SAMPLE_ROUTE_RESPONSE)))
      .mockResolvedValueOnce(jsonResponse(compactRouteResponse(SAMPLE_ROUTE_RESPONSE)));

    const routesRes = await api.routes(SAMPLE_ROUTE_REQ, undefined, { enrich: 'none' });
    const enrichRes = await api.enrichRoutes({ candidates: [SAMPLE_ECO_ROUTE] });

    expect(routesRes.candidates[0].points).toHaveLength(SAMPLE_ECO_ROUTE.points.length);
    expect(enrichRes.candidates[0].points).toHaveLength(SAMPLE_ECO_ROUTE.points.length);

    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toContain('compact=1');
      const headers = init?.headers as Record<string, string>;
      expect(Object.keys(headers).map((k) => k.toLowerCase()).sort()).toEqual(['accept', 'content-type']);
    }
  });

  it('maps a timeout during response JSON parsing to ApiRequestError TIMEOUT', async () => {
    const timedOut = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'));
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timedOut);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
    } as Response);

    await expect(api.discoverDrives(SAMPLE_DRIVE_REQ)).rejects.toMatchObject({
      name: 'ApiRequestError',
      code: 'TIMEOUT',
      status: 0,
    });
  });

  it.each([
    ['a dropped connection', () => Promise.reject(new TypeError('Failed to fetch')), 'NETWORK', /check your connection/i],
    ['an answer that is not JSON', () => Promise.resolve(new Response('<html>', { status: 200 })), 'BAD_RESPONSE', /could not be read/i],
  ])('explains %s in plain words', async (_name, answer, code, message) => {
    for (const call of [() => api.years(), () => api.routes(SAMPLE_ROUTE_REQ, undefined, { onCandidate: () => undefined })]) {
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(answer);
      await expect(call()).rejects.toMatchObject({ name: 'ApiRequestError', code, status: 0, message: expect.stringMatching(message) });
    }
  });

  it('leaves the caller’s own abort as it is', async () => {
    const abort = new AbortController();
    abort.abort();
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    await expect(api.years(abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('throws ApiRequestError with server error message on non-2xx responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ error: 'The routing service is busy right now.', code: 'UPSTREAM_FAILED' }, 502),
    );

    const err = await api.discoverDrives(SAMPLE_DRIVE_REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err).toMatchObject({
      status: 502,
      code: 'UPSTREAM_FAILED',
      message: 'The routing service is busy right now.',
    });
  });
});

describe('streamed routes (?stream=1 NDJSON)', () => {
  const ndjson = (lines: unknown[], split = 7) => {
    const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    const bytes = new TextEncoder().encode(text);
    // Deliver in small chunks so lines straddle chunk boundaries.
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += split) c.enqueue(bytes.slice(i, i + split));
        c.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
  };
  const wire = compactRouteResponse(SAMPLE_ROUTE_RESPONSE);

  it('hands each streamed candidate over before resolving with the final answer', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(ndjson([{ type: 'candidate', candidate: wire.candidates[0] }, { type: 'done', response: wire }]));
    const seen: string[] = [];
    const res = await api.routes(SAMPLE_ROUTE_REQ, undefined, { enrich: 'none', onCandidate: (c) => seen.push(c.id) });
    expect(String(fetchMock.mock.calls[0][0])).toContain('stream=1');
    expect(seen).toEqual([SAMPLE_ROUTE_RESPONSE.candidates[0].id]);
    expect(res.candidates).toHaveLength(SAMPLE_ROUTE_RESPONSE.candidates.length);
    expect(res.candidates[0].points).toHaveLength(SAMPLE_ROUTE_RESPONSE.candidates[0].points.length);
  });

  it('falls back to a plain JSON answer (older server or nothing streamed)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(wire));
    const onCandidate = vi.fn();
    const res = await api.routes(SAMPLE_ROUTE_REQ, undefined, { onCandidate });
    expect(onCandidate).not.toHaveBeenCalled();
    expect(res.candidates).toHaveLength(SAMPLE_ROUTE_RESPONSE.candidates.length);
  });

  it('turns an error line into ApiRequestError and a cut-off stream into STREAM_INCOMPLETE', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(ndjson([{ type: 'candidate', candidate: wire.candidates[0] }, { type: 'error', status: 422, code: 'NO_ROUTE', error: 'No route.' }]))
      .mockResolvedValueOnce(ndjson([{ type: 'candidate', candidate: wire.candidates[0] }]));
    await expect(api.routes(SAMPLE_ROUTE_REQ, undefined, { onCandidate: () => undefined })).rejects.toMatchObject({ code: 'NO_ROUTE', status: 422 });
    await expect(api.routes(SAMPLE_ROUTE_REQ, undefined, { onCandidate: () => undefined })).rejects.toMatchObject({ code: 'STREAM_INCOMPLETE' });
  });

  it('does not ask for a stream without onCandidate', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(wire));
    await api.routes(SAMPLE_ROUTE_REQ);
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('stream=1');
  });
});
