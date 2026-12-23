import { loadEnv, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { buildVersion } from './scripts/buildVersion.ts';
import { startupSizeLimit } from './scripts/startupSize.ts';

const API_PORT = Number(process.env.API_PORT ?? 8787);

/**
 * Injects `<link rel="preconnect">` + `dns-prefetch` for the API origin into index.html when VITE_API_BASE is set at
 * build time (Cloudflare Pages build -> Cloudflare Worker). Same-origin builds (unset) get nothing.
 */
function apiPreconnect(apiBase: string): Plugin {
  return {
    name: 'throttle-api-preconnect',
    transformIndexHtml() {
      let href: string;
      try {
        href = new URL(apiBase.trim()).origin; // preconnect is per origin; drop any path
      } catch {
        return;
      }
      if (!/^https?:/i.test(href)) return;
      return [
        { tag: 'link', attrs: { rel: 'preconnect', href, crossorigin: '' }, injectTo: 'head-prepend' },
        { tag: 'link', attrs: { rel: 'dns-prefetch', href }, injectTo: 'head-prepend' },
      ];
    },
  };
}

/** Same as VEHICLE_CATALOG_DIR in src/shared/vehicleCatalog.ts (kept literal: the config loads without app sources). */
const CATALOG_DIR = 'vehicles/v1';

/**
 * Production builds start downloading the static vehicle catalog index (`vehicles/v1/index.json`, built at deploy time)
 * from the HTML, in parallel with the app's JS: the year menu is then filled on first render instead of one round trip
 * after it (about 0.3 s sooner on a slow phone). `crossorigin` matches fetch()'s default credentials mode, so the app's
 * own request reuses this download. Low priority keeps it from competing with the CSS and entry chunks. The dev server
 * has no catalog, so it gets no hint.
 */
function catalogPreload(): Plugin {
  let base = '/';
  return {
    name: 'throttle-catalog-preload',
    apply: 'build',
    configResolved(config) {
      base = config.base.endsWith('/') ? config.base : `${config.base}/`;
    },
    transformIndexHtml() {
      return [
        {
          tag: 'link',
          attrs: { rel: 'preload', href: `${base}${CATALOG_DIR}/index.json`, as: 'fetch', crossorigin: '', fetchpriority: 'low' },
          injectTo: 'head',
        },
      ];
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const apiBase = process.env.VITE_API_BASE ?? env.VITE_API_BASE ?? '';
  return {
    // Root by default (Cloudflare Pages). Set PAGES_BASE only to host under a subpath, e.g. /Fuel-Efficiency/.
    base: process.env.PAGES_BASE ?? '/',
    plugins: [react(), apiPreconnect(apiBase), catalogPreload(), buildVersion(), startupSizeLimit(170)],
    build: {
      rolldownOptions: {
        output: {
          // Long-cached vendor chunks that rarely change, separate from app code. The react group must out-rank the
          // map group, or react lands in vendor-map and the lazy map chunk becomes an eager dependency of the entry.
          codeSplitting: {
            groups: [
              { name: 'vendor-map', test: /node_modules[\\/](leaflet|react-leaflet|@react-leaflet)[\\/].*\.m?js$/, priority: 5 },
              { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler|zustand)[\\/]/, priority: 10 },
            ],
          },
        },
      },
    },
    server: {
      port: Number(process.env.WEB_PORT ?? 5173),
      proxy: { '/api': `http://localhost:${API_PORT}` },
    },
    test: {
      environment: 'node',
      include: ['src/**/*.test.{ts,tsx}', 'server/**/*.test.ts', 'tests/unit/**/*.test.{ts,tsx}'],
      setupFiles: ['./vitest.setup.ts'],
      // Tests mock same-origin `/api/...` URLs. Cloudflare Pages exposes VITE_API_BASE to the whole build command
      // (tests included), so pin it empty here or the API client would call the real Worker URL instead.
      env: { VITE_API_BASE: '' },
    },
  };
});
