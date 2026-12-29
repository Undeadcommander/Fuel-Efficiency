// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountMenu } from './AccountMenu';
import { resetSessionConfig, SESSION_STORAGE_KEY, useSessionStore } from './sessionStore';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const SESSION = { token: 'tok_'.padEnd(43, 'x'), expiresAt: Date.now() + 86_400_000, user: { id: 'u1', email: 'dana@example.com', name: 'Dana Driver' } };

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  resetSessionConfig();
  useSessionStore.setState({ session: null, config: undefined, panelOpen: false, panelReason: undefined, busy: false, error: undefined, notice: undefined });
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/auth/config')) return json({ googleClientId: null, devLogin: true });
    if (url.endsWith('/api/auth/dev')) return json(SESSION);
    if (url.endsWith('/api/auth/signout')) return new Response(null, { status: 204 });
    if (url.endsWith('/api/account') && init?.method === 'DELETE') return new Response(null, { status: 204 });
    return json({ error: 'nope', code: 'NOT_FOUND' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AccountMenu', () => {
  it('shows nothing when the server has accounts off', async () => {
    fetchMock.mockImplementation(async () => json({ googleClientId: null, devLogin: false }));
    render(<AccountMenu />);
    await waitFor(() => expect(useSessionStore.getState().config).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('remembers the answer for the next visit, so the bar does not move while the server is asked again', async () => {
    render(<AccountMenu />);
    await waitFor(() => expect(useSessionStore.getState().config).toBeTruthy());
    vi.resetModules();
    fetchMock.mockImplementation(async () => json({ error: 'busy' }, 429));
    const again = (await import('./sessionStore')).useSessionStore;
    expect(again.getState().config).toEqual({ googleClientId: null, devLogin: true });
    await again.getState().loadConfig();
    expect(again.getState().config).toEqual({ googleClientId: null, devLogin: true });
  });

  it('holds its place only until the server answers, also when that fails', async () => {
    fetchMock.mockImplementation(async () => json({ error: 'down' }, 500));
    const { container } = render(<AccountMenu />);
    expect(container.querySelector('.account-pending')).toBeInTheDocument();
    await waitFor(() => expect(useSessionStore.getState().config).toBeNull());
    expect(container.querySelector('.account')).toBeNull();
  });

  it('signs in through the dialog and keeps the session on the device', async () => {
    render(<AccountMenu />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    const dialog = screen.getByRole('dialog', { name: 'Sign in' });
    expect(dialog).toHaveTextContent('Sync every device');
    expect(dialog).toHaveTextContent('Just your name, email, picture and Google account ID.');
    expect(within(dialog).getByRole('link', { name: 'How we handle your data' })).toHaveAttribute('href', '/privacy.html');
    fireEvent.click(screen.getByRole('button', { name: /test user/ }));
    expect(await screen.findByRole('button', { name: 'Account: Dana Driver' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY)!).user.email).toBe('dana@example.com');
  });

  it('opens with the reason an action needs an account', async () => {
    render(<AccountMenu />);
    act(() => useSessionStore.getState().openPanel('Sign in to save this drive.'));
    expect(screen.getByRole('dialog', { name: 'Sign in to save this drive' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the Google picture, and the initial when it does not load', () => {
    useSessionStore.setState({ session: { ...SESSION, user: { ...SESSION.user, picture: 'https://lh3.googleusercontent.com/a/abc' } } });
    render(<AccountMenu />);
    const button = screen.getByRole('button', { name: 'Account: Dana Driver' });
    const img = button.querySelector('img')!;
    expect(img).toHaveAttribute('src', 'https://lh3.googleusercontent.com/a/abc');
    expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
    fireEvent.error(img);
    expect(button.querySelector('img')).toBeNull();
    expect(button).toHaveTextContent('DDana');
  });

  it.each([
    ['https://lh3.googleusercontent.com/a/abc', 'https://lh3.googleusercontent.com/a/abc'],
    ['data:image/png;base64,AAAA', undefined],
    [7, undefined],
  ])('brings the picture back on the next visit, if it is Google’s: %s', async (saved, picture) => {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ ...SESSION, user: { ...SESSION.user, picture: saved } }));
    vi.resetModules();
    const { session } = (await import('./sessionStore')).useSessionStore.getState();
    expect(session?.user.name).toBe('Dana Driver');
    expect(session?.user.picture).toBe(picture);
  });

  it('signs out from the account menu', async () => {
    useSessionStore.setState({ session: SESSION });
    render(<AccountMenu />);
    fireEvent.click(screen.getByRole('button', { name: 'Account: Dana Driver' }));
    expect(screen.getByText('dana@example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(useSessionStore.getState().session).toBeNull());
    expect(await screen.findByRole('status')).toHaveTextContent('Signed out');
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/api/auth/signout'))).toBe(true);
  });

  it('deletes the account only after confirming', async () => {
    useSessionStore.setState({ session: SESSION });
    render(<AccountMenu />);
    fireEvent.click(screen.getByRole('button', { name: 'Account: Dana Driver' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete account…' }));
    expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
    expect(screen.getByText(/removes your saved drives/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    await waitFor(() => expect(useSessionStore.getState().session).toBeNull());
    expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  });
});
