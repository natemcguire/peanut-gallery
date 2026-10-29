// Schema shared by every adapter (SQLite locally, D1 on Cloudflare). SPEC §8, plus the
// additions recorded in ADR 0003: changes.actor, changes.data and the rate table.
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS members (email TEXT PRIMARY KEY, role TEXT NOT NULL, added_by TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS codes (email TEXT PRIMARY KEY, hash TEXT NOT NULL, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_email ON sessions(email)`,
  `CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, url TEXT NOT NULL, context TEXT NOT NULL DEFAULT '', anchor TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS threads_url ON threads(url, context)`,
  `CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, thread TEXT NOT NULL, author_email TEXT NOT NULL, author_name TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, edited_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS comments_thread ON comments(thread)`,
  `CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, thread TEXT, comment TEXT, at INTEGER NOT NULL, actor TEXT, data TEXT)`,
  `CREATE TABLE IF NOT EXISTS rate (key TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS rate_key ON rate(key, at)`,
];

export const schemaSql = () => SCHEMA.map((s) => s + ';').join('\n') + '\n';
