/**
 * Cloudflare Worker entry: runs the same Express API (server/app.ts) through
 * Workers' Node.js HTTP server support. The frontend is served by GitHub Pages.
 * Secrets: TOMTOM_API_KEY, MAPILLARY_TOKEN (wrangler secret). Vars: ALLOWED_ORIGINS.
 */
import { httpServerHandler } from 'cloudflare:node';
import { waitUntil } from 'cloudflare:workers';
import { createApp } from '../server/app';
import { setKeepAlive } from '../server/lib/keepAlive';

// Background cache warming and trailing provider calls must outlive the response they started in.
setKeepAlive((promise) => waitUntil(promise));

createApp().listen(8080);

export default httpServerHandler({ port: 8080 });
