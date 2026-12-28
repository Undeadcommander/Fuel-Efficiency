# Performance audit: Throttle Coach (2026-12-08)

> **Historical (December 2026):** kept for context; the single 852 KB bundle and other bottlenecks measured here have since been resolved.

The goal: every action should feel instant. This report lists every slowdown found, with measurements where
they were possible, ranked by how much waiting the user actually feels. Section 9 tracks what was fixed.

## 0. Method

- **Live API timings** come from a benchmark script against the deployed Cloudflare Worker
  (`throttle-coach-api…workers.dev`) and the local dev API. Each run used a cold, jittered trip.
- **Client compute timings** come from running `scoreRoutes` / `buildDrivePlan` in Node on a real LA→Las Vegas
  response (4 candidates, 3.5k–7.5k points each). A mid-range phone is roughly 3–5× slower than these numbers.
- **Code findings** come from four parallel read-only audits: map, server routing, client state and compute, and
  bundle, vehicle and drives. Each finding was then spot-checked.

## 1. Headline measurements (live Worker)

| Action | Time the user waits | Notes |
|---|---|---|
| Phase-1 routes, SF→San Jose | **0.37 s** | `enrich=none`, all flavors |
| Phase-1 routes, LA→Las Vegas | **3.8 s** | waits for the slowest TomTom flavor |
| — eco flavor alone (LA→LV) | 2.0 s | first usable route, but held back… |
| — fastest flavor alone | 3.2 s | |
| — thrilling flavor alone | **4.4 s** | …until this one finishes |
| Full route + enrichment, SF→SJ | **5.5 s** (12.9 s on the local API) | elevation + Overpass stop signs/lights + signal estimates |
| Full route + enrichment, LA→LV | **13.9 s** (17.5 s local) | |
| Phase-2 enrich alone | 0.8–4.0 s (warm) and up to ~8 s (cold) | Overpass soft/hard deadline 6 s / 8 s |
| Spirited-drive discovery (25 km) | **3.9 s** live, 6.5 s local | plus a full background prefetch of the other variant |
| Geocode search | 0.48 s | plus a 250 ms debounce |
| Vehicle menus (years→makes→models→options) | 0.1–0.25 s **each, serially** | 4 round trips, about 0.7–1 s cold |
| Map tile through the Worker | 0.11–0.42 s per tile | TomTom terms forbid shared caching |
| Re-score after a style, price or light change (LA→LV) | **400 ms** cold / 50–90 ms warm (desktop Node) | main thread, so 0.25–1.5 s of jank on phones |
| Initial JS bundle | **852 KB (299 KB gzip), one chunk** | no code splitting at all |

## 2. Route acquisition: the biggest waits

1. **The response waits for the slowest TomTom call.** `planWithTomTom` awaits `Promise.allSettled` over
   fastest, eco and thrilling (`server/routes/routing.ts:427`). The first usable route usually exists 1–2 s before
   the response is sent. *Fix:* stream candidates as each flavor settles (NDJSON), and render the first one at once.
2. **Nothing starts until "Plan my drive" is pressed.** With a car chosen and both ends filled in, the app sits
   idle until the click, and then the user waits the whole 0.4–4.4 s. *Fix:* speculatively prefetch routes as soon
   as the trip inputs are complete (debounced). Pressing the button then joins the in-flight request or gets an
   instant cache hit.
3. **Refresh is single-phase.** `canTwoPhase = … && !isRefresh` (`src/state/store.ts:365`). A traffic refresh or
   a style-triggered refetch waits for elevation plus Overpass (up to about 8 s) before updating anything.
   *Fix:* use two phases for refresh too.
4. **Phase-2 enrichment is one all-candidates call.** The selected route's stop signs and lights wait for every
   candidate's Overpass chunks (`store.ts:380`). *Fix:* enrich the selected route first, then the others.
5. **TomTom hang path is about 30 s.** `ROUTE_TIMEOUT_MS = 15_000` plus one retry on timeout (`server/lib/tomtom.ts:43,274-300`),
   then OSRM starts only afterwards. *Fix:* shorter timeout, no retry on timeout, fall back sooner.
6. **Phase-2 critical path is a waterfall.** R2 control-tile reads are awaited before any Overpass call is planned,
   at 4 concurrent reads (`trafficControls.ts:2550-2563`, `r2Controls.ts:20`). Their time also eats the Overpass budget.
   *Fix:* raise R2 concurrency and overlap the reads.
7. **Overpass chunks are cached only per isolate.** On the Worker every cold isolate re-queries Overpass for the
   same corridor (`trafficControls.ts:470`). *Fix:* persist parsed chunks to the R2 cache bucket. This is OSM data,
   so shared caching is allowed.
8. **OpenTopo elevation fallback runs batches serially** (`elevation.ts:226-236`). *Fix:* run them in parallel
   (the pacer already spaces the starts).
9. **Elevation prewarm duplicates work.** It runs once per candidate with different sample spacing
   (`routing.ts:644` vs `:727`), so cache keys miss. This applies only to the single-phase path.
10. **OSM fallback waterfalls.** Valhalla then OSRM run serially (12 s timeouts each), snap then re-route, and up
    to 4 serial `followPathWithOsrm` attempts for GPX (about 50 s worst case).

## 3. Client compute (main-thread jank)

1. **Every style, price or light edit re-scores every candidate on the main thread** (`store.ts:570-580`):
   `scoreRoutes` runs `planSpeeds` plus control deltas per candidate, then `buildDrivePlan` and `generateCues`.
   Measured at 400 ms cold and 50–90 ms warm on desktop. *Fix:* run it in a Web Worker so the UI never blocks.
2. **Price inputs re-score on every keystroke** (`App.tsx:361-386`, no debounce).
3. **Phase-2 merge re-runs the full score and plan** (`store.ts:406,412`) on the main thread.
4. **`generateCues` hot loops**: O(lights × stops) scans (`generate.ts:798-808`), `[...maneuvers].reverse()` per
   twisty piece (`:962`), and stops and slows re-sorted on every call (`:285`).
5. **`CoachPanel` runs `compareLevels` twice** per committed style (`CoachPanel.tsx:43-44`, `coach.ts:1025`).
6. **Broad subscriptions**: `RoutePlanner` subscribes to all of `routes` (`RoutePlanner.tsx:80`), and
   `DrivePlanView` reads about 20 fields without `useShallow`, so the whole plan screen and its map re-render on
   any change.
7. **ProfileChart hover** re-renders the whole SVG on each pointer move (`ProfileChart.tsx:66`).

## 4. Map

1. **OSM tiles load, then get thrown away, on every map mount.** `useMapProviders` starts with `tomtom: false`
   even when `/api/health` has already resolved (`mapEnv.ts:19-29`). The OSM layer mounts, requests a full
   viewport from `tile.openstreetmap.org`, then unmounts for the TomTom layer. The result is a visible flash and
   doubled tile traffic. *Fix:* read the resolved health synchronously, and draw no basemap until it is known.
2. **The traffic-flow overlay doubles tile requests** and competes with the basemap for connections on first
   paint (`RouteMap.tsx:349-358`). *Fix:* start the overlay only after the basemap's first load.
3. **Tile fade-in and small keep buffer.** The default 200 ms fade on every tile, and `keepBuffer` 2, mean tiles
   pop in late while panning. *Fix:* no fade, and a larger keep buffer.
4. **Full-resolution traffic slices.** Traffic overlays slice unthinned `route.points` (`RouteMap.tsx:516-517`),
   which bypasses the 4000-point cap. *Fix:* slice the thinned positions.
5. **The map subtree re-renders on parent renders.** A new `routes` array every render (`DrivePlanView.tsx:161`),
   inline handlers (`RoutePlanner.tsx:170-171`, `RouteMap.tsx:413`), and `RouteMap` not memoized together
   re-bind Leaflet listeners.
6. **Viewport churn on every pan.** `setView(readViewport(map))` on each `moveend` creates new bounds and re-runs
   the O(N) cue and control filters, and `thinEvenly` picks a different marker subset on each pan (mount/unmount
   churn) (`RouteMap.tsx:609-613`, `geometry.ts:136`).
7. **Unthrottled draw-mode `pointermove`** sets React state on every event (`RouteMap.tsx:868-871`).
8. **Active cue `flyTo` (0.6 s) then a fixed 650 ms popup timer** (`RouteMap.tsx:652-661`).
9. **Per-marker `drop-shadow` filter** on up to 80 control markers (`RouteMap.css:246-253`).

## 5. Startup and bundle

1. **One 852 KB chunk.** `App.tsx` statically imports every step (drives, plan, route), plus Leaflet,
   react-leaflet, the QR encoder and the cue engine. Nothing is lazy. *Fix:* split per step and per vendor, then
   prefetch the other chunks on idle so step switches stay instant.
2. **Preconnect is injected from JS after the bundle evaluates** (`main.tsx:12-20`). *Fix:* emit it in
   `index.html` so TLS to the API starts in parallel with the bundle download.
3. **The US boundary data (65 KB) is eager.** The store needs it, so it stays, but it now ships in a cacheable
   chunk.

## 6. Vehicle picker

1. **Four serial menu round trips** with no prefetch (`FindByModel.tsx:23-29`). *Fix:* prefetch the next level,
   and keep a stale-while-revalidate browser cache of the menus so repeat visits are instant.
2. **Long worst-case stalls.** fueleconomy.gov uses an 8 s timeout with 2 retries (`fueleconomy.ts:17,23`), so
   about 24 s before an error.
3. **VIN decode is serial**: vPIC, then makes, then models, then options (`vpic.ts:288-301`).

## 7. Spirited drives

1. **Repeat searches are never cached on the TomTom path** (`driveDiscovery.ts:1164-1166`), so the same search
   costs 6–12 s again. *Fix:* a browser-side result cache. A server-side cross-user cache is not allowed under
   TomTom's terms.
2. **Elevation tail grace holds the response up to 4 s** (`driveDiscovery.ts:1245-1260`).
3. **TomTom loop calls use 8 s timeouts plus a retry** before the OSM pass starts (`:125`, `tomtom.ts:285-294`).
4. **Background prefetch of the other variant** competes with foreground calls for the 4-QPS TomTom limiter
   (`drivesStore.ts:257-270`).
5. **The OSRM pacer serializes loop calls at 1.05 s each** (`:134`). This is the floor on the public demo server.

## 8. Hard limits (not fixable in code)

- **TomTom terms (§11.4)** forbid shared server or edge caching of routes and tiles. Caching may only be
  per-user (browser).
- **TomTom compute time** for long routes (2–4 s for LA→LV) is upstream. It is hidden by streaming and by
  prefetching on input.
- **Overpass etiquette**: 1 call per second per mirror stays. Persistent chunk caching removes most repeat calls.

## 9. Fix tracker

| Area | Fix | Status |
|---|---|---|
| Routes | `POST /api/routes?stream=1` streams each candidate as NDJSON the moment its TomTom call settles. The client renders the first route as a plan immediately ("Comparing more route options" while the rest arrive). LA→LV: first route at about 2.3 s instead of 5.4 s locally. | Done |
| Routes | Speculative prefetch 350 ms after the trip becomes complete (car + valid US stops). Pressing Plan joins the in-flight request or gets an instant cache hit, and phase 2 is warmed too. | Done |
| Routes | Phase-2 enrichment is cached by route geometry, so a refresh or revisit on the same roads reuses stop signs, lights and elevation with no request. The first streamed route is enriched immediately, the selected route on its own first. | Done |
| Routes | Refresh is now two-phase, and a style-triggered refetch never waits for Overpass. | Done |
| Server | TomTom route timeout 15 s → 9 s with no retry on timeout (hang path about 30 s → 9 s). R2 control reads at 12 concurrent. Parsed Overpass chunks are persisted to the edge cache (`ovp:v1:`, 7 days, OSM data only), so cold isolates skip Overpass. Overpass budgets are measured from Overpass start. OpenTopo batches run in parallel. GPX follow-path is capped at 10 s total. | Done |
| Server | `/api/routes/enrich` has its own rate-limit bucket (no TomTom cost), so split enrichment and prefetch never starve plan requests. | Done |
| Compute | Re-scoring after style, price or light edits runs in a module Web Worker (`src/engine/planWorker/`), with a sync fallback. Price inputs are debounced at 250 ms. `generateCues` hot loops are indexed. `compareLevels` runs once. ProfileChart hover is rAF-coalesced and memoized. | Done |
| Map | No OSM-then-TomTom double load (health cached, no basemap until known). No tile fade, `keepBuffer` 4, traffic overlay deferred until the basemap loads. Traffic slices are thinned. `RouteMap` memoized with stable handlers and `useShallow` selectors. Quantized viewport bounds. rAF-coalesced draw mode. 0.35 s flyTo with the popup on `moveend`. `box-shadow` instead of `filter`. | Done |
| Startup | Lazy step screens with idle prefetch of every chunk, plus vendor-react and vendor-map chunks. Startup JS is about 199 KB gzip, down from 299 KB, and Leaflet is no longer on the critical path. Preconnect is emitted in `index.html`. | Done |
| Vehicle | Stale-while-revalidate menu cache (memory + localStorage, 7 days). The next menu level is prefetched. Menus have a 4 s timeout with 1 retry. VIN guesses run in parallel. Menus send `Cache-Control: public, max-age=86400`. | Done |
| Drives | Browser result cache (30 min, sessionStorage), so repeat searches are instant. Old results stay visible (dimmed) during a new search. Background prefetch is delayed 1.5 s and aborted by foreground searches. Elevation tail grace 4 s → 1.5 s. TomTom wave timeout 8 s → 5 s. An early OSM pass starts if the first TomTom wave yields nothing. | Done |
| Startup | The start form is preloaded from `index.html` (`firstScreenPreload` in `scripts/startupSize.ts`) and needs about 10 KB gzip beyond the startup files, not 129 KB: the map loads beside it (`LazyRouteMap.tsx`), the US border data (46 KB) once there is a point to check (`usBoundaryLazy.ts`), GPX import when opened. The build also limits form + map. The map is deliberately not preloaded: on slow 2G that kept the form waiting (48 s instead of 34 s). The vehicle catalog loads after the page, and only when no car is saved. | Done |
| Map | Relief tiles are downloaded, decoded and shaded in a Web Worker (`relief.worker.ts`, main-thread fallback). At 4x CPU slowdown they no longer lengthen frames while zooming. None on Save-Data or 2G. | Done |
| Server | Control tiles stay in memory as flat arrays (`packTile`), and only what lies along the routes is unpacked (`NearRoutes`). New York trip: about 450 ms, never cached and about 100 MB peak, now 75 ms cold, 33 ms warm and 43-77 MB. | Done |
| Compute | All planning (first plan, streamed and refreshed routes, added stop signs, picked routes, found drives) runs in the plan worker once it has loaded (`planOff` in `store.ts`); until then on the main thread, so a slow link never waits for it. Anything changed meanwhile is planned again before it shows. Routes, car and light settings go over once each: a fresh copy would miss every engine cache. At 4x CPU slowdown a Newark to Brooklyn plan held the main thread for 0.6 s instead of 4.5 s (longest 0.35 s instead of 2 s). | Done |
| Compute | Checked light settings are not checked again for every route (`sanitizeSignalSettings`): with 2,000 custom lights a plan took 12 s, now 0.15 s. | Done |
| Startup | Speculative loading also stops below 0.4 Mbit/s or above 600 ms round trip (`prefetchDisallowed`): browsers may report "3g" there. There, routes are still fetched once the trip is complete, but not their stop signs and hills; with Save-Data neither is. On slow 2G a returning user's map came at 74 s, now at 51 s. | Done |
| Weather | After Open-Meteo's 429 it is left alone for a while (1 min, 20 min or 1 h, by the limit it names); if it has not started answering in 3 s, the National Weather Service is asked as well. | Done |
| Startup | With a saved car, the next screens' code (about 150 KB) waits until the map has drawn, at most 6 s (`mapDrawn.ts`, `prefetchLikelyNext`). Returning phone visitors (1.6 Mbit/s, 4x CPU slowdown) see the map at 3.4 s instead of 4.7 s. | Done |
| Compute | The speed profile leaves the plan worker as one array of numbers (`packProfile.ts`) and is thinned above 12,000 points (`profilePoints` in `routePlan.ts`), keeping every change of mode or limit. New York to Los Angeles went from 224,000 points to 6,600; the page's memory from 110 MB to 44 MB, its longest pause on a desktop from 0.64 s to 0.19 s. | Done |
| Compute | Finding map-app stops clear of turns uses a binary search (`exportStops`), and the cards' scroll bar measures only after the browser's own layout (`ScrollThumb`), so opening a plan no longer lays the page out twice for it. | Done |
| Server | The Worker compresses streamed routes itself (`worker/streamGzip.ts`), flushing after each line: Cloudflare leaves NDJSON uncompressed, and with only a `Content-Encoding` header it holds every line until the last. LA to Las Vegas: 200 KB down to 68 KB, the first route as early as before. | Done |
