// AI SEO Deck on Cloudflare Workers. The Vercel function (api/index.js) runs unchanged as a Node.js http server
// behind httpServerHandler and the files of public/ are static assets; this file does what vercel.json did around
// them: the redirects, the rewrites to the function with ?path=, the security headers, the Polar webhook and the
// cron jobs. One cron trigger every 5 minutes runs the tick, and at minute 20 of each hour also the token check
// (Vercel ran it at minute 23), so the app needs a single trigger.
import { createServer } from 'node:http';
import { httpServerHandler } from 'cloudflare:node';
import handler from '../api/index.js';
import { POST as webhookPost, GET as webhookGet } from '../api/billing-webhook.mjs';

const SITE = 'https://silitlabs.com';
const PORT = 8080;
const PATH_HEADER = 'x-asd-path';
const SECURITY = { 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };

// vercel.json "redirects": the AI Visibility Report lives on silitlabs.com. permanent: true is 308.
export function redirectFor(pathname, search) {
  const q = search || '';
  if (pathname === '/ai-visibility-report') return [308, SITE + '/ai-visibility-report' + q];
  if (pathname.startsWith('/ai-visibility-report/')) return [308, SITE + pathname + q];
  if (pathname === '/check') return [308, SITE + '/ai-visibility-report' + q];
  if (pathname.startsWith('/check/')) return [308, SITE + pathname + q];
  return null;
}

// vercel.json "rewrites" to the function: the path it reads from ?path=, or null for a static file.
const NAMED = new Set(['/auth', '/callback', '/login', '/logout', '/health', '/version']);
export function functionPath(pathname) {
  if (pathname === '/app' || pathname.startsWith('/app/')) return pathname.slice(1);
  if (/^\/(l|r)\/[^/]+$/.test(pathname)) return pathname.slice(1);
  if (/^\/cron\/[^/]+$/.test(pathname)) return pathname.slice(1);
  if (pathname.startsWith('/ext/')) return pathname.slice(1);
  if (NAMED.has(pathname)) return pathname.slice(1);
  return null;
}

// The address the per-visitor limits count by: the one Cloudflare saw, whatever the request claims.
export function clientAddress(headers) {
  return headers.get('cf-connecting-ip') || String(headers.get('x-forwarded-for') || '').split(',')[0].trim();
}

const server = createServer((req, res) => {
  const path = String(req.headers[PATH_HEADER] || '');
  delete req.headers[PATH_HEADER];
  // Vercel gave the function its query as req.query, with the rewrite's path in it
  req.query = Object.assign(Object.fromEntries(new URL(req.url, 'http://local').searchParams), { path });
  for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
  return handler(req, res);
});
server.listen(PORT);
const node = httpServerHandler({ port: PORT });

function withSecurity(response) {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(SECURITY)) out.headers.set(k, v);
  return out;
}

async function app(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/billing/webhook') return withSecurity(request.method === 'POST' ? await webhookPost(request) : webhookGet());
  const to = redirectFor(url.pathname, url.search);
  if (to) return withSecurity(new Response(null, { status: to[0], headers: { Location: to[1] } }));
  const path = functionPath(url.pathname);
  if (path === null) return withSecurity(await env.ASSETS.fetch(request));
  const headers = new Headers(request.headers);
  headers.set(PATH_HEADER, path);
  const ip = clientAddress(request.headers);
  if (ip) headers.set('x-forwarded-for', ip); else headers.delete('x-forwarded-for');
  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') Object.assign(init, { body: request.body, duplex: 'half' });
  return node.fetch(new Request(request.url, init), env, ctx);
}

// Which jobs a cron run starts: the tick always, the token check once an hour.
export function jobsAt(time) {
  const jobs = ['/cron/tick'];
  if (new Date(time).getUTCMinutes() === 20) jobs.push('/cron/tokens');
  return jobs;
}

export default {
  fetch: app,
  async scheduled(controller, env, ctx) {
    for (const job of jobsAt(controller.scheduledTime)) {
      const req = new Request('https://aiseodeck.internal' + job, { headers: { authorization: 'Bearer ' + String(env.CRON_SECRET || '') } });
      ctx.waitUntil(app(req, env, ctx).then((r) => r.text()).then((t) => console.log('[aiseodeck] cron', job, t.slice(0, 300))));
    }
  },
};
