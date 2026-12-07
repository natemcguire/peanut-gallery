# peanut-gallery

Embeddable pin and text-highlight comments for any web page. It exposes a Shadow DOM client overlay, a local SQLite or Cloudflare Workers/D1 API with email-code auth, a read-only MCP endpoint, and a serverless GitHub Issues mode for static sites.

```sh
npm link
peanut-gallery dev
curl -s http://localhost:4747/
```

## Install

Requires Node 22.13 or newer (uses built-in `node:sqlite`) and zero runtime dependencies.

```sh
git clone https://github.com/natemcguire/peanut-gallery.git
cd peanut-gallery
npm link
npm test
```

## Usage

### Local and deployed server

```sh
peanut-gallery init [--owner you@example.com] [--origin http://localhost:3000]  # create config, SQLite DB, and owner token
peanut-gallery dev [--port 4747] [--static ./site]                              # run local server and demo page (or serve folder)
peanut-gallery invite <email|@domain> [--role commenter|reader|owner] [--remote] # add member to allowlist
peanut-gallery revoke <email|@domain> [--remote]                                # remove member immediately
peanut-gallery members [--remote]                                               # list allowlist
peanut-gallery watch [--remote] [--json] [--exec "<cmd>"] [--all] [--once]      # stream comment changes to stdout
peanut-gallery export [--format md|json] [--out file] [--url /path] [--open-only] [--remote]  # dump threads
peanut-gallery share [--port 4747] [--static ./site]                            # expose dev server via cloudflared tunnel
peanut-gallery deploy [--target cloudflare] [--codes-in-dashboard] [--dry-run]  # deploy Cloudflare Worker + D1
```

Embed on your page:

```html
<script src="http://localhost:4747/peanut.js" async></script>
```

Sign in once with your email and 6-digit code, then click any element to pin a comment or select text to highlight it. Press `C` to toggle comment mode. Add `data-peanut-id="plan-pro"` to anchor pins to stable elements, or call `peanut.setContext({ slide: "cover" })` in SPAs and slide decks.

### Static sites and GitHub Pages (no server)

```sh
peanut-gallery static --github owner/repo --out ./peanut                        # copy 3 client scripts and print script tag
GITHUB_TOKEN=... peanut-gallery export --github owner/repo [--open-only]        # export GitHub Issue threads as Markdown or JSON
```

Embed on your static page:

```html
<script src="./peanut/peanut.js" data-github="owner/repo" async></script>
```

Reviewers sign in with a fine-grained GitHub token (`Issues: Read and write` on `owner/repo`) stored in browser `localStorage`, or via one-click OAuth using `packages/github/oauth-worker.js`. Each thread is one GitHub Issue with anchor metadata stored in a hidden HTML comment at the end of the body.

### HTTP API and MCP

```text
GET  /api/me                        current user and project
POST /api/auth/start                send 6-digit sign-in code (start, verify, signout)
GET  /api/threads                   list threads for url and context (POST creates, PATCH resolves)
POST /api/threads/:id/comments      add reply (PATCH / DELETE /api/comments/:id edits or deletes)
GET  /api/changes?since=<seq>       owner change feed used by watch
GET  /api/export.md                 export threads as Markdown (or /api/export.json)
GET  /api/members                   manage allowlist (owner only, supports POST and DELETE)
POST /mcp                           read-only MCP endpoint exposing list_threads and get_thread
```

Full protocol and anchoring rules live in [SPEC.md](SPEC.md) and [decisions/](decisions/README.md).

## Config

### Environment variables

| variable | default | effect |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | none | selects Cloudflare Workers + D1 in `deploy` |
| `CLOUDFLARE_ACCOUNT_ID` | inferred | pins Cloudflare account when token sees multiple |
| `RESEND_API_KEY` | none | sends sign-in codes via Resend (requires `mail.from` in `peanut.config.json`) |
| `PEANUT_URL` | `deploy.url` | server URL used by `--remote` CLI commands |
| `PEANUT_OWNER_TOKEN` | `.peanut/owner.token` | bearer token for `--remote` admin commands and `/mcp` |
| `GITHUB_TOKEN` / `GH_TOKEN` | none | authenticates `export --github` against private repos or higher rate limits |
| `GITHUB_API_URL` | `https://api.github.com` | overrides API base for `export --github` |

### Script attributes

| attribute | default | effect |
|---|---|---|
| `data-mode` | `comment` | set `off` to require pressing `C` before clicking to comment |
| `data-lazy` | none | set `key` to skip the startup `/api/me` check until `C` or `?peanut` |
| `data-github` | none | enables serverless GitHub Issues mode targeting `owner/repo` |
| `data-github-label` | `peanut-gallery` | issue label filter (set `""` for dedicated comments-only repos) |
| `data-github-public` | `false` | set `true` so signed-out visitors can read threads on a public repo |
| `data-github-allow` | none | comma-separated GitHub usernames permitted to sign in |
| `data-github-client-id` | none | GitHub OAuth App client ID for one-click sign-in |
| `data-github-auth-url` | none | URL of deployed `packages/github/oauth-worker.js` code exchanger |
| `data-github-scope` | `public_repo` | OAuth scope (use `repo` for private repositories) |
| `data-github-api` | `https://api.github.com` | overrides GitHub REST API base URL |

## Layout

```text
packages/
  cli/       CLI commands (init, dev, invite, watch, export, static, share, deploy)
  client/    browser stub (peanut.js), Shadow DOM overlay, GitHub adapter, demo pages
  github/    optional stateless Cloudflare Worker for GitHub OAuth code exchange
  mail/      sign-in code mailers (console, dashboard change feed, Resend)
  server/    Fetch-API handler, Node HTTP adapter, Cloudflare Worker entry, MCP, formatters
  store/     SQL store (node:sqlite and Cloudflare D1) and GitHub Issues store
decisions/   architecture decision records (0001 to 0004)
test/        node:test suites covering auth, API, CLI, GitHub mode, and headless Chrome
```

## Security and notes

- Sign-in codes are 6 digits, stored as salted SHA-256, valid 10 minutes, max 5 tries, rate limited to 3 per email per 15 minutes and 20 per IP per hour. `/api/auth/start` returns the same response whether or not an email is listed.
- Session tokens are stored hashed and sent as an `HttpOnly`, `Secure`, `SameSite=None` cookie plus a `localStorage` bearer fallback. Every request re-checks the allowlist, and writes require `Content-Type: application/json` and an allowed `Origin`.
- Secrets stay in environment variables or `.peanut/owner.token` (mode `600`, gitignored), never in `peanut.config.json`.
- Comment bodies are plain text and escaped on render.
- In GitHub mode, collaborators with push access get the `owner` role and other authenticated users get `commenter`. GitHub strips labels on `POST /issues` for non-collaborators on public repos, so set `data-github-label=""` on a dedicated comments repo if non-collaborators will open threads.
- Unauthenticated `data-github-public="true"` reads share GitHub's 60 requests/hour IP limit. The client sends `ETag` headers so unchanged polls return `304`.

## License

MIT
