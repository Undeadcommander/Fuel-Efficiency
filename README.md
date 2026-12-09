# Throttle Coach

**Try it live:** https://throttle-coach.pages.dev/ (mirror: https://undeadcommander.github.io/Fuel-Efficiency/)

Throttle Coach coaches you to drive your own car more efficiently or more enjoyably. Pick
your car and a driving style, enter a trip, and it plans the route and tells you when to
ease off, coast, and brake. Tips fit your car's engine and transmission, and fun never means
breaking the posted limit. For example, it can tell you to ease off before the crest of a
hill instead of pushing harder up the climb.

Routes work inside the United States only (outside it you will see an unsupported-area
notice). Works on phones too.

<img width="880" src="docs/screenshots/drive-plan.png" alt="Throttle Coach comparing three routes, with a map marking where to cruise, coast, accelerate, and brake">

## How it works

1. **Pick your car:** Gas, diesel, hybrid, plug-in hybrid, or electric. Search by year,
   make, and model, type in your 17-character VIN, or enter the details yourself.
2. **Choose a driving style:** From **Hypermiler** (best mileage) to **Exhilarating**
   (most fun). Each style shows its expected MPG and cost per 100 miles.

   <img width="880" src="docs/screenshots/driving-style.png" alt="Driving style presets from Hypermiler to Exhilarating with expected MPG and cost for the chosen car, plus a fine-tune slider">

3. **Plan your route:**
   - Enter a start and destination or drop pins on the map, or import a GPX file (a saved
     route from another app). Leave now or pick a later departure time.
   - Each route option comes with tips on when to speed up, coast, and brake. For trips
     leaving now, live traffic is rechecked every 15 minutes while the page is open, and
     you are told when a better route appears.
   - Open a route in Google Maps or Apple Maps, or scan a QR code to continue on your phone.

## Spirited drives

Click **Spirited drives** to find twisty back-road loops near a place you choose, or in a
box you draw on the map. Click **Plan this drive** on a result to use it as your route.

<img width="880" src="docs/screenshots/spirited-drives.png" alt="Spirited drives search with a loop route on the map and the top-ranked drive for the chosen car">

## Credits

Data from fueleconomy.gov, NHTSA, TomTom, OpenStreetMap, Open-Meteo, and the US Census,
among others. Full list in [docs/data-sources.md](./docs/data-sources.md).
