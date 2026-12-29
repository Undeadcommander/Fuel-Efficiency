import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MyDrive } from '../shared/api';
import { ApiRequestError } from './client';
import { accountApi, isSignedOutError } from '../features/account/accountApi';
import { myDrivesApi } from '../features/drives/saved/myDrivesApi';

function mockResponse(status: number, body?: unknown, isJson = true): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: isJson ? vi.fn().mockResolvedValue(body) : vi.fn().mockRejectedValue(new SyntaxError('bad json')),
  } as unknown as Response;
}

describe('accountRequest (accountApi + myDrivesApi)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends signed-out requests without Authorization and sets Content-Type only when a body is present', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResponse(200, { enabled: true }))
      .mockResolvedValueOnce(mockResponse(200, { token: 't1', user: { id: 'u1', email: 'a@b.c' } }));
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch', fetchMock);

    await accountApi.config();
    const [cfgUrl, cfgInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(cfgUrl).toMatch(/\/api\/auth\/config$/);
    expect(cfgInit.headers).toEqual({ Accept: 'application/json' });
    expect(cfgInit.signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);

    await accountApi.signInWithGoogle('cred-123');
    const [gUrl, gInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(gUrl).toMatch(/\/api\/auth\/google$/);
    expect(gInit.method).toBe('POST');
    expect(gInit.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json' });
    expect(gInit.body).toBe(JSON.stringify({ credential: 'cred-123' }));
  });

  it('sends signed-in requests with bearer token, preserves 204 responses, and preserves CAS base values', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResponse(204))
      .mockResolvedValueOnce(mockResponse(200, { settings: [] }))
      .mockResolvedValueOnce(mockResponse(200, { drives: [] }))
      .mockResolvedValueOnce(mockResponse(200, { applied: true }))
      .mockResolvedValueOnce(mockResponse(204))
      .mockResolvedValueOnce(mockResponse(200, { applied: false }));
    vi.stubGlobal('fetch', fetchMock);

    const signOutRes = await accountApi.signOut('tok-abc');
    expect(signOutRes).toBeUndefined();
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer tok-abc',
    });

    await accountApi.settings('tok-abc');
    expect(fetchMock.mock.calls[1][0]).toMatch(/\/api\/account\/settings$/);
    expect((fetchMock.mock.calls[1][1] as RequestInit).headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer tok-abc',
    });

    await myDrivesApi.list('tok-abc');
    expect(fetchMock.mock.calls[2][0]).toMatch(/\/api\/account\/drives$/);
    expect((fetchMock.mock.calls[2][1] as RequestInit).headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer tok-abc',
    });

    const drive = { id: 'drv-1', name: 'Ridge Loop', updatedAt: 100 } as unknown as MyDrive;
    await myDrivesApi.put('tok-abc', drive, null);
    const [putUrl, putInit] = fetchMock.mock.calls[3] as [string, RequestInit];
    expect(putUrl).toMatch(/\/api\/account\/drives\/drv-1$/);
    expect(putInit.method).toBe('PUT');
    expect(putInit.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: 'Bearer tok-abc',
    });
    expect(putInit.body).toBe(JSON.stringify({ drive, base: null }));

    const rm204 = await myDrivesApi.remove('tok-abc', 'drv-1');
    expect(rm204).toBeUndefined();
    expect(fetchMock.mock.calls[4][0]).toMatch(/\/api\/account\/drives\/drv-1$/);
    expect((fetchMock.mock.calls[4][1] as RequestInit).headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer tok-abc',
    });

    await myDrivesApi.remove('tok-abc', 'drv-1', 4200);
    expect(fetchMock.mock.calls[5][0]).toMatch(/\/api\/account\/drives\/drv-1\?base=4200$/);
  });

  it('throws ApiRequestError on JSON and non-JSON errors and identifies 401 via isSignedOutError', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResponse(401, { error: 'Session expired.', code: 'UNAUTHORIZED' }))
      .mockResolvedValueOnce(mockResponse(503, undefined, false));
    vi.stubGlobal('fetch', fetchMock);

    let err401: unknown;
    try {
      await accountApi.settings('expired-tok');
    } catch (e) {
      err401 = e;
    }
    expect(err401).toBeInstanceOf(ApiRequestError);
    expect((err401 as ApiRequestError).status).toBe(401);
    expect((err401 as ApiRequestError).code).toBe('UNAUTHORIZED');
    expect((err401 as ApiRequestError).message).toBe('Session expired.');
    expect(isSignedOutError(err401)).toBe(true);

    let err503: unknown;
    try {
      await myDrivesApi.list('tok');
    } catch (e) {
      err503 = e;
    }
    expect(err503).toBeInstanceOf(ApiRequestError);
    expect((err503 as ApiRequestError).status).toBe(503);
    expect((err503 as ApiRequestError).code).toBe('HTTP_ERROR');
    expect((err503 as ApiRequestError).message).toBe('The server had a problem (503). Please try again.');
    expect(isSignedOutError(err503)).toBe(false);
    expect(isSignedOutError(new Error('other'))).toBe(false);
  });
});
