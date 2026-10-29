// API smoke test: SPEC §9 end to end through handler(request, env).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers/env.js';
import { handler } from '../packages/server/handler.js';
import { d1Store } from '../packages/store/d1.js';
import { openDatabase } from '../packages/store/sqlite.js';
import { eventLine } from '../packages/server/format.js';

const anchor = { kind: 'pin', id: 'plan-pro', selector: '#plan-pro', x: 0.4, y: 0.2 };

test('post, reply, edit, resolve, reopen, delete, with a change for each', async () => {
  const t = await makeEnv();
  const alex = await t.signIn('alex@example.com');
  const sam = await t.signIn('sam@example.com');

  const created = await t.call('POST', '/api/threads', { token: alex, body: { url: '/pricing', context: null, anchor, body: 'Is this monthly or annual?' } });
  assert.equal(created.status, 201);
  const th = created.data.thread;
  assert.equal(th.comments[0].author_email, 'alex@example.com');
  assert.equal(th.comments[0].author_name, 'alex');

  const listed = await t.call('GET', '/api/threads?url=/pricing&context=', { token: sam });
  assert.equal(listed.data.threads.length, 1);
  assert.deepEqual(listed.data.threads[0].anchor, anchor);

  const reply = await t.call('POST', `/api/threads/${th.id}/comments`, { token: sam, body: { body: 'Annual. Fixing the label.' } });
  assert.equal(reply.status, 201);
  assert.equal(reply.data.thread.comments.length, 2);
  const replyId = reply.data.comment;

  // only the author can edit
  assert.equal((await t.call('PATCH', `/api/comments/${replyId}`, { token: alex, body: { body: 'hijack' } })).status, 403);
  assert.equal((await t.call('PATCH', `/api/comments/${replyId}`, { token: sam, body: { body: 'Annual. Label fixed.' } })).status, 200);

  assert.equal((await t.call('PATCH', `/api/threads/${th.id}`, { token: sam, body: { resolved: true } })).data.thread.resolved, true);
  assert.equal((await t.call('PATCH', `/api/threads/${th.id}`, { token: sam, body: { resolved: false } })).data.thread.resolved, false);

  // commenters delete only their own; the thread survives while it has comments
  assert.equal((await t.call('DELETE', `/api/comments/${th.comments[0].id}`, { token: sam, body: {} })).status, 403);
  const del = await t.call('DELETE', `/api/comments/${replyId}`, { token: sam, body: {} });
  assert.equal(del.data.thread.comments.length, 1);

  const changes = await t.call('GET', '/api/changes?since=0', { token: 'owner-secret-token' });
  assert.equal(changes.status, 200);
  assert.deepEqual(changes.data.changes.map((c) => c.kind), ['NEW', 'REPLY', 'EDITED', 'RESOLVED', 'REOPENED', 'DELETED']);
  assert.equal(changes.data.cursor, changes.data.changes.at(-1).seq);
  assert.equal(changes.data.changes[0].body, 'Is this monthly or annual?');
  assert.equal(changes.data.changes[3].actor, 'sam@example.com');
  assert.equal(changes.data.changes[5].body, null, 'deleted bodies are not echoed');
  // cursor: nothing new after the last seq
  assert.equal((await t.call('GET', `/api/changes?since=${changes.data.cursor}`, { token: 'owner-secret-token' })).data.changes.length, 0);
  assert.match(eventLine(changes.data.changes[0]), /NEW\s+\/pricing\s+#plan-pro\s+alex@example\.com: "Is this monthly or annual\?"/);
  assert.match(eventLine(changes.data.changes[3]), /RESOLVED \/pricing\s+#plan-pro\s+by sam@example\.com/);
});

test('roles: reader reads, cannot post; owner deletes anyone; changes need owner', async () => {
  const t = await makeEnv();
  const alex = await t.signIn('alex@example.com');
  const rita = await t.signIn('rita@example.com', 'reader');
  const olga = await t.signIn('olga@example.com', 'owner');
  const { data } = await t.call('POST', '/api/threads', { token: alex, body: { url: '/', anchor, body: 'hi' } });
  assert.equal((await t.call('GET', '/api/threads?url=/', { token: rita })).data.threads.length, 1);
  assert.equal((await t.call('POST', '/api/threads', { token: rita, body: { url: '/', anchor, body: 'no' } })).status, 403);
  assert.equal((await t.call('POST', `/api/threads/${data.thread.id}/comments`, { token: rita, body: { body: 'no' } })).status, 403);
  assert.equal((await t.call('GET', '/api/changes', { token: alex })).status, 403);
  assert.equal((await t.call('GET', '/api/changes', { token: olga })).status, 200);
  assert.equal((await t.call('GET', '/api/threads?url=/')).status, 401);
  const del = await t.call('DELETE', `/api/comments/${data.thread.comments[0].id}`, { token: olga, body: {} });
  assert.equal(del.status, 200);
  assert.equal(del.data.thread, null, 'a thread with no comments left disappears');
  assert.equal((await t.call('GET', '/api/threads?url=/', { token: alex })).data.threads.length, 0);
});

test('threads are keyed by url + context (setContext)', async () => {
  const t = await makeEnv();
  const alex = await t.signIn('alex@example.com');
  await t.call('POST', '/api/threads', { token: alex, body: { url: '/deck', context: { slide: 'cover' }, anchor, body: 'cover note' } });
  await t.call('POST', '/api/threads', { token: alex, body: { url: '/deck', context: { slide: 'ask' }, anchor, body: 'ask note' } });
  await t.call('POST', '/api/threads', { token: alex, body: { url: '/deck', anchor, body: 'no context' } });
  const q = (ctx) => t.call('GET', `/api/threads?url=/deck&context=${encodeURIComponent(ctx)}`, { token: alex });
  assert.deepEqual((await q(JSON.stringify({ slide: 'cover' }))).data.threads.map((x) => x.comments[0].body), ['cover note']);
  assert.deepEqual((await q('')).data.threads.map((x) => x.comments[0].body), ['no context']);
  // key order does not matter
  await t.call('POST', '/api/threads', { token: alex, body: { url: '/x', context: { b: 2, a: 1 }, anchor, body: 'ordered' } });
  assert.equal((await t.call('GET', `/api/threads?url=/x&context=${encodeURIComponent('{"a":1,"b":2}')}`, { token: alex })).data.threads.length, 1);
});

test('CORS: only listed origins; dev mode allows localhost; preflight', async () => {
  const t = await makeEnv({ origins: ['https://preview.example.com'] });
  const alex = await t.signIn('alex@example.com');
  const ok = await t.call('GET', '/api/me', { origin: 'https://preview.example.com', token: alex });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://preview.example.com');
  assert.equal(ok.headers.get('access-control-allow-credentials'), 'true');
  const evil = await t.call('GET', '/api/me', { origin: 'https://evil.example', token: alex });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  assert.equal((await t.call('POST', '/api/threads', { origin: 'https://evil.example', token: alex, body: { url: '/', anchor, body: 'x' } })).status, 403);
  const pre = await handler(new Request('http://api.test/api/threads', { method: 'OPTIONS', headers: { Origin: 'https://preview.example.com', 'Access-Control-Request-Method': 'POST' } }), t.env);
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
  const preBad = await handler(new Request('http://api.test/api/threads', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), t.env);
  assert.equal(preBad.status, 403);
  assert.equal((await t.call('GET', '/api/me', { origin: 'http://localhost:3000' })).headers.get('access-control-allow-origin'), null);
  const d = await makeEnv({ origins: [], dev: true });
  assert.equal((await d.call('GET', '/api/me', { origin: 'http://localhost:3000' })).headers.get('access-control-allow-origin'), 'http://localhost:3000');
  assert.equal((await d.call('GET', '/api/me', { origin: 'http://evil.localhost.example' })).headers.get('access-control-allow-origin'), null);
});

test('writes need Content-Type: application/json', async () => {
  const t = await makeEnv();
  const alex = await t.signIn('alex@example.com');
  const res = await handler(new Request('http://api.test/api/threads', { method: 'POST', headers: { Authorization: `Bearer ${alex}`, 'Content-Type': 'text/plain' }, body: JSON.stringify({ url: '/', anchor, body: 'x' }) }), t.env);
  assert.equal(res.status, 415);
  const form = await handler(new Request('http://api.test/api/auth/start', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=a@b.co' }), t.env);
  assert.equal(form.status, 415);
});

test('input limits', async () => {
  const t = await makeEnv();
  const alex = await t.signIn('alex@example.com');
  assert.equal((await t.call('POST', '/api/threads', { token: alex, body: { url: '/', anchor, body: '   ' } })).status, 400);
  assert.equal((await t.call('POST', '/api/threads', { token: alex, body: { url: '/', anchor, body: 'x'.repeat(10001) } })).status, 400);
  assert.equal((await t.call('POST', '/api/threads', { token: alex, body: { url: '/', anchor: { big: 'x'.repeat(9000) }, body: 'x' } })).status, 400);
  assert.equal((await t.call('PATCH', '/api/threads/nope', { token: alex, body: { resolved: true } })).status, 404);
});

test('export: JSON and Markdown', async () => {
  const t = await makeEnv();
  const alex = await t.signIn('alex@example.com');
  const { data } = await t.call('POST', '/api/threads', { token: alex, body: { url: '/pricing', anchor, body: 'Is this monthly?' } });
  await t.call('POST', `/api/threads/${data.thread.id}/comments`, { token: alex, body: { body: 'Answering myself: annual.' } });
  await t.call('POST', '/api/threads', { token: alex, body: { url: '/about', anchor: { kind: 'text', selector: 'p', quote: { exact: 'founded in 2019', prefix: 'We were ', suffix: '.' } }, body: '2018?' } });
  const j = await t.call('GET', '/api/export.json', { token: alex });
  assert.equal(j.data.project, 'test');
  assert.equal(j.data.threads.length, 2);
  const md = await t.call('GET', '/api/export.md', { token: alex });
  assert.equal(md.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.match(md.data, /^# test: 2 comment threads \(2 open\)/);
  assert.match(md.data, /## \/pricing #plan-pro \[open\]/);
  assert.match(md.data, /- alex@example\.com \(2026-10-29 12:00\): Is this monthly\?/);
  assert.match(md.data, / {2}- reply from alex@example\.com/);
  assert.match(md.data, /On text: "founded in 2019"/);
  assert.equal((await t.call('GET', '/api/export.md')).status, 401);
  assert.equal((await t.call('GET', '/api/export.json?url=/about', { token: alex })).data.threads.length, 1);
});

test('MCP: initialize, tools/list, list_threads, get_thread; auth required', async () => {
  const t = await makeEnv();
  const alex = await t.signIn('alex@example.com');
  const { data } = await t.call('POST', '/api/threads', { token: alex, body: { url: '/pricing', anchor, body: 'Is this monthly?' } });
  const rpc = (method, params, token = alex) => t.call('POST', '/mcp', { token, body: { jsonrpc: '2.0', id: 1, method, params } });
  assert.equal((await rpc('initialize', {}, null)).status, 401);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.data.result.serverInfo.name, 'peanut-gallery');
  assert.equal(init.data.result.protocolVersion, '2025-06-18');
  const tools = (await rpc('tools/list')).data.result.tools.map((x) => x.name);
  assert.deepEqual(tools, ['list_threads', 'get_thread']);
  const list = await rpc('tools/call', { name: 'list_threads', arguments: {} });
  assert.match(list.data.result.content[0].text, /Is this monthly\?/);
  const one = await rpc('tools/call', { name: 'get_thread', arguments: { id: data.thread.id } });
  assert.equal(JSON.parse(one.data.result.content[0].text).id, data.thread.id);
  assert.equal((await rpc('tools/call', { name: 'get_thread', arguments: { id: 'nope' } })).data.result.isError, true);
  assert.equal((await rpc('tools/call', { name: 'delete_everything' })).data.error.code, -32602);
  const note = await t.call('POST', '/mcp', { token: alex, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(note.status, 202);
  assert.equal((await rpc('tools/list', {}, 'owner-secret-token')).status, 200);
});

test('members API (owner only) for invite/revoke --remote', async () => {
  const t = await makeEnv();
  const owner = 'owner-secret-token';
  assert.equal((await t.call('POST', '/api/members', { token: owner, body: { email: 'new@example.com', role: 'reader' } })).status, 200);
  assert.equal((await t.call('POST', '/api/members', { token: owner, body: { email: 'bad', role: 'reader' } })).status, 400);
  assert.equal((await t.call('POST', '/api/members', { token: owner, body: { email: 'a@b.co', role: 'admin' } })).status, 400);
  const alex = await t.signIn('alex@example.com');
  assert.equal((await t.call('GET', '/api/members', { token: alex })).status, 403);
  const list = await t.call('GET', '/api/members', { token: owner });
  assert.deepEqual(list.data.members.map((m) => m.email).sort(), ['alex@example.com', 'new@example.com']);
  assert.equal((await t.call('DELETE', '/api/members', { token: owner, body: { email: 'alex@example.com' } })).data.ok, true);
  assert.equal((await t.call('GET', '/api/me', { token: alex })).data.user, null);
});

test('D1 adapter runs the same store (against a D1-shaped wrapper over SQLite)', async () => {
  // Mimics the D1 binding API: prepare().bind().all()/first()/run(), and batch().
  const db = await openDatabase(':memory:');
  const DB = {
    prepare(sql) {
      const st = { args: [], bind(...a) { st.args = a; return st; },
        async all() { return { results: db.prepare(sql).all(...st.args).map((r) => ({ ...r })) }; },
        async first() { const r = db.prepare(sql).get(...st.args); return r ? { ...r } : null; },
        async run() { const r = db.prepare(sql).run(...st.args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
        sql };
      return st;
    },
    async batch(stmts) { for (const s of stmts) db.exec(s.sql); },
  };
  const sent = [];
  const env = { DB, PEANUT_PROJECT: 'd1test', PEANUT_ORIGINS: '["https://p.example.com"]', PEANUT_OWNER_TOKEN: 'tok', mailer: { send: async (m) => sent.push(m) } };
  const store = d1Store(DB);
  await store.init();
  await store.addMember('alex@example.com', 'commenter', 'x', Date.now());
  const call = async (method, path, body, token) => {
    const r = await handler(new Request('https://w.example' + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined }), env);
    return { status: r.status, data: await r.json() };
  };
  await call('POST', '/api/auth/start', { email: 'alex@example.com' });
  await new Promise((r) => setImmediate(r));
  const { data } = await call('POST', '/api/auth/verify', { email: 'alex@example.com', code: sent[0].code });
  const created = await call('POST', '/api/threads', { url: '/', anchor, body: 'from d1' }, data.token);
  assert.equal(created.status, 201);
  const ch = await call('GET', '/api/changes?since=0', null, 'tok');
  assert.equal(ch.data.changes[0].kind, 'NEW');
  assert.equal((await call('GET', '/api/me', null, data.token)).data.project, 'd1test');
});

test('dashboard mailer: codes go to the owner change feed and are cleared after 10 minutes', async () => {
  const { dashboardMailer } = await import('../packages/mail/dashboard.js');
  const t = await makeEnv();
  t.env.mailer = undefined;
  const clockEnv = { ...t.env, mailer: dashboardMailer(t.store, () => t.clock.t) };
  await t.store.addMember('alex@example.com', 'commenter', 'x', 0);
  await handler(new Request('http://api.test/api/auth/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email":"alex@example.com"}' }), clockEnv);
  await new Promise((r) => setTimeout(r, 10));
  const feed = await t.store.changesSince(0);
  assert.equal(feed[0].kind, 'CODE');
  assert.equal(feed[0].data.email, 'alex@example.com');
  assert.match(feed[0].data.code, /^\d{6}$/);
  assert.match(eventLine(feed[0]), /CODE\s+alex@example\.com {2}code \d{6}/);
  t.clock.t += 11 * 60e3;
  await t.store.purgeCodeEvents(t.clock.t - 10 * 60e3);
  assert.equal((await t.store.changesSince(0))[0].data, undefined);
});

test('Resend mailer posts the right request (no network)', async () => {
  const { resendMailer } = await import('../packages/mail/resend.js');
  const calls = [];
  const m = resendMailer({ apiKey: 're_test', from: 'Review <review@example.com>', fetch: async (url, init) => { calls.push([url, init]); return new Response('{"id":"x"}', { status: 200 }); } });
  await m.send({ to: 'alex@example.com', subject: 's', text: 't', code: '123456' });
  assert.equal(calls[0][0], 'https://api.resend.com/emails');
  assert.equal(calls[0][1].headers.Authorization, 'Bearer re_test');
  assert.deepEqual(JSON.parse(calls[0][1].body), { from: 'Review <review@example.com>', to: ['alex@example.com'], subject: 's', text: 't' });
  const bad = resendMailer({ apiKey: 'k', from: 'f@x.co', fetch: async () => new Response('nope', { status: 422 }) });
  await assert.rejects(bad.send({ to: 'a@b.co', subject: 's', text: 't' }), /Resend 422/);
});
