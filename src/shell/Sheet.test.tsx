// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SheetCard, sheetStop, useSheet } from './Sheet';

const sizes = { full: 770, peek: 70, half: 400 };
const ALL = ['peek', 'half', 'full'] as const;

it('stops at the nearest height, or at the next one when it is thrown', () => {
  expect(sheetStop(230, 0, sizes, ALL)).toBe('peek');
  expect(sheetStop(240, 0, sizes, ALL)).toBe('half');
  expect(sheetStop(580, 0, sizes, ALL)).toBe('half');
  expect(sheetStop(590, 0, sizes, ALL)).toBe('full');
  expect(sheetStop(90, 1, sizes, ALL)).toBe('half');
  expect(sheetStop(420, 1, sizes, ALL)).toBe('full');
  expect(sheetStop(770, 1, sizes, ALL)).toBe('full');
  expect(sheetStop(740, -1, sizes, ALL)).toBe('half');
  expect(sheetStop(390, -1, sizes, ALL)).toBe('peek');
  expect(sheetStop(90, 1, sizes, ['peek', 'full'])).toBe('full');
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
  vi.stubGlobal('matchMedia', () => ({ matches: true })); // reduced motion: it is there at once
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

it('comes back after a reload at the height it was at', () => {
  const box = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'last-screen' }));
  box.innerHTML = '<div class="sheet" data-sheet="full"></div>';
  render(<Screen />);
  box.remove();
  expect(height()).toBe('full');
  cleanup();
  render(<Screen />);
  expect(height()).toBe('half');
});

it('gives a field that is typed in the whole screen, and leaves the map where it was', () => {
  render(<Screen />);
  const covered = screen.getByRole('status').textContent;
  fireEvent.focusIn(screen.getByLabelText('Miles'));
  expect(height()).toBe('full');
  expect(screen.getByRole('status').textContent).toBe(covered);
});

it('can be lowered while a field still has the focus, which puts the keyboard away', () => {
  render(<Screen />);
  const field = screen.getByLabelText('Miles');
  act(() => field.focus()); // on iPhones a button that is tapped does not take the focus from it
  expect(height()).toBe('full');
  fireEvent.click(screen.getByRole('button', { name: 'Show more map' }));
  expect(height()).toBe('half');
  expect(field).not.toHaveFocus();
});

/** A finger from one height to another in 10 px steps, `ms` apart. Says whether the page took the first move from the browser. */
function swipe(on: Element, from: number, to: number, { ms = 16, x = 0 } = {}): boolean {
  let t = 0;
  const send = (type: string, y: number, cx = 100) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'timeStamp', { value: (t += ms) });
    Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: cx, clientY: y }] });
    act(() => void on.dispatchEvent(e));
    return e.defaultPrevented;
  };
  send('touchstart', from);
  const steps = Math.max(1, Math.round(Math.abs(to - from) / 10));
  let took = false;
  for (let i = 1; i <= steps; i++) {
    const now = send('touchmove', from + ((to - from) * i) / steps, 100 + (x * i) / steps);
    if (i === 1) took = now;
  }
  send('touchend', to);
  return took;
}
const sheet = () => document.querySelector<HTMLElement>('.sheet')!;

it('follows a finger on its content or its handle, taking the touch from the browser at the first move', () => {
  render(<Screen />);
  expect(swipe(screen.getByRole('heading'), 500, 300)).toBe(true);
  expect(height()).toBe('full');
  expect(swipe(screen.getByRole('button', { name: 'Show more map' }), 80, 380)).toBe(true);
  expect(height()).toBe('half');
  // Slowly and not far: back to where it was.
  swipe(screen.getByRole('heading'), 500, 470, { ms: 200 });
  expect(height()).toBe('half');
});

it('leaves its content to the browser once it is all the way up, except a pull down from the beginning', () => {
  render(<Screen />);
  swipe(screen.getByRole('heading'), 500, 200);
  expect(height()).toBe('full');
  expect(swipe(screen.getByRole('heading'), 500, 200)).toBe(false);
  sheet().scrollTop = 200;
  expect(swipe(screen.getByRole('heading'), 200, 500)).toBe(false);
  expect(height()).toBe('full');
  sheet().scrollTop = 0;
  expect(swipe(screen.getByRole('heading'), 200, 500)).toBe(true);
  expect(height()).toBe('half');
});

it('goes on from a list that is at its end, if the list lets go, and never from one that floats over it', () => {
  render(<Screen />);
  const add = (tag: string) => sheet().querySelector('.sheet-card')!.appendChild(document.createElement(tag));
  const list = add('div');
  list.style.overflowY = 'auto';
  Object.defineProperty(list, 'scrollHeight', { value: 2000 });
  swipe(screen.getByRole('heading'), 500, 200);
  list.style.overscrollBehaviorY = 'auto';
  list.scrollTop = 300;
  expect(swipe(list, 200, 500)).toBe(false);
  list.scrollTop = 0;
  list.style.overscrollBehaviorY = 'contain';
  expect(swipe(list, 200, 500)).toBe(false);
  expect(height()).toBe('full');
  list.style.overscrollBehaviorY = 'auto';
  expect(swipe(list, 200, 500)).toBe(true);
  expect(height()).toBe('half');
  const menu = add('ul');
  menu.setAttribute('popover', 'manual');
  expect(swipe(menu, 500, 200)).toBe(false);
  expect(height()).toBe('half');
});

it('does not take a sideways drag, or a tap that trembles', () => {
  render(<Screen />);
  expect(swipe(screen.getByRole('heading'), 500, 480, { x: 200 })).toBe(false);
  expect(swipe(screen.getByRole('heading'), 500, 498)).toBe(false);
  expect(height()).toBe('half');
});

it('comes to rest when what was under the finger is replaced', () => {
  render(<Screen />);
  const row = document.createElement('p');
  sheet().querySelector('.sheet-card')!.append(row);
  const send = (type: string, y: number, t: number) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'timeStamp', { value: t });
    Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 100, clientY: y }] });
    act(() => void row.dispatchEvent(e));
  };
  send('touchstart', 600, 0);
  send('touchmove', 500, 100);
  row.remove();
  send('touchmove', 350, 300);
  send('touchend', 350, 900);
  expect(height()).toBe('full');
  expect(sheet().style.height).toBe('700px');
});

it('starts where the last screen left it, and glides to its own height from there', () => {
  const { unmount } = render(<Screen />);
  swipe(screen.getByRole('heading'), 500, 200);
  expect(sheet().style.height).toBe('700px');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  unmount();
  render(<Screen />);
  expect(height()).toBe('half');
  expect(sheet().style.height).toBe('700px');
});

it('goes on behind the on-screen keyboard, with its content above it', () => {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  render(<Screen />);
  act(() => screen.getByLabelText('Miles').focus());
  viewport.height = 508;
  act(() => void viewport.dispatchEvent(new Event('resize')));
  expect(sheet().style.paddingBottom).toBe('336px');
  expect(sheet().style.height).toBe('700px'); // to the screen's edge: no map between it and the keyboard
  // Moved a little over the keyboard: it stays up, and the field keeps the focus.
  swipe(screen.getByRole('button', { name: 'Show more map' }), 100, 60, { ms: 100 });
  swipe(screen.getByRole('button', { name: 'Show more map' }), 80, 100, { ms: 100 });
  expect(height()).toBe('full');
  expect(screen.getByLabelText('Miles')).toHaveFocus();
  viewport.height = 844;
  act(() => void viewport.dispatchEvent(new Event('resize')));
  expect(sheet().style.paddingBottom).toBe('');
});

it('leaves the map alone while the keyboard is there, also when the page is resized for it', () => {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  render(<Screen />);
  const covered = screen.getByRole('status').textContent;
  act(() => screen.getByLabelText('Miles').focus());
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(822);
  vi.stubGlobal('innerHeight', 894);
  viewport.height = 508;
  act(() => void viewport.dispatchEvent(new Event('resize')));
  expect(screen.getByRole('status')).toHaveTextContent(covered!);
  // Still as high once the keyboard is gone: now the map gets to know.
  vi.useFakeTimers();
  act(() => screen.getByLabelText('Miles').blur());
  act(() => void vi.advanceTimersByTime(700));
  vi.useRealTimers();
  expect(screen.getByRole('status')).not.toHaveTextContent(covered!);
});

it('takes the top row too when a keyboard leaves next to no room', () => {
  vi.stubGlobal('innerHeight', 390);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(390);
  const viewport = Object.assign(new EventTarget(), { height: 390, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  render(<Screen />);
  act(() => screen.getByLabelText('Miles').focus());
  viewport.height = 180;
  act(() => void viewport.dispatchEvent(new Event('resize')));
  expect(sheet().style.height).toBe('390px'); // 180 of it above the keyboard
  expect(document.documentElement).toHaveAttribute('data-tight');
  viewport.height = 390;
  act(() => void viewport.dispatchEvent(new Event('resize')));
  expect(sheet().style.height).toBe('318px');
  expect(document.documentElement).not.toHaveAttribute('data-tight');
});

it('moves with the arrow keys on its handle', () => {
  render(<Screen />);
  const handle = screen.getByRole('button', { name: 'Show more map' });
  fireEvent.keyDown(handle, { key: 'ArrowUp' });
  expect(height()).toBe('full');
  fireEvent.keyDown(handle, { key: 'ArrowDown' });
  fireEvent.keyDown(handle, { key: 'ArrowDown' });
  expect(height()).toBe('peek');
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
  fireEvent.click(document.querySelector('.sheet-grab')!); // down
  expect(document.querySelector<HTMLElement>('.sheet')!.style.height).toBe('72px');
  rerender(<Pages picked />);
  await waitFor(() => expect(document.querySelector<HTMLElement>('.sheet')!.style.height).toBe('157px'));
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
