/**
 * Hills and valleys shaded over the basemap (any provider). Open elevation tiles come through our own server
 * (`/api/tiles/terrain`), are shaded in a Web Worker and painted on canvas tiles. Purely decorative: a tile that fails
 * to load simply leaves the map flat.
 */
import L from 'leaflet';
import { useEffect } from 'react';
import { useMap } from 'react-leaflet';
import { api } from '../../api/client';
import { prefetchDisallowed } from '../../lazyImport';
import { TERRAIN_MAX_ZOOM } from '../../shared/api';
import { loadRelief } from './reliefClient';

/** Each 256 px elevation tile covers 512 px of map: a quarter of the downloads, and softer hills. */
const TILE_PX = 512;
const ZOOM_OFFSET = 1;
/**
 * Whole-country views up to street level: closer in, streets matter and hills are bigger than the screen. The limits
 * are halves because this map settles on fractional zooms: Leaflet picks tiles by the rounded zoom but drops them by
 * the exact one, so with whole limits it would load and discard the same tiles again and again (at 16.3, say).
 */
const MIN_MAP_ZOOM = 2.5;
const MAX_MAP_ZOOM = 16.5;

export const RELIEF_ATTRIBUTION =
  '<a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank" rel="noopener noreferrer">Terrain: USGS, Mapzen</a>';

type ReliefTile = HTMLCanvasElement & { stopLoading?: () => void };

async function paint(canvas: HTMLCanvasElement, z: number, x: number, y: number, dark: boolean, signal: AbortSignal): Promise<void> {
  const url = api.tileUrl('terrain').replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
  // Absolute: the worker lives in another folder.
  const { width, height, pixels } = await loadRelief({ url: new URL(url, window.location.href).href, z, y, dark }, signal);
  if (signal.aborted) return;
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d')?.putImageData(new ImageData(pixels, width, height), 0, 0);
}

const ReliefGrid = L.GridLayer.extend({
  createTile(this: L.GridLayer & { options: { dark: boolean } }, coords: L.Coords, done: L.DoneCallback): HTMLElement {
    const canvas = document.createElement('canvas') as ReliefTile;
    const abort = new AbortController();
    canvas.stopLoading = () => abort.abort();
    paint(canvas, coords.z - ZOOM_OFFSET, coords.x, coords.y, this.options.dark, abort.signal).then(
      // An aborted tile is already gone from the map: reporting it could mark its replacement as loaded.
      () => {
        if (!abort.signal.aborted) done(undefined, canvas);
      },
      (err: Error) => {
        if (!abort.signal.aborted) done(err, canvas);
      },
    );
    return canvas;
  },
}) as unknown as new (options: L.GridLayerOptions & { dark: boolean }) => L.GridLayer;

export function ReliefLayer({ dark }: { dark: boolean }) {
  const map = useMap();
  useEffect(() => {
    // People who save data, or are on a very slow connection, keep the flat map.
    if (prefetchDisallowed() || typeof DecompressionStream === 'undefined') return;
    const layer = new ReliefGrid({
      dark,
      tileSize: TILE_PX,
      minZoom: MIN_MAP_ZOOM,
      maxZoom: MAX_MAP_ZOOM,
      maxNativeZoom: TERRAIN_MAX_ZOOM + ZOOM_OFFSET,
      // Above the basemap, below live traffic.
      zIndex: 2,
      className: 'rm-relief',
      updateWhenIdle: true,
      updateWhenZooming: false,
      keepBuffer: 1,
      attribution: RELIEF_ATTRIBUTION,
    });
    layer.on('tileunload', (e) => (e as L.TileEvent & { tile: ReliefTile }).tile.stopLoading?.());
    layer.addTo(map);
    return () => {
      layer.remove();
    };
  }, [map, dark]);
  return null;
}
