/**
 * /api/vehicles: fueleconomy.gov menus + records and NHTSA VIN decoding. WORKSTREAM A.
 * Contract: src/shared/api.ts. Errors use the ApiError JSON shape.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { ApiError } from '../../src/shared/api';
import { UpstreamError, getMakes, getModels, getOptions, getVehicle, getYears, isCatalogAnswer } from '../lib/fueleconomy';
import { decodeVin, normalizeVin, vinFormatProblem } from '../lib/vpic';

export const vehiclesRouter = Router();

class BadRequest extends Error {}

const FIRST_EPA_YEAR = 1984;
const MAX_TEXT = 100;

function queryText(req: Request, name: string): string {
  const raw = req.query[name];
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) throw new BadRequest(`Missing "${name}"`);
  if (value.length > MAX_TEXT) throw new BadRequest(`"${name}" is too long`);
  // Control characters never appear in EPA menus.
  if (/[\u0000-\u001f]/.test(value)) throw new BadRequest(`"${name}" contains invalid characters`);
  return value;
}

function queryYear(req: Request): number {
  const raw = queryText(req, 'year');
  const year = Number(raw);
  const max = new Date().getFullYear() + 2;
  if (!/^\d{4}$/.test(raw) || year < FIRST_EPA_YEAR || year > max) {
    throw new BadRequest(`"year" must be a model year between ${FIRST_EPA_YEAR} and ${max}`);
  }
  return year;
}

/** fueleconomy.gov menus and records are public and change rarely: shared caches may keep them for a day and revalidate for a week. */
const MENU_CACHE = 'public, max-age=86400, stale-while-revalidate=604800';

type Handler = (req: Request, res: Response) => Promise<unknown>;
/**
 * Sends the handler's result as JSON with a cache header; errors go to the error middleware. An answer from the static
 * catalog snapshot (fueleconomy.gov down) is not cached, and says so in `X-Vehicle-Data` so the app keeps it only
 * until fueleconomy.gov is back.
 */
const json =
  (handler: Handler, cacheControl = 'public, max-age=3600') =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = await handler(req, res);
      if (isCatalogAnswer(body)) res.set('Cache-Control', 'no-store').set('X-Vehicle-Data', 'snapshot').json(body);
      else res.set('Cache-Control', cacheControl).json(body);
    } catch (err) {
      next(err);
    }
  };

vehiclesRouter.get(
  '/years',
  json(() => getYears(), MENU_CACHE),
);

vehiclesRouter.get(
  '/makes',
  json((req) => getMakes(queryYear(req)), MENU_CACHE),
);

vehiclesRouter.get(
  '/models',
  json((req) => getModels(queryYear(req), queryText(req, 'make')), MENU_CACHE),
);

vehiclesRouter.get(
  '/options',
  json((req) => getOptions(queryYear(req), queryText(req, 'make'), queryText(req, 'model')), MENU_CACHE),
);

vehiclesRouter.get(
  '/vin/:vin',
  json(async (req) => {
    const vin = normalizeVin(String(req.params.vin ?? ''));
    const problem = vinFormatProblem(vin);
    if (problem) throw new BadRequest(problem);
    return decodeVin(vin);
  }),
);

vehiclesRouter.get(
  '/:id',
  json(async (req) => {
    const raw = String(req.params.id ?? '');
    const id = Number(raw);
    if (!/^\d{1,9}$/.test(raw) || id <= 0) throw new BadRequest('Vehicle id must be a positive whole number');
    // Optional model year: lets a failed fueleconomy.gov lookup fall back to that year's catalog file. Only a hint, so
    // an unusable value is ignored rather than rejected.
    const yearHint = typeof req.query.year === 'string' && /^\d{4}$/.test(req.query.year) ? Number(req.query.year) : undefined;
    return getVehicle(id, yearHint);
  }, MENU_CACHE),
);

// Router-level error handler: every failure leaves as ApiError JSON.
vehiclesRouter.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  let status = 500;
  let body: ApiError = { error: 'Something went wrong looking up vehicles', code: 'INTERNAL' };
  if (err instanceof BadRequest) {
    status = 400;
    body = { error: err.message, code: 'BAD_REQUEST' };
  } else if (err instanceof UpstreamError) {
    status = err.status;
    body = { error: err.message, code: err.code };
    // fueleconomy.gov down (maintenance, or paused after repeated failures): a hint for clients and proxies.
    if (status === 503) res.set('Retry-After', '60');
  } else if (err instanceof URIError || (err as { status?: number } | null)?.status === 400) {
    // e.g. a VIN path with broken %-encoding: the client's fault, not a server error.
    status = 400;
    body = { error: 'That request could not be read. Check the VIN and try again.', code: 'BAD_REQUEST' };
  } else {
    console.error('[vehicles]', err instanceof Error ? err.message : err);
  }
  res.status(status).set('Cache-Control', 'no-store').json(body);
});
