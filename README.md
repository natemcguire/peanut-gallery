# peanut-gallery

**Comments on any web page. One script tag. Invite people by email.**

> Status: v0.1. The local loop, Cloudflare deploy code, text highlights, export and MCP work and are tested.
> Not on npm yet: from a clone, run `npm link` once and use `peanut-gallery` (or `node packages/cli/bin.js`).
> The `npx peanut-gallery` lines below work once the package is published. Design: [SPEC.md](SPEC.md).

```
$ npx peanut-gallery init
  created peanut.config.json
  created .peanut/peanut.db
  owner: you@example.com

$ npx peanut-gallery dev
  peanut-gallery running at http://localhost:4747
  add this to your page:
    <script src="http://localhost:4747/peanut.js" async></script>
  demo page: http://localhost:4747/
  sign-in codes print here.
```

Open your page. Press `C`. Click anything. Type. That's a comment. Or select some text and press `C` to comment
on the text itself.

`init` makes the email from `git config user.email` the owner (or pass `--owner you@example.com`). `dev` runs
`init` for you if you skip it. No page of your own yet? `dev` serves a demo page at `/`, and
`peanut-gallery dev --static ./site` serves a folder with the script tag already added.

Needs Node 22.13 or newer (it uses the built-in `node:sqlite`). No other dependencies.

## Invite someone

```
$ npx peanut-gallery invite alex@example.com
  alex@example.com can comment on http://localhost:4747

$ npx peanut-gallery invite @example.com --role reader
  anyone with an @example.com address can read comments on http://localhost:4747

$ npx peanut-gallery revoke alex@example.com
  alex@example.com removed from http://localhost:4747. Their access ends on their next request.
```

Alex opens the page, presses `C`, types their email, gets a 6-digit code, and is in. No accounts. No passwords. No SSO.
The list of emails is the permission system. Remove an email and that person is out on the next request.
`peanut-gallery members` lists who is on it.

In local mode the code prints in the terminal running `peanut-gallery dev`, and you pass it on.

Roles: `owner` (invite, revoke, delete any comment), `commenter` (post, reply, resolve, edit and delete their own),
`reader` (see comments only).

## Watch for comments

```
$ npx peanut-gallery watch
  watching local .peanut/peanut.db from change #0, every 2s. Ctrl-C to stop.
12:04  NEW      /pricing   #plan-pro      alex@example.com: "Is this monthly or annual?"
12:09  REPLY    /pricing   #plan-pro      you@example.com: "Annual. Fixing the label."
12:11  RESOLVED /pricing   #plan-pro      by you@example.com
```

`peanut-gallery watch` reads `.peanut/peanut.db` directly (no server needed), or a deployed URL with `--remote`. It
prints one line per change: `NEW`, `REPLY`, `EDITED`, `RESOLVED`, `REOPENED`, `DELETED`. The status line goes to
stderr, so stdout pipes cleanly into a notifier, a log or a coding agent.

- `--json`: one JSON object per line.
- `--exec "<cmd>"`: runs the command once per change, with the change JSON on stdin and `PEANUT_EVENT` set.
  Example: `--exec 'curl -s -d @- ntfy.sh/my-review'`.
- `--all` or `--since <seq>` replays older changes. By default it starts at the newest one.
- `--interval <seconds>`: 2 locally, 30 remote by default. `--once` prints what is new and exits.

## Export, and agents

```
$ npx peanut-gallery export                    # Markdown to stdout
$ npx peanut-gallery export --out review.json  # JSON
$ npx peanut-gallery export --open-only --url /pricing
```

The server has the same thing at `GET /api/export.md` and `/api/export.json` for signed-in members.

`POST /mcp` is a read-only MCP endpoint with two tools, `list_threads` and `get_thread`. Authenticate with the
owner token from `.peanut/owner.token`, or any member's session token. With Claude Code:

```
claude mcp add --transport http peanut http://localhost:4747/mcp \
  --header "Authorization: Bearer $(cat .peanut/owner.token)"
```

## Put it on the internet

```
$ npx peanut-gallery deploy --dry-run
peanut-gallery deploy (dry run: nothing is created, uploaded or sent)
  found CLOUDFLARE_API_TOKEN  -> Cloudflare Workers + D1
  found RESEND_API_KEY        -> codes go out by email from Review <review@example.com>
plan:
  1. create D1 database peanut-yourproject
       $ npx --yes wrangler@4.92.0 d1 create peanut-yourproject
  2. write .peanut/cloudflare/wrangler.json, .peanut/cloudflare/public/ (peanut.js, peanut-overlay.js, _headers) and .peanut/cloudflare/schema.sql
  3. create tables and copy local owners to D1
  4. deploy Worker peanut-yourproject
  5. set secret PEANUT_OWNER_TOKEN (from .peanut/owner.token)
  6. set secret RESEND_API_KEY (from env)
  7. save deploy.url and deploy.d1 to peanut.config.json
generated .peanut/cloudflare/wrangler.json:
  ...
script tag after deploy:
  <script src="https://peanut-yourproject.<your-subdomain>.workers.dev/peanut.js" integrity="sha384-..." crossorigin="anonymous" async></script>
```

`peanut-gallery deploy` reads your environment and picks a target from the keys it finds:

| Key(s) present | Target | Status |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` (+ `CLOUDFLARE_ACCOUNT_ID`) | Workers + D1 | built |
| `FLY_API_TOKEN` | Fly.io | planned |
| `RAILWAY_TOKEN` | Railway | planned |
| none | stays local and prints what to set | built |

For mail it needs `RESEND_API_KEY` plus `mail.from` in `peanut.config.json` (an address on a domain you verified in
Resend). Without a mail key, deploy refuses unless you pass `--codes-in-dashboard`. With that flag, codes show up in
`peanut-gallery watch --remote` as `CODE` lines for you to forward. SMTP is planned.

List the pages that may embed the script in `origins` in `peanut.config.json`. The API refuses every other origin.
Secrets never go in the config file. The owner token stays in `.peanut/` (gitignored) and becomes a Worker secret.

After a deploy, `watch`, `invite`, `revoke`, `members` and `export` take `--remote`.

The deploy path has been checked up to the cloud boundary: the generated Worker bundles with
`wrangler deploy --dry-run` and runs under `wrangler dev` against a local D1. It has not yet been run against a live
Cloudflare account.

Want a public URL for ten minutes? `npx peanut-gallery share` runs the dev server plus a
[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) quick tunnel
and prints the `trycloudflare.com` URL. Ctrl-C stops both. Without cloudflared it tells you how to get it.

## On your page

```html
<script src="https://peanut-yourproject.workers.dev/peanut.js" async></script>
```

- Visitors who are not signed in load a 1 KB stub and make one small `/api/me` request. Add `data-lazy="key"` to
  make that zero: the overlay then loads only when someone presses `C` or opens the page with `?peanut`.
- Pin a comment to something stable with `data-peanut-id="plan-pro"` (or any `id`). Without one, comments find
  their place again by the text they were on, then by CSS selector. If none of those match, the thread shows as
  "anchor lost" in the panel instead of vanishing.
- Slide decks and single-page apps: call `peanut.setContext({ slide: "cover" })` whenever the view changes. Threads
  are stored per page URL plus context.

```js
window.peanut = window.peanut || {};
peanut.context = { slide: "cover" };   // before the script loads
peanut.setContext({ slide: "pricing" }); // after
```

## What you get

- Pins on any element, and highlights on any text selection
- Threads, replies, edit, resolve, reopen, delete
- Email + one-time code sign-in, an invite list, three roles (owner, commenter, reader)
- Invisible to everyone not on the list. Your public visitors see nothing and load almost nothing
- Export to JSON or Markdown, and a read-only MCP endpoint an AI agent can use
- One SQLite file. Back it up with `cp`

Planned, not built yet: magic link in the code email, shared "project code" for trusted networks, SMTP mailer,
Fly.io and Railway targets, `bun:sqlite`, SRI pinning of the overlay file (the hash covers the stub only).

## What you don't get

No real-time cursors, no rich text, no user accounts, no analytics, no tracking. If you need those, use Figma.

## Security notes

- Codes are 6 digits, stored as salted SHA-256, valid 10 minutes, 5 tries, one active code per email. Sends are
  limited to 3 per email per 15 minutes and 20 per IP per hour. The sign-in form answers the same way whether or not
  an email is listed.
- Session tokens are stored hashed. The session is an `HttpOnly; Secure; SameSite=None` cookie (30 days) plus a
  bearer token in `localStorage` for browsers that block third-party cookies.
- Every request re-checks the allowlist. Writes need `Content-Type: application/json` and an allowed `Origin`.
- Comment bodies are plain text, escaped on render.

## Develop

```
npm test        # node:test: auth rules, API smoke test, CLI, and a headless Chrome test if Chrome is installed
npm run dev     # peanut-gallery dev in this folder
```

The server is `handler(request, env)` in `packages/server/handler.js`, using only the Fetch API and Web Crypto.
`packages/server/node.js` adapts it to `node:http`, and `packages/server/worker.js` to Cloudflare Workers.

## Why

Read [the article](docs/article.md).

## License

MIT
