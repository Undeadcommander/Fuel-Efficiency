# Spoken-cues companion (option 2): implementation plan

Goal: speak DrivePlan cues (accelerate / cruise / coast / brake / corner ...) through the car speakers while Apple/Google Maps does turn-by-turn on CarPlay / Android Auto. Planning doc only, dated 2026-12-04.

## 1. Decision: where does it live?

| Option | Verdict |
|---|---|
| (a) PWA only | **Not viable on iOS** (primary target). Android Chrome is plausible but unproven. |
| (b) Capacitor shell around this repo's web build | **Recommended**, if we build it at all. |
| (c) Separate RN/Expo or Swift app | Rejected: duplicates or packages the engine for no gain. |

**(a) PWA.** Reports (not Apple statements) say iOS does not keep `watchPosition` running when the page is locked or backgrounded, and WebKit says keeping sites running with the screen off is unsupported. In standalone PWAs `document.hidden` can stay false while locked, Wake Lock reportedly fails for home-screen apps, and audio stops when a standalone app leaves the foreground (WebKit bug 198277, still reported on recent iOS). Native `AVSpeechSynthesizer` has also been seen pausing on lock without a proper background audio session, so web `speechSynthesis` would be no better. A silent-audio hack would be fragile and App-Store-irrelevant. Android Chrome: Firefox bug notes suggest a running `watchPosition` can continue in background, but there is no guarantee under Doze/battery limits and no foreground-service notification. Treat as unverified. A PWA can still be a **foreground-only fallback** (screen on, phone on a mount): cheap, and it works as a dev/test harness.

**(b) Capacitor.** The same Vite build (`dist/`) loads in a WebView. Native plugins supply background location, an audio session and native TTS. The engine, store and plan UI are reused unchanged. Native code is limited to ~3 plugin integrations plus config. The Worker/GitHub Pages deploy is untouched: Capacitor is an additive `capacitor.config.ts`, `ios/` and `android/` folders (or a sibling `native/` dir), and a build step that points at the existing `/api` base URL.

**(c) Separate app.** Reuse needs extracting `src/engine`+`src/shared` into a package (a monorepo split of this Vite/Worker setup, new CI, versioning) or re-fetching plans only, which loses scoring/cues unless the API computes them. Higher cost, no payoff over (b).

**Is it worth it versus GPX + Maps links?** Only if "spoken coaching" is the product differentiator. GPX/links give a route; they give no live coaching. Cost: Apple Developer account ($99/yr), Play account ($25 once), App Review, background-location justification, and likely a paid or third-party location plugin. Recommendation: **ship GPX + links first; validate demand with a foreground-only PWA "Drive mode" (phase 1, S/M), then do Capacitor only if users use it.** Do not start native work before a real-car test of phase 1 shows the cues are good enough to be worth speaking.

## 2. Architecture

- **Getting the plan onto the phone.** Same app: the Capacitor build shares the Zustand store, so a user who planned on the phone just taps "Start coaching". Cross-device (plan on desktop, drive on phone): add a plan-ID/share link later. Serialize `DrivePlan` plus the route polyline (`RouteCandidate.points`) as JSON, a few hundred KB; store in KV via the Worker with a short-lived ID, show QR. Phase 3, optional.
- **Offline.** On Start, persist the plan (points, cues, profile) locally (IndexedDB or Capacitor Preferences). Driving mode must make zero network calls. Re-plan on traffic refresh is disabled in drive mode (cue positions must stay stable).
- **Progress matching** (new pure module, no DOM): precompute cumulative distance per polyline vertex. For each fix, search only a window ahead of the last matched index (e.g. last -50 m to +1 km), project onto segments, take the min-distance projection, return `alongM`, `crossTrackM`. Reject fixes with accuracy > 50 m or implausible jumps. Dead-reckon on speed when GPS is poor (tunnels).
- **Off-route.** Maps' roads will differ from ours. Stay "on route" while cross-track < ~40 m (or < 2x accuracy); after N consecutive far fixes enter `drifting`: stop speaking, keep matching with a wider window, and **re-acquire** when a fix returns within threshold and monotonic progress resumes. Never reroute ourselves; say at most one "Coaching paused: off planned route" and "resumed" per drive.
- **Triggering.** Fire a cue when `alongM >= cue.atDistanceM - lead`, lead = clamp(speed x ~6 s, 60 m, 400 m), shorter for `brake`/`stop`, longer for `coast`. Fire each cue id once; skip cues already passed (e.g. after re-acquire). If cue is within a spoken-text collision window of another, drop the lower-priority one (priority: stop/brake > coast > corner/fun > accelerate > cruise > info).
- **Speaking rules.** Use short spoken text derived from `title` (`src/engine/cues/text.ts` gets a `spokenText(cue)` variant, <= ~10 words, units in mph/ft). Min 8 s between utterances, max ~6/min. Use `queueStrategy: Flush` semantics for stale cues (never speak an obsolete "coast now"). Quiet mode: only brake/stop/safety; Silent: none. Nav-voice detection is **not possible** from a third-party app on iOS or Android; mitigate with the audio session (ducking/interrupt options) and a "speak only at +N s after maneuver" heuristic using Maneuver positions (avoid speaking within ~150 m before a turn from `RouteCandidate.maneuvers`, when Maps is most likely talking).

## 3. Platform specifics

**iOS.**
- Audio: category `.playback`, mode `.voicePrompt` (forum-recommended, not Apple guidance), options `[.duckOthers, .interruptSpokenAudioAndMixWithOthers]`. Apple: `duckOthers` lowers other sessions' volume, implicitly sets `mixWithOthers`, is only allowed with playAndRecord/playback/multiRoute, and "if your app provides occasional spoken audio, such as ... turn-by-turn navigation ... you should also set `interruptSpokenAudioAndMixWithOthers`". That last option pauses *other spoken audio* (Maps' voice), which means our cue could cut off Maps. Safer default: `[.duckOthers]` only, or `.mixWithOthers`, with the "interrupt spoken" option as a setting after real-car testing. Apple also says use ducking only briefly: activate the session just before speaking, deactivate (with `notifyOthersOnDeactivation`) after.
- Background modes: `UIBackgroundModes` = `location` and `audio`. Location: `allowsBackgroundLocationUpdates`; "When In Use" + background mode works while the drive is started in the app and shows the blue status-bar indicator; "Always" is not required for a user-started session and is harder to justify in review. Prefer When In Use. (Apple page not retrievable; from general knowledge.)
- TTS: `AVSpeechSynthesizer`. Known risk: speech pausing on device lock even with a background audio session (Apple forum thread 849627); must be tested on device.

**Android.** Foreground service of type `location` (permissions `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_LOCATION`, plus fine/coarse location; Play Console declaration required). Cannot start a location FGS from the background without `ACCESS_BACKGROUND_LOCATION`, so start it while the app is visible. Use Android `TextToSpeech` with `AudioAttributes` usage `USAGE_ASSISTANCE_NAVIGATION_GUIDANCE` and audio focus `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` (from general knowledge, not fetched).

**Capacitor plugins.**
- Location: `@capawesome-team/capacitor-background-geolocation` (Capacitor 8+, FGS on Android, background mode on iOS, active support, but needs a paid Capawesome Cloud plan). Transistorsoft: mature, Android release builds need a paid licence, keys version-specific. `@capgo/background-geolocation`: MIT, vendor-claimed free alternative (maturity unverified). Evaluate with a real drive before committing.
- TTS: `@capacitor-community/text-to-speech` (maintained 2026; iOS category `ambient`/`playback`, `queueStrategy`, but **no ducking/mix options**). Expect to write a small custom Swift/Kotlin plugin (~150 lines each) for session options and audio focus. This is the main native work.
- Battery: use a 5-10 m distance filter, 1 Hz max, balanced accuracy mode, stop on arrival or stationary timeout, show a notification (Android) and expect a visible drain; document it.

## 4. Safety and policy

- Reuse the engine's AGENTS.md rule: spoken text derives only from existing cues, so it inherits "never exceed the posted limit". Add a test that every spoken string for fixture plans contains no speed target above `profile.limitMs`, and a lint list of banned words ("race", "flat out", "push"). `fun` cues are spoken only as legal/carry-momentum phrasing; skip `fun` cues entirely in Quiet mode and on city-street sections.
- Distraction: audio-only, no interaction while moving. Start/stop is one tap before driving; large Pause button; lock UI if speed > ~5 mph (still allow pause/stop via lock-screen media controls / hardware buttons). No notifications beyond the required Android FGS one.
- Disclaimers at start: not a navigation or safety system; obey signs/conditions; driver responsible; first-run acknowledgement stored.
- Store risks: App Review 4.2 (minimum functionality / web-wrapper) argues for real native value (background coaching) and not a bare WebView; background location needs a clear purpose string and a justification; Play requires an FGS type declaration and a prominent location disclosure. Speaking over navigation is not itself prohibited as far as I could find, but audio interruption (the `interruptSpoken` option) can annoy users and reviewers, so default to ducking. Privacy: location stays on-device; update the privacy policy.

## 5. Milestones

| # | Milestone | Effort |
|---|---|---|
| 0 | GPX + Maps links (in flight). | done/S |
| 1 | **Pure engine, no native**: `src/engine/coaching/` (`matcher.ts`, `trigger.ts`, `speech.ts` w/ `spokenText`, `session.ts` state machine) + tests. | M |
| 2 | Foreground "Drive mode" UI in `src/features/drive/` (Web Geolocation + `speechSynthesis` + Wake Lock behind a `LocationSource` / `SpeechSink` interface), settings (volume style, quiet mode, lead). Store slice in `src/state/store.ts` (parent-owned). | M |
| 3 | Real-car test of 2 on Android Chrome and iOS Safari (foreground). Go/no-go gate. | S |
| 4 | Capacitor shell: `capacitor.config.ts`, `ios/`, `android/`, `npm run cap:sync`; adapters `NativeLocationSource`, `NativeSpeechSink` (custom plugin w/ audio session / focus). | L |
| 5 | Plan sync (share ID/QR via Worker KV), offline storage. | M |
| 6 | Store submission, privacy/disclosures, battery tuning. | M |

Touch points: `src/shared/types.ts` (optional `spokenText?` on DrivingCue only if precomputed, parent-owned), `src/engine/cues/text.ts` (C-owned), `src/features/plan/DrivePlanView.tsx` (a "Coach me" button), `package.json` (Capacitor deps; parent).

**Test strategy.** Simulated GPS playback: a `FakeLocationSource` that walks `RouteCandidate.points` from `src/shared/fixtures/**` at configurable speed, with noise (sigma 5-15 m), dropouts, and a detour variant (parallel road offset 30-80 m, a wrong turn and rejoin). Assert: each cue spoken exactly once, ordered, within lead tolerance; no speech while drifting; rate limit holds; no cue spoken after being passed; resume after rejoin. A `FakeSpeechSink` records utterances with timestamps. Device-only checks (audio ducking with live Maps, lock behaviour) stay a manual checklist.

**Open questions for you**
1. Is iOS or Android the primary phone? (Drives plugin choice.)
2. Willing to pay $99/yr + a possible location plugin licence?
3. Should Maps' voice be interrupted, or only ducked (our speech may overlap it)?
4. Is phase 3's foreground-only mode acceptable as the shipped v1?
5. Cross-device planning (desktop -> phone) required, or phone-only?
6. Do you want an external TTS voice (cloud, offline cache) or system voices only?

## Sources (actually read)
- Apple, AVAudioSession `duckOthers`: https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/duckothers.md
- Android, foreground service types (location): https://developer.android.com/develop/background-work/services/fgs/service-types
- Capawesome Background Geolocation: https://capawesome.io/plugins/background-geolocation/
- capacitor-community/text-to-speech: https://github.com/capacitor-community/text-to-speech
- Search-result summaries only (page bodies not opened): Ionic forum "PWA Geolocation watchPosition pauses" https://forum.ionicframework.com/t/pwa-geolocation-watchposition-pauses/231595 ; WebKit bug 198277 https://bugs.webkit.org/show_bug.cgi?id=198277 ; Apple forum 849627 https://developer.apple.com/forums/thread/849627 ; Transistorsoft README https://github.com/transistorsoft/capacitor-background-geolocation ; Capgo alternative post https://capgo.app/blog/transistorsoft-background-geolocation-alternative/

## Could not verify
- Whether current iOS (26.x) PWAs can run `watchPosition`/speech in background (only forum/bug reports).
- Apple pages for `mixWithOthers`, `interruptSpokenAudioAndMixWithOthers`, background-location handling, and App Review Guidelines (fetch failed); iOS "When In Use" background behaviour and 4.2 applicability are from general knowledge.
- Android TTS `USAGE_ASSISTANCE_NAVIGATION_GUIDANCE`/ducking details, Play location-disclosure rules.
- Whether Maps voice is interrupted vs. overlapped under each option set, and nav-voice detectability (believed impossible).
- Capawesome pricing; `@capgo/background-geolocation` maturity; Transistorsoft current pricing.
- Real-world battery cost.
