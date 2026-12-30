// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, it } from 'vitest';
import { BarDropdown } from './BarDropdown';

afterEach(cleanup);

/** The bar is not the dropdown's own, as in TopBar.tsx. */
function bar() {
  const wrap = document.createElement('div');
  wrap.innerHTML = '<div class="tb-summary"><button>Car</button></div><div></div>';
  document.body.append(wrap);
  const trigger = wrap.querySelector('button')!;
  const view = (open?: string) => (
    <BarDropdown open={open} id="p" wrap={{ current: wrap }} trigger={{ current: trigger }} handle={createRef()}>
      {(part) => <p>{part}</p>}
    </BarDropdown>
  );
  return { wrap, trigger, view, container: wrap.lastElementChild as HTMLElement };
}

it('leaves nothing on the bar when it goes away while open', () => {
  const { wrap, trigger, view, container } = bar();
  const { unmount } = render(view('car'), { container });
  expect(trigger.dataset.tab).toBe('');
  const corners = ['--bar-l', '--bar-r', '--card-l', '--card-r'];
  for (const name of corners) wrap.style.setProperty(name, '0');
  wrap.dataset.moving = ''; // jsdom has no animations to set it
  unmount();
  expect(trigger.dataset.tab).toBeUndefined();
  expect(wrap.dataset.moving).toBeUndefined();
  expect(corners.map((name) => wrap.style.getPropertyValue(name)).join('')).toBe('');
});

it('stays where it is when the bar leaves its button out', () => {
  const { trigger, view, container } = bar();
  let width = 80;
  Object.defineProperty(trigger, 'offsetWidth', { get: () => width });
  Object.defineProperty(trigger, 'offsetLeft', { get: () => (width ? 200 : 0) });
  render(view('mix'), { container });
  const card = container.querySelector<HTMLElement>('.tb-popover')!;
  const { left, minWidth } = card.style;
  expect(left).toBe('178px');
  width = 0;
  window.dispatchEvent(new Event('resize'));
  expect(card.style.left).toBe(left);
  expect(card.style.minWidth).toBe(minWidth);
});
