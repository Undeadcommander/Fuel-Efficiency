// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const renderGoogleButton = vi.fn();
vi.mock('./googleIdentity', () => ({
  renderGoogleButton: (...args: unknown[]) => renderGoogleButton(...args),
  disableGoogleAutoSelect: vi.fn(),
  preconnectGoogleIdentity: vi.fn(),
}));

import { AccountMenu } from './AccountMenu';
import { resetSessionConfig, useSessionStore } from './sessionStore';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  localStorage.clear();
  resetSessionConfig();
  renderGoogleButton.mockReset();
  useSessionStore.setState({ session: null, config: undefined, panelOpen: false, panelReason: undefined, busy: false, error: undefined, notice: undefined });
  vi.stubGlobal('fetch', vi.fn(async () => json({ googleClientId: 'test-client.apps.googleusercontent.com', devLogin: false })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const host = () => document.querySelector('.account-google');

describe('SignInDialog Google button', () => {
  it('keeps the button hidden until Google reports it ready', async () => {
    let ready!: () => void;
    renderGoogleButton.mockReturnValue(new Promise<void>((r) => (ready = r)));
    render(<AccountMenu />);
    await waitFor(() => expect(useSessionStore.getState().config).toBeTruthy());
    act(() => useSessionStore.getState().openPanel());
    await waitFor(() => expect(renderGoogleButton).toHaveBeenCalledTimes(1));
    expect(host()).not.toHaveClass('ready');
    expect(document.querySelector('.account-google-skeleton')).toBeInTheDocument();
    await act(async () => ready());
    expect(host()).toHaveClass('ready');
    expect(document.querySelector('.account-google-skeleton')).toBeNull();
  });

  it('retries after a failed load when the dialog is reopened', async () => {
    renderGoogleButton.mockRejectedValueOnce(new Error('blocked')).mockResolvedValueOnce(undefined);
    render(<AccountMenu />);
    await waitFor(() => expect(useSessionStore.getState().config).toBeTruthy());
    act(() => useSessionStore.getState().openPanel());
    expect(await screen.findByText(/Google sign-in didn’t load/)).toBeInTheDocument();
    expect(host()).toBeNull();

    act(() => useSessionStore.getState().closePanel());
    act(() => useSessionStore.getState().openPanel());
    await waitFor(() => expect(renderGoogleButton).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(host()).toHaveClass('ready'));
    expect(screen.queryByText(/Google sign-in didn’t load/)).toBeNull();
  });

  it('aborts the pending render when the dialog closes', async () => {
    renderGoogleButton.mockReturnValue(new Promise<void>(() => {}));
    render(<AccountMenu />);
    await waitFor(() => expect(useSessionStore.getState().config).toBeTruthy());
    act(() => useSessionStore.getState().openPanel());
    await waitFor(() => expect(renderGoogleButton).toHaveBeenCalledTimes(1));
    const signal = renderGoogleButton.mock.calls[0][4] as AbortSignal;
    expect(signal.aborted).toBe(false);
    act(() => useSessionStore.getState().closePanel());
    expect(signal.aborted).toBe(true);
  });
});
