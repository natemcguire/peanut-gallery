// peanut-gallery server: handler(request, env, ctx) -> Response.
// Standard Fetch API and Web Crypto only, so the same file runs on Node, Bun, Deno and Cloudflare Workers.
//
// env (Node / tests):  { store, mailer, config: { project, origins, dev }, PEANUT_OWNER_TOKEN, now }
// env (Workers):       { DB (D1 binding), PEANUT_PROJECT, PEANUT_ORIGINS, PEANUT_MAILER, PEANUT_MAIL_FROM,
//                        RESEND_API_KEY, PEANUT_OWNER_TOKEN }
import { d1Store } from '../store/d1.js';
import { roleRank } from '../store/sql.js';
import { consoleMailer } from '../mail/console.js';
import { resendMailer } from '../mail/resend.js';
import { dashboardMailer } from '../mail/dashboard.js';
import { contextKey, threadsMarkdown } from './format.js';
import { mcp } from './mcp.js';

export const LIMITS = {
  codeTtl: 10 * 60e3, codeTries: 5, sessionTtl: 30 * 864e5,
  emailSends: 3, emailWindow: 15 * 60e3, ipSends: 20, ipWindow: 60 * 60e3,
};
const COOKIE = 'peanut_session';

const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
export const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
export const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sixDigits = () => {
  const a = new Uint32Array(1);
  do crypto.getRandomValues(a); while (a[0] >= 4294000000); // unbiased mod 1e6
  return String(a[0] % 1e6).padStart(6, '0');
};
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
export const normEmail = (e) => String(e ?? '').trim().toLowerCase();
export const validEmail = (e) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
export const validMember = (e) => validEmail(e) || /^@[^\s@]+\.[^\s@]+$/.test(e);

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const fail = (status, error, extra) => { throw json({ error, ...extra }, status); };

const cached = new WeakMap();
function setup(env) {
  let s = cached.get(env);
  if (s) return s;
  const store = env.store || (env.DB ? d1Store(env.DB) : null);
  if (!store) throw new Error('peanut-gallery: env.store or env.DB (D1 binding) is required');
  const now = env.now || (() => Date.now());
  const mailer = env.mailer
    || (env.PEANUT_MAILER === 'dashboard' ? dashboardMailer(store, now)
      : env.RESEND_API_KEY ? resendMailer({ apiKey: env.RESEND_API_KEY, from: env.PEANUT_MAIL_FROM })
        : consoleMailer());
  s = { store, mailer, now };
  cached.set(env, s);
  return s;
}

// Read on every request: `share` adds its tunnel origin to config.origins while running.
function config(env) {
  const c = env.config || {};
  let origins = c.origins;
  if (!origins && env.PEANUT_ORIGINS) { try { origins = JSON.parse(env.PEANUT_ORIGINS); } catch { origins = env.PEANUT_ORIGINS.split(','); } }
  return {
    project: c.project || env.PEANUT_PROJECT || 'peanut-gallery',
    origins: (origins || []).map((o) => String(o).trim().replace(/\/+$/, '')),
    dev: c.dev ?? env.PEANUT_DEV === '1',
    ownerToken: env.PEANUT_OWNER_TOKEN || null,
  };
}

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
function originAllowed(origin, url, cfg) {
  if (!origin) return true; // not a browser cross-origin request (CLI, curl, MCP client)
  return origin === url.origin || cfg.origins.includes(origin) || (cfg.dev && LOCAL.test(origin));
}

function readCookie(request, name) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
const bearer = (request) => { const h = request.headers.get('Authorization') || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : null; };

// Who is calling. Re-checks the allowlist on every request, so revoking an email ends access immediately.
async function who(request, s, cfg) {
  const token = bearer(request) || readCookie(request, COOKIE);
  if (!token || token.length > 200) return null;
  const hash = await sha256(token);
  if (cfg.ownerToken && same(hash, await sha256(cfg.ownerToken))) return { email: 'owner-token', role: 'owner', ownerToken: true };
  const row = await s.store.getSession(hash);
  if (!row || row.expires_at < s.now()) return null;
  const role = await s.store.roleFor(row.email);
  if (!role) return null;
  return { email: row.email, role, tokenHash: hash };
}
const need = (user, role) => {
  if (!user) fail(401, 'sign_in_required');
  if (roleRank(user.role) < roleRank(role)) fail(403, 'forbidden', { need: role });
  return user;
};

async function body(request, max = 32768) {
  const text = await request.text();
  if (text.length > max) fail(413, 'too_large');
  try { const v = JSON.parse(text || '{}'); return v && typeof v === 'object' ? v : {}; } catch { fail(400, 'bad_json'); }
}
const text = (v, field, max) => {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) fail(400, 'missing_' + field);
  if (t.length > max) fail(400, field + '_too_long');
  return t;
};
const newId = () => randomHex(6);
const nameOf = (email) => email.split('@')[0];

export async function handler(request, env = {}, ctx) {
  const s = setup(env), cfg = config(env);
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  const allowed = originAllowed(origin, url, cfg);
  const cors = { Vary: 'Origin' };
  if (origin && allowed) Object.assign(cors, { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true' });
  if (request.method === 'OPTIONS') {
    if (!allowed) return new Response(null, { status: 403, headers: cors });
    return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '600' } });
  }
  let res;
  try {
    await s.store.init();
    res = await route(request, url, s, cfg, ctx, allowed);
  } catch (e) {
    if (e instanceof Response) res = e;
    else { console.error('peanut-gallery:', e); res = json({ error: 'server_error' }, 500); }
  }
  for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
  return res;
}

async function route(request, url, s, cfg, ctx, allowed) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const m = request.method;
  const write = m !== 'GET' && m !== 'HEAD';
  if (write) {
    if (!allowed) fail(403, 'origin_not_allowed');
    if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) fail(415, 'json_required');
  }
  const { store, now } = s;
  const user = await who(request, s, cfg);
  let p;

  if (path === '/mcp') return mcp(request, { store, cfg, user });

  if (path === '/api/auth/start' && m === 'POST') {
    const email = normEmail((await body(request)).email);
    if (!validEmail(email)) fail(400, 'invalid_email');
    const t = now(), ip = request.headers.get('cf-connecting-ip') || 'unknown';
    await store.pruneRate(t - LIMITS.ipWindow);
    if (await store.hits('ip:' + ip, t - LIMITS.ipWindow) >= LIMITS.ipSends
      || await store.hits('email:' + email, t - LIMITS.emailWindow) >= LIMITS.emailSends) fail(429, 'rate_limited');
    await store.hit('ip:' + ip, t);
    await store.hit('email:' + email, t);
    // Same answer whether or not the email is listed, and the send never blocks the response.
    if (await store.roleFor(email)) {
      const code = sixDigits(), salt = randomHex(8);
      await store.putCode(email, salt + ':' + await sha256(salt + code), t + LIMITS.codeTtl);
      const where = request.headers.get('Origin') || url.origin;
      const sent = Promise.resolve().then(() => s.mailer.send({
        to: email, code, subject: `${code} is your ${cfg.project} sign-in code`,
        text: `Your sign-in code for ${cfg.project} (${where}) is ${code}.\n\nIt expires in 10 minutes. If you did not ask for it, ignore this email.\n`,
      })).catch((e) => console.error('peanut-gallery: could not send code:', e.message));
      if (ctx?.waitUntil) ctx.waitUntil(sent);
    }
    return json({ ok: true, message: 'If that email is on the list, a code is on its way.' });
  }

  if (path === '/api/auth/verify' && m === 'POST') {
    const b = await body(request);
    const email = normEmail(b.email), code = String(b.code ?? '').replace(/\D/g, '');
    const bad = () => fail(400, 'invalid_code');
    const row = validEmail(email) ? await store.getCode(email) : null;
    if (!row || row.expires_at < now() || row.tries >= LIMITS.codeTries) { if (row) await store.deleteCode(email); bad(); }
    const [salt, hash] = row.hash.split(':');
    if (code.length !== 6 || !same(await sha256(salt + code), hash)) {
      await store.bumpTries(email);
      if (row.tries + 1 >= LIMITS.codeTries) await store.deleteCode(email);
      bad();
    }
    await store.deleteCode(email);
    const role = await store.roleFor(email);
    if (!role) bad();
    const token = randomHex(32), t = now();
    await store.createSession(await sha256(token), email, t, t + LIMITS.sessionTtl);
    return json({ token, user: { email, role } }, 200, {
      'Set-Cookie': `${COOKIE}=${token}; Path=/; Max-Age=${LIMITS.sessionTtl / 1000}; HttpOnly; Secure; SameSite=None`,
    });
  }

  if (path === '/api/auth/signout' && m === 'POST') {
    if (user?.tokenHash) await store.deleteSession(user.tokenHash);
    return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None` });
  }

  if (path === '/api/me' && m === 'GET') {
    return json({ user: user ? { email: user.email, role: user.role } : null, project: cfg.project });
  }

  if (path === '/api/threads' && m === 'GET') {
    need(user, 'reader');
    const ctxParam = url.searchParams.get('context');
    let context = null;
    if (ctxParam != null) { try { context = contextKey(ctxParam ? JSON.parse(ctxParam) : null); } catch { fail(400, 'bad_context'); } }
    const threads = await store.listThreads({ url: url.searchParams.get('url') ?? undefined, context: context ?? undefined });
    return json({ threads, user: { email: user.email, role: user.role } });
  }

  if (path === '/api/threads' && m === 'POST') {
    need(user, 'commenter');
    const b = await body(request);
    const pageUrl = text(b.url, 'url', 2048);
    const context = contextKey(b.context);
    if (context.length > 1024) fail(400, 'context_too_long');
    const anchor = b.anchor && typeof b.anchor === 'object' ? b.anchor : {};
    if (JSON.stringify(anchor).length > 8192) fail(400, 'anchor_too_long');
    const msg = text(b.body, 'body', 10000);
    const id = newId(), cid = newId();
    await store.createThread({ id, url: pageUrl, context, anchor, createdBy: user.email, at: now() },
      { id: cid, email: user.email, name: nameOf(user.email), body: msg });
    return json({ thread: await store.getThread(id) }, 201);
  }

  if ((p = path.match(/^\/api\/threads\/([\w-]+)\/comments$/)) && m === 'POST') {
    need(user, 'commenter');
    if (!await store.getThread(p[1])) fail(404, 'not_found');
    const msg = text((await body(request)).body, 'body', 10000);
    const cid = newId();
    await store.reply(p[1], { id: cid, email: user.email, name: nameOf(user.email), body: msg }, now());
    return json({ thread: await store.getThread(p[1]), comment: cid }, 201);
  }

  if ((p = path.match(/^\/api\/threads\/([\w-]+)$/)) && m === 'PATCH') {
    need(user, 'commenter');
    const b = await body(request);
    if (!await store.getThread(p[1])) fail(404, 'not_found');
    if (typeof b.resolved !== 'boolean') fail(400, 'resolved_must_be_boolean');
    await store.setResolved(p[1], b.resolved, user.email, now());
    return json({ thread: await store.getThread(p[1]) });
  }

  if ((p = path.match(/^\/api\/comments\/([\w-]+)$/)) && (m === 'PATCH' || m === 'DELETE')) {
    need(user, 'commenter');
    const c = await store.getComment(p[1]);
    if (!c) fail(404, 'not_found');
    const mine = c.author_email === user.email;
    if (m === 'PATCH') {
      if (!mine) fail(403, 'not_your_comment');
      await store.editComment(c.id, text((await body(request)).body, 'body', 10000), user.email, now());
    } else {
      if (!mine && user.role !== 'owner') fail(403, 'not_your_comment');
      await store.deleteComment(c.id, user.email, now());
    }
    return json({ thread: await store.getThread(c.thread) });
  }

  if (path === '/api/changes' && m === 'GET') {
    need(user, 'owner');
    const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
    const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '200', 10) || 200));
    if (url.searchParams.get('since') === 'latest') return json({ changes: [], cursor: await store.lastSeq() });
    const changes = await store.changesSince(since, limit);
    return json({ changes, cursor: changes.length ? changes[changes.length - 1].seq : since });
  }

  if ((p = path.match(/^\/api\/export\.(json|md)$/)) && m === 'GET') {
    need(user, 'reader');
    const includeResolved = url.searchParams.get('resolved') !== '0';
    const threads = await store.listThreads({ url: url.searchParams.get('url') ?? undefined, includeResolved });
    if (p[1] === 'json') return json({ project: cfg.project, exported_at: new Date(now()).toISOString(), threads });
    return new Response(threadsMarkdown(cfg.project, threads), { headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' } });
  }

  // Not in SPEC §9: lets `invite`/`revoke --remote` manage a deployed allowlist (ADR 0003).
  if (path === '/api/members') {
    need(user, 'owner');
    if (m === 'GET') return json({ members: await store.listMembers() });
    const b = await body(request);
    const email = normEmail(b.email);
    if (!validMember(email)) fail(400, 'invalid_email');
    if (m === 'POST') {
      const role = b.role || 'commenter';
      if (roleRank(role) < 0) fail(400, 'invalid_role');
      await store.addMember(email, role, user.email, now());
      return json({ ok: true, email, role });
    }
    if (m === 'DELETE') return json({ ok: await store.removeMember(email), email });
  }

  if (path === '/' && m === 'GET') return json({ name: 'peanut-gallery', project: cfg.project, script: new URL('/peanut.js', url).href });
  fail(404, 'not_found');
}
