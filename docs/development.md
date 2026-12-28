# Development

Technical details that used to live in the README. The full guide to the code, conventions, architecture and
deployments is [AGENTS.md](../AGENTS.md).

## Run it

You need Node 22 or newer.

```sh
npm install
npm run control-tiles   # stop signs and traffic lights (once per checkout)
npm run road-tiles      # curvy roads and scenic stops for Go for a drive (optional)
npm run catalog         # car list for when fueleconomy.gov is down (optional)
npm run dev             # API on :8787, web on http://localhost:5173
```

Set `API_PORT` and `WEB_PORT` to use other ports.

Production build served from Node: `npm run build`, then `NODE_ENV=production npm start` (app and API on :8787). The
live site runs on Cloudflare Pages and Workers instead; see "Deployments" in [AGENTS.md](../AGENTS.md).

## Environment variables

Copy `.env.example` to `.env`; every variable is explained there. Never commit `.env` or `.dev.vars`.

- `TOMTOM_API_KEY`: live traffic, search and map tiles (the free tier is enough). Without it the app uses OpenStreetMap
  routing with simulated traffic and labels it as such.
- `GOOGLE_CLIENT_ID`: turns on sign-in. Without it the app works with no accounts.

## Checks

`npm run typecheck`, `npm test` and `npm run build` must all pass.

## More docs

- [Architecture](architecture.md): how the main parts fit together, and who owns which files.
- [Data sources](data-sources.md): every source, which key it needs, and how the prebuilt data files are made.
- [Vehicle personalization](vehicle-personalization.md): how a car's profile, traits and advice are built.
- [Performance audit](audits/performance-audit.md): measurements and fixes from December 2026.
- [Orchestrator V2 notes](history/ORCHESTRATOR_V2_NOTES.md): a history of how the project was built.
