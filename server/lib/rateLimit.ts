/**
 * Tiny per-IP token-bucket rate limiter (no dependency). Protects the TomTom
 * free quota and the polite public fallbacks from bursts or abuse. PARENT-OWNED.
 */
import type { NextFunction, Request, Response } from 'express';
import type { ApiError } from '../../src/shared/api';

export interface BucketSpec {
  /** Sustained requests per minute. */
  perMinute: number;
  /** Extra headroom for short bursts (e.g. a map pan loading many tiles). */
  burst: number;
}

interface Bucket {
  tokens: number;
  updated: number;
}

/** Client IP for rate limiting and usage accounting (Cloudflare header only when TRUST_CF_CONNECTING_IP=1). */
export function clientIp(req: Pick<Request, 'headers' | 'ip' | 'socket'>): string | undefined {
  // Behind Cloudflare (the Worker build sets TRUST_CF_CONNECTING_IP=1) the client IP arrives in a header that
  // Cloudflare overwrites. Anywhere else that header is client-controlled, so a random value per request
  // would dodge the limit: use the socket address instead.
  const cfIp = process.env.TRUST_CF_CONNECTING_IP === '1' ? (req.headers?.['cf-connecting-ip'] as string | undefined) : undefined;
  return cfIp ?? req.ip ?? req.socket?.remoteAddress ?? undefined;
}

export function rateLimit(name: string, spec: BucketSpec, now: () => number = Date.now) {
  const buckets = new Map<string, Bucket>();
  const ratePerMs = spec.perMinute / 60_000;
  const capacity = spec.burst;

  // Forget idle clients so the map can't grow without bound. Swept lazily on requests (no timers:
  // Cloudflare Workers disallow them at global scope).
  let lastSweep = 0;
  const sweep = (t: number) => {
    if (t - lastSweep < 60_000) return;
    lastSweep = t;
    for (const [k, b] of buckets) if (t - b.updated > 10 * 60_000) buckets.delete(k);
  };

  const middleware = (req: Request, res: Response, next: NextFunction) => {
    const key = clientIp(req) ?? 'unknown';
    const t = now();
    sweep(t);
    const b = buckets.get(key) ?? { tokens: capacity, updated: t };
    b.tokens = Math.min(capacity, b.tokens + (t - b.updated) * ratePerMs);
    b.updated = t;
    buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return next();
    }
    const retryS = Math.max(1, Math.ceil((1 - b.tokens) / ratePerMs / 1000));
    const body: ApiError = { error: `Too many ${name} requests. Try again in ${retryS} s.`, code: 'RATE_LIMITED' };
    res.status(429).set('Retry-After', String(retryS)).set('Cache-Control', 'no-store').json(body);
  };
  return Object.assign(middleware, { size: () => buckets.size, stop: () => buckets.clear() });
}
