/**
 * WORKSTREAM A owns this file. STUB: replace with the fueleconomy.gov + NHTSA
 * vPIC proxy described in src/shared/api.ts.
 */
import { Router } from 'express';

export const vehiclesRouter = Router();

vehiclesRouter.use((_req, res) => {
  res.status(501).json({ error: 'Vehicle lookup not implemented yet', code: 'NOT_IMPLEMENTED' });
});
