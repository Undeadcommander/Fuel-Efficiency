# Orchestrator V2 notes

How this project uses T3 Code's Orchestrator V2 (`delegate_task`). Future projects should read this before
asking how V2 should be used.

## The user's preferred pattern (set 2026-12-02)

1. **Parent scaffolds contracts first.** Shared types, API contract, store, app shell, design tokens, fixtures and
   stub modules all get committed before any delegation, so every child builds against the same interfaces.
   File ownership is written down in `AGENTS.md`.
2. **Parallel builders.** About three workstreams, each a **Claude Opus 5.5** child (`claudeAgent` /
   `claude-opus-5-5`) in its own **worktree** (`isolation: "worktree"`, branched from the parent commit).
3. **Hydrogen grunt work.** Each Opus child spawns **Gemini 4 Hydrogen** subagents (`antigravity` /
   `gemini-4-hydrogen`, `isolation: "shared"` so they work in the child's checkout) for grunt work and testing.
   Children only do this when the brief explicitly says to.
4. **Merge.** Children commit on their worktree branch (no push) and report branch + SHA. The parent merges,
   resolves conflicts, and runs typecheck/tests/build.
5. **Review round.** Parallel review agents (same Opus → Hydrogen arrangement) audit the merged app in
   worktrees. The parent verifies findings and fixes small ones directly.

Other notes:
- Codex (GPT-6.1 Terra, used in Haven's audits) was **not authenticated** on 2026-12-02.
- Browser setup work (e.g. API keys): the parent drives the browser itself. It pauses only for sign-in pages, real
  blockers, or risky/major decisions, and **never attempts billing** without asking.
- Haven (`C:\T3 Code Projects\Item-finder`) has earlier V2 run records in `UNPUSHED_COMMIT_AUDIT.md` and
  `SCANNER_BUG_REPORT.md`.

## Run log

Filled in as delegates finish. See the end of this file.
