// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { GPX_MIME, gpxFileName } from '../../shared/gpxExport';
import { mapsLinksFor } from '../../shared/mapLinks';
import { parseGpx } from '../route/gpx';
import { OpenInMaps } from './OpenInMaps';
import * as saveModule from './saveRouteFile';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
});
