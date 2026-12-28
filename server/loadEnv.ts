/**
 * Loads `.env` at module evaluation time for the local Node server (`server/index.ts`).
 * Must be imported before `./app` and any server lib/route module so import-time env reads
 * (`TOMTOM_QPS_LIMIT`, `PHOTON_BASE_URL`, `OSRM_BASE_URL`) see values from `.env`.
 */
try {
  process.loadEnvFile();
} catch {
  // No .env file: TomTom features fall back to simulated traffic.
}

export {};
