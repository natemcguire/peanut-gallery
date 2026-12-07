# Learnings

- **`node --test test/` fails on Node 25** ("Cannot find module .../test"). Pass a glob instead: `node --test "test/*.test.js"`.
- **Comment-mode click catcher vs pins** (retired 2026-11-06): the full-screen catcher had to come before the pin layer in the shadow DOM or it covered the pins. The catcher is gone; a capture-phase click listener on `document` decides per click, and `composedPath()` containing the shadow host means the click was on our own UI.
- **Three codes per email per 15 minutes bites in tests.** Each browser test that signs in spends one code; a fourth sign-in for the same address in one run gets 429 and the code form never appears. Spread tests across the invited addresses.
- **Short quotes re-anchor to the wrong text.** Deleting a sentence made "twelve months" jump to another "twelve months" on the page, because a single matching space counted as context. Rule: a quote under 32 characters only re-anchors where 6+ characters of its prefix/suffix still match.
- **Do not decide a response's format from the path.** `export --remote` parsed `/api/export.md?resolved=0` as JSON because the path no longer ended in `.md`. Check `Content-Type`.
- **`npx` is a shell function in Nate's zsh** (`keys run -- npx`), which injects API keys. Use `command npx` when checking wrangler by hand so no Cloudflare keys reach it. `spawn('npx')` from Node uses the real binary.
- **Verify a Worker without deploying:** `npx wrangler@4.92.0 deploy --dry-run --outdir dist` bundles it with no auth, and `wrangler dev` plus `wrangler d1 execute <db> --local --file schema.sql` runs it on workerd with a local D1. Put `PEANUT_OWNER_TOKEN` in `.dev.vars`.
- **SRI needs CORS.** `<script integrity crossorigin>` fails unless the file has `Access-Control-Allow-Origin`. Workers static assets do not send it by default; the deploy writes a `_headers` file.
- **Text selection survives a click only if the button cancels mousedown.** The floating "Comment" button calls `preventDefault()` on mousedown and the overlay keeps a cloned Range from mouseup.
- **`document.elementsFromPoint` returns the shadow host, not its children.** Filter out the host element when finding what the user clicked under the comment-mode catcher.
- **Two reviewers in one headless Chrome:** `Target.createBrowserContext` gives each CDP page its own cookies and localStorage, like two browsers. No Playwright needed.
