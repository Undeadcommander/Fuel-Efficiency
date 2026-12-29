/** Shared Express route helpers. */
import type { Response } from 'express';
import type { ApiError } from '../../src/shared/api';
import type { LatLng } from '../../src/shared/types';

/** Aborts upstream work when the client goes away before we answer. */
export function clientAbort(res: Response): AbortSignal {
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  return ac.signal;
}

export const sendError = (res: Response, status: number, code: string, error: string) => {
  const body: ApiError = { error, code };
  res.status(status).json(body);
};

export function parseLatLng(v: unknown): LatLng | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const num = (x: unknown): number =>
    typeof x === 'number' ? x : typeof x === 'string' && /^\s*[-+]?\d+(?:\.\d+)?\s*$/.test(x) ? Number(x) : NaN;
  const lat = num(o.lat);
  const lng = num(o.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return undefined;
  return { lat, lng };
}

export const fmt = (p: LatLng) => `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`;
