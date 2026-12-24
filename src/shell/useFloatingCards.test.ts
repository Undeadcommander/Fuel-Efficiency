import { expect, it } from 'vitest';
import { stripIsFree } from './useFloatingCards';

const tall = { windowW: 1493, roomH: 1150, contentH: 1020, stripH: 240 };

it('centers the strip when the panel does not reach the bottom of the window', () => {
  expect(stripIsFree(tall, false, true)).toBe(true);
  expect(stripIsFree({ ...tall, contentH: 5000 }, false, true)).toBe(false);
});

it('stays centered when the panel grows, until another road is shown', () => {
  const grown = { ...tall, contentH: 5000 };
  expect(stripIsFree(grown, true, false)).toBe(true);
  expect(stripIsFree(grown, true, true)).toBe(false);
});

it('stays beside the panel in a small window and without a strip', () => {
  expect(stripIsFree({ ...tall, windowW: 960 }, true, false)).toBe(false);
  expect(stripIsFree({ ...tall, roomH: 700, contentH: 300 }, true, false)).toBe(false);
  expect(stripIsFree({ ...tall, stripH: 0 }, true, false)).toBe(false);
});
