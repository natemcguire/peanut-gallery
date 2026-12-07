#!/usr/bin/env node
// peanut-gallery CLI: init | dev | invite | revoke | members | watch | export | deploy | share | static
import { writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { project, init, startDev, ROLE_VERB } from './project.js';
import { watch, localSource, remoteSource } from './watch.js';
import { deploy } from './deploy.js';
import { share } from './share.js';
import { CLIENT_DIR } from '../server/node.js';
import { normEmail, validMember } from '../server/handler.js';
import { roleRank } from '../store/sql.js';
import { githubStore, validRepo, DEFAULT_LABEL } from '../store/github.js';
import { threadsMarkdown } from '../server/format.js';

const BOOLEAN = new Set(['remote', 'json', 'all', 'once', 'dry-run', 'codes-in-dashboard', 'help', 'open-only', 'public']);
function parse(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const [k, v] = a.slice(2).split(/=(.*)/s);
    if (v !== undefined) args[k] = v;
    else if (BOOLEAN.has(k) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) args[k] = true;
    else args[k] = argv[++i];
  }
  return args;
}

const HELP = `peanut-gallery: comments on any web page

  peanut-gallery init [--owner you@example.com] [--origin http://localhost:3000]
  peanut-gallery dev [--port 4747] [--host 127.0.0.1] [--static ./site]
  peanut-gallery invite <email|@domain> [--role commenter|reader|owner] [--remote]
  peanut-gallery revoke <email|@domain> [--remote]
  peanut-gallery members [--remote]
  peanut-gallery watch [--remote] [--interval 30] [--json] [--exec "<cmd>"] [--since <seq> | --all] [--once]
  peanut-gallery export [--format md|json] [--out file] [--url /path] [--open-only] [--remote | --github owner/repo]
  peanut-gallery static --github <owner/repo> [--out ./peanut] [--label peanut-gallery] [--public] [--allow a,b]
  peanut-gallery deploy [--target cloudflare] [--codes-in-dashboard] [--dry-run]
  peanut-gallery share [--port 4747] [--static ./site] [--dry-run]

Local files: peanut.config.json (commit it), .peanut/ (database and owner token; never commit).`;

const die = (msg) => { console.error('  ' + msg); process.exit(1); };

function remote(p) {
  const url = process.env.PEANUT_URL || p.config?.deploy?.url;
  if (!url) die('no deployed URL. Run `peanut-gallery deploy` first, or set PEANUT_URL.');
  const token = p.ownerToken();
  if (!token) die('no owner token. Set PEANUT_OWNER_TOKEN or keep .peanut/owner.token from the deploy.');
  const call = async (method, path, body) => {
    const r = await fetch(new URL(path, url), { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    if (!r.ok) die(`${method} ${path} -> HTTP ${r.status} ${text.slice(0, 200)}`);
    return (r.headers.get('content-type') || '').includes('json') ? JSON.parse(text) : text;
  };
  return { url, token, call };
}

function needProject(p) { if (!p.exists) die('no peanut.config.json here. Run `peanut-gallery init` first.'); }

async function main() {
  const args = parse(process.argv.slice(2));
  const cmd = args._[0];
  const p = project(args.dir || process.cwd());
  if (!cmd || args.help || cmd === 'help') { console.log(HELP); return; }

  if (cmd === 'init') {
    const origins = args.origin ? String(args.origin).split(',') : [];
    const { created } = await init(p, { owner: args.owner, origins });
    if (!created) console.log('  peanut.config.json already exists; left it as is');
    const owners = (await (await p.store()).listMembers()).filter((m) => m.role === 'owner');
    if (!owners.length) console.log('  no owner yet. Add yourself: peanut-gallery invite you@example.com --role owner');
    return;
  }

  if (cmd === 'dev') {
    const dev = await startDev(p, { port: Number(args.port || 4747), host: args.host || '127.0.0.1', staticDir: args.static || null });
    console.log(`  peanut-gallery running at ${dev.url}`);
    console.log('  add this to your page:');
    console.log(`    <script src="${dev.url}/peanut.js" async></script>`);
    console.log(`  ${args.static ? `serving ${args.static} at ${dev.url}/ with the script added` : `demo page: ${dev.url}/`}`);
    const members = await dev.store.listMembers();
    if (!members.length) console.log('  nobody can sign in yet: peanut-gallery invite you@example.com --role owner');
    console.log('  sign-in codes print here.');
    const stop = () => { dev.server.close(); process.exit(0); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    return;
  }

  if (cmd === 'invite' || cmd === 'revoke') {
    const email = normEmail(args._[1]);
    if (!validMember(email)) die(`usage: peanut-gallery ${cmd} <email|@domain>${cmd === 'invite' ? ' [--role commenter|reader|owner]' : ''}`);
    const role = args.role || 'commenter';
    if (cmd === 'invite' && roleRank(role) < 0) die('role must be owner, commenter or reader');
    let where;
    if (args.remote) {
      const r = remote(p); where = r.url;
      if (cmd === 'invite') await r.call('POST', '/api/members', { email, role });
      else { const res = await r.call('DELETE', '/api/members', { email }); if (!res.ok) die(`${email} was not on the list at ${where}`); }
    } else {
      needProject(p);
      const store = await p.store();
      where = 'http://localhost:' + (args.port || 4747);
      if (cmd === 'invite') await store.addMember(email, role, 'cli', Date.now());
      else if (!(await store.removeMember(email))) die(`${email} was not on the list`);
    }
    const who = email.startsWith('@') ? `anyone with an ${email} address` : email;
    console.log(cmd === 'invite' ? `  ${who} can ${ROLE_VERB[role]} on ${where}` : `  ${who} removed from ${where}. Their access ends on their next request.`);
    return;
  }

  if (cmd === 'members') {
    const list = args.remote ? (await remote(p).call('GET', '/api/members')).members : (needProject(p), await (await p.store()).listMembers());
    if (!list.length) console.log('  nobody on the list yet');
    for (const m of list) console.log(`  ${m.role.padEnd(10)} ${m.email}`);
    return;
  }

  if (cmd === 'watch') {
    let source;
    if (args.remote) { const r = remote(p); source = remoteSource(r.url, r.token); } else { needProject(p); source = localSource(await p.store()); }
    const ac = new AbortController();
    process.on('SIGINT', () => { ac.abort(); process.exit(0); });
    await watch(source, {
      json: !!args.json, exec: args.exec || null, once: !!args.once, signal: ac.signal,
      interval: Number(args.interval || (args.remote ? 30 : 2)),
      since: args.all ? 0 : args.since != null ? Number(args.since) : undefined,
    });
    return;
  }

  if (cmd === 'static') {
    const repo = typeof args.github === 'string' ? args.github.trim() : '';
    if (!validRepo(repo)) die('usage: peanut-gallery static --github <owner/repo> [--out ./peanut] [--label peanut-gallery] [--public] [--allow a,b]');
    const baseDir = resolve(args.dir || process.cwd());
    const outDir = resolve(baseDir, typeof args.out === 'string' ? args.out : 'peanut');
    mkdirSync(outDir, { recursive: true });
    const files = ['peanut.js', 'peanut-overlay.js', 'peanut-github.js'];
    for (const f of files) copyFileSync(join(CLIENT_DIR, f), join(outDir, f));
    const rel = relative(baseDir, join(outDir, 'peanut.js')).replace(/\\/g, '/');
    const src = rel.startsWith('.') || rel.startsWith('/') ? rel : './' + rel;
    const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const attrs = [`src="${esc(src)}"`, `data-github="${esc(repo)}"`];
    if (args.label !== undefined && String(args.label) !== DEFAULT_LABEL) attrs.push(`data-github-label="${esc(args.label)}"`);
    if (args.public) attrs.push('data-github-public="true"');
    if (typeof args.allow === 'string' && args.allow.trim()) attrs.push(`data-github-allow="${esc(args.allow.trim())}"`);
    if (typeof args.mode === 'string' && args.mode.trim()) attrs.push(`data-mode="${esc(args.mode.trim())}"`);
    if (typeof args['client-id'] === 'string' && args['client-id'].trim()) attrs.push(`data-github-client-id="${esc(args['client-id'].trim())}"`);
    if (typeof args['auth-url'] === 'string' && args['auth-url'].trim()) attrs.push(`data-github-auth-url="${esc(args['auth-url'].trim())}"`);
    console.log(`  copied ${files.join(', ')} to ${relative(baseDir, outDir) || '.'}/`);
    console.log('  add this to your HTML:');
    console.log(`    <script ${attrs.join(' ')} async></script>`);
    console.log(`  comments are stored as GitHub Issues in ${repo}.`);
    return;
  }

  if (cmd === 'export') {
    const format = args.format || (args.out && String(args.out).endsWith('.json') ? 'json' : 'md');
    if (!['md', 'json'].includes(format)) die('--format must be md or json');
    let text;
    if (args.github) {
      const repo = typeof args.github === 'string' ? args.github.trim() : '';
      if (!validRepo(repo)) die('--github must be owner/repo');
      const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null;
      const label = args.label !== undefined ? String(args.label) : DEFAULT_LABEL;
      const apiBase = typeof args.api === 'string' ? args.api : process.env.GITHUB_API_URL;
      const store = githubStore({ repo, token, label, apiBase });
      const threads = await store.listThreads({ url: args.url || undefined, includeResolved: !args['open-only'] });
      text = format === 'json'
        ? JSON.stringify({ project: repo, exported_at: new Date().toISOString(), threads }, null, 2) + '\n'
        : threadsMarkdown(repo, threads);
    } else if (args.remote) {
      const q = new URLSearchParams();
      if (args.url) q.set('url', args.url);
      if (args['open-only']) q.set('resolved', '0');
      const res = await remote(p).call('GET', `/api/export.${format}?${q}`);
      text = format === 'json' ? JSON.stringify(res, null, 2) + '\n' : res;
    } else {
      needProject(p);
      const store = await p.store();
      const threads = await store.listThreads({ url: args.url || undefined, includeResolved: !args['open-only'] });
      const cfg = p.config;
      text = format === 'json' ? JSON.stringify({ project: cfg.project, exported_at: new Date().toISOString(), threads }, null, 2) + '\n' : threadsMarkdown(cfg.project, threads);
    }
    if (args.out) { writeFileSync(args.out, text); console.error(`  wrote ${args.out}`); } else process.stdout.write(text);
    return;
  }

  if (cmd === 'deploy') { const r = await deploy(p, args); if (!r.ok) process.exitCode = 1; return; }
  if (cmd === 'share') { const r = await share(p, args); if (!r.ok) process.exitCode = 1; return; }

  die(`unknown command: ${cmd}\n\n${HELP}`);
}

main().catch((e) => die(e.message));
