/**
 * Map tile proxy endpoints (contract: src/shared/api.ts), mounted on routingRouter.
 *
 *   GET /api/tiles/:layer/:z/:x/:y.png -> image/png (TomTom; 404 without a key. `terrain`: open elevation data, no key)
 */
import { Router, type Request, type Response } from 'express';
import { TERRAIN_MAX_ZOOM, type TileLayer } from '../../src/shared/api';
import { UpstreamError } from '../lib/routingShared';
import { fetchTerrainTile } from '../lib/terrarium';
import { fetchTomTomTile, tomtomKey } from '../lib/tomtom';
import { clientAbort, sendError } from './http';

export const tilesRouter = Router();

const TILE_LAYERS: readonly TileLayer[] = ['basemap', 'basemap-night', 'traffic-flow', 'traffic-incidents', 'terrain'];

function parseTile(params: Record<string, string | undefined>): { layer: TileLayer; z: number; x: number; y: number } | undefined {
  const layer = params.layer as TileLayer;
  if (!TILE_LAYERS.includes(layer)) return undefined;
  const [z, x, y] = [params.z, params.x, params.y].map((s) => (s !== undefined && /^\d{1,8}$/.test(s) ? Number(s) : NaN));
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > (layer === 'terrain' ? TERRAIN_MAX_ZOOM : 22)) return undefined;
  const n = 2 ** z;
  if (x < 0 || y < 0 || x >= n || y >= n) return undefined;
  return { layer, z, x, y };
}

tilesRouter.get('/tiles/:layer/:z/:x/:y.png', async (req: Request, res: Response) => {
  const t = parseTile(req.params as Record<string, string>);
  if (!t) return sendError(res, 400, 'BAD_REQUEST', 'Invalid tile address.');
  if (t.layer === 'terrain') {
    // The map drops tiles it has moved past: stop fetching those.
    const signal = clientAbort(res);
    try {
      const png = await fetchTerrainTile(t.z, t.x, t.y, signal);
      if (signal.aborted) return;
      // Public elevation data that never changes: any cache may keep it.
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return void res.end(png);
    } catch (err) {
      if (signal.aborted) return;
      const status = err instanceof UpstreamError && err.status === 404 ? 404 : 502;
      return sendError(res, status, 'UPSTREAM_FAILED', 'Terrain tile unavailable.');
    }
  }
  if (!tomtomKey()) return sendError(res, 404, 'TILES_UNAVAILABLE', 'Map tiles need a TomTom API key; use OpenStreetMap tiles instead.');
  const traffic = t.layer.startsWith('traffic');
  // Basemaps have their own night layer; `theme` only changes traffic overlays.
  const dark = traffic && req.query.theme === 'dark';
  const maxAge = traffic ? 60 : 86_400;
  try {
    // TomTom tiles are fetched per request and never cached server-side or at a shared edge (TomTom terms §11.4);
    // `private` lets only this viewer's own browser keep them.
    const tile = await fetchTomTomTile(t.layer, t.z, t.x, t.y, dark);
    res.setHeader('Content-Type', tile.contentType);
    res.setHeader('Cache-Control', `private, max-age=${maxAge}`);
    res.end(tile.body);
  } catch (err) {
    const status = err instanceof UpstreamError && err.status === 404 ? 404 : 502;
    sendError(res, status, 'UPSTREAM_FAILED', 'Map tile unavailable.');
  }
});
