# Orchestrator V2 notes

How this project uses T3 Code's Orchestrator V2 (`delegate_task`). Future projects should read this before
asking how V2 should be used.

## The user's preferred pattern (updated 2026-12-04 per `~/.gemini/config/GEMINI.md`)

1. **Parent scaffolds contracts first.** Shared types, API contract, store, app shell, design tokens, fixtures and
   stub modules all get committed before any delegation, so every child builds against the same interfaces.
   File ownership is written down in `AGENTS.md`.
2. **2-Tier Max & Flat Delegation (`Main -> Worker`):**
   - Dispatch workers directly from the Main Agent (`isolation: "worktree"` for concurrent writers; read-only scouts
     in `shared` or `inherit`). Avoid 3-layer chains (e.g., do not spawn Opus just to manage Sonnet subagents).
   - **No middle-management:** Assigned coding models execute directly; only spawn read-only scouts underneath a
     worker if strictly needed (unless the user explicitly requests a specific subagent pattern for a round).
   - **Scout before editing:** Dispatch parallel **Haiku 5.5** (`claude-haiku-5-5`) read-only scouts before
     non-trivial edits to locate files, trace call sites, and keep coding-agent context clean.
3. **Model Routing** (lightest model capable of succeeding on the first pass). **Update 2026-12-04 (user):** Main (the agent
   the user talks to) builds in parallel while delegating; delegated coding tasks are tightly scoped and go **only to
   Sonnet 5.5**; hard engineering is done by Main itself, not an Opus child. `~/.claude/CLAUDE.md` is authoritative.
   - **Haiku 5.5:** Read-only codebase scouting, symbol/grep searches, log reading, file summaries, and mechanical
     diff/test checks.
   - **Sonnet 5.5:** Default implementer for standard features, localized refactors, UI/CRUD, clear-root-cause fixes,
     and test updates (given a tight spec from scouting).
   - **Opus 5.5:** Heavy reasoning & hard engineering (ambiguous architecture, subtle concurrency/state bugs,
     cross-module invariants, or failures where Sonnet got stuck). Opus writes/debugs directly rather than wrapping
     Sonnet inside Opus.
   - **Gemini 4 Hydrogen:** Open-ended brainstorming (`xhigh`), architectural trade-offs, planning, and cross-model
     deep reviews.
4. **Merge.** Children commit on their worktree branch (no push) and report branch + SHA. The parent merges,
   resolves conflicts, and runs `typecheck`/`test`/`build`.
5. **Risk-Based, Non-Redundant Post-Implementation Review** (disjoint scopes when parallel):
   - **Low risk** (small/localized edits, config, copy): tests/linters + at most **1 Haiku** sanity check on diff.
   - **Standard risk** (features, multi-file refactors): in parallel, **1 Hydrogen** (logic, edge cases, architecture,
     missed requirements) + **1-2 Haiku** (mechanical checks: test coverage, error handling, types/lint, diff hygiene).
   - **High risk** (auth, payments, concurrency, data migrations, core APIs): **2 Hydrogen** reviewers in parallel with
     strictly non-overlapping mandates (A: state transitions, race conditions, failure/recovery; B: security boundaries,
     API contracts, backward compatibility) + optional **1 Haiku** for test/diff hygiene.
   - **Quota fallback & small fixes:** If Hydrogen quota is low, keep **1 Hydrogen** for the architectural/logic pass
     on medium+ risk changes and offload mechanical checks to parallel **Haiku** subagents. Fix minor review findings
     directly in the parent instead of spawning a new coding subagent.
6. **Heartbeats** (user direction, 2026-12-03): heartbeat every running delegate 30 min after it starts, then
   every 15 min until it finishes. Use `t3_thread_send` (steer), asking for a short status: items done / in progress,
   helpers and their models, test state, blockers, remaining effort. Also skim its activity for hung commands. On
   2026-12-03 a Hydrogen builder sat ~30 min on a hung `npx tsx -e` profiling script until a heartbeat woke it.

*(Historical 2026-12-02/03 pattern used parallel Opus 5.5 builders with Hydrogen grunt-work subagents and Sonnet 5.5
post-merge reviewers; superseded above per `~/.gemini/config/GEMINI.md`.)*

Other notes:
- **Cloudflare Worker deploys:** Pushing to `main` only triggers GitHub Pages (`.github/workflows/pages.yml`). Always
  update the Cloudflare Worker (`npm run worker:deploy`) as well whenever deploying/pushing changes so the API stays
  in sync with the frontend.
- Codex (GPT-6.1 Terra, used in Haven's audits) was **not authenticated** on 2026-12-02.
- Browser setup work (e.g. API keys): the parent drives the browser itself. It pauses only for sign-in pages, real
  blockers, or risky/major decisions, and **never attempts billing** without asking.
- Haven (`C:\T3 Code Projects\Item-finder`) has earlier V2 run records in `UNPUSHED_COMMIT_AUDIT.md` and
  `SCANNER_BUG_REPORT.md`.

## Run log

**Build round (2026-12-02/03).** Opus 5.5 builders in worktrees, each spawning Gemini 4 Hydrogen helpers:
- A, vehicle & coach: `t3/vehicle-lookup-and-coach` @ `5dda6a9`. 4 Hydrogen tasks; browser QA hit the Antigravity quota and A finished it.
- B, map, routing & traffic: `t3/map-routing-traffic` @ `0c91e17`. 5 Hydrogen tasks; tested live TomTom with the parent's `.env`.
- C, drive-plan engine & UI: `t3/drive-plan-engine-ui` @ `8783718`. 3 Hydrogen tasks.
- Lessons:
  - Builders hit the Claude 5-hour limit, and T3 auto-resumed them ("Continue where you left off") once the limit reset.
  - Heartbeats sent through `t3_thread_send` reach running children mid-turn.
  - Hydrogen helpers can hit Antigravity quotas, so the builder must be ready to finish their work.
- Parent integration: cue palette validated with the dataviz validator, route-local "Depart at" time zone, traffic place-name cleanup, and extra-time allowance scoring (verified on live routes).

**Review round (2026-12-03).** Four parallel Sonnet 5.5 (effort high) reviewers ran in worktrees from `cd82dc2`, with Haiku 5.5 helpers allowed: server, engine, client UI, and end-to-end. They only reported findings; the parent verified each one and fixed it.

| Reviewer | Findings | Fixed in | Highlights |
|---|---|---|---|
| Server | 18 | `3dcb638` | Route cache could OOM the process (count-only, lazy TTL). Abort during elevation poisoned the cache. No rate limits or TomTom quota breaker. Pacing queues blocked for 40 s or more. HTML stack traces on bad JSON. |
| Client UI | 11 + minors | `21a1d8d` | A late refresh reverted a newer style, price or route choice. One failed refresh killed auto-refresh and locked the plan step. Bad saved data white-screened the app. Missing request timeouts and cancel. |
| Engine | 11 | `ab589af` | "Cruise at 65" cue spanned a 50 mph zone. A negative-mass profile caused an infinite loop. Fuel spiked at Balanced from accel-rpm mis-pricing. Hill shaping cost fuel for engines. Scoring broke on outliers. |
| End-to-end | 15 | `37bd12a` | Routes crossed Canada (Detroit to Buffalo). Plan MPG was in lab terms, about 1.4× the sticker, because builder A's curve was lab-calibrated but builder C treated it as real-world. A stale plan stayed reachable after edits. No gzip. SPA 404 under dot-dirs. Leaflet unmount crash. |

Lessons:
- The end-to-end reviewer caught what per-area reviewers couldn't: cross-workstream contract semantics, such as what `constantSpeedConsumption` *means*, and live-provider behavior. Keep an end-to-end reviewer in every round.
- Overlapping findings, such as the refresh lifecycle (UI + E2E) and caches (server + E2E), increased confidence. De-duplicate before fixing.
- Reviewers mostly skipped Haiku helpers, because scripted probes on shared ports were faster to run directly. One helper died on the usage limit. Haiku is most useful for independent fuzzing.
- A day of builders plus reviewers exhausted Open-Meteo's free daily elevation quota (10k calls). Plans still work, with a warning.
- Never use a simplified land boundary as a hard "left the US" test: bays, causeways and riverfronts read as outside. Use provider avoidance (`avoid=borderCrossings`) plus a long-stretch (50 km or more) safety net.

**Stop signs & traffic lights round (2026-12-03).** The user asked for Hydrogen subagents to build it.
- Parent contract first: `TrafficControl` / `RouteCandidate.trafficControls` (undefined = unknown), `SignalSettings`
  (red chance, per-light overrides, red wait, per-light wait), `DrivePlan.controls` (incl. idle), `src/shared/signals.ts`.
- Build: three **Gemini 4 Hydrogen** children in worktrees (server OSM/Overpass lookup, engine MPG model, UI), each with
  Hydrogen helpers. All merged cleanly.
- Test round, run only after everything was merged (user: "do when done"): four **Sonnet 5.5 (high)** testers
  (server, engine, UI, end-to-end), checking bugs, performance and memory leaks, with EASY/HARD tags.
  - Highlights: saved settings never loaded (a TDZ in the store, pre-existing); Overpass timeout `remark`s were
    cached as "no controls" for 7 days; up to 8 s of extra latency; routes with unknown controls won ranking;
    turn + light double counting; keystroke re-plans; marker churn.
- Fix round: the parent fixed the EASY items in parent-owned code (hydration, clamping, route kept during per-light
  edits, honest refresh notice, a spoofable `cf-connecting-ip`, the elevation cache cap, `MinInterval` rounding,
  TomTom pacing + two-strike 429 breaker). **Opus 5.5** fixers took engine, server and UI, and also built the
  user's mid-round requests: user-set red-light wait and idle fuel/time in MPG.
- Lessons:
  - All three Opus fixers hit the 5-hour limit together, and T3 auto-resumed them at reset. Their uncommitted
    worktree changes survived.
  - The fixer briefs forgot the "use Hydrogen helpers" line, and the user had to ask mid-round. Put it in every Opus
    brief. Steers that arrive late mostly find the work already done.
  - Public Overpass is often "at capacity". `overpass.openstreetmap.fr` was the reliable mirror, and this machine's
    DNS can't resolve `overpass.private.coffee`. overpass-api.de says it is meant for browser/human use, so heavy
    production use needs a self-hosted Overpass or a paid source.
  - TomTom's free tier (~5 QPS) trips on two back-to-back route requests (3 calls each); routing calls are now paced.

**Coaching-advice round (2026-12-03).** The user chose the models: Hydrogen builders, then Haiku testers.
- Build: two **Gemini 4 Hydrogen** builders. The engine builder did decision-point light cues, settings-aware advice,
  corridors, the EV one-pedal baseline and the at-limit ETA reference. The server builder did stop-sign street names
  and a 20-route live ETA check. Their helpers were **Sonnet 5.5** for grunt work and **Haiku 5.5** for quick tests
  (user direction).
- Test: three **Haiku 5.5** testers (engine, server, end-to-end on live routes). They found real bugs: a missing
  "stop at the line" on downhill lights, an exponential junction walk (~20 s on duplicated ways), lights with no cue,
  late merged brake cues, and a route-wide warning shown for one failed alternative.
- Fix: the parent fixed the EASY items (cue text, warning scope, heuristic-stop wording, all six server items); one
  **Opus 5.5** fixer took the engine HARD items.
- Lessons:
  - A Hydrogen builder sat ~30 min on a hung profiling script until a heartbeat; the heartbeat cadence is now policy.
  - Haiku testers were fast and accurate, and every finding reproduced.
  - Hydrogen helpers rounding fixture numbers hid a bug; regenerate fixtures at full precision.

**Follow-ups (2026-12-03, late).** The parent did these directly, without delegating.
- User decision: every style cruises AT the posted limit (`maxCruiseFractionOfLimit = 1`, freeway eco band off). The user
  judged that the marginal fuel gain wasn't worth being out of step with traffic. Coach highway tips now say "hold the
  limit, not above it". Savings now come from launches, coasting and stops. The town-route gain floor is 3%, and coach
  level ordering allows 1 MPG / 3% noise because the PHEV minivan's blending flips Eco/Balanced by about 2%.
- A light 50-90 m after a stop sign is now its own intersection. It is costed and gets a keyed "right after the stop
  sign" cue. Absorption uses the 50 m cluster radius; the 90 m radius is only for matching provider maneuvers to OSM.
- A research-only **Gemini 4 Hydrogen** agent (helpers: Sonnet for research, Haiku for quick lookups) is investigating
  whether per-intersection red-light timing data exists: open data, ATSPM, commercial APIs, and estimating it ourselves.
  It changes no code.
- The red-light timing research finished (Hydrogen + 4 Sonnet research helpers, no code changes). Answer: **no free,
  self-serve US data source for per-intersection red durations.**
  - City open data has inventories only; Austin publishes a live `plan_id` but no durations.
  - State ATSPMs hold real phase data but have no public API.
  - USDOT CV-pilot datasets are small archival samples.
  - OSM: ~2M signals, timing tags essentially empty.
  - Commercial: TTS/Miovision live SPaT is OEM/enterprise only; INRIX, Iteris, TomTom Junction Analytics and Flow Labs
    sell probe delay / arrivals-on-green to agencies; HERE, TomTom and Google expose no timing.
  - Recommendation, if pursued: replace the flat 40%/30 s defaults with FHWA Signal Timing Manual / HCM priors by road
    class of the route vs. the cross street (major arterial ~40% red / ~18 s wait if stopped; minor street onto a major
    road ~70% / ~30-40 s). Optionally scale by time of day and TomTom congestion. Crowdsourcing only makes sense with a
    future live-drive mode. Nothing was implemented, at the user's request.
- A follow-up **Hydrogen** brainstorm agent (helpers: Sonnet for research, Haiku for lookups; research-only) is
  exploring less obvious ways to estimate red chance and wait per intersection. Ideas include TomTom short-leg routing
  probes, public timing sheets, street imagery, OSM features, light user feedback, open calibration datasets and agency
  partnerships. It reports a ranked shortlist; nothing is implemented.
- The brainstorm agent reported back (Hydrogen + 3 Sonnet and 1 Haiku research helpers; no code changes). Ranked ideas:
  1. a per-light prior from OSM structure already fetched (cross-street class, lanes, turn lanes, leg count), the
     movement (straight/left/right with right-on-red) and signal spacing (coordinated corridors), using the HCM
     platoon-ratio formula;
  2. time-of-day/weekday scaling (peak / midday / evening / late-night flash) from the route's local departure time;
  3. client-side import of timestamped GPX/OBD logs to calibrate the user's own lights;
  4. one-tap "was it red? short/long" feedback with local Beta-Binomial memory;
  5. later: Mapillary "No turn on red" signs.
  Rejected: TomTom short-leg probing and flow-data mining (TomTom ToS §11.4/§11.6.1 bar shared caches and derived
  databases), public timing sheets and ATSPM (don't scale), CCTV, GTFS-RT, trajectory ML.
  - **Side flag:** TomTom ToS §11.4 may bar the server's shared route cache (TomTom results reused across users). This
    needs a review; nothing has been changed.

**Smart light estimates round (2026-12-03, late).** The user picked brainstorm ideas 1, 2 and 5, plus cutting caching.
- Parent: contract (`TrafficControl.estimate` / `turnOnRed`, `SignalSettings.smartDefaults`; precedence is per-light
  override > estimate > global default) and a caching cut. TomTom results (routes, search, reverse geocode, tiles) are no
  longer shared between users (TomTom ToS §11.4); OSM-only answers keep their caches.
- Two **Hydrogen** builders, each with Sonnet helpers for grunt work and Haiku helpers for quick tests:
  - server: a per-light estimate model from OSM structure, movement, spacing and time of day (FHWA STM/HCM), plus
    right-on-red (NYC city rule, Mapillary "No turn on red" signs behind an optional `MAPILLARY_TOKEN`);
  - UI: the smart-estimates switch, "· est." chips with reasons, "Use estimate", and Mapillary attribution.
- **Haiku testers** run after the merge, per the user's standing preference.
- Mapillary is set up. The parent registered a read-only "Throttle Coach" app on the user's account after they signed in,
  and the token is in the gitignored .env as `MAPILLARY_TOKEN`; it isn't on the Worker yet. The UI builder's helper
  flagged Mapillary Terms §5, which bans use "in connection with real-time navigation or route guidance". **User
  decision (2026-12-03): keep Mapillary on**, treating Throttle Coach as pre-trip planning and coaching, with
  attribution shown.
- UI builder merged (`f32a73d`): smart-estimates switch, "· est." chips with reasons, "Use estimate", "No turn on red",
  and the Mapillary dotcompass logo + link (Terms §11) shown only when a light's estimate used Mapillary.
- Server builder merged (`8307438`). It adds `server/lib/signalEstimates.ts`: FHWA/HCM cycle and green-share priors, the
  platoon ratio in corridors, time-of-day regimes, NYC polygon, and Mapillary `map_features` (OAuth header, ±60 m bbox,
  ≤10 calls per request, 6 h TTL, aligned_direction). The live check found 4 real No-Turn-On-Red signs at Market & 7th, SF.
  - Caveat: Mapillary is often cut off by the 5 s traffic-controls deadline on dense routes.
- Three **Haiku 5.5** testers started (model + Mapillary, UI, end-to-end incl. the caching cut and TomTom usage per user).
- The Haiku testers hit the Claude 5-hour limit at ~00:00 (resets 02:10). T3 auto-resumes limit-stopped children at reset,
  as it did for the Opus fixers earlier today. Lesson: a day of parallel children (builders + helpers + testers) burns
  through the 5-hour window, so stagger rounds or keep helpers to the minimum on long days.
- 2026-12-04 09:16: the testers had NOT resumed by themselves 7 h after the reset (status "failed", pending limit-resume
  runs armed). A parent `t3_thread_send` (mode auto) restarted all three in place with their context.
  Lesson: after a limit, check children with task_status and nudge them; don't assume auto-resume.
- Haiku testers (resumed 09:16) all reported.
  - The model and UI testers both found the HIGH engine bug (per-light estimates ignored in cue text and cost);
    the parent fixed it (`2c5f4a1`). The parent also fixed the small UI items (`0f56ec8`) and raised the route
    rate-limit burst to 20.
  - The E2E tester's "in-flight sharing of TomTom" claim was a misread: the handler returns before the in-flight
    path whenever TomTom is in use.
  - One **Opus** fixer (with Hydrogen helpers) took the server items: the Overpass breaker blackout and slow hedging
    (live: 3 of 4 plans lost all lights, ~5.6 s each), Mapillary starvation and "absence = allowed", a loose
    direction match, no backoff or dedupe, the NYC polygon reaching into Nassau, city-rule on straight lights, early
    morning labelled evening, late-night minor approaches, and a turn tie-break.
  - Open user decision: the TomTom free-tier budget at scale (~36 calls/h per open tab with 5-min auto-refresh,
    ≈8 users × 8 h/day).
- The server fixer merged (`769d883`, 1185 tests).
  - Overpass: a per-endpoint breaker with backoff and half-open probes; latency-ranked endpoints with a race from t=0
    when latency is unknown or slow; slow-cancel strikes (catches overpass-api.de hanging).
  - Mapillary: its own 1.5 s budget (stretched while elevation runs), 16 calls, concurrency 8, 2 s timeout,
    negative caching and auth/429 cool-downs, in-flight dedupe, a facing-direction window, and absence → undefined.
  - Model: NYC polygon traced from OSM Queens, city-rule on right turns only, an early-morning regime, a late-night
    reduction for all approaches, waits capped at 0.6×cycle, turn tie-breaks and lane sanitising.
  - Live result: plans with lights went 0/3 → 2/3. The suburb plan missed by 110 ms at the 5 s soft deadline; its
    chunk then cached in the background.
  - Engine note: the features.ts stopWaitS calls only reach stop signs (certain stops), so settings don't matter there
    today.

**6 s deadline, TomTom usage limits & speedups round (2026-12-04).**
- Part 1 (`t3/raise-traffic-controls-soft-deadline` @ `0cd215a`, Opus 5.5 + Hydrogen helpers): raised
  `SOFT_DEADLINE_MS` from 5 s to 6 s (keeping `DEADLINE_MS = 8_000`) and clamped `MAPILLARY_BUDGET_MS` to remaining
  time under the 8 s hard cap (skipping fetches when `< 250 ms` remain).
- Part 2 (`t3/limit-tomtom-api-usage` @ `269e576`, Opus 5.5 + Hydrogen helpers): paused auto-refresh timer completely
  while `document.visibilityState === 'hidden'` (re-plans on return if stale), lengthened `TRAFFIC_REFRESH_MS` from
  5 min to 15 min, skipped TomTom `thrilling` call for Hypermiler/Eco without `preferTwistyRoads` (`thrillLevel < 50`),
  added per-UTC-day anonymous HMAC TomTom call accounting (`server/lib/tomtomUsage.ts`, `[tomtom] call ...` logs,
  `GET /api/usage`), and restated `server/app.ts` budgets in TomTom calls rather than plans.
- Route-speedup brainstorm (**Hydrogen `xhigh`**, read-only): identified `Q1`–`Q6` (detached warm-up chunks, Overpass
  mirror order + `MinInterval` hedge slot leaks, token-bucket TomTom dispatch, elevation concurrency 2→5 + `SharedInflight`,
  Mapillary spatial clustering, OSRM `polyline6` + `/match/`) plus edge tile caching (`M2`) and streaming (`A1`–`A2`).
- Merged Part 1 + Part 2 (`e554298`), then ran 3 parallel **Haiku 5.5 (`medium`)** reviewers (user direction) and fixed
  all findings directly in the parent (`fee3e84`): apply cached Mapillary signs when `< 250 ms` remain, share
  `thrillLevel`/`THRILL_MIN_EXHILARATION` via `src/shared/style.ts` and `clientIp` via `server/lib/rateLimit.ts`,
  separate tile-only clients from `MAX_CLIENTS` in `tomtomUsage.ts`, rate-limit `/api/usage`, track `inflightSig`
  for refreshes, add 30 s manual-refresh cooldown, and conditionalize sidebar copy for `departAt`.
- Speedups implementation round in progress: **Opus 5.5** (`Sonnet 5.5` + `Haiku 5.5` subagents only; Hydrogen
  forbidden per user direction) implementing `Q1`–`Q6` & `M5` in a worktree. Also updated these notes to match
  `~/.gemini/config/GEMINI.md` (2-tier flat orchestration, risk-based review, model routing).
- Speedups merged (`188f6da`). Post-merge review: **Sonnet 5.5 (`medium`)** replaced the Hydrogen concurrency review
  (user direction; the Hydrogen run, started by the earlier Gemini session, could not be cancelled from the Claude
  session and finished anyway), plus **Haiku 5.5 (`medium`)** for test hygiene/memory. Parent fixed directly:
  per-waiter `WindowPacer` timers (a shared timer dies with its request on Workers), `keepAlive`/`waitUntil` hook for
  warm-up and trailing Overpass/Mapillary work, `SharedInflight.run` rejects on the caller's own abort, Mapillary
  clusters registered in flight at planning time (no duplicate calls; refund for never-started clusters), no caching
  of truncated cluster answers, OSRM geometry guard and 3 s `/match` timeout.
  Lesson: a delegate started by one provider session can't be `task_cancel`ed after the parent thread switches
  provider; stop it from its own thread instead.

**Partial stop-sign/light results round (2026-12-04).** User: "use orchestrator v2, do not use Hydrogen this session". Routing followed
`~/.claude/CLAUDE.md` (the user clarified that **Main = the agent the user talks to**, i.e. the parent; CLAUDE.md now says so).
- Scout: three **Haiku 5.5** read-only scouts (server failure paths, client path, live repro). The live repro was decisive: odd end points
  were fine in Sacramento/NYC; an SF Stow Lake end produced one heavy Overpass chunk that timed out (7 s), wiping every candidate, and the
  single timeout opened breakers so the next unrelated requests got ALL_BLOCKED.
- Build: one **Opus 5.5** fixer in a worktree (`t3/preserve-partial-traffic-controls` @ `54baa47`): partial results + unknown spans
  (new optional `RouteCandidate.trafficControlsUnknownSpans`), tag-filter-first query (~6.5 s → ~3 s), isolated destination tail,
  split-and-retry, strike-based breaker, exception isolation, OSRM nearest-road retry, client hardening.
- Review (high risk; Hydrogen swapped out): 2 **Sonnet 5.5 (high)** reviewers with disjoint mandates (A: state/races/recovery;
  B: contracts/compat/security) + 1 **Haiku 5.5** hygiene. No blockers; the parent fixed every EASY item (`b6c2ded`, `49842e1`):
  snap cap/US check, cross-candidate cache eviction, strike decay, one early probe at a time, probe tokens, route-card partial label.
- Lessons: the perf test `perfControls` flaked under full-suite load on the *base* commit too; it now asserts relative to the
  first physics build. Run reviewers' test suites knowing that concurrent worktree runs inflate timings.
- Open decision for the user: start split retries early (~3 s) for cold areas where both public mirrors hang (Lake Merritt case).

**Spirited drives round (2026-12-04).** User asked for an area-based finder of fun drives, personalized to the car; no Hydrogen.
- Haiku scouts (server routing, frontend shell), then Main committed contracts, stubs, fixtures, the store `planDrive` action and the nav entry.
- Two Sonnet 5.5 workers via `delegate_task` in the shared checkout (disjoint files): car-fit engine (`src/engine/drives/**`) and UI
  (`src/features/drives/**` + an `area` prop on RouteMap). Main built the server discovery (`server/lib/driveDiscovery.ts`,
  `server/lib/roadCharacter.ts`, `server/routes/drives.ts`) in parallel. Both workers finished in one pass.
- Review without Hydrogen: two Haiku checklist reviewers (server+engine hygiene, UI checklist) plus Main's logic review and a live
  run against TomTom and OSRM. The live run caught what tests didn't: zero-fun town loops being offered, "sweepers" on city
  streets, an over-strong caution for 1% gravel, and "a MX-5" grammar.
