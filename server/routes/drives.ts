/**
 * Spirited-drive discovery (WORKSTREAM D, server).
 * POST /api/drives/discover  body DriveDiscoveryRequest -> DriveDiscoveryResponse
 */
import { Router, type Request, type Response } from 'express';
import { compactDriveDiscoveryResponse } from '../../src/shared/compactRoute';
import { DRIVE_RADIUS_LIMITS_M, type ApiError } from '../../src/shared/api';
import { boxAreaStart, driveAreaFromBounds, isValidBounds } from '../../src/shared/geo';
import { DEFAULT_STYLE, withExhilaration } from '../../src/shared/style';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import type { DriveArea, DriveDiscoveryRequest, DrivingStyle, GeoBounds, VehicleProfile } from '../../src/shared/types';
import { clampRadiusM, discoverDrives, type ValidDriveRequest } from '../lib/driveDiscovery';
import { UpstreamError } from '../lib/routingShared';
import { parseLatLng, vehicleProblem } from './routing';

export const drivesRouter = Router();

const MAX_LABEL = 120;

type Validation = { ok: true; value: ValidDriveRequest } | { ok: false; status: number; code: string; error: string };

const bad = (error: string, code = 'BAD_REQUEST'): Validation => ({ ok: false, status: 400, code, error });

function parseStyle(s: unknown): DrivingStyle {
  const o = s as Partial<DrivingStyle> | undefined;
  if (!o || typeof o !== 'object' || typeof o.exhilaration !== 'number' || !Number.isFinite(o.exhilaration)) return DEFAULT_STYLE;
  const p = (o.preferences && typeof o.preferences === 'object' ? o.preferences : {}) as Partial<DrivingStyle['preferences']>;
  const d = DEFAULT_STYLE.preferences;
  return withExhilaration(
    {
      ...DEFAULT_STYLE,
      preferences: {
        preferTwistyRoads: typeof p.preferTwistyRoads === 'boolean' ? p.preferTwistyRoads : d.preferTwistyRoads,
        avoidHighways: typeof p.avoidHighways === 'boolean' ? p.avoidHighways : d.avoidHighways,
        avoidTolls: typeof p.avoidTolls === 'boolean' ? p.avoidTolls : d.avoidTolls,
        maxExtraTimePct:
          typeof p.maxExtraTimePct === 'number' && Number.isFinite(p.maxExtraTimePct) ? Math.min(500, Math.max(0, p.maxExtraTimePct)) : d.maxExtraTimePct,
      },
    },
    o.exhilaration,
  );
}

/**
 * The drive area for a drawn box, resized to the radius limits. Loops start at the box center, or (for a box over
 * the coast or a border) at the in-US grid point nearest it. Undefined when no part of the box is in the US.
 */
function areaForBox(raw: GeoBounds, label: string | undefined): DriveArea | undefined {
  return boxAreaStart(driveAreaFromBounds(raw, DRIVE_RADIUS_LIMITS_M, label), isInUnitedStates);
}

export function validateDriveRequest(body: unknown): Validation {
  if (!body || typeof body !== 'object') return bad('Send a JSON drive search.');
  const b = body as Partial<DriveDiscoveryRequest>;
  const center = parseLatLng(b.area);
  if (!center) return bad('Pick the center of the area to search (numeric latitude and longitude).');
  const r = (b.area as Partial<DriveArea>).radiusM;
  if (typeof r !== 'number' || !Number.isFinite(r) || r <= 0) return bad('Pick a search radius.');
  const rawLabel = (b.area as Partial<DriveArea>).label;
  const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim().slice(0, MAX_LABEL) : undefined;
  const rawBounds = (b.area as Partial<DriveArea>).bounds;
  let area: DriveArea;
  if (rawBounds !== undefined && rawBounds !== null) {
    if (!isValidBounds(rawBounds)) return bad('The drawn area is not a valid box. Draw it again.');
    const boxed = areaForBox(rawBounds, label);
    if (!boxed) {
      return bad('That area is outside the United States. Spirited-drive search works only inside the US.', 'OUTSIDE_US');
    }
    area = boxed;
  } else {
    if (!isInUnitedStates(center)) {
      return bad('That area is outside the United States. Spirited-drive search works only inside the US.', 'OUTSIDE_US');
    }
    area = { ...center, radiusM: clampRadiusM(r), ...(label ? { label } : {}) };
  }
  let vehicle: VehicleProfile | undefined;
  if (b.vehicle !== undefined && b.vehicle !== null) {
    const problem = vehicleProblem(b.vehicle);
    if (problem) return bad(`Vehicle data is invalid (${problem}). Pick your car again.`);
    vehicle = b.vehicle as VehicleProfile;
  }
  return {
    ok: true,
    value: {
      area,
      vehicle,
      style: parseStyle(b.style),
      avoidUnpaved: b.avoidUnpaved !== false,
      avoidPopulated: b.avoidPopulated === true,
      startAtCenter: b.startAtCenter === true,
    },
  };
}

const sendError = (res: Response, status: number, code: string, error: string) => {
  const body: ApiError = { error, code };
  res.status(status).set('Cache-Control', 'no-store').json(body);
};

/** Aborts upstream work when the client goes away before we answer. */
function clientAbort(res: Response): AbortSignal {
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  return ac.signal;
}

drivesRouter.post('/discover', async (req: Request, res: Response) => {
  const v = validateDriveRequest(req.body);
  if (!v.ok) return sendError(res, v.status, v.code, v.error);
  const priority = req.query.priority === 'background' ? 'background' : 'foreground';
  const signal = clientAbort(res);
  try {
    const response = await discoverDrives({ ...v.value, priority }, signal);
    if (signal.aborted || res.headersSent) return;
    const compact = req.query.compact === '1' || req.header('x-compact-points') === '1';
    res.set('Cache-Control', 'no-store').json(compact ? compactDriveDiscoveryResponse(response) : response);
  } catch (err) {
    if (res.headersSent || signal.aborted) return;
    const busy = err instanceof UpstreamError && (err.status === 429 || err.status === 503);
    console.error('[drives] failed:', err instanceof Error ? err.message : 'unknown error');
    sendError(
      res,
      502,
      'UPSTREAM_FAILED',
      busy
        ? 'The routing service is busy right now. Please try again in a minute.'
        : "Couldn't reach the routing service to find drives. Please try again.",
    );
  }
});
