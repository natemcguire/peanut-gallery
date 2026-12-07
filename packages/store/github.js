// GitHub Issues store for peanut-gallery (zero runtime dependencies, standard Fetch API).
// Maps 1 thread <-> 1 GitHub Issue and replies <-> Issue comments.
// Structured anchor/page metadata lives in an HTML comment at the end of the Issue body,
// invisible in GitHub's rendered view and lossless for the overlay and CLI export.
import { contextKey, contextLabel, anchorLabel } from '../server/format.js';

export const MARKER = '<!-- peanut-gallery:v1 ';
export const DEFAULT_LABEL = 'peanut-gallery';
const DEFAULT_API = 'https://api.github.com';
const FOOTER_RE = /\r?\n+---\r?\n(?:> [^\n]*\r?\n)?Page: [^\n]*\r?\n$/;

const clip = (s, n) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

export function validRepo(repo) {
  return typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo.trim());
}

export function issueTitle(url, context, body) {
  const ctx = contextLabel(context);
  const loc = ctx ? `${url} ${ctx}` : url;
  const first = String(body ?? '').trim().split(/\r?\n/)[0] || 'Comment';
  return `[${loc}] ${clip(first, 72)}`;
}

// Serialize comment text + lossless metadata footer.
// Escapes "-->" inside the JSON payload so comment or quote text can never close the HTML comment.
export function formatIssueBody(body, meta) {
  const payload = {
    url: meta.url,
    context: meta.context && typeof meta.context === 'object' && Object.keys(meta.context).length ? meta.context : null,
    anchor: meta.anchor || {},
  };
  if (meta.edited_at) payload.edited_at = meta.edited_at;
  if (meta.root_deleted) payload.root_deleted = true;
  if (meta.deleted) payload.deleted = true;

  const lines = ['---'];
  if (payload.anchor?.kind === 'text' && payload.anchor.quote?.exact) {
    lines.push(`> "${clip(payload.anchor.quote.exact, 240)}"`);
  }
  const parts = [`Page: \`${payload.url}\``];
  const al = anchorLabel(payload.anchor);
  if (al) parts.push(`Anchor: \`${al}\``);
  const cl = contextLabel(payload.context);
  if (cl) parts.push(`Context: \`${cl}\``);
  lines.push(parts.join(' · '));
  const json = JSON.stringify(payload).replace(/-->/g, '--\\u003e');
  lines.push(`${MARKER}${json} -->`);

  const text = String(body ?? '').trimEnd();
  return `${text}\n\n${lines.join('\n')}`;
}

// Parse an Issue body back into { body, meta }. Returns null if this Issue is not a peanut-gallery thread.
export function parseIssueBody(raw) {
  if (typeof raw !== 'string') return null;
  const start = raw.lastIndexOf(MARKER);
  if (start < 0) return null;
  const end = raw.indexOf('-->', start + MARKER.length);
  if (end < 0) return null;
  let meta;
  try {
    meta = JSON.parse(raw.slice(start + MARKER.length, end).trim());
  } catch {
    return null;
  }
  if (!meta || typeof meta !== 'object' || typeof meta.url !== 'string') return null;
  const before = raw.slice(0, start);
  const stripped = FOOTER_RE.test(before) ? before.replace(FOOTER_RE, '') : before.trimEnd();
  return {
    body: stripped,
    meta: {
      url: meta.url,
      context: meta.context && typeof meta.context === 'object' && Object.keys(meta.context).length ? meta.context : null,
      anchor: meta.anchor && typeof meta.anchor === 'object' ? meta.anchor : {},
      edited_at: meta.edited_at || null,
      root_deleted: !!meta.root_deleted,
      deleted: !!meta.deleted,
    },
  };
}

function nextLink(header) {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = part.match(/<([^>]+)>;\s*rel="next"/);
    if (m) return m[1];
  }
  return null;
}

function issueNumberFromUrl(url) {
  const m = String(url || '').match(/\/issues\/(\d+)$/);
  return m ? Number(m[1]) : null;
}

function shapeThread(issue, parsed, ghComments) {
  const { body, meta } = parsed;
  if (meta.deleted) return null;
  const login = issue.user?.login || 'unknown';
  const comments = [];
  if (!meta.root_deleted) {
    comments.push({
      id: `issue-${issue.number}`,
      author_email: login,
      author_name: login,
      body,
      created_at: Date.parse(issue.created_at) || 0,
      edited_at: meta.edited_at || null,
    });
  }
  for (const c of ghComments) {
    const cLogin = c.user?.login || 'unknown';
    const created = Date.parse(c.created_at) || 0;
    const updated = Date.parse(c.updated_at) || 0;
    comments.push({
      id: `comment-${c.id}`,
      author_email: cLogin,
      author_name: cLogin,
      body: c.body || '',
      created_at: created,
      edited_at: updated && created && updated !== created ? updated : null,
    });
  }
  if (!comments.length) return null;
  return {
    id: String(issue.number),
    url: meta.url,
    context: meta.context,
    anchor: meta.anchor,
    resolved: issue.state === 'closed',
    created_by: login,
    created_at: Date.parse(issue.created_at) || 0,
    issue_number: issue.number,
    issue_url: issue.html_url || null,
    comments,
  };
}

export function githubStore({
  repo,
  token = null,
  label = DEFAULT_LABEL,
  allow = [],
  apiBase = DEFAULT_API,
  fetch: fetchImpl = globalThis.fetch,
  maxPages = 5,
} = {}) {
  if (!validRepo(repo)) throw new Error('githubStore: repo must be "owner/repo"');
  const [owner, name] = repo.trim().split('/');
  const base = String(apiBase || DEFAULT_API).replace(/\/+$/, '');
  const allowSet = new Set((allow || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean));

  async function req(method, pathOrUrl, data) {
    const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${base}${pathOrUrl}`;
    const headers = { Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl(url, {
      method,
      headers,
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (res.status === 204) return { data: null, res };
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(json.message || `GitHub HTTP ${res.status}`);
      err.status = res.status;
      err.data = json;
      throw err;
    }
    return { data: json, res };
  }

  async function paginate(path) {
    const out = [];
    let url = path;
    for (let page = 0; page < maxPages && url; page++) {
      const { data, res } = await req('GET', url);
      if (Array.isArray(data)) out.push(...data);
      url = nextLink(res.headers.get('link'));
    }
    return out;
  }

  async function fetchIssueComments(issue) {
    if (!issue.comments) return [];
    return paginate(`/repos/${owner}/${name}/issues/${issue.number}/comments?per_page=100`);
  }

  const store = {
    repo: `${owner}/${name}`,
    label,

    async verifyUser() {
      if (!token) return null;
      const { data: u } = await req('GET', '/user');
      const { data: r } = await req('GET', `/repos/${owner}/${name}`);
      if (allowSet.size && !allowSet.has(String(u.login || '').toLowerCase())) {
        const err = new Error('GitHub user is not in allowlist');
        err.status = 403;
        throw err;
      }
      const p = r.permissions || {};
      const role = (p.admin || p.maintain || p.push) ? 'owner' : (r.has_issues === false ? 'reader' : 'commenter');
      return { email: u.login, name: u.name || u.login, role };
    },

    async listThreads({ url, context, includeResolved = true } = {}) {
      const q = new URLSearchParams({
        state: includeResolved ? 'all' : 'open',
        per_page: '100',
        direction: 'asc',
      });
      if (label) q.set('labels', label);
      const issues = await paginate(`/repos/${owner}/${name}/issues?${q}`);
      const wantCtx = context !== undefined ? contextKey(context) : null;

      const matched = [];
      for (const issue of issues) {
        if (issue.pull_request) continue;
        const parsed = parseIssueBody(issue.body);
        if (!parsed || parsed.meta.deleted) continue;
        if (url != null && parsed.meta.url !== url) continue;
        if (wantCtx !== null && contextKey(parsed.meta.context) !== wantCtx) continue;
        matched.push([issue, parsed]);
      }

      const threads = await Promise.all(matched.map(async ([issue, parsed]) => {
        const comments = await fetchIssueComments(issue);
        return shapeThread(issue, parsed, comments);
      }));
      return threads.filter(Boolean).sort((a, b) => a.created_at - b.created_at);
    },

    async getThread(id) {
      const num = Number(id);
      if (!Number.isInteger(num) || num <= 0) return null;
      let issue;
      try {
        ({ data: issue } = await req('GET', `/repos/${owner}/${name}/issues/${num}`));
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
      if (issue.pull_request) return null;
      const parsed = parseIssueBody(issue.body);
      if (!parsed || parsed.meta.deleted) return null;
      const comments = await fetchIssueComments(issue);
      return shapeThread(issue, parsed, comments);
    },

    async createThread({ url, context = null, anchor = {}, body }) {
      const payload = {
        title: issueTitle(url, context, body),
        body: formatIssueBody(body, { url, context, anchor }),
      };
      if (label) payload.labels = [label];
      const { data: issue } = await req('POST', `/repos/${owner}/${name}/issues`, payload);
      const parsed = parseIssueBody(issue.body);
      return shapeThread(issue, parsed, []);
    },

    async addComment(threadId, body) {
      const num = Number(threadId);
      await req('POST', `/repos/${owner}/${name}/issues/${num}/comments`, { body });
      return store.getThread(num);
    },

    async setResolved(threadId, resolved) {
      const num = Number(threadId);
      const patch = resolved
        ? { state: 'closed', state_reason: 'completed' }
        : { state: 'open', state_reason: 'reopened' };
      const { data: issue } = await req('PATCH', `/repos/${owner}/${name}/issues/${num}`, patch);
      const parsed = parseIssueBody(issue.body);
      if (!parsed) return null;
      const comments = await fetchIssueComments(issue);
      return shapeThread(issue, parsed, comments);
    },

    async editComment(commentId, body) {
      const s = String(commentId);
      if (s.startsWith('issue-')) {
        const num = Number(s.slice(6));
        const { data: cur } = await req('GET', `/repos/${owner}/${name}/issues/${num}`);
        const parsed = parseIssueBody(cur.body);
        if (!parsed) throw Object.assign(new Error('not_found'), { status: 404 });
        const nextMeta = { ...parsed.meta, edited_at: Date.now() };
        const { data: issue } = await req('PATCH', `/repos/${owner}/${name}/issues/${num}`, {
          title: issueTitle(nextMeta.url, nextMeta.context, body),
          body: formatIssueBody(body, nextMeta),
        });
        const comments = await fetchIssueComments(issue);
        return shapeThread(issue, parseIssueBody(issue.body), comments);
      }
      if (s.startsWith('comment-')) {
        const cid = Number(s.slice(8));
        const { data: c } = await req('PATCH', `/repos/${owner}/${name}/issues/comments/${cid}`, { body });
        const num = issueNumberFromUrl(c.issue_url);
        return num ? store.getThread(num) : null;
      }
      throw Object.assign(new Error('invalid_comment_id'), { status: 400 });
    },

    async deleteComment(commentId) {
      const s = String(commentId);
      if (s.startsWith('issue-')) {
        const num = Number(s.slice(6));
        const { data: cur } = await req('GET', `/repos/${owner}/${name}/issues/${num}`);
        const parsed = parseIssueBody(cur.body);
        if (!parsed) return null;
        const replies = await fetchIssueComments(cur);
        if (!replies.length) {
          const patch = {
            state: 'closed',
            state_reason: 'not_planned',
            body: formatIssueBody('[deleted]', { ...parsed.meta, deleted: true }),
          };
          if (label && Array.isArray(cur.labels)) {
            patch.labels = cur.labels.map((l) => (typeof l === 'string' ? l : l.name)).filter((n) => n && n !== label);
          }
          await req('PATCH', `/repos/${owner}/${name}/issues/${num}`, patch);
          return null;
        }
        const { data: issue } = await req('PATCH', `/repos/${owner}/${name}/issues/${num}`, {
          body: formatIssueBody('[deleted]', { ...parsed.meta, root_deleted: true }),
        });
        return shapeThread(issue, parseIssueBody(issue.body), replies);
      }
      if (s.startsWith('comment-')) {
        const cid = Number(s.slice(8));
        const { data: c } = await req('GET', `/repos/${owner}/${name}/issues/comments/${cid}`);
        const num = issueNumberFromUrl(c.issue_url);
        await req('DELETE', `/repos/${owner}/${name}/issues/comments/${cid}`);
        if (!num) return null;
        const t = await store.getThread(num);
        if (!t) {
          // Last remaining comment deleted after root was deleted: close and mark issue deleted.
          const { data: cur } = await req('GET', `/repos/${owner}/${name}/issues/${num}`);
          const parsed = parseIssueBody(cur.body);
          if (parsed) {
            const patch = {
              state: 'closed',
              state_reason: 'not_planned',
              body: formatIssueBody('[deleted]', { ...parsed.meta, deleted: true }),
            };
            if (label && Array.isArray(cur.labels)) {
              patch.labels = cur.labels.map((l) => (typeof l === 'string' ? l : l.name)).filter((n) => n && n !== label);
            }
            await req('PATCH', `/repos/${owner}/${name}/issues/${num}`, patch);
          }
        }
        return t;
      }
      throw Object.assign(new Error('invalid_comment_id'), { status: 400 });
    },
  };

  return store;
}
