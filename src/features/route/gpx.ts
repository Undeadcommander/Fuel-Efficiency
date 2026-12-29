import type { LatLng } from '../../shared/types';
export { downsamplePath, pathLengthM, simplifyPath } from '../../shared/path';

const MAX_GPX_CHARS = 25_000_000;
const DEDUPE_EPS_DEG = 1e-7;
const ATTR_RE = /(?:^|\s)(lat|lon)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const XML_TEXT_RE =
  /(<!--[\s\S]*?-->)|(<!\[CDATA\[([\s\S]*?)\]\]>)|(&(?:amp|lt|gt|quot|apos|#(\d+)|#[xX]([0-9a-fA-F]+));)/g;

/** Error thrown when a GPX document is malformed, unsupported, oversized, or lacks enough valid points. */
export class GpxParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GpxParseError';
  }
}

/** Parsed result of a GPX file, including track/route/waypoint coordinates in file order. */
export interface GpxParseResult {
  /** <metadata><name>, else first <trk><name>/<rte><name>, trimmed, CDATA unwrapped, XML entities decoded (&amp; &lt; &gt; &quot; &apos; &#NN; &#xNN;). */
  name?: string;
  /** Points in file order. Uses ALL <trk>/<trkseg>/<trkpt> (segments concatenated) if any exist; otherwise all <rte>/<rtept>; otherwise <wpt> points. */
  points: LatLng[];
  source: 'track' | 'route' | 'waypoints';
  /** Number of track segments (or routes) concatenated; 1 for waypoints. */
  segments: number;
  /** Number of valid points read before dedupe. */
  rawPointCount: number;
}

function decodeXmlText(raw: string): string {
  return raw.replace(
    XML_TEXT_RE,
    (
      match,
      comment: string | undefined,
      cdata: string | undefined,
      cdataBody: string | undefined,
      entity: string | undefined,
      decDigits: string | undefined,
      hexDigits: string | undefined,
    ) => {
      if (comment !== undefined) return '';
      if (cdata !== undefined) return cdataBody ?? '';
      if (entity === undefined) return match;
      if (decDigits !== undefined) {
        const code = Number.parseInt(decDigits, 10);
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      if (hexDigits !== undefined) {
        const code = Number.parseInt(hexDigits, 16);
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      switch (entity) {
        case '&amp;':
          return '&';
        case '&lt;':
          return '<';
        case '&gt;':
          return '>';
        case '&quot;':
          return '"';
        case '&apos;':
          return "'";
        default:
          return match;
      }
    },
  );
}

function localTagName(rawName: string): string {
  const colon = rawName.indexOf(':');
  return colon >= 0 ? rawName.slice(colon + 1) : rawName;
}

function findTagEnd(xml: string, start: number): number {
  const len = xml.length;
  let quote = 0;
  for (let i = start; i < len; i++) {
    const ch = xml.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
    } else if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 62) {
      return i;
    }
  }
  return -1;
}

function parseLatLon(attrs: string): LatLng | null {
  let latStr: string | undefined;
  let lonStr: string | undefined;
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(attrs)) !== null) {
    const value = m[2] !== undefined ? m[2] : m[3];
    if (m[1] === 'lat') latStr = value;
    else lonStr = value;
  }
  if (latStr === undefined || lonStr === undefined) return null;
  const latTrim = latStr.trim();
  const lonTrim = lonStr.trim();
  if (latTrim.length === 0 || lonTrim.length === 0) return null;

  const lat = Number(latTrim);
  const lng = Number(lonTrim);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (lat === 0 && lng === 0) return null;

  return {
    lat: lat === 0 ? 0 : lat,
    lng: lng === 0 ? 0 : lng,
  };
}

function dedupeConsecutive(points: readonly LatLng[]): LatLng[] {
  if (points.length === 0) return [];
  const out: LatLng[] = [points[0]];
  let prev = points[0];
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (Math.abs(p.lat - prev.lat) <= DEDUPE_EPS_DEG && Math.abs(p.lng - prev.lng) <= DEDUPE_EPS_DEG) {
      continue;
    }
    out.push(p);
    prev = p;
  }
  return out;
}

function popStackTo(stack: string[], target: string): boolean {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i] === target) {
      stack.length = i;
      return true;
    }
  }
  return false;
}

/**
 * Parses a GPX 1.0 or 1.1 XML string into a normalized path and metadata.
 * Throws GpxParseError when: input is not GPX (no <gpx root element, e.g. HTML/KML/JSON/empty),
 * input is larger than 25_000_000 chars, or fewer than 2 distinct valid points remain.
 */
export function parseGpx(xml: string): GpxParseResult {
  if (typeof xml !== 'string') {
    throw new GpxParseError('GPX input must be a string.');
  }
  if (xml.length > MAX_GPX_CHARS) {
    throw new GpxParseError(`GPX file is too large (${xml.length.toLocaleString('en-US')} characters; max ${MAX_GPX_CHARS.toLocaleString('en-US')}).`);
  }

  let pos = xml.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = xml.length;
  while (pos < len && xml.charCodeAt(pos) <= 32) pos++;
  if (pos >= len) {
    throw new GpxParseError('GPX input is empty.');
  }

  const stack: string[] = [];
  let seenRoot = false;
  let rootClosed = false;

  let metadataName: string | undefined;
  let firstTrkName: string | undefined;
  let firstRteName: string | undefined;
  let rootGpxName: string | undefined;

  let activeNameTarget: 'metadata' | 'trk' | 'rte' | 'gpx' | null = null;
  let activeNameDepth = -1;
  let activeNameStart = -1;

  const trkPoints: LatLng[] = [];
  const rtePoints: LatLng[] = [];
  const wptPoints: LatLng[] = [];

  let trkSegments = 0;
  let trkSegHasPoint = false;
  let rteSegments = 0;
  let rteHasPoint = false;

  while (pos < len && !rootClosed) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) break;

    if (!seenRoot) {
      for (let i = pos; i < lt; i++) {
        if (xml.charCodeAt(i) > 32) {
          throw new GpxParseError('Input is not valid GPX XML (unexpected text before root element).');
        }
      }
    }

    if (xml.startsWith('<!--', lt)) {
      const endComment = xml.indexOf('-->', lt + 4);
      if (endComment === -1) break;
      pos = endComment + 3;
      continue;
    }

    if (xml.startsWith('<![CDATA[', lt)) {
      const endCdata = xml.indexOf(']]>', lt + 9);
      if (endCdata === -1) break;
      pos = endCdata + 3;
      continue;
    }

    if (xml.startsWith('<?', lt)) {
      const endPi = xml.indexOf('?>', lt + 2);
      if (endPi === -1) break;
      pos = endPi + 2;
      continue;
    }

    if (xml.startsWith('<!', lt)) {
      const endDecl = xml.indexOf('>', lt + 2);
      if (endDecl === -1) break;
      pos = endDecl + 1;
      continue;
    }

    const gt = findTagEnd(xml, lt + 1);
    if (gt === -1) break;

    const isClosing = xml.charCodeAt(lt + 1) === 47; // '/'
    let nameStart = lt + (isClosing ? 2 : 1);
    while (nameStart < gt && xml.charCodeAt(nameStart) <= 32) nameStart++;

    let nameEnd = nameStart;
    while (nameEnd < gt) {
      const ch = xml.charCodeAt(nameEnd);
      if (ch <= 32 || ch === 47) break;
      nameEnd++;
    }

    const rawTag = xml.slice(nameStart, nameEnd);
    const tag = localTagName(rawTag);

    if (!seenRoot) {
      if (isClosing || tag !== 'gpx') {
        const found = rawTag ? `<${rawTag}>` : 'non-GPX content';
        throw new GpxParseError(`Input is not a GPX file (expected <gpx> root element, found ${found}).`);
      }
      seenRoot = true;
    }

    if (isClosing) {
      if (activeNameTarget !== null && tag === 'name' && stack.length === activeNameDepth) {
        const decoded = decodeXmlText(xml.slice(activeNameStart, lt)).trim();
        if (decoded.length > 0) {
          if (activeNameTarget === 'metadata' && metadataName === undefined) metadataName = decoded;
          else if (activeNameTarget === 'trk' && firstTrkName === undefined) firstTrkName = decoded;
          else if (activeNameTarget === 'rte' && firstRteName === undefined) firstRteName = decoded;
          else if (activeNameTarget === 'gpx' && rootGpxName === undefined) rootGpxName = decoded;
        }
        activeNameTarget = null;
        activeNameDepth = -1;
      }

      if (tag.length > 0) {
        popStackTo(stack, tag);
        if (activeNameTarget !== null && stack.length < activeNameDepth) {
          activeNameTarget = null;
          activeNameDepth = -1;
        }
        if (stack.length === 0 && tag === 'gpx') {
          rootClosed = true;
        }
      }
      pos = gt + 1;
      continue;
    }

    // Check for self-closing `/>` before `>` (ignoring trailing whitespace)
    let endBeforeGt = gt - 1;
    while (endBeforeGt >= nameEnd && xml.charCodeAt(endBeforeGt) <= 32) endBeforeGt--;
    const isSelfClosing = endBeforeGt >= nameEnd && xml.charCodeAt(endBeforeGt) === 47;

    if (tag === 'trkpt') {
      const depth = stack.length;
      if (depth >= 3 && stack[depth - 1] === 'trkseg' && stack[depth - 2] === 'trk') {
        const attrs = xml.slice(nameEnd, isSelfClosing ? endBeforeGt : gt);
        const pt = parseLatLon(attrs);
        if (pt !== null) {
          trkPoints.push(pt);
          if (!trkSegHasPoint) {
            trkSegments++;
            trkSegHasPoint = true;
          }
        }
      }
    } else if (tag === 'rtept') {
      const depth = stack.length;
      if (depth >= 2 && stack[depth - 1] === 'rte') {
        const attrs = xml.slice(nameEnd, isSelfClosing ? endBeforeGt : gt);
        const pt = parseLatLon(attrs);
        if (pt !== null) {
          rtePoints.push(pt);
          if (!rteHasPoint) {
            rteSegments++;
            rteHasPoint = true;
          }
        }
      }
    } else if (tag === 'wpt') {
      if (stack.length === 1 && stack[0] === 'gpx') {
        const attrs = xml.slice(nameEnd, isSelfClosing ? endBeforeGt : gt);
        const pt = parseLatLon(attrs);
        if (pt !== null) {
          wptPoints.push(pt);
        }
      }
    } else if (tag === 'trkseg' && !isSelfClosing) {
      if (stack.length >= 2 && stack[stack.length - 1] === 'trk') {
        trkSegHasPoint = false;
      }
    } else if (tag === 'rte' && !isSelfClosing) {
      if (stack.length === 1 && stack[0] === 'gpx') {
        rteHasPoint = false;
      }
    } else if (tag === 'name' && !isSelfClosing && activeNameTarget === null) {
      const depth = stack.length;
      const parent = depth > 0 ? stack[depth - 1] : '';
      if (parent === 'metadata' && depth === 2 && stack[0] === 'gpx' && metadataName === undefined) {
        activeNameTarget = 'metadata';
        activeNameDepth = depth + 1;
        activeNameStart = gt + 1;
      } else if (parent === 'trk' && depth === 2 && stack[0] === 'gpx' && firstTrkName === undefined) {
        activeNameTarget = 'trk';
        activeNameDepth = depth + 1;
        activeNameStart = gt + 1;
      } else if (parent === 'rte' && depth === 2 && stack[0] === 'gpx' && firstRteName === undefined) {
        activeNameTarget = 'rte';
        activeNameDepth = depth + 1;
        activeNameStart = gt + 1;
      } else if (parent === 'gpx' && depth === 1 && rootGpxName === undefined) {
        activeNameTarget = 'gpx';
        activeNameDepth = depth + 1;
        activeNameStart = gt + 1;
      }
    }

    if (!isSelfClosing && tag.length > 0) {
      stack.push(tag);
    } else if (isSelfClosing && stack.length === 0 && tag === 'gpx') {
      rootClosed = true;
    }

    pos = gt + 1;
  }

  if (!seenRoot) {
    throw new GpxParseError('Input is not a GPX file (no <gpx> root element found).');
  }

  // Prefer a track, then a route, then waypoints, but only one that yields a drivable path (2+ distinct points):
  // a one-point <trk> stub beside a good <rte> or <wpt> list must not hide it.
  const candidates: { source: GpxParseResult['source']; raw: LatLng[]; segments: number }[] = [
    { source: 'track', raw: trkPoints, segments: Math.max(1, trkSegments) },
    { source: 'route', raw: rtePoints, segments: Math.max(1, rteSegments) },
    { source: 'waypoints', raw: wptPoints, segments: 1 },
  ];
  const usable = candidates.find((c) => dedupeConsecutive(c.raw).length >= 2);
  // Nothing usable: report on the first source that had any points (for the right error message).
  const chosen = usable ?? candidates.find((c) => c.raw.length > 0) ?? candidates[2];
  const source = chosen.source;
  const rawPoints = chosen.raw;
  const segments = chosen.segments;

  const rawPointCount = rawPoints.length;
  const points = dedupeConsecutive(rawPoints);

  if (points.length < 2) {
    throw new GpxParseError(
      rawPointCount === 0
        ? 'GPX file contains no valid coordinates.'
        : 'GPX file needs at least 2 distinct valid points to form a route.',
    );
  }

  const name =
    metadataName ??
    (source === 'route'
      ? (firstRteName ?? firstTrkName ?? rootGpxName)
      : (firstTrkName ?? firstRteName ?? rootGpxName));

  return {
    ...(name !== undefined ? { name } : {}),
    points,
    source,
    segments,
    rawPointCount,
  };
}
