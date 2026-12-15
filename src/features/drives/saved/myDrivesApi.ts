/** Saved & driven drives endpoints (server/routes/account.ts). */
import { API_BASE, ApiRequestError } from '../../../api/client';
import type { ApiError, MyDrive, MyDrivesResponse, PutMyDriveResponse } from '../../../shared/api';

async function call<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(API_BASE + path, {
    ...init,
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!res.ok) {
    let body: Partial<ApiError> = {};
    try {
      body = (await res.json()) as ApiError;
    } catch {
      /* non-JSON error */
    }
    throw new ApiRequestError(body.error ?? `Request failed (${res.status})`, res.status, body.code ?? 'HTTP_ERROR');
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const myDrivesApi = {
  list: (token: string) => call<MyDrivesResponse>('/api/account/drives', token),
  put: (token: string, drive: MyDrive) =>
    call<PutMyDriveResponse>(`/api/account/drives/${drive.id}`, token, { method: 'PUT', body: JSON.stringify({ drive }) }),
  remove: (token: string, id: string) => call<void>(`/api/account/drives/${id}`, token, { method: 'DELETE' }),
};
