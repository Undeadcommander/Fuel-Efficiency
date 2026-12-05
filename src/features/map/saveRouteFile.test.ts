// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveRouteFile } from './saveRouteFile';

const nav = navigator as unknown as { share?: unknown; canShare?: unknown };
let clicked: HTMLAnchorElement[] = [];

function setTouch(coarse: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: coarse && q.includes('coarse'), media: q }));
}

beforeEach(() => {
  clicked = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this);
  });
  URL.createObjectURL = vi.fn(() => 'blob:route');
  URL.revokeObjectURL = vi.fn();
  setTouch(false);
});

afterEach(() => {
  delete nav.share;
  delete nav.canShare;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('saveRouteFile', () => {
  it('downloads the file where the browser cannot share files', async () => {
    expect(await saveRouteFile('<gpx/>', 'loop.gpx', 'application/gpx+xml', 'Loop')).toBe('downloaded');
    expect(clicked).toHaveLength(1);
    expect(clicked[0].download).toBe('loop.gpx');
    expect(clicked[0].href).toBe('blob:route');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('opens the share sheet on a phone that can share the file', async () => {
    setTouch(true);
    const share = vi.fn(async () => undefined);
    nav.share = share;
    nav.canShare = vi.fn(() => true);
    expect(await saveRouteFile('<gpx/>', 'loop.gpx', 'application/gpx+xml', 'Loop')).toBe('shared');
    const arg = (share.mock.calls[0] as unknown as [ShareData])[0];
    expect(arg.title).toBe('Loop');
    expect(arg.files?.[0].name).toBe('loop.gpx');
    expect(clicked).toHaveLength(0);
  });

  it('does nothing more when the user closes the share sheet', async () => {
    setTouch(true);
    nav.share = vi.fn(async () => {
      throw new DOMException('cancelled', 'AbortError');
    });
    nav.canShare = vi.fn(() => true);
    expect(await saveRouteFile('<gpx/>', 'loop.gpx', 'application/gpx+xml', 'Loop')).toBe('cancelled');
    expect(clicked).toHaveLength(0);
  });

  it('falls back to a download when sharing fails or the file type is refused, and on desktops', async () => {
    setTouch(true);
    nav.share = vi.fn(async () => {
      throw new DOMException('no activation', 'NotAllowedError');
    });
    nav.canShare = vi.fn(() => true);
    expect(await saveRouteFile('<gpx/>', 'a.gpx', 'application/gpx+xml', 'A')).toBe('downloaded');

    nav.canShare = vi.fn(() => false);
    expect(await saveRouteFile('<gpx/>', 'b.gpx', 'application/gpx+xml', 'B')).toBe('downloaded');

    setTouch(false);
    nav.canShare = vi.fn(() => true);
    expect(await saveRouteFile('<gpx/>', 'c.gpx', 'application/gpx+xml', 'C')).toBe('downloaded');
    expect(clicked.map((a) => a.download)).toEqual(['a.gpx', 'b.gpx', 'c.gpx']);
  });
});
