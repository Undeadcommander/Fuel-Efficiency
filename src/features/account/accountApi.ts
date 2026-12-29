/** Account endpoints (server/routes/account.ts). Sessions travel as a bearer token, never a cookie. */
import { accountRequest } from '../../api/accountRequest';
import { ApiRequestError } from '../../api/client';
import type {
  AuthConfigResponse,
  PutSettingsResponse,
  SettingsKind,
  SettingsResponse,
  SignInResponse,
} from '../../shared/api';

export const accountApi = {
  config: () => accountRequest<AuthConfigResponse>('/api/auth/config'),
  signInWithGoogle: (credential: string) =>
    accountRequest<SignInResponse>('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential }) }),
  signInDev: (email?: string) => accountRequest<SignInResponse>('/api/auth/dev', { method: 'POST', body: JSON.stringify({ email }) }),
  signOut: (token: string) => accountRequest<void>('/api/auth/signout', { method: 'POST', token }),
  deleteAccount: (token: string) => accountRequest<void>('/api/account', { method: 'DELETE', token }),
  settings: (token: string) => accountRequest<SettingsResponse>('/api/account/settings', { token }),
  putSettings: (token: string, kind: SettingsKind, data: unknown, updatedAt: number) =>
    accountRequest<PutSettingsResponse>(`/api/account/settings/${kind}`, { method: 'PUT', token, body: JSON.stringify({ data, updatedAt }) }),
};

/** True when the server no longer accepts this session (expired, signed out elsewhere, account deleted). */
export const isSignedOutError = (err: unknown): boolean => err instanceof ApiRequestError && err.status === 401;
