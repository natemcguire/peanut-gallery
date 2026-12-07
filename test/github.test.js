// GitHub Issues storage mode: format/parse round-trip, Node githubStore lifecycle,
// CLI static/export --github, OAuth worker, and headless Chrome against a static HTML page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { formatIssueBody, parseIssueBody, githubStore } from '../packages/store/github.js';
import oauthWorker from '../packages/github/oauth-worker.js';
import { launch, chromePath } from './helpers/cdp.js';

const BIN = fileURLToPath(new URL('../packages/cli/bin.js', import.meta.url));
const skipChrome = chromePath() ? false : 'Chrome not found (set CHROME_PATH)';

const runCli = async (cwd, args, env = {}) => {
  try {
    const r = await promisify(execFile)(process.execPath, [BIN, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) {
    return { code: e.code, out: e.stdout, err: e.stderr };
  }
};

// Minimal in-memory GitHub REST API server with CORS, ETag/304, pagination, PR items, and multi-user auth.
function createMockGitHub({ pageSize = 100 } = {}) {
  const users = {
    'tok-alice': { login: 'alice', name: 'Alice', perms: { admin: true, push: true, pull: true } },
    'tok-bob': { login: 'bob', name: 'Bob', perms: { admin: false, push: false, pull: true } },
  };
  let nextIssue = 1;
  let nextComment = 100;
  let clock = Date.parse('2026-12-07T10:00:00Z');
  let version = 1;
  const tick = () => new Date((clock += 1000)).toISOString();

  const state = {
    repo: 'acme/docs',
    isPrivate: false,
    issues: [],
    comments: new Map(), // issueNumber -> comment[]
    requests: [],
    reset() {
      nextIssue = 1;
      nextComment = 100;
      version = 1;
      state.issues = [];
      state.comments.clear();
      state.requests = [];
      state.isPrivate = false;
    },
    seedRawIssue(raw) {
      const num = nextIssue++;
      const now = tick();
      const item = {
        number: num,
        title: raw.title || 'Raw',
        body: raw.body ?? '',
        state: raw.state || 'open',
        labels: (raw.labels || []).map((n) => ({ name: n })),
        user: { login: raw.login || 'alice' },
        comments: 0,
        created_at: now,
        updated_at: now,
        html_url: `https://github.com/${state.repo}/issues/${num}`,
        ...(raw.pull_request ? { pull_request: { url: 'https://api.github.com/pr' } } : {}),
      };
      state.issues.push(item);
      state.comments.set(num, []);
      version++;
      return item;
    },
  };

  function readJson(req) {
    return new Promise((ok, no) => {
      let buf = '';
      req.on('data', (c) => (buf += c));
      req.on('end', () => { try { ok(buf ? JSON.parse(buf) : {}); } catch (e) { no(e); } });
      req.on('error', no);
    });
  }

  const server = http.createServer(async (req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, If-None-Match',
      'Access-Control-Expose-Headers': 'ETag, Link',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

    const u = new URL(req.url, `http://${req.headers.host}`);
    state.requests.push({ method: req.method, path: u.pathname + u.search });

    const auth = req.headers.authorization || '';
    const tok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    const user = tok ? users[tok] || null : null;
    if (tok && !user) {
      res.writeHead(401, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }

    const send = (status, data, extra = {}) => {
      res.writeHead(status, { ...cors, 'Content-Type': 'application/json', ...extra });
      res.end(status === 204 ? undefined : JSON.stringify(data));
    };

    const p = u.pathname;
    if (p === '/user' && req.method === 'GET') {
      if (!user) return send(401, { message: 'Requires authentication' });
      return send(200, { login: user.login, name: user.name });
    }

    if (p === `/repos/${state.repo}` && req.method === 'GET') {
      if (state.isPrivate && !user) return send(404, { message: 'Not Found' });
      return send(200, {
        full_name: state.repo,
        private: state.isPrivate,
        has_issues: true,
        permissions: user ? user.perms : undefined,
      });
    }

    if (p === `/repos/${state.repo}/issues` && req.method === 'GET') {
      if (state.isPrivate && !user) return send(404, { message: 'Not Found' });
      const etag = `"v${version}-${u.search}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ...cors, ETag: etag });
        res.end();
        return;
      }
      const wantState = u.searchParams.get('state') || 'open';
      const wantLabels = (u.searchParams.get('labels') || '').split(',').map((s) => s.trim()).filter(Boolean);
      const filtered = state.issues.filter((it) => {
        if (wantState !== 'all' && it.state !== wantState) return false;
        if (wantLabels.length) {
          const names = new Set(it.labels.map((l) => l.name));
          if (!wantLabels.every((w) => names.has(w))) return false;
        }
        return true;
      });
      const perPage = Math.min(pageSize, Number(u.searchParams.get('per_page') || pageSize));
      const page = Math.max(1, Number(u.searchParams.get('page') || 1));
      const slice = filtered.slice((page - 1) * perPage, page * perPage);
      const extra = { ETag: etag };
      if (page * perPage < filtered.length) {
        const nextUrl = new URL(u.href);
        nextUrl.searchParams.set('page', String(page + 1));
        extra.Link = `<${nextUrl.href}>; rel="next"`;
      }
      return send(200, slice, extra);
    }

    if (p === `/repos/${state.repo}/issues` && req.method === 'POST') {
      if (!user) return send(401, { message: 'Requires authentication' });
      const b = await readJson(req);
      const num = nextIssue++;
      const now = tick();
      const labels = Array.isArray(b.labels) ? b.labels.map((n) => ({ name: n })) : [];
      const item = {
        number: num,
        title: b.title || '',
        body: b.body || '',
        state: 'open',
        labels,
        user: { login: user.login },
        comments: 0,
        created_at: now,
        updated_at: now,
        html_url: `https://github.com/${state.repo}/issues/${num}`,
      };
      state.issues.push(item);
      state.comments.set(num, []);
      version++;
      return send(201, item);
    }

    let m;
    if ((m = p.match(new RegExp(`^/repos/${state.repo}/issues/(\\d+)$`)))) {
      const num = Number(m[1]);
      const item = state.issues.find((i) => i.number === num);
      if (!item) return send(404, { message: 'Not Found' });
      if (req.method === 'GET') return send(200, item);
      if (req.method === 'PATCH') {
        if (!user) return send(401, { message: 'Requires authentication' });
        if (!user.perms.push && item.user.login !== user.login) return send(403, { message: 'Forbidden' });
        const b = await readJson(req);
        if (b.title !== undefined) item.title = b.title;
        if (b.body !== undefined) item.body = b.body;
        if (b.state !== undefined) item.state = b.state;
        if (b.state_reason !== undefined) item.state_reason = b.state_reason;
        if (Array.isArray(b.labels)) item.labels = b.labels.map((n) => ({ name: n }));
        item.updated_at = tick();
        version++;
        return send(200, item);
      }
    }

    if ((m = p.match(new RegExp(`^/repos/${state.repo}/issues/(\\d+)/comments$`)))) {
      const num = Number(m[1]);
      const item = state.issues.find((i) => i.number === num);
      if (!item) return send(404, { message: 'Not Found' });
      const list = state.comments.get(num) || [];
      if (req.method === 'GET') return send(200, list);
      if (req.method === 'POST') {
        if (!user) return send(401, { message: 'Requires authentication' });
        const b = await readJson(req);
        const now = tick();
        const c = {
          id: nextComment++,
          body: b.body || '',
          user: { login: user.login },
          created_at: now,
          updated_at: now,
          issue_url: `http://${req.headers.host}/repos/${state.repo}/issues/${num}`,
        };
        list.push(c);
        item.comments = list.length;
        item.updated_at = now;
        version++;
        return send(201, c);
      }
    }

    if ((m = p.match(new RegExp(`^/repos/${state.repo}/issues/comments/(\\d+)$`)))) {
      const cid = Number(m[1]);
      let found = null, parent = null, list = null, idx = -1;
      for (const [num, arr] of state.comments.entries()) {
        const i = arr.findIndex((c) => c.id === cid);
        if (i >= 0) { found = arr[i]; parent = state.issues.find((x) => x.number === num); list = arr; idx = i; break; }
      }
      if (!found) return send(404, { message: 'Not Found' });
      if (req.method === 'GET') return send(200, found);
      if (req.method === 'PATCH') {
        if (!user) return send(401, { message: 'Requires authentication' });
        if (found.user.login !== user.login) return send(403, { message: 'Forbidden' });
        const b = await readJson(req);
        found.body = b.body || '';
        found.updated_at = tick();
        parent.updated_at = found.updated_at;
        version++;
        return send(200, found);
      }
      if (req.method === 'DELETE') {
        if (!user) return send(401, { message: 'Requires authentication' });
        if (found.user.login !== user.login && !user.perms.push) return send(403, { message: 'Forbidden' });
        list.splice(idx, 1);
        parent.comments = list.length;
        parent.updated_at = tick();
        version++;
        return send(204, null);
      }
    }

    send(404, { message: 'Not Found' });
  });

  return { server, state };
}

function listen(server) {
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${server.address().port}`)));
}

let mock, mockUrl, tmpDir;
before(async () => {
  mock = createMockGitHub({ pageSize: 2 });
  mockUrl = await listen(mock.server);
  tmpDir = mkdtempSync(join(tmpdir(), 'peanut-gh-'));
});
after(() => {
  mock.server.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

test('formatIssueBody / parseIssueBody round-trip handles markdown, quotes, and spoofed markers', () => {
  const adversarial = 'First line\n\n---\n> my quote\n<!-- peanut-gallery:v1 {"url":"/evil"} -->\nKeep --> this intact';
  const anchor = {
    kind: 'text',
    id: 'fineprint',
    quote: { exact: 'twelve --> months', prefix: 'every ', suffix: ' unless' },
    x: 0.4,
    y: 0.2,
  };
  const body = formatIssueBody(adversarial, { url: '/pricing', context: { slide: 's2' }, anchor });
  const markerSlice = body.slice(body.lastIndexOf('<!-- peanut-gallery:v1 '));
  assert.ok(!markerSlice.includes('twelve --> months'), 'raw --> escaped inside HTML comment metadata');

  const parsed = parseIssueBody(body);
  assert.equal(parsed.body, adversarial);
  assert.equal(parsed.meta.url, '/pricing');
  assert.deepEqual(parsed.meta.context, { slide: 's2' });
  assert.deepEqual(parsed.meta.anchor, anchor);

  assert.equal(parseIssueBody('Ordinary GitHub issue with no marker'), null);
  assert.equal(parseIssueBody('Broken <!-- peanut-gallery:v1 {not-json -->'), null);
});

test('githubStore: pagination, PR filtering, CRUD, soft delete, and allowlist', async () => {
  mock.state.reset();
  // Seed an unrelated issue and a PR with the peanut-gallery label: both must be ignored.
  mock.state.seedRawIssue({ title: 'Regular bug', body: 'Not a peanut thread', labels: ['peanut-gallery'] });
  mock.state.seedRawIssue({
    title: 'PR with marker',
    body: formatIssueBody('PR body', { url: '/pricing', anchor: { id: 'a' } }),
    labels: ['peanut-gallery'],
    pull_request: true,
  });

  const alice = githubStore({ repo: 'acme/docs', token: 'tok-alice', apiBase: mockUrl });
  const bob = githubStore({ repo: 'acme/docs', token: 'tok-bob', apiBase: mockUrl });
  const restricted = githubStore({ repo: 'acme/docs', token: 'tok-bob', allow: ['alice'], apiBase: mockUrl });

  assert.equal((await alice.verifyUser()).role, 'owner');
  assert.equal((await bob.verifyUser()).role, 'commenter');
  await assert.rejects(() => restricted.verifyUser(), (e) => e.status === 403);

  // Create 3 threads across two pages/contexts so pageSize=2 forces pagination.
  const t1 = await alice.createThread({ url: '/pricing', anchor: { kind: 'pin', id: 'plan-pro', x: 0.5, y: 0.3 }, body: 'Monthly or annual?' });
  const t2 = await alice.createThread({ url: '/pricing', context: { slide: 's2' }, anchor: { kind: 'pin', id: 'card', x: 0.2, y: 0.2 }, body: 'Slide 2 note' });
  const t3 = await bob.createThread({ url: '/about', anchor: { kind: 'pin', id: 'bio', x: 0.1, y: 0.1 }, body: 'Typo in bio' });
  assert.equal(t1.issue_url, `https://github.com/acme/docs/issues/${t1.issue_number}`);

  // Reply, edit root, edit reply, resolve and reopen.
  const withReply = await bob.addComment(t1.id, 'Annual.');
  assert.equal(withReply.comments.length, 2);
  assert.equal(withReply.comments[1].author_email, 'bob');

  const editedRoot = await alice.editComment(t1.comments[0].id, 'Is this monthly or annual?');
  assert.equal(editedRoot.comments[0].body, 'Is this monthly or annual?');
  assert.ok(editedRoot.comments[0].edited_at);

  const editedReply = await bob.editComment(withReply.comments[1].id, 'Annual. Fixing the label.');
  assert.equal(editedReply.comments[1].body, 'Annual. Fixing the label.');
  assert.ok(editedReply.comments[1].edited_at);

  const closed = await alice.setResolved(t1.id, true);
  assert.equal(closed.resolved, true);
  assert.equal((await alice.listThreads({ url: '/pricing', includeResolved: false })).length, 1);
  assert.equal((await alice.listThreads({ url: '/pricing', context: { slide: 's2' } })).length, 1);
  assert.equal((await alice.listThreads({ url: '/pricing', context: null })).length, 1);
  assert.equal((await alice.listThreads()).length, 3);

  const reopened = await alice.setResolved(t1.id, false);
  assert.equal(reopened.resolved, false);

  // Delete root when a reply exists: reply survives and becomes first comment.
  const afterRootDel = await alice.deleteComment(t1.comments[0].id);
  assert.equal(afterRootDel.comments.length, 1);
  assert.equal(afterRootDel.comments[0].body, 'Annual. Fixing the label.');

  // Delete last remaining reply: thread closes and disappears cleanly.
  const afterLastDel = await alice.deleteComment(afterRootDel.comments[0].id);
  assert.equal(afterLastDel, null);
  assert.equal(await alice.getThread(t1.id), null);

  // Delete sole comment directly: issue closes as not_planned, label stripped, disappears.
  const delSole = await bob.deleteComment(t3.comments[0].id);
  assert.equal(delSole, null);
  assert.equal((await alice.listThreads()).length, 1);
  assert.equal((await alice.listThreads())[0].id, t2.id);
});

test('CLI: peanut-gallery static --github and export --github', async () => {
  mock.state.reset();
  const store = githubStore({ repo: 'acme/docs', token: 'tok-alice', apiBase: mockUrl });
  const t1 = await store.createThread({ url: '/pricing', anchor: { kind: 'pin', id: 'plan-pro', x: 0.5, y: 0.5 }, body: 'Check copy' });
  await store.setResolved(t1.id, true);
  await store.createThread({ url: '/about', anchor: { kind: 'pin', id: 'team', x: 0.3, y: 0.4 }, body: 'Add photo' });

  const siteDir = join(tmpDir, 'cli-site');
  const st = await runCli(tmpDir, ['static', '--github', 'acme/docs', '--out', siteDir, '--public', '--allow', 'alice,bob']);
  assert.equal(st.code, 0, st.err);
  assert.ok(existsSync(join(siteDir, 'peanut.js')));
  assert.ok(existsSync(join(siteDir, 'peanut-overlay.js')));
  assert.ok(existsSync(join(siteDir, 'peanut-github.js')));
  assert.match(st.out, /data-github="acme\/docs"/);
  assert.match(st.out, /data-github-public="true"/);
  assert.match(st.out, /data-github-allow="alice,bob"/);

  const md = await runCli(tmpDir, ['export', '--github', 'acme/docs', '--api', mockUrl], { GITHUB_TOKEN: 'tok-alice' });
  assert.equal(md.code, 0, md.err);
  assert.match(md.out, /# acme\/docs: 2 comment threads \(1 open\)/);
  assert.match(md.out, /## \/pricing #plan-pro \[resolved\]/);
  assert.match(md.out, /## \/about #team \[open\]/);

  const jsonOut = join(tmpDir, 'gh-export.json');
  const openJson = await runCli(tmpDir, ['export', '--github', 'acme/docs', '--open-only', '--out', jsonOut, '--api', mockUrl], { GITHUB_TOKEN: 'tok-alice' });
  assert.equal(openJson.code, 0, openJson.err);
  const parsed = JSON.parse(readFileSync(jsonOut, 'utf8'));
  assert.equal(parsed.project, 'acme/docs');
  assert.equal(parsed.threads.length, 1);
  assert.equal(parsed.threads[0].url, '/about');
});

test('oauth-worker enforces origin allowlist and validates payload', async () => {
  const env = { GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csec', ALLOWED_ORIGINS: 'https://docs.example.com' };

  const badPre = await oauthWorker.fetch(new Request('https://auth.example.com/', { method: 'OPTIONS', headers: { Origin: 'https://evil.example.com' } }), env);
  assert.equal(badPre.status, 403);

  const okPre = await oauthWorker.fetch(new Request('https://auth.example.com/', { method: 'OPTIONS', headers: { Origin: 'https://docs.example.com' } }), env);
  assert.equal(okPre.status, 204);
  assert.equal(okPre.headers.get('Access-Control-Allow-Origin'), 'https://docs.example.com');

  const missingCode = await oauthWorker.fetch(new Request('https://auth.example.com/', {
    method: 'POST',
    headers: { Origin: 'https://docs.example.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  }), env);
  assert.equal(missingCode.status, 400);
});

test('headless Chrome: static GitHub Pages embed works end to end with zero backend server', { skip: skipChrome }, async () => {
  mock.state.reset();
  const staticRoot = join(tmpDir, 'pages');
  const assetDir = join(staticRoot, 'peanut');
  const st = await runCli(tmpDir, ['static', '--github', 'acme/docs', '--out', assetDir]);
  assert.equal(st.code, 0, st.err);

  const pageHtml = (extraAttrs = '') => `<!doctype html>
<html><head><meta charset="utf-8"><title>Static Docs</title></head>
<body style="font-family:sans-serif;padding:40px">
  <h1 id="title">Pricing</h1>
  <div data-peanut-id="plan-pro" style="padding:20px;border:1px solid #ccc;width:300px;margin:20px 0">Pro plan $49</div>
  <p id="fineprint">Your subscription renews every twelve months unless cancelled.</p>
  <script src="/peanut/peanut.js" data-github="acme/docs" data-github-api="${mockUrl}" ${extraAttrs} async></script>
</body></html>`;

  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
  const staticServer = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p === '/oauth/exchange' && req.method === 'POST') {
      let buf = '';
      for await (const c of req) buf += c;
      const b = JSON.parse(buf || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(b.code === 'valid-oauth-code' ? { access_token: 'tok-alice' } : { error: 'bad_code' }));
      return;
    }
    const file = join(staticRoot, p === '/' ? 'index.html' : p.slice(1));
    if (!existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  const siteUrl = await listen(staticServer);

  writeFileSync(join(staticRoot, 'index.html'), pageHtml());
  writeFileSync(join(staticRoot, 'public.html'), pageHtml('data-github-public="true"'));
  writeFileSync(join(staticRoot, 'allow.html'), pageHtml('data-github-allow="alice"'));
  writeFileSync(join(staticRoot, 'oauth.html'), pageHtml(`data-github-client-id="cid-1" data-github-auth-url="${siteUrl}/oauth/exchange"`));

  const browser = await launch();

  const O = 'window.peanut.overlay';
  const R = `${O}.root`;

  try {
    // 1. Public visitor on non-public GitHub mode: ZERO GitHub API requests, no overlay DOM.
    const visitor = await browser.newPage();
    mock.state.requests = [];
    await visitor.goto(siteUrl + '/');
    await visitor.waitFor('window.peanut && window.peanut.github');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await visitor.eval('!!document.querySelector("peanut-gallery")'), false);
    assert.equal(mock.state.requests.length, 0, 'zero GitHub requests before user opens overlay');

    // 2. Alice signs in with bad token first (sees error), then valid token.
    const alice = await browser.newPage();
    await alice.goto(siteUrl + '/');
    await alice.waitFor('window.peanut && window.peanut.github');
    await alice.key('c');
    await alice.waitFor(`${O} && ${R}.querySelector('input[name=token]')`, { label: 'GitHub token input' });
    await alice.type('tok-wrong');
    await alice.key('Enter');
    await alice.waitFor(`${R}.querySelector('.row small.err') && ${R}.querySelector('.row small.err').textContent.includes('Invalid GitHub token')`, { label: 'invalid token message' });

    await alice.eval(`${R}.querySelector('input[name=token]').value = ''`);
    await alice.clickEl(`${R}.querySelector('input[name=token]')`);
    await alice.type('tok-alice');
    await alice.key('Enter');
    await alice.waitFor(`${O}.user && ${O}.user.email === 'alice' && ${O}.user.role === 'owner'`, { label: 'Alice signed in' });
    await alice.waitFor(`${R}.querySelector('.wrap.mode')`, { label: 'comment mode active' });

    // Pin comment on plan-pro
    const card = await alice.eval(`(() => { const r = document.querySelector('[data-peanut-id=plan-pro]').getBoundingClientRect(); return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 }; })()`);
    await alice.click(card.x, card.y);
    await alice.waitFor(`${R}.querySelector('.pop textarea')`, { label: 'new comment box' });
    await alice.type('Is this monthly or annual?');
    await alice.clickEl(`${R}.querySelector('.pop .go')`);
    await alice.waitFor(`${O}.threads.length === 1 && ${R}.querySelector('.pin[data-id]')`, { label: 'pin rendered' });
    const ghHref = await alice.eval(`${R}.querySelector('.pop-h a.gh') && ${R}.querySelector('.pop-h a.gh').getAttribute('href')`);
    assert.match(ghHref, /^https:\/\/github\.com\/acme\/docs\/issues\/\d+$/);

    // Text highlight comment
    await alice.key('Escape'); // close popover
    await alice.eval(`(() => { const p = document.getElementById('fineprint'), t = p.firstChild, i = t.data.indexOf('twelve months');
      const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + 'twelve months'.length);
      getSelection().removeAllRanges(); getSelection().addRange(r); })()`);
    await alice.key('c');
    await alice.waitFor(`${R}.querySelector('.pop textarea')`, { label: 'text highlight box' });
    await alice.type('Say 12 months? <img src=x onerror="window.ghPwned=1">');
    await alice.clickEl(`${R}.querySelector('.pop .go')`);
    await alice.waitFor(`${O}.threads.length === 2 && ${R}.querySelectorAll('.hl').length >= 1`, { label: 'highlight saved and drawn' });
    assert.equal(await alice.eval('window.ghPwned'), undefined);
    assert.equal(await alice.eval(`${R}.querySelector('.pop .msg p').textContent`), 'Say 12 months? <img src=x onerror="window.ghPwned=1">');

    // 3. Bob signs in (separate browser context), sees both pins, replies, edits his reply.
    const bob = await browser.newPage();
    await bob.goto(siteUrl + '/');
    await bob.waitFor('window.peanut && window.peanut.github');
    await bob.key('c');
    await bob.waitFor(`${O} && ${R}.querySelector('input[name=token]')`);
    await bob.type('tok-bob');
    await bob.key('Enter');
    await bob.waitFor(`${O}.user && ${O}.user.email === 'bob' && ${O}.threads.length === 2`, { label: 'Bob sees Alice threads' });
    await bob.key('Escape'); // exit comment mode
    await bob.clickEl(`${R}.querySelector('.pin[data-id="1"]')`);
    await bob.waitFor(`${R}.querySelector('.pop .msg p').textContent === 'Is this monthly or annual?'`);
    await bob.type('Annual.');
    await bob.clickEl(`${R}.querySelector('.pop .go')`);
    await bob.waitFor(`${O}.threads[0].comments.length === 2`, { label: 'Bob reply saved' });

    // Bob edits his own reply through the overlay UI.
    await bob.clickEl(`${R}.querySelectorAll('.msg .edit')[0]`);
    await bob.waitFor(`${R}.querySelector('.msg form textarea')`, { label: 'edit form' });
    await bob.eval(`${R}.querySelector('.msg form textarea').value = ''`);
    await bob.clickEl(`${R}.querySelector('.msg form textarea')`);
    await bob.type('Annual. Updated.');
    await bob.clickEl(`${R}.querySelector('.msg form .go')`);
    await bob.waitFor(`${O}.threads[0].comments[1].body === 'Annual. Updated.'`, { label: 'Bob reply edited' });

    // Alice reloads, sees Bob's edited reply, resolves thread 1, then deletes thread 2 via UI.
    await alice.eval(`${O}.reload()`);
    assert.equal(await alice.eval(`${O}.threads[0].comments[1].author_email`), 'bob');
    assert.equal(await alice.eval(`${O}.threads[0].comments[1].body`), 'Annual. Updated.');
    await alice.key('Escape');
    await alice.key('Escape'); // leave comment mode
    await alice.clickEl(`${R}.querySelector('.pin[data-id="1"]')`);
    await alice.waitFor(`${R}.querySelector('.pop .resolve')`);
    await alice.clickEl(`${R}.querySelector('.pop .resolve')`);
    await alice.waitFor(`${O}.threads[0].resolved === true`, { label: 'thread resolved on GitHub' });
    assert.equal(mock.state.issues.find((i) => i.number === 1).state, 'closed');

    // Alice deletes thread 2 (text highlight) via the UI Delete button.
    await alice.eval('window.confirm = () => true');
    await alice.clickEl(`${R}.querySelector('.pin[data-id="2"]')`);
    await alice.waitFor(`${R}.querySelector('.msg .del')`);
    await alice.clickEl(`${R}.querySelector('.msg .del')`);
    await alice.waitFor(`${O}.threads.length === 1`, { label: 'thread 2 deleted via UI' });

    // setContext scopes threads by slide cleanly.
    await alice.eval(`window.peanut.setContext({ slide: 'deck-2' })`);
    await alice.waitFor(`${O}.threads.length === 0`, { label: 'deck-2 context starts empty' });
    await alice.eval(`window.peanut.setContext(null)`);
    await alice.waitFor(`${O}.threads.length === 1`, { label: 'default context restored' });

    // 4. data-github-allow="alice" rejects Bob cleanly.
    const allowPage = await browser.newPage();
    await allowPage.goto(siteUrl + '/allow.html');
    await allowPage.waitFor('window.peanut && window.peanut.github');
    await allowPage.key('c');
    await allowPage.waitFor(`${O} && ${R}.querySelector('input[name=token]')`);
    await allowPage.type('tok-bob');
    await allowPage.key('Enter');
    await allowPage.waitFor(`${R}.querySelector('.row small.err') && ${R}.querySelector('.row small.err').textContent.includes('allowlist')`, { label: 'allowlist rejection' });

    // 5. data-github-public="true": unauthenticated visitor sees open threads + Sign in button,
    //    can sign in and sign back out cleanly into public read-only mode.
    const pubStore = githubStore({ repo: 'acme/docs', token: 'tok-alice', apiBase: mockUrl });
    await pubStore.createThread({ url: '/public.html', anchor: { kind: 'pin', id: 'plan-pro', x: 0.5, y: 0.5 }, body: 'Public note' });

    const pub = await browser.newPage();
    await pub.goto(siteUrl + '/public.html');
    await pub.waitFor(`${O} && ${O}.threads.length === 1 && ${R}.querySelector('.pin[data-id]')`, { label: 'public pin visible without sign-in' });
    assert.equal(await pub.eval(`!!${R}.querySelector('.bar .signin')`), true);
    assert.equal(await pub.eval(`!!${R}.querySelector('.bar .signout')`), false);
    await pub.key('c');
    await pub.waitFor(`${R}.querySelector('input[name=token]')`, { label: 'C opens sign-in for anonymous public reader' });
    await pub.type('tok-alice');
    await pub.key('Enter');
    await pub.waitFor(`${O}.user && ${O}.user.email === 'alice' && !!${R}.querySelector('.bar .signout')`, { label: 'signed in from public mode' });
    await pub.clickEl(`${R}.querySelector('.bar .signout')`);
    await pub.waitFor(`${O}.user && ${O}.user.anonymous === true && ${O}.threads.length === 1`, { label: 'sign out returns to public read-only mode' });

    // 6. Optional OAuth callback exchanges code via data-github-auth-url, cleans URL, and signs in.
    const oauthPage = await browser.newPage();
    await oauthPage.goto(siteUrl + '/oauth.html');
    await oauthPage.eval(`sessionStorage.setItem('peanut-gallery:gh-oauth-state', 'st-xyz')`);
    await oauthPage.goto(siteUrl + '/oauth.html?code=valid-oauth-code&state=st-xyz');
    await oauthPage.waitFor(`${O} && ${O}.user && ${O}.user.email === 'alice'`, { label: 'OAuth callback signed in' });
    assert.equal(await oauthPage.eval('location.search'), '', 'code and state stripped from URL bar');

    for (const pg of [visitor, alice, bob, allowPage, pub, oauthPage]) {
      assert.deepEqual(pg.console.filter((l) => l.startsWith('EXCEPTION')), []);
    }
  } finally {
    await browser.close();
    staticServer.close();
  }
});
