// Where a project's files live, and helpers shared by the CLI commands.
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { sqliteStore } from '../store/sqlite.js';
import { consoleMailer } from '../mail/console.js';
import { createServer, listen } from '../server/node.js';

export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'review';

export function project(dir = process.cwd()) {
  const p = {
    dir,
    configPath: join(dir, 'peanut.config.json'),
    dataDir: join(dir, '.peanut'),
    dbPath: join(dir, '.peanut', 'peanut.db'),
    tokenPath: join(dir, '.peanut', 'owner.token'),
    get exists() { return existsSync(p.configPath); },
    get config() {
      try { return JSON.parse(readFileSync(p.configPath, 'utf8')); } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw new Error(`could not read peanut.config.json: ${e.message}`);
      }
    },
    save(cfg) { writeFileSync(p.configPath, JSON.stringify(cfg, null, 2) + '\n'); },
    ensureDataDir() {
      mkdirSync(p.dataDir, { recursive: true });
      const gi = join(p.dataDir, '.gitignore');
      if (!existsSync(gi)) writeFileSync(gi, '# local database and owner token: never commit\n*\n');
    },
    // The owner token authorises `watch --remote`, `invite --remote` and MCP. It lives only in .peanut/ and in env.
    ownerToken(create = false) {
      if (process.env.PEANUT_OWNER_TOKEN) return process.env.PEANUT_OWNER_TOKEN.trim();
      if (existsSync(p.tokenPath)) return readFileSync(p.tokenPath, 'utf8').trim();
      if (!create) return null;
      p.ensureDataDir();
      const t = randomBytes(32).toString('hex');
      writeFileSync(p.tokenPath, t + '\n', { mode: 0o600 });
      try { chmodSync(p.tokenPath, 0o600); } catch {}
      return t;
    },
    store() { p.ensureDataDir(); return sqliteStore(p.dbPath); },
  };
  return p;
}

export function gitEmail(dir) {
  try { return execFileSync('git', ['config', 'user.email'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null; } catch { return null; }
}

export async function init(p, { owner, origins = [], log = console.log } = {}) {
  let created = false;
  if (!p.exists) {
    p.save({ project: slug(basename(p.dir)), origins, mail: { from: null } });
    log('  created peanut.config.json');
    created = true;
  }
  const hadDb = existsSync(p.dbPath);
  const store = await p.store();
  if (!hadDb) log('  created .peanut/peanut.db');
  p.ownerToken(true);
  const email = (owner || gitEmail(p.dir) || '').trim().toLowerCase();
  if (email && !(await store.listMembers()).some((m) => m.role === 'owner')) {
    await store.addMember(email, 'owner', 'init', Date.now());
    log(`  owner: ${email}`);
  }
  return { store, created };
}

export async function startDev(p, { port = 4747, host = '127.0.0.1', staticDir = null, trustProxy = false, log = console.log, mailer } = {}) {
  if (!p.exists || !existsSync(p.dbPath)) await init(p, { log });
  const cfg = p.config;
  const store = await p.store();
  const env = {
    store,
    mailer: mailer || consoleMailer(log),
    config: { project: cfg.project, origins: [...(cfg.origins || [])], dev: true },
    PEANUT_OWNER_TOKEN: p.ownerToken(true),
  };
  const server = createServer(env, { staticDir, trustProxy });
  let actual;
  try { actual = await listen(server, port, host); } catch (e) {
    if (e.code === 'EADDRINUSE') throw new Error(`port ${port} is in use. Try --port ${Number(port) + 1}`);
    throw e;
  }
  return { server, env, store, port: actual, url: `http://localhost:${actual}` };
}

export const ROLE_VERB = { owner: 'own (invite, revoke, delete any comment)', commenter: 'comment', reader: 'read comments' };
