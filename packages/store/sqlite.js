// SQLite adapter. Uses Node's built-in node:sqlite when present, otherwise better-sqlite3 (optional, not installed by default).
import { sqlStore } from './sql.js';

const clean = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
const plain = (r) => (r ? { ...r } : null);

export async function openDatabase(file) {
  let Database;
  try { ({ DatabaseSync: Database } = await import('node:sqlite')); } catch {
    try { Database = (await import('better-sqlite3')).default; } catch {
      throw new Error('peanut-gallery needs Node 22.13+ (node:sqlite) or the better-sqlite3 package.');
    }
  }
  const db = new Database(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export function sqliteDriver(db) {
  const cache = new Map();
  const st = (sql) => { let s = cache.get(sql); if (!s) cache.set(sql, (s = db.prepare(sql))); return s; };
  return {
    async all(sql, p = []) { return st(sql).all(...clean(p)).map(plain); },
    async get(sql, p = []) { return plain(st(sql).get(...clean(p))); },
    async run(sql, p = []) { const r = st(sql).run(...clean(p)); return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) }; },
    async batch(sqls) { db.exec('BEGIN'); try { for (const s of sqls) db.exec(s); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } },
    close() { db.close(); },
  };
}

export async function sqliteStore(file) {
  const store = sqlStore(sqliteDriver(await openDatabase(file)));
  await store.init();
  return store;
}
