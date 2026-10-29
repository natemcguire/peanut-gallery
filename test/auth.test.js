// SPEC §6: email + one-time code. Every rule gets a test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, tick } from './helpers/env.js';
import { LIMITS } from '../packages/server/handler.js';

test('listed and unlisted emails get the same answer (no enumeration)', async () => {
  const t = await makeEnv();
  await t.store.addMember('alex@example.com', 'commenter', 'test', 0);
  const a = await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' } });
  const b = await t.call('POST', '/api/auth/start', { body: { email: 'nobody@example.com' } });
  assert.equal(a.status, 200);
  assert.deepEqual(a.data, b.data);
  assert.equal(a.status, b.status);
  await tick();
  assert.equal(t.sent.length, 1, 'only the listed email gets a code');
  assert.equal(t.sent[0].to, 'alex@example.com');
  assert.match(t.sent[0].code, /^\d{6}$/);
  // verify on an unlisted email looks exactly like a wrong code
  const v = await t.call('POST', '/api/auth/verify', { body: { email: 'nobody@example.com', code: '123456' } });
  assert.equal(v.status, 400);
  assert.equal(v.data.error, 'invalid_code');
});

test('codes are stored as salted SHA-256, never in plain text', async () => {
  const t = await makeEnv();
  await t.store.addMember('alex@example.com', 'commenter', 'test', 0);
  await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' } });
  await tick();
  const row = await t.store.getCode('alex@example.com');
  const code = t.lastCode('alex@example.com');
  assert.ok(!row.hash.includes(code));
  assert.match(row.hash, /^[0-9a-f]{16}:[0-9a-f]{64}$/);
});

test('a correct code signs in: cookie + bearer token, and sessions are stored hashed', async () => {
  const t = await makeEnv();
  await t.store.addMember('alex@example.com', 'commenter', 'test', 0);
  await t.call('POST', '/api/auth/start', { body: { email: 'Alex@Example.com ' } });
  await tick();
  const r = await t.call('POST', '/api/auth/verify', { body: { email: 'alex@example.com', code: t.lastCode('alex@example.com') } });
  assert.equal(r.status, 200);
  assert.match(r.data.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(r.data.user, { email: 'alex@example.com', role: 'commenter' });
  const cookie = r.headers.get('set-cookie');
  for (const part of ['peanut_session=', 'HttpOnly', 'Secure', 'SameSite=None', 'Max-Age=2592000']) assert.ok(cookie.includes(part), part);
  const sessions = await t.store.db.all('SELECT token_hash FROM sessions');
  assert.equal(sessions.length, 1);
  assert.notEqual(sessions[0].token_hash, r.data.token);
  // bearer works, cookie works
  assert.equal((await t.call('GET', '/api/me', { token: r.data.token })).data.user.email, 'alex@example.com');
  assert.equal((await t.call('GET', '/api/me', { headers: { Cookie: `peanut_session=${r.data.token}` } })).data.user.email, 'alex@example.com');
  // the code is single use
  const again = await t.call('POST', '/api/auth/verify', { body: { email: 'alex@example.com', code: t.lastCode('alex@example.com') } });
  assert.equal(again.status, 400);
});

test('codes expire after 10 minutes', async () => {
  const t = await makeEnv();
  await t.store.addMember('alex@example.com', 'commenter', 'test', 0);
  await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' } });
  await tick();
  t.clock.t += LIMITS.codeTtl + 1;
  const r = await t.call('POST', '/api/auth/verify', { body: { email: 'alex@example.com', code: t.lastCode('alex@example.com') } });
  assert.equal(r.status, 400);
});

test('5 wrong tries burn the code', async () => {
  const t = await makeEnv();
  await t.store.addMember('alex@example.com', 'commenter', 'test', 0);
  await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' } });
  await tick();
  const good = t.lastCode('alex@example.com');
  const wrong = good === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.equal((await t.call('POST', '/api/auth/verify', { body: { email: 'alex@example.com', code: wrong } })).status, 400);
  const r = await t.call('POST', '/api/auth/verify', { body: { email: 'alex@example.com', code: good } });
  assert.equal(r.status, 400, 'correct code no longer works after 5 misses');
});

test('one active code per email: a new code replaces the old one', async () => {
  const t = await makeEnv();
  await t.store.addMember('alex@example.com', 'commenter', 'test', 0);
  await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' } });
  await tick();
  const first = t.lastCode('alex@example.com');
  let second = first;
  // codes are random; retry until they differ (stays under the 3-per-15-min limit almost always)
  await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' } });
  await tick();
  second = t.lastCode('alex@example.com');
  assert.equal((await t.store.db.all('SELECT * FROM codes')).length, 1);
  if (first !== second) assert.equal((await t.call('POST', '/api/auth/verify', { body: { email: 'alex@example.com', code: first } })).status, 400);
  assert.equal((await t.call('POST', '/api/auth/verify', { body: { email: 'alex@example.com', code: second } })).status, 200);
});

test('rate limit: 3 sends per email per 15 minutes', async () => {
  const t = await makeEnv();
  await t.store.addMember('alex@example.com', 'commenter', 'test', 0);
  for (let i = 0; i < 3; i++) assert.equal((await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' }, ip: 'ip' + i })).status, 200);
  const r = await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' }, ip: 'ip9' });
  assert.equal(r.status, 429);
  // unlisted emails are limited the same way, so the limit does not reveal who is listed
  for (let i = 0; i < 3; i++) await t.call('POST', '/api/auth/start', { body: { email: 'ghost@example.com' }, ip: 'g' + i });
  assert.equal((await t.call('POST', '/api/auth/start', { body: { email: 'ghost@example.com' }, ip: 'g9' })).status, 429);
  t.clock.t += LIMITS.emailWindow + 1;
  assert.equal((await t.call('POST', '/api/auth/start', { body: { email: 'alex@example.com' }, ip: 'ip10' })).status, 200);
});

test('rate limit: 20 sends per IP per hour', async () => {
  const t = await makeEnv();
  for (let i = 0; i < 20; i++) assert.equal((await t.call('POST', '/api/auth/start', { body: { email: `u${i}@example.com` }, ip: '9.9.9.9' })).status, 200);
  assert.equal((await t.call('POST', '/api/auth/start', { body: { email: 'u99@example.com' }, ip: '9.9.9.9' })).status, 429);
  assert.equal((await t.call('POST', '/api/auth/start', { body: { email: 'u99@example.com' }, ip: '8.8.8.8' })).status, 200);
  t.clock.t += LIMITS.ipWindow + 1;
  assert.equal((await t.call('POST', '/api/auth/start', { body: { email: 'u98@example.com' }, ip: '9.9.9.9' })).status, 200);
});

test('allowlist is re-checked on every request: revoke ends access at once', async () => {
  const t = await makeEnv();
  const token = await t.signIn('alex@example.com');
  assert.equal((await t.call('GET', '/api/threads?url=/', { token })).status, 200);
  await t.store.removeMember('alex@example.com');
  assert.equal((await t.call('GET', '/api/threads?url=/', { token })).status, 401);
  assert.equal((await t.call('GET', '/api/me', { token })).data.user, null);
});

test('removing the member row alone (session still stored) also ends access', async () => {
  const t = await makeEnv();
  const token = await t.signIn('alex@example.com');
  await t.store.db.run('DELETE FROM members WHERE email = ?', ['alex@example.com']);
  assert.equal((await t.store.db.all('SELECT * FROM sessions')).length, 1);
  assert.equal((await t.call('GET', '/api/threads?url=/', { token })).status, 401);
});

test('domain entries: @example.com admits anyone at that domain; exact rows win', async () => {
  const t = await makeEnv();
  await t.store.addMember('@example.com', 'reader', 'test', 0);
  await t.store.addMember('boss@example.com', 'owner', 'test', 0);
  const reader = await t.signIn('sam@example.com', null);
  assert.equal((await t.call('GET', '/api/me', { token: reader })).data.user.role, 'reader');
  const owner = await t.signIn('boss@example.com', null);
  assert.equal((await t.call('GET', '/api/me', { token: owner })).data.user.role, 'owner');
  await t.call('POST', '/api/auth/start', { body: { email: 'x@other.com' } });
  await tick();
  assert.equal(t.lastCode('x@other.com'), null);
});

test('sessions expire after 30 days; sign out deletes the session', async () => {
  const t = await makeEnv();
  const token = await t.signIn('alex@example.com');
  const out = await t.call('POST', '/api/auth/signout', { token, body: {} });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await t.call('GET', '/api/me', { token })).data.user, null);
  const t2 = await t.signIn('sam@example.com');
  t.clock.t += LIMITS.sessionTtl + 1;
  assert.equal((await t.call('GET', '/api/me', { token: t2 })).data.user, null);
});

test('bad input is rejected without hinting at membership', async () => {
  const t = await makeEnv();
  assert.equal((await t.call('POST', '/api/auth/start', { body: { email: 'not-an-email' } })).status, 400);
  assert.equal((await t.call('POST', '/api/auth/verify', { body: { email: 'a@b.co', code: 'abc' } })).status, 400);
});
