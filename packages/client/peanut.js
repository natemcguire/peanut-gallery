/* peanut-gallery stub. Loads the full overlay only when it is needed:
   - /api/me says this browser is signed in (skipped with data-lazy="key"), or
   - data-github="owner/repo" has a saved GitHub token or data-github-public="true", or
   - someone presses C, or the URL has ?peanut.
   Public visitors cost one small request at most, zero with data-lazy="key" or private data-github. */
(function () {
  if (window.peanut && window.peanut.base) return;
  var me = document.currentScript, base = new URL('.', me ? me.src : location.href).href;
  var P = window.peanut = window.peanut || {};
  var key = 'peanut-gallery:' + base, loading = false;
  var attr = function (n) { return me && me.getAttribute(n); };
  var ghRepo = attr('data-github') || (P.github && P.github.repo) || null;
  if (ghRepo) {
    var ghLabel = me && me.hasAttribute('data-github-label') ? attr('data-github-label') : (P.github && P.github.label != null ? P.github.label : 'peanut-gallery');
    var ghAllow = attr('data-github-allow') ? attr('data-github-allow').split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean) : (P.github && P.github.allow) || [];
    P.github = {
      repo: ghRepo.trim(),
      label: ghLabel,
      allow: ghAllow,
      api: (attr('data-github-api') || (P.github && P.github.api) || 'https://api.github.com').replace(/\/+$/, ''),
      publicRead: attr('data-github-public') === 'true' || !!(P.github && P.github.publicRead),
      clientId: attr('data-github-client-id') || (P.github && P.github.clientId) || null,
      authUrl: attr('data-github-auth-url') || (P.github && P.github.authUrl) || null,
      scope: attr('data-github-scope') || (P.github && P.github.scope) || 'public_repo',
    };
    key = 'peanut-gallery:gh:' + P.github.repo;
  }
  P.base = base; P.tokenKey = key; P.context = P.context || null;
  // 'comment' (default): a signed-in commenter can click anything to comment on it. 'off': they press C first.
  P.mode = attr('data-mode') || P.mode || 'comment';
  P.setContext = function (ctx) { P.context = ctx || null; if (P.overlay) P.overlay.setContext(P.context); };
  P.open = function () { load(true); };
  function append(src, next) {
    var s = document.createElement('script'); s.src = src; s.async = true;
    if (next) s.onload = next;
    s.onerror = function () { loading = false; };
    document.head.appendChild(s);
  }
  function load(open) {
    if (P.overlay) { if (open) P.overlay.open(); return; }
    if (open) P.openOnLoad = true;
    if (loading) return; loading = true;
    if (P.github && !P.transport) append(base + 'peanut-github.js', function () { append(base + 'peanut-overlay.js'); });
    else append(base + 'peanut-overlay.js');
  }
  addEventListener('keydown', function (e) {
    if (P.overlay || e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== 'c') return;
    var t = e.composedPath ? e.composedPath()[0] : e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    load(true);
  });
  if (P.github && location.search) {
    try {
      var sp = new URLSearchParams(location.search);
      var code = sp.get('code'), st = sp.get('state'), expected = sessionStorage.getItem('peanut-gallery:gh-oauth-state');
      if (code && st && expected && st === expected) {
        sessionStorage.removeItem('peanut-gallery:gh-oauth-state');
        P.github.oauthCode = code;
        sp.delete('code'); sp.delete('state');
        var qs = sp.toString();
        history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
        return load(true);
      }
    } catch (e) {}
  }
  if (/[?&]peanut(=|&|$)/.test(location.search)) return load(true);
  if (attr('data-lazy') === 'key') return;
  var token = null; try { token = localStorage.getItem(key); } catch (e) {}
  if (P.github) { if (token || P.github.publicRead) load(false); return; }
  fetch(base + 'api/me', { credentials: 'include', headers: token ? { Authorization: 'Bearer ' + token } : {} })
    .then(function (r) { return r.json(); })
    .then(function (d) { if (d && d.user) { P.user = d.user; load(false); } })
    .catch(function () {});
})();
