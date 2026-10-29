// peanut-gallery deploy: pick a cloud target from env keys (SPEC §5.2), then run it.
// v1 ships Cloudflare Workers + D1. Fly and Railway are detected and reported as planned.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { schemaSql } from '../store/schema.js';
import { slug } from './project.js';

export const WRANGLER = 'wrangler@4.92.0';
const PKG = fileURLToPath(new URL('../', import.meta.url));
const CLIENT_FILES = ['peanut.js', 'peanut-overlay.js'];

export function detect(env = process.env, forced) {
  const found = [];
  let target = forced || null;
  if (env.CLOUDFLARE_API_TOKEN) found.push(['CLOUDFLARE_API_TOKEN', 'Cloudflare Workers + D1']);
  if (env.FLY_API_TOKEN) found.push(['FLY_API_TOKEN', 'Fly.io (planned)']);
  if (env.RAILWAY_TOKEN) found.push(['RAILWAY_TOKEN', 'Railway (planned)']);
  if (!target) target = env.CLOUDFLARE_API_TOKEN ? 'cloudflare' : env.FLY_API_TOKEN ? 'fly' : env.RAILWAY_TOKEN ? 'railway' : null;
  return { target, found };
}

export function mailerFor(env, cfg, codesInDashboard) {
  if (env.RESEND_API_KEY) {
    if (!cfg.mail?.from) return { error: 'found RESEND_API_KEY but peanut.config.json has no mail.from (e.g. "Review <review@example.com>", on a domain verified in Resend)' };
    return { mailer: 'resend', line: `found RESEND_API_KEY        -> codes go out by email from ${cfg.mail.from}` };
  }
  if (env.SMTP_URL && !codesInDashboard) return { error: 'found SMTP_URL, but the SMTP mailer is planned, not built. Set RESEND_API_KEY, or pass --codes-in-dashboard' };
  if (codesInDashboard) return { mailer: 'dashboard', line: 'no mail key, --codes-in-dashboard -> sign-in codes show in `peanut-gallery watch --remote`; forward them by hand' };
  return { error: 'no RESEND_API_KEY (or SMTP_URL). Without one nobody receives sign-in codes. Set RESEND_API_KEY, or pass --codes-in-dashboard to read codes in `peanut-gallery watch --remote`' };
}

export const sri = (buf) => 'sha384-' + createHash('sha384').update(buf).digest('base64');

export function cloudflarePlan(p, cfg, { env = process.env, mailer, d1 = null } = {}) {
  const name = 'peanut-' + slug(cfg.project);
  const dir = join(p.dataDir, 'cloudflare');
  const rel = (to) => relative(dir, to) || '.';
  const wrangler = {
    $schema: rel(join(p.dir, 'node_modules', 'wrangler', 'config-schema.json')),
    name,
    main: rel(join(PKG, 'server', 'worker.js')),
    compatibility_date: '2025-09-01',
    workers_dev: true,
    assets: { directory: './public' },
    d1_databases: [{ binding: 'DB', database_name: name, database_id: d1 || '<created by step 1>' }],
    vars: {
      PEANUT_PROJECT: cfg.project,
      PEANUT_ORIGINS: JSON.stringify(cfg.origins || []),
      PEANUT_MAILER: mailer,
      ...(mailer === 'resend' ? { PEANUT_MAIL_FROM: cfg.mail.from } : {}),
    },
    observability: { enabled: true },
  };
  delete wrangler.$schema; // the schema path only exists when wrangler is installed locally
  const cfgPath = join(dir, 'wrangler.json');
  const shown = (f) => relative(p.dir, f);
  const cfgArg = shown(cfgPath); // commands run with cwd = project dir
  const w = (...args) => ['npx', '--yes', WRANGLER, ...args];
  const steps = [];
  if (!d1) steps.push({ say: `create D1 database ${name}`, cmd: w('d1', 'create', name), parse: 'd1' });
  steps.push({ say: `write ${shown(cfgPath)}, ${shown(join(dir, 'public'))}/ (peanut.js, peanut-overlay.js, _headers) and ${shown(join(dir, 'schema.sql'))}`, write: true });
  steps.push({ say: 'create tables and copy local owners to D1', cmd: w('d1', 'execute', name, '--remote', '--yes', '--file', shown(join(dir, 'schema.sql')), '--config', cfgArg) });
  steps.push({ say: `deploy Worker ${name}`, cmd: w('deploy', '--config', cfgArg), parse: 'url' });
  steps.push({ say: 'set secret PEANUT_OWNER_TOKEN (from .peanut/owner.token)', cmd: w('secret', 'put', 'PEANUT_OWNER_TOKEN', '--config', cfgArg), stdin: 'owner' });
  if (mailer === 'resend') steps.push({ say: 'set secret RESEND_API_KEY (from env)', cmd: w('secret', 'put', 'RESEND_API_KEY', '--config', cfgArg), stdin: 'resend' });
  steps.push({ say: 'save deploy.url and deploy.d1 to peanut.config.json', save: true });
  return { name, dir, cfgPath, wrangler, steps };
}

async function seedSql(store) {
  const owners = (await store.listMembers()).filter((m) => m.role === 'owner');
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  return schemaSql() + owners.map((m) => `INSERT OR IGNORE INTO members (email, role, added_by, created_at) VALUES (${q(m.email)}, 'owner', 'deploy', ${Date.now()});`).join('\n') + '\n';
}

export async function writeCloudflareFiles(plan, store) {
  mkdirSync(join(plan.dir, 'public'), { recursive: true });
  writeFileSync(plan.cfgPath, JSON.stringify(plan.wrangler, null, 2) + '\n');
  for (const f of CLIENT_FILES) copyFileSync(join(PKG, 'client', f), join(plan.dir, 'public', f));
  // CORS on the client files, so pinned embeds with integrity= + crossorigin work from any page.
  writeFileSync(join(plan.dir, 'public', '_headers'), CLIENT_FILES.map((f) => `/${f}\n  Access-Control-Allow-Origin: *\n  Cache-Control: public, max-age=300`).join('\n') + '\n');
  writeFileSync(join(plan.dir, 'schema.sql'), await seedSql(store));
}

function run(cmd, { input, env, cwd } = {}) {
  return new Promise((ok, no) => {
    const child = spawn(cmd[0], cmd.slice(1), { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
    child.stderr.on('data', (d) => { out += d; process.stderr.write(d); });
    child.on('error', no);
    child.on('close', (code) => (code === 0 ? ok(out) : no(new Error(`${cmd.slice(0, 4).join(' ')} exited ${code}`))));
    child.stdin.end(input ?? '');
  });
}

export async function deploy(p, opts, { env = process.env, log = console.log } = {}) {
  const cfg = p.config;
  if (!cfg) throw new Error('no peanut.config.json here. Run `peanut-gallery init` first.');
  const dry = !!opts['dry-run'];
  log(dry ? 'peanut-gallery deploy (dry run: nothing is created, uploaded or sent)' : 'peanut-gallery deploy');
  const { target, found } = detect(env, opts.target);
  for (const [k, what] of found) log(`  found ${k.padEnd(21)} -> ${what}`);
  if (!target) {
    log('  no cloud keys found, so nothing to deploy. peanut-gallery keeps running locally.');
    log('  to deploy, set one of:');
    log('    CLOUDFLARE_API_TOKEN (+ CLOUDFLARE_ACCOUNT_ID)   Cloudflare Workers + D1');
    log('    FLY_API_TOKEN                                     Fly.io (planned)');
    log('    RAILWAY_TOKEN                                     Railway (planned)');
    log('  and a mailer: RESEND_API_KEY (or pass --codes-in-dashboard)');
    return { ok: false };
  }
  if (target !== 'cloudflare') { log(`  target ${target} is planned for a later version. v1 deploys to Cloudflare only (--target cloudflare).`); return { ok: false }; }
  if (!env.CLOUDFLARE_API_TOKEN) {
    if (!dry) { log('  --target cloudflare needs CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID if the token sees several accounts).'); return { ok: false }; }
    log('  missing CLOUDFLARE_API_TOKEN: a real deploy would stop here. Showing the plan anyway.');
  }
  if (!env.CLOUDFLARE_ACCOUNT_ID) log('  note: CLOUDFLARE_ACCOUNT_ID is not set; wrangler picks the account the token can see.');
  const m = mailerFor(env, cfg, !!opts['codes-in-dashboard']);
  if (m.error) { log('  ' + m.error); return { ok: false }; }
  log('  ' + m.line);
  if (!(cfg.origins || []).length) log('  warning: origins in peanut.config.json is empty, so only pages on the Worker URL itself can call the API.');

  const plan = cloudflarePlan(p, cfg, { env, mailer: m.mailer, d1: cfg.deploy?.target === 'cloudflare' ? cfg.deploy.d1 : null });
  const stub = readFileSync(fileURLToPath(new URL('../client/peanut.js', import.meta.url)));
  const integrity = sri(stub);
  const wenv = { ...env, CI: '1' };

  if (dry) {
    log('plan:');
    plan.steps.forEach((s, i) => log(`  ${i + 1}. ${s.say}${s.cmd ? `\n       $ ${s.cmd.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}` : ''}`));
    log(`generated ${relative(p.dir, plan.cfgPath)}:`);
    log(JSON.stringify(plan.wrangler, null, 2).replace(/^/gm, '  '));
    const url = cfg.deploy?.url || `https://${plan.name}.<your-subdomain>.workers.dev`;
    log('script tag after deploy:');
    log(`  <script src="${url}/peanut.js" integrity="${integrity}" crossorigin="anonymous" async></script>`);
    return { ok: true, dry: true, plan, integrity };
  }

  const store = await p.store();
  const token = p.ownerToken(true);
  let d1 = plan.wrangler.d1_databases[0].database_id, url = cfg.deploy?.url || null;
  for (const [i, s] of plan.steps.entries()) {
    log(`  ${i + 1}/${plan.steps.length} ${s.say}`);
    if (s.write) { await writeCloudflareFiles(plan, store); continue; }
    if (s.save) { p.save({ ...p.config, deploy: { target: 'cloudflare', url, d1 } }); continue; }
    const input = s.stdin === 'owner' ? token : s.stdin === 'resend' ? env.RESEND_API_KEY : undefined;
    const out = await run(s.cmd, { input, env: wenv, cwd: p.dir });
    if (s.parse === 'd1') {
      d1 = (out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) || [])[0];
      if (!d1) throw new Error('could not read the new database_id from wrangler output');
      plan.wrangler.d1_databases[0].database_id = d1;
      p.save({ ...p.config, deploy: { ...(p.config.deploy || {}), target: 'cloudflare', d1 } });
    }
    if (s.parse === 'url') url = (out.match(/https:\/\/[\w.-]+\.workers\.dev/) || [])[0] || url;
  }
  log(`  ${url}`);
  log('  add this to your page:');
  log(`    <script src="${url}/peanut.js" integrity="${integrity}" crossorigin="anonymous" async></script>`);
  return { ok: true, url, d1, integrity };
}
