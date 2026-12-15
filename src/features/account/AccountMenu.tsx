/**
 * Header account control: "Sign in" (opens the sign-in dialog) or the signed-in menu (sync status, sign out, delete
 * account). The sign-in dialog also opens from actions that need an account (useSessionStore.openPanel(reason)).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useSyncStatus, flushAccountSync } from './accountSync';
import { disableGoogleAutoSelect, renderGoogleButton } from './googleIdentity';
import { useSessionStore } from './sessionStore';
import './account.css';

const isDarkTheme = () => {
  const t = document.documentElement.dataset.theme;
  if (t) return t === 'dark';
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
};

const initialOf = (name: string | undefined, email: string) => (name?.trim() || email).charAt(0).toUpperCase();

export function AccountMenu() {
  const session = useSessionStore((s) => s.session);
  const config = useSessionStore((s) => s.config);
  const loadConfig = useSessionStore((s) => s.loadConfig);
  const openPanel = useSessionStore((s) => s.openPanel);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const accountsOn = Boolean(config?.googleClientId || config?.devLogin);
  return (
    <div className="account">
      {session ? (
        <SignedInMenu />
      ) : accountsOn ? (
        <button type="button" className="btn account-signin" onClick={() => openPanel()}>
          Sign in
        </button>
      ) : null}
      <SignInDialog />
      <AccountNotice />
    </div>
  );
}

function SignedInMenu() {
  const session = useSessionStore((s) => s.session)!;
  const signOut = useSessionStore((s) => s.signOut);
  const deleteAccount = useSessionStore((s) => s.deleteAccount);
  const busy = useSessionStore((s) => s.busy);
  const error = useSessionStore((s) => s.error);
  const status = useSyncStatus((s) => s.status);
  const [open, setOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { user } = session;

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
    if (!open) setConfirmDelete(false);
  }, [open]);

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
        <span className="account-avatar" aria-hidden="true">
          {initialOf(user.name, user.email)}
        </span>
        <span className="account-trigger-name">{user.name?.split(' ')[0] ?? 'Account'}</span>
      </button>
      {open && (
        <div className="account-panel card stack" id={menuId}>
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
  const buttonHost = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [gisError, setGisError] = useState(false);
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

  useEffect(() => {
    if (!open || !clientId || !buttonHost.current) return;
    let alive = true;
    setGisError(false);
    renderGoogleButton(buttonHost.current, clientId, (credential) => void signInWithGoogle(credential), isDarkTheme()).catch(() => {
      if (alive) setGisError(true);
    });
    return () => {
      alive = false;
    };
  }, [open, clientId, signInWithGoogle]);

  if (!open) return null;
  return (
    <div className="account-scrim" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="account-dialog card stack" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} ref={heading} tabIndex={-1}>
          Sign in
        </h2>
        <p className="muted">{reason ?? 'Sign in to save and rate drives, and to keep your car and settings in sync on every device.'}</p>
        {config === undefined && <p className="subtle">Loading…</p>}
        {config === null && <p className="alert warn">Couldn’t reach the server. Please try again in a moment.</p>}
        {clientId && <div className="account-google" ref={buttonHost} aria-busy={busy} />}
        {gisError && <p className="alert warn">Google sign-in didn’t load. Check your connection, or allow accounts.google.com if a blocker is on.</p>}
        {config?.devLogin && (
          <button type="button" className="btn" disabled={busy} onClick={() => void signInDev()}>
            Sign in as test user (local only)
          </button>
        )}
        {busy && <p className="subtle" role="status">Signing in…</p>}
        {error && <p className="alert danger">{error}</p>}
        <p className="subtle account-fineprint">
          We keep your email, name and what you save, and nothing else from your Google account. Delete your account any time from the
          account menu. <a href={`${import.meta.env.BASE_URL}privacy.html`}>Privacy</a>
        </p>
        <div className="row account-dialog-actions">
          <button type="button" className="btn ghost" onClick={close}>
            Not now
          </button>
        </div>
      </div>
    </div>
  );
}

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
