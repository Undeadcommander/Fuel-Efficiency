// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ScrollThumb } from './ScrollThumb';

let resized: () => void;
let height = 1000;

beforeEach(() => {
  height = 1000;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        resized = cb;
      }
      observe() {
        resized(); // a real one reports what it starts to watch
      }
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(428);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = () => {
  const { container } = render(
    <div>
      <ScrollThumb />
      <p>Long</p>
    </div>,
  );
  const card = container.firstElementChild as HTMLElement;
  return { card, rail: card.querySelector<HTMLElement>('.scroll-rail')!, thumb: card.querySelector<HTMLElement>('.scroll-thumb')! };
};

it('is there only while the card has more to show', () => {
  const { rail } = show();
  expect(rail.hidden).toBe(false);
  height = 428;
  act(() => resized());
  expect(rail.hidden).toBe(true);
  height = 438; // its rows are still sliding in
  act(() => resized());
  expect(rail.hidden).toBe(true);
});

it('follows the card and scrolls it when dragged', () => {
  const { card, thumb } = show();
  // 400 px of track; the thumb takes 428/1000 of it and has the rest to move in.
  expect(parseFloat(thumb.style.height)).toBeCloseTo(171.2);
  card.scrollTop = 572;
  fireEvent.scroll(card);
  expect(thumb.style.transform).toBe('translateY(242.8px)');
  card.scrollTop = 0;
  fireEvent.pointerDown(thumb, { button: 0, clientY: 100 });
  fireEvent.pointerMove(thumb, { clientY: 214.4 });
  expect(card.scrollTop).toBeCloseTo(286);
  fireEvent.pointerUp(thumb);
  fireEvent.pointerMove(thumb, { clientY: 300 });
  expect(card.scrollTop).toBeCloseTo(286);
});
