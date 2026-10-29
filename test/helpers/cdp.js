// Minimal Chrome DevTools Protocol driver for headless browser tests. No Playwright, no Puppeteer:
// spawns Chrome with --remote-debugging-port=0 and talks to it over Node's built-in WebSocket.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);

export const chromePath = () => CANDIDATES.find((p) => existsSync(p)) || null;

export async function launch() {
  const bin = chromePath();
  if (!bin) return null;
  const dir = mkdtempSync(join(tmpdir(), 'peanut-chrome-'));
  const proc = spawn(bin, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((ok, no) => {
    let buf = '';
    const t = setTimeout(() => no(new Error('Chrome did not start')), 15000);
    proc.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(t); ok(m[1]); } });
    proc.on('exit', () => no(new Error('Chrome exited: ' + buf.slice(0, 500))));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let id = 0;
  const pending = new Map(), listeners = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { ok, no } = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? no(new Error(msg.error.message)) : ok(msg.result);
    } else if (msg.method) for (const l of listeners) l(msg);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    const i = ++id; pending.set(i, { ok, no });
    ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const browser = {
    send,
    async newPage() {
      const { browserContextId } = await send('Target.createBrowserContext'); // own cookies + storage
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      return page(send, listeners, sessionId);
    },
    async close() {
      try { await send('Browser.close'); } catch {}
      ws.close();
      proc.kill('SIGKILL');
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
  return browser;
}

async function page(send, listeners, sessionId) {
  const s = (m, p) => send(m, p, sessionId);
  const consoleLines = [];
  listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') consoleLines.push('EXCEPTION ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
    if (msg.method === 'Runtime.consoleAPICalled') consoleLines.push(msg.params.type + ' ' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
  });
  await s('Page.enable'); await s('Runtime.enable');
  await s('Page.setLifecycleEventsEnabled', { enabled: true });
  await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const p = {
    console: consoleLines,
    send: s,
    screenshot: async () => (await s('Page.captureScreenshot', { format: 'png' })).data,
    async eval(expression) {
      const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('eval failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\n  in: ' + expression.slice(0, 200));
      return r.result.value;
    },
    async goto(url) {
      const loaded = new Promise((ok) => { const l = (m) => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') { listeners.splice(listeners.indexOf(l), 1); ok(); } }; listeners.push(l); });
      await s('Page.navigate', { url });
      await loaded;
    },
    async waitFor(expression, { timeout = 8000, label } = {}) {
      const end = Date.now() + timeout;
      let last;
      while (Date.now() < end) {
        try { last = await p.eval(expression); if (last) return last; } catch (e) { last = e.message; }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for ${label || expression} (last: ${JSON.stringify(last)})\nconsole:\n${consoleLines.join('\n')}`);
    },
    async click(x, y) {
      await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
    // Click the centre of whatever the expression's element is (works inside shadow roots).
    async clickEl(expression) {
      const r = await p.waitFor(`(() => { const e = ${expression}; if (!e) return null; const r = e.getBoundingClientRect(); return r.width ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`, { label: expression });
      await p.click(r.x, r.y);
    },
    async key(key, { modifiers = 0, code } = {}) {
      const text = key.length === 1 ? key : key === 'Enter' ? '\r' : undefined;
      const base = { key, code: code || (key.length === 1 ? 'Key' + key.toUpperCase() : key), modifiers, windowsVirtualKeyCode: key === 'Enter' ? 13 : key === 'Escape' ? 27 : key.toUpperCase().charCodeAt(0) };
      await s('Input.dispatchKeyEvent', { type: modifiers ? 'rawKeyDown' : 'keyDown', ...base, text: modifiers ? undefined : text });
      await s('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    },
    type: (text) => s('Input.insertText', { text }),
  };
  return p;
}
