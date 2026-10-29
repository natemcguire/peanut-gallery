// Read-only MCP endpoint (streamable HTTP transport, plain JSON responses).
// Auth: Authorization: Bearer <session token of any listed member, or the owner token>.
import { threadsMarkdown } from './format.js';

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const TOOLS = [
  {
    name: 'list_threads',
    description: 'List peanut-gallery comment threads as Markdown: page URL, context, anchor, status, and every comment with author and time. Omit url to list all pages.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Page path, e.g. /pricing' }, include_resolved: { type: 'boolean', description: 'Default false' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_thread',
    description: 'Get one comment thread by id, as JSON with its anchor (element id, CSS selector, quoted text) and all comments.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: true },
  },
];

export async function mcp(request, { store, cfg, user }) {
  if (!user) return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized. Send Authorization: Bearer <session or owner token>.' } }, 401, { 'WWW-Authenticate': 'Bearer' });
  if (request.method !== 'POST') return json({ error: 'POST JSON-RPC to this endpoint. Streaming is not supported.' }, 405, { Allow: 'POST' });
  let msg;
  try { msg = JSON.parse(await request.text()); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  if (Array.isArray(msg)) return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } }, 400);
  if (msg.id === undefined) return new Response(null, { status: 202 }); // notification
  const reply = (result) => json({ jsonrpc: '2.0', id: msg.id, result });
  const error = (code, message) => json({ jsonrpc: '2.0', id: msg.id, error: { code, message } });

  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'peanut-gallery', version: '0.1.0' },
        instructions: `Comment threads left by reviewers on the web pages of "${cfg.project}". Read-only. Use list_threads for an overview and get_thread for one thread's anchor details.`,
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name, args = msg.params?.arguments || {};
      if (name === 'list_threads') {
        const threads = await store.listThreads({ url: typeof args.url === 'string' ? args.url : undefined, includeResolved: !!args.include_resolved });
        return reply({ content: [{ type: 'text', text: threadsMarkdown(cfg.project, threads) }] });
      }
      if (name === 'get_thread') {
        const t = typeof args.id === 'string' ? await store.getThread(args.id) : null;
        if (!t) return reply({ content: [{ type: 'text', text: `No thread with id ${args.id}.` }], isError: true });
        return reply({ content: [{ type: 'text', text: JSON.stringify(t, null, 2) }] });
      }
      return error(-32602, `Unknown tool: ${name}`);
    }
    default: return error(-32601, `Method not found: ${msg.method}`);
  }
}
