// @vitest-environment jsdom
import L from 'leaflet';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cutDissolve, dissolveTo } from './dissolve';

let map: L.Map;
const picked = vi.fn();
const touch = (on: Element, type: string, detail = 1) => on.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail, clientX: 50, clientY: 50 }));
const picture = () => map.getContainer().querySelector<HTMLElement>('.rm-dissolve');

beforeEach(() => {
  const box = document.createElement('div');
  document.body.append(box);
  map = L.map(box, { center: [39, -75], zoom: 9 });
  map.on('click', picked);
});
afterEach(() => {
  map.remove();
  document.body.innerHTML = '';
  picked.mockClear();
});

it('goes there at once, under a picture of where it was', () => {
  dissolveTo(map, L.latLng(40, -76), 12);
  expect(map.getZoom()).toBe(12);
  expect(picture()).toHaveAttribute('aria-hidden', 'true');
  dissolveTo(map, L.latLng(41, -77), 5);
  expect(map.getContainer().querySelectorAll('.rm-dissolve')).toHaveLength(1);
});

it('takes the touch itself while it shows, picks nothing with it, and works again with the next', async () => {
  const pin = L.marker([40, -76], { draggable: true }).addTo(map);
  const pressed = vi.fn();
  pin.on('mousedown', pressed);
  dissolveTo(map, L.latLng(40, -76), 12);
  const old = picture()!;
  touch(old, 'pointerdown');
  expect(old).toBeInTheDocument(); // unseen, until the finger is gone
  expect(old.style.opacity).toBe('0');
  touch(old, 'mousedown');
  touch(old, 'pointerup');
  expect(old).toBeInTheDocument(); // Safari's `touchend` is still to come
  await vi.waitFor(() => expect(picture()).toBeNull());
  const box = map.getContainer();
  touch(box, 'click');
  expect(picked).not.toHaveBeenCalled();
  expect(pressed).not.toHaveBeenCalled();
  touch(box, 'pointerdown');
  touch(box, 'click');
  expect(picked).toHaveBeenCalledTimes(1);
});

it('does not hold back the tap after a drag that uncovered the map, or one that is on the new view', () => {
  const box = map.getContainer();
  dissolveTo(map, L.latLng(40, -76), 12);
  touch(picture()!, 'pointerdown'); // dragged: no click
  touch(box, 'pointerup');
  touch(box, 'pointerdown');
  touch(box, 'click');
  expect(picked).toHaveBeenCalledTimes(1);
  dissolveTo(map, L.latLng(39, -75), 9);
  touch(box, 'pointerdown'); // past the picture, nearly gone
  expect(picture()).toBeNull();
  touch(box, 'click');
  expect(picked).toHaveBeenCalledTimes(2);
});

it('is cut short by another move, but not from under a finger, whose touch would be lost', async () => {
  dissolveTo(map, L.latLng(40, -76), 12);
  cutDissolve();
  expect(picture()).toBeNull();
  dissolveTo(map, L.latLng(39, -75), 9);
  const old = picture()!;
  touch(old, 'pointerdown');
  cutDissolve();
  dissolveTo(map, L.latLng(41, -77), 5);
  expect(old).toBeInTheDocument();
  touch(old, 'pointerup');
  await vi.waitFor(() => expect(old).not.toBeInTheDocument());
});

it('leaves nothing behind when the map goes', () => {
  dissolveTo(map, L.latLng(40, -76), 12);
  const box = map.getContainer();
  map.remove();
  expect(box.querySelector('.rm-dissolve')).toBeNull();
  map = L.map(document.body.appendChild(document.createElement('div')));
});

it('zooms on when it is clicked on the way, and stops there when it is dragged', async () => {
  dissolveTo(map, L.latLng(40, -76), 14, L.point(10, 10));
  const old = picture()!;
  const zoomed = vi.fn();
  map.on('dblclick', zoomed);
  touch(old, 'pointerdown');
  touch(old, 'pointerup');
  touch(old, 'click');
  touch(old, 'dblclick', 2);
  expect(old.style.opacity).toBe('');
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: 90, clientY: 50 })); // only the mouse, nothing pressed
  expect(map.getZoom()).toBe(14); // still where it is going
  expect(picked).not.toHaveBeenCalled();
  expect(zoomed).not.toHaveBeenCalled();
  touch(old, 'pointerdown');
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: 90, clientY: 50 }));
  expect(old.style.opacity).toBe('0');
  expect(map.getZoom()).toBeLessThan(11);
});

it('stops at the second finger, before the map notes where a pinch begins, and goes with the last one', async () => {
  dissolveTo(map, L.latLng(40, -76), 14, L.point(10, 10));
  const old = picture()!;
  const finger = (type: string, id: number) => old.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: 50, clientY: 50 }), { pointerId: id }));
  let seen = 0;
  old.addEventListener('pointerdown', () => (seen = map.getZoom()));
  finger('pointerdown', 1);
  expect(seen).toBe(14);
  finger('pointerdown', 2);
  expect(seen).toBeLessThan(11);
  finger('pointerup', 1);
  await new Promise((r) => setTimeout(r, 100));
  expect(old).toBeInTheDocument();
  finger('pointerup', 2);
  await vi.waitFor(() => expect(old).not.toBeInTheDocument());
});

it('ignores Escape, Shift, and modified arrows during travel, and cuts on a plain arrow key', () => {
  dissolveTo(map, L.latLng(40, -76), 14, L.point(10, 10));
  const box = map.getContainer();
  for (const init of [{ key: 'Escape' }, { key: 'Shift' }, { key: 'ArrowRight', ctrlKey: true }]) {
    box.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
    expect(picture()).not.toBeNull();
  }
  box.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  expect(picture()).toBeNull();
});
