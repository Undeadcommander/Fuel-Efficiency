# Vehicle personalization plan

Source of truth: the living design doc **"Throttle Coach: Personalized and Standardized Driving Recommendations"**
(https://claude.ai/artifact/8xDzhXPQ84VoJnpcaPFBrd). Agents with the Claude Docs tools can read it there with
`read`; this file is the repo copy of its decisions and plan so every agent can work from it. If the two disagree,
the doc wins; update this file when it changes.

## Idea

Per-car advice is limited by data, not by rules. Mass, power, drag and frontal area mostly come from 16 class
averages (`src/engine/vehicleData/classTables.ts`), so cars that share a class and engine size get nearly the same
numbers. The fix is a tiered model:

- Every value in `VehicleProfile` records where it came from (`provenance`: `owner | vin | epa | learned | derived |
  class-default`).
- A confidence tier is computed from that, never set by hand, and picks the advice style.
- Cars without good data (newer models, uncurated nameplates, manual entry) get a **standardized** playbook per
  archetype (powertrain family × body group × performance band) instead of precise-looking class-average numbers.
  It needs no per-model curation.

| Tier | Name | Reached when | Advice style |
| --- | --- | --- | --- |
| 0 | Standard | Manual entry with only class, or an unknown powertrain type | Archetype playbook, ranges, conditional feature wording ("if your car has one-pedal mode…") |
| 1 | Rated | EPA record; mass, power and drag are class estimates | Today's behaviour, with launch, shift and coast numbers shown as ranges |
| 2 | Specified | Tier 1 plus known power (VIN or owner) and owner-confirmed weight or features | Exact numbers; feature tips become direct instructions |
| 3 | Learned | Tier 2 plus at least 3 logged trips or fill-ups | Exact numbers with a fitted real-world correction (bounded ±15%) |

Route cues fire in every tier; only the car-specific numbers inside them change format. Personalization never widens
what the app recommends: every cue stays at or under the posted limit.

## Owner decisions (2026-12-09)

- "Tune for my car" answers sync with an account **later**; at first they stay on the device. (Since built: they and the
  fuel log now sync when signed in, see Phase 4 notes.)
- A **fill-up log is in scope** for phase 4 (not only trip-computer readings).
- Tiers 0 and 1 **show ranges** marked as estimates; they do not hide numbers.
- Extended-range EVs get **their own `Powertrain` value** (phase 2), not just a family mapping.

## Phases

| Phase | Work | Status |
| --- | --- | --- |
| 1. Free data | `provenance` on `VehicleProfile`; VIN horsepower feeds EPA profiles; one shared `vehicleTraits` behind the coach, style model and drives | Done |
| 2. Data-driven detection | Sporty / true 4WD / SUV decided from data (power-to-weight, class, vPIC), nameplate regexes kept as overrides; powertrain families incl. a new extended-range EV `Powertrain` | Done |
| 3. Tiers and standard playbook | Tier computation; archetypes; range and conditional wording in coach, cues and drive tips; tier label and one upgrade prompt on the vehicle card | Done |
| 4. Owner input and learning | "Tune for my car" panel (weight, hp, regen, drive modes, ACC, tires); fill-up and trip log correction; class tables refit at catalog build | Done |

## Phase 1 notes (for later phases)

- `VehicleProfile.provenance` is optional. Profiles saved before it existed and the hand-made fixtures in
  `src/shared/fixtures/vehicles.ts` have none; treat a missing entry as an estimate (tier 1).
- `buildVehicleProfile(record, vin?)` takes `VinFacts` (`horsepower`, `displacementL`, `cylinders`, `turbo`). VIN
  horsepower is used only when the decode has an engine size within 0.15 L of the listing, the cylinder count and
  turbo flag don't contradict it, and the rating lands within 0.5-2.2× of the engine-size estimate. EVs with an EPA
  motor rating and all hybrids ignore it (vPIC doesn't say whether a hybrid's EngineHP is engine-only or system
  output). Every rejection is noted in `assumptions`. A VIN-tuned profile gets its own id (`epa-<id>-vin<hp>`) so
  caches keyed by vehicle id don't mix the two.
- `provenance.ratings` is `epa` only when all three EPA ratings were valid; filled-in values are `derived`.
- `src/engine/vehicleData/traits.ts` (`vehicleTraits`) is the one place for powertrain flags, power class, redline,
  traction, agility and body traits. `styleModel.carTraits` and `drives/carTraits` are views onto it; add new traits
  there, not in either view.

## Phase 2 notes (for later phases)

- `Powertrain` has `extended-range-ev`: motors alone drive the wheels and a gas engine only charges the battery
  (BMW i3 REx, Karma, Fisker Karma; Ramcharger-style trucks when EPA lists them). EPA rates it like a plug-in hybrid,
  so the energy model treats it as one (`kind: 'hybrid'`, `phev`), while driving advice treats it as an EV: no
  gears, no rpm band, no VIN horsepower, motor rating as power. Group powertrains with `src/shared/powertrain.ts`
  (`isMotorDriven`, `isHybridDrive`, `isPlugInGasElectric`, `isPluggable`) instead of comparing strings.
- `parsePowertrain` detects it from data (engine of 1.0 L or less, 100+ mi electric range, or a single-speed "A1"
  drive with 60+ mi) with a nameplate list as override. The Volt and Outlander PHEV stay plug-in hybrids.
- An `atvType` not in the EPA census sets `unknownType`: the powertrain is the closest match by fuel,
  `provenance.powertrain` is `derived`, and the profile says the advice is general (a tier 0 signal for phase 3).
- `vehicleTraits(v).family` is the archetype powertrain family: gas, turbo-gas, diesel, hybrid, plugin-hybrid, ev
  (includes fuel cell), extended-range-ev.
- Sporty: the nameplate list, or `looksSportyFromData` (power-to-weight of at least 110 W/kg when power is known
  from the VIN, owner or an EPA motor rating, 150 W/kg when estimated from engine size; at most 1,900 kg; and a manual
  gearbox, a coupe or open body, or an EPA compact-or-smaller class). Applied to EPA compact/midsize/large listings
  only; manual entries keep the owner's class. Across the EPA catalog it adds about 108 models the list missed
  (AMG, Aston Martin, ATS-V, RS 3, Taycan, e-tron GT...). A few heavy luxury coupes (Rolls-Royce, Bentley) pass because
  the class tables underestimate their weight; the phase 4 class refit should fix that.
- True 4WD: EPA "Special Purpose" + "4-Wheel Drive" is 4WD (heavy-duty Silverado/Sierra were labeled AWD). A VIN's
  vPIC `DriveType` settles EPA's ambiguous "4-Wheel Drive" (`driveFromVin`; 4WD only on SUVs and pickups, never
  turning a 2WD listing into AWD); the profile id then gets a `-4wd`/`-awd` suffix.
- SUV in menus: the selected model's label uses the EPA class once its record loads; `SUV_NAMEPLATE` remains the
  fallback guess for live (unsettled) model years before that.

## Phase 3 notes (for later phases)

- `src/engine/vehicleData/confidence.ts` is the one place for tiers. `vehicleConfidence(v)` (memoized per profile
  object) returns `tier` (0 Standard, 1 Rated, 2 Specified, 3 Learned), `label`, `numbers` (`general`/`range`/`exact`),
  `spread`, `fuelSpread`, one `upgrade` prompt and the `archetype` (powertrain family × body group × power class).
  Tier 0: unknown powertrain type or no ratings. Tier 2: power from VIN/owner/EPA motor rating **and** owner weight.
  Tier 3: any `learned` field on top. No provenance (old saves, fixtures) is tier 1.
- Car-specific numbers go through the formatters (`approxRpm`, `approxRpmBand`, `approxSeconds`, `approxPercent`,
  `approxWeightLb`, `approxPower`, `approxFeet`); fuel, MPG and cost through `fuelBand`/`bandText`/`costBand`
  (±20% at tier 0, ±8% at tier 1). Exact style keeps the pre-phase-3 text. Tier 0 says distances in words, never
  feet. Road facts (limits, grades, route distances) and comparisons between two plans or levels stay exact.
- MPG labels follow `ratingSource(v)`/`ratingWord(v)`: "EPA" only for EPA ratings (also when matched from a VIN),
  "rated"/"Your" for owner-entered, "est." for estimates.
- Driver-selectable features (one-pedal, regen levels, hold mode, paddles, drive modes, Auto Hold, ACC) are worded with `ifFeature(v, feature, direct, conditional)`. `featureConfirmed` is
  true only when the owner confirmed the feature in "Tune for my car"; otherwise tips use the conditional wording.
- Upgrade prompts: manual tier 0 → "Add your MPG"; manual tier 1 → "Add weight and horsepower" (or "Add the curb
  weight" when power is known); EPA gas/diesel listing without a VIN → "Add your VIN" (doesn't raise the tier, since
  weight stays estimated). Manual entry is prefilled only with known values; partly entered ratings come back as the
  combined figure so they stay `derived`. EPA-rated hybrids and EVs have no prompt until phase 4's panel.
- The cue cache keys on the tier (`PrecomputedCues.ctxTier`). `coach.confidence.test.ts` snapshots the tier 0 tip
  ids per archetype (the standard playbook).

## Phase 4 notes

- Storage: `src/state/ownerData.ts` (`useOwnerData`, localStorage key `throttle-coach-owner`) keeps the
  "Tune for my car" answers (`OwnerTuning`) and the fuel log (`FuelLogEntry[]`) per `carKey(v)` (the EPA listing or
  the manual entry's name, stable through VIN decodes and rebuilds). Kept on the device; when signed in, both also
  sync with the account as the `owner` document (`src/features/account/accountSync.ts`). Every stored value is
  re-validated on load.
- `src/engine/vehicleData/tuning.ts` applies them: `tuneVehicle(v, tuning, log)` is idempotent. Weight and
  horsepower rebuild the profile from its source (`v.epa` + `v.buildInput.vin`, or `v.buildInput.manual`) through
  `buildVehicleProfile(record, vin, owner)` / `buildManualProfile`, so the energy model is recalibrated around the
  real figures. Profiles without a source (fixtures, old saves of manual cars, and VIN-decoded cars saved before
  phase 4, whose VIN facts weren't stored) take feature and tire answers only (`canRetune`).
  The tuned id gets a `-t<hash>` suffix so id-keyed caches never mix tunings. The app store's `setVehicle` applies the
  stored answers (`withOwnerData`), and saving answers or a fill-up re-applies them to the car on screen.
- Tiers: tier 2 is known power plus owner weight **or** confirmed features (as the design doc says); tier 3 adds a
  fitted fuel-log correction (a log that matches the ratings exactly still counts: `provenance.realWorld = 'learned'`
  with no factor). Upgrade prompts: tier 0 manual → "Add your MPG"; tier 1 → "Tune for my car"; tier 2 → "Log your
  fill-ups" (none for hydrogen, which the log doesn't take). Owner-entered weight and power always show exactly in the
  car card, whatever the tier.
- Features: `featureAnswer` reads the tuning (`true`/`false`/not answered); `ifFeature(v, f, direct, conditional,
  absent?)` gives direct wording when confirmed and, where a call site provides it, plain wording without the
  feature when the owner said the car doesn't have it. Eco and Sport are separate features (`eco-mode`,
  `sport-mode`): one answer never implies the other. Not yet read by any advice: Auto Hold and adaptive cruise
  (asked, stored and counted toward tier 2; tips can use them later).
- Real-world factor (`VehicleProfile.realWorldFactor`, 0.85-1.15): fitted from at least 3 usable log entries as total
  expected fuel over total used (entries more than 2x off the estimate are left out), else from the tires (winter
  0.96, all-terrain 0.93; all-season and performance stay at 1, and those choices only inform the spirited-drive
  risk score's grip model). It scales `constantSpeedConsumption` (plans, route scoring and drives follow) and the coach's
  expected MPG (`styleModel` applies it, since its ratios cancel a uniform curve scale). Each entry stores its
  baseline so the fit never feeds on itself: a fill-up uses the combined rating (a tank is mixed driving; the style
  slider is what the owner aims for, not how the tank was driven), a "Log this drive" entry uses the plan's estimate
  with the correction divided back out. Not the same as the lab-to-sticker `realWorldFactor()` in
  `cues/estimate.ts`.
- Privacy: `vehicleForRequest` (`src/shared/vehicleRequest.ts`) strips the tuning, the correction, the build input,
  the EPA record and the VIN from every vehicle sent to the API (routes and drive discovery). The fuel log is never
  sent with those requests; when signed in, account sync stores it with the tuning answers and the car, including its
  VIN, encrypted at rest. If the browser won't store data, answers and entries are kept for the visit and the UI says so.
- UI: "Tune for my car" and "Fuel log" panels below the Change car section (`src/features/vehicle/TuneMyCar.tsx`,
  `FuelLog.tsx`), opened and focused by the card's upgrade prompt; "Log this drive" under the plan KPIs
  (`src/features/plan/LogThisDrive.tsx`).
- B4 class refit: `npm run catalog` now also refits the class tables from the EPA catalog
  (`scripts/lib/classRefit.ts` → generated `src/engine/vehicleData/classTrends.ts`; `npm run catalog:refit` reruns
  only the refit). Per class bucket and model year it records the median engine displacement; `estimateMass` uses
  `refDisplacementFor(bucket, year)` in place of the hand-set reference. Values outside ±40% of the hand value are
  rejected at build and again at runtime, and a refit error keeps the previous file, so a bad catalog can't break
  the build. Effect: 2020+ medians moved at most 3%; older cars' weight estimates dropped 20-45 kg.
