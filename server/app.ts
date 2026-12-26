/** Express app factory. PARENT-OWNED. Workstreams only edit their own routers. */
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiError, HealthResponse } from '../src/shared/api';
import { rateLimit } from './lib/rateLimit';
import { tomtomUsageContext, tomtomUsageSummary } from './lib/tomtomUsage';
import { accountRouter, authRouter } from './routes/account';
import { drivesRouter } from './routes/drives';
import { routingRouter } from './routes/routing';
import { vehiclesRouter } from './routes/vehicles';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Route responses are 1-3 MB of JSON; gzip cuts them ~5-8x. (PNG tiles are skipped automatically.)
  // Skipped on Cloudflare Workers: the edge compresses responses itself (double-encoding breaks clients).
  if (process.env.DISABLE_COMPRESSION !== '1') app.use(compression());
  // CORS: only when the frontend is hosted elsewhere (Cloudflare Pages -> Worker). Same-origin dev/prod needs none.
  app.use((req, res, next) => {
    const allowed = (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const origin = req.headers.origin;
    if (origin && allowed.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      // Authorization carries the account session (a bearer token, never a cookie: see routes/account.ts).
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, X-Compact-Points, Authorization');
      res.setHeader('Access-Control-Max-Age', '86400');
      // Lets the app see that a vehicle answer came from the catalog snapshot (routes/vehicles.ts).
      res.setHeader('Access-Control-Expose-Headers', 'X-Vehicle-Data');
    }
    if (req.method === 'OPTIONS') return res.status(origin && allowed.includes(origin) ? 204 : 403).end();
    next();
  });
  app.use(express.json({ limit: '4mb' }));
  // Tags each API request with an anonymous client id so TomTom calls are counted per user per day (no raw IPs).
  app.use('/api', tomtomUsageContext());

  app.get('/api/health', (_req, res) => {
    const tomtomConfigured = Boolean(process.env.TOMTOM_API_KEY);
    const body: HealthResponse = {
      ok: true,
      tomtomConfigured,
      trafficSource: tomtomConfigured ? 'tomtom-live' : 'simulated',
    };
    res.json(body);
  });

  // TomTom calls today: totals, budget used, and calls per (anonymous) user. Also logged per call as `[tomtom] call ...`.
  app.get('/api/usage', rateLimit('usage stats', { perMinute: 60, burst: 20 }), (_req, res) => {
    res.set('Cache-Control', 'no-store').json(tomtomUsageSummary());
  });

  // Per-IP limits sized for one person using the app. TomTom budgets are counted in CALLS, not plans: the free tier is
  // 2,500 routing + search calls per day (tiles have a separate, larger allowance). One plan costs 2 routing calls
  // (eco, fastest + alternatives), 3 for fun-leaning styles (thrilling), 1 for an imported GPX route, plus 1 per
  // consumption-model or 429 retry. An open, visible plan tab re-plans every 15 min (8-12 calls/hour; none while hidden).
  // A wide screen shows 60 tiles, and zooming in on a placed point asks for 200: a few of those in a row are normal use.
  app.use('/api/tiles', rateLimit('map tile', { perMinute: 2400, burst: 1500 }));
  // 30 plans/min sustained (60-90 TomTom calls/min) and a burst of 20 plans (40-60 calls) only stop runaway clients and
  // leave room for quick re-plans and several people behind one shared IP; the daily call budget is watched via
  // /api/usage and the `[tomtom] call` log line, never shared between users (no TomTom result is cached).
  // Phase-2 enrichment (elevation, OSM stop signs/lights) makes no TomTom calls, and the client splits it per route
  // (selected route first) and warms it on prefetch, so it gets its own, roomier bucket instead of eating plan budget.
  const routeLimiter = rateLimit('route planning', { perMinute: 30, burst: 20 });
  const enrichLimiter = rateLimit('route enrichment', { perMinute: 120, burst: 60 });
  app.use('/api/routes', (req, res, next) => (req.path === '/enrich' || req.path === '/enrich/' ? enrichLimiter : routeLimiter)(req, res, next));
  // Address lookups use TomTom search (1 call each) when a key is set; typeahead is debounced client-side.
  app.use('/api/geocode', rateLimit('address lookup', { perMinute: 180, burst: 60 }));
  app.use('/api/vehicles', rateLimit('vehicle lookup', { perMinute: 300, burst: 100 }));
  app.use('/api/export-stops', rateLimit('maps export check', { perMinute: 20, burst: 10 }));
  // One spirited-drive search plans the active preference plus a background prefetch of the complementary preference.
  // A conditions check costs 1-4 traffic-incident calls plus one routing call per drive and at most 3 fallback routings
  // (up to 15 TomTom calls; a liveOnly check after discovery skips the incident calls); the client caches it for 10
  // minutes, so its own small bucket only stops runaway clients. Discovery itself adds 1-4 incident calls.
  const discoveryLimiter = rateLimit('drive discovery', { perMinute: 12, burst: 8 });
  const conditionsLimiter = rateLimit('drive conditions', { perMinute: 6, burst: 4 });
  app.use('/api/drives', (req, res, next) =>
    (req.path === '/conditions' || req.path === '/conditions/' ? conditionsLimiter : discoveryLimiter)(req, res, next),
  );

  // Accounts: sign-in is a Google key check plus 2-3 database writes; settings sync is debounced client-side.
  app.use('/api/auth', rateLimit('sign-in', { perMinute: 20, burst: 10 }));
  app.use('/api/account', rateLimit('account sync', { perMinute: 120, burst: 60 }));

  app.use('/api/auth', authRouter);
  app.use('/api/account', accountRouter);
  app.use('/api/vehicles', vehiclesRouter);
  app.use('/api/drives', drivesRouter);
  app.use('/api', routingRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Unknown API endpoint', code: 'NOT_FOUND' });
  });

  // The Worker build sets SERVE_STATIC=0: Cloudflare Pages serves the frontend and Workers have no filesystem.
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
    // Missing static data/assets must 404 (not return 200 index.html, which breaks JSON/module loaders).
    app.use(['/vehicles', '/road-tiles', '/control-tiles', '/fonts', '/assets'], (_req, res) => {
      res.status(404).type('text/plain').send('Not Found');
    });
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
