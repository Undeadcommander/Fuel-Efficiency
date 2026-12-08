# Data sources

| What | Source | Key |
|---|---|---|
| Vehicles | fueleconomy.gov, NHTSA vPIC (VIN) | none |
| Routing, live & predicted traffic, address search, map tiles | TomTom (Routing API v1, Search API v2, Traffic v4, Map Display v1) | `TOMTOM_API_KEY` (optional) |
| Fallback routing | OSRM public demo (or Valhalla via `VALHALLA_BASE_URL`) + simulated traffic | none (`VALHALLA_API_KEY` optional) |
| Address search and reverse geocoding (fallback when TomTom is off or fails) | Photon (komoot) with Nominatim fallback | none |
| Basemap without a TomTom key | OpenStreetMap tile server | none |
| Stop signs, traffic lights & yields | Prebuilt Cloudflare R2 tiles (Worker), Overpass API (OpenStreetMap) fallback | none |
| "No turn on red" sign detection | Mapillary Graph API v4 | `MAPILLARY_TOKEN` (optional; see `.env.example`) |
| Elevation | Open-Meteo (OpenTopoData fallback); AWS Mapzen Terrarium DEM tiles when `ELEVATION_PROVIDER=terrarium` | none |
| Time zones | Offline lookup (`@photostructure/tz-lookup`) | none |
| US boundary (US-only check) | Natural Earth 1:10m, bundled offline | none |
| Population density (Spirited drives quieter-road filter) | Offline grid built from 2020 US Census block-group centers of population (`scripts/build-population-grid.mjs`) | none |
