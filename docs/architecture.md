# Throttle Coach: architecture

Moved out of AGENTS.md. Read the matching section before changing that area, and update it when behavior changes.

## Data flow & route streaming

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
     Taking a point away clears the plan (`setWaypoints`); its map then takes clicks for the missing point.
     Moving, clearing or removing a point leaves `tripUndo` (last change only) until the points change again, the trip is
     planned or the screen changes; `undoTrip` puts the points back, and the cleared plan if no setting changed since.

Latency (see docs/audits/performance-audit.md): once the trip is complete the store prefetches routes (planRoutes joins the
in-flight job); `?stream=1` streams each candidate as NDJSON so the first route renders as a plan before the rest
(`routes.streaming`); phase 2 (`/api/routes/enrich`) is cached client-side by route geometry and requested selected-route
first; planning runs in a Web Worker once that has loaded (`planOff` in the store, `src/engine/planWorker/`; at once on the
main thread until then and in tests), so anything may change before its answer: `planOff` then plans again.
The route on screen never swaps itself (`held` in the store): later routes, enrichment and traffic refreshes re-rank the list, and
`BetterRoute.tsx` offers the best one. Only a change of style, car or price picks the best again. The trip, step and road on
screen survive a reload (`keepTripOnLeave`, session storage); the plan is made again on that road from the routes it had (`saveRoutesForReload`: same app version, car, style and trip, under an hour old), without asking the server, and a "Current location" start on the form is located again.
Stop signs and lights come from our own US files (`server/lib/controlPacks.ts`, `npm run control-tiles`; see
docs/data-sources.md), with the unreliable public Overpass servers only as fallback; the store retries missing ones.
```

`server/lib/trafficControls.ts` matches each route independently, including each pass on a return trip.
At a turn the approach road takes precedence. At merges, the approach before a sign distinguishes ramp
traffic from passing traffic. A through route missing a mapped light can use two inward-facing signals on
opposite sides of the same intersection. A signalized crosswalk on a straight or turning route can also
identify a vehicle light through shared OSM junctions. A lone side-street signal is insufficient.
Direct matches take precedence. The server groups markers within 35 m of the strongest control.
The engine groups nearby controls into planned junctions (50 m) and folds destination controls into
arrival. Route comparison uses `ScoredRoute.controls` from that same analysis. The map and the lights
list retain arrival markers for awareness.

## Shell, screens & shared map

Shell and screens ("Open map" design, 2026-12): `src/shell/TopBar.tsx` holds the setup summary (car, trip, leaving, style;
on Go for a drive: car, area, mix, style), the three places (Plan a trip, Go for a drive, Your car) and the account; ≤860px it folds into
one button and a menu. There is no router: `store.step` picks the screen (`route` is the landing step; `vehicle` and `style`
both show `CarPage`), each a lazy chunk from `src/lazyScreens.ts`. The start screen (`RoutePlanner`) floats
`.start-card` over a full-size map; the plan, Go for a drive and `CarPage` share the `.ws` layout: `.ws-panel` (left), `.ws-map` and
`.ws-strip` (`CarPage`: `.car-main` beside the panel). The map fills the window on every screen and size, and everything else floats over it; there is no page scrolling on the map screens.
There is one map for the whole app: `MapHost` (App.tsx, `src/features/map/mapHost.ts`) makes it once and each screen's `<ScreenMap>` (`LazyRouteMap.tsx`) borrows it, so its tiles never
reload; on another screen it glides to what that screen shows (`arrive` / `glideTo` in `RouteMap.tsx`) or stays put (`backdrop`: Your car). `RouteMap`'s `covered` tells it what the cards hide. The recenter button beside + and − (`MapButtons`) goes back to what the screen's map is about, as `arrive` does. A new point, area or set of routes is reached in one calm glide (`glideToBounds`), never a jump; a point the user placed that is several zoom levels in is reached in a zoom drawn from tiles of the levels on the way (`travel.ts`; the wheel, a drag, a pinch or taking the point away stops it where it is, a click does not, and `guardGlide` in `dissolve.ts` keeps the same for an ordinary glide; taking one of several points away while the map moves, or after the user moved it, leaves it there; where the map's own tiles are missing on arrival, the drawn ones stay behind them; an address too far off the screen to zoom to dissolves instead), as Leaflet loads tiles only on arrival and its zoom would be a blur. Desktop: `.ws-float` (`MapToggle.css`), cards that fold away with the tab on their edge
(`EdgeTab` in `src/shell/MapToggle.tsx`; `is-map-only` / `is-strip-closed` on the screen's root; `useFloatingCards.ts` centers the strip when the panel
is folded or too short to reach the bottom). A card that scrolls starts with `<ScrollThumb />` (`src/shell/`), a scrollbar that takes no width.
Phone (≤860px, or a big phone on its side: `useIsNarrow`, and the same condition in the CSS): the card is one sheet over the map with three heights
(`useSheet` + `<SheetCard>` in `src/shell/Sheet.tsx`: the card is as high as what is seen of it and is moved by touch events, never by scrolling a see-through scroller, which iPhones refuse and Chrome's phone emulation hides; `data-peek` marks what stays visible at the lowest; it goes on behind the on-screen keyboard, and the map ignores the page's resizing while one types, `src/shell/typing.ts`). The strip is part of it, and
a picked drive or car section opens in it as a page with a way back. From 600px wide the sheet is a column at the left. The second row holds one chip
(routes, Draw an area) and the map's controls. `CarPage` has the car's tips, tuning, fuel log and model;
the tips that apply to a planned drive also sit on its legs and in the plan's "Tips for your car" tab (`tipSpots.ts`).
Changing or updating the car is a page inside the card it was opened from, never a dialog (`CarPane.tsx`: the start card, or Your car's section card).
Car, Trip, Leaving and Style in the bar open dropdowns: `CarPanel` (`src/features/vehicle/`; also the fuel prices), `TripPanel` (shares its form parts with the start screen through
`src/features/route/TripFields.tsx`), `LeavingPanel` (one-tap times; a plan on screen updates at once; also "Re-check traffic") and `StyleSettings` (`StyleGauge` over the slider of `StyleControl`; the
gauge is for the pointer only and never takes focus; the start screen has the slider alone). On Go for a drive the bar has Area and Mix instead of Trip and Leaving (`DrivesPanel.tsx`; `DrivesSummary` puts them in the bar);
there the panel has the area form only before the first search and on phones, and "Change area" opens the bar's Area. On wide screens a dropdown is one shape with its button and moves as one (`BarDropdown.tsx`, `useTabMotion.ts`); on phones
each unfolds under its row in the setup sheet. Their shared rows and footer are in `panelParts.css`. All of it loads after the start screen, whose size limit is nearly used up.
Cars are picked in `FindByModel` (one `PickRow` per list; each pick opens the next); a labeled select in a form is `SelectField`. `SelectMenu`'s list is a popover: it floats over its card and flips up.
Whatever opens moves with the same timing (`unroll.ts` for select lists, `.rise` for rows, `Unfold`). A car entered by hand also gets "Update your car" under "Change car" (`UpdateCar.tsx`). "Full screen" morphs the dropdown into the start card (`src/shell/morph.ts`).
Change screens with `goTo(step)` (`src/shell/goTo.ts`; `stay()` calls one off that is still waiting for its code), not `setStep`: the main card turns into the next screen's and the other cards come and go (`morph` kind `screen`; `page` / `back` turn a page inside one card). A part of a dropdown opens with `<Unfold>`. Nothing just appears: `<details>` fold through one rule in `Unfold.css`, new content comes in with `enter()` (`src/shell/enter.ts`), and Go for a drive's panel turns its pages with `turn()` (`panelTurn.ts`).
On a phone nothing is captured and nothing waits: the sheet starts at the height the last screen left it at and glides to its own (the same middle height everywhere), what is new in it fades in (`fresh` in `Sheet.css`), and the bar and the map's buttons stay still. A far jump of the map there dissolves instead of zooming (`src/features/map/dissolve.ts`, loaded late through `motion.ts`).
Elsewhere only cards are captured, the map stays live; the CSS for each kind is in `TopBar.css`, and a new card over the map needs a name there. A new road on the plan (`roadKey`, which ignores route ids: they change on every fetch) also moves the
strip's lines (`profileMorph.ts`) and the map's line, and uncovers the panel's new text from the top (`PlanSweep.tsx`; `.plan-same`, the buttons and tabs, stays still). Any other new plan (style, car, traffic) is simply there, and after a style change that needs other routes the store
waits up to 1.5 s for them so the road changes once.
The style slider has one stop per level in `EFFICIENCY_LEVELS`; saved in-between values snap to the nearest on load.
A light more likely red than green (`plansToStop` in `src/engine/cues/controls.ts`) is drawn as a stop in the plan's speeds
and worded as one; fuel and time stay expected values.
Traffic controls share Leaflet's marker pane with cues. Controls sit above ordinary cues so the light editor
stays clickable at overview zoom. The selected cue and trip pins take precedence over controls.
Until the first basemap tiles are there, `index.html` shows a picture of the opening map (`#boot-map`; placed in `App.css`, taken away by `src/bootMap.ts`),
light or dark, drawn from open data by `scripts/build-opening-map.ts` (never from TomTom's map: its terms forbid keeping copies). It has to line up with
`emptyView` in `RouteMap.tsx`: change the opening view, the start card's width or the sheet's sizes, and change `App.css` with it (`bootMap.test.ts` checks the numbers).
`public/opening-map/skip.js` leaves the picture out before the first paint when the last visit opened at the user's location, or its tiles are under a day old. Not when `skip.js` itself had to be downloaded: the browser's cache is then empty (hard refresh), and the picture shows as on a first visit. Raise its `?v=` in `index.html` with every change.
After a reload the last screen itself, whichever it was, is back at the first paint: `src/lastScreen.ts` keeps the app's HTML (no ids, names, scripts or passwords) in session storage on leaving, and
`public/opening-map/last-screen.js` lays it over the app, inert, until the app shows the same (8 s at most, or the first press, key or scroll). The page's CSP forbids style attributes in HTML, so they travel as `data-style`.
The map itself starts where the user had moved it (`src/features/map/keptView.ts`), whether or not that picture is used; `FitView` (`kept`) then leaves it there for whatever comes back by itself (the plan, the drives, a newer location), until the user does something that moves it.
Until it is ready `<html>` is `display: none`: anything painted before, even a background, makes the browser drop the old page and flash blank (only a real window shows that, headless recordings mislead).
Chromium holds the old page for half a second at most once it may paint: `skip.js` keeps it from painting until the script and its styles are there (`blocking=render`), and the wait for images stays under that. Firefox and Safari drop it at once, so there it is shown without waiting.
The build puts `skip.js` behind the app's stylesheet (`skipScriptLast`): styles in another order break the phone's sheet, and so would another version's, so it adds none after a deploy. "Go for a drive" comes back from
`keepDrivesOnLeave` (`drivesStore.ts`) and the drives cached in the tab. Anything that arrives late and moves the page must be remembered too (as `lastConfig` in `sessionStore.ts` does for "Sign in"). Test changes in Brave or Edge, Firefox and WebKit, on every screen.
Raise its `?v=` in `index.html` with every change. Not in `npm run dev`: test it on a build. While it is up, `prefersReducedMotion` is true, so nothing glides in underneath.
Under the TomTom basemap lies a soft copy of it two zooms out (`BackingLayer.ts`, zIndex 0), which shows where a fast move or a zoom out gets ahead of the sharp tiles. It comes after the first view (`mapPainted`), never on
OpenStreetMap, Save-Data or 2G. The same file loads tiles during a drag on phones (`loadWhileMoving`), where Leaflet itself waits until the map stands still. Code that looks for "the basemap" must skip it (zIndex 0; its tile numbers are offset): see `travel.ts` and `retryTile.ts`.
Every map shades the hills over the basemap (`src/features/map/ReliefLayer.tsx`, `relief.ts`): open elevation tiles through
`/api/tiles/terrain` (the source sends no CORS headers), decoded by `src/shared/terrariumPng.ts` and shaded in a Web Worker (`relief.worker.ts`). Never read them back from a
canvas: Brave alters those pixels, which turns into false peaks.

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
     UI (`SpiritedDrives.tsx`): the panel lists the drives as rows; the picked one opens in place (DriveCard) with closed
         sections for conditions, fit, stretches, tips and maps. Road preferences and risk importance replace the list
         (PreferencesPane); the area form goes away after a search (Change area). Tabs: Nearby / Your drives.
         DriveStrip under the map shows the picked drive's heights. Phone: a sheet, where a picked drive is a page with its strip.
     "Plan this drive" → store.planDrive(drive): exact path as fixedPath → route step → drive plan
```

## Accounts & sync

Code: `src/features/account/`, `server/routes/account.ts`, D1 / local node:sqlite. Google Identity Services sign-in, opaque 30-day Bearer session tokens (stored hashed, extended with use), compare-and-set saved/driven drives & settings sync.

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

