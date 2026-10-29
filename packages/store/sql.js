// The Store. One implementation over a tiny driver interface, so SQLite and D1 share every query.
//
// Driver: { all(sql, params) -> rows[], get(sql, params) -> row|null, run(sql, params) -> {changes, lastId},
//           batch(sqls[]) -> void }   (all async)
import { SCHEMA } from './schema.js';

const ROLES = ['reader', 'commenter', 'owner'];
export const roleRank = (r) => ROLES.indexOf(r);

const parse = (s, fallback = null) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };

export function sqlStore(db) {
  let ready = null;
  const store = {
    db,
    init() { return (ready ||= db.batch(SCHEMA)); },

    /* members: exact email rows, plus '@domain' rows */
    async roleFor(email) {
      if (!email) return null;
      const at = email.lastIndexOf('@');
      const rows = await db.all('SELECT email, role FROM members WHERE email = ? OR email = ?', [email, email.slice(at)]);
      const exact = rows.find((r) => r.email === email);
      return (exact || rows[0] || {}).role || null;
    },
    async addMember(email, role, by, at) {
      await db.run('INSERT INTO members (email, role, added_by, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET role = excluded.role', [email, role, by, at]);
    },
    async removeMember(email) {
      const r = await db.run('DELETE FROM members WHERE email = ?', [email]);
      await db.run('DELETE FROM sessions WHERE email = ?', [email]);
      await db.run('DELETE FROM codes WHERE email = ?', [email]);
      return r.changes > 0;
    },
    listMembers() { return db.all('SELECT email, role, added_by, created_at FROM members ORDER BY role DESC, email'); },

    /* one-time codes */
    async putCode(email, hash, expiresAt) {
      await db.run('INSERT INTO codes (email, hash, expires_at, tries) VALUES (?, ?, ?, 0) ON CONFLICT(email) DO UPDATE SET hash = excluded.hash, expires_at = excluded.expires_at, tries = 0', [email, hash, expiresAt]);
    },
    getCode(email) { return db.get('SELECT email, hash, expires_at, tries FROM codes WHERE email = ?', [email]); },
    async bumpTries(email) { await db.run('UPDATE codes SET tries = tries + 1 WHERE email = ?', [email]); },
    async deleteCode(email) { await db.run('DELETE FROM codes WHERE email = ?', [email]); },

    /* rate limiting: one row per attempt, counted over a window */
    async hit(key, at) { await db.run('INSERT INTO rate (key, at) VALUES (?, ?)', [key, at]); },
    async hits(key, since) { return (await db.get('SELECT COUNT(*) AS n FROM rate WHERE key = ? AND at > ?', [key, since])).n; },
    async pruneRate(before) { await db.run('DELETE FROM rate WHERE at < ?', [before]); },

    /* sessions */
    async createSession(tokenHash, email, at, expiresAt) {
      await db.run('INSERT INTO sessions (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)', [tokenHash, email, at, expiresAt]);
    },
    getSession(tokenHash) { return db.get('SELECT token_hash, email, expires_at FROM sessions WHERE token_hash = ?', [tokenHash]); },
    async deleteSession(tokenHash) { await db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]); },

    /* threads + comments */
    async listThreads({ url, context, includeResolved = true } = {}) {
      const where = [], params = [];
      if (url != null) { where.push('url = ?'); params.push(url); }
      if (context != null) { where.push('context = ?'); params.push(context); }
      if (!includeResolved) where.push('resolved = 0');
      const threads = await db.all(`SELECT * FROM threads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at`, params);
      if (!threads.length) return [];
      const ids = threads.map((t) => t.id);
      const comments = [];
      for (let i = 0; i < ids.length; i += 50) {
        const chunk = ids.slice(i, i + 50);
        comments.push(...await db.all(`SELECT * FROM comments WHERE deleted = 0 AND thread IN (${chunk.map(() => '?').join(',')}) ORDER BY created_at`, chunk));
      }
      return threads.map((t) => shapeThread(t, comments.filter((c) => c.thread === t.id))).filter((t) => t.comments.length);
    },
    async getThread(id) {
      const t = await db.get('SELECT * FROM threads WHERE id = ?', [id]);
      if (!t) return null;
      const t2 = shapeThread(t, await db.all('SELECT * FROM comments WHERE thread = ? AND deleted = 0 ORDER BY created_at', [id]));
      return t2.comments.length ? t2 : null;
    },
    async createThread({ id, url, context, anchor, createdBy, at }, comment) {
      await db.run('INSERT INTO threads (id, url, context, anchor, resolved, created_by, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)', [id, url, context, JSON.stringify(anchor), createdBy, at]);
      await store.insertComment({ ...comment, thread: id, at });
      await store.change('NEW', id, comment.id, createdBy, at);
    },
    async insertComment({ id, thread, email, name, body, at }) {
      await db.run('INSERT INTO comments (id, thread, author_email, author_name, body, created_at, edited_at, deleted) VALUES (?, ?, ?, ?, ?, ?, NULL, 0)', [id, thread, email, name, body, at]);
    },
    async reply(thread, comment, at) {
      await store.insertComment({ ...comment, thread, at });
      await store.change('REPLY', thread, comment.id, comment.email, at);
    },
    async setResolved(id, resolved, actor, at) {
      const r = await db.run('UPDATE threads SET resolved = ? WHERE id = ? AND resolved != ?', [resolved ? 1 : 0, id, resolved ? 1 : 0]);
      if (r.changes) await store.change(resolved ? 'RESOLVED' : 'REOPENED', id, null, actor, at);
      return r.changes > 0;
    },
    getComment(id) { return db.get('SELECT * FROM comments WHERE id = ? AND deleted = 0', [id]); },
    async editComment(id, body, actor, at) {
      const c = await store.getComment(id);
      await db.run('UPDATE comments SET body = ?, edited_at = ? WHERE id = ?', [body, at, id]);
      await store.change('EDITED', c.thread, id, actor, at);
    },
    async deleteComment(id, actor, at) {
      const c = await store.getComment(id);
      await db.run("UPDATE comments SET deleted = 1, body = '' WHERE id = ?", [id]);
      await store.change('DELETED', c.thread, id, actor, at);
    },

    /* changes feed: seq is the cursor for peanut-gallery watch */
    async change(kind, thread, comment, actor, at, data = null) {
      await db.run('INSERT INTO changes (kind, thread, comment, at, actor, data) VALUES (?, ?, ?, ?, ?, ?)', [kind, thread, comment, at, actor, data == null ? null : JSON.stringify(data)]);
    },
    async lastSeq() { return (await db.get('SELECT COALESCE(MAX(seq), 0) AS seq FROM changes')).seq; },
    async changesSince(since = 0, limit = 200) {
      const rows = await db.all(`SELECT c.seq, c.kind, c.thread, c.comment, c.at, c.actor, c.data, t.url, t.context, t.anchor, t.resolved,
          m.author_email, m.author_name, m.body
        FROM changes c LEFT JOIN threads t ON t.id = c.thread LEFT JOIN comments m ON m.id = c.comment
        WHERE c.seq > ? ORDER BY c.seq LIMIT ?`, [since, limit]);
      return rows.map((r) => {
        const e = { seq: r.seq, kind: r.kind, at: r.at, actor: r.actor || null };
        if (r.thread) Object.assign(e, { thread: r.thread, url: r.url, context: parse(r.context, null), anchor: parse(r.anchor, null) });
        if (r.comment) Object.assign(e, { comment: r.comment, author: r.author_email, body: r.kind === 'DELETED' ? null : r.body });
        if (r.data) e.data = parse(r.data);
        return e;
      });
    },
    async purgeCodeEvents(before) { await db.run("UPDATE changes SET data = NULL WHERE kind = 'CODE' AND at < ? AND data IS NOT NULL", [before]); },
  };
  return store;
}

function shapeThread(t, comments) {
  return {
    id: t.id, url: t.url, context: parse(t.context, null), anchor: parse(t.anchor, {}),
    resolved: !!t.resolved, created_by: t.created_by, created_at: t.created_at,
    comments: comments.map((c) => ({ id: c.id, author_email: c.author_email, author_name: c.author_name, body: c.body, created_at: c.created_at, edited_at: c.edited_at || null })),
  };
}
