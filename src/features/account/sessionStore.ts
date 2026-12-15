/**
 * The signed-in account on this device. The session token is kept in localStorage (it is not a cookie: the app and
 * the API are on different sites); the strict CSP (script-src 'self' plus Google's sign-in script) guards it.
 */
import { create } from 'zustand';
import { ApiRequestError } from '../../api/client';
import type { AccountUser, AuthConfigResponse, SignInResponse } from '../../shared/api';
import { accountApi } from './accountApi';

export const SESSION_STORAGE_KEY = 'throttle-coach.session.v1';

export interface Session {
  token: string;
  expiresAt: number;
  user: AccountUser;
}

interface SessionState {
  session: Session | null;
  /** undefined while loading; null when the server could not be asked. */
  config: AuthConfigResponse | null | undefined;
  /** The sign-in panel (opened from the header, or by an action that needs an account). */
  panelOpen: boolean;
  /** Why the panel was opened, e.g. "Sign in to save drives." */
  panelReason?: string;
  busy: boolean;
  error?: string;
  /** One-off message after sign-in/out, e.g. which settings came from the account. */
  notice?: string;
  loadConfig: () => Promise<void>;
  openPanel: (reason?: string) => void;
  closePanel: () => void;
  signInWithGoogle: (credential: string) => Promise<void>;
  signInDev: () => Promise<void>;
  signOut: () => Promise<void>;
  deleteAccount: () => Promise<boolean>;
  /** The server refused the session: forget it and say so. */
  expire: () => void;
  setNotice: (notice?: string) => void;
}

function loadSession(): Session | null {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<Session>;
    if (typeof s.token !== 'string' || typeof s.expiresAt !== 'number' || s.expiresAt <= Date.now()) return null;
    const u = s.user as Partial<AccountUser> | undefined;
    if (!u || typeof u.id !== 'string' || typeof u.email !== 'string') return null;
    return { token: s.token, expiresAt: s.expiresAt, user: { id: u.id, email: u.email, ...(typeof u.name === 'string' ? { name: u.name } : {}) } };
  } catch {
    return null;
  }
}

function saveSession(s: Session | null): void {
  try {
    if (s) window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(s));
    else window.localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* storage unavailable: the session lasts for this visit */
  }
}

const message = (err: unknown, fallback: string) =>
  err instanceof ApiRequestError && err.status > 0 && err.status < 500 ? err.message : fallback;

let configLoad: Promise<void> | undefined;

export const useSessionStore = create<SessionState>()((set, get) => {
  const signedIn = (r: SignInResponse) => {
    const session: Session = { token: r.token, expiresAt: r.expiresAt, user: r.user };
    saveSession(session);
    set({ session, busy: false, error: undefined, panelOpen: false, panelReason: undefined });
  };
  return {
    session: loadSession(),
    config: undefined,
    panelOpen: false,
    busy: false,
    loadConfig: () =>
      (configLoad ??= accountApi.config().then(
        (config) => set({ config }),
        () => {
          configLoad = undefined;
          set({ config: null });
        },
      )),
    openPanel: (reason) => {
      set({ panelOpen: true, panelReason: reason, error: undefined });
      void get().loadConfig();
    },
    closePanel: () => set({ panelOpen: false, panelReason: undefined, error: undefined }),
    signInWithGoogle: async (credential) => {
      set({ busy: true, error: undefined });
      try {
        signedIn(await accountApi.signInWithGoogle(credential));
      } catch (err) {
        set({ busy: false, error: message(err, 'Couldn’t sign in right now. Please try again.') });
      }
    },
    signInDev: async () => {
      set({ busy: true, error: undefined });
      try {
        signedIn(await accountApi.signInDev());
      } catch (err) {
        set({ busy: false, error: message(err, 'Couldn’t sign in right now. Please try again.') });
      }
    },
    signOut: async () => {
      const s = get().session;
      saveSession(null);
      set({ session: null, notice: 'Signed out. Your settings stay on this device.' });
      if (s) await accountApi.signOut(s.token).catch(() => undefined);
    },
    deleteAccount: async () => {
      const s = get().session;
      if (!s) return false;
      set({ busy: true, error: undefined });
      try {
        await accountApi.deleteAccount(s.token);
      } catch (err) {
        set({ busy: false, error: message(err, 'Couldn’t delete your account right now. Please try again.') });
        return false;
      }
      saveSession(null);
      set({ session: null, busy: false, notice: 'Your account and everything saved in it were deleted. This device keeps its own copy.' });
      return true;
    },
    expire: () => {
      if (!get().session) return;
      saveSession(null);
      set({ session: null, notice: 'Your sign-in expired. Sign in again to keep syncing.' });
    },
    setNotice: (notice) => set({ notice }),
  };
});

/** Test hook. */
export function resetSessionConfig(): void {
  configLoad = undefined;
}
