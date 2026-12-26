// @vitest-environment jsdom
import L from 'leaflet';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { guardGlide, motionLoaded, unguard } from './motion';

let map: L.Map;
const picked = vi.fn();
const fire = (type: string, x = 50) => map.getContainer().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: 50 }));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  await motionLoaded;
  map = L.map(document.body.appendChild(document.createElement('div')), { center: [39, -75], zoom: 9 });
  map.on('click', picked);
});
afterEach(() => {
  map.remove();
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

const click = () => ['pointerdown', 'pointerup', 'click'].forEach((type) => fire(type));

it('picks nothing with clicks on the way, nor zooms with a double one', () => {
  const zoomed = vi.fn();
  map.on('dblclick', zoomed);
  guardGlide(map, 1000);
  click();
  click();
  fire('dblclick');
  expect(picked).not.toHaveBeenCalled();
  expect(zoomed).not.toHaveBeenCalled();
});

it('lets clicks count again after a drag, and when the point is taken away', () => {
  guardGlide(map, 1000);
  fire('pointerdown');
  fire('pointermove', 90);
  fire('pointerup', 90);
  click();
  expect(picked).toHaveBeenCalledTimes(1);
  guardGlide(map, 1000);
  unguard();
  click();
  expect(picked).toHaveBeenCalledTimes(2);
});

it('leaves a click alone once it has arrived', async () => {
  guardGlide(map, 20);
  await wait(40);
  for (const type of ['pointerdown', 'pointerup', 'click']) fire(type);
  expect(picked).toHaveBeenCalledTimes(1);
});

it('lets clicks count again after the wheel or a map key, not Escape, Shift, or Ctrl+Arrow', () => {
  guardGlide(map, 1000);
  for (const init of [{ key: 'Escape' }, { key: 'Shift' }, { key: 'ArrowRight', ctrlKey: true }]) {
    map.getContainer().dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
    click();
  }
  expect(picked).not.toHaveBeenCalled();

  for (const ev of [
    new MouseEvent('wheel', { bubbles: true, cancelable: true }),
    new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    new MouseEvent('pointercancel', { bubbles: true, cancelable: true }),
  ]) {
    guardGlide(map, 1000);
    map.getContainer().dispatchEvent(ev);
    click();
  }
  expect(picked).toHaveBeenCalledTimes(3);
});
