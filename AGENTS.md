# Throttle Coach: agent guide

A web app that coaches drivers on how to drive **their specific car** efficiently, with a user-chosen
**efficiency ↔ exhilaration** level. It plans US routes with **live traffic** and gives **where/how to
accelerate, cruise, coast and brake** along the route. Routing works only inside the United States, and the app
tells the user when they are in an unsupported area.

## Environment (this machine)

- `npm install` (a fresh worktree needs it; `npm run control-tiles` too, for stop signs and lights), `npm run dev` (API :8787 + Vite :5173 with an `/api` proxy),
  `npm test`, `npm run test:perf` (engine timing; run after engine changes), `npm run lint`, `npm run typecheck`, `npm run build`.
- `TOMTOM_API_KEY` lives in `.env` (gitignored, see `.env.example`), and local Worker secrets live in `.dev.vars` (gitignored). Never commit keys or send them to the browser.
  New git worktrees do not inherit gitignored files automatically; the T3 `Install deps & env` worktree setup script copies `.env` and `.dev.vars` from the main checkout when missing.
  Without a key the server must fall back to OpenStreetMap routing (OSRM) plus **simulated** traffic, labeled as such.
- **Deployments:** Pushing to `main` deploys both halves automatically. The frontend is **Cloudflare Pages**
  at https://throttle-coach.pages.dev/ (Git-connected project `throttle-coach`, branch `main`, root `/`). Build
  command `npm ci && npm run typecheck && npm test && npm run catalog && npm run road-tiles && npm run build`, output `dist`, env
  `NODE_VERSION=22` and `VITE_API_BASE=<Worker URL>`. Security and cache headers (CSP, nosniff, Referrer-Policy,
  Cache-Control) live in `public/_headers`; `public/404.html` must stay (without it missing files come back as the app and are cached); a new browser-side origin (API, tiles, images) must be added to its CSP.
  The API Worker `throttle-coach-api` deploys through **Workers Builds** (connected to the same repo, branch `main`;
  build `npm ci && npm run typecheck && npm test`, deploy `npm run worker:deploy`, which also applies D1 migrations;
  env `NODE_VERSION=22`; preview builds for other branches off), so
  the live API stays in sync with the frontend (CORS headers, new endpoints, wire format). After a push, check that
  both the Pages build and the Worker build succeeded; if the Worker build failed, deploy it by hand with
  `npm run worker:deploy`. The dashboard settings can drift from this file: check them through the Cloudflare API.
  **Daily catalog check:** a Worker Cron Trigger (`wrangler.jsonc`, `server/lib/catalogRefresh.ts`) rebuilds the frontend through
  the `PAGES_DEPLOY_HOOK_URL` secret; no push is needed for fresh EPA data. Details in docs/architecture.md.
  Worker CORS takes exact
  origins in `ALLOWED_ORIGINS` (`wrangler.jsonc`); Pages preview URLs (`<hash>.throttle-coach.pages.dev`) are
  intentionally not allowed.
- **Account data encryption: read before deploying, rolling back, or touching `USER_DATA_KEY`.** Synced account data
  (`settings` / `my_drives` rows in D1) is encrypted at rest with the Worker secret `USER_DATA_KEY`
  (`server/lib/userDataCrypto.ts`, since 2026-12-17).
  - **Never roll the Worker back** (`wrangler rollback`, dashboard "Rollback", or redeploying an older commit) to a
    version from before encryption (anything without `server/lib/userDataCrypto.ts`). Old code can't read encrypted rows:
    every signed-in sync fails until you roll forward again. Fix forward instead.
  - **Never replace or delete the key.** A secret can't be read back, and without the key the stored data is
    unreadable for good. The owner keeps a backup outside the repo. To rotate, move the old key to `USER_DATA_KEY_OLD`
    first (the background sweep then re-encrypts rows to the new key; drop the old key only once no row names it, see
    the header of `userDataCrypto.ts`). Writes never overwrite a row sealed under an unknown key.
  - `USER_DATA_KEY_REQUIRED=1` in `wrangler.jsonc` turns accounts off (503) without a valid key, so the secret must
    exist before a Worker deploy; `npm run worker:deploy` refuses to run while it is missing
    (`scripts/check-worker-secrets.mjs`). Never set the key in `wrangler.jsonc` vars or print it.

## Stack

Vite + React 19 + TypeScript (strict) · Zustand store · Leaflet / react-leaflet · Express 5 API proxy (run by `tsx`) ·
Vitest (+ Testing Library, jsdom per file via `// @vitest-environment jsdom`).

## Architecture (details on demand)

Read the matching section of [docs/architecture.md](docs/architecture.md) before changing that area, and update it when behavior changes:
`Data flow & route streaming` · `Shell` · `Map` · `Phone sheet` · `Reload` · `Go for a drive (discovery)` · `Accounts & sync` · `Conditions & risk` · `Vehicle personalization` · `Server modules` · `Things the compiler cannot check` · `Ownership` (only when a brief assigns you a workstream).
Before changing a car's profile, traits or advice, read `docs/vehicle-personalization.md`.

Rules that are easy to break:
- No router: `store.step` picks the screen. Change screens with `goTo(step)` (`src/shell/goTo.ts`), not `setStep`.
- One map for the whole app (`MapHost` in `App.tsx`): screens show it with `<ScreenMap>` (`LazyRouteMap.tsx`), one mounted at a time. Never render `<RouteMap>`/`<LazyRouteMap>` directly in a screen or add a second `<MapHost>`.
- `planOff` (`src/state/store.ts`) runs synchronously in tests and before the Web Worker loads, then asynchronously. Its `make()` and `done()` must re-read `get()`, and `make()` returns `undefined` when superseded, or late answers overwrite newer state while tests still pass.
- Never read elevation tiles back from a canvas: Brave alters the pixels.
- Risk is display-only (apart from the "Hide high-risk" filter); it never changes the fun/fit ranking.
- Group powertrains with `src/shared/powertrain.ts` (there is an `extended-range-ev` type); never compare strings.
- Cars without good data get standardized advice, never precise-looking numbers built on class averages.

## Conventions

- **Units**: SI internally (m, s, m/s, kg, L, kWh). Show US units (mi, mph, gal, MPG/MPGe, ft) via `src/shared/units.ts`.
- **Style semantics** come only from `src/shared/style.ts` (`styleToWeights`, `styleDynamics`, `EFFICIENCY_LEVELS`).
- **Safety**: never recommend exceeding the posted limit, racing, or unsafe following/cornering. "Fun" means
  more engaging roads, brisker (legal) acceleration, and carrying momentum. Every "fun" cue still has to be legal and sane.
- **Design**: use the CSS tokens in `src/styles/tokens.css` and the utilities in `src/styles/global.css`
  (`.card .stack .row .btn .btn.primary .chip .badge.{eco,ok,warn,danger,info} .alert.{info,warn,danger} .field .input .select .panel .muted .subtle .eyebrow .text-link .float-card .float-btn .ws*`; `.pill .link-row .ws-pad` in `later.css` and the map's signs in `map/marks.css`, which the start screen goes without), and the shared controls in `src/shell/`
  (`Dialog`, `RadioSeg`, `SwitchRow`, `icons`).
  Feature CSS goes in a `.css` file beside the feature, imported by its component. Never hard-code colors.
  Cue colors are `--cue-<kind>`. Light and dark must both work.
- **Responsive**: usable at 360px wide with no horizontal page scroll. Keyboard accessible, with labeled inputs.
- **Errors**: every network UI has loading, empty and error states. Server errors use the `ApiError` JSON shape.
- **Quality bar**: `npm run typecheck`, `npm test`, and `npm run build` all pass before you finish. The build fails when the
  startup download, or that plus the start screen's form and map, passes its size limit (`startupSizeLimit` in `vite.config.ts`): load code the first screen does not need
  with `import()`, and raise the limit only on purpose.
