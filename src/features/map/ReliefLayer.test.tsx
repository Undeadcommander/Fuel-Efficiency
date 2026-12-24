// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import L from 'leaflet';
import { MapContainer } from 'react-leaflet';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReliefMessage } from './relief.worker';
import { ReliefLayer } from './ReliefLayer';

// jsdom reports no 3D transforms, and Leaflet then rounds every zoom; the real map settles on fractions.
(L.Browser as { any3d: boolean }).any3d = true;

let map: L.Map;
/** Tiles asked of the worker, and those stopped again. */
const asked: number[] = [];
const stopped: number[] = [];
const urls: string[] = [];

beforeEach(() => {
  asked.length = stopped.length = urls.length = 0;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  // Never answers: these tests are about which tiles are asked for and dropped.
  vi.stubGlobal(
    'Worker',
    class {
      postMessage({ id, ask }: ReliefMessage) {
        (ask ? asked : stopped).push(id);
        if (ask) urls.push(ask.url);
      }
      terminate() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (zoom: number) =>
  render(
    <MapContainer ref={(m) => void (m && (map = m))} center={[37.1, -122]} zoom={zoom} minZoom={2} maxZoom={19} zoomSnap={0} zoomAnimation={false} fadeAnimation={false}>
      <ReliefLayer dark={false} />
    </MapContainer>,
  );
const live = () => asked.filter((id) => !stopped.includes(id)).length;

describe('ReliefLayer', () => {
  it.each([2.6, 3, 11.4, 16, 16.4])('keeps the tiles it asked for at zoom %s', (zoom) => {
    show(zoom);
    act(() => void map.panBy([5, 5], { animate: false }));
    expect(map.getZoom()).toBe(zoom);
    expect(asked.length).toBeGreaterThan(0);
    expect(live()).toBe(asked.length);
    // The worker is in another folder: a relative address would miss.
    expect(urls.every((u) => /^https?:\/\/[^/]+\/api\/tiles\/terrain\//.test(u))).toBe(true);
  });

  it.each([2.4, 16.6, 18])('asks for nothing at zoom %s', (zoom) => {
    show(zoom);
    act(() => void map.panBy([5, 5], { animate: false }));
    expect(asked).toHaveLength(0);
  });

  it('asks for nothing on a very slow connection', () => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { connection: { effectiveType: '2g' } }));
    show(11);
    expect(asked).toHaveLength(0);
  });

  it('stops its downloads when the map closes', () => {
    const { unmount } = show(11);
    expect(live()).toBeGreaterThan(0);
    unmount();
    expect(live()).toBe(0);
  });
});
