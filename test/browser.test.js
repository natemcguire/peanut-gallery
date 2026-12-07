// Headless Chrome: two browser contexts (two people) sign in by email code, post, reply and resolve
// through the real overlay; then `peanut-gallery watch` prints both people's changes. Also covers M3 anchoring.
// Skips when no Chrome/Chromium is installed (set CHROME_PATH to point at one).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { launch, chromePath } from './helpers/cdp.js';
import { project, init, startDev } from '../packages/cli/project.js';

const BIN = fileURLToPath(new URL('../packages/cli/bin.js', import.meta.url));
const skip = chromePath() ? false : 'Chrome not found (set CHROME_PATH)';
let browser, dev, dir, codes = [];
const O = 'window.peanut.overlay';
const R = `${O}.root`;

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'peanut-browser-'));
  const p = project(dir);
  const { store } = await init(p, { owner: 'owner@example.com', log: () => {} });
  await store.addMember('alex@example.com', 'commenter', 'test', Date.now());
  await store.addMember('sam@example.com', 'commenter', 'test', Date.now());
  dev = await startDev(p, { port: 0, log: () => {}, mailer: { send: async (m) => codes.push(m) } });
  browser = await launch();
});
after(async () => {
  if (browser) await browser.close();
  if (dev) dev.server.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const codeFor = async (email) => {
  for (let i = 0; i < 100; i++) { const m = codes.filter((c) => c.to === email).at(-1); if (m) return m.code; await new Promise((r) => setTimeout(r, 30)); }
  throw new Error('no code for ' + email);
};

// Press C, enter email, enter the code from the console mailer. Ends in comment mode.
async function signIn(page, email) {
  await page.goto(dev.url + '/');
  await page.waitFor('window.peanut && window.peanut.base', { label: 'stub loaded' });
  await page.key('c');
  await page.waitFor(`${O} && ${R}.querySelector('input[type=email]')`, { label: 'sign-in form' });
  await page.type(email);
  await page.key('Enter');
  await page.waitFor(`${R}.querySelector('input[name=code]')`, { label: 'code form' });
  await page.type(await codeFor(email));
  await page.key('Enter');
  await page.waitFor(`${O}.user && ${O}.user.email === '${email}'`, { label: 'signed in' });
  await page.waitFor(`${R}.querySelector('.wrap.mode')`, { label: 'comment mode after sign-in' });
}

test('two people comment, reply and resolve; watch prints both', { skip }, async () => {
  const a = await browser.newPage();
  await signIn(a, 'alex@example.com');
  assert.equal(await a.eval('localStorage.length'), 1, 'bearer token kept in localStorage as fallback');

  // Alex: click the Pro card, write a comment, Cmd/Ctrl+Enter
  const card = await a.eval(`(() => { const r = document.querySelector('[data-peanut-id=plan-pro]').getBoundingClientRect(); return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.3 }; })()`);
  await a.click(card.x, card.y);
  await a.waitFor(`${R}.querySelector('.pop textarea')`, { label: 'new comment box' });
  await a.type('Is this monthly or annual?');
  await a.clickEl(`${R}.querySelector('.pop .go')`);
  await a.waitFor(`${O}.threads.length === 1 && ${R}.querySelector('.pin[data-id]')`, { label: 'pin rendered' });
  const anchor = await a.eval(`${O}.threads[0].anchor`);
  assert.equal(anchor.id, 'plan-pro');
  assert.equal(anchor.kind, 'pin');
  assert.ok(anchor.x > 0.4 && anchor.x < 0.6, 'x stored as a fraction of the card');

  // Sam, in a separate browser context: sees the pin, opens it, replies, resolves
  const s = await browser.newPage();
  await signIn(s, 'sam@example.com');
  await s.key('Escape'); // leave comment mode
  await s.waitFor(`${R}.querySelector('.pin[data-id]')`, { label: 'Sam sees Alex pin' });
  await s.clickEl(`${R}.querySelector('.pin[data-id]')`);
  await s.waitFor(`${R}.querySelector('.pop .msg p').textContent === 'Is this monthly or annual?'`, { label: 'thread open' });
  await s.type('Annual. Fixing the label.');
  await s.key('Enter', { modifiers: 4 }); // Meta+Enter (modifiers: 2 = Ctrl, 4 = Meta)
  await s.waitFor(`${O}.threads[0].comments.length === 2`, { label: 'reply saved' });
  await s.clickEl(`${R}.querySelector('.pop .resolve')`);
  await s.waitFor(`${O}.threads[0].resolved === true`, { label: 'resolved' });
  assert.equal(await s.eval(`${R}.querySelector('.pin[data-id]')`), null, 'resolved pins hide by default');

  // Alex polls (forced) and sees the reply + resolved state; panel lists it under Resolved
  await a.eval(`${O}.reload()`);
  assert.equal(await a.eval(`${O}.threads[0].comments[1].author_email`), 'sam@example.com');
  assert.equal(await a.eval(`${O}.threads[0].resolved`), true);
  await a.key('Escape'); await a.key('Escape');
  await a.clickEl(`${R}.querySelector('.bar .threads')`);
  await a.clickEl(`${R}.querySelector('.panel .showres')`);
  await a.waitFor(`${R}.querySelector('.panel .item.res')`, { label: 'resolved item in panel' });

  // Text bodies are escaped, never parsed as HTML
  await s.eval(`fetch('${dev.url}/api/threads', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem(window.peanut.tokenKey) }, body: JSON.stringify({ url: '/', anchor: { kind: 'pin', id: 'title', x: 0.1, y: 0.5 }, body: '<img src=x onerror="window.pwned=1">' }) })`);
  await s.eval(`${O}.reload()`);
  await s.clickEl(`[...${R}.querySelectorAll('.pin[data-id]')].pop()`);
  await s.waitFor(`${R}.querySelector('.pop .msg p')`);
  assert.equal(await s.eval(`${R}.querySelector('.pop .msg p').textContent`), '<img src=x onerror="window.pwned=1">');
  assert.equal(await s.eval('window.pwned'), undefined);

  // watch: the real CLI, reading the local database directly
  const { stdout } = await promisify(execFile)(process.execPath, [BIN, 'watch', '--all', '--once'], { cwd: dir });
  const lines = stdout.trim().split('\n');
  assert.match(lines[0], /NEW\s+\/\s+#plan-pro\s+alex@example\.com: "Is this monthly or annual\?"/);
  assert.match(lines[1], /REPLY\s+\/\s+#plan-pro\s+sam@example\.com: "Annual\. Fixing the label\."/);
  assert.match(lines[2], /RESOLVED \/\s+#plan-pro\s+by sam@example\.com/);
  const json = await promisify(execFile)(process.execPath, [BIN, 'watch', '--all', '--once', '--json'], { cwd: dir });
  assert.deepEqual(json.stdout.trim().split('\n').map((l) => JSON.parse(l).kind), ['NEW', 'REPLY', 'RESOLVED', 'NEW']);
  assert.deepEqual(a.console.filter((l) => l.startsWith('EXCEPTION')), []);
  assert.deepEqual(s.console.filter((l) => l.startsWith('EXCEPTION')), []);
});

test('public visitors: one small request, no overlay; data-lazy="key" makes zero', { skip }, async () => {
  const v = await browser.newPage();
  await v.goto(dev.url + '/');
  await v.waitFor('window.peanut && window.peanut.base');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await v.eval('!!document.querySelector("peanut-gallery")'), false, 'no overlay for signed-out visitors');
  assert.deepEqual(await v.eval(`performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname)`), ['/peanut.js', '/api/me']);
  await v.goto('about:blank');
  await v.eval(`document.write('<p>hi</p><script src="${dev.url}/peanut.js" data-lazy="key"><\\/script>'); document.close();`);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(await v.eval(`performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname)`), ['/peanut.js']);
});

test('M3: text highlights, quote re-anchoring, anchor lost', { skip }, async () => {
  const a = await browser.newPage();
  await signIn(a, 'alex@example.com');
  await a.key('Escape');
  // Select "twelve months" in a paragraph and press C
  await a.eval(`(() => { const p = document.getElementById('fineprint'), t = p.firstChild, i = t.data.indexOf('twelve months');
    const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + 'twelve months'.length);
    getSelection().removeAllRanges(); getSelection().addRange(r); })()`);
  await a.key('c');
  await a.waitFor(`${R}.querySelector('.pop textarea')`, { label: 'text comment box' });
  await a.type('Say 12 months?');
  await a.key('Enter', { modifiers: 2 });
  await a.waitFor(`${O}.threads.some((t) => t.anchor.kind === 'text')`, { label: 'text thread saved' });
  const t = await a.eval(`${O}.threads.find((t) => t.anchor.kind === 'text')`);
  assert.equal(t.anchor.quote.exact, 'twelve months');
  assert.equal(t.anchor.id, 'fineprint');
  assert.match(t.anchor.quote.prefix, /renews every $/);
  assert.match(t.anchor.quote.suffix, /^ unless/);
  await a.waitFor(`${R}.querySelectorAll('.hl').length >= 1`, { label: 'highlight drawn' });

  const status = (anchorExpr) => a.eval(`${O}.resolveAnchor(${anchorExpr}).status`);
  const textAnchor = JSON.stringify(t.anchor);
  assert.equal(await status(textAnchor), 'quote');

  // Page changes: the paragraph loses its id and moves. The quote still finds the text.
  await a.eval(`(() => { const p = document.getElementById('fineprint'); p.removeAttribute('id'); const s = document.createElement('p'); s.textContent = 'A new paragraph about twelve apples.'; p.before(s); })()`);
  const r1 = await a.eval(`(() => { const r = ${O}.resolveAnchor(${textAnchor}); return { status: r.status, text: r.range && r.range.toString() }; })()`);
  assert.deepEqual(r1, { status: 'quote', text: 'twelve months' });

  // Same words appear twice: prefix/suffix pick the right one
  await a.eval(`document.querySelector('main').insertAdjacentHTML('afterbegin', '<p>Our trial lasts twelve months for students.</p>')`);
  const r2 = await a.eval(`(() => { const r = ${O}.resolveAnchor(${textAnchor}); return r.range.startContainer.parentElement.textContent; })()`);
  assert.match(r2, /renews every twelve months unless/);

  // Pin without an id: selector breaks (sibling inserted) but the element text re-anchors it
  const team = { kind: 'pin', selector: 'body > main:nth-of-type(1) > section:nth-of-type(1) > div:nth-of-type(3) > h3:nth-of-type(1)', quote: { exact: 'Team', prefix: 'seat billed annually. Everything in Starter, plus exports.', suffix: 'Talk to us' }, x: 0.5, y: 0.5 };
  await a.eval(`document.querySelector('.cards').insertAdjacentHTML('afterbegin', '<div class="card"><h3>Free</h3></div>')`);
  const r3 = await a.eval(`(() => { const r = ${O}.resolveAnchor(${JSON.stringify(team)}); return { status: r.status, text: r.el.textContent }; })()`);
  assert.deepEqual(r3, { status: 'quote', text: 'Team' });

  // Text deleted: anchor lost, and the panel says so
  await a.eval(`[...document.querySelectorAll('p')].find((p) => p.textContent.includes('renews every')).remove()`);
  assert.equal(await status(textAnchor), 'lost');
  await a.eval(`${O}.reload()`);
  await a.clickEl(`${R}.querySelector('.bar .threads')`);
  await a.waitFor(`[...${R}.querySelectorAll('.panel .lost')].some((e) => e.textContent === 'anchor lost')`, { label: '"anchor lost" in panel' });
  // A lost thread still opens (popover beside the panel)
  await a.clickEl(`[...${R}.querySelectorAll('.panel .item')].find((i) => i.querySelector('.lost'))`);
  await a.waitFor(`${R}.querySelector('.pop-h span').textContent.includes('anchor lost')`, { label: 'lost thread popover' });
});

test('comment mode is on by default: clicks comment, links and buttons still work, data-mode="off" waits for C', { skip }, async () => {
  // The owner signs in (alex and sam are near the three-codes-per-15-minutes limit by now)
  const a = await browser.newPage();
  await signIn(a, 'owner@example.com');
  await a.key('Escape'); // leave the mode sign-in put us in
  await a.waitFor(`!${R}.querySelector('.wrap.mode')`, { label: 'mode off after Escape' });
  // A fresh load of the page: the overlay comes up in comment mode on its own
  await a.goto(dev.url + '/');
  await a.waitFor(`${O} && ${R}.querySelector('.wrap.mode')`, { label: 'comment mode on after load' });
  assert.equal(await a.eval('document.documentElement.style.cursor'), 'crosshair');
  // Clicking a link in comment mode follows the link
  await a.clickEl(`document.querySelector('a[href="/demo/deck"]')`);
  await a.waitFor(`location.pathname === '/demo/deck'`, { label: 'link followed' });
  await a.waitFor(`${O} && ${R}.querySelector('.wrap.mode')`, { label: 'mode on the deck page' });
  // Clicking a button in comment mode presses the button, and opens no comment box
  await a.clickEl(`document.getElementById('next')`);
  await a.waitFor(`document.getElementById('slide-label').textContent === 'Slide 2 of 3'`, { label: 'button worked' });
  assert.equal(await a.eval(`${R}.querySelector('.pop textarea')`), null, 'no comment box from a button click');
  // Clicking plain content opens a comment on that element
  await a.clickEl(`document.querySelector('.slide.on h3')`);
  await a.waitFor(`${R}.querySelector('.pop textarea')`, { label: 'comment box from content click' });
  assert.equal(await a.eval(`${R}.querySelector('.hover').style.display`), 'block', 'hovered element outlined');
  await a.key('Escape');
  // data-mode="off": the old behaviour, comment mode waits for C
  await a.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.peanut = { mode: "off" };' });
  await a.goto(dev.url + '/');
  await a.waitFor(`${O} && ${O}.user`, { label: 'overlay loaded with mode off' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await a.eval(`${R}.querySelector('.wrap.mode')`), null, 'no comment mode without C');
  await a.key('c');
  await a.waitFor(`${R}.querySelector('.wrap.mode')`, { label: 'C turns it on' });
  assert.deepEqual(a.console.filter((l) => l.startsWith('EXCEPTION')), []);
});

test('M3: setContext keys threads per slide', { skip }, async () => {
  const a = await browser.newPage();
  await signIn(a, 'alex@example.com');
  await a.goto(dev.url + '/demo/deck');
  await a.waitFor(`${O} && ${O}.user`, { label: 'overlay on deck page' });
  await a.waitFor(`${R}.querySelector('.wrap.mode')`, { label: 'comment mode on by default' });
  const pt = await a.eval(`(() => { const r = document.querySelector('.slide.on').getBoundingClientRect(); return { x: r.left + 40, y: r.top + 40 }; })()`);
  await a.click(pt.x, pt.y);
  await a.waitFor(`${R}.querySelector('.pop textarea')`);
  await a.type('Cover note');
  await a.key('Enter', { modifiers: 2 });
  await a.waitFor(`${O}.threads.length === 1`);
  await a.key('Escape'); await a.key('Escape');
  await a.clickEl(`document.getElementById('next')`);
  await a.waitFor(`${O}.threads.length === 0`, { label: 'slide 2 has no threads' });
  await a.clickEl(`document.getElementById('prev')`);
  await a.waitFor(`${O}.threads.length === 1 && ${O}.threads[0].context.slide === 'cover'`, { label: 'back on cover' });
});
