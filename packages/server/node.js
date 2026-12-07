// Node adapter: wraps handler(request, env) in node:http, and serves the client files.
// In dev it also serves a demo page at / (or your own folder with --static) with the script tag injected.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handler } from './handler.js';

export const CLIENT_DIR = fileURLToPath(new URL('../client/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.woff2': 'font/woff2' };
const CLIENT_FILES = new Set(['/peanut.js', '/peanut-overlay.js', '/peanut-github.js']);
const SCRIPT = '<script src="/peanut.js" async></script>';

async function fileResponse(path, inject) {
  let s;
  try { s = await stat(path); } catch { return null; }
  if (s.isDirectory()) return fileResponse(join(path, 'index.html'), inject);
  const type = TYPES[extname(path).toLowerCase()] || 'application/octet-stream';
  let body = await readFile(path);
  if (inject && type.startsWith('text/html')) {
    let html = body.toString('utf8');
    if (!html.includes('/peanut.js')) html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, SCRIPT + '\n</body>') : html + SCRIPT;
    body = html;
  }
  return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'no-cache' } });
}

// Turn a node request into a Fetch Request. The client IP comes from the socket, never from a client header,
// unless trustProxy is set (share: requests arrive from cloudflared on loopback with Cf-Connecting-Ip).
function toRequest(req, trustProxy) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null) continue;
    for (const x of Array.isArray(v) ? v : [v]) headers.append(k, x);
  }
  const fromProxy = trustProxy && /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || '') && headers.get('cf-connecting-ip');
  if (!fromProxy) headers.set('cf-connecting-ip', req.socket.remoteAddress || 'unknown');
  const url = `http://${req.headers.host || 'localhost'}${req.url}`;
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(url, { method: req.method, headers, body: hasBody ? Readable.toWeb(req) : undefined, duplex: 'half' });
}

async function send(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
}

export function createServer(env, { staticDir = null, demo = true, trustProxy = false } = {}) {
  const staticRoot = staticDir ? resolve(staticDir) : null;
  return http.createServer(async (req, res) => {
    try {
      const path = decodeURIComponent((req.url || '/').split('?')[0]);
      let response = null;
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (CLIENT_FILES.has(path)) response = await fileResponse(join(CLIENT_DIR, path));
        else if (!path.startsWith('/api/') && path !== '/mcp') {
          if (staticRoot) {
            const file = resolve(join(staticRoot, path));
            if (file === staticRoot || file.startsWith(staticRoot + sep)) response = await fileResponse(file, true);
          } else if (demo && (path === '/' || path === '/demo')) response = await fileResponse(join(CLIENT_DIR, 'demo.html'), true);
          else if (demo && path === '/demo/deck') response = await fileResponse(join(CLIENT_DIR, 'deck.html'), true);
        }
      }
      response ||= await handler(toRequest(req, trustProxy), env);
      await send(res, response);
    } catch (e) {
      console.error('peanut-gallery:', e);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('server error');
    }
  });
}

export function listen(server, port, host = '127.0.0.1') {
  return new Promise((ok, no) => {
    server.once('error', no);
    server.listen(port, host, () => { server.off('error', no); ok(server.address().port); });
  });
}
