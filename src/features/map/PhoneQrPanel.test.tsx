// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { encode } from 'uqr';
import { PhoneQrPanel } from './PhoneQrPanel';

vi.mock('uqr', async (importOriginal) => {
  const mod = await importOriginal<typeof import('uqr')>();
  return { ...mod, encode: vi.fn(mod.encode) };
});

const props = {
  googleUrl: 'https://www.google.com/maps/dir/?api=1&destination=1,2',
  appleUrl: 'https://maps.apple.com/?daddr=1,2&dirflg=d',
  routeName: 'Test route',
};

function setClipboard(writeText: (t: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
}

afterEach(cleanup);

describe('PhoneQrPanel', () => {
  it('encodes the QR code only once the panel is opened (every drive card mounts one)', () => {
    vi.mocked(encode).mockClear();
    render(<PhoneQrPanel {...props} />);
    expect(encode).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send to phone' }));
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it('renders collapsed', () => {
    render(<PhoneQrPanel {...props} />);
    const trigger = screen.getByRole('button', { name: 'Send to phone' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('opens, calls onOpen and renders a QR path', () => {
    const onOpen = vi.fn();
    render(<PhoneQrPanel {...props} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send to phone' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    const svg = screen.getByRole('img');
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.getAttribute('aria-label')).toContain('Google Maps');
    expect(svg.querySelector('path')?.getAttribute('d')).toMatch(/^M/);
  });

  it('switches to Apple Maps', () => {
    render(<PhoneQrPanel {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send to phone' }));
    const googleD = screen.getByRole('img').querySelector('path')?.getAttribute('d');
    fireEvent.click(screen.getByRole('button', { name: 'Apple Maps' }));
    expect(screen.getByRole('button', { name: 'Apple Maps' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Google Maps' }).getAttribute('aria-pressed')).toBe('false');
    const svg = screen.getByRole('img');
    expect(svg.getAttribute('aria-label')).toContain('Apple Maps');
    expect(svg.querySelector('path')?.getAttribute('d')).not.toBe(googleD);
  });

  it('copies the link and announces result', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    render(<PhoneQrPanel {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send to phone' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apple Maps' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith(props.appleUrl);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Link copied.'));
  });

  it('announces copy failure', async () => {
    setClipboard(vi.fn().mockRejectedValue(new Error('denied')));
    render(<PhoneQrPanel {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send to phone' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Could not copy link.'));
  });

  it('closes on Escape from panel or trigger and restores focus', () => {
    render(<PhoneQrPanel {...props} />);
    const trigger = screen.getByRole('button', { name: 'Send to phone' });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Google Maps' }), { key: 'Escape' });
    expect(screen.queryByRole('group')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.queryByRole('group')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('announces copy failure when clipboard API is missing', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    render(<PhoneQrPanel {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send to phone' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Could not copy link.'));
  });

  it('shows a fallback message when QR encoding fails', () => {
    render(<PhoneQrPanel {...props} googleUrl={`https://example.com/?x=${'a'.repeat(5_000)}`} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send to phone' }));
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText(/Could not create a QR code/)).toBeInTheDocument();
  });

  it('closes via Close button and restores focus', () => {
    render(<PhoneQrPanel {...props} />);
    const trigger = screen.getByRole('button', { name: 'Send to phone' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Close QR code' }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
