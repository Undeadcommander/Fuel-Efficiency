# Throttle Coach: agent guide

A web app that coaches drivers on how to drive **their specific car** efficiently, with a user-chosen
**efficiency ↔ exhilaration** level. It plans US routes with **live traffic** and gives **where/how to
accelerate, cruise, coast and brake** along the route. Routing works only inside the United States, and the app
tells the user when they are in an unsupported area.

## Environment (this machine)

- Portable Node 24 (`C:\Users\david\AppData\Local\amazon-debloated-tools\node-v24.22.3-win-x64`) is on Windows User `PATH`. If an inherited shell lacks `node`/`npm`, prepend it:
  - PowerShell: `$env:Path = "C:\Users\david\AppData\Local\amazon-debloated-tools\node-v24.22.3-win-x64;" + $env:Path`
  - Git Bash: `export PATH="/c/Users/david/AppData/Local/amazon-debloated-tools/node-v24.22.3-win-x64:$PATH"`
- `npm install` (a fresh worktree needs it), `npm run dev` (API :8787 + Vite :5173 with an `/api` proxy),
  `npm test`, `npm run typecheck`, `npm run build`.
- For map, CSS, layout, or interaction changes, visually verify in a real browser via the `playwright` MCP (headless Edge) in addition to Vitest.
- `TOMTOM_API_KEY` lives in `.env` (gitignored, see `.env.example`), and local Worker secrets live in `.dev.vars` (gitignored). Never commit keys or send them to the browser.
  New git worktrees do not inherit gitignored files automatically; the T3 `Install deps & env` worktree setup script copies `.env` and `.dev.vars` from the main checkout when missing.
  Without a key the server must fall back to OpenStreetMap routing (OSRM) plus **simulated** traffic, labeled as such.
- **Deployments:** Pushing to `main` deploys only the frontend, never the API. The frontend is **Cloudflare Pages**
  at https://throttle-coach.pages.dev/ (Git-connected project `throttle-coach`, branch `main`, root `/`). Build
  command `npm ci && npm run typecheck && npm test && npm run catalog && npm run build`, output `dist`, env
  `NODE_VERSION=22` and `VITE_API_BASE=<Worker URL>`. Security and cache headers (CSP, nosniff, Referrer-Policy,
  Cache-Control) live in `public/_headers`; a new browser-side origin (API, tiles, images) must be added to its CSP.
  GitHub Pages was retired on 2026-12-09; there is no GitHub Actions deploy any more.
  Whenever deploying/pushing changes, **always update the Cloudflare Worker too** (`npm run worker:deploy`) so the
  live API stays in sync with the frontend (CORS headers, new endpoints, wire format). Worker CORS takes exact
  origins in `ALLOWED_ORIGINS` (`wrangler.jsonc`); Pages preview URLs (`<hash>.throttle-coach.pages.dev`) are
  intentionally not allowed.

## Stack

Vite + React 19 + TypeScript (strict) · Zustand store · Leaflet / react-leaflet · Express 5 API proxy (run by `tsx`) ·
Vitest (+ Testing Library, jsdom per file via `// @vitest-environment jsdom`).

## Architecture & data flow

```
VehiclePicker ──setVehicle(VehicleProfile)──┐
StyleSelector ──setExhilaration/prefs───────┤   src/state/store.ts (parent)
RoutePlanner  ──setWaypoints → planRoutes()─┤
                                            ▼
     POST /api/routes (server: TomTom eco/fastest/thrilling + traffic, elevation)
                                            ▼
     scoreRoutes(candidates, vehicle, style, prices)  → ScoredRoute[] (best first)
     buildDrivePlan(bestRoute, vehicle, style, prices) → DrivePlan (speed profile + cues)
                                            ▼
     DrivePlanView (+ RouteMap with cue markers). Traffic auto-refresh re-runs planRoutes().

Latency (see docs/performance-audit.md): once the trip is complete the store prefetches routes (planRoutes joins the
in-flight job); `?stream=1` streams each candidate as NDJSON so the first route renders as a plan before the rest
(`routes.streaming`); phase 2 (`/api/routes/enrich`) is cached client-side by route geometry and requested selected-route
first; style/price/light edits re-score in a Web Worker (`src/engine/planWorker/`, sync fallback in tests).
```

Spirited drives (the ★ entry beside the steps):

```
SpiritedDrives (area: center + radius, or a box dragged on the map → DriveArea.bounds; avoidPopulated from preferences)
     ──api.discoverDrives──▶ POST /api/drives/discover
     server: loop skeletons (inside the box when drawn; with avoidPopulated, re-aimed and slid away from towns using
             the 2020 Census density grid in server/lib/populationGrid.ts) → route (TomTom thrilling, else OSRM)
             (OSRM: waypoints first moved onto the most through-road-like nearby road; TomTom: 3 loops at a time,
              loops finish on OSRM if TomTom is rate-limited mid-search)
             → loopDetours: waypoints snapped into neighborhoods/dead ends are moved onto the through road and re-routed;
               loops that still detour are dropped
             → whole-loop scan for neighborhood cut-throughs: TomTom probes a bypass and adds a waypoint on it;
               long/heavy neighborhood use drops the loop, the rest ranks lower
             → elevation → RoadCharacter (+ populatedShare) + highlights → best by funScore
             (avoidPopulated: loops through towns are dropped; a built-up area returns the quietest loops + a warning)
     client: personalizeDrives(drives, vehicle, style, prices, signals, prefs) → DriveFit[] (car-specific fit, tips,
             cautions, fuel; preferences add bounded practical factors, never the fun/fuel weight)
             → filterByPreferences (drive time, out-and-back) → shown cards. Presets + Fine-tune panel persist per device.
     "Plan this drive" → store.planDrive(drive): exact path as fixedPath → route step → drive plan
```

Vehicle personalization (in progress): read `docs/vehicle-personalization.md` before changing how a car's profile,
traits or advice are built. It is the repo copy of the design doc (https://claude.ai/artifact/8xDzhXPQ84VoJnpcaPFBrd,
readable with the Claude Docs `read` tool) and records the owner's decisions and phase status. Key rules: every
`VehicleProfile` value carries `provenance`; car character (power class, redline, traction, agility, body) comes only
from `vehicleTraits` in `src/engine/vehicleData/traits.ts`; group powertrains with `src/shared/powertrain.ts` (there is an
`extended-range-ev` type) rather than comparing strings; cars without good data get standardized advice, never
precise-looking numbers built on class averages.

## Ownership (parallel workstreams; edit only what you own)

| Owner | Files |
|---|---|
| **Parent** (contracts, shell) | `src/shared/types.ts`, `src/shared/api.ts`, `src/shared/style.ts`, `src/shared/units.ts`, `src/shared/geo.ts`, `src/shared/signals.ts`, `src/shared/fixtures/**`, `src/state/**`, `src/api/client.ts`, `src/App.tsx`, `src/App.css`, `src/main.tsx`, `src/styles/**`, `server/app.ts`, `server/index.ts`, `server/lib/populationGridData.ts` (generated by `scripts/build-population-grid.mjs`), `scripts/**`, `package.json`*, configs, docs |
| **A: Vehicle & Coach** | `server/routes/vehicles.ts`, `server/lib/fueleconomy.ts`, `server/lib/vpic.ts`, `src/engine/vehicleProfile.ts`, `src/engine/coach.ts`, `src/engine/vehicleData/**`, `src/features/vehicle/**`, `src/features/coach/**` |
| **B: Map, Routing & Traffic** | `server/routes/routing.ts`, `server/lib/tomtom.ts`, `server/lib/osrm.ts`, `server/lib/elevation.ts`, `server/lib/simulatedTraffic.ts`, `server/lib/gpx.ts`, `server/lib/trafficControls.ts`, `server/lib/signalEstimates.ts`, `src/shared/usBoundary.ts`, `src/shared/usBoundaryData.ts`, `src/features/map/**`, `src/features/route/**` |
| **C: Drive-plan engine** | `src/engine/physics.ts`, `src/engine/routePlan.ts`, `src/engine/routeScoring.ts`, `src/engine/cues/**`, `src/features/plan/**` |
| **D: Spirited drives** | `server/routes/drives.ts`, `server/lib/driveDiscovery.ts`, `server/lib/loopDetours.ts`, `server/lib/roadCharacter.ts`, `server/lib/populationGrid.ts`, `src/engine/drives/**`, `src/features/drives/**` |

\* Workstreams may `npm install` a dependency if truly needed. Mention it in the final report, because the parent
resolves `package.json` / `package-lock.json` merges.

Rules:
- **Keep every exported signature** of the stub you replace (the store and other workstreams call it).
- Parent-owned contracts are read-only. If you truly need a new **optional** field, add it at the end of the
  interface with `// added by <workstream>` and list it in your final report.
- Need extra UI state? Keep it local (component state or a small store inside your feature dir).
- Need an extra API helper? Put it in your feature dir (e.g. `src/features/route/api.ts`), not `src/api/client.ts`.
- New files go inside your owned paths. Tests sit beside the code (`*.test.ts` / `*.test.tsx`).

## Conventions

- **Units**: SI internally (m, s, m/s, kg, L, kWh). Show US units (mi, mph, gal, MPG/MPGe, ft) via `src/shared/units.ts`.
- **Style semantics** come only from `src/shared/style.ts` (`styleToWeights`, `styleDynamics`, `EFFICIENCY_LEVELS`).
- **Safety**: never recommend exceeding the posted limit, racing, or unsafe following/cornering. "Fun" means
  more engaging roads, brisker (legal) acceleration, and carrying momentum. Every "fun" cue still has to be legal and sane.
- **Design**: use the CSS tokens in `src/styles/tokens.css` and the utilities in `src/styles/global.css`
  (`.card .stack .row .btn .btn.primary .chip .badge.{eco,fun,ok,warn,danger,info} .alert.{info,warn,danger} .field .input .select .kpi .panel .grid-2 .grid-3 .muted .subtle .eyebrow`).
  Feature CSS goes in a `.css` file beside the feature, imported by its component. Never hard-code colors.
  Cue colors are `--cue-<kind>`. Light and dark must both work.
- **Responsive**: usable at 360px wide with no horizontal page scroll. Keyboard accessible, with labeled inputs.
- **Errors**: every network UI has loading, empty and error states. Server errors use the `ApiError` JSON shape.
- **Quality bar**: `npm run typecheck`, `npm test`, and `npm run build` all pass before you finish.
