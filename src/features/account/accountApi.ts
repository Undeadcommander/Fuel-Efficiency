/** Account endpoints (server/routes/account.ts). Sessions travel as a bearer token, never a cookie. */
import { API_BASE, ApiRequestError } from '../../api/client';
import type {
  ApiError,
  AuthConfigResponse,
  PutSettingsResponse,
  SettingsKind,
  SettingsResponse,
  SignInResponse,
} from '../../shared/api';

async function call<T>(path: string, init: RequestInit & { token?: string; timeoutMs?: number } = {}): Promise<T> {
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

export const accountApi = {
  config: () => call<AuthConfigResponse>('/api/auth/config'),
  signInWithGoogle: (credential: string) =>
    call<SignInResponse>('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential }) }),
  signInDev: (email?: string) => call<SignInResponse>('/api/auth/dev', { method: 'POST', body: JSON.stringify({ email }) }),
  signOut: (token: string) => call<void>('/api/auth/signout', { method: 'POST', token }),
  deleteAccount: (token: string) => call<void>('/api/account', { method: 'DELETE', token }),
  settings: (token: string) => call<SettingsResponse>('/api/account/settings', { token }),
  putSettings: (token: string, kind: SettingsKind, data: unknown, updatedAt: number) =>
    call<PutSettingsResponse>(`/api/account/settings/${kind}`, { method: 'PUT', token, body: JSON.stringify({ data, updatedAt }) }),
};

/** True when the server no longer accepts this session (expired, signed out elsewhere, account deleted). */
export const isSignedOutError = (err: unknown): boolean => err instanceof ApiRequestError && err.status === 401;
