// Cloudflare Workers entry. The D1 binding is env.DB; peanut.js is served from static assets
// (packages/client) before this code runs. See packages/cli/deploy.js for the generated wrangler config.
import { handler } from './handler.js';

export default { fetch: (request, env, ctx) => handler(request, env, ctx) };
