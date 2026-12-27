// @vitest-environment jsdom
import L from 'leaflet';
import { afterEach, expect, it, vi } from 'vitest';
import { retryTile } from './retryTile';

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

it('asks again for a tile that failed, a few times, and not once it is gone', () => {
  vi.useFakeTimers();
  const img = document.createElement('img');
  img.src = 'http://x/5/1/2.png';
  document.body.append(img);
  const asked = vi.spyOn(img, 'src', 'set');
  const fail = () => retryTile({ tile: img } as unknown as L.TileErrorEvent);
  for (let i = 0; i < 9; i++) {
    fail();
    vi.advanceTimersByTime(20_000);
  }
  expect(asked).toHaveBeenCalledTimes(5);

  const gone = document.createElement('img');
  gone.src = 'http://x/5/1/3.png';
  const again = vi.spyOn(gone, 'src', 'set');
  retryTile({ tile: gone } as unknown as L.TileErrorEvent);
  vi.advanceTimersByTime(20_000);
  expect(again).not.toHaveBeenCalled();
});

it('covers a failed basemap tile with a coarser one until it loads or unloads', () => {
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.append(host);
  const layer = L.tileLayer('/t/{z}/{x}/{y}.png');
  const img = document.createElement('img');
  img.src = '/t/12/1010/1473.png';
  img.style.transform = 'translate3d(256px, 512px, 0px)';
  host.append(img);
  const coords = Object.assign(L.point(1010, 1473), { z: 12 }) as L.Coords;

  retryTile({ tile: img, coords, target: layer } as unknown as L.TileErrorEvent);
  const wrap = host.querySelector<HTMLElement>('.rm-tile-fallback')!;
  expect(wrap).not.toBeNull();
  const pic = wrap.querySelector('img')!;
  expect(pic.src).toContain('/t/11/505/736.png');
  expect(pic.style.left).toBe('0px');
  expect(pic.style.top).toBe('-256px');

  // If the parent fails too, step up one more zoom level; if all coarser levels fail, a later retry tries again.
  pic.onerror!(new Event('error'));
  expect(pic.src).toContain('/t/10/252/368.png');
  pic.onerror!(new Event('error'));
  expect(pic.src).toContain('/t/9/126/184.png');
  pic.onerror!(new Event('error'));
  expect(host.querySelector('.rm-tile-fallback')).toBeNull();
  retryTile({ tile: img, coords, target: layer } as unknown as L.TileErrorEvent);
  expect(host.querySelector('.rm-tile-fallback')).not.toBeNull();

  // Once the real tile loads, the fallback is removed after the fade.
  img.dispatchEvent(new Event('load'));
  vi.advanceTimersByTime(300);
  expect(host.querySelector('.rm-tile-fallback')).toBeNull();

  // Unloading the tile removes the fallback immediately.
  const img2 = document.createElement('img');
  img2.src = '/t/12/1010/1473.png';
  host.append(img2);
  retryTile({ tile: img2, coords, target: layer } as unknown as L.TileErrorEvent);
  expect(host.querySelector('.rm-tile-fallback')).not.toBeNull();
  layer.fire('tileunload', { tile: img2, coords });
  expect(host.querySelector('.rm-tile-fallback')).toBeNull();

  // Overlays (zIndex > 1) do not get a basemap fallback.
  const flow = L.tileLayer('/f/{z}/{x}/{y}.png', { zIndex: 5 });
  const img3 = document.createElement('img');
  img3.src = '/f/12/1010/1473.png';
  host.append(img3);
  retryTile({ tile: img3, coords, target: flow } as unknown as L.TileErrorEvent);
  expect(host.querySelector('.rm-tile-fallback')).toBeNull();

  // Nor does the soft map under it: its tiles are numbered two zooms out.
  const backing = L.tileLayer('/t/{z}/{x}/{y}.png', { zIndex: 0, zoomOffset: -2 });
  retryTile({ tile: img3, coords, target: backing } as unknown as L.TileErrorEvent);
  expect(host.querySelector('.rm-tile-fallback')).toBeNull();
});
