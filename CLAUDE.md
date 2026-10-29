# CLAUDE.md: peanut-gallery

Open source "comment on any web page" library. Status: v0.1, M1 to M4 built and tested (see CHANGELOG); no live deploy yet. One script tag adds
pin/highlight comments; permissions are an email allowlist plus a one-time emailed code. Local first (`peanut-gallery dev`,
one SQLite file); `peanut-gallery deploy` picks a cloud target from API keys in env. The server uses only the standard
Fetch API so it runs on Node, Bun, Deno and Workers unchanged. Never depends on any SSO, and never shows anything
to visitors who are not on the list.

Read `docs/PRINCIPLES.md` and `decisions/` before architectural changes. Globals: `~/Projects/PREFERENCES.md`.

## Tech stack
- Language: JavaScript (ESM), no build step for the client
- Data: SQLite locally, D1 on Cloudflare
- Deploy: `peanut-gallery deploy` (Cloudflare first)
- Run locally: `node packages/cli/bin.js dev` (demo page at http://localhost:4747/, codes print in that terminal; `--static <dir>` for your own page). Tests: `npm test` (Node 22.13+, Chrome for the browser test)
- Layout: `packages/server/handler.js` (Fetch API only), `packages/store/sql.js` (all queries; sqlite.js and d1.js are drivers), `packages/client/peanut.js` (stub) + `peanut-overlay.js`, `packages/cli/`

## Hard rules
- Email + one-time code is the only built-in auth (ADR 0001)
- Local mode works with zero keys; cloud features turn on by key (ADR 0002)
- v0.1 additions to the spec (owner token, /api/members, schema extras, two-file client) are ADR 0003
- No runtime dependencies; no build step for the client
- Never run a real `deploy` without being asked; verify with `deploy --dry-run` and `wrangler dev` (see LEARNINGS)

## Working style
- Append to `CHANGELOG.md`; gotchas to `LEARNINGS.md`.
- Commit policy: only when asked.
- Prior art: two private, project-specific deck comment layers (one password + name picker, one SSO).
  They stay separate; see the private project registry for paths.
