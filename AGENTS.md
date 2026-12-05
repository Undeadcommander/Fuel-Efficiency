# Throttle Coach: agent guide

A web app that coaches drivers on how to drive **their specific car** efficiently, with a user-chosen
**efficiency ↔ exhilaration** level. It plans US routes with **live traffic** and gives **where/how to
accelerate, cruise, coast and brake** along the route. Routing works only inside the United States, and the app
tells the user when they are in an unsupported area.

## Environment (this machine)

- No system Node. Prepend the portable Node 24 to PATH in every shell command:
  - PowerShell: `$env:Path = "C:\Users\david\AppData\Local\amazon-debloated-tools\node-v24.22.3-win-x64;" + $env:Path`
  - Git Bash: `export PATH="/c/Users/david/AppData/Local/amazon-debloated-tools/node-v24.22.3-win-x64:$PATH"`
- `npm install` (a fresh worktree needs it), `npm run dev` (API :8787 + Vite :5173 with an `/api` proxy),
  `npm test`, `npm run typecheck`, `npm run build`.
- `TOMTOM_API_KEY` lives in `.env` (gitignored, see `.env.example`). Never commit keys or send them to the browser.
  Without a key the server must fall back to OpenStreetMap routing (OSRM) plus **simulated** traffic, labeled as such.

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
```

Spirited drives (the ★ entry beside the steps):

```
SpiritedDrives (area: center + radius, or a box dragged on the map → DriveArea.bounds) ──api.discoverDrives──▶ POST /api/drives/discover
     server: loop skeletons (inside the box when drawn) → route (TomTom thrilling, else OSRM)
             (OSRM: waypoints first moved onto the most through-road-like nearby road; TomTom: 3 loops at a time,
              loops finish on OSRM if TomTom is rate-limited mid-search)
             → loopDetours: waypoints snapped into neighborhoods/dead ends are moved onto the through road and re-routed;
               loops that still detour are dropped
             → whole-loop scan for neighborhood cut-throughs: TomTom probes a bypass and adds a waypoint on it;
               long/heavy neighborhood use drops the loop, the rest ranks lower
             → elevation → RoadCharacter + highlights → best by funScore
     client: personalizeDrives(drives, vehicle, style, prices) → DriveFit[] (car-specific fit, tips, cautions, fuel)
     "Plan this drive" → store.planDrive(drive): exact path as fixedPath → route step → drive plan
```

## Ownership (parallel workstreams; edit only what you own)

| Owner | Files |
|---|---|
| **Parent** (contracts, shell) | `src/shared/types.ts`, `src/shared/api.ts`, `src/shared/style.ts`, `src/shared/units.ts`, `src/shared/geo.ts`, `src/shared/signals.ts`, `src/shared/fixtures/**`, `src/state/**`, `src/api/client.ts`, `src/App.tsx`, `src/App.css`, `src/main.tsx`, `src/styles/**`, `server/app.ts`, `server/index.ts`, `package.json`*, configs, docs |
| **A: Vehicle & Coach** | `server/routes/vehicles.ts`, `server/lib/fueleconomy.ts`, `server/lib/vpic.ts`, `src/engine/vehicleProfile.ts`, `src/engine/coach.ts`, `src/engine/vehicleData/**`, `src/features/vehicle/**`, `src/features/coach/**` |
| **B: Map, Routing & Traffic** | `server/routes/routing.ts`, `server/lib/tomtom.ts`, `server/lib/osrm.ts`, `server/lib/elevation.ts`, `server/lib/simulatedTraffic.ts`, `server/lib/gpx.ts`, `server/lib/trafficControls.ts`, `server/lib/signalEstimates.ts`, `src/shared/usBoundary.ts`, `src/shared/usBoundaryData.ts`, `src/features/map/**`, `src/features/route/**` |
| **C: Drive-plan engine** | `src/engine/physics.ts`, `src/engine/routePlan.ts`, `src/engine/routeScoring.ts`, `src/engine/cues/**`, `src/features/plan/**` |
| **D: Spirited drives** | `server/routes/drives.ts`, `server/lib/driveDiscovery.ts`, `server/lib/loopDetours.ts`, `server/lib/roadCharacter.ts`, `src/engine/drives/**`, `src/features/drives/**` |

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
