# Data sources

| What | Source | Key |
|---|---|---|
| Vehicles | fueleconomy.gov: static per-year catalog built at deploy time from the bulk `vehicles.csv.zip` (settled model years) + live REST API (newer years, cached in Worker KV); NHTSA vPIC (VIN) | none |
| Routing, live & predicted traffic, address search, map tiles | TomTom (Routing API v1, Search API v2, Traffic v4, Map Display v1) | `TOMTOM_API_KEY` (optional) |
| Fallback routing | OSRM public demo (or Valhalla via `VALHALLA_BASE_URL`) + simulated traffic | none (`VALHALLA_API_KEY` optional) |
| Address search and reverse geocoding (fallback when TomTom is off or fails) | Photon (komoot) with Nominatim fallback | none |
| Basemap without a TomTom key | OpenStreetMap tile server | none |
| Stop signs, traffic lights & yields | Overpass API (OpenStreetMap); prebuilt Cloudflare R2 tiles once R2 is enabled on the account (currently off) | none |
| "No turn on red" sign detection | Mapillary Graph API v4 | `MAPILLARY_TOKEN` (optional; see `.env.example`) |
| Elevation | Open-Meteo (OpenTopoData fallback); AWS Mapzen Terrarium DEM tiles when `ELEVATION_PROVIDER=terrarium` | none |
| Time zones | Offline lookup (`@photostructure/tz-lookup`) | none |
| US boundary (US-only check) | Natural Earth 1:10m, bundled offline | none |
| Population density (Spirited drives quieter-road filter) | Offline grid built from 2020 US Census block-group centers of population (`scripts/build-population-grid.mjs`) | none |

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
