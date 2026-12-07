/* peanut-gallery overlay. Loaded by peanut.js. Vanilla JS, no dependencies, no build step.
   Everything visible lives in one Shadow DOM so host CSS cannot break it and it cannot break the host.
   Comment mode is on as soon as a commenter is signed in (data-mode="off" on the script tag turns that off):
   click anything on the page to comment on it, the way Figma does; links, buttons and fields keep working.
   C toggles the mode (or comments on the selected text). Esc: close. Threads poll every 30s while visible. */
(function () {
  'use strict';
  var P = window.peanut;
  if (!P || P.overlay) return;
  var base = P.base, KEY = P.tokenKey, T = P.transport || null;

  /* ---------- state ---------- */
  var me = P.user || null, threads = [], ctx = P.context || null;
  var mode = false, showResolved = false, panelOpen = false, pop = null, pendingRange = null, project = '', wantMode = false;
  var token = { get: function () { try { return localStorage.getItem(KEY); } catch (e) { return null; } },
    set: function (v) { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch (e) {} } };

  /* ---------- helpers ---------- */
  function h(tag, attrs) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      var v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v;
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v);
    }
    for (var i = 2; i < arguments.length; i++) { var c = arguments[i]; if (c != null && c !== false) e.append(c); }
    return e;
  }
  function ago(t) {
    var s = (Date.now() - t) / 1000;
    if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  function initial(email) { return String(email || '?').charAt(0).toUpperCase(); }
  function hue(s) { var x = 0; for (var i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) % 360; return x; }
  function avatar(email) { var a = h('span', { class: 'av', text: initial(email) }); a.style.background = 'hsl(' + hue(email || '') + ' 55% 42%)'; return a; }
  var canPost = function () { return me && (me.role === 'commenter' || me.role === 'owner'); };
  var autoMode = function () { return canPost() && P.mode !== 'off'; };
  // Things a click should still operate in comment mode. Everything else is something to comment on.
  var INTERACTIVE = 'a[href],button,input,select,textarea,label,summary,option,video[controls],audio[controls],[contenteditable=""],[contenteditable="true"],[role="button"],[role="link"],[role="tab"],[role="checkbox"],[role="radio"],[role="switch"],[role="menuitem"],[role="option"],[role="slider"],[role="textbox"]';
  function interactive(el) { return !!(el && el.nodeType === 1 && el.closest && el.closest(INTERACTIVE)); }
  var pageUrl = function () { return location.pathname; };
  var round = function (n) { return Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000; };

  function api(method, path, data) {
    if (T && T.api) {
      return Promise.resolve().then(function () { return T.api(method, path, data); }).catch(function (e) {
        if (e && e.status === 401 && path.indexOf('api/auth/') !== 0) signedOut();
        throw e;
      });
    }
    var headers = {}, t = token.get();
    if (t) headers.Authorization = 'Bearer ' + t;
    if (method !== 'GET') headers['Content-Type'] = 'application/json';
    return fetch(base + path, { method: method, headers: headers, credentials: 'include', body: method === 'GET' ? undefined : JSON.stringify(data || {}) })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) {
          if (r.status === 401 && path.indexOf('api/auth/') !== 0) signedOut();
          if (!r.ok) { var e = new Error(d.error || 'HTTP ' + r.status); e.status = r.status; e.data = d; throw e; }
          return d;
        });
      });
  }

  /* ---------- shadow DOM ---------- */
  var host = document.createElement('peanut-gallery');
  host.setAttribute('style', 'all:initial;position:absolute;top:0;left:0;width:0;height:0;z-index:2147483000;');
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' + [
    ':host{all:initial}',
    '*{box-sizing:border-box;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
    'button{font:inherit;cursor:pointer}',
    '.layer{position:absolute;top:0;left:0;width:0;height:0}',
    '.hl{position:absolute;background:rgba(255,196,0,.32);border-bottom:2px solid rgba(214,150,0,.9);pointer-events:none;border-radius:2px}',
    '.hl.res{background:rgba(120,120,120,.15);border-bottom-color:rgba(120,120,120,.5)}.hl.on{background:rgba(255,170,0,.5)}',
    '.pin{position:absolute;transform:translate(-2px,calc(-100% + 2px));width:30px;height:30px;padding:0;border:2px solid #fff;border-radius:50% 50% 50% 4px;background:#1d1d1f;color:#fff;font:600 12px/26px ui-sans-serif,system-ui,sans-serif;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.35);transition:transform .1s}',
    '.pin:hover,.pin.on{transform:translate(-2px,calc(-100% + 2px)) scale(1.12);transform-origin:0 100%}.pin.on{background:#e8590c}',
    '.pin.res{background:#8e8e93}.pin.draft{background:#e8590c;animation:drop .16s ease-out}@keyframes drop{from{opacity:0;transform:translate(-2px,-120%)}}',
    '.hover{position:fixed;display:none;pointer-events:none;outline:2px dashed #e8590c;outline-offset:2px;border-radius:3px}',
    '.bar{position:fixed;right:16px;bottom:16px;display:flex;gap:4px;align-items:center;background:#1d1d1f;color:#fff;border-radius:999px;padding:4px;box-shadow:0 6px 24px rgba(0,0,0,.3);font-size:13px;max-width:calc(100vw - 32px)}',
    '.bar button{background:none;border:0;color:#fff;padding:7px 12px;border-radius:999px;white-space:nowrap;font-size:13px}.bar button:hover{background:#ffffff1f}.bar button.on{background:#e8590c}',
    '.bar kbd{font:11px ui-monospace,monospace;opacity:.65;margin-left:6px}.bar .n{background:#e8590c;border-radius:9px;padding:0 6px;margin-left:6px;font-size:11px}.bar .n:empty{display:none}',
    '.bar .who{opacity:.7;padding:0 6px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.panel{position:fixed;top:0;right:0;bottom:0;width:min(360px,100vw);background:#fff;color:#1d1d1f;border-left:1px solid #0000001f;box-shadow:-8px 0 30px rgba(0,0,0,.08);display:none;flex-direction:column;font-size:14px}',
    '.panel.open{display:flex}',
    '.ph{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid #0000001a}.ph b{font-size:15px;margin-right:auto}',
    '.ph label{font-size:13px;color:#555;display:flex;gap:5px;align-items:center;cursor:pointer}',
    '.x{background:none;border:0;color:#666;font-size:16px;padding:2px 8px;border-radius:6px}.x:hover{background:#0000000d}',
    '.tip{margin:0;padding:10px 16px;font-size:12.5px;color:#666;background:#f6f5f2;border-bottom:1px solid #0000001a;line-height:1.4}',
    '.list{flex:1;overflow:auto;padding-bottom:70px}',
    '.item{display:grid;grid-template-columns:24px 1fr;gap:3px 10px;padding:11px 16px;cursor:pointer;border-left:3px solid transparent}.item:hover,.item.on{background:#f6f5f2}.item.on{border-left-color:#e8590c}',
    '.item .num{grid-row:span 3;width:22px;height:22px;border-radius:50% 50% 50% 3px;background:#1d1d1f;color:#fff;font-size:11px;font-weight:600;display:grid;place-items:center}.item.res .num{background:#8e8e93}',
    '.meta{font-size:12px;color:#666;display:flex;gap:6px;align-items:baseline;flex-wrap:wrap}.meta b{color:#1d1d1f;font-weight:600;font-size:13px}',
    '.item p{margin:0;font-size:13.5px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}',
    '.item small{font-size:12px;color:#777}.lost{color:#b42318;font-weight:600}.quote{color:#7a5a00;background:#fff4cc;border-radius:3px;padding:0 3px}',
    '.empty{padding:28px 16px;color:#666;line-height:1.5;margin:0}',
    '.pop{position:fixed;width:min(340px,calc(100vw - 16px));max-height:70vh;display:flex;flex-direction:column;background:#fff;color:#1d1d1f;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.25),0 0 0 1px #0000001a;font-size:14px;overflow:hidden}',
    '.pop-h{display:flex;align-items:center;gap:4px;padding:8px 8px 8px 14px;border-bottom:1px solid #0000001a;font-size:12px;color:#666}.pop-h span{margin-right:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.pop-h .act{background:none;border:0;color:#444;padding:4px 8px;border-radius:6px;font-size:12.5px;text-decoration:none}.pop-h .act:hover{background:#0000000d}.pop-h .act.done{color:#1a7f37}',
    '.msgs{overflow:auto}.msg{display:grid;grid-template-columns:26px 1fr;gap:2px 10px;padding:10px 14px}',
    '.msg p{grid-column:2;margin:0;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere}.msg .meta button{background:none;border:0;padding:0;color:#888;font-size:12px}.msg .meta button:hover{color:#b42318}.msg .meta .sp{margin-left:auto}',
    '.av{width:26px;height:26px;border-radius:50%;display:inline-grid;place-items:center;color:#fff;font-size:11px;font-weight:600}',
    'form{display:flex;flex-direction:column;gap:8px;padding:10px 14px 12px;border-top:1px solid #0000001a;margin:0}',
    '.pop>form:first-child,.pop-h+form{border-top:0}',
    'textarea,input{font:14px/1.4 ui-sans-serif,system-ui,sans-serif;color:#1d1d1f;background:#fff;border:1px solid #00000033;border-radius:8px;padding:8px 10px;width:100%}textarea{resize:vertical;min-height:62px}',
    'textarea:focus,input:focus{outline:none;border-color:#1d1d1f}',
    '.row{display:flex;align-items:center;gap:8px}.row small{margin-right:auto;font-size:12px;color:#888}.row small.err{color:#b42318}',
    '.go{background:#1d1d1f;color:#fff;border:0;border-radius:8px;padding:7px 14px;font-weight:600;font-size:13px}.go:disabled{opacity:.5;cursor:default}',
    '.pad{padding:12px 14px 0}.pad.end{padding:0 14px 12px}.pad+form{border-top:0}.note a{color:#1d1d1f}\n.note{margin:0;font-size:13px;color:#555;line-height:1.45}',
    '.selbtn{position:fixed;display:none;background:#1d1d1f;color:#fff;border:0;border-radius:8px;padding:6px 10px;font-size:12.5px;box-shadow:0 4px 14px rgba(0,0,0,.3)}',
    '.toast{position:fixed;left:50%;bottom:72px;transform:translateX(-50%);background:#b42318;color:#fff;padding:8px 14px;border-radius:8px;font-size:13px;display:none}',
    '@media (max-width:640px){.panel{top:auto;height:45vh;width:100vw;border-left:0;border-top:1px solid #0000001f}.pop{left:8px!important;right:8px;top:8px!important;width:auto}.bar .who{display:none}}',
    '@media print{.layer,.bar,.panel,.pop,.selbtn{display:none!important}}',
  ].join('\n') + '</style>';
  var wrap = h('div', { class: 'wrap' });
  var layer = h('div', { class: 'layer' });
  var hover = h('div', { class: 'hover' });
  var bar = h('div', { class: 'bar', role: 'toolbar', 'aria-label': 'peanut-gallery' });
  var panel = h('aside', { class: 'panel', 'aria-label': 'Comment threads' });
  var popEl = h('div', { class: 'pop', role: 'dialog' }); popEl.style.display = 'none';
  var selbtn = h('button', { class: 'selbtn', text: 'Comment' });
  var toastEl = h('div', { class: 'toast', role: 'status' });
  wrap.append(hover, layer, panel, bar, popEl, selbtn, toastEl);
  root.append(wrap);
  document.documentElement.appendChild(host);

  function toast(msg) { toastEl.textContent = msg; toastEl.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(function () { toastEl.style.display = 'none'; }, 4000); }

  /* =====================================================================
     Anchoring (SPEC §7). Resolution order: data-peanut-id -> element id ->
     text quote (W3C TextQuoteSelector) -> CSS selector -> "anchor lost".
     ===================================================================== */
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, TEXTAREA: 1, INPUT: 1, SELECT: 1, IFRAME: 1, OBJECT: 1 };
  function isSpace(c) { return c <= 32 || c === 160; }

  // Page text with whitespace collapsed, plus a map from each character back to (text node, offset).
  function buildIndex() {
    var nodes = [], starts = [], mapN = [], mapO = [], out = [], lastSpace = true;
    var w = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) { return n.nodeType === 1 ? (SKIP[n.tagName] || n === host ? 2 : 3) : 1; },
    });
    for (var n; (n = w.nextNode());) {
      var s = n.data, ni = nodes.push(n) - 1;
      starts[ni] = out.length;
      for (var i = 0; i < s.length; i++) {
        var c = s.charCodeAt(i);
        if (isSpace(c)) { if (lastSpace) continue; out.push(' '); lastSpace = true; } else { out.push(s[i]); lastSpace = false; }
        mapN.push(ni); mapO.push(i);
      }
    }
    return { text: out.join(''), nodes: nodes, starts: starts, mapN: mapN, mapO: mapO };
  }
  function rangeToPos(idx, range) {
    var s = -1, e = -1;
    for (var ni = 0; ni < idx.nodes.length; ni++) {
      var n = idx.nodes[ni];
      if (!range.intersectsNode(n)) { if (s >= 0) break; continue; }
      var from = n === range.startContainer ? range.startOffset : 0;
      var to = n === range.endContainer ? range.endOffset : n.data.length;
      for (var k = idx.starts[ni]; k < idx.mapN.length && idx.mapN[k] === ni; k++) {
        var o = idx.mapO[k];
        if (o >= from && o < to) { if (s < 0) s = k; e = k + 1; }
      }
    }
    if (s < 0) return null;
    while (s < e && idx.text[s] === ' ') s++;
    while (e > s && idx.text[e - 1] === ' ') e--;
    return s < e ? [s, e] : null;
  }
  function posToRange(idx, s, e) {
    var r = document.createRange();
    r.setStart(idx.nodes[idx.mapN[s]], idx.mapO[s]);
    r.setEnd(idx.nodes[idx.mapN[e - 1]], idx.mapO[e - 1] + 1);
    return r;
  }
  function quoteAt(idx, s, e) {
    return { exact: idx.text.slice(s, e), prefix: idx.text.slice(Math.max(0, s - 32), s), suffix: idx.text.slice(e, e + 32) };
  }
  function commonTail(a, b) { var n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n; }
  function commonHead(a, b) { var n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n; }
  // Best occurrence of quote.exact, scored by how much of prefix/suffix still matches.
  function findQuote(idx, q, within) {
    if (!q || !q.exact) return null;
    var hits = [], L = q.exact.length, pre = q.prefix || '', suf = q.suffix || '';
    for (var i = idx.text.indexOf(q.exact); i >= 0 && hits.length < 500; i = idx.text.indexOf(q.exact, i + 1)) {
      var score = commonTail(pre, idx.text.slice(Math.max(0, i - pre.length), i)) + commonHead(suf, idx.text.slice(i + L, i + L + suf.length));
      // A short quote with no surrounding context left is probably someone else's words: skip it.
      if (L < 32 && (pre || suf) && score < Math.min(6, Math.max(pre.length, suf.length))) continue;
      if (within && within.contains(idx.nodes[idx.mapN[i]])) score += 1000;
      hits.push({ s: i, e: i + L, score: score });
    }
    if (!hits.length) return null;
    hits.sort(function (a, b) { return b.score - a.score || a.s - b.s; });
    hits[0].ambiguous = hits.length > 1 && hits[1].score === hits[0].score;
    return hits[0];
  }
  function qs(sel) { try { var e = document.querySelector(sel); return e && e !== host ? e : null; } catch (x) { return null; } }
  function byId(id) {
    var e = qs('[data-peanut-id="' + CSS.escape(id) + '"]');
    return e ? { el: e, how: 'peanut-id' } : (e = document.getElementById(id)) ? { el: e, how: 'id' } : null;
  }
  function selectorFor(el) {
    var parts = [];
    for (var e = el; e && e.nodeType === 1 && e !== document.documentElement; e = e.parentElement) {
      if (e.id) { parts.unshift('#' + CSS.escape(e.id)); break; }
      if (e === document.body) { parts.unshift('body'); break; }
      var i = 1;
      for (var s = e.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === e.tagName) i++;
      parts.unshift(e.tagName.toLowerCase() + ':nth-of-type(' + i + ')');
    }
    return parts.join(' > ');
  }
  // The element a comment hangs on: nearest data-peanut-id (any depth), else nearest id within 4 levels, else the target.
  function anchorElement(target) {
    var marked = target.closest('[data-peanut-id]');
    if (marked) return { el: marked, id: marked.getAttribute('data-peanut-id') };
    for (var e = target, i = 0; e && i < 5 && e !== document.body; e = e.parentElement, i++) if (e.id) return { el: e, id: e.id };
    return { el: target, id: null };
  }
  function anchorForPoint(target, clientX, clientY) {
    var a = anchorElement(target), r = a.el.getBoundingClientRect();
    var anchor = { kind: 'pin', selector: selectorFor(a.el), x: round((clientX - r.left) / (r.width || 1)), y: round((clientY - r.top) / (r.height || 1)) };
    if (a.id) anchor.id = a.id;
    var len = (a.el.textContent || '').trim().length;
    if (!a.id && len >= 2 && len <= 200) {
      var idx = buildIndex(), range = document.createRange();
      range.selectNodeContents(a.el);
      var p = rangeToPos(idx, range);
      if (p) anchor.quote = quoteAt(idx, p[0], p[1]);
    }
    anchor.viewport = { w: innerWidth, h: innerHeight };
    return anchor;
  }
  function anchorForRange(range) {
    var idx = buildIndex(), p = rangeToPos(idx, range);
    if (!p) return null;
    if (p[1] - p[0] > 2000) p[1] = p[0] + 2000;
    var node = range.commonAncestorContainer, el = node.nodeType === 1 ? node : node.parentElement;
    var a = anchorElement(el), r = a.el.getBoundingClientRect(), rects = range.getClientRects(), last = rects[rects.length - 1] || r;
    var anchor = { kind: 'text', selector: selectorFor(a.el), quote: quoteAt(idx, p[0], p[1]),
      x: round((last.right - r.left) / (r.width || 1)), y: round((last.top - r.top) / (r.height || 1)), viewport: { w: innerWidth, h: innerHeight } };
    if (a.id) anchor.id = a.id;
    return anchor;
  }
  // Returns { status: 'id'|'quote'|'selector'|'lost', el?, range?, approx? }
  function resolveAnchor(a, getIdx) {
    a = a || {};
    var found = a.id ? byId(a.id) : null, el = found && found.el, hit, r;
    if (a.kind === 'text' && a.quote) {
      var container = el || (a.selector && qs(a.selector));
      hit = findQuote(getIdx(), a.quote, container);
      if (hit) { r = posToRange(getIdx(), hit.s, hit.e); return { status: 'quote', range: r, el: container }; }
      if (el) return { status: 'id', el: el, approx: true };
    } else {
      if (el) return { status: 'id', el: el };
      if (a.quote) {
        hit = findQuote(getIdx(), a.quote, null);
        if (hit && !hit.ambiguous) {
          r = posToRange(getIdx(), hit.s, hit.e);
          var n = r.commonAncestorContainer;
          return { status: 'quote', el: n.nodeType === 1 ? n : n.parentElement };
        }
      }
    }
    var s = a.selector && qs(a.selector);
    if (s) return { status: 'selector', el: s, approx: a.kind === 'text' };
    return { status: 'lost' };
  }
  function visible(el) {
    if (!el.getClientRects().length) return false;
    if (el.checkVisibility) return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    return true;
  }
  // Document coordinates for a thread's pin, or null if the anchor is lost or not on screen.
  function pinPoint(a, res) {
    if (res.range) {
      var rects = res.range.getClientRects(), last = null;
      for (var i = rects.length - 1; i >= 0; i--) if (rects[i].width || rects[i].height) { last = rects[i]; break; }
      var probe = res.range.startContainer.parentElement;
      if (!last || (probe && !visible(probe))) return null;
      return { x: last.right + scrollX, y: last.top + scrollY, rects: rects };
    }
    if (!res.el || !visible(res.el)) return null;
    var r = res.el.getBoundingClientRect();
    return { x: r.left + (a.x == null ? 0 : a.x) * r.width + scrollX, y: r.top + (a.y == null ? 0 : a.y) * r.height + scrollY };
  }

  /* ---------- data ---------- */
  function load() {
    if (!me) return Promise.resolve();
    var q = 'api/threads?url=' + encodeURIComponent(pageUrl()) + '&context=' + encodeURIComponent(ctx ? JSON.stringify(ctx) : '');
    return api('GET', q).then(function (d) {
      threads = d.threads || []; me = d.user || me;
      if (pop && pop.kind === 'thread' && !threadById(pop.id)) closePop(); else render();
    }).catch(function (e) { if (e.status !== 401) console.warn('peanut-gallery:', e.message); });
  }
  function threadById(id) { for (var i = 0; i < threads.length; i++) if (threads[i].id === id) return threads[i]; return null; }
  function upsert(t) { if (!t) return; var i = threads.findIndex(function (x) { return x.id === t.id; }); if (i < 0) threads.push(t); else threads[i] = t; }
  function signedOut() { me = null; threads = []; token.set(null); setMode(false); render(); }

  /* ---------- rendering ---------- */
  var resolutions = {};
  function shown() { return threads.filter(function (t) { return showResolved || !t.resolved || (pop && pop.id === t.id); }); }
  function render() { renderBar(); renderPins(); renderPanel(); placePop(); }

  function renderBar() {
    bar.textContent = '';
    var open = threads.filter(function (t) { return !t.resolved; }).length;
    if (!me) { bar.append(h('button', { class: 'signin', onclick: openSignin }, 'Sign in to comment')); return; }
    if (me.anonymous) {
      bar.append(h('button', { class: 'threads' + (panelOpen ? ' on' : ''), onclick: function () { panelOpen = !panelOpen; render(); } }, 'Threads', h('span', { class: 'n', text: open ? String(open) : '' })));
      bar.append(h('button', { class: 'signin', onclick: openSignin }, 'Sign in to comment'));
      return;
    }
    if (canPost()) bar.append(h('button', { class: 'cmt' + (mode ? ' on' : ''), title: mode ? 'Click anything to comment on it. C turns this off.' : 'Comment mode (C)', onclick: function () { setMode(!mode); } }, 'Comment', h('kbd', { text: 'C' })));
    bar.append(h('button', { class: 'threads' + (panelOpen ? ' on' : ''), onclick: function () { panelOpen = !panelOpen; render(); } }, 'Threads', h('span', { class: 'n', text: open ? String(open) : '' })));
    bar.append(h('span', { class: 'who', title: me.email + ' (' + me.role + ')', text: me.email }));
    bar.append(h('button', { class: 'signout', onclick: signOut }, 'Sign out'));
  }

  function renderPins() {
    layer.textContent = '';
    resolutions = {};
    var idx = null, getIdx = function () { return idx || (idx = buildIndex()); };
    threads.forEach(function (t, i) {
      var res = resolveAnchor(t.anchor, getIdx);
      resolutions[t.id] = res;
      if (t.resolved && !showResolved && !(pop && pop.id === t.id)) return;
      var pt = pinPoint(t.anchor || {}, res);
      res.onScreen = !!pt;
      if (!pt) return;
      var on = pop && pop.id === t.id;
      if (pt.rects) for (var k = 0; k < pt.rects.length; k++) {
        var rc = pt.rects[k]; if (!rc.width) continue;
        var hl = h('div', { class: 'hl' + (t.resolved ? ' res' : '') + (on ? ' on' : '') });
        hl.style.cssText = 'left:' + (rc.left + scrollX) + 'px;top:' + (rc.top + scrollY) + 'px;width:' + rc.width + 'px;height:' + rc.height + 'px';
        layer.append(hl);
      }
      var pin = h('button', { class: 'pin' + (t.resolved ? ' res' : '') + (on ? ' on' : ''), 'data-id': t.id, title: t.comments[0].author_email + ': ' + t.comments[0].body.slice(0, 80), text: String(i + 1),
        onclick: function (e) { e.stopPropagation(); on ? closePop() : openThread(t.id); } });
      pin.style.left = pt.x + 'px'; pin.style.top = pt.y + 'px';
      layer.append(pin);
    });
    if (pop && pop.kind === 'new') {
      if (pop.range) {
        var rs = pop.range.getClientRects();
        for (var j = 0; j < rs.length; j++) { var hl2 = h('div', { class: 'hl on' }); hl2.style.cssText = 'left:' + (rs[j].left + scrollX) + 'px;top:' + (rs[j].top + scrollY) + 'px;width:' + rs[j].width + 'px;height:' + rs[j].height + 'px'; layer.append(hl2); }
      }
      var d = h('div', { class: 'pin draft on', text: '+' });
      d.style.left = pop.x + 'px'; d.style.top = pop.y + 'px';
      layer.append(d);
    }
  }

  function renderPanel() {
    panel.classList.toggle('open', panelOpen);
    if (!panelOpen) return;
    panel.textContent = '';
    var cb = h('input', { type: 'checkbox', class: 'showres', checked: showResolved, onchange: function (e) { showResolved = e.target.checked; render(); } });
    panel.append(h('div', { class: 'ph' }, h('b', { text: 'Comments' }), h('label', null, cb, 'Resolved'), h('button', { class: 'x', 'aria-label': 'Close', text: '✕', onclick: function () { panelOpen = false; render(); } })));
    panel.append(h('p', { class: 'tip', text: canPost() ? (mode ? 'Click anything on the page to comment on it. Select text to comment on the words. Links and buttons still work; C turns commenting off.' : 'Press C, then click anything to comment. Select text and press C to comment on it.') : (me && me.anonymous ? 'Sign in to post comments or replies.' : 'You can read comments on this page. Ask an owner for commenter access to post.') }));
    var list = h('div', { class: 'list' });
    panel.append(list);
    var items = threads.map(function (t, i) { return [t, i]; }).filter(function (x) { return showResolved || !x[0].resolved; });
    if (!items.length) { list.append(h('p', { class: 'empty', text: threads.length ? 'No open threads. Tick Resolved to see closed ones.' : 'No comments on this page yet.' })); return; }
    items.forEach(function (x) {
      var t = x[0], first = t.comments[0], n = t.comments.length - 1, res = resolutions[t.id] || {};
      var notes = [];
      if (n) notes.push(n + (n > 1 ? ' replies' : ' reply'));
      if (t.resolved) notes.push('Resolved');
      var small = h('small', null, notes.join(' · '));
      if (res.status === 'lost') small.append(notes.length ? ' · ' : '', h('span', { class: 'lost', text: 'anchor lost' }));
      else if (res.approx) small.append(notes.length ? ' · ' : '', 'text changed');
      else if (!res.onScreen && !t.resolved) small.append(notes.length ? ' · ' : '', 'not visible');
      var body = h('p');
      if (t.anchor && t.anchor.kind === 'text' && t.anchor.quote) body.append(h('span', { class: 'quote', text: '“' + t.anchor.quote.exact.slice(0, 60) + (t.anchor.quote.exact.length > 60 ? '…' : '') + '”' }), ' ');
      body.append(first.body);
      list.append(h('div', { class: 'item' + (t.resolved ? ' res' : '') + (pop && pop.id === t.id ? ' on' : ''), 'data-id': t.id, onclick: function () { focusThread(t.id); } },
        h('span', { class: 'num', text: String(x[1] + 1) }), h('div', { class: 'meta' }, h('b', { text: first.author_name }), ago(first.created_at)), body, small));
    });
  }

  /* ---------- popover ---------- */
  function closePop() { pop = null; popEl.style.display = 'none'; popEl.textContent = ''; render(); }
  function showPop(state, children) {
    pop = state; popEl.textContent = ''; popEl.style.display = 'flex';
    children.forEach(function (c) { if (c) popEl.append(c); });
    render();
  }
  function placePop() {
    if (!pop) return;
    var w = popEl.offsetWidth, ph = popEl.offsetHeight, x, y;
    var pin = pop.kind === 'new' ? layer.querySelector('.draft') : pop.kind === 'thread' ? layer.querySelector('.pin[data-id="' + pop.id + '"]') : null;
    if (pin) { var r = pin.getBoundingClientRect(); x = r.right + 10; y = r.top - 6; if (x + w > innerWidth - 8) x = r.left - 10 - w; }
    else if (pop.kind === 'signin') { var b = bar.getBoundingClientRect(); x = b.right - w; y = b.top - ph - 10; }
    else { x = (panelOpen ? innerWidth - panel.offsetWidth : innerWidth) - w - 16; y = 80; }
    popEl.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
    popEl.style.top = Math.max(8, Math.min(y, innerHeight - ph - 8)) + 'px';
  }
  function header(title, extra) {
    var hd = h('div', { class: 'pop-h' }, h('span', { text: title }));
    (extra || []).forEach(function (e) { hd.append(e); });
    hd.append(h('button', { class: 'x', 'aria-label': 'Close', text: '✕', onclick: closePop }));
    return hd;
  }
  function form(placeholder, label, submit, opts) {
    opts = opts || {};
    var ta = h(opts.input ? 'input' : 'textarea', { placeholder: placeholder, 'aria-label': placeholder });
    if (opts.input) for (var k in opts.input) ta.setAttribute(k, opts.input[k]);
    if (opts.value) ta.value = opts.value;
    var hint = h('small', { text: opts.hint || (opts.input ? '' : '⌘/Ctrl + Enter to post') }), go = h('button', { class: 'go', type: 'submit', text: label });
    var f = h('form', null, ta, h('div', { class: 'row' }, hint, go));
    var send = function (e) {
      if (e) e.preventDefault();
      var v = ta.value.trim();
      if (!v || go.disabled) return;
      go.disabled = true; hint.className = ''; hint.textContent = 'Saving…';
      Promise.resolve(submit(v)).then(function () { go.disabled = false; }, function (err) {
        go.disabled = false; hint.className = 'err';
        hint.textContent = (opts.errors && opts.errors(err)) || (err.status === 403 ? 'You do not have permission to do that.' : 'Could not save. Try again.');
      });
    };
    f.addEventListener('submit', send);
    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || opts.input)) send(e);
      else if (e.key === 'Escape') { if (!ta.value.trim()) closePop(); else ta.blur(); }
    });
    return { form: f, input: ta };
  }

  function finishSignin(tok, user) {
    if (tok != null) token.set(tok);
    me = user; closePop();
    return load().then(function () { if ((wantMode && canPost()) || autoMode()) setMode(true); wantMode = false; });
  }

  function openSignin(step, email) {
    if (T && T.openSignin) return T.openSignin({ h: h, header: header, form: form, showPop: showPop, closePop: closePop, finishSignin: finishSignin });
    if (step === 'code') {
      var c = form('6-digit code', 'Sign in', function (v) {
        return api('POST', 'api/auth/verify', { email: email, code: v }).then(function (d) { return finishSignin(d.token, d.user); });
      }, { input: { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', name: 'code' }, errors: function (e) { return e.status === 400 ? 'That code is wrong or expired.' : null; } });
      showPop({ kind: 'signin' }, [header('Sign in'), h('div', { class: 'pad' }, h('p', { class: 'note', text: 'If ' + email + ' is on the invite list, a 6-digit code is on its way. It expires in 10 minutes.' })), c.form,
        h('div', { class: 'pad end' }, h('p', { class: 'note' }, h('a', { href: '#', onclick: function (e) { e.preventDefault(); openSignin(); } }, 'Use a different email')))]);
      c.input.focus();
      return;
    }
    var f = form('you@example.com', 'Send code', function (v) {
      return api('POST', 'api/auth/start', { email: v }).then(function () { openSignin('code', v.trim().toLowerCase()); });
    }, { input: { type: 'email', autocomplete: 'email', name: 'email' }, errors: function (e) { return e.status === 429 ? 'Too many codes requested. Try again later.' : e.status === 400 ? 'That does not look like an email.' : null; } });
    showPop({ kind: 'signin' }, [header('Sign in to comment'), h('div', { class: 'pad' }, h('p', { class: 'note', text: 'Enter your email. If it is on the invite list, we send you a one-time code. No password needed.' })), f.form]);
    f.input.focus();
  }

  function openNew(anchor, x, y, range) {
    var f = form(anchor.kind === 'text' ? 'Comment on the selected text' : 'Add a comment', 'Post', function (v) {
      return api('POST', 'api/threads', { url: pageUrl(), context: ctx, anchor: anchor, body: v }).then(function (d) { upsert(d.thread); openThread(d.thread.id); });
    });
    showPop({ kind: 'new', anchor: anchor, x: x, y: y, range: range }, [header(anchor.kind === 'text' ? 'New comment on text' : 'New comment'), f.form]);
    f.input.focus({ preventScroll: true });
  }

  function openThread(id) {
    var t = threadById(id);
    if (!t) return closePop();
    var num = threads.indexOf(t) + 1, res = resolutions[id] || {};
    var acts = [];
    if (t.issue_url) acts.push(h('a', { class: 'act gh', href: t.issue_url, target: '_blank', rel: 'noopener noreferrer', title: 'Open GitHub issue' }, 'GitHub ↗'));
    if (canPost()) acts.push(h('button', { class: 'act resolve' + (t.resolved ? ' done' : ''), title: t.resolved ? 'Reopen' : 'Mark resolved', text: t.resolved ? '✓ Resolved' : 'Resolve',
      onclick: function () { api('PATCH', 'api/threads/' + id, { resolved: !t.resolved }).then(function (d) { upsert(d.thread); if (d.thread.resolved && !showResolved) closePop(); else openThread(id); }, function () { toast('Could not update the thread.'); }); } }));
    var msgs = h('div', { class: 'msgs' });
    t.comments.forEach(function (c) {
      var mine = me && c.author_email === me.email, meta = h('div', { class: 'meta' }, h('b', { text: c.author_name }), ago(c.created_at) + (c.edited_at ? ' · edited' : ''), h('span', { class: 'sp' }));
      var p = h('p', { text: c.body });
      if (mine && canPost()) meta.append(h('button', { class: 'edit', text: 'Edit', onclick: function () {
        var ef = form('Edit comment', 'Save', function (v) { return api('PATCH', 'api/comments/' + c.id, { body: v }).then(function (d) { upsert(d.thread); openThread(id); }); }, { value: c.body, hint: 'Esc to cancel' });
        ef.form.style.cssText = 'grid-column:2;padding:4px 0 0;border:0'; p.replaceWith(ef.form); ef.input.focus();
      } }));
      if ((mine && canPost()) || (me && me.role === 'owner')) meta.append(h('button', { class: 'del', text: 'Delete', onclick: function () {
        if (!confirm(t.comments.length === 1 ? 'Delete this comment and its thread?' : 'Delete this comment?')) return;
        api('DELETE', 'api/comments/' + c.id).then(function (d) {
          if (d.thread) { upsert(d.thread); openThread(id); } else { threads = threads.filter(function (x) { return x.id !== id; }); closePop(); }
        }, function () { toast('Could not delete.'); });
      } }));
      msgs.append(h('div', { class: 'msg' }, avatar(c.author_email), meta, p));
    });
    var title = '#' + num + (res.status === 'lost' ? ' · anchor lost' : res.approx ? ' · text changed' : '');
    var reply = canPost() ? form('Reply', 'Reply', function (v) {
      return api('POST', 'api/threads/' + id + '/comments', { body: v }).then(function (d) { upsert(d.thread); openThread(id); });
    }) : null;
    showPop({ kind: 'thread', id: id }, [header(title, acts), msgs, reply && reply.form]);
    msgs.scrollTop = msgs.scrollHeight;
    if (reply) reply.input.focus({ preventScroll: true });
  }

  function focusThread(id) {
    var res = resolutions[id];
    if (res && res.el && res.status !== 'lost') {
      var target = res.range ? res.range.startContainer.parentElement : res.el;
      if (target && visible(target)) {
        var r = target.getBoundingClientRect();
        if (r.top < 0 || r.bottom > innerHeight) target.scrollIntoView({ block: 'center' });
      }
    }
    openThread(id);
  }

  /* ---------- comment mode ----------
     No click catcher: the page keeps its own clicks. A click on anything that is not a link, button or
     field becomes a comment on that element (capture phase, so the page never sees it); the rest go
     through untouched. The only thing set on the host document is the crosshair cursor while the mode is on. */
  var hostCursor = null;
  function setMode(on) {
    mode = !!on && canPost();
    wrap.classList.toggle('mode', mode);
    hover.style.display = 'none';
    var de = document.documentElement;
    if (mode && hostCursor === null) { hostCursor = de.style.cursor; de.style.cursor = 'crosshair'; }
    else if (!mode && hostCursor !== null) { de.style.cursor = hostCursor; hostCursor = null; }
    renderBar();
    if (panelOpen) renderPanel();
  }
  function elementAt(x, y) {
    var all = document.elementsFromPoint(x, y);
    for (var i = 0; i < all.length; i++) if (all[i] !== host && all[i] !== document.documentElement) return all[i];
    return document.body;
  }
  function ours(e) { var path = e.composedPath ? e.composedPath() : []; return path.indexOf(host) >= 0; }
  document.addEventListener('mousemove', function (e) {
    if (!mode) return;
    if (ours(e)) { hover.style.display = 'none'; return; }
    var el = elementAt(e.clientX, e.clientY);
    if (interactive(el)) { hover.style.display = 'none'; return; }
    var r = anchorElement(el).el.getBoundingClientRect();
    hover.style.cssText = 'display:block;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px';
  }, { passive: true });
  document.addEventListener('mouseleave', function () { hover.style.display = 'none'; });
  document.addEventListener('click', function (e) {
    if (!mode || ours(e) || e.button) return;
    var el = e.target && e.target.nodeType === 1 ? e.target : elementAt(e.clientX, e.clientY);
    if (interactive(el)) return;              // the page handles its own links, buttons and fields
    if (currentRange()) return;               // the click ended a drag-select; the Comment button covers that
    e.preventDefault(); e.stopPropagation();
    if (pop) {
      var ta = popEl.querySelector('textarea');
      if (ta && ta.value.trim()) { ta.focus(); return; }
      closePop(); return;
    }
    openNew(anchorForPoint(el, e.clientX, e.clientY), e.clientX + scrollX, e.clientY + scrollY);
  }, true);

  /* ---------- text selection ---------- */
  function currentRange() {
    var sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    var r = sel.getRangeAt(0);
    if (host.contains(r.commonAncestorContainer) || !document.body.contains(r.commonAncestorContainer)) return null;
    return r.toString().trim() ? r.cloneRange() : null;
  }
  function startTextComment(range) {
    var anchor = anchorForRange(range);
    if (!anchor) return;
    var rects = range.getClientRects(), last = rects[rects.length - 1];
    selbtn.style.display = 'none';
    var sel = getSelection(); if (sel) sel.removeAllRanges();
    openNew(anchor, last.right + scrollX, last.top + scrollY, range);
  }
  function checkSelection() {
    if (!canPost()) { selbtn.style.display = 'none'; return; }
    var r = currentRange();
    pendingRange = r;
    if (!r) { selbtn.style.display = 'none'; return; }
    var rects = r.getClientRects(), last = rects[rects.length - 1];
    if (!last) return;
    selbtn.style.display = 'block';
    selbtn.style.left = Math.min(innerWidth - 90, last.right + 6) + 'px';
    selbtn.style.top = Math.max(8, last.top - 34) + 'px';
  }
  document.addEventListener('mouseup', function () { setTimeout(checkSelection, 0); });
  document.addEventListener('keyup', function (e) { if (e.shiftKey || e.key === 'Shift') checkSelection(); });
  document.addEventListener('selectionchange', function () { if (getSelection().isCollapsed) selbtn.style.display = 'none'; });
  selbtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
  selbtn.addEventListener('click', function () { if (pendingRange) startTextComment(pendingRange); });

  /* ---------- keyboard ---------- */
  addEventListener('keydown', function (e) {
    var t = e.composedPath ? e.composedPath()[0] : e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.key === 'Escape') { if (pop) closePop(); else if (mode) setMode(false); else if (panelOpen) { panelOpen = false; render(); } return; }
    if (e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== 'c') return;
    e.preventDefault();
    if (!me || me.anonymous) { wantMode = true; return openSignin(); }
    var r = currentRange();
    if (r && canPost()) return startTextComment(r);
    setMode(!mode);
  });

  /* ---------- keep pins in place ---------- */
  var queued = false, lastRender = 0;
  function schedule() {
    if (queued) return; queued = true;
    var wait = Math.max(0, 200 - (Date.now() - lastRender));
    setTimeout(function () { requestAnimationFrame(function () { queued = false; lastRender = Date.now(); renderPins(); if (panelOpen) renderPanel(); placePop(); }); }, wait);
  }
  new MutationObserver(schedule).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener('resize', schedule);
  addEventListener('scroll', function () { if (pop) requestAnimationFrame(placePop); }, { passive: true, capture: true });
  setInterval(function () { if (me && document.visibilityState === 'visible' && !(pop && pop.kind === 'new')) load(); }, 30000);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') load(); });

  function signOut() {
    var done = function () {
      closePop();
      if (T && T.afterSignOut) {
        token.set(null); setMode(false);
        return Promise.resolve(T.afterSignOut()).then(function (u) { me = u || null; if (me) return load(); threads = []; render(); });
      }
      signedOut();
    };
    if (T && T.signOut) { Promise.resolve(T.signOut()).catch(function () {}).then(done); return; }
    api('POST', 'api/auth/signout').catch(function () {}).then(done);
  }

  /* ---------- public API ---------- */
  P.overlay = {
    setContext: function (c) { ctx = c || null; if (pop && pop.kind !== 'signin') closePop(); threads = []; render(); load(); },
    open: function () { if (!me || me.anonymous) { wantMode = true; openSignin(); } else if (canPost()) setMode(true); else { panelOpen = true; render(); } },
    reload: load,
    resolveAnchor: function (a) { var idx = null; return resolveAnchor(a, function () { return idx || (idx = buildIndex()); }); },
    get threads() { return threads; },
    get user() { return me; },
    root: root,
  };

  var start = me ? Promise.resolve() : api('GET', 'api/me').then(function (d) { me = d.user; project = d.project; }).catch(function () {});
  start.then(load).then(function () {
    render();
    if (P.openOnLoad) { P.openOnLoad = false; P.overlay.open(); }
    else if (autoMode()) setMode(true);
  });
})();
