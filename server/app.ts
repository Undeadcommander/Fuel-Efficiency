/** Express app factory. PARENT-OWNED. Workstreams only edit their own routers. */
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HealthResponse } from '../src/shared/api';
import { routingRouter } from './routes/routing';
import { vehiclesRouter } from './routes/vehicles';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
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

  app.use('/api/vehicles', vehiclesRouter);
  app.use('/api', routingRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Unknown API endpoint', code: 'NOT_FOUND' });
  });

  if (process.env.NODE_ENV === 'production') {
    const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
    app.use(express.static(dist));
    app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }

  return app;
}
