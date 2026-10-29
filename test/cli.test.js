// CLI: init, invite, revoke, members, watch (local, remote, --json, --exec), export, deploy --dry-run, share.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { project, startDev } from '../packages/cli/project.js';
import { watch, remoteSource, localSource } from '../packages/cli/watch.js';

const BIN = fileURLToPath(new URL('../packages/cli/bin.js', import.meta.url));
const run = async (dir, args, env = {}) => {
  try {
    const r = await promisify(execFile)(process.execPath, [BIN, ...args], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) { return { code: e.code, out: e.stdout, err: e.stderr }; }
};
let dir;
before(() => { dir = mkdtempSync(join(tmpdir(), 'peanut-cli-')); });
after(() => rmSync(dir, { recursive: true, force: true }));

test('init creates config, database and a private owner token; never overwrites', async () => {
  const r = await run(dir, ['init', '--owner', 'Owner@Example.com', '--origin', 'http://localhost:3000']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /created peanut\.config\.json\n {2}created \.peanut\/peanut\.db\n {2}owner: owner@example\.com/);
  const cfg = JSON.parse(readFileSync(join(dir, 'peanut.config.json'), 'utf8'));
  assert.deepEqual(cfg.origins, ['http://localhost:3000']);
  assert.match(cfg.project, /^peanut-cli-/);
  assert.equal(statSync(join(dir, '.peanut', 'owner.token')).mode & 0o777, 0o600);
  assert.match(readFileSync(join(dir, '.peanut', '.gitignore'), 'utf8'), /^\*$/m);
  assert.ok(!JSON.stringify(cfg).includes(readFileSync(join(dir, '.peanut', 'owner.token'), 'utf8').trim()), 'no secrets in config');
  const again = await run(dir, ['init']);
  assert.match(again.out, /already exists/);
});

test('invite, members, revoke', async () => {
  assert.match((await run(dir, ['invite', 'alex@example.com'])).out, /alex@example\.com can comment on http:\/\/localhost:4747/);
  assert.match((await run(dir, ['invite', '@example.org', '--role', 'reader'])).out, /anyone with an @example\.org address can read comments/);
  assert.equal((await run(dir, ['invite', 'x@y.co', '--role', 'admin'])).code, 1);
  assert.equal((await run(dir, ['invite', 'not-an-email'])).code, 1);
  const m = (await run(dir, ['members'])).out;
  assert.match(m, /owner\s+owner@example\.com/);
  assert.match(m, /commenter\s+alex@example\.com/);
  assert.match(m, /reader\s+@example\.org/);
  assert.match((await run(dir, ['revoke', '@example.org'])).out, /removed/);
  assert.equal((await run(dir, ['revoke', '@example.org'])).code, 1);
});

test('watch: local, --json, --exec, and --remote against a running server', async () => {
  const p = project(dir);
  const store = await p.store();
  const t0 = Date.now();
  await store.createThread({ id: 't1', url: '/pricing', context: '', anchor: { id: 'plan-pro' }, createdBy: 'alex@example.com', at: t0 }, { id: 'c1', email: 'alex@example.com', name: 'alex', body: 'Is this monthly or annual?' });
  await store.reply('t1', { id: 'c2', email: 'owner@example.com', name: 'owner', body: 'Annual. Fixing the label.' }, t0 + 1);
  await store.setResolved('t1', true, 'owner@example.com', t0 + 2);

  const plain = await run(dir, ['watch', '--all', '--once']);
  const lines = plain.out.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\d\d:\d\d {2}NEW {6}\/pricing\s+#plan-pro\s+alex@example\.com: "Is this monthly or annual\?"$/);
  assert.match(lines[1], /REPLY\s+\/pricing\s+#plan-pro\s+owner@example\.com: "Annual\. Fixing the label\."/);
  assert.match(lines[2], /RESOLVED \/pricing\s+#plan-pro\s+by owner@example\.com/);

  const j = (await run(dir, ['watch', '--since', '1', '--once', '--json'])).out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(j.map((e) => [e.seq, e.kind]), [[2, 'REPLY'], [3, 'RESOLVED']]);

  // --exec: one process per event, event JSON on stdin
  const log = join(dir, 'exec.log');
  const ex = await run(dir, ['watch', '--all', '--once', '--exec', `cat >> "${log}"; echo "$PEANUT_EVENT" >> "${log}.kinds"`]);
  assert.equal(ex.code, 0, ex.err);
  const got = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(got.map((e) => e.kind), ['NEW', 'REPLY', 'RESOLVED']);
  assert.equal(readFileSync(log + '.kinds', 'utf8'), 'NEW\nREPLY\nRESOLVED\n');

  // A live local watch picks up a change made after it started
  const seen = [];
  const ac = new AbortController();
  const live = watch(localSource(store), { interval: 0.05, out: (l) => { seen.push(l); ac.abort(); }, err: () => {}, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 100));
  await store.reply('t1', { id: 'c3', email: 'alex@example.com', name: 'alex', body: 'Thanks' }, Date.now());
  await live;
  assert.match(seen[0], /REPLY.*alex@example\.com: "Thanks"/);

  // --remote: same feed over HTTP with the owner token, against a real server
  const dev = await startDev(p, { port: 0, log: () => {} });
  try {
    const token = readFileSync(join(dir, '.peanut', 'owner.token'), 'utf8').trim();
    const r = await run(dir, ['watch', '--remote', '--all', '--once'], { PEANUT_URL: dev.url });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim().split('\n').length, 4);
    assert.match(r.out, /NEW\s+\/pricing/);
    const bad = await run(dir, ['watch', '--remote', '--once'], { PEANUT_URL: dev.url, PEANUT_OWNER_TOKEN: 'wrong' });
    assert.equal(bad.code, 1);
    assert.match(bad.err, /refused the owner token \(HTTP 401\)/);
    // default cursor = latest: nothing printed
    const src = remoteSource(dev.url, token);
    assert.equal(await src.latest(), 4);
    assert.deepEqual(await src.since(4), []);
    // invite/revoke --remote and export --remote
    assert.match((await run(dir, ['invite', 'remote@example.com', '--remote'], { PEANUT_URL: dev.url })).out, new RegExp(`remote@example\\.com can comment on ${dev.url}`));
    assert.match((await run(dir, ['members', '--remote'], { PEANUT_URL: dev.url })).out, /remote@example\.com/);
    assert.match((await run(dir, ['revoke', 'remote@example.com', '--remote'], { PEANUT_URL: dev.url })).out, /removed/);
    assert.match((await run(dir, ['export', '--remote'], { PEANUT_URL: dev.url })).out, /# peanut-cli-.*: 1 comment thread \(0 open\)/);
    // MCP over HTTP with the owner token
    const mcp = await fetch(dev.url + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_threads', arguments: { include_resolved: true } } }) });
    assert.match((await mcp.json()).result.content[0].text, /Is this monthly or annual\?/);
  } finally { dev.server.close(); }
});

test('export: Markdown to stdout, JSON to a file', async () => {
  const md = await run(dir, ['export']);
  assert.match(md.out, /## \/pricing #plan-pro \[resolved\]/);
  assert.match(md.out, /- alex@example\.com \(.*\): Is this monthly or annual\?/);
  const open = await run(dir, ['export', '--open-only']);
  assert.match(open.out, /0 comment threads/);
  const out = join(dir, 'threads.json');
  await run(dir, ['export', '--out', out]);
  const j = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(j.threads[0].comments.length, 3);
});

test('deploy: no keys stays local and says what to set', async () => {
  const r = await run(dir, ['deploy']);
  assert.equal(r.code, 1);
  assert.match(r.out, /no cloud keys found/);
  assert.match(r.out, /CLOUDFLARE_API_TOKEN/);
});

test('deploy --dry-run: Cloudflare plan and generated wrangler config; nothing written', async () => {
  const cfgPath = join(dir, 'peanut.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  // Resend without mail.from is refused
  const noFrom = await run(dir, ['deploy', '--dry-run'], { CLOUDFLARE_API_TOKEN: 'cf-test', RESEND_API_KEY: 're_test' });
  assert.equal(noFrom.code, 1);
  assert.match(noFrom.out, /no mail\.from/);
  // No mailer is refused unless --codes-in-dashboard
  const noMail = await run(dir, ['deploy', '--dry-run'], { CLOUDFLARE_API_TOKEN: 'cf-test' });
  assert.equal(noMail.code, 1);
  assert.match(noMail.out, /--codes-in-dashboard/);
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, mail: { from: 'Review <review@example.com>' } }));
  const r = await run(dir, ['deploy', '--dry-run'], { CLOUDFLARE_API_TOKEN: 'cf-test', CLOUDFLARE_ACCOUNT_ID: 'acc', RESEND_API_KEY: 're_test' });
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /found CLOUDFLARE_API_TOKEN\s+-> Cloudflare Workers \+ D1/);
  assert.match(r.out, /found RESEND_API_KEY\s+-> codes go out by email/);
  assert.match(r.out, /\$ npx --yes wrangler@4\.92\.0 d1 create peanut-peanut-cli-/);
  assert.match(r.out, /\$ npx --yes wrangler@4\.92\.0 deploy --config .*wrangler\.json/);
  assert.match(r.out, /secret put PEANUT_OWNER_TOKEN/);
  assert.match(r.out, /secret put RESEND_API_KEY/);
  assert.match(r.out, /integrity="sha384-[A-Za-z0-9+/=]+" crossorigin="anonymous"/);
  const json = JSON.parse(r.out.slice(r.out.indexOf('wrangler.json:\n') + 15, r.out.indexOf('script tag after deploy')).replace(/^ {2}/gm, ''));
  assert.equal(json.d1_databases[0].binding, 'DB');
  assert.equal(json.vars.PEANUT_MAILER, 'resend');
  assert.equal(json.vars.PEANUT_ORIGINS, '["http://localhost:3000"]');
  assert.equal(json.assets.directory, './public');
  assert.match(json.main, /packages\/server\/worker\.js$/);
  assert.ok(!r.out.includes('re_test') && !r.out.includes('cf-test'), 'secrets never printed');
  assert.ok(!existsSync(join(dir, '.peanut', 'cloudflare')), 'dry run writes nothing');
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).deploy, undefined);
  // dashboard codes + forced target with no token still shows a plan in dry-run
  const d = await run(dir, ['deploy', '--dry-run', '--target', 'cloudflare', '--codes-in-dashboard']);
  assert.equal(d.code, 0);
  assert.match(d.out, /missing CLOUDFLARE_API_TOKEN: a real deploy would stop here/);
  assert.match(d.out, /"PEANUT_MAILER": "dashboard"/);
  // Fly / Railway: detected, planned
  const fly = await run(dir, ['deploy', '--dry-run'], { FLY_API_TOKEN: 'x' });
  assert.match(fly.out, /target fly is planned/);
});

test('deploy files: wrangler.json, client assets with CORS headers, schema + owner seed', async () => {
  const { cloudflarePlan, writeCloudflareFiles } = await import('../packages/cli/deploy.js');
  const p = project(dir);
  const plan = cloudflarePlan(p, p.config, { mailer: 'resend', d1: '00000000-0000-0000-0000-000000000000' });
  const out = mkdtempSync(join(tmpdir(), 'peanut-cf-'));
  plan.dir = out; plan.cfgPath = join(out, 'wrangler.json');
  await writeCloudflareFiles(plan, await p.store());
  assert.ok(existsSync(join(out, 'public', 'peanut.js')));
  assert.ok(existsSync(join(out, 'public', 'peanut-overlay.js')));
  assert.ok(!existsSync(join(out, 'public', 'demo.html')), 'demo pages are not deployed');
  assert.match(readFileSync(join(out, 'public', '_headers'), 'utf8'), /\/peanut\.js\n {2}Access-Control-Allow-Origin: \*/);
  const sql = readFileSync(join(out, 'schema.sql'), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS changes/);
  assert.match(sql, /INSERT OR IGNORE INTO members .*'owner@example\.com', 'owner'/);
  rmSync(out, { recursive: true, force: true });
});

test('share: explains how to get cloudflared when missing; runs dev + tunnel when present', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'peanut-path-'));
  const none = await run(dir, ['share'], { PATH: empty });
  assert.equal(none.code, 1);
  assert.match(none.out, /brew install cloudflared/);
  // Fake cloudflared prints a quick-tunnel URL like the real one, then waits
  const fake = join(empty, 'cloudflared');
  writeFileSync(fake, '#!/bin/sh\necho "args: $*" >&2\necho "2026-10-29T12:00:00Z INF |  https://fake-tunnel-test.trycloudflare.com  |" >&2\nexec sleep 30\n');
  chmodSync(fake, 0o755);
  const dry = await run(dir, ['share', '--dry-run', '--port', '4799'], { PATH: `${empty}:${process.env.PATH}` });
  assert.match(dry.out, /found cloudflared at .*cloudflared/);
  assert.match(dry.out, /tunnel --no-autoupdate --url http:\/\/127\.0\.0\.1:4799/);
  const child = spawn(process.execPath, [BIN, 'share', '--port', '0'], { cwd: dir, env: { PATH: `${empty}:${process.env.PATH}`, HOME: process.env.HOME } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  try {
    const end = Date.now() + 8000;
    while (!out.includes('public URL') && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /public URL: https:\/\/fake-tunnel-test\.trycloudflare\.com/);
    assert.match(out, /codes print in this terminal/);
  } finally {
    child.kill('SIGINT');
    await new Promise((r) => child.on('close', r));
  }
  rmSync(empty, { recursive: true, force: true });
});
