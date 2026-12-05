# Throttle Coach

**Live:** https://undeadcommander.github.io/Fuel-Efficiency/ 

A web app that coaches you on how to drive **your specific car** efficiently, or as much fun as you like.
Pick any car (EPA fueleconomy.gov data, VIN decode, or manual entry), choose a level from **Hypermiler** to
**Exhilarating**, and plan a US route on the map. The app picks the best route for your style with **live
traffic** and tells you **where and how to accelerate, cruise, coast, and brake** along it. It re-plans as
traffic changes.

- **Personalized coaching:** advice for your powertrain (gas, turbo, hybrid, plug-in, EV, diesel) and transmission (manual, CVT, DCT, automatic), plus your expected MPG at every level.
- **Efficiency vs. exhilaration:** a 0-100 slider with five presets. It changes the route ranking (fuel / time / fun) and the driving cues. "Fun" always stays legal.
- **Route input:** type addresses, click the map, drag pins, or import your exact route as a GPX file. You can choose a future departure time in the route's own time zone.
- **Traffic-aware:** TomTom live and predicted traffic. The plan re-checks traffic every 15 minutes (paused while the tab is hidden) and tells you when the best route changes.
- **US only:** shows an "Unsupported area" banner outside the US. Points outside the US are rejected, and routes avoid crossing into Canada or Mexico.

## Data sources

| What | Source | Key |
|---|---|---|
| Vehicles | fueleconomy.gov, NHTSA vPIC (VIN) | none |
| Routing, live/predicted traffic, search, tiles | TomTom (Routing API v1, Search, Traffic, Map Display) | `TOMTOM_API_KEY` |
| Fallback routing | OSRM public demo + simulated traffic | none |
| Elevation | Open-Meteo (OpenTopoData fallback) | none; free daily quota |
| Time zones | offline (`@photostructure/tz-lookup`) | none |
| Population density (spirited drives "quieter roads") | offline grid built from the 2020 Census block-group centers of population (`scripts/build-population-grid.mjs`) | none |
