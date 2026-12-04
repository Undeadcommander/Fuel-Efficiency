/**
 * Spirited-drive discovery (WORKSTREAM D, server). STUB: replaced by the server worker.
 * POST /api/drives/discover  body DriveDiscoveryRequest -> DriveDiscoveryResponse
 */
import { Router } from 'express';
import type { ApiError } from '../../src/shared/api';

export const drivesRouter = Router();

drivesRouter.post('/discover', (_req, res) => {
  const body: ApiError = { error: 'Spirited-drive discovery is not available yet.', code: 'NOT_IMPLEMENTED' };
  res.status(501).json(body);
});
