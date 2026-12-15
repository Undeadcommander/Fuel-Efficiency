/**
 * Spirited-drive discovery (WORKSTREAM D, server).
 * POST /api/drives/discover    body DriveDiscoveryRequest  -> DriveDiscoveryResponse
 * POST /api/drives/conditions  body DriveConditionsRequest -> DriveConditionsResponse (live traffic + busyness model)
 */
import { Router, type Request, type Response } from 'express';
import { compactDriveDiscoveryResponse } from '../../src/shared/compactRoute';
import { DRIVE_RADIUS_LIMITS_M, MAX_CONDITIONS_DRIVES, MAX_CONDITIONS_PATH_POINTS, MAX_DRIVE_SEEDS, type ApiError } from '../../src/shared/api';
import { boxAreaStart, driveAreaFromBounds, haversineM, inBounds, isValidBounds } from '../../src/shared/geo';
import { DEFAULT_STYLE, withExhilaration } from '../../src/shared/style';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import type {
  DriveArea,
  DriveConditionsDrive,
  DriveConditionsRequest,
  DriveDiscoveryRequest,
  DriveSeed,
  DrivingStyle,
  GeoBounds,
  LatLng,
  VehicleProfile,
} from '../../src/shared/types';
import { driveConditions, startDiscoveryConditions } from '../lib/driveConditions';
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

/**
 * Road-tile seeds that are usable: 2-4 points each, all inside the searched area (a little slack for a circle) and
 * the US. Anything else is dropped, not refused: seeds only help, and a search without them still works.
 */
export function parseSeeds(raw: unknown, area: DriveArea): DriveSeed[] {
  if (!Array.isArray(raw)) return [];
  const out: DriveSeed[] = [];
  for (const s of raw.slice(0, MAX_DRIVE_SEEDS * 2)) {
    if (out.length >= MAX_DRIVE_SEEDS) break;
    const pts = (s as Partial<DriveSeed> | null)?.points;
    if (!Array.isArray(pts) || pts.length < 2 || pts.length > 4) continue;
    const points = pts.map(parseLatLng);
    if (!points.every((p): p is LatLng => Boolean(p) && isInUnitedStates(p!))) continue;
    const inside = (p: LatLng) => (area.bounds ? inBounds(p, area.bounds, 0.02) : haversineM(p, area) <= area.radiusM * 1.05);
    if (!points.every(inside)) continue;
    const name = (s as Partial<DriveSeed>).name;
    out.push({ points: points.map((p) => ({ lat: p.lat, lng: p.lng })), ...(typeof name === 'string' && name.trim() ? { name: name.trim().slice(0, MAX_LABEL) } : {}) });
  }
  return out;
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
      seeds: parseSeeds(b.seeds, area),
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
  // The area's traffic incidents are looked up while the loops are searched, so the drives arrive with them.
  const conditionsJob = startDiscoveryConditions(v.value.area, signal);
  try {
    const found = await discoverDrives({ ...v.value, priority }, signal);
    if (signal.aborted || res.headersSent) return conditionsJob.cancel();
    const conditions = conditionsJob.finish(found.drives);
    const response = conditions ? { ...found, conditions } : found;
    const compact = req.query.compact === '1' || req.header('x-compact-points') === '1';
    res.set('Cache-Control', 'no-store').json(compact ? compactDriveDiscoveryResponse(response) : response);
  } catch (err) {
    conditionsJob.cancel();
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

type ConditionsValidation =
  | { ok: true; value: DriveConditionsDrive[]; liveOnly: boolean }
  | { ok: false; status: number; code: string; error: string };

const finiteNonNeg = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const share = (v: unknown): number => {
  const n = finiteNonNeg(v);
  return n === undefined ? 0 : Math.min(1, n);
};

export function validateConditionsRequest(body: unknown): ConditionsValidation {
  const fail = (error: string, code = 'BAD_REQUEST'): ConditionsValidation => ({ ok: false, status: 400, code, error });
  if (!body || typeof body !== 'object') return fail('Send a JSON conditions request.');
  const raw = (body as Partial<DriveConditionsRequest>).drives;
  if (!Array.isArray(raw) || raw.length === 0) return fail('Send at least one drive to check.');
  if (raw.length > MAX_CONDITIONS_DRIVES) return fail(`Check at most ${MAX_CONDITIONS_DRIVES} drives at a time.`);
  const drives: DriveConditionsDrive[] = [];
  const ids = new Set<string>();
  for (const d of raw as unknown[]) {
    if (!d || typeof d !== 'object') return fail('Each drive needs an id and a path.');
    const o = d as Partial<DriveConditionsDrive>;
    const id = typeof o.id === 'string' ? o.id.trim().slice(0, 80) : '';
    if (!id || ids.has(id)) return fail('Each drive needs a unique id.');
    ids.add(id);
    if (!Array.isArray(o.path) || o.path.length < 2) return fail('Each drive needs a path of at least 2 points.');
    if (o.path.length > MAX_CONDITIONS_PATH_POINTS) return fail(`A drive path may have at most ${MAX_CONDITIONS_PATH_POINTS} points.`);
    const path: LatLng[] = [];
    for (const p of o.path) {
      const ll = parseLatLng(p);
      if (!ll) return fail('A drive path has an invalid point.');
      path.push(ll);
    }
    // Like discovery, the start must be in the US. A loop's path may still graze the border (border roads), which
    // must not cost every drive its traffic check.
    if (!isInUnitedStates(path[0])) {
      return fail('A drive starts outside the United States. Conditions are available only inside the US.', 'OUTSIDE_US');
    }
    drives.push({
      id,
      path,
      lengthM: finiteNonNeg(o.lengthM) ?? 0,
      travelTimeS: finiteNonNeg(o.travelTimeS) ?? 0,
      motorwayShare: share(o.motorwayShare),
      urbanShare: share(o.urbanShare),
    });
  }
  return { ok: true, value: drives, liveOnly: (body as Partial<DriveConditionsRequest>).liveOnly === true };
}

drivesRouter.post('/conditions', async (req: Request, res: Response) => {
  const v = validateConditionsRequest(req.body);
  if (!v.ok) return sendError(res, v.status, v.code, v.error);
  const signal = clientAbort(res);
  try {
    const response = await driveConditions(v.value, signal, Date.now(), { liveOnly: v.liveOnly });
    if (signal.aborted || res.headersSent) return;
    res.set('Cache-Control', 'no-store').json(response);
  } catch (err) {
    if (res.headersSent || signal.aborted) return;
    console.error('[conditions] failed:', err instanceof Error ? err.message : 'unknown error');
    sendError(res, 502, 'UPSTREAM_FAILED', "Couldn't check traffic for these drives. Please try again.");
  }
});
