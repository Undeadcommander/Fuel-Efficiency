/** Express app factory. PARENT-OWNED. Workstreams only edit their own routers. */
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiError, HealthResponse } from '../src/shared/api';
import { rateLimit } from './lib/rateLimit';
import { routingRouter } from './routes/routing';
import { vehiclesRouter } from './routes/vehicles';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Route responses are 1-3 MB of JSON; gzip cuts them ~5-8x. (PNG tiles are skipped automatically.)
  // Skipped on Cloudflare Workers: the edge compresses responses itself (double-encoding breaks clients).
  if (process.env.DISABLE_COMPRESSION !== '1') app.use(compression());
  // CORS: only when the frontend is hosted elsewhere (GitHub Pages -> Worker). Same-origin dev/prod needs none.
  app.use((req, res, next) => {
    const allowed = (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const origin = req.headers.origin;
    if (origin && allowed.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    if (req.method === 'OPTIONS') return res.status(origin && allowed.includes(origin) ? 204 : 403).end();
    next();
  });
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req, res) => {
    const tomtomConfigured = Boolean(process.env.TOMTOM_API_KEY);
    const body: HealthResponse = {
      ok: true,
      tomtomConfigured,
      trafficSource: tomtomConfigured ? 'tomtom-live' : 'simulated',
    };
    res.json(body);
  });

  // Per-IP limits sized for one person using the app; they protect the TomTom free quota.
  app.use('/api/tiles', rateLimit('map tile', { perMinute: 1200, burst: 400 }));
  // 30/min sustained protects the TomTom free tier (~3 calls per plan, never shared between users); a burst of 20
  // leaves room for quick re-plans and several people behind one shared IP.
  app.use('/api/routes', rateLimit('route planning', { perMinute: 30, burst: 20 }));
  app.use('/api/geocode', rateLimit('address lookup', { perMinute: 180, burst: 60 }));
  app.use('/api/vehicles', rateLimit('vehicle lookup', { perMinute: 300, burst: 100 }));

  app.use('/api/vehicles', vehiclesRouter);
  app.use('/api', routingRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Unknown API endpoint', code: 'NOT_FOUND' });
  });

  // The Worker build sets SERVE_STATIC=0: GitHub Pages serves the frontend and Workers have no filesystem.
  if (process.env.NODE_ENV === 'production' && process.env.SERVE_STATIC !== '0') {
    const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
    app.use(
      express.static(dist, {
        setHeaders(res, filePath) {
          // Vite's /assets files are content-hashed: cache forever. index.html must always revalidate.
          if (/[\\/]assets[\\/]/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    // `root` keeps this working when the checkout lives under a dot-directory (e.g. ~/.t3/worktrees).
    app.get(/^(?!\/api).*/, (_req, res) => res.sendFile('index.html', { root: dist, headers: { 'Cache-Control': 'no-cache' } }));
  }

  // Last resort: every error (bad JSON body, too-large body, bad URL encoding, bugs) leaves as ApiError JSON,
  // never Express's HTML page with a stack trace.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const raw = (err as { status?: unknown; statusCode?: unknown } | null) ?? {};
    const s = Number(raw.status ?? raw.statusCode);
    const status = Number.isInteger(s) && s >= 400 && s < 600 ? s : 500;
    const body: ApiError =
      status === 413
        ? { error: 'That request is too large.', code: 'PAYLOAD_TOO_LARGE' }
        : status < 500
          ? { error: 'That request could not be read.', code: 'BAD_REQUEST' }
          : { error: 'Something went wrong on the server.', code: 'INTERNAL' };
    if (status >= 500) console.error('[server] unhandled error:', err instanceof Error ? err.message : 'unknown');
    res.status(status).set('Cache-Control', 'no-store').json(body);
  });

  return app;
}
