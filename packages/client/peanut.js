/* peanut-gallery stub. Loads the full overlay only when it is needed:
   - /api/me says this browser is signed in (skipped with data-lazy="key"), or
   - someone presses C, or the URL has ?peanut.
   Public visitors cost one small request at most, zero with data-lazy="key". */
(function () {
  if (window.peanut && window.peanut.base) return;
  var me = document.currentScript, base = new URL('.', me ? me.src : location.href).href;
  var P = window.peanut = window.peanut || {};
  var key = 'peanut-gallery:' + base, loading = false;
  P.base = base; P.tokenKey = key; P.context = P.context || null;
  P.setContext = function (ctx) { P.context = ctx || null; if (P.overlay) P.overlay.setContext(P.context); };
  P.open = function () { load(true); };
  function load(open) {
    if (P.overlay) { if (open) P.overlay.open(); return; }
    if (open) P.openOnLoad = true;
    if (loading) return; loading = true;
    var s = document.createElement('script'); s.src = base + 'peanut-overlay.js'; s.async = true;
    document.head.appendChild(s);
  }
  addEventListener('keydown', function (e) {
    if (P.overlay || e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== 'c') return;
    var t = e.composedPath ? e.composedPath()[0] : e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    load(true);
  });
  if (/[?&]peanut(=|&|$)/.test(location.search)) return load(true);
  if (me && me.getAttribute('data-lazy') === 'key') return;
  var token = null; try { token = localStorage.getItem(key); } catch (e) {}
  fetch(base + 'api/me', { credentials: 'include', headers: token ? { Authorization: 'Bearer ' + token } : {} })
    .then(function (r) { return r.json(); })
    .then(function (d) { if (d && d.user) { P.user = d.user; load(false); } })
    .catch(function () {});
})();
