// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExportStopsResponseBody } from '../../shared/api';
import { SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { GPX_MIME, gpxFileName } from '../../shared/gpxExport';
import { appleMapsUrl, googleMapsUrl, mapsLinksFor } from '../../shared/mapLinks';
import { parseGpx } from '../route/gpx';
import { __resetExportStopsCache } from './exportStopsApi';
import { OpenInMaps } from './OpenInMaps';
import * as saveModule from './saveRouteFile';

// Default: the checking service is unreachable, so the sync links stay (individual tests override).
beforeEach(() => {
  __resetExportStopsCache();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const route = SAMPLE_TWISTY_DRIVE.route;
const name = SAMPLE_TWISTY_DRIVE.name;

describe('OpenInMaps', () => {
  it('renders Google and Apple Maps links that open safely in a new tab', () => {
    const links = mapsLinksFor(route)!;
    render(<OpenInMaps route={route} name={name} />);
    const g = screen.getByRole('link', { name: `Open ${name} in Google Maps (opens in a new tab)` });
    const a = screen.getByRole('link', { name: `Open ${name} in Apple Maps (opens in a new tab)` });
    expect(g).toHaveAttribute('href', links.google);
    expect(a).toHaveAttribute('href', links.apple);
    expect(links.google.startsWith('https://www.google.com/maps/dir/?api=1')).toBe(true);
    expect(links.apple.startsWith('https://maps.apple.com/directions?')).toBe(true);
    for (const l of [g, a]) {
      expect(l).toHaveAttribute('target', '_blank');
      expect(l.getAttribute('rel')).toContain('noopener');
    }
  });

  it('explains how many stops the link follows', () => {
    const links = mapsLinksFor(route)!;
    render(<OpenInMaps route={route} name={name} size="sm" />);
    if (links.stops > 0) expect(screen.getByText(new RegExp(`through ${links.stops} stops?`))).toBeInTheDocument();
    expect(screen.getByText(/Apple Maps needs iOS 18\.4/)).toBeInTheDocument();
    expect(screen.getByText(/exact roads, open the GPX file/)).toBeInTheDocument();
  });

  it('saves the route as a GPX file and says so', async () => {
    const save = vi.spyOn(saveModule, 'saveRouteFile').mockResolvedValue('downloaded');
    render(<OpenInMaps route={route} name={name} />);
    fireEvent.click(screen.getByRole('button', { name: `Save ${name} as a GPX file` }));
    expect(await screen.findByRole('status')).toHaveTextContent(`Saved ${gpxFileName(name)}.`);
    const [xml, fileName, mime, title] = save.mock.calls[0];
    expect(parseGpx(xml).points).toHaveLength(route.points.length);
    expect(fileName).toBe(gpxFileName(name));
    expect(mime).toBe(GPX_MIME);
    expect(title).toBe(name);
  });

  it('stays quiet when the share sheet was used and reports a failure', async () => {
    const save = vi.spyOn(saveModule, 'saveRouteFile').mockResolvedValueOnce('shared');
    render(<OpenInMaps route={route} name={name} />);
    const button = screen.getByRole('button', { name: `Save ${name} as a GPX file` });
    fireEvent.click(button);
    await waitFor(() => expect(button).not.toBeDisabled());
    expect(screen.getByRole('status')).toHaveTextContent('');
    save.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(button);
    expect(await screen.findByText('Could not create the GPX file.')).toBeInTheDocument();
  });

  it('renders nothing for a route with fewer than two points', () => {
    const { container } = render(<OpenInMaps route={{ points: [route.points[0]], maneuvers: [], lengthM: 0 }} name={name} />);
    expect(container).toBeEmptyDOMElement();
  });

  describe('router-checked stops', () => {
    const checked = (over: Partial<ExportStopsResponseBody> = {}): ExportStopsResponseBody => ({
      origin: { lat: route.points[0].lat, lng: route.points[0].lng },
      destination: { lat: route.points[route.points.length - 1].lat, lng: route.points[route.points.length - 1].lng },
      waypoints: [
        { lat: 35.1, lng: -84.1 },
        { lat: 35.2, lng: -84.2 },
        { lat: 35.3, lng: -84.3 },
        { lat: 35.4, lng: -84.4 },
        { lat: 35.5, lng: -84.5 },
      ],
      verified: true,
      offRouteM: 0,
      checks: 2,
      ...over,
    });
    const respond = (body: ExportStopsResponseBody) =>
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body }));
    const googleLink = () => screen.getByRole('link', { name: `Open ${name} in Google Maps (opens in a new tab)` });
    const appleLink = () => screen.getByRole('link', { name: `Open ${name} in Apple Maps (opens in a new tab)` });

    it('starts with the unchecked links and a checking note, then switches to the checked stops', async () => {
      const body = checked();
      let release!: () => void;
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise((resolve) => {
              release = () => resolve({ ok: true, status: 200, json: async () => body });
            }),
        ),
      );
      const base = mapsLinksFor(route)!;
      render(<OpenInMaps route={route} name={name} />);
      expect(googleLink()).toHaveAttribute('href', base.google);
      expect(screen.getByText(/Checking the stops against Maps routing…/)).toBeInTheDocument();
      await waitFor(() => expect(release).toBeTypeOf('function'));
      release();
      await waitFor(() => expect(googleLink()).toHaveAttribute('href', googleMapsUrl(body)));
      expect(appleLink()).toHaveAttribute('href', appleMapsUrl(body));
      expect(screen.queryByText(/Checking the stops/)).not.toBeInTheDocument();
      expect(screen.getByText(/should follow this route through 5 stops \(checked against a routing engine\)/)).toBeInTheDocument();
      expect(screen.getByText(/Apple Maps needs iOS 18\.4/)).toBeInTheDocument();
    });

    it('says how much of the route the maps may skip when the check could not confirm it', async () => {
      respond(checked({ verified: false, offRouteM: 1609.344, waypoints: [{ lat: 35.1, lng: -84.1 }] }));
      render(<OpenInMaps route={route} name={name} />);
      expect(await screen.findByText(/through 1 stop but may skip about 1\.0 mi of it/)).toBeInTheDocument();
    });

    it('keeps the stop count wording when unverified with nothing measured', async () => {
      respond(checked({ verified: false, offRouteM: 0, checks: 0 }));
      render(<OpenInMaps route={route} name={name} />);
      expect(await screen.findByText(/through 5 stops but may take slightly different roads/)).toBeInTheDocument();
    });

    it('keeps the fallback links and text when the check fails', async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
      vi.stubGlobal('fetch', fetchMock);
      const base = mapsLinksFor(route)!;
      render(<OpenInMaps route={route} name={name} />);
      await waitFor(() => expect(screen.queryByText(/Checking the stops/)).not.toBeInTheDocument());
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(googleLink()).toHaveAttribute('href', base.google);
      expect(appleLink()).toHaveAttribute('href', base.apple);
      if (base.stops > 0) expect(screen.getByText(new RegExp(`through ${base.stops} stops? but may take slightly different roads`))).toBeInTheDocument();
    });

    it('announces the change politely', () => {
      render(<OpenInMaps route={route} name={name} />);
      expect(screen.getByText(/Apple Maps needs iOS 18\.4/)).toHaveAttribute('aria-live', 'polite');
    });

    it('aborts the check on unmount, and does not refetch for the same route object', async () => {
      let signal: AbortSignal | null | undefined;
      const fetchMock = vi.fn((_u: unknown, init?: RequestInit) => {
        signal = init?.signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      const { unmount } = render(<OpenInMaps route={route} name={name} />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(signal?.aborted).toBe(false);
      unmount();
      expect(signal?.aborted).toBe(true);

      // A cached route is not fetched again on remount.
      respond(checked());
      const again = render(<OpenInMaps route={route} name={name} />);
      await waitFor(() => expect(googleLink()).toHaveAttribute('href', googleMapsUrl(checked())));
      again.unmount();
      const fetchAfter = vi.fn();
      vi.stubGlobal('fetch', fetchAfter);
      render(<OpenInMaps route={route} name={name} />);
      await waitFor(() => expect(googleLink()).toHaveAttribute('href', googleMapsUrl(checked())));
      expect(fetchAfter).not.toHaveBeenCalled();
    });
  });
});
