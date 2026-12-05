# Drive mode: implementation plan

Status: plan, 2026-12-04. Phase 1 of [spoken-cues-companion.md](spoken-cues-companion.md): a **foreground** web
"Drive mode" that follows the phone's GPS along the planned route and speaks the drive plan's coaching cues. No native
code. It is the cheap test of whether spoken coaching is worth a Capacitor app.

## 1. What the driver gets

- On the drive plan (and each spirited drive once planned), a **Start Drive mode** button.
- A short **pre-drive check**, done while parked:
  - location permission
  - a "Test voice" tap, which also unlocks speech on iPhone
  - screen-awake support
  - the safety acknowledgement (first time only)
  - a tip: "Start Google/Apple Maps navigation first with the buttons above, or let CarPlay show Maps, then come back here"
- A **full-screen, glanceable drive screen**:
  - the current cue, large: "Ease off — coast to 35"
  - the next cue and the distance to it
  - the posted limit at your position
  - a status chip: On route, Off route (paused), or Weak GPS
  - only three controls: Mute, Quiet/Full, End
- **Spoken cues** through the phone, or through the car when the phone is on CarPlay or Bluetooth audio. They are short, never more than one every ~8 s, and never stale.
- **Off-route handling.** When Maps takes a slightly different road, coaching pauses quietly ("Coaching paused, off the planned route") and resumes when the driver rejoins. Drive mode never re-routes.
- **End-of-drive card**: miles on route, cues given, and time. No fuel claims, because we can't measure fuel.

How it fits with CarPlay: the car screen shows Apple Maps or Google Maps, while the phone stays on our page with its
screen awake (Wake Lock). Our speech goes to the car audio like any other app audio. **This needs a real-car check**
(milestone 5).

Out of scope for v1:
- background or screen-off operation (needs the Capacitor app)
- our own turn-by-turn directions (Maps does that)
- cross-device hand-off (plan on a desktop, drive on a phone)
- custom voices

## 2. Key decisions

| Topic | Decision | Why |
|---|---|---|
| Where it lives | This web app, new workstream **E: Drive mode** | Reuses the store, the plan and the engine; no new deploy |
| Mounting | Full-screen overlay rendered by `App` while a session is active, **not** a new `Step` | Avoids the step focus effect and `canVisit`. The plan screen stays intact underneath. |
| Plan stability | **Freeze** a snapshot of the route and plan on Start. Pause `useTrafficAutoRefresh` while driving. | A re-plan renumbers cue ids and can switch routes mid-drive (`store.ts` refresh, `generate.ts:265`) |
| Reload safety | Persist the snapshot in `localStorage` under its own key (one plan, about 100–400 KB), resumable for 12 h | The main store persists no plan. A reload mid-drive must not lose it. |
| Location | `watchPosition` with `enableHighAccuracy: true`, `maximumAge: 0`. Reject fixes with accuracy over 50 m. | Foreground only; the screen stays on |
| Screen awake | `navigator.wakeLock.request('screen')`, re-requested on `visibilitychange`. If unsupported, a warning in the pre-drive check. | iOS Safari 16.4+; home-screen apps from iOS 18.4 (verify) |
| Speech | `speechSynthesis` behind a `SpeechSink` interface. The first utterance comes from the Start/Test tap. | iOS only speaks after a user gesture |
| Network | None while driving | Dead zones on twisty roads |

## 3. Engine: `src/engine/coaching/` (pure TS, no DOM)

**`types.ts`** (contracts, written first by Main)
- `Fix`: `{ lat, lng, accuracyM, speedMs?, headingDeg?, t }`
- `MatchState`: `'searching' | 'on-route' | 'drifting' | 'finished'`
- `Progress`: `{ state, alongM, crossTrackM, speedMs, limitMs? }`
- `SpokenCue`: `{ cueId, text, priority }`
- Interfaces: `LocationSource` (`start(onFix, onError)`, `stop()`) and `SpeechSink` (`speak(text)`, `cancel()`, `speaking`).

**`matcher.ts`**: `createRouteMatcher(points)` returns `update(fix) → { alongM, crossTrackM, onRoute }`.
- Projects each fix onto polyline segments inside a window around the last match (from −50 m to +1.5 km).
- **First fix:** searches the whole route, using heading agreement to break ties. This lets the driver start mid-route.
- **Loops:** the windowing stops a loop's start from snapping to its finish.
- **Out-and-back:** the windowing plus heading picks the right direction on the shared road.
- **Off route:** when the cross-track distance exceeds max(40 m, 2 × accuracy) for 3 fixes, the state becomes drifting. The window then widens, and the driver rejoins when 2 fixes in a row are back on the line while moving forward.
- **Dead reckoning:** for up to 10 s of lost GPS (tunnels), estimate progress from the last speed.

**`spoken.ts`**: `spokenText(cue): string`, at most about 10 words, derived from `cue.kind`, `cue.title` and `cue.targetSpeedMs`.
- Uses mph and ft, with no parentheses or symbols.
- **Never states a speed above the posted limit.** The test checks this against `profile.limitMs` at the cue.
- A banned-word list ("race", "push", "flat out", "send it").
- `fun` cues speak only legal, momentum-carrying phrasing.

**`trigger.ts`**: `createCueScheduler(plan, route, settings)` returns `next(progress, now) → SpokenCue | undefined`.
- **Lead distance:** `clamp(speed × leadS, 60 m, 400 m)`, with `leadS` set per kind: brake/stop 7 s, coast 9 s, the others 5 s.
- **Once only, never late:** each cue id fires once, and cues already passed (by more than 30 m) are skipped.
- **Priority:** when several cues are due at once, the higher priority wins. The order is stop/brake > traffic > coast > hill > fun > accelerate > cruise > info.
- **Rate limit:** at least 8 s between utterances and at most 6 a minute. A higher-priority cue may cancel a lower one that is mid-sentence.
- **Turn quiet zone (setting, on by default):** no non-critical cue within 150 m before a turn maneuver, because the Maps voice is likely talking there.
- **Quiet mode:** brake, stop and traffic cues only.

**`session.ts`**: `createDriveSession({ plan, route, location, speech, clock, settings })`, a state machine.
- States: `idle → searching → on-route ⇄ drifting → finished`, plus `paused` (muted) and `error` (location denied).
- Emits a `DriveSnapshot` for the UI: the current and next cue, progress, the limit and the status.
- Status announcements happen once per transition: paused, resumed, finished.

**`simulate.ts`**: `FakeLocationSource(route, { speedProfile, timeScale, noiseM, dropouts, detour, seed })`.
- Walks the route along the plan's speed profile, with seeded noise.
- Can add GPS dropouts and a parallel-road detour (offset 30–80 m, then rejoin).
- Doubles as the **"Preview with voice"** feature (×4 speed) on the plan page, and as the dev route `?simulate=1`.

## 4. UI: `src/features/drive/`

- **`DriveMode.tsx`:** the overlay root. It owns the session lifecycle, the Wake Lock and the `visibilitychange` handling.
- **`PreDriveCheck.tsx`:** the pre-drive check (permission, Test voice, Wake Lock status, acknowledgement, the Maps tip, and the `OpenInMaps` buttons).
- **`DriveScreen.tsx`:** the main driving screen.
  - Big text: the current cue at about 2.2rem and the next cue at 1.2rem, with the distance.
  - A limit badge and a status chip.
  - Three 56 px buttons.
  - Forced high contrast using tokens. It respects dark mode and defaults to dark at night.
  - No scrolling, and it works at 360 px in both orientations.
- **`DriveSummary.tsx`:** the end-of-drive card.
- **`driveStore.ts`:** a small local Zustand store for the session snapshot, the settings (mute, quiet, turn quiet zone, voice) and the persisted resume data.
- **`webLocation.ts`, `webSpeech.ts`, `wakeLock.ts`:** browser adapters behind the engine interfaces.
- **Accessibility:**
  - The cue text sits in a polite live region, which is off when the voice is on, to avoid double speech.
  - Every control is keyboard reachable.
  - Escape opens the End confirmation.

**Parent (Main) touch points**
- `App.tsx`: render `<DriveMode/>` when the drive store is active, and pass `!driving` into `useTrafficAutoRefresh`.
- `DrivePlanView.tsx`: add a "Start Drive mode" button and a "Preview with voice" button.
- `AGENTS.md`: add the ownership row for E (`src/engine/coaching/**`, `src/features/drive/**`) and the data flow.

## 5. Safety

- **Speeds:** cues come only from existing plan cues, which already obey AGENTS.md's rule never to recommend exceeding the posted limit. Spoken text gets its own limit test and banned-word test.
- **Acknowledgement:** shown the first time, as a list:
  - Drive mode is not a navigation or safety system.
  - Obey signs and conditions.
  - Set everything up before driving.
  - A passenger should handle the phone.
- **While moving (over 5 mph):** settings are hidden, and only Mute and End stay available. End asks for confirmation with a single large button.
- **Data:** no tracking leaves the device, and the GPS track is not stored. The privacy note gets one line.

## 6. Milestones and orchestration

| # | Milestone | Who | Size |
|---|---|---|---|
| 0 | Contracts (`coaching/types.ts`), workstream E stubs, AGENTS.md row | Main | S |
| 1a | `matcher.ts` + `simulate.ts` + tests | Sonnet worker A | M |
| 1b | `spoken.ts` + `trigger.ts` + tests | Sonnet worker B | M |
| 1c | `session.ts` state machine, snapshot persistence, `App` mount, traffic-refresh pause | Main (in parallel) | M |
| 2a | `features/drive` UI: PreDriveCheck, DriveScreen, Summary, CSS, component tests | Sonnet worker C | M |
| 2b | Web adapters (location, speech, Wake Lock) + "Preview with voice" | Main | S |
| 3 | Review: logic and state reviewer (Hydrogen, unless you'd rather not) plus a Haiku test-and-diff hygiene check; Main fixes the findings | — | S |
| 4 | Simulated end-to-end run on the 4 `REAL_ROUTES` fixtures and the spirited-drive fixtures | Main | S |
| 5 | **Real-car test.** iPhone on CarPlay with Apple Maps; Android with Google Maps; a loop drive from GPX in OsmAnd. Go/no-go for Capacitor. | You | S |

Scouting (Haiku) happens before 1a, 1b and 2a. Workers own disjoint files.

## 7. Tests and acceptance

- **Simulated drives:** a seeded `FakeLocationSource` with fake timers, run over the `REAL_ROUTES` and drive fixtures. It must hold that:
  - every cue on the driven path is spoken exactly once, in order, within its lead window
  - nothing is spoken while drifting or after a cue has been passed
  - the rate limit holds
  - a loop and an out-and-back finish correctly
  - a mid-route start acquires the right spot
  - a 30 s dropout doesn't fire a burst of stale cues
- **Spoken-text tests:** for every fixture plan, there is no speed above the limit, no banned words, and the text is 12 words or fewer.
- **Component tests:** the pre-drive gating (permission denied, speech unavailable, no Wake Lock), the controls while moving, and that End restores the plan screen.
- **Quality bar:** `npm run typecheck`, `npm test` and `npm run build` all pass. The screens are checked at 360 px in light and dark modes.
- **Done:** the real-car checklist from milestone 5 is filled in.

## 8. Open questions

1. **Primary phone:** iPhone or Android? This decides which real-car test matters most.
2. **Our own turn prompts:** speak our own turn prompts as an opt-in, for drivers using no navigation app? It's useful for exact spirited loops, but it edges toward being a navigator.
3. **GPS speed on screen:** show the GPS speed next to the posted limit, or only the limit?
4. **Plan-page preview:** should "Preview with voice" ship to users, or stay a developer tool?
5. **Reviews:** Hydrogen for the milestone 3 review, or Haiku plus Main only, as in the spirited-drives round?

## Verify on device (not confirmed from docs)

- **CarPlay audio:** Safari `speechSynthesis` plays through CarPlay audio while Maps runs on the car screen, and Maps ducks or mixes rather than cutting it off.
- **Screen awake:** Wake Lock holds in iOS Safari and in an iOS 18.4+ home-screen app for a 1 h drive.
- **GPS rate:** `watchPosition` keeps a 1 Hz fix rate in foreground Safari and Chrome with the screen on.
- **Battery:** drain over a 1 h drive with the screen on and GPS at high accuracy.
