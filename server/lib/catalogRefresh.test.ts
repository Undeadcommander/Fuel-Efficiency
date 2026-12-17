import { describe, expect, it, vi } from 'vitest';
import { CARRY_OVER_RETRY_MS, EPA_DATASET_URL, decideCatalogRebuild, runCatalogRefresh } from './catalogRefresh';

const CATALOG = 'https://site.test/vehicles/v1';
const HOOK = 'https://api.cloudflare.com/client/v4/pages/webhooks/deploy_hooks/secret-hook-id';

const index = (extra: Record<string, unknown> = {}) => ({
  v: 1,
  builtAt: '2026-12-10T23:21:19Z',
  sourceModified: 'Fri, 20 Nov 2026 14:30:38 GMT',
  settledThrough: 2024,
  years: [2025, 2024],
  ...extra,
});

interface World {
  dataset?: { status: number; lastModified?: string; headStatus?: number; html?: boolean } | 'network-error';
  live?: unknown;
  liveStatus?: number;
  hook?: number | 'network-error';
}

function fakeFetch(world: World) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === EPA_DATASET_URL) {
      const d = world.dataset ?? { status: 200, lastModified: 'Fri, 20 Nov 2026 14:30:38 GMT' };
      if (d === 'network-error') throw new TypeError('fetch failed');
      const status = init?.method === 'HEAD' && d.headStatus ? d.headStatus : d.status;
      const headers: Record<string, string> = d.html ? { 'content-type': 'text/html' } : { 'content-type': 'application/zip' };
      if (d.lastModified) headers['last-modified'] = d.lastModified;
      return new Response(null, { status, headers });
    }
    if (url.startsWith(`${CATALOG}/index.json?check=`)) {
      if (world.liveStatus) return new Response('upstream error', { status: world.liveStatus });
      if (world.live === undefined) return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
      return new Response(JSON.stringify(world.live), { headers: { 'content-type': 'application/json' } });
    }
    if (url === HOOK) {
      if (world.hook === 'network-error') throw new TypeError(`fetch failed for ${HOOK}`);
      return new Response('{"success":true}', { status: world.hook ?? 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

describe('decideCatalogRebuild', () => {
  it('does nothing while fueleconomy.gov is down, even with a carried-over catalog', async () => {
    const d = await decideCatalogRebuild({
      catalogUrl: CATALOG,
      fetchImpl: fakeFetch({ dataset: { status: 503 }, live: index({ carriedOver: { from: 'x', at: 'y', reason: 'HTTP 503' } }) }),
    });
    expect(d).toEqual({ rebuild: false, reason: expect.stringContaining('not reachable (HTTP 503)') });
    const offline = await decideCatalogRebuild({ catalogUrl: CATALOG, fetchImpl: fakeFetch({ dataset: 'network-error', live: index() }) });
    expect(offline.rebuild).toBe(false);
    const maintenancePage = await decideCatalogRebuild({
      catalogUrl: CATALOG,
      fetchImpl: fakeFetch({ dataset: { status: 200, html: true }, live: index({ years: [] }) }),
    });
    expect(maintenancePage).toEqual({ rebuild: false, reason: expect.stringContaining('HTML instead of the dataset') });
  });

  it('starts nothing when the live catalog cannot be read for reasons other than being absent', async () => {
    const d = await decideCatalogRebuild({ catalogUrl: CATALOG, fetchImpl: fakeFetch({ liveStatus: 503 }) });
    expect(d).toEqual({ rebuild: false, reason: expect.stringContaining('could not be read (HTTP 503)') });
    const absent = await decideCatalogRebuild({ catalogUrl: CATALOG, fetchImpl: fakeFetch({ liveStatus: 404 }) });
    expect(absent).toEqual({ rebuild: true, reason: expect.stringContaining('missing or unreadable (HTTP 404)') });
  });

  it('rebuilds once fueleconomy.gov is back and the live catalog was carried over, empty or unreadable', async () => {
    const carried = await decideCatalogRebuild({
      catalogUrl: CATALOG,
      fetchImpl: fakeFetch({ live: index({ carriedOver: { from: 'x', at: 'y', reason: 'download failed: HTTP 503' } }) }),
    });
    expect(carried).toEqual({ rebuild: true, reason: expect.stringContaining('carried over (download failed: HTTP 503)') });
    const now = Date.parse('2026-12-17T10:17:00Z');
    expect((await decideCatalogRebuild({ catalogUrl: CATALOG, now, fetchImpl: fakeFetch({ live: index({ years: [] }) }) })).reason).toMatch(/is empty/);
    expect((await decideCatalogRebuild({ catalogUrl: CATALOG, fetchImpl: fakeFetch({}) })).reason).toMatch(/missing or unreadable/);
  });

  it('rebuilds when EPA published newer data, and not when the catalog is current', async () => {
    const newer = await decideCatalogRebuild({
      catalogUrl: CATALOG,
      fetchImpl: fakeFetch({ dataset: { status: 200, lastModified: 'Fri, 04 Dec 2026 14:00:00 GMT' }, live: index() }),
    });
    expect(newer).toEqual({ rebuild: true, reason: expect.stringContaining('published newer data') });
    const same = await decideCatalogRebuild({ catalogUrl: CATALOG, fetchImpl: fakeFetch({ live: index() }) });
    expect(same).toEqual({ rebuild: false, reason: expect.stringContaining('up to date') });
    const noDate = await decideCatalogRebuild({ catalogUrl: CATALOG, fetchImpl: fakeFetch({ dataset: { status: 200 }, live: index() }) });
    expect(noDate).toEqual({ rebuild: false, reason: expect.stringContaining('no usable Last-Modified') });
  });

  it('retries a recently carried-over or empty catalog only every other day', async () => {
    const now = Date.parse('2026-12-17T10:17:00Z');
    const carried = (hoursAgo: number) =>
      index({ carriedOver: { from: 'x', at: new Date(now - hoursAgo * 3600_000).toISOString(), reason: 'HTTP 503' } });
    const recent = await decideCatalogRebuild({ catalogUrl: CATALOG, now, fetchImpl: fakeFetch({ live: carried(24) }) });
    expect(recent).toEqual({ rebuild: false, reason: expect.stringContaining('carried over (built 24 h ago); retrying later') });
    const emptyRecent = await decideCatalogRebuild({
      catalogUrl: CATALOG,
      now,
      fetchImpl: fakeFetch({ live: index({ years: [], builtAt: new Date(now - 3600_000).toISOString() }) }),
    });
    expect(emptyRecent).toEqual({ rebuild: false, reason: expect.stringContaining('empty (built 1 h ago)') });
    const old = await decideCatalogRebuild({
      catalogUrl: CATALOG,
      now,
      fetchImpl: fakeFetch({ live: carried(CARRY_OVER_RETRY_MS / 3600_000 + 1) }),
    });
    expect(old.rebuild).toBe(true);
  });

  it('compares by build time when the catalog lacks the dataset date', async () => {
    const live = index({ sourceModified: undefined, builtAt: '2026-12-10T23:21:19Z' });
    const older = await decideCatalogRebuild({
      catalogUrl: CATALOG,
      fetchImpl: fakeFetch({ dataset: { status: 200, lastModified: 'Fri, 20 Nov 2026 14:30:38 GMT' }, live }),
    });
    expect(older.rebuild).toBe(false);
    const newer = await decideCatalogRebuild({
      catalogUrl: CATALOG,
      fetchImpl: fakeFetch({ dataset: { status: 200, lastModified: 'Mon, 14 Dec 2026 09:00:00 GMT' }, live }),
    });
    expect(newer).toEqual({ rebuild: true, reason: expect.stringContaining('a build of 2026-12-10T23:21:19Z') });
  });

  it('falls back to a 1-byte GET when HEAD is refused', async () => {
    const fetchImpl = fakeFetch({ dataset: { status: 206, headStatus: 405, lastModified: 'Fri, 20 Nov 2026 14:30:38 GMT' }, live: index() });
    const d = await decideCatalogRebuild({ catalogUrl: CATALOG, fetchImpl });
    expect(d.rebuild).toBe(false);
    const datasetCalls = fetchImpl.mock.calls.filter(([u]) => String(u) === EPA_DATASET_URL);
    expect(datasetCalls.map(([, init]) => init?.method)).toEqual(['HEAD', 'GET']);
    expect((datasetCalls[1][1]?.headers as Record<string, string>).Range).toBe('bytes=0-0');
  });
});

describe('runCatalogRefresh', () => {
  const carriedWorld: World = { live: index({ carriedOver: { from: 'x', at: 'y', reason: 'HTTP 503' } }) };

  it('starts a build through the deploy hook and never logs the hook URL', async () => {
    const lines: string[] = [];
    const fetchImpl = fakeFetch(carriedWorld);
    const result = await runCatalogRefresh({ catalogUrl: CATALOG, deployHookUrl: HOOK, fetchImpl, log: (l) => lines.push(l) });
    expect(result.triggered).toBe(true);
    expect(fetchImpl.mock.calls.filter(([u, init]) => String(u) === HOOK && init?.method === 'POST')).toHaveLength(1);
    expect(lines).toEqual([expect.stringContaining('rebuild started')]);
    expect(lines.join('\n')).not.toContain('secret-hook-id');
  });

  it('keeps the hook URL out of the log when the hook request fails', async () => {
    const lines: string[] = [];
    const result = await runCatalogRefresh({
      catalogUrl: CATALOG,
      deployHookUrl: HOOK,
      fetchImpl: fakeFetch({ ...carriedWorld, hook: 'network-error' }),
      log: (l) => lines.push(l),
    });
    expect(result.triggered).toBe(false);
    expect(lines.join('\n')).toMatch(/deploy hook request failed \(TypeError\)/);
    expect(lines.join('\n')).not.toContain('secret-hook-id');
  });

  it('only logs when no rebuild is needed, the hook is missing, or the hook refuses', async () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    const upToDate = fakeFetch({ live: index() });
    expect((await runCatalogRefresh({ catalogUrl: CATALOG, deployHookUrl: HOOK, fetchImpl: upToDate, log })).triggered).toBe(false);
    expect(upToDate.mock.calls.some(([u]) => String(u) === HOOK)).toBe(false);

    expect((await runCatalogRefresh({ catalogUrl: CATALOG, deployHookUrl: undefined, fetchImpl: fakeFetch(carriedWorld), log })).triggered).toBe(false);
    expect((await runCatalogRefresh({ catalogUrl: CATALOG, deployHookUrl: HOOK, fetchImpl: fakeFetch({ ...carriedWorld, hook: 404 }), log })).triggered).toBe(false);
    expect((await runCatalogRefresh({ catalogUrl: undefined, deployHookUrl: HOOK, fetchImpl: fakeFetch(carriedWorld), log })).triggered).toBe(false);
    expect(lines).toEqual([
      expect.stringContaining('no rebuild: the live catalog is up to date'),
      expect.stringContaining('PAGES_DEPLOY_HOOK_URL is not set'),
      expect.stringContaining('deploy hook refused (HTTP 404)'),
      expect.stringContaining('VEHICLE_CATALOG_URL is not set'),
    ]);
  });
});
