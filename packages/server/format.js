// Plain-text views of threads and change events. Shared by the server (export, MCP) and the CLI (watch).

export const contextKey = (ctx) => {
  if (ctx == null || typeof ctx !== 'object') return '';
  const keys = Object.keys(ctx).sort();
  return keys.length ? JSON.stringify(Object.fromEntries(keys.map((k) => [k, ctx[k]]))) : '';
};

export const contextLabel = (ctx) =>
  ctx && typeof ctx === 'object' && Object.keys(ctx).length
    ? '[' + Object.keys(ctx).sort().map((k) => `${k}=${ctx[k]}`).join(' ') + ']'
    : '';

const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

export function anchorLabel(anchor) {
  if (!anchor) return '';
  if (anchor.id) return '#' + anchor.id;
  if (anchor.quote?.exact) return '"' + clip(anchor.quote.exact, 24) + '"';
  if (anchor.selector) return clip(anchor.selector.split(/\s*>\s*|\s+/).pop(), 24);
  return '(page)';
}

export const where = (url, context, anchor) => [url, contextLabel(context), anchorLabel(anchor)].filter(Boolean).join(' ');

const hhmm = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const stamp = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');

// One line per change event, as printed by `peanut-gallery watch`.
export function eventLine(e) {
  const head = `${hhmm(e.at)}  ${e.kind.padEnd(8)} `;
  if (e.kind === 'CODE') return head + (e.data ? `${e.data.email}  code ${e.data.code}` : '(expired code)');
  const loc = [e.url, contextLabel(e.context)].filter(Boolean).join(' ');
  const parts = [head + loc.padEnd(10), anchorLabel(e.anchor).padEnd(14)];
  if ((e.kind === 'NEW' || e.kind === 'REPLY' || e.kind === 'EDITED') && e.body != null) parts.push(`${e.author}: ${JSON.stringify(clip(e.body, 120))}`);
  else if (e.actor) parts.push(`by ${e.actor}`);
  return parts.join(' ').trimEnd();
}

export function threadsMarkdown(project, threads, { title } = {}) {
  const open = threads.filter((t) => !t.resolved).length;
  const lines = [`# ${title || project}: ${threads.length} comment thread${threads.length === 1 ? '' : 's'} (${open} open)`];
  if (!threads.length) return lines.join('\n') + '\n';
  for (const t of threads) {
    lines.push('', `## ${where(t.url, t.context, t.anchor) || '(page)'} [${t.resolved ? 'resolved' : 'open'}]`);
    const a = t.anchor || {};
    if (a.quote?.exact) lines.push(`On text: "${clip(a.quote.exact, 200)}"`);
    else if (a.selector) lines.push(`On element: \`${a.selector}\`${a.x != null ? ` at ${Math.round(a.x * 100)}% across, ${Math.round(a.y * 100)}% down` : ''}`);
    lines.push(`Thread id: ${t.id}`);
    t.comments.forEach((c, i) => {
      const body = c.body.replace(/\n/g, '\n    ');
      lines.push(`${i ? '  - reply from' : '-'} ${c.author_email} (${stamp(c.created_at)}${c.edited_at ? ', edited' : ''}): ${body}`);
    });
  }
  return lines.join('\n') + '\n';
}
