---
status: active
date: 2026-12-07
---
# 0004: GitHub Issues storage mode for static sites

## Decision
Add an optional static mode triggered by `data-github="owner/repo"` on the `peanut.js` script tag. No peanut-gallery server or database is required.

1. **Mapping.** One comment thread maps to one GitHub Issue labeled `peanut-gallery` by default (`data-github-label` overrides it, and `data-github-label=""` scans all issues containing the marker). Replies map to Issue comments. Open issues are open threads and closed issues are resolved threads.
2. **Metadata footer.** Page URL, context, and anchor JSON are appended to the Issue body inside `<!-- peanut-gallery:v1 {...} -->` below a `---` separator. The serializer escapes `-->` as `--\u003e` and the parser reads from the last marker in the body, so comment text cannot forge or break metadata.
3. **Zero-server sign-in.** GitHub's OAuth token endpoint does not send browser CORS headers. By default, sign-in asks for a fine-grained GitHub personal access token (`Issues: Read and write` on the target repo) stored per-repo in `localStorage`. Teams that want one-click OAuth can deploy `packages/github/oauth-worker.js` and pass `data-github-client-id` and `data-github-auth-url`.
4. **Permissions.** Repository push/maintain/admin collaborators get the `owner` role. Other authenticated users who can access the repo get `commenter`. `data-github-allow="a,b"` restricts access to listed GitHub usernames. `data-github-public="true"` enables unauthenticated read-only viewing on public repos.
5. **Transport boundary.** `peanut-github.js` registers `window.peanut.transport`, and `peanut-overlay.js` delegates network calls and sign-in UI through it when present. Server-mode sites load only `peanut.js` and `peanut-overlay.js` with zero change.
6. **Soft deletion.** The GitHub REST API cannot hard-delete Issues. Deleting a thread's only comment closes the Issue as `not_planned`, removes the label, and sets `deleted: true` in the metadata footer so it disappears from peanut-gallery. Deleting the root comment when replies exist sets `root_deleted: true` and keeps the replies visible.

## Alternatives ruled out
- Committing comments as JSON files via the GitHub Contents API: every comment or reply triggers a git commit, races on concurrent writes, and requires `Contents: Read and write` permission.
- Hosting a shared OAuth proxy on our own infrastructure: violates the no-hosted-service rule in ADR 0002.
- Requiring an OAuth proxy for all users: adds a server dependency for a mode meant to work on plain GitHub Pages.

## Why
Static sites on GitHub Pages need review comments without deploying a Worker or database. GitHub Issues already provide auth, permissions, notifications, history, and browser CORS. Requested by Nate 2026-12-07.
