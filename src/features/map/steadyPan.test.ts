// @vitest-environment jsdom
import L from 'leaflet';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { panSteadily, toScreenPixels } from './steadyPan';

// Leaflet keeps the frame functions it finds when it loads: these go by the test's clock.
vi.hoisted(() => {
  window.requestAnimationFrame = (then) => setTimeout(() => then(Date.now()), 16) as unknown as number;
  window.cancelAnimationFrame = (id) => clearTimeout(id);
});

type Inner = L.Map & { _getMapPanePos: () => L.Point };

let map: Inner;
let box: HTMLElement;

const mouse = (type: string, x: number, y: number, on: EventTarget = box) =>
  on.dispatchEvent(Object.defineProperty(new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true }), 'which', { value: 1 })); // jsdom has none

/** On a whole pixel of the screen. */
const whole = (n: number) => Math.abs(n * window.devicePixelRatio - Math.round(n * window.devicePixelRatio)) < 1e-6;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  box = document.createElement('div');
  Object.defineProperties(box, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  document.body.append(box);
  map = L.map(box, { center: [40, -75], zoom: 9.28, zoomSnap: 0, worldCopyJump: true, fadeAnimation: false }) as Inner;
});
afterEach(() => {
  map.remove();
  box.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each([1, 1.25, 1.5, 2])('on a screen scaled %f times', (ratio) => {
  beforeEach(() => vi.stubGlobal('devicePixelRatio', ratio));

  it('keeps every frame of a drag and of the glide after it on whole pixels', () => {
    const seen: L.Point[] = [];
    map.on('move', () => seen.push(map._getMapPanePos()));
    mouse('mousedown', 400, 300, map.getPane('mapPane')!);
    for (let i = 1; i <= 8; i++) {
      vi.advanceTimersByTime(8);
      mouse('mousemove', 400 - i * 13, 300 - i * 7);
    }
    const dragged = seen.length;
    expect(dragged).toBeGreaterThan(5);
    const letGo = map._getMapPanePos();
    expect(Math.abs(letGo.x + 104)).toBeLessThan(1); // it follows the pointer
    mouse('mouseup', 296, 244);
    vi.advanceTimersByTime(3000);
    expect(seen.length - dragged).toBeGreaterThan(10);
    expect(map._getMapPanePos().x).toBeLessThan(letGo.x - 50);
    expect(seen.filter((p) => !whole(p.x) || !whole(p.y))).toEqual([]);
  });

  it('ends a pan on the whole pixel nearest to where it was sent, and says so once', () => {
    const ended = vi.fn();
    map.on('moveend', ended);
    map.panBy([101, 33], { animate: true });
    vi.advanceTimersByTime(1000);
    expect(map._getMapPanePos().distanceTo([-101, -33])).toBeLessThan(1 / ratio);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('puts a dragged pin down exactly where the pointer left it', () => {
    const start = L.point(301, 313);
    const pin = L.marker(map.containerPointToLatLng(start), { draggable: true, icon: L.divIcon() }).addTo(map);
    const before = map.latLngToLayerPoint(pin.getLatLng());
    mouse('mousedown', 301, 313, pin.getElement()!);
    mouse('mousemove', 311, 320);
    mouse('mousemove', 321, 333);
    mouse('mouseup', 321, 333);
    const want = map.layerPointToLatLng(before.round().add([20, 20])); // Leaflet draws a pin on a whole CSS pixel
    expect(pin.getLatLng().distanceTo(want)).toBeLessThan(0.01);
  });
});

it('gets back on whole pixels when the scale of the screen changes on the way, and still arrives', () => {
  vi.stubGlobal('devicePixelRatio', 1.25);
  let gone = L.point(0, 0);
  for (let i = 1; i <= 20; i++) {
    if (i === 10) vi.stubGlobal('devicePixelRatio', 1.5);
    gone = gone.add(panSteadily(map, L.point(i * 5.37, i * -2.71).subtract(gone)));
    const at = map._getMapPanePos();
    expect([whole(at.x), whole(at.y)]).toEqual([true, true]);
  }
  expect(map._getMapPanePos().distanceTo([-107.4, 54.2])).toBeLessThan(0.5);
});

it('rounds to the pixels of the screen, not of the page', () => {
  vi.stubGlobal('devicePixelRatio', 1.5);
  expect(toScreenPixels(L.point(1, -0.3))).toMatchObject({ x: 4 / 3, y: -0 });
});
