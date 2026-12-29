/** Shared JSON request helper for account and saved-drive endpoints (sessions travel as bearer tokens). */
import type { ApiError } from '../shared/api';
import { API_BASE, ApiRequestError } from './client';

export async function accountRequest<T>(
  path: string,
  init: RequestInit & { token?: string; timeoutMs?: number } = {},
): Promise<T> {
  const { token, timeoutMs, ...rest } = init;
  const res = await fetch(API_BASE + path, {
    ...rest,
    signal: AbortSignal.timeout(timeoutMs ?? 15_000),
    headers: {
      Accept: 'application/json',
      ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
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
