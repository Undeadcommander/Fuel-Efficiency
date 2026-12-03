/**
 * WORKSTREAM B owns this file. STUB: replace with TomTom routing/search/tiles
 * (+ OSRM/simulated fallback) described in src/shared/api.ts.
 */
import { Router } from 'express';
import { SAMPLE_ROUTE_RESPONSE } from '../../src/shared/fixtures/routes';

export const routingRouter = Router();

routingRouter.post('/routes', (_req, res) => {
  res.json({ ...SAMPLE_ROUTE_RESPONSE, fetchedAt: new Date().toISOString(), warnings: ['STUB: sample routes'] });
});
