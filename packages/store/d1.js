// Cloudflare D1 adapter. Same queries as SQLite (see sql.js); only the driver differs.
import { sqlStore } from './sql.js';

const clean = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));

export function d1Driver(DB) {
  const st = (sql, p) => DB.prepare(sql).bind(...clean(p));
  return {
    async all(sql, p = []) { return (await st(sql, p).all()).results || []; },
    async get(sql, p = []) { return (await st(sql, p).first()) ?? null; },
    async run(sql, p = []) { const r = await st(sql, p).run(); return { changes: r.meta?.changes ?? 0, lastId: r.meta?.last_row_id ?? 0 }; },
    async batch(sqls) { await DB.batch(sqls.map((s) => DB.prepare(s))); },
  };
}

export const d1Store = (DB) => sqlStore(d1Driver(DB));
