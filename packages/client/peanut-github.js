/* peanut-gallery GitHub Issues adapter. Loaded by peanut.js when data-github="owner/repo" is set.
   Vanilla JS, no dependencies, no build step. Implements window.peanut.transport so peanut-overlay.js
   reads and writes comments directly against the GitHub REST API with zero backend server. */
(function () {
  'use strict';
  var P = window.peanut;
  if (!P || !P.github || P.transport) return;

  var cfg = P.github;
  if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo || '')) {
    console.warn('peanut-gallery: data-github must be "owner/repo"');
    return;
  }
  var parts = cfg.repo.split('/');
  var owner = parts[0], repoName = parts[1];
  var apiBase = (cfg.api || 'https://api.github.com').replace(/\/+$/, '');
  var label = cfg.label == null ? 'peanut-gallery' : String(cfg.label);
  var allow = Array.isArray(cfg.allow) ? cfg.allow.map(function (s) { return String(s).trim().toLowerCase(); }).filter(Boolean) : [];
  var KEY = P.tokenKey;
  var MARKER = '<!-- peanut-gallery:v1 ';
  var FOOTER_RE = /\r?\n+---\r?\n(?:> [^\n]*\r?\n)?Page: [^\n]*\r?\n$/;
  var MAX_PAGES = 5;

  var listCache = {};
  var replyCache = {};
  var commentToIssue = {};
  var currentUser = null;

  function getToken() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function setToken(v) { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch (e) {} }
  function clearCaches(issueNum) {
    listCache = {};
    if (issueNum != null) delete replyCache[String(issueNum)];
    else replyCache = {};
  }

  /* ---------- format / parse (mirrors packages/store/github.js) ---------- */
  function clip(s, n) {
    s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }
  function contextKey(ctx) {
    if (!ctx || typeof ctx !== 'object') return '';
    var keys = Object.keys(ctx).sort();
    if (!keys.length) return '';
    var out = {};
    for (var i = 0; i < keys.length; i++) out[keys[i]] = ctx[keys[i]];
    return JSON.stringify(out);
  }
  function contextLabel(ctx) {
    if (!ctx || typeof ctx !== 'object') return '';
    var keys = Object.keys(ctx).sort();
    if (!keys.length) return '';
    return '[' + keys.map(function (k) { return k + '=' + ctx[k]; }).join(' ') + ']';
  }
  function anchorLabel(a) {
    if (!a) return '';
    if (a.id) return '#' + a.id;
    if (a.quote && a.quote.exact) return '"' + clip(a.quote.exact, 24) + '"';
    if (a.selector) return clip(a.selector.split(/\s*>\s*|\s+/).pop(), 24);
    return '(page)';
  }
  function issueTitle(url, ctx, body) {
    var cl = contextLabel(ctx);
    var loc = cl ? url + ' ' + cl : url;
    var first = String(body == null ? '' : body).trim().split(/\r?\n/)[0] || 'Comment';
    return '[' + loc + '] ' + clip(first, 72);
  }
  function formatIssueBody(body, meta) {
    var payload = {
      url: meta.url,
      context: meta.context && typeof meta.context === 'object' && Object.keys(meta.context).length ? meta.context : null,
      anchor: meta.anchor || {},
    };
    if (meta.edited_at) payload.edited_at = meta.edited_at;
    if (meta.root_deleted) payload.root_deleted = true;
    if (meta.deleted) payload.deleted = true;

    var lines = ['---'];
    if (payload.anchor && payload.anchor.kind === 'text' && payload.anchor.quote && payload.anchor.quote.exact) {
      lines.push('> "' + clip(payload.anchor.quote.exact, 240) + '"');
    }
    var info = ['Page: `' + payload.url + '`'];
    var al = anchorLabel(payload.anchor);
    if (al) info.push('Anchor: `' + al + '`');
    var cl = contextLabel(payload.context);
    if (cl) info.push('Context: `' + cl + '`');
    lines.push(info.join(' · '));
    var json = JSON.stringify(payload).replace(/-->/g, '--\\u003e');
    lines.push(MARKER + json + ' -->');

    var text = String(body == null ? '' : body).replace(/\s+$/, '');
    return text + '\n\n' + lines.join('\n');
  }
  function parseIssueBody(raw) {
    if (typeof raw !== 'string') return null;
    var start = raw.lastIndexOf(MARKER);
    if (start < 0) return null;
    var end = raw.indexOf('-->', start + MARKER.length);
    if (end < 0) return null;
    var meta;
    try { meta = JSON.parse(raw.slice(start + MARKER.length, end).trim()); } catch (e) { return null; }
    if (!meta || typeof meta !== 'object' || typeof meta.url !== 'string') return null;
    var before = raw.slice(0, start);
    var stripped = FOOTER_RE.test(before) ? before.replace(FOOTER_RE, '') : before.replace(/\s+$/, '');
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
    var segs = header.split(',');
    for (var i = 0; i < segs.length; i++) {
      var m = segs[i].match(/<([^>]+)>;\s*rel="next"/);
      if (m) return m[1];
    }
    return null;
  }
  function issueNumberFromUrl(url) {
    var m = String(url || '').match(/\/issues\/(\d+)$/);
    return m ? Number(m[1]) : null;
  }
  function shapeThread(issue, parsed, ghComments) {
    if (!parsed || parsed.meta.deleted) return null;
    var login = (issue.user && issue.user.login) || 'unknown';
    var comments = [];
    if (!parsed.meta.root_deleted) {
      comments.push({
        id: 'issue-' + issue.number,
        author_email: login,
        author_name: login,
        body: parsed.body,
        created_at: Date.parse(issue.created_at) || 0,
        edited_at: parsed.meta.edited_at || null,
      });
    }
    for (var i = 0; i < ghComments.length; i++) {
      var c = ghComments[i];
      commentToIssue[String(c.id)] = issue.number;
      var cLogin = (c.user && c.user.login) || 'unknown';
      var created = Date.parse(c.created_at) || 0;
      var updated = Date.parse(c.updated_at) || 0;
      comments.push({
        id: 'comment-' + c.id,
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
      url: parsed.meta.url,
      context: parsed.meta.context,
      anchor: parsed.meta.anchor,
      resolved: issue.state === 'closed',
      created_by: login,
      created_at: Date.parse(issue.created_at) || 0,
      issue_number: issue.number,
      issue_url: issue.html_url || null,
      comments: comments,
    };
  }

  /* ---------- GitHub HTTP ---------- */
  function gh(method, pathOrUrl, data, opts) {
    opts = opts || {};
    var url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : apiBase + pathOrUrl;
    var tok = opts.token !== undefined ? opts.token : getToken();
    var headers = { Accept: 'application/vnd.github+json' };
    if (tok) headers.Authorization = 'Bearer ' + tok;
    if (opts.etag) headers['If-None-Match'] = opts.etag;
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(url, {
      method: method,
      headers: headers,
      body: data === undefined ? undefined : JSON.stringify(data),
    }).then(function (r) {
      if (r.status === 304) return { notModified: true, data: null, res: r };
      if (r.status === 204) return { data: null, res: r };
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) {
          var err = new Error((d && d.message) || 'GitHub HTTP ' + r.status);
          err.status = r.status;
          err.data = d;
          throw err;
        }
        return { data: d, res: r };
      });
    });
  }

  function paginate(path, cacheKey) {
    var first = cacheKey && listCache[cacheKey];
    var out = [];
    function step(url, page, useEtag) {
      if (!url || page >= MAX_PAGES) return Promise.resolve({ items: out });
      return gh('GET', url, undefined, useEtag && first && first.etag ? { etag: first.etag } : undefined).then(function (r) {
        if (r.notModified && first) return { items: first.items };
        if (Array.isArray(r.data)) out = out.concat(r.data);
        var next = nextLink(r.res.headers.get('link'));
        if (page === 0 && cacheKey && !next) {
          var etag = r.res.headers.get('etag');
          if (etag) listCache[cacheKey] = { etag: etag, items: out };
        }
        return step(next, page + 1, false);
      });
    }
    return step(path, 0, true).then(function (r) { return r.items; });
  }

  function fetchReplies(issue) {
    if (!issue.comments) return Promise.resolve([]);
    var k = String(issue.number);
    var cached = replyCache[k];
    if (cached && cached.updated_at === issue.updated_at) return Promise.resolve(cached.comments);
    return paginate('/repos/' + owner + '/' + repoName + '/issues/' + issue.number + '/comments?per_page=100').then(function (items) {
      replyCache[k] = { updated_at: issue.updated_at, comments: items };
      return items;
    });
  }

  function anonymousUser() {
    return cfg.publicRead ? { email: 'public', name: 'Viewer', role: 'reader', anonymous: true } : null;
  }

  function verifyToken(tok) {
    var user;
    return gh('GET', '/user', undefined, { token: tok }).then(function (r) {
      user = r.data;
      if (allow.length && allow.indexOf(String(user.login || '').toLowerCase()) < 0) {
        var e = new Error('not_in_allowlist'); e.status = 403; e.code = 'not_allowed'; throw e;
      }
      return gh('GET', '/repos/' + owner + '/' + repoName, undefined, { token: tok }).catch(function (err) {
        err.code = err.status === 401 ? 'bad_token' : 'no_repo';
        throw err;
      });
    }, function (err) {
      err.code = 'bad_token';
      throw err;
    }).then(function (r) {
      var p = (r.data && r.data.permissions) || {};
      var role = (p.admin || p.maintain || p.push) ? 'owner' : (r.data && r.data.has_issues === false ? 'reader' : 'commenter');
      return { email: user.login, name: user.name || user.login, role: role };
    });
  }

  function exchangeOAuthCode() {
    if (!cfg.oauthCode || !cfg.authUrl) return Promise.resolve();
    var code = cfg.oauthCode;
    cfg.oauthCode = null;
    var redirectUri = location.origin + location.pathname;
    return fetch(cfg.authUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code, redirect_uri: redirectUri }),
    }).then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (d) { if (d && d.access_token) setToken(d.access_token); })
      .catch(function () {});
  }

  function getThread(num) {
    return gh('GET', '/repos/' + owner + '/' + repoName + '/issues/' + num).then(function (r) {
      var issue = r.data;
      if (issue.pull_request) return null;
      var parsed = parseIssueBody(issue.body);
      if (!parsed || parsed.meta.deleted) return null;
      return fetchReplies(issue).then(function (comments) { return shapeThread(issue, parsed, comments); });
    }, function (err) {
      if (err.status === 404) return null;
      throw err;
    });
  }

  function closeDeletedIssue(num, cur, parsed) {
    var patch = {
      state: 'closed',
      state_reason: 'not_planned',
      body: formatIssueBody('[deleted]', {
        url: parsed.meta.url, context: parsed.meta.context, anchor: parsed.meta.anchor, deleted: true,
      }),
    };
    if (label && Array.isArray(cur.labels)) {
      patch.labels = cur.labels.map(function (l) { return typeof l === 'string' ? l : l.name; }).filter(function (n) { return n && n !== label; });
    }
    return gh('PATCH', '/repos/' + owner + '/' + repoName + '/issues/' + num, patch);
  }

  /* ---------- transport API ---------- */
  function api(method, path, data) {
    var u = new URL(path, 'https://peanut.local');
    var p = u.pathname.replace(/^\/+/, '');
    var m;

    if (p === 'api/me' && method === 'GET') {
      return exchangeOAuthCode().then(function () {
        var tok = getToken();
        if (!tok) { currentUser = anonymousUser(); return { user: currentUser, project: cfg.repo }; }
        return verifyToken(tok).then(function (user) {
          currentUser = user;
          return { user: user, project: cfg.repo };
        }, function () {
          setToken(null);
          currentUser = anonymousUser();
          return { user: currentUser, project: cfg.repo };
        });
      });
    }

    if (p === 'api/threads' && method === 'GET') {
      var wantUrl = u.searchParams.get('url');
      var ctxParam = u.searchParams.get('context');
      var wantCtx = '';
      if (ctxParam) { try { wantCtx = contextKey(JSON.parse(ctxParam)); } catch (e) { wantCtx = ''; } }
      var q = 'state=all&per_page=100&direction=asc' + (label ? '&labels=' + encodeURIComponent(label) : '');
      var listPath = '/repos/' + owner + '/' + repoName + '/issues?' + q;
      return paginate(listPath, listPath).then(function (issues) {
        var matched = [];
        for (var i = 0; i < issues.length; i++) {
          var issue = issues[i];
          if (issue.pull_request) continue;
          var parsed = parseIssueBody(issue.body);
          if (!parsed || parsed.meta.deleted) continue;
          if (wantUrl != null && parsed.meta.url !== wantUrl) continue;
          if (ctxParam != null && contextKey(parsed.meta.context) !== wantCtx) continue;
          matched.push([issue, parsed]);
        }
        return Promise.all(matched.map(function (pair) {
          return fetchReplies(pair[0]).then(function (comments) { return shapeThread(pair[0], pair[1], comments); });
        })).then(function (list) {
          var out = list.filter(Boolean).sort(function (a, b) { return a.created_at - b.created_at; });
          return { threads: out, user: currentUser || anonymousUser() };
        });
      });
    }

    if (p === 'api/threads' && method === 'POST') {
      var payload = {
        title: issueTitle(data.url, data.context, data.body),
        body: formatIssueBody(data.body, { url: data.url, context: data.context, anchor: data.anchor }),
      };
      if (label) payload.labels = [label];
      return gh('POST', '/repos/' + owner + '/' + repoName + '/issues', payload).then(function (r) {
        clearCaches();
        var issue = r.data;
        return { thread: shapeThread(issue, parseIssueBody(issue.body), []) };
      });
    }

    if ((m = p.match(/^api\/threads\/(\d+)\/comments$/)) && method === 'POST') {
      var num = Number(m[1]);
      return gh('POST', '/repos/' + owner + '/' + repoName + '/issues/' + num + '/comments', { body: data.body }).then(function () {
        clearCaches(num);
        return getThread(num).then(function (thread) { return { thread: thread }; });
      });
    }

    if ((m = p.match(/^api\/threads\/(\d+)$/)) && method === 'PATCH') {
      var num2 = Number(m[1]);
      var patch = data.resolved ? { state: 'closed', state_reason: 'completed' } : { state: 'open', state_reason: 'reopened' };
      return gh('PATCH', '/repos/' + owner + '/' + repoName + '/issues/' + num2, patch).then(function (r) {
        clearCaches(num2);
        var issue = r.data;
        var parsed = parseIssueBody(issue.body);
        return fetchReplies(issue).then(function (comments) { return { thread: shapeThread(issue, parsed, comments) }; });
      });
    }

    if ((m = p.match(/^api\/comments\/(issue|comment)-(\d+)$/)) && method === 'PATCH') {
      var kind = m[1], cid = Number(m[2]);
      if (kind === 'issue') {
        return gh('GET', '/repos/' + owner + '/' + repoName + '/issues/' + cid).then(function (r) {
          var parsed = parseIssueBody(r.data.body);
          if (!parsed) { var e = new Error('not_found'); e.status = 404; throw e; }
          var nextMeta = {
            url: parsed.meta.url, context: parsed.meta.context, anchor: parsed.meta.anchor,
            edited_at: Date.now(), root_deleted: parsed.meta.root_deleted,
          };
          return gh('PATCH', '/repos/' + owner + '/' + repoName + '/issues/' + cid, {
            title: issueTitle(nextMeta.url, nextMeta.context, data.body),
            body: formatIssueBody(data.body, nextMeta),
          });
        }).then(function (r) {
          clearCaches(cid);
          var issue = r.data;
          return fetchReplies(issue).then(function (comments) { return { thread: shapeThread(issue, parseIssueBody(issue.body), comments) }; });
        });
      }
      return gh('PATCH', '/repos/' + owner + '/' + repoName + '/issues/comments/' + cid, { body: data.body }).then(function (r) {
        var issueNum = issueNumberFromUrl(r.data && r.data.issue_url) || commentToIssue[String(cid)];
        clearCaches(issueNum);
        return issueNum ? getThread(issueNum).then(function (thread) { return { thread: thread }; }) : {};
      });
    }

    if ((m = p.match(/^api\/comments\/(issue|comment)-(\d+)$/)) && method === 'DELETE') {
      var dKind = m[1], dId = Number(m[2]);
      if (dKind === 'issue') {
        return gh('GET', '/repos/' + owner + '/' + repoName + '/issues/' + dId).then(function (r) {
          var cur = r.data, parsed = parseIssueBody(cur.body);
          if (!parsed) return {};
          return fetchReplies(cur).then(function (replies) {
            clearCaches(dId);
            if (!replies.length) {
              return closeDeletedIssue(dId, cur, parsed).then(function () { return {}; });
            }
            return gh('PATCH', '/repos/' + owner + '/' + repoName + '/issues/' + dId, {
              body: formatIssueBody('[deleted]', {
                url: parsed.meta.url, context: parsed.meta.context, anchor: parsed.meta.anchor, root_deleted: true,
              }),
            }).then(function (uRes) {
              return { thread: shapeThread(uRes.data, parseIssueBody(uRes.data.body), replies) };
            });
          });
        });
      }
      var knownIssue = commentToIssue[String(dId)];
      var findIssue = knownIssue
        ? Promise.resolve(knownIssue)
        : gh('GET', '/repos/' + owner + '/' + repoName + '/issues/comments/' + dId).then(function (r) { return issueNumberFromUrl(r.data && r.data.issue_url); });
      return findIssue.then(function (issueNum) {
        return gh('DELETE', '/repos/' + owner + '/' + repoName + '/issues/comments/' + dId).then(function () {
          clearCaches(issueNum);
          if (!issueNum) return {};
          return getThread(issueNum).then(function (thread) {
            if (thread) return { thread: thread };
            return gh('GET', '/repos/' + owner + '/' + repoName + '/issues/' + issueNum).then(function (r) {
              var parsed = parseIssueBody(r.data.body);
              return parsed ? closeDeletedIssue(issueNum, r.data, parsed).then(function () { return {}; }) : {};
            });
          });
        });
      });
    }

    var err = new Error('unsupported route: ' + method + ' ' + path);
    err.status = 404;
    return Promise.reject(err);
  }

  /* ---------- Sign-in UI (rendered inside overlay Shadow DOM) ---------- */
  function startOAuth() {
    var arr = new Uint8Array(16);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(arr);
    else for (var i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
    var state = Array.prototype.map.call(arr, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    try { sessionStorage.setItem('peanut-gallery:gh-oauth-state', state); } catch (e) {}
    var redirectUri = location.origin + location.pathname;
    var url = 'https://github.com/login/oauth/authorize'
      + '?client_id=' + encodeURIComponent(cfg.clientId)
      + '&redirect_uri=' + encodeURIComponent(redirectUri)
      + '&scope=' + encodeURIComponent(cfg.scope || 'public_repo')
      + '&state=' + encodeURIComponent(state);
    location.href = url;
  }

  function openSignin(ui) {
    var h = ui.h;
    var tokenUrl = 'https://github.com/settings/personal-access-tokens/new?name=peanut-gallery&description=' + encodeURIComponent('Comments for ' + cfg.repo);
    var children = [ui.header('Sign in with GitHub')];

    if (cfg.clientId && cfg.authUrl) {
      children.push(
        h('div', { class: 'pad' },
          h('p', { class: 'note', text: 'Comments are saved as issues in ' + cfg.repo + '.' }),
          h('div', { class: 'row', style: 'margin-top:8px' },
            h('button', { class: 'go', type: 'button', style: 'width:100%', onclick: startOAuth, text: 'Continue with GitHub' })))
      );
      children.push(h('div', { class: 'pad' }, h('p', { class: 'note', text: 'Or paste a GitHub token with Issues: Read and write access:' })));
    } else {
      children.push(
        h('div', { class: 'pad' },
          h('p', { class: 'note' },
            'Comments are saved as GitHub Issues in ',
            h('strong', { text: cfg.repo }),
            '. ',
            h('a', { href: tokenUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Create a fine-grained token ↗'),
            ' for this repo with Issues: Read and write, then paste it below.'))
      );
    }

    var f = ui.form('github_pat_...', 'Sign in', function (v) {
      return verifyToken(v).then(function (user) {
        currentUser = user;
        clearCaches();
        return ui.finishSignin(v, user);
      });
    }, {
      input: { type: 'password', autocomplete: 'off', name: 'token', spellcheck: 'false' },
      errors: function (err) {
        if (err && err.code === 'not_allowed') return 'Your GitHub account is not on the allowlist for this page.';
        if (err && err.code === 'no_repo') return 'This token cannot access ' + cfg.repo + '.';
        if (err && (err.code === 'bad_token' || err.status === 401)) return 'Invalid GitHub token.';
        return null;
      },
    });
    children.push(f.form);
    ui.showPop({ kind: 'signin' }, children);
    f.input.focus();
  }

  function signOut() {
    currentUser = null;
    clearCaches();
    return Promise.resolve();
  }

  function afterSignOut() {
    currentUser = anonymousUser();
    return currentUser;
  }

  P.transport = {
    api: api,
    openSignin: openSignin,
    signOut: signOut,
    afterSignOut: afterSignOut,
  };
})();
