# Data sources

| What | Source | Key |
|---|---|---|
| Vehicles | fueleconomy.gov: static per-year catalog built at deploy time from the bulk `vehicles.csv.zip` (settled model years) + live REST API (newer years, cached in Worker KV); NHTSA vPIC (VIN) | none |
| Routing, live & predicted traffic, address search, map tiles | TomTom (Routing API v1, Search API v2, Traffic v4, Map Display v1) | `TOMTOM_API_KEY` (optional) |
| Fallback routing | OSRM public demo (or Valhalla via `VALHALLA_BASE_URL`) + simulated traffic | none (`VALHALLA_API_KEY` optional) |
| Address search and reverse geocoding (fallback when TomTom is off or fails) | Photon (komoot) with Nominatim fallback | none |
| Basemap without a TomTom key | OpenStreetMap tile server | none |
| Stop signs, traffic lights & yields | Our own US files built from OpenStreetMap (see Control tiles below); the public Overpass API where they have nothing | none |
| "No turn on red" sign detection | Mapillary Graph API v4 | `MAPILLARY_TOKEN` (optional; see `.env.example`) |
| Elevation | AWS Mapzen Terrarium DEM tiles (`ELEVATION_PROVIDER=terrarium`, set on the Worker and by default locally), then Open-Meteo, then OpenTopoData | none |
| Weather for Go for a drive | Open-Meteo (three models, from the browser: its free limit counts per connection); the National Weather Service gridded forecast when that fails, is slow or is over its limit. Alerts always from the National Weather Service | none |
| Hills shaded on the map | AWS Open Data / Mapzen Terrarium elevation tiles, passed through `/api/tiles/terrain` and shaded in the browser; credited on the map ("Terrain: USGS, Mapzen") | none |
| Time zones | Offline lookup (`@photostructure/tz-lookup`) | none |
| US boundary (US-only check) | Natural Earth 1:10m, bundled offline | none |
| Population density (Spirited drives quieter-road filter) | Offline grid built from 2020 US Census block-group centers of population (`scripts/build-population-grid.mjs`) | none |
| Curvy stretches & scenic stops (Spirited drives V2) | Offline 0.5° tiles built from OpenStreetMap US state extracts (`scripts/build-road-tiles.ts`, ODbL 1.0), unpacked at deploy time from GitHub Releases (`npm run road-tiles`) | none |
| Accounts, synced settings & saved drives | Google Identity Services (ID token) + Cloudflare D1 (`USER_DB`) in production / Node `node:sqlite` in local dev | `GOOGLE_CLIENT_ID`; `USER_DATA_KEY` encrypts synced data (required in production, see `.env.example`) |

## Vehicle catalog: static + live

- `npm run catalog` (part of the Cloudflare Pages build command) downloads fueleconomy.gov's bulk dataset and writes `public/vehicles/v1/`
  (`index.json` + one file per model year; never committed). The format is in `src/shared/vehicleCatalog.ts`.
- Model years up to `settledThrough` (build year − 2) come from those files with no API call. EPA stops adding cars to
  a model year by about spring of the following year, so these files never need refreshing to stay correct.
- Every newer year, and the year list itself, comes from the live fueleconomy.gov API through the Worker, so new model
  years appear without a redeploy. The Worker keeps menus and records in the `VEHICLE_CACHE` KV namespace (fresh for
  a day, then served stale while it refreshes; kept 30 days), and the app falls back to the catalog snapshot of a newer
  year if the live API fails.
- If the build can't fetch the dataset it writes an empty index and the app uses the live API for every year.
- Display names are tidied from EPA's (`src/engine/vehicleData/modelNames.ts`): "3 5-Door 2WD" shows as
  "Mazda3 Hatchback"; the raw EPA name stays the key everywhere.

## Control tiles (stop signs and traffic lights)

- Why our own: the public Overpass servers went down together on 2026-12-23, and every plan lost its stop signs and
  lights (missing on the map, MPG and cost too good).
- Built offline from OpenStreetMap US state extracts via `scripts/build-control-tiles.ts` (`extract` per state, then
  `packs --complete`): 0.1° tiles of controls and the pieces of road around them, packed into one file per 0.5° cell plus
  one `control-tiles-v1.bin.gz` release bundle. Data © OpenStreetMap contributors, ODbL 1.0.
- `npm run control-tiles` (`scripts/fetch-control-tiles.ts`, also part of the Pages `npm run build`) unpacks the
  `control-tiles-v1` GitHub Release asset, checked against a pinned SHA-256, into `public/control-tiles/v1/<cell>.bin`
  (gitignored). A failed download logs a warning and never fails the build.
- The API reads them (`server/lib/controlPacks.ts`): the Worker from the live site (`CONTROL_TILES_URL` in
  `wrangler.jsonc`), the local server from `public/control-tiles/v1`. A cell without a file falls back to Overpass.
- If some still can't be loaded, the plan says so, asks again after 15 s, 45 s and 2 min, and has a Try again button.
- Refresh: a few times a year, rebuild (every state, DC and Puerto Rico), upload to the release under a new dated name
  (older builds still download theirs) and update the name and SHA-256 in `scripts/fetch-control-tiles.ts`.

## Road tiles (Spirited drives V2)

- Built offline from OpenStreetMap US state extracts via `scripts/build-road-tiles.ts` (`extract` per state, then `tiles`
  to merge border-crossing roads into 0.5° × 0.5° JSON tiles + one `road-tiles-v1.tsv.gz` release bundle). Data ©
  OpenStreetMap contributors, ODbL 1.0.
- `npm run road-tiles` (`scripts/fetch-road-tiles.ts`) downloads the `road-tiles-v1` GitHub Release asset and unpacks
  `public/road-tiles/v1/<key>.json` (gitignored, served statically by Cloudflare Pages with 24 h caching). Like
  `npm run catalog`, a missing release or download failure logs a warning and exits 0; discovery falls back to standard
  loop skeletons with no added latency.
- The browser prefetches tiles for the chosen search area, sends up to 4 spatially distinct curvy stretches as
  `DriveDiscoveryRequest.seeds`, and shows nearby scenic stops (viewpoints, waterfalls, parks, picnic sites) on cards
  and the map.
