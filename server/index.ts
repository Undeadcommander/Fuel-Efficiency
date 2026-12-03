/** Server entry point. PARENT-OWNED. Loads .env (if present), then listens. */
import { createApp } from './app';

try {
  process.loadEnvFile();
} catch {
  // No .env file: TomTom features fall back to simulated traffic.
}

const port = Number(process.env.API_PORT ?? 8787);
createApp().listen(port, () => {
  const mode = process.env.TOMTOM_API_KEY ? 'TomTom live traffic' : 'simulated traffic (no TOMTOM_API_KEY)';
  console.log(`Throttle Coach API on http://localhost:${port} · ${mode}`);
});
