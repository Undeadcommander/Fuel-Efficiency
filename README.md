# Throttle Coach

**Live:** https://undeadcommander.github.io/Fuel-Efficiency/ · API: https://throttle-coach-api.dosely-push-worker.workers.dev/api/health

A web app that coaches you on how to drive **your specific car** efficiently, or as much fun as you like.
Pick any car (EPA fueleconomy.gov data, VIN decode, or manual entry), choose a level from **Hypermiler** to
**Exhilarating**, and plan a US route on the map. The app picks the best route for your style with **live
traffic** and tells you **where and how to accelerate, cruise, coast, and brake** along it. It re-plans as
traffic changes.

- **Personalized coaching:** advice for your powertrain (gas, turbo, hybrid, plug-in, EV, diesel) and transmission (manual, CVT, DCT, automatic), plus your expected MPG at every level.
- **Efficiency vs. exhilaration:** a 0-100 slider with five presets. It changes the route ranking (fuel / time / fun) and the driving cues. "Fun" always stays legal.
- **Route input:** type addresses, click the map, drag pins, or import your exact route as a GPX file. You can choose a future departure time in the route's own time zone.
- **Traffic-aware:** TomTom live and predicted traffic. The plan re-checks traffic every 15 minutes (paused while the tab is hidden) and tells you when the best route changes.
- **US only:** shows an "Unsupported area" banner outside the US. Points outside the US are rejected, and routes avoid crossing into Canada or Mexico.

## Run it

This machine has no system Node; use the portable Node 24 (see `AGENTS.md`):

```powershell
$env:Path = "C:\Users\david\AppData\Local\amazon-debloated-tools\node-v24.22.3-win-x64;" + $env:Path
npm install
npm run dev          # API on :8787 + web on http://localhost:5173
```

Add a TomTom key for live traffic. Copy `.env.example` to `.env` and set `TOMTOM_API_KEY` (the free tier is
enough). Without a key, the app uses OpenStreetMap routing with simulated traffic and labels it as such.

Production: `npm run build`, then `NODE_ENV=production npm start` (serves the built app and API on :8787).

Checks: `npm run typecheck`, `npm test`, `npm run build`.

## Deployment

- **Frontend:** GitHub Pages. `.github/workflows/pages.yml` runs the tests and builds with `PAGES_BASE=/Fuel-Efficiency/`, pointing at the API through the repo variable `VITE_API_BASE`. It deploys on every push to `main`.
- **API:** a Cloudflare Worker (`wrangler.jsonc`, `worker/index.ts`) running the same Express app. Deploy with `npx wrangler deploy`. The TomTom key is a Worker secret: `wrangler secret put TOMTOM_API_KEY`. `ALLOWED_ORIGINS` controls CORS.
- **Local Worker test:** put `TOMTOM_API_KEY=...` in `.dev.vars` (gitignored), then run `npm run worker:dev`.

## Data sources

| What | Source | Key |
|---|---|---|
| Vehicles | fueleconomy.gov, NHTSA vPIC (VIN) | none |
| Routing, live/predicted traffic, search, tiles | TomTom (Routing API v1, Search, Traffic, Map Display) | `TOMTOM_API_KEY` |
| Fallback routing | OSRM public demo + simulated traffic | none |
| Elevation | Open-Meteo (OpenTopoData fallback) | none; free daily quota |
| Time zones | offline (`@photostructure/tz-lookup`) | none |

## Notes

- MPG figures are in real-world (window-sticker) terms: a typical driver lands near the EPA label.
- Built with T3 Code Orchestrator V2 (parallel builders, then a parallel review round). See `ORCHESTRATOR_V2_NOTES.md`.
