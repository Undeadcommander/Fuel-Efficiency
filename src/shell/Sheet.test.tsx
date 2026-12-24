// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SheetCard, sheetAt, sheetTop, useSheet, type SheetAt } from './Sheet';

const sizes = { port: 770, peek: 70, half: 400 };

it('scrolls to each height and reads it back', () => {
  for (const at of ['peek', 'half', 'full'] as SheetAt[]) expect(sheetAt(sheetTop(at, sizes), sizes)).toBe(at);
  expect(sheetTop('peek', sizes)).toBe(0);
  expect(sheetTop('half', sizes)).toBe(330);
  expect(sheetTop('full', sizes)).toBe(700);
});

it('goes to the nearest height, and stays full while its content scrolls', () => {
  expect(sheetAt(150, sizes)).toBe('peek');
  expect(sheetAt(180, sizes)).toBe('half');
  expect(sheetAt(510, sizes)).toBe('half');
  expect(sheetAt(520, sizes)).toBe('full');
  expect(sheetAt(4000, sizes)).toBe('full');
});

function Screen({ on = true }: { on?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const sheet = useSheet(ref, on);
  return (
    <>
      <div className="sheet" ref={ref}>
        <SheetCard sheet={sheet}>
          <h1 data-peek>2 h to Brooklyn</h1>
          <button type="button">Open in Maps</button>
          <input aria-label="Miles" />
          {createPortal(<p>Text of a dialog</p>, document.body)}
        </SheetCard>
      </div>
      <output>{JSON.stringify(sheet.covered ?? null)}</output>
    </>
  );
}
const height = () => document.querySelector<HTMLElement>('.sheet')!.dataset.sheet;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('innerHeight', 844);
  // jsdom lays nothing out: a scroller as high as a phone's screen below the top row.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(772);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('is lowered and raised with its handle or a tap on its title', () => {
  render(<Screen />);
  expect(height()).toBe('half');
  fireEvent.click(screen.getByRole('button', { name: 'Show more map' }));
  expect(height()).toBe('peek');
  expect(screen.getByRole('button', { name: 'Show details' })).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(screen.getByRole('button', { name: 'Open in Maps' })); // its own job, not the sheet's
  expect(height()).toBe('peek');
  fireEvent.click(screen.getByText('Text of a dialog')); // opened from the card, but not on it
  expect(height()).toBe('peek');
  fireEvent.click(screen.getByRole('heading'));
  expect(height()).toBe('half');
});

it('gives a field that is typed in the whole screen, and leaves the map where it was', () => {
  render(<Screen />);
  const covered = screen.getByRole('status').textContent;
  fireEvent.focusIn(screen.getByLabelText('Miles'));
  expect(height()).toBe('full');
  expect(screen.getByRole('status').textContent).toBe(covered);
});

it('can be lowered while a field still has the focus', () => {
  vi.useFakeTimers();
  try {
    render(<Screen />);
    const field = screen.getByLabelText('Miles');
    act(() => field.focus()); // on iPhones a button that is tapped does not take the focus from it
    expect(height()).toBe('full');
    fireEvent.click(screen.getByRole('button', { name: 'Show more map' }));
    const sheet = document.querySelector<HTMLElement>('.sheet')!;
    sheet.scrollTop = sheetTop('half', { port: 772, peek: 72, half: 401 });
    fireEvent.scroll(sheet);
    act(() => void vi.advanceTimersByTime(200));
    expect(height()).toBe('half');
  } finally {
    vi.useRealTimers();
  }
});

it('shows the title of another page in it at the lowest height, even when that page is no taller', async () => {
  const bottoms: Record<string, number> = { Drives: 58, 'MD-7 loop': 143 };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { top: 0, bottom: bottoms[this.textContent ?? ''] ?? 772 } as DOMRect;
  });
  function Pages({ picked }: { picked: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    const sheet = useSheet(ref, true);
    return (
      <div className="sheet" ref={ref}>
        <SheetCard sheet={sheet}>{picked ? <p key="b"><b className="ws-title">MD-7 loop</b></p> : <h1 key="a" className="ws-title">Drives</h1>}</SheetCard>
      </div>
    );
  }
  const { rerender } = render(<Pages picked={false} />);
  const peek = () => document.querySelector<HTMLElement>('.sheet')!.style.getPropertyValue('--sheet-peek');
  expect(peek()).toBe('72px');
  rerender(<Pages picked />);
  await waitFor(() => expect(peek()).toBe('157px'));
});

it('has no middle height on a phone on its side', () => {
  vi.stubGlobal('innerHeight', 500);
  render(<Screen />);
  expect(height()).toBe('full');
  fireEvent.click(screen.getByRole('button', { name: 'Show more map' }));
  expect(height()).toBe('peek');
  fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
  expect(height()).toBe('full');
});

it('is an ordinary card on a desktop', () => {
  render(<Screen on={false} />);
  expect(screen.queryByRole('button', { name: 'Show more map' })).toBeNull();
  expect(height()).toBeUndefined();
  expect(screen.getByRole('status')).toHaveTextContent('null');
});
