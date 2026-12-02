'use strict';
// AI answer engines. Each one gets the question exactly as a person would type it, with live web search on,
// and returns { text, sources: [{ url, title, host }], queries: [what the AI searched for], model }.
// Google AI Overviews and AI Mode come from the live Google results: through SerpApi when SERPAPI_API_KEY is set,
// otherwise through DataForSEO. When Google shows no AI answer for a question the engine returns { none: true }.
// An engine is on when its key is set. ENGINES=openai,aio limits the list. Perplexity is kept for a later release
// and stays off until PERPLEXITY_ENABLED=1 is set, whatever its key.

const ORDER = ['openai', 'aio', 'aimode', 'gemini', 'perplexity', 'claude', 'grok'];
const LABEL = { openai: 'ChatGPT', aio: 'AI Overviews', aimode: 'AI Mode', gemini: 'Gemini', perplexity: 'Perplexity', claude: 'Claude', grok: 'Grok' };
const LONG = { openai: 'ChatGPT', aio: 'Google AI Overviews', aimode: 'Google AI Mode', gemini: 'Gemini', perplexity: 'Perplexity', claude: 'Claude', grok: 'Grok' };
const KEY = { openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', perplexity: 'PERPLEXITY_API_KEY', claude: 'ANTHROPIC_API_KEY', grok: 'XAI_API_KEY' };
// How many calls to one engine may run at the same time (stays under each provider's rate limits)
const PARALLEL = { openai: 4, aio: 4, aimode: 4, gemini: 3, perplexity: 2, claude: 2, grok: 2 };
// How much of an answer the app keeps: an excerpt of this many characters (the privacy policy names the number).
const ANSWER_KEPT = 1500;
// Engines that stay off until switched on: { engine: env flag that must be "1" }
const OPT_IN = { perplexity: 'PERPLEXITY_ENABLED' };
// The free plan gets the first three of these that are on: cheap per answer and widely used
const FREE = ['openai', 'aio', 'perplexity', 'gemini'];
const FREE_COUNT = 3;

const env = (k, d) => String(process.env[k] || d || '').trim();
const base = (k, d) => env(k, d).replace(/\/+$/, '');

// Where Google AI Overviews and AI Mode are read: 'serpapi' when its key is set, 'dataforseo' when its login is, '' when
// neither is.
function googleSource() {
  if (env('SERPAPI_API_KEY')) return 'serpapi';
  return env('DATAFORSEO_LOGIN') && env('DATAFORSEO_PASSWORD') ? 'dataforseo' : '';
}
// An engine can be asked when the service behind it is set up.
function isSetUp(e) { return e === 'aio' || e === 'aimode' ? !!googleSource() : !!env(KEY[e]); }
function enabled() {
  const only = env('ENGINES').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  return ORDER.filter((e) => isSetUp(e) && (!OPT_IN[e] || env(OPT_IN[e]) === '1') && (!only.length || only.includes(e)));
}
// The engines of the free plan, in order (ChatGPT, Google AI Overviews and Gemini while Perplexity is off)
function freeEngines() {
  const on = enabled();
  return FREE.filter((e) => on.includes(e)).slice(0, FREE_COUNT);
}
// Engines a plan may use, and the ones it shows as locked
function forLimits(limits) {
  const on = enabled();
  if (limits.allEngines) return on;
  const free = freeEngines();
  return free.length ? free : on.slice(0, 1);
}
function lockedFor(limits) {
  const use = forLimits(limits);
  return enabled().filter((e) => !use.includes(e));
}

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; }
}
function addSource(list, url, title, host) {
  if (!url && !host) return;
  const h = String(host || hostOf(url)).replace(/^www\./, '').toLowerCase();
  if (!h) return;
  if (list.some((s) => (url && s.url === url) || (!url && s.host === h))) return;
  list.push({ url: url || '', title: String(title || '').slice(0, 160), host: h });
}
function addQuery(list, q) {
  const t = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (t && !list.some((x) => x.toLowerCase() === t.toLowerCase())) list.push(t);
}

class EngineError extends Error {
  constructor(message, status, retry) { super(message); this.status = status || 0; this.retry = !!retry; }
}
async function post(url, headers, body, timeoutMs) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Accept: 'application/json' }, headers), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs || 45000) });
  } catch (e) {
    throw new EngineError(e.name === 'TimeoutError' ? 'timed out' : 'network error: ' + e.message, 0, true);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  if (!res.ok) {
    const msg = (data && ((data.error && (data.error.message || data.error.type)) || data.message || data.detail || data.status_message)) || ('HTTP ' + res.status);
    // 429 and 5xx are worth another try later; other 4xx (bad key, bad model) are not
    throw new EngineError(String(typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, 200), res.status, res.status === 429 || res.status >= 500);
  }
  return data || {};
}

/* ---- Responses API answers (ChatGPT, Grok): message text with url_citation annotations ---- */
function readResponses(d, out) {
  for (const item of d.output || []) {
    if (item.type === 'message') {
      for (const c of item.content || []) {
        if (typeof c.text === 'string') {
          out.text += (out.text ? '\n' : '') + c.text;
          for (const a of c.annotations || []) if (a.type === 'url_citation' || a.url) addSource(out.sources, a.url, a.title);
        }
      }
    } else if (item.type === 'web_search_call' && item.action) {
      const a = item.action;
      if (a.query) addQuery(out.queries, a.query);
      for (const q of a.queries || []) addQuery(out.queries, q);
      for (const s of a.sources || []) if (s && s.url) addSource(out.consulted, s.url, s.title);
    }
  }
  if (!out.text && typeof d.output_text === 'string') out.text = d.output_text;
  for (const u of d.citations || []) addSource(out.sources, typeof u === 'string' ? u : u && u.url, u && u.title);
  return out;
}

/* ---- ChatGPT: OpenAI Responses API with the web_search tool ---- */
async function openai(prompt, opts) {
  const model = env('OPENAI_MODEL', 'gpt-6-luna');
  const tool = { type: 'web_search' };
  if (opts.country && /^[A-Z]{2}$/.test(opts.country)) tool.user_location = { type: 'approximate', country: opts.country };
  const body = { model, input: prompt, tools: [tool], include: ['web_search_call.action.sources'] };
  if (env('OPENAI_FORCE_SEARCH') === '1') body.tool_choice = 'required';
  const d = await post(base('OPENAI_API_BASE', 'https://api.openai.com') + '/v1/responses', { Authorization: 'Bearer ' + env('OPENAI_API_KEY') }, body, opts.timeoutMs);
  return Object.assign(readResponses(d, { text: '', sources: [], consulted: [], queries: [] }), { model: d.model || model });
}

/* ---- Grok: xAI Responses API with the web_search tool ---- */
async function grok(prompt, opts) {
  const model = env('XAI_MODEL', 'grok-4.3');
  const d = await post(base('XAI_API_BASE', 'https://api.x.ai') + '/v1/responses', { Authorization: 'Bearer ' + env('XAI_API_KEY') },
    { model, input: prompt, tools: [{ type: 'web_search' }] }, opts.timeoutMs);
  return Object.assign(readResponses(d, { text: '', sources: [], consulted: [], queries: [] }), { model: d.model || model });
}

/* ---- Perplexity: the Agent API (Perplexity's successor to Sonar chat completions) ---- */
async function perplexityAgent(prompt, opts, root, headers) {
  const body = { input: prompt, max_output_tokens: 1200 };
  const m = env('PERPLEXITY_AGENT_MODEL');
  if (m) body.model = m; else body.effort = env('PERPLEXITY_EFFORT', 'fast'); // "fast" is the documented stand-in for sonar
  const tool = { type: 'web_search' };
  if (opts.country && /^[A-Z]{2}$/.test(opts.country)) tool.user_location = { country: opts.country };
  body.tools = [tool];
  const d = await post(root + '/v1/agent', headers, body, opts.timeoutMs);
  const out = { text: '', sources: [], consulted: [], queries: [], model: d.model || m || 'perplexity-agent' };
  const byId = new Map();
  for (const item of d.output || []) {
    if (item.type === 'message') {
      for (const c of item.content || []) {
        if (typeof c.text !== 'string') continue;
        out.text += (out.text ? '\n' : '') + c.text;
        for (const a of c.annotations || []) if (a && a.url) addSource(out.sources, a.url, a.title);
      }
    } else if (item.type === 'search_results') {
      for (const q of item.queries || []) addQuery(out.queries, q);
      for (const r of item.results || []) if (r && r.url) { byId.set(String(r.id), r); addSource(out.consulted, r.url, r.title); }
    }
  }
  if (!out.text && typeof d.output_text === 'string') out.text = d.output_text;
  // [n] in the answer points to search result n: those are the sources it cites
  for (const mk of out.text.match(/\[(\d{1,3})\]/g) || []) { const r = byId.get(mk.slice(1, -1)); if (r) addSource(out.sources, r.url, r.title); }
  if (!out.sources.length) for (const s of out.consulted) addSource(out.sources, s.url, s.title);
  return out;
}

/* ---- Perplexity: Sonar while it lasts, then the Agent API ---- */
async function perplexity(prompt, opts) {
  const model = env('PERPLEXITY_MODEL', 'sonar');
  const root = base('PERPLEXITY_API_BASE', 'https://api.perplexity.ai');
  const headers = { Authorization: 'Bearer ' + env('PERPLEXITY_API_KEY') };
  if (env('PERPLEXITY_API') === 'agent') return perplexityAgent(prompt, opts, root, headers);
  const body = { model, messages: [{ role: 'user', content: prompt }] };
  let d;
  try { d = await post(root + env('PERPLEXITY_PATH', '/v1/sonar'), headers, body, opts.timeoutMs); }
  catch (e) {
    const gone = e.status === 404 || e.status === 410 || (e.status >= 400 && e.status < 500 && /deprecat|migrat|no longer|sunset/i.test(e.message || ''));
    if (!gone || env('PERPLEXITY_PATH')) throw e;
    try { return await perplexityAgent(prompt, opts, root, headers); }
    catch (e2) {
      if (e2.status !== 404) throw e2;
      d = await post(root + '/chat/completions', headers, body, opts.timeoutMs); // older address
    }
  }
  const ch = (d.choices && d.choices[0]) || {};
  const out = { text: String((ch.message && ch.message.content) || ''), sources: [], consulted: [], queries: [], model: d.model || model };
  for (const r of d.search_results || []) addSource(out.sources, r.url, r.title);
  for (const u of d.citations || []) addSource(out.sources, typeof u === 'string' ? u : u && u.url, '');
  return out;
}

/* ---- Gemini: generateContent with Google Search grounding ---- */
// The other chat engines take the asker's country as a setting of their search tool (user_location). Gemini's
// search tool has none, so the model is told in a system instruction. The question goes out as the customer wrote it.
async function gemini(prompt, opts) {
  const model = env('GEMINI_MODEL', 'gemini-3.8-flash');
  const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }] };
  const where = COUNTRY_NAME[opts.country];
  if (where) body.system_instruction = { parts: [{ text: `The person asking is in ${where}.` }] };
  const d = await post(base('GEMINI_API_BASE', 'https://generativelanguage.googleapis.com') + `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { 'x-goog-api-key': env('GEMINI_API_KEY') }, body, opts.timeoutMs);
  const cand = (d.candidates && d.candidates[0]) || {};
  const gm = cand.groundingMetadata || {};
  const out = { text: ((cand.content && cand.content.parts) || []).map((p) => p.text || '').join(''), sources: [], consulted: [], queries: [], model: d.modelVersion || model };
  // Grounding links are Google redirect links; the title holds the source domain.
  for (const ch of gm.groundingChunks || []) {
    const w = ch.web || {};
    const t = String(w.title || '').trim().toLowerCase();
    const host = /^[a-z0-9.-]+\.[a-z]{2,}$/.test(t) ? t : hostOf(w.uri);
    addSource(out.sources, w.uri || '', w.title || '', host);
  }
  for (const q of gm.webSearchQueries || []) addQuery(out.queries, q);
  return out;
}

/* ---- Claude: Messages API with the web search tool ---- */
async function claude(prompt, opts) {
  const model = env('ANTHROPIC_MODEL', 'claude-haiku-5-5');
  const tool = { type: env('ANTHROPIC_SEARCH_TOOL', 'web_search_20250305'), name: 'web_search', max_uses: 3 };
  if (opts.country && /^[A-Z]{2}$/.test(opts.country)) tool.user_location = { type: 'approximate', country: opts.country };
  const d = await post(base('ANTHROPIC_API_BASE', 'https://api.anthropic.com') + '/v1/messages',
    { 'x-api-key': env('ANTHROPIC_API_KEY'), 'anthropic-version': env('ANTHROPIC_VERSION', '2023-06-01') },
    { model, max_tokens: 2048, messages: [{ role: 'user', content: prompt }], tools: [tool] }, opts.timeoutMs);
  const out = { text: '', sources: [], consulted: [], queries: [], model: d.model || model };
  for (const b of d.content || []) {
    if (b.type === 'text') {
      out.text += b.text || '';
      for (const c of b.citations || []) if (c.url) addSource(out.sources, c.url, c.title);
    } else if (b.type === 'server_tool_use' && b.input && b.input.query) addQuery(out.queries, b.input.query);
    else if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      for (const r of b.content) if (r && r.url) addSource(out.consulted, r.url, r.title);
    }
  }
  return out;
}

/* ---- Google AI Overviews and AI Mode: live Google results through SerpApi or DataForSEO ---- */
// Google Ads location codes for the markets offered in setup
// The same countries in words, for the report's own sentences and for the engine that is told in words (Gemini).
const COUNTRY_NAME = { US: 'the United States', GB: 'the United Kingdom', IE: 'Ireland', CA: 'Canada', AU: 'Australia', DE: 'Germany', FR: 'France', NL: 'the Netherlands', ES: 'Spain', IT: 'Italy', TR: 'Turkey', AE: 'the United Arab Emirates', SA: 'Saudi Arabia', PL: 'Poland', SE: 'Sweden', IN: 'India', BR: 'Brazil', MX: 'Mexico' };
const LOCATION = { US: 2840, GB: 2826, IE: 2372, CA: 2124, AU: 2036, DE: 2276, FR: 2250, NL: 2528, ES: 2724, IT: 2380, TR: 2792, AE: 2784, SA: 2682, PL: 2616, SE: 2752, IN: 2356, BR: 2076, MX: 2484 };
function dfsAuth() { return 'Basic ' + Buffer.from(env('DATAFORSEO_LOGIN') + ':' + env('DATAFORSEO_PASSWORD')).toString('base64'); }
// DataForSEO's codes for a request that is worth sending again: Google did not answer it (40101, "Internal SE Server
// Error"), the task failed (40103), the answer took too long (40107), too many requests in a minute or at once (40202,
// 40209), and everything from 50000 up, which is trouble on its own side. The same list is in alerts.js, where none
// of these counts as a refusal of our account.
const DFS_AGAIN = new Set([40101, 40103, 40107, 40202, 40209]);
async function dataforseo(path, task, opts) {
  const d = await post(base('DATAFORSEO_API_BASE', 'https://api.dataforseo.com') + path, { Authorization: dfsAuth() }, [task], opts.timeoutMs);
  const t = (d.tasks && d.tasks[0]) || {};
  if (t.status_code !== 20000) {
    const code = t.status_code || d.status_code || 0;
    if (code === 40102) return {}; // "No Search Results": Google showed nothing for this search, so no AI answer either
    throw new EngineError('Google results: ' + String(t.status_message || d.status_message || 'no result').slice(0, 160), code, DFS_AGAIN.has(code) || code >= 50000);
  }
  return (t.result && t.result[0]) || {};
}
function readAiItem(item, out) {
  if (!item) return false;
  let text = item.markdown || '';
  if (!text) text = (item.items || []).map((e) => e.markdown || e.text || '').filter(Boolean).join('\n');
  out.text = String(text).replace(/\[(\d+)\]\([^)]*\)/g, '').trim();
  const refs = (item.references || []).concat(...(item.items || []).map((e) => e.references || []));
  for (const r of refs) if (r) addSource(out.sources, r.url, r.title, r.domain);
  return !!out.text;
}
async function googleAi(kind, prompt, opts) {
  const task = { keyword: prompt.replace(/\s+/g, ' ').trim().slice(0, 700), location_code: LOCATION[opts.country] || 2840, language_code: /^[a-z]{2}$/.test(opts.language || '') ? opts.language : 'en' };
  const out = { text: '', sources: [], consulted: [], queries: [], model: kind === 'aio' ? 'google-ai-overview' : 'google-ai-mode' };
  if (kind === 'aio') {
    Object.assign(task, { device: 'desktop', depth: 10, load_async_ai_overview: true });
    const r = await dataforseo('/v3/serp/google/organic/live/advanced', task, opts);
    if (!readAiItem((r.items || []).find((i) => i.type === 'ai_overview'), out)) out.none = true;
  } else {
    const r = await dataforseo('/v3/serp/google/ai_mode/live/advanced', task, opts);
    const items = r.items || [];
    if (!readAiItem(items.find((i) => i.type === 'ai_overview') || items[0], out)) out.none = true;
  }
  return out;
}

/* SerpApi (serpapi.com/search): engine=google for AI Overviews, engine=google_ai_mode for AI Mode. Read on 1 December
   2026 at serpapi.com/google-ai-mode-api and serpapi.com/blog/understanding-ai-overview-data-from-serpapi.
   - Google can send an AI Overview a moment after its results; SerpApi then answers with a page_token for one more
     request (engine=google_ai_overview), which counts as one more search.
   - "Google hasn't returned any results for this query" (and the same for AI Mode) is not an error: Google showed
     nothing, so there is no AI answer.
   - SerpApi takes its key in the address, so the address is never put into an error or a log line. */
// Google's country codes are ISO codes except the United Kingdom, which Google calls uk.
const GL = { GB: 'uk' };
async function serpapi(params, opts) {
  const query = new URLSearchParams(Object.assign({}, params, { api_key: env('SERPAPI_API_KEY') }));
  let res;
  try {
    res = await fetch(base('SERPAPI_API_BASE', 'https://serpapi.com') + '/search.json?' + query.toString(), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(opts.timeoutMs || 45000) });
  } catch (e) {
    throw new EngineError(e && e.name === 'TimeoutError' ? 'timed out' : 'network error', 0, true);
  }
  const text = await res.text();
  let d = null;
  try { d = text ? JSON.parse(text) : null; } catch (e) { d = null; }
  const msg = String((d && d.error) || '').replace(/\s+/g, ' ').slice(0, 200);
  if (/hasn['’]t returned any results/i.test(msg)) return { none: true };
  if (res.ok && d && !msg) return d;
  const st = res.status;
  // 429 is SerpApi's answer both to too many searches in an hour, which passes, and to an account with no searches
  // left, which the owner has to look at (serpHourUsed tells which). A wrong key (401) and a blocked account (403) are
  // about our account too.
  const ours = /run out of searches|no searches left|searches (for the month )?are exhausted|plan (has )?expired|account (is |has been )?(disabled|deleted|blocked|suspended)/i.test(msg) || st === 401 || st === 403;
  const err = new EngineError('Google results: ' + (msg || 'HTTP ' + st), st, !ours && (st === 429 || st >= 500));
  if (ours) err.kind = 'account';
  throw err;
}
// SerpApi's Account API (serpapi.com/account-api, read on 2 December 2026) is free and is not counted as a search: the
// searches left on the account, the searches of this hour and the plan's hourly limit. null when it cannot be read.
async function serpAccount(opts) {
  try {
    const query = new URLSearchParams({ api_key: env('SERPAPI_API_KEY') });
    const res = await fetch(base('SERPAPI_API_BASE', 'https://serpapi.com') + '/account.json?' + query.toString(), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout((opts && opts.timeoutMs) || 8000) });
    const d = res.ok ? await res.json() : null;
    if (!d || typeof d !== 'object') return null;
    const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
    return { left: num(d.total_searches_left), thisHour: num(d.this_hour_searches), perHour: num(d.account_rate_limit_per_hour) };
  } catch (e) {
    return null;
  }
}
// True when a 429 from SerpApi means that this hour's searches are used (SerpApi's plans allow a number of searches an
// hour, the free plan 50), which passes at the next hour. False when it means that the account has no searches left,
// which the owner has to look at: then e.kind is 'account'. The Account API tells which. Without it, the words of the
// error do; when they name the account, the Account API's own count of this hour's searches can still show the hour.
async function serpHourUsed(e) {
  if (!e || e.status !== 429) return false;
  const a = await serpAccount();
  if (a && a.left !== null && a.left <= 0) { e.kind = 'account'; e.retry = false; return false; }
  if (e.kind === 'account') return !!(a && a.thisHour !== null && a.perHour !== null && a.thisHour >= a.perHour);
  return true;
}
// The lines of an AI answer as SerpApi gives it: paragraphs and headings, then list items (with their titles),
// nested lists, the blocks inside a block, and table rows, in order.
function serpLines(blocks, lines, bullet) {
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue;
    const own = [b.title, b.snippet].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).join(': ');
    if (own) lines.push((bullet ? '- ' : '') + own);
    if (Array.isArray(b.list)) serpLines(b.list, lines, true);
    if (Array.isArray(b.text_blocks)) serpLines(b.text_blocks, lines, false);
    if (Array.isArray(b.table)) for (const row of b.table) if (Array.isArray(row)) lines.push(row.map((c) => String(c)).join(' | '));
  }
  return lines;
}
// Google marks the words it highlights, and SerpApi passes the marks on in the text: "[Highlight start]" and
// "[Highlight end]" (escaped as "\[Highlight start\]" in AI Mode's markdown), with a space on each side. They are
// not part of the answer: they come out, with the spaces they leave before a full stop or a comma.
const serpClean = (t) => String(t || '')
  .replace(/[ \t]*\\?\[Highlight end\\?\][ \t]*(?=[.,;:!?)])/gi, '')
  .replace(/\\?\[Highlight (?:start|end)\\?\][ \t]?/gi, '');
function readSerpAnswer(a, out) {
  if (!a || typeof a !== 'object') return false;
  const md = typeof a.reconstructed_markdown === 'string' ? a.reconstructed_markdown : '';
  out.text = serpClean(md || serpLines(a.text_blocks, []).join('\n')).replace(/\[(\d+)\]\([^)]*\)/g, '').trim();
  for (const r of Array.isArray(a.references) ? a.references : []) if (r && r.link) addSource(out.sources, r.link, r.title);
  return !!out.text;
}
// The search as Google gets it, for the country and language of the site. The Google results of a keyword's AI
// Overview and its related searches are the same request, so the one sent second within an hour is answered from
// SerpApi's cache, which counts no search.
const serpQ = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 700);
function serpWhere(opts) {
  const country = /^[A-Z]{2}$/.test((opts && opts.country) || '') ? opts.country : 'US';
  return { gl: GL[country] || country.toLowerCase(), hl: /^[a-z]{2}$/.test((opts && opts.language) || '') ? opts.language : 'en' };
}
const googleResults = (q, opts) => serpapi(Object.assign({ engine: 'google', q: serpQ(q), device: 'desktop' }, serpWhere(opts)), opts);
// out.searches: how many SerpApi searches the answer took (one more when Google sent its AI Overview late).
async function googleAiSerpapi(kind, prompt, opts) {
  const out = { text: '', sources: [], consulted: [], queries: [], model: kind === 'aio' ? 'google-ai-overview' : 'google-ai-mode', searches: 1 };
  if (kind === 'aio') {
    const d = await googleResults(prompt, opts);
    let a = d.none ? null : d.ai_overview;
    if (a && a.page_token && !(Array.isArray(a.text_blocks) && a.text_blocks.length)) {
      out.searches = 2;
      const more = await serpapi({ engine: 'google_ai_overview', page_token: a.page_token }, opts);
      a = more.none ? null : more.ai_overview;
    }
    if (!readSerpAnswer(a, out)) out.none = true;
  } else {
    const d = await serpapi(Object.assign({ engine: 'google_ai_mode', q: serpQ(prompt) }, serpWhere(opts)), opts);
    if (d.none || !readSerpAnswer(d, out)) out.none = true;
  }
  return out;
}
// The related searches Google shows under the results for a keyword, in Google's order, as SerpApi gives them:
// related_searches[].query, and the names in a block of items ("People also search for").
async function googleRelated(keyword, opts) {
  const d = await googleResults(keyword, opts || {});
  const out = [];
  for (const r of d.none || !Array.isArray(d.related_searches) ? [] : d.related_searches) {
    if (!r || typeof r !== 'object') continue;
    if (typeof r.query === 'string') out.push(r.query);
    for (const it of Array.isArray(r.items) ? r.items : []) {
      const name = it && (typeof it.query === 'string' ? it.query : typeof it.name === 'string' ? it.name : '');
      if (name) out.push(name);
    }
  }
  return out;
}
const googleAnswer = (kind) => (p, o) => (googleSource() === 'serpapi' ? googleAiSerpapi(kind, p, o) : googleAi(kind, p, o));

const RUN = { openai, aio: googleAnswer('aio'), aimode: googleAnswer('aimode'), gemini, perplexity, claude, grok };

async function ask(engine, prompt, opts) {
  if (!RUN[engine]) throw new EngineError('unknown engine ' + engine, 0, false);
  if (!isSetUp(engine)) throw new EngineError(LABEL[engine] + ' is not set up', 0, false);
  const started = Date.now();
  const out = await RUN[engine](String(prompt).slice(0, 1000), opts || {});
  out.ms = Date.now() - started;
  out.text = String(out.text || '').trim();
  out.queries = (out.queries || []).slice(0, 8);
  if (!out.text && !out.none) throw new EngineError('empty answer', 0, true);
  return out;
}

module.exports = { ORDER, LABEL, LONG, PARALLEL, FREE, OPT_IN, LOCATION, COUNTRY_NAME, ANSWER_KEPT, enabled, freeEngines, forLimits, lockedFor, ask, hostOf, googleSource, googleRelated, serpClean, serpAccount, serpHourUsed, EngineError };
