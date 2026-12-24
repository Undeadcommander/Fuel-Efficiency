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
    throw new ApiRequestError(body.error ?? `The server had a problem (${res.status}). Please try again.`, res.status, body.code ?? 'HTTP_ERROR');
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const myDrivesApi = {
  list: (token: string) => call<MyDrivesResponse>('/api/account/drives', token),
  /** `base`: updatedAt of the copy this change was made from, null for a new drive (see PutMyDriveResponse). */
  put: (token: string, drive: MyDrive, base: number | null) =>
    call<PutMyDriveResponse>(`/api/account/drives/${drive.id}`, token, { method: 'PUT', body: JSON.stringify({ drive, base }) }),
  /** With `base`, removed only if still that version; otherwise answers with the current copy. Undefined = removed. */
  remove: (token: string, id: string, base?: number) =>
    call<PutMyDriveResponse | undefined>(`/api/account/drives/${id}${base === undefined ? '' : `?base=${base}`}`, token, {
      method: 'DELETE',
    }),
};
