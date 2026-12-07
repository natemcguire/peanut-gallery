# peanut-gallery: spec v0.1

Drafted 2026-10-29. Status: M1 to M4 built as v0.1 (2026-10-29). Implementation choices that extend this spec are in decisions/0003.

## 1. Problem

Getting feedback on a web page (a deck, a staging site, a proposal, a docs page) means screenshots in chat,
PDFs with sticky notes, or "slide 4, second bullet" messages. Figma made click-to-comment normal, but only
inside Figma. We have built this twice for our own work, each time bolted to one project:

| | Client proposal deck | Fund decks |
|---|---|---|
| Who can comment | Anyone past the deck password, picks a name | Team members via SSO handoff |
| Identity | Self-asserted name | SSO member id |
| Anchor | slide id + x/y fraction | slide id + x/y percent |
| Hiding from the client | D1 bound on Pages preview env only, prod hostnames refused | Script loads only when `/api/me` reports an editor |
| Storage | D1 `comments` table | D1 `deck_comments` table |

peanut-gallery is the general version: comment on any page, with permissions built in, and no dependency on someone's SSO.

## 2. Goals

1. One script tag on any page, framework-free.
2. Permissions from an email allowlist plus a one-time code. No passwords, no accounts, no third-party auth.
3. **Local first.** `peanut-gallery dev` runs everything on your machine with one SQLite file. Deployment is optional.
4. **Cloud by key.** `peanut-gallery deploy` picks a cloud target from the API keys in the environment.
5. `peanut-gallery watch` polls local or deployed storage and prints one line per change.
6. Comments are readable by agents (JSON, Markdown, MCP).

## 3. Non-goals (v1)

Real-time presence, rich text, file attachments, mentions with notifications to non-members, SSO/OIDC (a
plugin hook later), public comment sections (this is review, not discussion).

## 4. Pieces

```
packages/
  client/   peanut.js: the browser overlay. Vanilla JS, no deps, < 20 KB gzipped.
  server/   handler(request, env) -> Response. Standard Fetch API only, so it runs on
            Node 18+, Bun, Deno and Cloudflare Workers unchanged.
  store/    Store interface + adapters: sqlite (better-sqlite3 / bun:sqlite), d1.
  mail/     Mailer interface + adapters: console (dev), resend, smtp.
  cli/      peanut-gallery init | dev | invite | revoke | watch | export | deploy | share
```

## 5. Modes

### 5.1 Local (default)

- `peanut-gallery dev` starts the server on `localhost:4747`, storage `.peanut/peanut.db`, mailer `console`
  (codes print in the terminal; you are the only person who needs one).
- Useful as-is for: reviewing your own pages, handing comments to a coding agent, LAN review.
- `peanut-gallery share` opens a temporary public tunnel (cloudflared quick tunnel if installed, otherwise prints how
  to get one) so a remote reviewer can join for a session. Needs a real mailer key, or the owner reads codes
  from the terminal and passes them on.

### 5.2 Cloud (by key)

`peanut-gallery deploy` checks the environment in order and uses the first target it can:

| Key(s) present | Target | Storage |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` (+ `CLOUDFLARE_ACCOUNT_ID`) | Workers | D1 |
| `FLY_API_TOKEN` | Fly.io machine | SQLite on a volume |
| `RAILWAY_TOKEN` | Railway service | SQLite on a volume |
| none | stays local, prints what to set | |

Override with `--target`. Mailer follows the same rule: `RESEND_API_KEY` -> Resend, `SMTP_URL` -> SMTP,
neither -> deploy refuses unless `--codes-in-dashboard` (the owner reads codes in `peanut-gallery watch` and forwards them).

v1 ships the Cloudflare target only. Fly and Railway are listed so the config shape does not change later.

`peanut.config.json` records the result, so later deploys are one command and `peanut-gallery watch --remote` knows the URL:

```json
{
  "project": "deck-review",
  "origins": ["https://preview.example.pages.dev", "http://localhost:3000"],
  "deploy": { "target": "cloudflare", "url": "https://peanut-deck-review.workers.dev", "d1": "<uuid>" },
  "mail": { "from": "Review <review@example.com>" }
}
```

Secrets never go in the config file. They stay in env.

### 5.3 Watch

`peanut-gallery watch [--remote] [--interval 30] [--json]`

- Local: reads `.peanut/peanut.db` directly (no server needed). Remote: `GET /api/changes?since=<cursor>` with an
  owner token.
- Output: one line per event (`NEW`, `REPLY`, `EDITED`, `RESOLVED`, `REOPENED`, `DELETED`). `--json` gives
  one JSON object per line for scripts and agents.
- Cursor is a monotonically increasing `seq` column, so polling is cheap and never misses or repeats.
- `--exec "<cmd>"` runs a command per event with the event JSON on stdin (ntfy, Slack webhook, etc.).

## 6. Permissions: email + code

Roles per project: `owner` (invite, revoke, delete any), `commenter` (post, reply, resolve, delete own),
`reader` (see comments, cannot post).

Allowlist entries are exact emails or domains (`@example.com`), each with a role.

Sign-in:
1. Overlay asks for email. Server answers the same way whether or not the email is listed (no enumeration).
2. If listed, server emails a 6-digit code. Code is stored as SHA-256 + salt, expires in 10 minutes, 5 tries,
   one active code per email. Rate limit: 3 sends per email per 15 minutes, 20 per IP per hour.
3. Correct code -> session cookie (`HttpOnly; Secure; SameSite=None` for cross-origin embeds, 30 days) plus a
   bearer token in `localStorage` as fallback where third-party cookies are blocked.
4. Every request re-checks the allowlist. Revoking an email ends access on the next request.

Optional **magic link** in the same email (link carries the code). Optional **project code**: a shared
passphrase that lets a listed domain skip the email step on trusted networks. Off by default.

## 7. Anchoring

A comment stores enough to find its spot again after the page changes:

```json
{
  "url": "/pricing",
  "anchor": {
    "id": "plan-pro",                       // data-peanut-id or element id, if present (most stable)
    "selector": "main section:nth-of-type(2) .card:nth-child(3)",
    "quote": { "exact": "$49 / seat", "prefix": "Pro ", "suffix": " billed" },
    "x": 0.42, "y": 0.18                    // fraction of the anchor element box
  },
  "viewport": { "w": 1440, "h": 900 }
}
```

Resolution order: `data-peanut-id` -> element id -> text quote -> selector -> page-level fallback (shown in the
panel as "anchor lost"). Text quote format follows the W3C Web Annotation `TextQuoteSelector`.

Slide decks and SPAs: the host page can call `peanut.setContext({ slide: "cover" })`, which becomes part of the
URL key. That is all both decks need.

## 8. Data model (SQLite / D1)

```sql
members  (email PK, role, added_by, created_at)          -- '@domain' rows allowed
codes    (email PK, hash, expires_at, tries)
sessions (token_hash PK, email, created_at, expires_at)
threads  (id PK, url, context, anchor JSON, resolved, created_by, created_at)
comments (id PK, thread, author_email, author_name, body, created_at, edited_at, deleted)
changes  (seq INTEGER PK AUTOINCREMENT, kind, thread, comment, at)   -- feeds peanut-gallery watch
```

## 9. HTTP API

```
POST /api/auth/start      {email}
POST /api/auth/verify     {email, code}          -> session
GET  /api/me
GET  /api/threads?url=&context=
POST /api/threads         {url, context, anchor, body}
POST /api/threads/:id/comments {body}
PATCH /api/threads/:id    {resolved}
PATCH /api/comments/:id   {body}
DELETE /api/comments/:id
GET  /api/changes?since=  (owner token)          -> peanut-gallery watch --remote
GET  /api/export.{json,md}
POST /mcp                 (read-only tools: list_threads, get_thread)
```

CORS: only origins listed in `origins`. All writes need `Content-Type: application/json` (blocks simple-form CSRF).

## 10. Client behaviour

- Loads a 1 KB stub. Fetches the full overlay only after `/api/me` says signed in, or after the user presses
  `C` or opens `?peanut`. Public visitors cost one small request at most; set `data-lazy="key"` for zero.
- Comment mode is on as soon as a commenter is signed in (v0.2, 2026-11-06): a click on anything that is not a
  link, button or field becomes a comment on that element, caught in the capture phase so the page never sees
  it; everything interactive keeps working. No click catcher, so text can still be selected. `data-mode="off"`
  on the script tag restores press-C-first.
- Toolbar: Comment (C), Threads panel, resolved toggle, sign-out.
- Polls `/api/threads` every 30s while the tab is visible. No websockets in v1.
- Overlay lives in a Shadow DOM so host CSS cannot break it and it cannot break the host.

## 11. Security notes

- Bodies are plain text, escaped on render. No HTML, no Markdown rendering in v1.
- Codes and session tokens stored hashed only.
- `peanut.js` served with SRI hash printed by `peanut-gallery deploy` for pinned embeds.
- Production hiding pattern from the client deck: run peanut-gallery only on preview hosts by listing only preview origins.

## 12. Milestones

1. **M1 local loop**: server + sqlite store + console mailer + client pins + `dev`, `invite`, `watch`. Done
   when two browsers on localhost can comment and `peanut-gallery watch` prints both.
2. **M2 deploy**: D1 adapter, Resend mailer, `deploy` for Cloudflare, `watch --remote`, `share`.
3. **M3 anchoring**: text highlights, quote re-anchoring, "anchor lost" handling, `setContext`.
4. **M4 agents + export**: Markdown/JSON export, MCP endpoint, `--exec`.
5. **M5 migrate our own**: move the client-deck review layer onto peanut-gallery as the first real user.

## 13. Open questions

- Name: `peanut-gallery` is free on npm (checked 2026-10-29). Package and CLI share the name. Check GitHub org.
- Do we need `reader` in v1, or is it owner/commenter only?
- Should the fund decks keep their SSO version, or adopt peanut-gallery with an SSO plugin later? (Recommendation: keep it;
  it is working and tied to Ops membership.)
- Hosted version (peanut-gallery as a service) or strictly self-hosted? Spec assumes self-hosted only.
