/**
 * Header account control: "Sign in" (opens the sign-in dialog) or the signed-in menu (sync status, sign out, delete
 * account). The sign-in dialog also opens from actions that need an account (useSessionStore.openPanel(reason)).
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { AccountUser } from '../../shared/api';
import { useBackCloses } from '../../shell/backCloses';
import { useExit } from '../../shell/useExit';
import { useAppStore } from '../../state/store';
import { useSyncStatus, flushAccountSync } from './accountSync';
import { disableGoogleAutoSelect, preconnectGoogleIdentity, renderGoogleButton } from './googleIdentity';
import { useSessionStore } from './sessionStore';
import './account.css';

const isDarkTheme = () => {
  const t = document.documentElement.dataset.theme;
  if (t) return t === 'dark';
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
};

const initialOf = (name: string | undefined, email: string) => (name?.trim() || email).charAt(0).toUpperCase();

/** The Google account's picture, or the initial without one (also when it does not load). */
function Avatar({ user }: { user: AccountUser }) {
  const [failed, setFailed] = useState<string>();
  if (user.picture && user.picture !== failed)
    return (
      <img className="account-avatar" src={user.picture} alt="" width={34} height={34} referrerPolicy="no-referrer" onError={() => setFailed(user.picture)} />
    );
  return (
    <span className="account-avatar" aria-hidden="true">
      {initialOf(user.name, user.email)}
    </span>
  );
}

/** The control and its dialogs together, for places that need only one of each. */
export function AccountMenu() {
  return (
    <>
      <AccountControl />
      <AccountDialogs />
    </>
  );
}

/** "Sign in" or the signed-in menu. Shows nothing when the server has accounts off, and holds its place until it says. */
export function AccountControl() {
  const session = useSessionStore((s) => s.session);
  const config = useSessionStore((s) => s.config);
  const openPanel = useSessionStore((s) => s.openPanel);
  const accountsOn = Boolean(config?.googleClientId || config?.devLogin);
  if (!session && config === undefined)
    return (
      <div className="account">
        <span className="btn account-signin account-pending" aria-hidden="true">
          Sign in
        </span>
      </div>
    );
  if (!session && !accountsOn) return null;
  return (
    <div className="account">
      {session ? (
        <SignedInMenu />
      ) : (
        <button
          type="button"
          className="btn account-signin"
          onClick={() => openPanel()}
          onPointerEnter={preconnectGoogleIdentity}
          onFocus={preconnectGoogleIdentity}
        >
          Sign in
        </button>
      )}
    </div>
  );
}

/** The sign-in dialog and account notices. Mounted once: any screen can open the dialog through the session store. */
export function AccountDialogs() {
  const loadConfig = useSessionStore((s) => s.loadConfig);
  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);
  return (
    <>
      <SignInDialog />
      <AccountNotice />
    </>
  );
}

/** The menu works without motion while the signed-in styles load. */
const loadMotion = () => void import('./accountMotion.css').catch(() => undefined);

function SignedInMenu() {
  useEffect(loadMotion, []);
  const session = useSessionStore((s) => s.session)!;
  const signOut = useSessionStore((s) => s.signOut);
  const deleteAccount = useSessionStore((s) => s.deleteAccount);
  const busy = useSessionStore((s) => s.busy);
  const error = useSessionStore((s) => s.error);
  const status = useSyncStatus((s) => s.status);
  const [open, setOpen] = useState(false);
  const panel = useExit(open || undefined, 260);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { user } = session;
  useBackCloses(open, () => {
    setOpen(false);
    button.current?.focus();
  });
  // Another screen, also by Forward: the menu does not stay open over it.
  const step = useAppStore((s) => s.step);
  useEffect(() => setOpen(false), [step]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!panel.shown) setConfirmDelete(false);
  }, [panel.shown]);

  const statusText =
    status === 'syncing' ? 'Syncing…' : status === 'offline' ? 'Couldn’t sync. Your changes are kept and will sync when you’re back online.' : 'Your car and settings are synced.';

  return (
    <div className="account-menu" ref={root}>
      <button
        ref={button}
        type="button"
        className="btn account-trigger"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={`Account: ${user.name ?? user.email}`}
        onClick={() => setOpen((o) => !o)}
      >
        <Avatar user={user} />
        <span className="account-trigger-name">{user.name?.split(' ')[0] ?? 'Account'}</span>
      </button>
      {panel.shown && (
        <div className="account-panel" id={menuId} inert={panel.leaving}>
          <div className="account-panel-body stack">
            <div>
              <div className="account-name">{user.name ?? 'Signed in'}</div>
              <div className="subtle account-email">{user.email}</div>
            </div>
            <p className={`account-sync ${status === 'offline' ? 'warn' : ''}`} role="status">
              {statusText}
            </p>
            {error && <p className="alert danger">{error}</p>}
            {confirmDelete ? (
              <div className="stack account-confirm">
                <p>
                  Delete your account? This removes your saved drives, ratings and synced settings from the server for good. This device keeps
                  its own copy of your settings.
                </p>
                <div className="row">
                  <button
                    type="button"
                    className="btn danger"
                    disabled={busy}
                    onClick={async () => {
                      if (await deleteAccount()) {
                        disableGoogleAutoSelect();
                        setOpen(false);
                      }
                    }}
                  >
                    {busy ? 'Deleting…' : 'Delete my account'}
                  </button>
                  <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="row account-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    await flushAccountSync();
                    disableGoogleAutoSelect();
                    setOpen(false);
                    await signOut();
                  }}
                >
                  Sign out
                </button>
                <button type="button" className="btn ghost account-delete" onClick={() => setConfirmDelete(true)}>
                  Delete account…
                </button>
              </div>
            )}
            <PrivacyLink>Privacy</PrivacyLink>
          </div>
        </div>
      )}
    </div>
  );
}

function SignInDialog() {
  const open = useSessionStore((s) => s.panelOpen);
  const reason = useSessionStore((s) => s.panelReason);
  const config = useSessionStore((s) => s.config);
  const busy = useSessionStore((s) => s.busy);
  const error = useSessionStore((s) => s.error);
  const close = useSessionStore((s) => s.closePanel);
  const signInWithGoogle = useSessionStore((s) => s.signInWithGoogle);
  const signInDev = useSessionStore((s) => s.signInDev);
  useBackCloses(open, close);
  const buttonHost = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [gisError, setGisError] = useState(false);
  const [gisReady, setGisReady] = useState(false);
  const titleId = useId();
  const clientId = config?.googleClientId;

  useEffect(() => {
    if (!open) return;
    const returnFocus = document.activeElement as HTMLElement | null;
    heading.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      returnFocus?.focus?.();
    };
  }, [open, close]);

  // The dialog stays mounted while closed: start every opening fresh, so a failed load can be retried by reopening.
  useEffect(() => {
    if (open) return;
    setGisError(false);
    setGisReady(false);
  }, [open]);

  useEffect(() => {
    if (!open || !clientId || !buttonHost.current) return;
    const abort = new AbortController();
    setGisError(false);
    setGisReady(false);
    renderGoogleButton(buttonHost.current, clientId, (credential) => void signInWithGoogle(credential), isDarkTheme(), abort.signal).then(
      () => !abort.signal.aborted && setGisReady(true),
      () => !abort.signal.aborted && setGisError(true),
    );
    return () => abort.abort();
  }, [open, clientId, signInWithGoogle]);

  if (!open) return null;
  return (
    <div className="account-scrim" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="account-dialog account-signin-dialog card" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="account-dialog-hero">
          <img className="account-dialog-mark" src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={48} height={48} />
          <h2 id={titleId} ref={heading} tabIndex={-1}>
            {reason ? reason.replace(/\.$/, '') : 'Sign in'}
          </h2>
          <p className="account-dialog-lede">Free and optional. Your Throttle Coach, on every device.</p>
        </div>
        <div className="account-dialog-body">
          <ul className="account-perks">
            {PERKS.map((p) => (
              <li key={p.title}>
                <span className={`account-perk-icon ${p.tone}`} aria-hidden="true">
                  {p.icon}
                </span>
                <span>
                  <strong>{p.title}</strong>
                  <span className="account-perk-text">{p.text}</span>
                </span>
              </li>
            ))}
          </ul>
          {config === undefined && <p className="subtle account-dialog-status">Loading…</p>}
          {config === null && <p className="alert warn">Couldn’t reach the server. Please try again in a moment.</p>}
          {config && !clientId && !config.devLogin && <p className="alert info">Signing in isn’t available right now. Everything else works without an account.</p>}
          {clientId && !gisError && (
            <div className="account-google-slot">
              {!gisReady && <div className="account-google-skeleton" aria-hidden="true" />}
              <div className={`account-google ${gisReady ? 'ready' : ''}`} ref={buttonHost} aria-busy={busy || !gisReady} />
            </div>
          )}
          {gisError && <p className="alert warn">Google sign-in didn’t load. Check your connection, or allow accounts.google.com if a blocker is on.</p>}
          {config?.devLogin && (
            <button type="button" className="btn" disabled={busy} onClick={() => void signInDev()}>
              Sign in as test user (local only)
            </button>
          )}
          {busy && (
            <p className="subtle account-dialog-status" role="status">
              Signing in…
            </p>
          )}
          {error && <p className="alert danger">{error}</p>}
          <div className="account-dialog-end">
            <button type="button" className="btn ghost account-dialog-dismiss" onClick={close}>
              Not now
            </button>
            <PrivacyLink>How we handle your data</PrivacyLink>
          </div>
        </div>
      </div>
    </div>
  );
}

const PrivacyLink = ({ children }: { children: string }) => (
  <a className="account-privacy" href={`${import.meta.env.BASE_URL}privacy.html`}>
    {children}
  </a>
);

const iconProps = {
  viewBox: '0 0 24 24',
  width: 18,
  height: 18,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

const PERKS = [
  {
    title: 'Save and rate drives',
    text: 'Keep the roads you love and mark the ones you’ve driven.',
    tone: 'fun',
    icon: (
      <svg {...iconProps}>
        <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" />
      </svg>
    ),
  },
  {
    title: 'Sync every device',
    text: 'Your car, driving style and preferences follow you.',
    tone: 'eco',
    icon: (
      <svg {...iconProps}>
        <path d="M20 11a8 8 0 0 0-14.6-4.5L4 8" />
        <path d="M4 3v5h5" />
        <path d="M4 13a8 8 0 0 0 14.6 4.5L20 16" />
        <path d="M20 21v-5h-5" />
      </svg>
    ),
  },
  {
    title: 'Only what’s needed',
    text: 'Just your name, email, picture and Google account ID. Delete it all any time.',
    tone: 'info',
    icon: (
      <svg {...iconProps}>
        <path d="M12 3l8 3v6c0 4.5-3.4 8.2-8 9-4.6-.8-8-4.5-8-9V6z" />
        <path d="M8.5 12l2.5 2.5 4.5-5" />
      </svg>
    ),
  },
] as const;

function AccountNotice() {
  const notice = useSessionStore((s) => s.notice);
  const setNotice = useSessionStore((s) => s.setNotice);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(undefined), 8_000);
    return () => clearTimeout(t);
  }, [notice, setNotice]);
  if (!notice) return null;
  return (
    <div className="account-notice alert info" role="status">
      <span>{notice}</span>
      <button type="button" className="btn ghost" aria-label="Dismiss" onClick={() => setNotice(undefined)}>
        ×
      </button>
    </div>
  );
}
