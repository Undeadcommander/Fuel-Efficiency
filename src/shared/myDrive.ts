/**
 * Checks a saved/driven drive (MyDrive) from untrusted places: a request body on the server, the account or device
 * storage in the browser. Rebuilds the record from known fields only. Shared by both sides so they agree.
 */
import { DRIVE_TAGS, type DriveRating, type DriveTag, type MyDrive } from './api';
import type { SpiritedDrive } from './types';

/** Saved drives keep at most this many path points (enough to plan the drive again; see thinPath). */
export const MY_DRIVE_MAX_POINTS = 1_500;
export const MY_DRIVE_ID = /^d_[a-z0-9]{6,40}$/;

const finite = (x: unknown, lo = -Infinity, hi = Infinity): x is number => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
const time = (x: unknown): number | undefined => (finite(x, 1, 8.64e15) ? Math.round(x) : undefined);

function sanitizeRating(raw: unknown): DriveRating | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<DriveRating>;
  if (!finite(r.stars, 1, 5) || !Number.isInteger(r.stars)) return undefined;
  const tags = Array.isArray(r.tags) ? [...new Set(r.tags.filter((t): t is DriveTag => (DRIVE_TAGS as readonly unknown[]).includes(t)))] : [];
  const at = time(r.at);
  return at ? { stars: r.stars as DriveRating['stars'], tags, at } : undefined;
}

/** The essentials planning and scoring need; anything else in the copy is the client's own business. */
function plausibleDrive(d: unknown): d is SpiritedDrive {
  if (!d || typeof d !== 'object') return false;
  const o = d as Partial<SpiritedDrive>;
  const pts = o.route?.points;
  return (
    typeof o.id === 'string' &&
    typeof o.name === 'string' &&
    o.name.length <= 200 &&
    (o.shape === 'loop' || o.shape === 'out-and-back') &&
    !!o.route &&
    Array.isArray(pts) &&
    pts.length >= 2 &&
    pts.length <= MY_DRIVE_MAX_POINTS &&
    pts.every((p) => p && finite(p.lat, -90, 90) && finite(p.lng, -180, 180) && finite(p.distanceM, 0, 2e7)) &&
    finite(o.route.lengthM, 1, 2e7) &&
    finite(o.route.travelTimeS, 0, 1e6) &&
    !!o.character &&
    typeof o.character === 'object' &&
    finite(o.character.funScore, 0, 100) &&
    Array.isArray(o.highlights)
  );
}

export function sanitizeMyDrive(raw: unknown): MyDrive | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<MyDrive>;
  if (typeof r.id !== 'string' || !MY_DRIVE_ID.test(r.id) || !plausibleDrive(r.drive)) return undefined;
  const updatedAt = time(r.updatedAt);
  const drivenCount = finite(r.drivenCount, 0, 100_000) ? Math.floor(r.drivenCount) : 0;
  const saved = r.saved === true;
  if (!updatedAt || (!saved && drivenCount === 0)) return undefined;
  const rating = sanitizeRating(r.rating);
  const savedAt = saved ? time(r.savedAt) : undefined;
  const lastDrivenAt = drivenCount > 0 ? time(r.lastDrivenAt) : undefined;
  return {
    id: r.id,
    drive: r.drive,
    saved,
    ...(savedAt ? { savedAt } : {}),
    drivenCount,
    ...(lastDrivenAt ? { lastDrivenAt } : {}),
    ...(rating && drivenCount > 0 ? { rating } : {}),
    updatedAt,
  };
}

/**
 * Stable id for a drive from its path, so the same drive found in a later search matches what was saved or rated.
 * FNV-1a over the shape and 64 evenly spaced points rounded to ~10 m.
 */
export function driveKey(drive: Pick<SpiritedDrive, 'shape' | 'route'>): string {
  const pts = drive.route.points;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x5bd1e995;
  const mix = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
  };
  mix(drive.shape);
  const n = Math.min(64, pts.length);
  for (let i = 0; i < n; i++) {
    const p = pts[Math.round((i * (pts.length - 1)) / Math.max(1, n - 1))];
    mix(`${Math.round(p.lat * 1e4)},${Math.round(p.lng * 1e4)};`);
  }
  return `d_${h1.toString(36)}${h2.toString(36)}`.slice(0, 40);
}
