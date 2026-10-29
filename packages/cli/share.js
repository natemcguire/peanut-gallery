// peanut-gallery share: run the dev server and a cloudflared quick tunnel to it, until Ctrl-C.
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { join, delimiter } from 'node:path';
import { startDev } from './project.js';

export function which(bin, path = process.env.PATH || '') {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const f = join(dir, bin);
    try { accessSync(f, constants.X_OK); return f; } catch {}
  }
  return null;
}

export const tunnelArgs = (port) => ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];

export async function share(p, opts, { log = console.log, env = process.env } = {}) {
  const port = Number(opts.port || 4747);
  const bin = which('cloudflared', env.PATH);
  if (!bin) {
    log('  share needs cloudflared for a free temporary tunnel, and it is not on your PATH.');
    log('  install it:  brew install cloudflared   (or see https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)');
    log(`  or run \`peanut-gallery dev --static <dir>\` and expose port ${port} with another tunnel (ngrok http ${port}, tailscale funnel ${port}).`);
    return { ok: false };
  }
  const mail = env.RESEND_API_KEY ? 'RESEND_API_KEY is set, but local mode prints codes here; forward them to reviewers' : 'codes print in this terminal; pass them on to your reviewer';
  if (opts['dry-run']) {
    log('peanut-gallery share (dry run: no server or tunnel started)');
    log(`  found cloudflared at ${bin}`);
    log(`  1. start peanut-gallery dev on 127.0.0.1:${port}${opts.static ? ` serving ${opts.static}` : ' (demo page at /)'}`);
    log(`  2. $ ${bin} ${tunnelArgs(port).join(' ')}`);
    log('  3. add the https://*.trycloudflare.com origin to the allowed origins while it runs');
    log(`  ${mail}`);
    log('  Ctrl-C stops both.');
    return { ok: true, dry: true, bin };
  }
  const dev = await startDev(p, { port, staticDir: opts.static, trustProxy: true, log });
  log(`  peanut-gallery running at ${dev.url}; opening a cloudflared quick tunnel...`);
  const child = spawn(bin, tunnelArgs(dev.port), { stdio: ['ignore', 'pipe', 'pipe'] });
  let announced = false;
  const scan = (d) => {
    const m = String(d).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !announced) {
      announced = true;
      dev.env.config.origins.push(m[0]);
      log(`  public URL: ${m[0]}  (until you press Ctrl-C)`);
      log(`  reviewers open ${m[0]}/ ${opts.static ? '' : '(the demo page) '}and press C to sign in`);
      log(`  script tag for other pages: <script src="${m[0]}/peanut.js" async></script>`);
      log(`  ${mail}`);
    }
  };
  child.stdout.on('data', scan);
  child.stderr.on('data', scan);
  const stop = () => { child.kill('SIGTERM'); dev.server.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await new Promise((ok) => child.on('close', ok));
  dev.server.close();
  log('  tunnel closed.');
  return { ok: true };
}
