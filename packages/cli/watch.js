// peanut-gallery watch: poll the local database or a deployed /api/changes, print one line per change.
import { spawn } from 'node:child_process';
import { eventLine } from '../server/format.js';

const sleep = (ms, signal) => new Promise((ok) => { const t = setTimeout(ok, ms); signal?.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true }); });

// Runs `cmd` through the shell with the event JSON on stdin. Resolves with the exit code.
export function runExec(cmd, event) {
  return new Promise((ok) => {
    const child = spawn(cmd, { shell: true, stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, PEANUT_EVENT: event.kind, PEANUT_SEQ: String(event.seq) } });
    child.on('error', () => ok(127));
    child.on('close', (code) => ok(code ?? 1));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(event) + '\n');
  });
}

export function localSource(store) {
  return {
    label: 'local .peanut/peanut.db',
    latest: () => store.lastSeq(),
    since: (seq) => store.changesSince(seq, 500),
  };
}

export function remoteSource(baseUrl, token, f = fetch) {
  const get = async (q) => {
    const r = await f(new URL('/api/changes?' + q, baseUrl), { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 401 || r.status === 403) throw new Error(`${baseUrl} refused the owner token (HTTP ${r.status})`);
    if (!r.ok) throw new Error(`${baseUrl}/api/changes returned HTTP ${r.status}`);
    return r.json();
  };
  return {
    label: baseUrl,
    latest: async () => (await get('since=latest')).cursor,
    since: async (seq) => (await get(`since=${seq}&limit=500`)).changes,
  };
}

// opts: { json, exec, interval (seconds), since, once, out, err, signal }
export async function watch(source, opts = {}) {
  const out = opts.out || ((s) => process.stdout.write(s + '\n'));
  const err = opts.err || ((s) => process.stderr.write(s + '\n'));
  let cursor = opts.since != null ? Number(opts.since) : await source.latest();
  if (!opts.once) err(`  watching ${source.label} from change #${cursor}, every ${opts.interval}s. Ctrl-C to stop.`);
  let failures = 0;
  while (!opts.signal?.aborted) {
    try {
      // Drain everything new, page by page, before sleeping.
      for (;;) {
        const events = await source.since(cursor);
        for (const e of events) {
          out(opts.json ? JSON.stringify(e) : eventLine(e));
          if (opts.exec) {
            const code = await runExec(opts.exec, e);
            if (code !== 0) err(`  --exec exited ${code} for change #${e.seq}`);
          }
          cursor = e.seq;
        }
        if (events.length < 500) break;
      }
      failures = 0;
    } catch (e) {
      failures++;
      err(`  ${e.message}${opts.once ? '' : ' (retrying)'}`);
      if (opts.once) throw e;
    }
    if (opts.once) break;
    await sleep(Math.min(opts.interval * 1000 * (failures ? 2 ** Math.min(failures, 4) : 1), 300000), opts.signal);
  }
  return cursor;
}
