// Optional stateless Cloudflare Worker for 1-click GitHub OAuth in static/GitHub Pages mode.
// Only needed if you want OAuth redirect sign-in instead of fine-grained GitHub tokens.
//
// Secrets / env vars:
//   GITHUB_CLIENT_ID      OAuth App client ID
//   GITHUB_CLIENT_SECRET  OAuth App client secret (wrangler secret put GITHUB_CLIENT_SECRET)
//   ALLOWED_ORIGINS       Comma-separated allowed site origins (e.g. "https://you.github.io,http://localhost:4747")

const json = (data, status, headers) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });

function allowedOrigin(origin, env) {
  if (!origin) return null;
  const list = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return list.includes(origin) ? origin : null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const allow = allowedOrigin(origin, env);
    const cors = { Vary: 'Origin' };
    if (allow) cors['Access-Control-Allow-Origin'] = allow;

    if (request.method === 'OPTIONS') {
      if (!allow) return new Response(null, { status: 403, headers: cors });
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' },
      });
    }

    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    if (origin && !allow) return json({ error: 'origin_not_allowed' }, 403, cors);
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return json({ error: 'server_not_configured' }, 500, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400, cors); }
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!code) return json({ error: 'missing_code' }, 400, cors);

    const r = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        ...(typeof body.redirect_uri === 'string' && body.redirect_uri ? { redirect_uri: body.redirect_uri } : {}),
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.access_token) {
      return json({ error: data.error || 'oauth_exchange_failed', description: data.error_description || '' }, 400, cors);
    }
    return json({ access_token: data.access_token, token_type: data.token_type || 'bearer', scope: data.scope || '' }, 200, cors);
  },
};
