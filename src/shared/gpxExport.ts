/**
 * GPX 1.1 export of a planned route, for apps that follow a recorded track exactly (OsmAnd's "Follow track",
 * Kurviger, calimoto, Garmin and other GPS units). Unlike the Google/Apple Maps links, which only pin a few
 * stops, the file carries every point of our route.
 *
 * The route goes out as a single <trk>: it is what track-following apps read most reliably. Elevation is
 * written when the route has it. Names are XML-escaped; the file has no timestamps or personal data.
 */
import type { RoutePoint } from './types';

export interface GpxExportOptions {
  /** Shown as the track name in the receiving app. */
  name: string;
  /** Free text for <desc>, e.g. "Spirited drive from Throttle Coach". */
  description?: string;
}

export const GPX_MIME = 'application/gpx+xml';

const escapeXml = (s: string) =>
  s
    // Characters XML 1.0 does not allow at all.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** Fixed decimals without trailing zeros: 37.120000 -> "37.12". */
const num = (v: number, decimals: number) => String(+v.toFixed(decimals));

/** The route as a GPX 1.1 document. Consecutive duplicate points are dropped. */
export function routeToGpx(points: readonly RoutePoint[], opts: GpxExportOptions): string {
  const name = escapeXml(opts.name.trim() || 'Route');
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Throttle Coach" xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">',
    `  <metadata><name>${name}</name></metadata>`,
    '  <trk>',
    `    <name>${name}</name>`,
  ];
  if (opts.description) lines.push(`    <desc>${escapeXml(opts.description)}</desc>`);
  lines.push('    <trkseg>');
  let prev = '';
  for (const p of points) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
    const at = `lat="${num(p.lat, 6)}" lon="${num(p.lng, 6)}"`;
    if (at === prev) continue;
    prev = at;
    lines.push(
      p.elevationM !== undefined && Number.isFinite(p.elevationM)
        ? `      <trkpt ${at}><ele>${num(p.elevationM, 1)}</ele></trkpt>`
        : `      <trkpt ${at}/>`,
    );
  }
  lines.push('    </trkseg>', '  </trk>', '</gpx>', '');
  return lines.join('\n');
}

/** A safe, readable file name: "Hicks Rd & Mt Umunhum loop" -> "hicks-rd-mt-umunhum-loop.gpx". */
export function gpxFileName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return `${slug || 'route'}.gpx`;
}
