# Throttle Coach: architecture

Moved out of AGENTS.md. Read the matching section before changing that area, and update it when behavior changes.

## Data flow & route streaming

```
CarChooser    ──setVehicle(VehicleProfile)──┐
StyleControl  ──setExhilaration─────────────┤   src/state/store.ts
RoutePlanner  ──setWaypoints → planRoutes()─┤
                                            ▼
     POST /api/routes (server: TomTom eco/fastest/thrilling + traffic, elevation)
                                            ▼
     scoreRoutes(candidates, vehicle, style, prices)  → ScoredRoute[] (best first)
     buildDrivePlan(bestRoute, vehicle, style, prices) → DrivePlan (speed profile + cues)
                                            ▼
     DrivePlanView (+ RouteMap with cue markers). Traffic auto-refresh re-runs planRoutes().
     Taking a point away clears the plan (`setWaypoints`); its map then takes clicks for the missing point.
     Moving, clearing or removing a point leaves `tripUndo` (last change only) until the points change again, the trip is
     planned or the screen changes; `undoTrip` puts the points back, and the cleared plan if no setting changed since.

Latency (see docs/audits/performance-audit.md): once the trip is complete the store prefetches routes (planRoutes joins the
in-flight job); `?stream=1` streams each candidate as NDJSON so the first route renders as a plan before the rest
(`routes.streaming`); phase 2 (`/api/routes/enrich`) is cached client-side by route geometry (`src/state/enrichmentCache.ts`, session route cache in `src/state/routeCache.ts`, persisted-settings validation in `src/state/persistedSettings.ts`, pure planning decisions in `src/state/planDecisions.ts`, public helpers re-exported from `src/state/store.ts`) and requested selected-route
first; planning runs in a Web Worker once that has loaded (`planOff` in the store, `src/engine/planWorker/`; at once on the
main thread until then and in tests), so anything may change before its answer: `planOff` then plans again.
A new plan opens on the first route to arrive. In its first 3 s it moves by itself, once, to a better one as soon as the two can be compared,
unless the user does anything first or it follows a reload (`routes.unsettled`, `src/features/plan/useSettleRoute.ts`). After that the route
on screen never swaps itself (`held` in the store): later routes, enrichment and traffic refreshes re-rank the list, and
`BetterRoute.tsx` offers the best one. Only a change of style, car or price picks the best again. The trip, step and road on
screen survive a reload (`keepTripOnLeave`, session storage); the plan is made again on that road from the routes it had (`saveRoutesForReload`: same app version, car, style and trip, under an hour old), without asking the server, and a "Current location" start on the form is located again.
Stop signs and lights come from our own US files (`server/lib/controlPacks.ts`, `npm run control-tiles`; see
docs/data-sources.md), with the unreliable public Overpass servers only as fallback; the store retries missing ones.
```

`server/lib/trafficControls/` (`match.ts`) matches each route independently, including each pass on a return trip.
At a turn the approach road takes precedence. At merges, the approach before a sign distinguishes ramp
traffic from passing traffic. A through route missing a mapped light can use two inward-facing signals on
opposite sides of the same intersection. A signalized crosswalk on a straight or turning route can also
identify a vehicle light through shared OSM junctions. A lone side-street signal is insufficient.
Direct matches take precedence. The server groups markers within 35 m of the strongest control.
The engine groups nearby controls into planned junctions (50 m) and folds destination controls into
arrival. Route comparison uses `ScoredRoute.controls` from that same analysis. The map and the lights
list retain arrival markers for awareness.

## Shell

- **Top bar:** `src/shell/TopBar.tsx` holds the setup summary (car, trip, leaving, style; on Go for a drive: car, area, mix, style), the three places (Plan a trip, Go for a drive, Your car) and the account; at ≤860px it folds into one button and a menu.
- **Screens (no router):** `store.step` picks the screen (`route` is the landing step; `vehicle` and `style` both show `CarPage`), each loaded lazily from `src/lazyScreens.ts`. Change screens with `goTo(step)` (`src/shell/goTo.ts`; `stay()` cancels one still loading), never `setStep`. Back and Forward go between the screens (`src/shell/screenHistory.ts`: one history entry each, same address; the first screen gets a spare second one when something opens over it, so that Back can close that before it leaves the site). What lies over a screen (menu, dialog, a page inside a card) closes first: register it with `useBackCloses(open, close)`; `useDismiss` and `Dialog` already do.
- **Layout:** The start screen (`RoutePlanner`) floats `.start-card` over a full-size map; the plan, Go for a drive and `CarPage` share `.ws` (`.ws-panel` on the left, `.ws-map`, `.ws-strip`; `CarPage` has `.car-main` beside the panel). The map fills the window on every screen and size with no page scroll.
- **Desktop floating cards:** `.ws-float` (`MapToggle.css`) folds cards with `EdgeTab` (`src/shell/MapToggle.tsx`; `is-map-only` / `is-strip-closed` on the screen root). `useFloatingCards.ts` centers the strip when the panel is folded or too short to reach the bottom. Scrolling cards start with `<ScrollThumb />` (`src/shell/`), taking zero width.
- **Bar dropdowns & shared panels:** Car, Trip, Leaving and Style open `CarPanel` (`src/features/vehicle/`, including fuel prices), `TripPanel` (shares form parts with the start screen via `src/features/route/TripFields.tsx`), `LeavingPanel` (one-tap times, instant plan update, "Re-check traffic") and `StyleSettings` (`StyleGauge` over `StyleControl`; gauge is pointer-only and never takes focus; start screen shows the slider alone). On Go for a drive, Area and Mix replace Trip and Leaving (`DrivesPanel.tsx`, `DrivesSummary`); the panel shows the area form only before the first search and on phones, and "Change area" opens the bar's Area.
- **Dropdown shape & budget:** On wide screens a dropdown forms one shape with its button (`BarDropdown.tsx`, `useTabMotion.ts`); on phones each unfolds under its row in the setup sheet. Shared rows and footer live in `panelParts.css`. All dropdown code loads after the start screen, whose bundle budget is nearly full.
- **Vehicle picker & car pages:** `CarPage` holds the car's tips, tuning, fuel log and model; applicable tips also appear on planned legs and in the plan's "Tips for your car" tab (`tipSpots.ts`). Changing or updating a car opens as a page inside the card (`CarPane.tsx`), never a dialog. `FindByModel` renders one `PickRow` per list (each pick opens the next); `SelectField` wraps a labeled select; `SelectMenu` floats as a popover that flips up. Hand-entered cars get "Update your car" (`UpdateCar.tsx`).
- **Transitions & motion:** "Full screen" morphs a dropdown into the start card (`src/shell/morph.ts`). Screen transitions morph the main card (`screen`) and card pages (`page` / `back`). Dropdown sections use `<Unfold>`, `<details>` fold via `Unfold.css`, lists use `unroll.ts`, rows use `.rise`, new content uses `enter()` (`src/shell/enter.ts`), and Go for a drive turns pages with `turn()` (`panelTurn.ts`). Outside phones only cards are captured while the map stays live; CSS for each morph target lives in `TopBar.css`, and any new floating card needs a name there.
- **Plan updates & controls:** Changing to a different road (`roadKey`, ignoring per-fetch route ids) morphs the strip (`profileMorph.ts`) and map line and uncovers new panel text (`PlanSweep.tsx`; `.plan-same` stays still). Style, car or traffic updates swap directly, and style changes requiring new routes wait up to 1.5 s so the road changes once. The style slider stops at each `EFFICIENCY_LEVELS` value (in-between saved values snap on load). A light more likely red than green (`plansToStop` in `src/engine/cues/controls.ts`) is drawn and worded as a stop while fuel and time stay expected values.

## Map

- **One shared map:** `MapHost` (`App.tsx`, `src/features/map/mapHost.ts`) creates the map once and each screen's `<ScreenMap>` (`LazyRouteMap.tsx`) borrows it so tiles never reload. On screen change it glides to the screen's subject (`arrive` / `glideTo` in `MapCamera.tsx`) or stays put (`backdrop` on Your car). `RouteMap`'s `covered` prop tells it what cards hide; `MapButtons` recenter calls the same `arrive` logic. (`RouteMap.tsx` splits markers, icons, tap handling, legend, shared context, and camera into `CueMarkers.tsx`, `ControlMarkers.tsx`, `mapIcons.ts`, `MapTapHandler.tsx`, `MapLegend.tsx`, `mapShared.tsx`, and `MapCamera.tsx`.)
- **Glides & tile travel:** A new point, area or set of routes glides (`glideToBounds`), never jumps. Placing a point several zoom levels in uses a multi-zoom tile travel (`travel.ts`: wheel, drag, pinch or removing the point stops it, click does not; `guardGlide` in `dissolve.ts` does the same for ordinary glides; removing one of several points mid-move or after user movement leaves the map there; drawn tiles remain behind missing tiles on arrival; far-off addresses dissolve instead).
- **Steady panning:** Tiles are drawn scaled (fractional zooms), so a map moved by part of a screen pixel wobbles. Drags, the glide after them, keyboard pans and `glideTo` all land on whole device pixels through `steadyPan.ts` (so a pan can end up to half a device pixel off its target); send any new sideways motion through `panSteadily`. Dragged pins are not rounded: their place is saved from their position.
- **Marker stacking:** Traffic controls share Leaflet's marker pane with cues and sit above ordinary cues so the light editor stays clickable at overview zoom; the selected cue and trip pins sit above controls.
- **Opening map picture:** Until the first basemap tiles load, `index.html` shows `#boot-map` (`App.css`, removed by `src/bootMap.ts`), light or dark, built from open data by `scripts/build-opening-map.ts` (never TomTom tiles: terms forbid copies). It must match `emptyView` in `mapShared.tsx` — update `App.css` when changing the opening view, start card width or sheet sizes (`bootMap.test.ts` checks alignment).
- **Backing layer & drag loading:** Under the TomTom basemap sits a soft 2-zooms-out copy (`BackingLayer.ts`, zIndex 0) that loads after `mapPainted` (never on OpenStreetMap, Save-Data or 2G). The same file loads tiles during phone drags (`loadWhileMoving`). Code inspecting "the basemap" must skip zIndex 0 (see `travel.ts` and `retryTile.ts`).
- **Relief shading:** `src/features/map/ReliefLayer.tsx` (`relief.ts`) shades hills from open elevation tiles proxied through `/api/tiles/terrain` (no upstream CORS), decoded by `src/shared/terrariumPng.ts` in `relief.worker.ts`. Never read elevation tiles back from a canvas: Brave alters pixels and produces false peaks.

## Phone sheet

- **Breakpoint:** Phone layout activates at ≤860px wide or on large landscape phones (`NARROW_QUERY` / `useIsNarrow` in `src/shell/useIsNarrow.ts`, mirrored in CSS media queries).
- **Touch-driven sheet:** One sheet sits over the map with three heights (`useSheet` + `<SheetCard>` in `src/shell/Sheet.tsx`). Its height tracks what is visible and moves via touch events—never by scrolling a transparent scroller, which iOS rejects and Chrome emulation hides. `data-peek` marks what stays visible at the lowest snap; the sheet extends behind the on-screen keyboard and the map ignores viewport resizes while typing (`src/shell/typing.ts`).
- **Layout & navigation:** The strip lives inside the sheet, and a picked drive or car section opens as an in-sheet page with a back control. From 600px wide the sheet becomes a left column. The second row holds one chip (routes, Draw an area) plus the map buttons.
- **Phone motion:** Screen transitions capture nothing and wait for nothing: the sheet glides from the previous screen's height to the shared middle height, new content fades in (`fresh` in `Sheet.css`), and the bar and map buttons stay still. Far map jumps dissolve instead of zooming (`src/features/map/dissolve.ts`, loaded late through `motion.ts`).

## Reload

- **Opening-map skip:** `public/opening-map/skip.js` skips `#boot-map` before first paint when the last visit opened at the user's location or tiles are under a day old—except on hard refresh when `skip.js` itself was re-downloaded. Raise its `?v=` in `index.html` on every change.
- **Last-screen overlay:** On reload, `src/lastScreen.ts` saves sanitized HTML (no ids, names, scripts or passwords; inline styles moved to `data-style` for CSP) in session storage on leave, and `public/opening-map/last-screen.js` overlays it inertly until the app renders the matching screen (up to 8 s, or first press/key/scroll). Raise its `?v=` in `index.html` on every change, and test on a production build (not `npm run dev`). While active, `prefersReducedMotion` is true so nothing glides underneath.
- **No blank flash:** `<html>` stays `display: none` until ready—any earlier paint drops the previous page and flashes blank (test in a real browser window across Brave/Edge, Firefox and WebKit on every screen; headless recordings can miss it). Chromium holds the old page for at most 0.5 s once paintable (`skip.js` uses `blocking=render` and stays under that budget); Firefox and Safari drop immediately so the overlay shows without waiting.
- **Style order & late state:** The build places `skip.js` after the app stylesheet (`skipScriptLast`), because reordered or cross-deploy styles break the phone sheet (so no overlay is applied after a deploy). `src/features/map/keptView.ts` restores the map position (`FitView` keeps it until `askMap()` in `mapDrawn.ts` says the user asked for another point, area, plan or list; a new user action that changes what the map is about must call it, and what the app does by itself through the same functions runs inside `unasked()`). Go for a drive restores via `keepDrivesOnLeave` (`drivesStore.ts`) and tab-cached drives; late-arriving UI elements that shift layout must also be remembered (like `lastConfig` in `sessionStore.ts` for "Sign in").

## Go for a drive (discovery)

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
     UI (`SpiritedDrives.tsx`, with `useDrivePages.ts`, `useVisibleDrives.ts`, `useAreaPicker.ts`): the panel lists the drives as rows; the picked one opens in place (DriveCard) with closed
         sections for conditions, fit, stretches, tips and maps. Road preferences and risk importance replace the list
         (PreferencesPane); the area form goes away after a search (Change area). Tabs: Nearby / Your drives.
         DriveStrip under the map shows the picked drive's heights. Phone: a sheet, where a picked drive is a page with its strip.
     "Plan this drive" → store.planDrive(drive): reuses the drive's own path and heights (kept as fixedPath) → drive plan;
         only a problem (no planner, no car, outside the US) goes through the route step
```

## Accounts & sync

Code: `src/features/account/`, `server/routes/account.ts`, D1 / local node:sqlite. Google Identity Services sign-in, opaque 30-day Bearer session tokens (stored hashed, extended with use), compare-and-set saved/driven drives & settings sync.
The Google picture's URL comes only with the sign-in answer and is kept in the device's session, never in D1; the browser loads it from
`lh3.googleusercontent.com` (the only host `isGooglePicture` and the CSP allow). A session from before that shows the initial until the next sign-in.

## Conditions & risk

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

## Vehicle personalization

Vehicle personalization (all four phases done): read `docs/vehicle-personalization.md` before changing how a car's profile,
traits or advice are built. It is the repo copy of the design doc (https://claude.ai/artifact/8xDzhXPQ84VoJnpcaPFBrd,
readable with the Claude Docs `read` tool) and records the owner's decisions and phase status. Key rules: every
`VehicleProfile` value carries `provenance`; car character (power class, redline, traction, agility, body) comes only
from `vehicleTraits` in `src/engine/vehicleData/traits.ts`; group powertrains with `src/shared/powertrain.ts` (there is an
`extended-range-ev` type) rather than comparing strings; cars without good data get standardized advice, never
precise-looking numbers built on class averages.

## Daily catalog check

The Worker's Cron Trigger (`wrangler.jsonc`, `server/lib/catalogRefresh.ts`) rebuilds the frontend through a Pages deploy hook (Worker secret `PAGES_DEPLOY_HOOK_URL`, set with `wrangler secret put`; deploys neither set nor clear it) when fueleconomy.gov is reachable and the live vehicle catalog is missing, empty or was carried over during an outage (empty/carried over: retried every other day), or is older than EPA's dataset. No push is needed for fresh EPA data.

## Server modules

One-line guide to server-side modules not detailed above (all under `server/lib/` unless noted):

- `userDataCrypto.ts`: AES-GCM at-rest encryption and key-rotation sweep for synced `settings` / `my_drives` rows — read first before touching account storage, secrets, or Worker deploys/rollbacks (see `AGENTS.md`).
- `userDb.ts`: Runtime-agnostic async DB interface bridging Cloudflare D1 and local `node:sqlite`; read when changing SQL queries or DB binding.
- `sqliteDb.ts`: Node-only `node:sqlite` implementation and migration runner (`server/index.ts` and tests only; never import from `server/app.ts` or Worker code).
- `accounts.ts`: User, hashed-session, settings, and `my_drives` compare-and-set queries on `userDb`; read when changing account persistence or sync semantics.
- `googleAuth.ts`: Zero-dependency WebCrypto RS256 verification of Google Identity Services ID tokens; read when changing Google sign-in.
- `controlTiles.ts`: Static 0.1° OSM traffic-control tile reader, bounded LRU cache, and `SharedInflight` loader fed by `controlPacks.ts` (or optional R2); read when changing control-tile loading or caching.
- `osmControlRules.ts`: Single source of truth for OSM stop-sign/light tag filters, classification, and way trimming shared by `controlTiles.ts`, `trafficControls/`, and `scripts/lib/controlTiles/tiles.ts` (rule changes require rebuilding control tiles).
- `trafficControls/`: Overpass fallback client (`overpass.ts`), spatial corridor index & chunk/edge cache (`corridor.ts`), span/query/response parsing (`parse.ts`), route matching (`match.ts`), and enrichment orchestration (`orchestrate.ts`), re-exported from `index.ts`.
- `controlTileCodec.ts`: Compact delta-encoded JSON codec and typed-array packer for control tiles (`scripts/build-control-tiles.ts` gzips compact JSON; `controlTiles.ts` unpacks JSON into typed arrays); read when changing tile serialization or memory layout.
- `routingShared.ts` (re-exporting `routingShared/{breaker,http,cache,pacer,labels,geometry,sections,estimates}.ts`): Shared HTTP with time-outs (one attempt; TomTom's single retry is in `calculateRoute`, `tomtom.ts`), circuit breaker, `TtlLru`, `SharedInflight`, pacing, road labels, geometry, and fuel helpers for routing providers (never logs URLs with keys); read before touching provider HTTP or caching.
- `routePlanner.ts`: Multi-provider route planning (`planRoutes`, TomTom → Valhalla → OSRM → synthetic fallback, elevation/control enrichment, `NoRouteError`, `partialResponse`); called by `server/routes/routing.ts`.
- `valhalla.ts`: Optional keyless Valhalla `/route` adapter (`VALHALLA_BASE_URL`); read when changing fallback routing or Valhalla support.
- `terrarium.ts`: AWS Open Data Terrarium DEM tile fetcher and 96-tile decimeter cache (shares PNG decoder with `src/shared/terrariumPng.ts`); read when changing route elevation.
- `driveConditions.ts`: TomTom live incidents, fixed-path drive delays, and 48 h busyness model for `POST /api/drives/conditions`; read when changing spirited-drive traffic conditions.
- `driveLoops.ts` & `driveHelpers.ts`: Closed loop skeletons (`loopSkeletons`, `seededLoop`, `distanceToBoxEdge`) and road-naming/geometry helpers split out of `driveDiscovery.ts` (public skeleton exports re-exported from `driveDiscovery.ts`).
- `tomtomUsage.ts`: Per-UTC-day and per-anonymous-client TomTom call accounting and daily budget tracking; read when adding or gating TomTom API calls.
- `edgeCache.ts`: Runtime-agnostic persistent cache hook bound by `worker/index.ts` (no-op on Node; never import `cloudflare:*` in `server/`); read when caching across Worker requests.
- `keepAlive.ts`: Registers trailing background promises with Cloudflare `waitUntil` (no-op on Node; keeps `cloudflare:*` out of `server/`); read when spawning fire-and-forget server work.
- `rateLimit.ts`: Per-IP token-bucket Express middleware protecting TomTom quota and public fallbacks; read when adding or tuning API routes.
- `exportCheck.ts`: Server endpoint logic for `POST /api/export-stops` (verifies Google/Apple Maps waypoints against OSRM); read when changing map-export verification.
- `vehicleCatalog.ts`: Pure helpers and ZIP/CSV parsing for the deploy-time EPA vehicle catalog (no network/FS); read when changing catalog generation or parsing.
- `vehicleCatalogSource.ts`: Lazy static catalog reader (`VEHICLE_CATALOG_URL` or local `public/vehicles/v1`) used as fallback when fueleconomy.gov fails; read when changing vehicle fallback lookup.
- `server/routes/geocode.ts`: US address search (`/api/geocode/search`), reverse geocoding (`/api/geocode/reverse`), and offline time-zone lookup (`/api/geocode/timezone`), mounted on `routingRouter`.
- `server/routes/tiles.ts`: Map & terrain tile proxy (`/api/tiles/:layer/:z/:x/:y.png`), mounted on `routingRouter`.
- `worker/index.ts`: Cloudflare Worker entry wrapping `server/app.ts` via `cloudflare:node`, binding D1/KV/secrets/packs/Cron Trigger (`catalogRefresh`) and gzipping streamed routes; read before changing bindings or Worker startup (CORS middleware and `ALLOWED_ORIGINS` live in `server/app.ts` and `wrangler.jsonc`).

## Things the compiler cannot check

- **Hand-kept copies:**
  - `public/privacy.css` repeats design palette colors in hex — update it manually when changing tokens in `src/styles/tokens.css`.
  - `public/opening-map/*.js` repeat storage keys from `src/` and require bumping their `?v=` query strings in `index.html` on every edit.
- **CSS class names depended on by JS:** search `querySelector` and `closest` before renaming a class:
  - `.sheet-grab` (`src/features/plan/PlanSweep.tsx`: its presence distinguishes a phone sheet from a desktop card)
  - `.ws-panel` (`src/features/plan/CueTimeline.tsx`)
  - `.tb-item[data-part]` (`src/features/drives/useDrivePages.ts`)
  - `.start-card, .ws-panel, .tb-popover` (`src/shell/morph.ts`)
  - `.ws-map, .start-map` (`src/shell/Sheet.tsx`)

## Ownership (parallel delegates only)

Only applies when a brief assigns parallel workstreams; solo agents may edit any file and use the table as a code map.

| Area | Paths |
|---|---|
| **Core / Shell** | `src/shell/**`, `src/lazyScreens.ts`, `src/shared/{types,api,style,units,geo,math,path,signals,priceDefaults,driveConstants}.ts`, `src/shared/fixtures/**`, `src/state/**`, `src/api/client.ts`, `src/App.{tsx,css}`, `src/main.tsx`, `src/styles/**`, `server/{app,index,loadEnv}.ts`, `server/routes/http.ts`, `server/lib/populationGridData.ts`, `scripts/**`, configs, docs |
| **A: Vehicle & Coach** | `server/routes/vehicles.ts`, `server/lib/{fueleconomy,vpic}.ts`, `src/engine/{vehicleProfile,coach}.ts`, `src/engine/vehicleData/**`, `src/features/{vehicle,coach}/**` |
| **B: Map, Routing & Traffic** | `server/routes/{routing,geocode,tiles}.ts`, `server/lib/{routePlanner,tomtom,osrm,elevation,simulatedTraffic,controlTiles,signalEstimates}.ts`, `server/lib/trafficControls/**`, `src/shared/usBoundary*.ts`, `src/features/{map,route}/**` |
| **C: Drive-plan engine** | `src/engine/{physics,routePlan,routeScoring}.ts`, `src/engine/cues/**`, `src/features/plan/**` |
| **D: Spirited drives** | `server/routes/drives.ts`, `server/lib/{driveDiscovery,driveLoops,driveHelpers,loopDetours,roadCharacter,populationGrid}.ts`, `src/engine/drives/**`, `src/features/drives/**` |

When assigned a workstream:
- Edit only your owned paths; keep existing exported signatures and treat shared contracts as read-only (list any needed optional contract field additions in your final report).
- Keep extra UI state, API helpers, new files, and co-located tests inside your owned paths; mention any added npm dependency in your final report so the coordinator resolves lockfile merges.
