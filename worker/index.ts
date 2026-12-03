/**
 * Cloudflare Worker entry: runs the same Express API (server/app.ts) through
 * Workers' Node.js HTTP server support. The frontend is served by GitHub Pages.
 * Secrets: TOMTOM_API_KEY (wrangler secret). Vars: ALLOWED_ORIGINS.
 */
import { httpServerHandler } from 'cloudflare:node';
import { createApp } from '../server/app';

createApp().listen(8080);

export default httpServerHandler({ port: 8080 });
