// Test helpers: an in-memory store, a mailer that captures codes, a controllable clock, and a fetch-like caller.
import { sqliteStore } from '../../packages/store/sqlite.js';
import { handler } from '../../packages/server/handler.js';

export async function makeEnv({ origins = ['http://localhost:3000'], dev = false, ownerToken = 'owner-secret-token' } = {}) {
  const store = await sqliteStore(':memory:');
  const sent = [];
  const clock = { t: Date.parse('2026-10-29T12:00:00Z') };
  const env = {
    store,
    mailer: { name: 'capture', async send(m) { sent.push(m); } },
    config: { project: 'test', origins, dev },
    PEANUT_OWNER_TOKEN: ownerToken,
    now: () => clock.t,
  };
  const call = async (method, path, { body, token, origin, ip = '1.2.3.4', headers = {} } = {}) => {
    const h = { 'cf-connecting-ip': ip, ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = `Bearer ${token}`;
    if (origin) h.Origin = origin;
    const res = await handler(new Request('http://api.test' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
  const lastCode = (email) => { for (let i = sent.length - 1; i >= 0; i--) if (sent[i].to === email) return sent[i].code; return null; };
  const signIn = async (email, role = 'commenter') => {
    if (role) await store.addMember(email, role, 'test', clock.t);
    await call('POST', '/api/auth/start', { body: { email }, ip: 'signin-' + email });
    await new Promise((r) => setImmediate(r));
    const r = await call('POST', '/api/auth/verify', { body: { email, code: lastCode(email) } });
    if (r.status !== 200) throw new Error('sign in failed: ' + JSON.stringify(r.data));
    return r.data.token;
  };
  return { env, store, sent, clock, call, lastCode, signIn };
}

export const tick = () => new Promise((r) => setImmediate(r));
