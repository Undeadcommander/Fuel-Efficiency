# Throttle Coach: agent guide

A web app that coaches drivers on how to drive **their specific car** efficiently, with a user-chosen
**efficiency ↔ exhilaration** level. It plans US routes with **live traffic** and gives **where/how to
accelerate, cruise, coast and brake** along the route. Routing works only inside the United States, and the app
tells the user when they are in an unsupported area.

## Environment (this machine)

- Portable Node 24 (`C:\Users\david\AppData\Local\amazon-debloated-tools\node-v24.22.3-win-x64`) is on Windows User `PATH`. If an inherited shell lacks `node`/`npm`, prepend it:
  - PowerShell: `$env:Path = "C:\Users\david\AppData\Local\amazon-debloated-tools\node-v24.22.3-win-x64;" + $env:Path`
  - Git Bash: `export PATH="/c/Users/david/AppData/Local/amazon-debloated-tools/node-v24.22.3-win-x64:$PATH"`
- `npm install` (a fresh worktree needs it; `npm run control-tiles` too, for stop signs and lights), `npm run dev` (API :8787 + Vite :5173 with an `/api` proxy),
  `npm test`, `npm run typecheck`, `npm run build`.
- For map, CSS, layout, or interaction changes, visually verify in a real browser via the `playwright` MCP (headless Edge) in addition to Vitest.
- `TOMTOM_API_KEY` lives in `.env` (gitignored, see `.env.example`), and local Worker secrets live in `.dev.vars` (gitignored). Never commit keys or send them to the browser.
  New git worktrees do not inherit gitignored files automatically; the T3 `Install deps & env` worktree setup script copies `.env` and `.dev.vars` from the main checkout when missing.
  Without a key the server must fall back to OpenStreetMap routing (OSRM) plus **simulated** traffic, labeled as such.
- **Deployments:** Pushing to `main` deploys both halves automatically. The frontend is **Cloudflare Pages**
  at https://throttle-coach.pages.dev/ (Git-connected project `throttle-coach`, branch `main`, root `/`). Build
  command `npm ci && npm run typecheck && npm test && npm run catalog && npm run road-tiles && npm run build`, output `dist`, env
  `NODE_VERSION=22` and `VITE_API_BASE=<Worker URL>`. Security and cache headers (CSP, nosniff, Referrer-Policy,
  Cache-Control) live in `public/_headers`; a new browser-side origin (API, tiles, images) must be added to its CSP.
  GitHub Pages was retired on 2026-12-09; there is no GitHub Actions deploy any more.
  The API Worker `throttle-coach-api` deploys through **Workers Builds** (connected to the same repo, branch `main`;
  build `npm ci && npm run typecheck && npm test`, deploy `npm run worker:deploy`, which also applies D1 migrations;
  env `NODE_VERSION=22`; preview builds for other branches off), so
  the live API stays in sync with the frontend (CORS headers, new endpoints, wire format). After a push, check that
  both the Pages build and the Worker build succeeded; if the Worker build failed, deploy it by hand with
  `npm run worker:deploy`. The dashboard settings can drift from this file: check them through the Cloudflare API.
  **Daily catalog check:** the Worker's Cron Trigger (`wrangler.jsonc`, `server/lib/catalogRefresh.ts`) rebuilds the
  frontend through a Pages deploy hook (Worker secret `PAGES_DEPLOY_HOOK_URL`, set with `wrangler secret put`; deploys
  neither set nor clear it) when fueleconomy.gov is reachable and the live vehicle catalog is missing, empty or was
  carried over during an outage (empty/carried over: retried every other day), or is older than EPA's dataset. No push is needed for fresh EPA data.
  Worker CORS takes exact
  origins in `ALLOWED_ORIGINS` (`wrangler.jsonc`); Pages preview URLs (`<hash>.throttle-coach.pages.dev`) are
  intentionally not allowed.
- **Account data encryption: read before deploying, rolling back, or touching `USER_DATA_KEY`.** Synced account data
  (`settings` / `my_drives` rows in D1) is encrypted at rest with the Worker secret `USER_DATA_KEY`
  (`server/lib/userDataCrypto.ts`, since 2026-12-17).
  - **Never roll the Worker back** (`wrangler rollback`, dashboard "Rollback", or redeploying an older commit) to a
    version from before encryption (anything without `server/lib/userDataCrypto.ts`). Old code can't read encrypted rows:
    every signed-in sync fails until you roll forward again. Fix forward instead.
  - **Never replace or delete the key.** A secret can't be read back, and without the key the stored data is
    unreadable for good. The owner keeps a backup outside the repo. To rotate, move the old key to `USER_DATA_KEY_OLD`
    first (the background sweep then re-encrypts rows to the new key; drop the old key only once no row names it, see
    the header of `userDataCrypto.ts`). Writes never overwrite a row sealed under an unknown key.
  - `USER_DATA_KEY_REQUIRED=1` in `wrangler.jsonc` turns accounts off (503) without a valid key, so the secret must
    exist before a Worker deploy; `npm run worker:deploy` refuses to run while it is missing
    (`scripts/check-worker-secrets.mjs`). Never set the key in `wrangler.jsonc` vars or print it.

## Stack

Vite + React 19 + TypeScript (strict) · Zustand store · Leaflet / react-leaflet · Express 5 API proxy (run by `tsx`) ·
Vitest (+ Testing Library, jsdom per file via `// @vitest-environment jsdom`).

## Architecture & data flow

```
CarChooser    ──setVehicle(VehicleProfile)──┐
StyleControl  ──setExhilaration─────────────┤   src/state/store.ts (parent)
RoutePlanner  ──setWaypoints → planRoutes()─┤
                                            ▼
     POST /api/routes (server: TomTom eco/fastest/thrilling + traffic, elevation)
                                            ▼
     scoreRoutes(candidates, vehicle, style, prices)  → ScoredRoute[] (best first)
     buildDrivePlan(bestRoute, vehicle, style, prices) → DrivePlan (speed profile + cues)
                                            ▼
     DrivePlanView (+ RouteMap with cue markers). Traffic auto-refresh re-runs planRoutes().

Latency (see docs/audits/performance-audit.md): once the trip is complete the store prefetches routes (planRoutes joins the
in-flight job); `?stream=1` streams each candidate as NDJSON so the first route renders as a plan before the rest
(`routes.streaming`); phase 2 (`/api/routes/enrich`) is cached client-side by route geometry and requested selected-route
first; planning runs in a Web Worker once that has loaded (`planOff` in the store, `src/engine/planWorker/`; at once on the
main thread until then and in tests), so anything may change before its answer: `planOff` then plans again.
Stop signs and lights come from our own US files (`server/lib/controlPacks.ts`, `npm run control-tiles`; see
docs/data-sources.md), with the unreliable public Overpass servers only as fallback; the store retries missing ones.
```

Shell and screens ("Open map" design, 2026-12): `src/shell/TopBar.tsx` holds the setup summary (car, trip, leaving, style;
on Go for a drive: car, area, mix, style), the three places (Plan a trip, Go for a drive, Your car) and the account; ≤860px it folds into
one button and a menu. There is no router: `store.step` picks the screen (`route` is the landing step; `vehicle` and `style`
both show `CarPage`), each a lazy chunk from `src/lazyScreens.ts`. The start screen (`RoutePlanner`) floats
`.start-card` over a full-size map; the plan, Go for a drive and `CarPage` share the `.ws` layout: `.ws-panel` (left), `.ws-map` and
`.ws-strip` (`CarPage`: `.car-main` beside the panel). The map fills the window on every screen and size, and everything else floats over it; there is no page scrolling on the map screens.
There is one map for the whole app: `MapHost` (App.tsx, `src/features/map/mapHost.ts`) makes it once and each screen's `<ScreenMap>` (`LazyRouteMap.tsx`) borrows it, so its tiles never
reload; on another screen it glides to what that screen shows (`arrive` / `glideTo` in `RouteMap.tsx`) or stays put (`backdrop`: Your car). `RouteMap`'s `covered` tells it what the cards hide. The recenter button beside + and − (`MapButtons`) goes back to what the screen's map is about, as `arrive` does. Desktop: `.ws-float` (`MapToggle.css`), cards that fold away with the tab on their edge
(`EdgeTab` in `src/shell/MapToggle.tsx`; `is-map-only` / `is-strip-closed` on the screen's root; `useFloatingCards.ts` centers the strip when the panel
is folded or too short to reach the bottom). A card that scrolls starts with `<ScrollThumb />` (`src/shell/`), a scrollbar that takes no width.
Phone (≤860px, or a big phone on its side: `useIsNarrow`, and the same condition in the CSS): the card is one sheet over the map with three heights
(`useSheet` + `<SheetCard>` in `src/shell/Sheet.tsx`: native scrolling with scroll snapping, `data-peek` marks what stays visible at the lowest). The strip is part of it, and
a picked drive or car section opens in it as a page with a way back. From 600px wide the sheet is a column at the left. The second row holds one chip
(routes, Draw an area) and the map's controls. `CarPage` has the car's tips, tuning, fuel log and model;
the tips that apply to a planned drive also sit on its legs and in the plan's "Tips for your car" tab (`tipSpots.ts`).
Changing or updating the car is a page inside the card it was opened from, never a dialog (`CarPane.tsx`: the start card, or Your car's section card).
Car, Trip and Leaving in the bar open dropdowns (`CarPanel` in `src/features/vehicle/`; `TripPanel`, sharing its form parts with the start screen through
`src/features/route/TripFields.tsx`). A car entered by hand also gets "Update your car" under "Change car" (`UpdateCar.tsx`). "Full screen" morphs the dropdown into the start card (`src/shell/morph.ts`).
Change screens with `goTo(step)` (`src/shell/goTo.ts`; `stay()` calls one off that is still waiting for its code), not `setStep`: the main card turns into the next screen's and the other cards come and go (`morph` kind `screen`; `page` / `back` turn a page inside one card). A part of a dropdown opens with `<Unfold>`.
Only cards are captured, the map stays live; the CSS for each kind is in `TopBar.css`, and a new card over the map needs a name there. A new road on the plan (`roadKey`, which ignores route ids: they change on every fetch) also moves the
strip's lines (`profileMorph.ts`) and the map's line, and uncovers the panel's new text from the top (`PlanSweep.tsx`; `.plan-same`, the buttons and tabs, stays still). Any other new plan (style, car, traffic) is simply there, and after a style change that needs other routes the store
waits up to 1.5 s for them so the road changes once.
The style slider has one stop per level in `EFFICIENCY_LEVELS`; saved in-between values snap to the nearest on load.
A light more likely red than green (`plansToStop` in `src/engine/cues/controls.ts`) is drawn as a stop in the plan's speeds
and worded as one; fuel and time stay expected values.
Every map shades the hills over the basemap (`src/features/map/ReliefLayer.tsx`, `relief.ts`): open elevation tiles through
`/api/tiles/terrain` (the source sends no CORS headers), decoded by `src/shared/terrariumPng.ts` and shaded in a Web Worker (`relief.worker.ts`). Never read them back from a
canvas: Brave alters those pixels, which turns into false peaks.

Spirited drives ("Go for a drive" in the UI):

```
SpiritedDrives (area: center + radius, or a box dragged on the map → DriveArea.bounds; avoidPopulated from preferences)
     browser: prefetches static 0.5° road tiles (/road-tiles/v1/<key>.json, built offline from OSM via
              scripts/build-road-tiles.ts and unpacked at deploy time by `npm run road-tiles`), picks up to 4
              spatially distinct curvy stretches as DriveDiscoveryRequest.seeds (0 ms added latency: only already-loaded
              tiles seed the request; areas without tiles fall back to regular skeletons)
     ──api.discoverDrives──▶ POST /api/drives/discover
     server: loop skeletons (seeded loops through req.seeds first, leaving ≥2 regular exploratory slots; inside the box
             when drawn; with avoidPopulated, re-aimed and slid away from towns using the 2020 Census density grid in
             server/lib/populationGrid.ts) → route (TomTom thrilling, else OSRM)
             (OSRM: waypoints first moved onto the most through-road-like nearby road; TomTom: 4 loops at a time,
              loops finish on OSRM if TomTom is rate-limited mid-search)
             → loopDetours: waypoints snapped into neighborhoods/dead ends are moved onto the through road and re-routed;
               loops that still detour are dropped
             → whole-loop scan for neighborhood cut-throughs: TomTom probes a bypass and adds a waypoint on it;
               long/heavy neighborhood use drops the loop, the rest ranks lower
             → elevation → RoadCharacter (+ populatedShare) + highlights → best by funScore
             (avoidPopulated: loops through towns are dropped; a built-up area returns the quietest loops + a warning)
     client: personalizeDrives(drives, vehicle, style, prices, signals, prefs, taste) → DriveFit[] (car-specific fit,
             tips, cautions, fuel; preferences and optional "Your taste" add bounded practical factors, never the
             fun/fuel weight)
             → filterByPreferences (drive time, out-and-back) → hideHighRisk / hideMostlyDriven filters → shown cards.
             Scenic stops near each drive (findNearbyScenicStops) show on cards and as markers on RouteMap.
             Driven overlap (drivenOverlap.ts): ~40 m grid hash of driven paths shows "N% roads you've driven" on cards.
             Accounts & sync (src/features/account/, server/routes/account.ts, D1 / local node:sqlite): Google Identity
             Services sign-in, opaque 30-day Bearer session tokens (stored hashed, extended with use), compare-and-set saved/driven drives & settings sync.
     UI (`SpiritedDrives.tsx`): the panel lists the drives as rows; the picked one opens in place (DriveCard) with closed
         sections for conditions, fit, stretches, tips and maps. Road preferences and risk importance replace the list
         (PreferencesPane); the area form folds away after a search (Change area). Tabs: Nearby / Your drives.
         DriveStrip under the map shows the picked drive's heights. Phone: a sheet, where a picked drive is a page with its strip.
     "Plan this drive" → store.planDrive(drive): exact path as fixedPath → route step → drive plan
```

Spirited-drive conditions & risk (`src/features/drives/conditions/`, engine in `src/engine/drives/safety/`):

```
No added latency: nothing that can start earlier waits for the drives.
  weather: Open-Meteo from the BROWSER (multi-model gfs/ecmwf/icon, past 48 h + next 50 h; CSP allows it), points
           from the search AREA (areaWeather.ts, 10 min cache), started by drivesStore.search alongside discovery;
           api.weather.gov's gridded forecast (nwsForecast.ts) stands in when Open-Meteo fails or is over its limit
  alerts:  api.weather.gov from the browser, same area cache
  traffic: /discover starts TomTom incident details over the area with the loop search (traffic API, not the routing
           pacer; one lookup per area per 2 min, shared with the variant prefetch) and returns them + busyness as
           DriveDiscoveryResponse.conditions (pendingLive) when ready in time;
           then POST /api/drives/conditions {liveOnly} adds the live fixed-path delay per drive (9-stop fallback on
           CANNOT_RESTORE_BASEROUTE). Without seed conditions (late lookup, old result, Refresh) the endpoint does both.
           Discovery's thrilling routes carry no live traffic, so the per-drive check is still needed. Keyless = simulated.
conditionsStore (per discover response, 10 min cache) holds the three sources, seeded in a layout effect so the cards
  paint with their risk.
useDriveRisks → rawRiskTimeline (now + each hour, 48 h) per drive: Weather/Traffic/Light/Road & car 0-100 each, then
  weighRisk by preset × user importance (safetyStore; a weight change only re-weighs); severe hazards (ice, thunder,
  fog, closure, flooding, NWS driving warning) force High. Risk is display-only: it never changes the fun/fit ranking
  ("Hide high-risk" filter only).
  Tires: owner setting, else class-typical (sports → summer, everything else incl. trucks → all-season), always labeled.
```

Vehicle personalization (all four phases done): read `docs/vehicle-personalization.md` before changing how a car's profile,
traits or advice are built. It is the repo copy of the design doc (https://claude.ai/artifact/8xDzhXPQ84VoJnpcaPFBrd,
readable with the Claude Docs `read` tool) and records the owner's decisions and phase status. Key rules: every
`VehicleProfile` value carries `provenance`; car character (power class, redline, traction, agility, body) comes only
from `vehicleTraits` in `src/engine/vehicleData/traits.ts`; group powertrains with `src/shared/powertrain.ts` (there is an
`extended-range-ev` type) rather than comparing strings; cars without good data get standardized advice, never
precise-looking numbers built on class averages.

## Ownership (parallel delegates only)

This section applies only when the work is split between parallel delegates and your brief assigns you a workstream;
then edit only what you own. An agent working alone may edit any file the task needs, and can read the table as a map of the code.

| Owner | Files |
|---|---|
| **Parent** (contracts, shell) | `src/shell/**`, `src/lazyScreens.ts`, `src/shared/types.ts`, `src/shared/api.ts`, `src/shared/style.ts`, `src/shared/units.ts`, `src/shared/geo.ts`, `src/shared/signals.ts`, `src/shared/fixtures/**`, `src/state/**`, `src/api/client.ts`, `src/App.tsx`, `src/App.css`, `src/main.tsx`, `src/styles/**`, `server/app.ts`, `server/index.ts`, `server/lib/populationGridData.ts` (generated by `scripts/build-population-grid.mjs`), `scripts/**`, `package.json`*, configs, docs |
| **A: Vehicle & Coach** | `server/routes/vehicles.ts`, `server/lib/fueleconomy.ts`, `server/lib/vpic.ts`, `src/engine/vehicleProfile.ts`, `src/engine/coach.ts`, `src/engine/vehicleData/**`, `src/features/vehicle/**`, `src/features/coach/**` |
| **B: Map, Routing & Traffic** | `server/routes/routing.ts`, `server/lib/tomtom.ts`, `server/lib/osrm.ts`, `server/lib/elevation.ts`, `server/lib/simulatedTraffic.ts`, `server/lib/trafficControls.ts`, `server/lib/signalEstimates.ts`, `src/shared/usBoundary.ts`, `src/shared/usBoundaryData.ts`, `src/features/map/**`, `src/features/route/**` |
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
  (`.card .stack .row .btn .btn.primary .chip .badge.{eco,fun,ok,warn,danger,info} .alert.{info,warn,danger} .field .input .select .kpi .panel .grid-2 .grid-3 .muted .subtle .eyebrow .pill .link-row .text-link .float-card .float-btn .ws*`), and the shared controls in `src/shell/`
  (`Dialog`, `RadioSeg`, `SwitchRow`, `icons`).
  Feature CSS goes in a `.css` file beside the feature, imported by its component. Never hard-code colors.
  Cue colors are `--cue-<kind>`. Light and dark must both work.
- **Responsive**: usable at 360px wide with no horizontal page scroll. Keyboard accessible, with labeled inputs.
- **Errors**: every network UI has loading, empty and error states. Server errors use the `ApiError` JSON shape.
- **Quality bar**: `npm run typecheck`, `npm test`, and `npm run build` all pass before you finish. The build fails when the
  startup download, or that plus the start screen's form and map, passes its size limit (`startupSizeLimit` in `vite.config.ts`): load code the first screen does not need
  with `import()`, and raise the limit only on purpose.
