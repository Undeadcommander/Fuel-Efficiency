/**
 * The signed-in account on this device. The session token is kept in localStorage (it is not a cookie: the app and
 * the API are on different sites); the strict CSP (script-src 'self' plus Google's sign-in script) guards it.
 */
import { create } from 'zustand';
import { ApiRequestError } from '../../api/client';
import { isGooglePicture, type AccountUser, type AuthConfigResponse, type SignInResponse } from '../../shared/api';
import { accountApi } from './accountApi';

export const SESSION_STORAGE_KEY = 'throttle-coach.session.v1';
/** Matches MY_DRIVES_CACHE_KEY in features/drives/saved/myDrivesStore.ts so sign-out clears it even when lazy-unloaded. */
const MY_DRIVES_CACHE_KEY = 'throttle-coach.myDrives.v1';

/** The server's last answer about accounts: known from the start, "Sign in" doesn't move the bar's buttons when it comes. */
const CONFIG_KEY = 'throttle-coach.auth-config.v1';

function lastConfig(): AuthConfigResponse | undefined {
  try {
    const c = JSON.parse(window.localStorage.getItem(CONFIG_KEY) ?? 'null') as Partial<AuthConfigResponse> | null;
    return c && (c.googleClientId === null || typeof c.googleClientId === 'string') && typeof c.devLogin === 'boolean'
      ? { googleClientId: c.googleClientId, devLogin: c.devLogin }
      : undefined;
  } catch {
    return undefined;
  }
}

function clearMyDrivesCache(): void {
  try {
    window.localStorage.removeItem(MY_DRIVES_CACHE_KEY);
  } catch {
    /* storage unavailable */
  }
}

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
  /** Why the session last became null (lets settings sync keep dirty edits on expiry while forgetting on sign-out). */
  signOutReason?: 'signout' | 'deleted' | 'expired';
  loadConfig: () => Promise<void>;
  openPanel: (reason?: string) => void;
  closePanel: () => void;
  signInWithGoogle: (credential: string) => Promise<void>;
  signInDev: () => Promise<void>;
  signOut: () => Promise<void>;
  deleteAccount: () => Promise<boolean>;
  /** The server refused the session: forget it and say so (ignored if `token` is stale and another session is active). */
  expire: (token?: string) => void;
  /** The server extended the sliding session: persist the new expiry so active users stay signed in past 30 days. */
  refreshExpiry: (expiresAt: number) => void;
  setNotice: (notice?: string) => void;
}

function loadSession(): Session | null {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<Session>;
    if (typeof s.token !== 'string' || typeof s.expiresAt !== 'number' || s.expiresAt <= Date.now()) {
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
      clearMyDrivesCache();
      return null;
    }
    const u = s.user as Partial<AccountUser> | undefined;
    if (!u || typeof u.id !== 'string' || typeof u.email !== 'string') return null;
    const user: AccountUser = { id: u.id, email: u.email };
    if (typeof u.name === 'string') user.name = u.name;
    if (isGooglePicture(u.picture)) user.picture = u.picture;
    return { token: s.token, expiresAt: s.expiresAt, user };
  } catch {
    return null;
  }
}

function saveSession(s: Session | null, expectedToken?: string): void {
  try {
    if (s) {
      window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(s));
    } else {
      if (expectedToken) {
        const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
        if (raw) {
          const stored = JSON.parse(raw) as Partial<Session>;
          if (stored.token && stored.token !== expectedToken) return;
        }
      }
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
      clearMyDrivesCache();
    }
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
    set({ session, busy: false, error: undefined, panelOpen: false, panelReason: undefined, signOutReason: undefined });
  };
  return {
    session: loadSession(),
    config: lastConfig(),
    panelOpen: false,
    busy: false,
    loadConfig: () =>
      (configLoad ??= accountApi.config().then(
        (config) => {
          set({ config });
          try {
            window.localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
          } catch {
            /* storage unavailable: asked again next time */
          }
        },
        () => {
          configLoad = undefined;
          set({ config: get().config ?? null }); // (the last answer still holds)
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
      saveSession(null, s?.token);
      set({ session: null, signOutReason: 'signout', notice: 'Signed out. Your settings stay on this device.' });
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
      saveSession(null, s.token);
      set({
        session: null,
        busy: false,
        signOutReason: 'deleted',
        notice: 'Your account and everything saved in it were deleted. This device keeps its own copy.',
      });
      return true;
    },
    expire: (token) => {
      const s = get().session;
      if (!s || (token !== undefined && s.token !== token)) return;
      saveSession(null, s.token);
      set({ session: null, signOutReason: 'expired', notice: 'Your sign-in expired. Sign in again to keep syncing.' });
    },
    refreshExpiry: (expiresAt) => {
      const s = get().session;
      if (!s || !Number.isFinite(expiresAt) || expiresAt <= s.expiresAt) return;
      const next: Session = { ...s, expiresAt };
      saveSession(next);
      set({ session: next });
    },
    setNotice: (notice) => set({ notice }),
  };
});

/** Test hook. */
export function resetSessionConfig(): void {
  configLoad = undefined;
}
