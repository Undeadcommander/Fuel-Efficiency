# Codebase cleanup audit (2026-12-28)

What makes this repo slow or risky to change, and the order to fix it in without changing what the app does. Snapshot of
commit `1f79ec5`; line numbers are from that commit, so once steps begin, find code by name. Nothing has been changed
yet: this is a plan.

## Verdict

The code is careful, not sloppy. The problem is concentration: a few files and functions are so large that every feature
goes through them. An agent has to load thousands of lines to change ten, and parallel agents collide.

**Healthy, leave alone:** no `any`, `@ts-ignore`, TODO or FIXME in production code; no hex colors in CSS under `src/`
outside `tokens.css`; 0.83% copy-pasted lines; the engine never imports UI or state; 205 test files with 2,982 tests.
Typecheck and a Vite build pass.

**The tightest limit: the first screen is 241.7 kB of an allowed 243 kB** (`startupSizeLimit` in `vite.config.ts`).
Moving a helper into a file the start screen already loads can fail the Pages build. The Worker builds separately and
would still ship, leaving the two halves out of step. Compare both size lines of the build before and after every move.
241.7 kB is a local figure. Pages also sets `VITE_API_BASE` (about +0.1 kB) and refits `classTrends.ts` from fresh EPA
data after the tests, just before bundling. For changes near the limit or to vehicle data, compare builds with the API
origin set in a separate checkout. Run the catalog refit there and check the regenerated code before bundling. Most of
the plan done together measured 242.0 kB (242.1 with the API origin), so about 1 kB is left for features.

**Where the weight is** (production code):

| Unit | Lines | Branches* | Where |
|---|---|---|---|
| `useAppStore` creator | 1,001 | 364 | `src/state/store.ts:622` |
| └ `planRoutes` | 422 | 170 | `src/state/store.ts:984` |
| `SpiritedDrives` | 889 | 279 | `src/features/drives/SpiritedDrives.tsx:122` |
| `precomputeCueState` | 812 | 301 | `src/engine/cues/generate.ts:337` |
| `addTrafficControls` | 632 | 171 | `server/lib/trafficControls.ts:2925` |
| `candidateTips` | 622 | 81 | `src/engine/coach.ts:322` |
| `DrivePlanView` | 544 | 129 | `src/features/plan/DrivePlanView.tsx:66` |
| `useSheet` | 332 | 136 | `src/shell/Sheet.tsx:125` |
| `RouteMapImpl` / `FitView` | 419 / 362 | 102 / 129 | `src/features/map/RouteMap.tsx:334`, `:1524` |

\* Cyclomatic count, including nested functions. 89 functions are over 90 lines. `RouteMap.tsx` (34) and `store.ts`
(33) are also the two most-changed files in the last 188 commits (the whole history).

## 1. Missing safety nets (fix first: they protect every later step)

**1.1 The Worker entry is never typechecked.** `tsconfig.json` includes `src`, `server`, `tests` and two config files,
not `worker/` or `scripts/`. Only the pieces that tests or `vite.config.ts` import get checked. `worker/index.ts`, which
is what production runs, is not, and wrangler does not check types.

*Fix, in this order* (the deploys run `typecheck`, so the errors must go first): `worker/` is already clean.
`scripts/build-opening-map.ts` has 4 errors because it uses `sharp.OverlayOptions` as a namespace (lines 112, 115).
Import `{ type OverlayOptions }` from `sharp` instead and declare `sharp` as a dev dependency at the version wrangler
already uses: `npm install -D --save-exact sharp@0.35.5`. Without the version, npm installs a second, newer copy. Then
add both folders to `include`; that combination typechecks.

**1.2 No linter, but the code is written as if there were one.** Eight `eslint-disable react-hooks/exhaustive-deps`
comments exist and no ESLint config or dependency does. Running the hook rules finds no rule-of-hooks errors and 15
unexplained dependency warnings, 9 of them in `RouteMap.tsx`. Many are probably deliberate; nothing says which.

*Fix:* `oxlint`, not ESLint. The repo is on TypeScript 7, and the ESLint TypeScript parser needs a version below 6.1, so
it does not install; do not force it with `--force` or `--legacy-peer-deps`, which can break `npm ci` in both deploys.
This finds the same 15: `oxlint --react-plugin -A all -D react/rules-of-hooks -W react/exhaustive-deps src`. Give each
of the 15 a reason, not an automatic fix: adding a dependency changes when the effect runs, which is a behavior change.
Add it with `npm install -D --save-exact oxlint` and a `lint` script holding that command; leave it out of the deploy
build commands. Write each reason as `// oxlint-disable-next-line react-hooks/exhaustive-deps -- <reason>` on the line
above the hook's dependency array, which is not always the line oxlint reports.

**1.3 Timing tests can block a deploy.** Both the Pages and the Worker builds run the full suite, separately. During
this audit `server/lib/terrarium.test.ts:352` failed once under load (14 downloads, limit "less than 14") and passed 3
of 3 alone. It races real 20 ms timers. Several others assert elapsed time (`perf.test.ts`, `perfControls.test.ts`,
`coach.test.ts:285`, `trafficControls.test.ts:2391`). Because the two builds run separately, a flake in one could ship
only half a release. The tightest is `server/hardening.test.ts:51` (a 200 ms wait that must end within 260 ms).

*Fix, terrarium:* use fake timers and stub `DecompressionStream` to `undefined` within that test, so decoding takes the
synchronous fallback; with fake timers alone the test hangs, because decompression is still asynchronous. Capture
`short.then(() => urls.length)` before advancing the clock, advance 300 ms asynchronously, then assert the captured
count and the final total. Restore timers in `finally`.

*Hardening (`MinInterval`):* start the last wait, advance 200 ms asynchronously, await it, and check the elapsed fake
time.

*Road tiles (`roadTilesClient.test.ts:73`):* fake time too; pending at 19 ms, empty result at 20 ms.

*Benchmarks:* split the two perf files (`src/engine/perf.test.ts`, `perfControls.test.ts`): the time limits move to a
new `src/engine/timing.test.ts`, while the checks on profile length, three scored routes and a finite MPG on a very
dense route stay in the default run. Exclude the new file in `package.json`, not in `vite.config.ts` (an `exclude` there
also hides it from `test:perf`): `"test": "vitest run --exclude src/engine/timing.test.ts"` and
`"test:perf": "vitest run src/engine/timing.test.ts"`. Run `test:perf` by hand after engine changes. Keep
`trafficControls.test.ts:2391` where it is: it guards against a real hang. Leave the other time limits where they are;
the ones measured use under 4% of their limit. In the same commit, add `npm run test:perf` (engine timing; run after
engine changes) and `npm run lint` to the commands in `AGENTS.md:10-11`.

**1.4 Running the tests dirties the checkout on Windows.** There is no `.gitattributes`, so with `autocrlf` Git shows
`src/engine/__snapshots__/coach.confidence.test.ts.snap` as modified after a run although its content is the same.
Agents then have to decide whether that is their change.

*Fix:* add `.gitattributes` with `* text=auto` and `*.snap text eol=lf`. Existing Windows checkouts may still report the
snapshot as modified after the first run. Confirm its diff is empty, then run
`git add --renormalize src/engine/__snapshots__/coach.confidence.test.ts.snap` and verify that no content change is
staged. Do not renormalize the whole repository.

## 2. Duplicates that can cause bugs

**2.1 The rules for reading stop signs and lights exist three times.** `scripts/lib/controlTiles/tiles.ts` (builds the
data), `server/lib/r2Controls.ts` (reads it; `controlTiles.ts` after step 2) and `server/lib/trafficControls.ts`
(Overpass fallback) each define `NON_INTERSECTION_SIGNALS`, `NON_VEHICULAR_HIGHWAY`, `NODE_TAG_KEYS`, `WAY_TAG_KEYS`,
`pickTags`, `isControlNode`, `validLat` and `validLon`. `trimWay` and the junction walk `addNearbyJunctionIds` exist
twice. Compared one by one, they still behave the same. Changing one alone would make the map disagree with itself
depending on which source answered. The warning about a past 20-second hang in the junction walk is only in the server's
copy. `WAY_TRIM_MARGIN_M`, `CROSS_WALK_MAX_M` and `MAX_BEARING_DIFF_DEG` are in both `tiles.ts:38-40` and
`trafficControls.ts`.

*Fix:* one `server/lib/osmControlRules.ts` that all three import, with the hang warning. A later rule change also needs
the tiles rebuilt; say so in the file. Keep `isControlNode`'s type predicate from `tiles.ts`. Share
`isSignalControlNode` with classification, and move `angleDiffDeg` alongside the junction walk until 2.4 moves it to
shared math. Keep the existing exports from `tiles.ts` for `extract.ts`. Do not import runtime helpers back from
`trafficControls.ts`: that makes a cycle.

**2.2 The browser has four API callers.** `src/api/client.ts`, `accountApi.ts:13`, `saved/myDrivesApi.ts:5` and
`src/features/map/exportStopsApi.ts:109` each handle timeouts and errors. The two account ones are nearly the same
function. They also differ from the main one: it turns network failures and timeouts into readable messages
(`readableError`), they do not. `client.ts` itself parses the stream format twice (`requestStreamed` and `parseNdjson`).

*Fix:* one shared request helper for the two account files, as its own change: it touches sign-in and saved data. Keep
the saved-drive calls' required token, 15 s timeout, `Accept: application/json` on every request and
`Content-Type: application/json` only with a body, the 204 case, `ApiRequestError` and its 401 check, and the `base`
values that stop one device overwriting another. Test signed-in and signed-out requests at the `fetch` level. Leave
`exportStopsApi.ts` and the two stream parsers alone until tests cover both, including a cut-off last line, which they
treat differently. Joining anything with `client.ts` changes error texts, so decide that separately.

**2.3 The same number, kept in step by comments.** The 90 m "same intersection" radius is in `cues/features.ts:156`,
`LightEditor.tsx:12` and `RouteMap.tsx:2092` ("mirrors LightEditor", which "mirrors engine"). `REMOTE_START_THRESHOLD_M`
is in both server and client. The phone breakpoint is `NARROW_QUERY`, but `AddressInput.tsx:157` and `RouteMap.tsx:1479`
test only 860 px, so they treat a big phone on its side as a desktop. **That is a real bug in `AddressInput`** (seen on
the live site at 932 × 430): when suggestions appear, the page scrolls the box being typed in out of sight above the
card. At 850 × 430 it stays visible. Fix the landscape-phone case in its own commit by using `NARROW_QUERY` there. Test
the destination field with six suggestions at 932 × 430 and 850 × 430. At 1200 × 600, preserve the desktop scroll that
keeps the list clear of the footer; the input itself can still scroll above the card at that height, a separate existing
issue. The `RouteMap` one (`topPad`) only matters for a small map without a sheet; no visible fault was found or looked
for, so leave that line as it is. The default fuel prices are in both `coach.ts:45` and `store.ts:206`, also "mirrored".

*Fix:* one home for each. The 90 m radius goes in `src/shared/signals.ts`, under a name that keeps it apart from the 50
m `CONTROL_CLUSTER_RADIUS_M` there. `REMOTE_START_THRESHOLD_M` goes in a small new file in `src/shared/` that the start
screen does not load. The prices go in `src/shared/priceDefaults.ts`, re-exported under both existing names.
`NARROW_QUERY` stays with `useIsNarrow` and moves with it in 3.7. (CSS media queries cannot share it; keep the comment
there.)

**2.4 Small helpers copied around.** `clamp` 11 times, `clamp01` 8, `finite` 4, `angleDiffDeg` 3, `ordinal` 3,
`capitalize` 3; `snapLimit`, `US_LIMITS_MPH` and `MOTORWAY_NAME` in both `osrm.ts` and `valhalla.ts`; `clientAbort` and
`sendError` in two route files; the download-with-retry block in three scripts.

*Fix:* a `src/shared/math.ts` and small server and script helpers. **They are not all identical:** the `clamp` in
`signalEstimates.ts` and two of the `clamp01`s handle NaN, the `clamp`s in `travel.ts`, `geo.ts:113` and
`SignalSettingsPanel.tsx:45` do something else (leave them), `ordinal` in `cues/text.ts` differs from 21 up, and
`sendError` in `drives.ts` also sets `no-store`. Merge only the identical ones, and watch the startup size. For the
downloads share only the retry loop: keep the 60 / 120 / 300 s time limits (catalog, road tiles, control tiles), each
user agent, the catalog's `Last-Modified` value, the checksum checks and each script's own fallback. Leave the catalog's
separate JSON fallback with its deadline alone.

**The rule for a light's red chance and wait is written three times:** `stopChance` and `stopWaitS`
(`src/shared/signals.ts:65-94`), `chanceOf` and `waitOf` (`cues/controls.ts:440-456`, the same with a cached key for
speed) and `lightValues` (`LightEditor.tsx:31`). Change the order (own setting, then estimate, then default) in one and
the others silently disagree.

*Fix, low priority:* give `stopChance` and `stopWaitS` an optional key argument and have `chanceOf` and `waitOf` pass
their cached key, after a test that both give the same answers. Not part of any step in Section 6: do it when that code
next changes. Leave `lightValues` apart: it shows no wait for crosswalk lights on purpose.

## 3. Tangles

**3.1 `src/state/store.ts` (2,080 lines) does seven jobs:** settings, trip editing, route fetching, the route cache,
enrichment, prefetching, and surviving a reload. Around the store sit about 27 module-level variables and caches that
`planRoutes` and its helpers share across `await`s; `inflight` and `inflightSig` are cleared together by hand in 9
places. This is the riskiest file in the repo and the one most tasks touch.

*Fix, in this order, one commit each:*
1. Move out the two caches (session routes, enrichment), the nearly standalone parts. The enrichment cache takes
   `unknownLengthM`, the retry timer and the drive-enrichment state with it. Re-export from `store.ts`, so no importer
   changes. The store creator assigns `controlsRetry`, `driveEnrichBusy` and `driveEnrichQueued`, and an imported
   variable cannot be reassigned: first, in its own commit, replace those assignments with small functions, then move.
   The saved-settings checks used by `mergePersisted` can follow, into a module that does not import the store.
2. Pull two pure decisions out of `planRoutes` and test them directly: the traffic notice (a ~50-line if/else chain) and
   the merge of extra route types (`:1259-1272`). Merge only into a complete answer for the same trip: keep the guard
   for partial answers at `:1077`, and the order of warnings.
3. Put `inflight` and `inflightSig` behind one small object. Keep the identity of each controller, including an adopted
   prefetch's: an old request that finishes may clear only its own. Keep cancelling apart from finishing. An answer from
   the cache that is ready at once must never show "loading". Run `store.worker`, `store.lazy` and `store.speed` tests
   after each change.
4. Only then split `planRoutes` into its phases (load engine, answer from cache, stream, finish), and move the reload
   code.

Traps:
- **Startup order.** `store.ts` runs code when it loads: the owner-data subscription (`:1815-1816`) and the trip restore
  (`:2077-2080`). Keep those calls at its bottom. If a module it re-exports ran them, or read the store while loading,
  it would run before `useAppStore` exists and crash, for the reload path only when a trip was saved. Pass the store in.
- **Reload is not standalone.** It uses `planInputsKey`, `tripBasicProblem`, `sessionCacheKey`, `setSessionCached`,
  `shapeOf`, `SHAPE_POINTS`, `wantedRoad` and `startToRelocate`, and `planRoutes` assigns the last two; an imported
  variable cannot be reassigned. The new module may import only types from `store.ts`: move or pass in everything else.
  Otherwise it can pass typecheck and every test, yet crash when something imports it before the store.
- `persist` hydrates while the store is being created, so what it needs must exist by then (comment at `:1709`).
- **Splitting off the engine load can lose a cancel.** The checks after `await loadPlanEngine()` (`:1045-1056`) and the
  code after them must run without another `await` between. Do not write a helper that checks and returns the engine for
  `planRoutes` to await: a cancel can land in that gap, and the plan then appears anyway. Let the helper call the next
  phase itself. The existing store tests do not catch this, so first add one: on a cold engine call `planRoutes()`, then
  `await loadPlanEngine()`, `cancelPlanning()`, await the plan, and expect status `idle` and no plan.
- `planOff` must re-read `get()` (AGENTS.md).

**A related trap for new settings:** the five saved app settings are listed by hand in three places, `partialize`
(`store.ts:1641`), `savedAppSettings` (`:1819`) and `parts` in `accountSync.ts:19-22`. A setting added to the first two
only is saved on the device but a change to it alone never syncs, with no error.

*Fix, as its own change:* derive all three from one list, and test that changing each field schedules a sync. Define the
keys before the store is created. Keep the storage version, field order, checks and the no-car case. Reading back is
separate: a new field also needs its check in `mergePersisted` and its line in `applySavedAppSettings`, or it uploads
and is then lost on reload or on another device. Test each field through reload, upload and adoption from the account.

**3.2 The store knows the screens.** `store.ts` → `lazyScreens.ts` → every screen → `store.ts`: 40 files in one import
cycle, counting type-only and dynamic imports. The one static cycle through the store is `store.ts` ⇄ `lazyScreens.ts`.
It works today because neither calls the other while loading; keep it that way, since `store.ts` restores a saved trip
as it loads. The cost is that state cannot be understood or moved without the UI. It is only there for
`morphSoon(loadDrivePlanView, …)`, used twice.

*Fix (not urgent):* let the shell register an "open the plan" function. Measured: cutting that import shrinks the group
from 40 files to 12. At the bottom of `src/lazyScreens.ts` (it already imports from the store), not in an effect,
register a `(open, dropped) => void` callback that calls `morphSoon(loadDrivePlanView, open, 'screen', { dropped })`.
Keep both `open` closures in the store, and when nothing is registered call `open()` at once. Do not set the step
directly: `open()` also clears `opening`, which decides which road is kept, and skipping that failed six store tests. If
the register function is exported from the store, add it to the store mock in `src/prefetchAfterMap.test.ts:5`.

**3.3 `server/lib/trafficControls.ts` (3,556 lines) is five modules in one file,** already separated by banner comments:
Overpass client and endpoint health, corridor index and chunk cache, response parsing, matching to the route, and the
orchestration. The shared edge-cache code (`:1300-1376`) sits under the parsing banner; move it with the chunk cache.

*Fix:* a `server/lib/trafficControls/` folder along those lines with an `index.ts` that keeps today's exports. Do it
after 2.1. Move only; `addTrafficControls` shares many local variables, so splitting that function is a later, separate
job. Keep `resetTrafficControlsState` in the same module as the four variables it reassigns (`generation`, `lifetime`,
`sharedChunks`, `endpoints`), or introduce reset functions before moving them. Keep `controlOsmFeatures` and
`controlTurnOnRedSources` as single shared WeakMaps.

**3.4 `RouteMap.tsx` (2,429 lines) holds a dozen components.** Icons, markers for cues and controls, the camera
(`FitView`, `glideTo`, `glideToBounds`), tap handling and the legend can each be a file. The camera is the delicate
part: move it last, with function bodies unchanged. Keep one shared instance of `glideEnd`, `pinDragged`, `PopupRoom`
and `ViewportContext`, which markers and camera both use. `src/bootMap.test.ts:161-165` reads `RouteMap.tsx` as text, so
if `US_CENTER` or `emptyView` moves, update its path in the same commit or both deploys fail. `RouteMap.tsx` must stay
as the entry `scripts/startupSize.ts` looks for. Then try dragging a pin during a glide, recentering, and a reload.
Before moving the markers, move `glideEnd`, `pinDragged`, `PopupRoom`, `ViewportContext` with `Viewport`,
`ViewportProvider`, `useViewport` and `readViewport`, `useMarkerTitle`, `toLL`, `Inset`, `Movable` and `settleIfStopped`
into a shared file beside it, or the markers would import back from `RouteMap.tsx`. Keep `leaflet/dist/leaflet.css` as
the first import in `RouteMap.tsx` and `./RouteMap.css` as the last: the built CSS follows import order, and no test
loads it. Keep `legendOpen` in the map component and pass it to the legend: inside the legend it would be forgotten
whenever that is hidden. Test: close it, hide it with `showLegend={false}`, show it again; it must still be closed.

`SpiritedDrives.tsx` mixes phone paging, area picking, filtering, conditions and rendering in one component with 17
effects; `useDrivePages`, `useVisibleDrives` and `useAreaPicker` are natural hooks. Take out one at a time, and keep
`activeResponse` apart from `baseResponse`, the order preferences → fit → risk → roads already driven, the conditions
layout effect and the reload guards. `DrivePlanView.tsx` is the same shape, smaller.

**3.5 Engine text and logic are interleaved.** `candidateTips` is 622 lines of
`if (…) tips.push(tip('eff', 8, 'id', …))` with unnamed positional arguments. `precomputeCueState` is a loop for
acceleration and cruise (`:446-566`) followed by separate passes for slowing, stops, lights, hills, traffic and fun.

*Fix:* split the tips by the sections already marked in comments (acceleration, …) and pass an object to `tip()`. Take
acceleration and cruise out of the loop first, keeping their order and the shared id counter; leave the later passes
separate. `generateCues` caches this work and copies the entries on each call: keep both. Order and ids matter, so
compare complete plans across all five style levels, `FIXTURE_VEHICLES`, the synthetic routes and `REAL_ROUTES`,
including repeated calls with other light settings, and coach reports for the EPA samples too.

**3.6 `server/routes/routing.ts` (1,435 lines)** is a route file that also holds the planner, the candidate stream,
geocoding and map tiles.

*Fix:* `routes/geocode.ts` and `routes/tiles.ts` first; they need no planning code. Give each its own `Router()`,
mounted from `routing.ts` with `routingRouter.use(...)`, and move `sendError`, `clientAbort`, `parseLatLng` and `fmt` to
`server/routes/http.ts`, the same file 2.4 uses for `clientAbort` (`sendError` in `drives.ts` stays there: it sets
`no-store`; keep `parseLatLng` re-exported for `drives.ts`). **Do not import `routingRouter` into the new files:** that
cycle passes typecheck and the Worker dry run, then crashes at load.

Moving `planRoutes` to `server/lib/` is a separate, medium-risk change. There must stay exactly one `NoRouteError` class
and one `partialResponse` registry, shared by planning, streaming and error handling. `vehicleHash`,
`rejectedConsumption` and `addTrafficControlsSafely` are shared too. Keep `resetRoutingCaches` in `routes/` and have it
clear the planner's cache as well. Import `addTrafficControls` from `./trafficControls` (the folder's `index.ts` after
3.3), not from a file inside it: `routing.test.ts:22` mocks that path to make it fail on purpose. Keep all exports, the
per-user TomTom separation, the shorter cache time for degraded answers, and cancelling.

**An existing bug, local server only:** `server/index.ts:5` imports the app before `:14` loads `.env`, so three settings
read at import are ignored when set there: `TOMTOM_QPS_LIMIT` (`tomtom.ts:246`, listed in `.env.example`),
`PHOTON_BASE_URL` (`routing.ts:1086`) and `OSRM_BASE_URL` (`osrm.ts:27`).

*Fix, in its own commit, before the moves in step 4:* move the `loadEnvFile` block to a new `server/loadEnv.ts` and make
`import './loadEnv';` the first import in `server/index.ts`, with a comment saying why it must stay first. Tried outside
the repo: all three settings then take effect. The Worker does not use `server/index.ts`, so the live site is
unaffected.

**3.7 Shared code living in a feature.** `useIsNarrow` / `NARROW_QUERY` sits in `features/drives` but the shell, map,
route and car screens use it. The server imports `downsamplePath` and `pathLengthM` from `src/features/route/gpx`.

*Fix:* move the first to `src/shell/` and the path code (`pathLengthM`, `downsamplePath`, `simplifyPath` and their
private helpers and constants) to a new `src/shared/path.ts`, re-exporting the three from `gpx.ts`, and point
`server/routes/routing.ts:18` and `conditionsStore.ts:16` at `shared/path.ts`. Not to `geo.ts`: the start screen loads
that, and a trial build grew from 241.7 to 242.4 kB. With the new file it did not grow.

**3.8 More large files.**
- `server/lib/routingShared.ts` (910 lines) mixes HTTP, circuit breaker, caches, pacing, road names, geometry, speed
  limits and fuel estimates, already separated by banners. Move each to its own file behind a re-exporting
  `routingShared.ts`.
- `server/lib/driveDiscovery.ts` (1,511 lines): move the loop shapes (`centerLoop` through `quietSkeletons`, `:201-635`;
  `resetDriveDiscoveryState` above them stays, with the request caches) and names and geometry helpers out.
  `distanceToBoxEdge`, `MIN_WAYPOINT_REACH_M` and `SQRT3` go with the shapes. Leave `routeAll` and `discoverUncached` as
  they are until a feature needs them: they carry the cancel and fallback order.
- `useSheet` in `Sheet.tsx`: leave it alone. It is one tightly bound gesture handler with iPhone workarounds, and only a
  real phone can prove a change safe.

## 4. Leftovers

- **18 exports used nowhere**, not even in tests: `msToKmh`, `gallonsToLiters`, `profileRatingToPer100km`,
  `REFERENCE_HWY_MS`, `baseLossShare`, `BAND_BADGE`, `deviceTimeZone`, `ChevronUp`, `ownerStorageFailed`,
  `TILE_SIZE_DEG`, `TileRef`, `tileIndexForDeg`, `US_BOUNDARY_SOURCE`, `POP_GRID_CLASS_MIN_PER_KM2` (change its
  generator, `scripts/build-population-grid.mjs`, not the generated file) and four request/response aliases in
  `src/shared/api.ts` (`RoutesRequestBody`, `RoutesResponseBody`, `DrivesDiscoverRequestBody`,
  `DrivesDiscoverResponseBody`). Also remove what only they used, or typecheck fails: the private `tileIdx` behind
  `tileIndexForDeg`, and the imports `VehicleProfile` (`fuels.ts`), `cruiseBaseWeight` (`vehicleProfile.ts`), `RiskBand`
  (`conditionsFormat.ts`), `RouteRequest`, `RouteResponse`, `DriveDiscoveryRequest` and `DriveDiscoveryResponse`
  (`api.ts`). Regenerate the population grid from the Census file named in the generator's header; only its date and
  that export should change.
- **About 218 more exports** are used only inside their own file (knip lists 178 unused exports and 58 types in all).
  Dropping `export` shows agents what is really public. Low value; do it file by file while splitting.
- **Two unused storage paths.** `worker/index.ts` supports `CONTROLS_BUCKET` and `CACHE_BUCKET`, but R2 is not enabled
  (`wrangler.jsonc:45`). Control tiles really come from packs (`controlPacks.ts`), which imitate R2 file names to fit
  `r2Controls.ts`. That name and its header send readers to the wrong place. *Fix:* rename it `controlTiles.ts` and
  correct the header. Whether to delete the R2 paths is the owner's call.
- **Test setup copied:** `PRICES` is defined in 16 test files, with two sets of values. Export both from
  `src/shared/fixtures/`; do not unify the values or tie them to the app's default prices, since expected numbers depend
  on them. Include the new timing test if it copied a fixture. Remove `Prices` type imports that are now unused,
  including in `personalize.test.ts`; typecheck finds them.

## 5. Guidance for agents

- **`docs/architecture.md`:** "Shell, screens & shared map" is nearly half the file, about 2,600 tokens of dense
  paragraphs with lines up to 1,105 characters. Split it into Shell, Map, Phone sheet and Reload, one rule per bullet,
  and update the section names in `AGENTS.md:53`. Then add a `## Server modules` section (one line per file: what it
  does, when to read it) and add its name to the list in `AGENTS.md:53`. None of these is named today, all in
  `server/lib` unless noted: `userDataCrypto` (first: it has the most dangerous rules), `userDb`, `sqliteDb`,
  `accounts`, `googleAuth`, `controlTiles` (today `r2Controls`), `controlTileCodec`, `routingShared`, `valhalla`,
  `terrarium`, `driveConditions`, `tomtomUsage`, `edgeCache`, `keepAlive`, `rateLimit`, `exportCheck`, `vehicleCatalog`,
  `vehicleCatalogSource`, and `worker/index.ts`.
- **Workstream labels:** 151 lines mention "WORKSTREAM B", "added by A" and similar, from the December 2-3 build.
  Ownership only applies when a brief assigns it, so the labels suggest limits that do not exist. Remove them from code,
  and shorten the Ownership table to a map of the code. Also drop its rule to write `// added by <workstream>`
  (`architecture.md:193-194`, and the same rule in the header of `src/shared/types.ts`), or the labels come back. Keep
  the limits for briefs that do assign ownership.
- **`ORCHESTRATOR_V2_NOTES.md`** (22 KB of history in the root) belongs in `docs/history/`; update the link in
  `docs/development.md:41`. `docs/audits/performance-audit.md` is also history: it describes one 852 KB chunk that is
  long gone. Mark it so at the top.
- **Put the next two lists** in `docs/architecture.md` under `## Things the compiler cannot check`, and add that name to
  `AGENTS.md:53`.
- **Hand-kept copies:** `public/privacy.css` repeats the palette in hex, and `public/opening-map/*.js` repeat storage
  keys from `src/` and need their `?v=` in `index.html` raised on every change.
- **Class names that code depends on,** which the compiler cannot check: `.sheet-grab` (`PlanSweep.tsx:71`, `:108`; its
  presence tells a phone sheet from a desktop card), `.ws-panel` (`CueTimeline.tsx:53`), `.tb-item[data-part]`
  (`SpiritedDrives.tsx:232`), `.start-card, .ws-panel, .tb-popover` (`shell/morph.ts:55`), `.ws-map, .start-map`
  (`Sheet.tsx:390`). Search `querySelector` and `closest` before renaming a class.
- **After each split,** update the paths in `architecture.md` in the same commit.

## 6. Order of work

| Step | What | Size | Risk |
|---|---|---|---|
| 1 | 1.1-1.4 safety nets | S | Low |
| 2 | The `AddressInput` bug in 2.3 (a visible fix, own commit), the local `.env` bug in 3.6 (own commit), Section 5 docs and labels, dead exports, `r2Controls` rename with all its imports, the two test price fixtures | S | Low |
| 3 | 2.1 one set of control rules, 2.3 constants, 2.4 identical helpers, 3.7 moves | M | Low |
| 4 | 3.3 split `trafficControls.ts`, 3.6 geocode and tiles, 3.8 `routingShared.ts` (moves only) | M | Low-medium |
| 5 | 3.1 steps 1-2 | M | Medium |
| 6 | 3.4 `RouteMap` and `SpiritedDrives`, 2.2 API callers, 3.2, 3.6 planner, 3.8 `driveDiscovery.ts`, the settings list in 3.1 | L | Medium |
| 7 | 3.5 engine, 3.1 steps 3-4 | L | High: only when a feature needs it |

Steps 1-4 give most of the benefit. Steps 3 and 4 both touch `trafficControls.ts`, so do not run them in parallel. Drop
file-local `export`s as you pass. Leave `DrivePlanView` until a feature needs it.

**Rules that keep it from breaking:**
1. Moving code and changing code are separate commits. A move leaves function bodies untouched and keeps old import
   paths working through re-exports. (The `r2Controls` rename is the exception: update its imports instead.)
2. `npm run typecheck`, `npm test` and `npm run build` after every commit, and compare the build's two size lines with
   the ones before. For server moves also run `npx wrangler deploy --dry-run`: nothing else bundles the Worker.
3. Before steps 5-7, save full plan, tip and cue output for the fixture cars and routes, and compare after.
4. After steps 5 and 6, check in a real browser: plan a trip, change style mid-load, reload on each screen, open a
   drive, on desktop and phone widths.
5. Never touch `userDataCrypto.ts`, migrations or saved-data keys as part of cleanup.

**Not worth doing:** splitting the big generated data files, rewriting the store in another library, merging the light
and dark token blocks, breaking up large test files, or removing the many "why" comments. Those comments record real
bugs.

## How this was measured

Tools: madge (cycles); jscpd (`src server worker scripts` without tests and the two generated data files,
`--min-tokens 60`; it counts JSON fixtures and CSS, and TypeScript alone is 0.64%); knip (unused exports); a TypeScript
AST script (function size, repeated and unused names); ESLint's hook rules; and reading the files named above. The full
test suite ran once, in three parallel parts.

Several independent reviews corrected the report. What they tried, all in scratch copies:

- **Rehearsed in order, steps 1-4 together:** each step passed typecheck, the full suite, build and Worker dry run, and
  the first screen ended at 241.8 kB. This included a clean Windows `npm ci`, both price fixtures, the shared price
  defaults, the Census regeneration, and the `AddressInput` change in headless Edge at 932 × 430, 850 × 430 and 1200 ×
  600. Section 5's documentation changes were only sampled.
- **Tried separately:** 2.2's account helper; all of 3.1 with the shared settings list, 3.2 and 2.3's price defaults
  together (2,987 tests, typecheck, build and Worker dry run passed; first screen 242.0 kB); every `RouteMap` split in
  3.4 and the three drives hooks; 3.5 (same output for 155 coach reports and 525 plans); the planner move in 3.6;
  `driveDiscovery.ts` in 3.8.
- **Tried together, on top of those store changes:** 3.3's folder, 3.4's shared file, icons and markers, and 3.6's two
  new route files and planner move. Typecheck, 2,987 tests, build and Worker dry run passed, the first screen stayed at
  242.0 kB, and the built CSS was identical.
- **Not tried:** a real Linux install or a deploy; the live EPA catalog refit; the light-rule change in 2.4; the camera,
  drives and engine splits together with the rest; browser checks of the other proposed UI changes; a physical phone.
