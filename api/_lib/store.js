'use strict';
// Data access on top of kv. Keys:
//   user:{id}             user record (connections hold encrypted Webflow tokens)
//   users:all             set of user ids
//   email:{address}       user id for an email (sign in by email link)
//   login:{sha256}        one-time sign in link, 15 minutes
//   oauth:{sha256}        one authorization request to Webflow (its state value): 10 minutes, read once
//   connchk:{connId}      set for 24 hours each time a connection's token is checked with Webflow
//   site:{id}             site record: project settings, keywords, latest summary per keyword, schedule, site summary
//   sites:all             set of tracked site ids (the scheduler walks this)
//   run:{id}              one check run (keyword questions x engines) with a snapshot of the project
//   rq:{runId}            tasks still to do for a run ("unitId|engine|attempt", unitId = keywordId.q)
//   res:{runId}           hash of results, field "unitId|engine"
//   runs:active           set of run ids with work left
//   hist:{siteId}         run summaries, newest first
//   audit:{siteId}        latest site audit
//   draft:{siteId}:{key}  fix suggestions waiting for review (14 days)
//   report:{token}        siteId for public report links
//   calls:{day}           engine calls made that day (cost guard)
const kv = require('./kv');
const log = require('./log');
const { seal, open, sealedWith, reseal, keyIds, random, sha256, timingEqual } = require('./crypto');
const { limitsFor, QUESTIONS } = require('./plans');

const HISTORY_KEEP = 52;
const RESULTS_KEEP = 8; // runs whose full answers stay readable
const day = (t) => new Date(t || Date.now()).toISOString().slice(0, 10);

/* ---------- users ---------- */
async function getUser(id) { return kv.getJSON('user:' + id); }
async function saveUser(user) {
  user.updatedAt = Date.now();
  const copy = Object.assign({}, user);
  delete copy._limits;
  await kv.setJSON('user:' + user.id, copy);
  await kv.sadd('users:all', user.id);
  if (user.email) await kv.setJSON('email:' + String(user.email).toLowerCase(), { u: user.id });
  return user;
}
async function findUserByEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return null;
  const idx = await kv.getJSON('email:' + e);
  if (idx && idx.u) {
    const u = await getUser(idx.u);
    if (u && String(u.email || '').toLowerCase() === e) return u;
  }
  return null;
}
async function createLoginToken(userId) {
  const t = random(24);
  await kv.setJSON('login:' + sha256(t), { u: userId, at: Date.now() }, 900);
  return t;
}
async function peekLoginToken(t) { return t ? kv.getJSON('login:' + sha256(t)) : null; }
async function consumeLoginToken(t) { return t ? kv.getDelJSON('login:' + sha256(t)) : null; }
async function loginRateOk(email) { return kv.setNX('loginrl:' + String(email).toLowerCase(), { at: Date.now() }, 60); }
async function rateOk(key, max, windowSec) {
  const n = await kv.incr('rl:' + key);
  if (n === 1) await kv.expire('rl:' + key, windowSec);
  return n <= max;
}
async function allUserIds() { return kv.smembers('users:all'); }

/* ---------- authorization requests to Webflow (the OAuth state) ---------- */
const OAUTH_STATE_TTL = 600; // seconds
// Remembers one authorization request: its state value (kept as a hash) and the browser that started it (the hash
// of that browser's sign-in cookie). The record expires on its own after ten minutes.
async function saveOauthState(state, browser) {
  return kv.setNX('oauth:' + sha256(state), { b: sha256(browser), at: Date.now() }, OAUTH_STATE_TTL);
}
// Reads and deletes the record in one operation (GETDEL), so a state value works once. True only when the state
// was issued here, less than ten minutes ago, to the browser that presents it now.
async function takeOauthState(state, browser) {
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(state)) return false;
  const rec = await kv.getDelJSON('oauth:' + sha256(state));
  if (!rec || !rec.b || !rec.at || !browser) return false;
  if (Date.now() - rec.at > OAUTH_STATE_TTL * 1000) return false;
  return timingEqual(rec.b, sha256(String(browser)));
}
// How often Webflow is asked whether a stored token still works: every 20 hours. The passes that ask start at most
// an hour apart, so each token is asked within a day of the time before.
const TOKEN_CHECK_EVERY = 20 * 3600; // seconds
const TOKEN_CHECK_RETRY = 3600; // seconds: when Webflow did not say, the token is asked about again an hour later
// True once in 20 hours for a connection: the moment to ask Webflow whether its token still works.
async function dueForTokenCheck(connId) { return kv.setNX('connchk:' + connId, { at: Date.now() }, TOKEN_CHECK_EVERY); }
// Webflow did not say whether the token works (no answer, an error, a request to slow down): due again in an hour.
async function tokenCheckAgainSoon(connId) { return kv.setJSON('connchk:' + connId, { at: Date.now(), again: true }, TOKEN_CHECK_RETRY); }
// Where the last pass over the stored tokens stopped when it ran out of time ('' when it reached the end).
async function tokenCheckCursor() { const c = await kv.getJSON('conncursor'); return c && typeof c.id === 'string' ? c.id : ''; }
async function setTokenCheckCursor(id) { return id ? kv.setJSON('conncursor', { id, at: Date.now() }, 86400) : kv.del('conncursor'); }

function newUser(info) {
  return {
    id: info.id,
    email: info.email || '',
    name: [info.firstName, info.lastName].filter(Boolean).join(' '),
    plan: 'free',
    createdAt: Date.now(),
    settings: { digest: true, brand: '', reportEmail: info.email || '' },
    connections: [],
    siteIds: []
  };
}
// siteIds: the sites this authorization covered when Webflow was last asked (GET /v2/sites).
function addConnection(user, token, label, siteIds) {
  const conn = { id: random(8), tokenEnc: seal({ t: token }), label: label || '', authorizedAt: Date.now(), siteIds: siteIds || [] };
  user.connections.push(conn);
  delete user.noAccessAt;
  return conn;
}
// How long an account is kept after its last Webflow authorization ended (the app was uninstalled), when it has no
// paid plan: long enough to read what happened and install again. After that the account is deleted (jobs.leftBehind).
const ACCOUNT_KEEP_DAYS = 30;
const ACCOUNT_KEEP_MS = ACCOUNT_KEEP_DAYS * 86400000;
function tokenOf(conn) {
  if (!conn || !conn.tokenEnc) return null;
  const o = open(conn.tokenEnc);
  return o ? o.t : null;
}
function tokenForSite(user, site) {
  const conn = (user.connections || []).find((c) => c.id === site.connectionId);
  return conn ? tokenOf(conn) : null;
}
// True when a connection has a stored token that no key of this deployment opens (see crypto.js). That says nothing
// about Webflow, so it is never a reason to remove the connection or its sites.
function tokenLocked(conn) { return !!(conn && conn.tokenEnc) && tokenOf(conn) === null; }

/* ---------- sites ---------- */
function primaryUrl(meta) {
  const domains = (meta.customDomains || []).map((d) => d.url).filter(Boolean);
  const host = domains[0] || (meta.shortName ? meta.shortName + '.webflow.io' : '');
  const scheme = process.env.SITE_URL_SCHEME || 'https';
  return host ? scheme + '://' + host : '';
}
const bareHost = (u) => String(u || '').replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '').replace(/^www\./i, '').toLowerCase();
// The addresses Webflow serves the site on: its custom domains and its webflow.io address. An AI answer that links
// to one of them counts as a citation. They are read from Webflow and never typed by the user.
function domainsOf(meta) {
  const domains = ((meta && meta.customDomains) || []).map((d) => bareHost(d.url)).filter(Boolean);
  if (meta && meta.shortName) domains.push(String(meta.shortName).toLowerCase() + '.webflow.io');
  return [...new Set(domains)];
}

// Webflow Localization: the site's primary locale (the language AI SEO Deck reads, checks and writes) and the names
// of its other enabled languages. null when Webflow sends no locales.
function localeOf(meta) {
  const l = meta && meta.locales;
  const p = l && l.primary;
  if (!p || !p.id) return null;
  const others = (Array.isArray(l.secondary) ? l.secondary : []).filter((s) => s && s.id && s.enabled !== false);
  return { id: String(p.id), cmsId: String(p.cmsLocaleId || ''), tag: String(p.tag || ''), name: String(p.displayName || p.tag || ''), others: others.map((s) => String(s.displayName || s.tag || s.id)).slice(0, 30) };
}

function newSite(meta, userId, connectionId) {
  const url = primaryUrl(meta);
  return {
    id: meta.id,
    userId,
    connectionId,
    name: meta.displayName || meta.shortName || meta.id,
    shortName: meta.shortName || '',
    domains: (meta.customDomains || []).map((d) => d.url).filter(Boolean),
    url,
    locale: localeOf(meta),
    metaAt: Date.now(), // when the name, addresses and languages above were last read from Webflow
    createdAt: Date.now(),
    tracked: false,
    pausedByUser: false,
    project: { brand: meta.displayName || '', aliases: [], domains: domainsOf(meta), competitors: [], country: '', language: '', ready: false },
    keywords: [], // [{ id, text, questions: [], volume, source, page, at, fixedAt }]
    kw: {}, // latest summary per keyword id (see analyze.keywordSummary) plus { at, runId, trend: [[at, visibility]] }
    sched: { lastRunAt: null, nextRunAt: null, runId: '', lastManualAt: null, firstRunDone: false },
    latest: null,
    audit: null,
    settings: { reportToken: '', digest: true }
  };
}
function refreshMeta(site, meta) {
  site.name = meta.displayName || site.name;
  site.shortName = meta.shortName || site.shortName;
  site.domains = (meta.customDomains || []).map((d) => d.url).filter(Boolean);
  site.url = primaryUrl(meta) || site.url;
  if (meta.locales) site.locale = localeOf(meta);
  const domains = domainsOf(meta);
  if (domains.length && site.project) site.project.domains = domains;
  site.metaAt = Date.now();
  return site;
}
// Sites saved before keywords existed tracked questions ("prompts"): each question becomes a keyword asked as itself.
function normalizeSite(site) {
  if (!site) return site;
  if (!Array.isArray(site.keywords)) {
    site.keywords = (site.prompts || []).map((p) => ({ id: p.id, text: String(p.text || '').toLowerCase().replace(/[?!.]+$/, '').slice(0, 80), questions: [p.text], volume: null, source: 'migrated', page: '', at: p.at || Date.now() }));
  }
  delete site.prompts;
  if (!site.kw || typeof site.kw !== 'object') site.kw = {};
  // The Site health summary of the version that read published websites has no time of a read from Webflow:
  // it goes, so no screen shows a score that did not come from the Webflow API.
  if (site.audit && !site.audit.readAt) site.audit = null;
  return site;
}
async function getSite(id) { return normalizeSite(await kv.getJSON('site:' + id)); }
async function getSites(ids) { return ids && ids.length ? (await kv.mgetJSON(ids.map((id) => 'site:' + id))).filter(Boolean).map(normalizeSite) : []; }
async function saveSite(site) {
  normalizeSite(site);
  site.updatedAt = Date.now();
  await kv.setJSON('site:' + site.id, site);
  if (site.tracked) await kv.sadd('sites:all', site.id); else await kv.srem('sites:all', site.id);
  return site;
}
// Read the latest record, change it, write it back only if it still exists (a removed site stays removed).
async function updateSite(id, fn) {
  const fresh = await getSite(id);
  if (!fresh) return null;
  fn(fresh);
  fresh.updatedAt = Date.now();
  if (!(await kv.setJSONIfExists('site:' + id, fresh))) return null;
  if (fresh.tracked) await kv.sadd('sites:all', id); else await kv.srem('sites:all', id);
  return fresh;
}
async function allSiteIds() { return kv.smembers('sites:all'); }
async function deleteSite(site) {
  const hist = await kv.lrangeJSON('hist:' + site.id, HISTORY_KEEP);
  const runIds = hist.map((h) => h.runId).filter(Boolean);
  if (site.sched && site.sched.runId) runIds.push(site.sched.runId);
  for (const k of Object.values(site.kw || {})) if (k && k.runId && !runIds.includes(k.runId)) runIds.push(k.runId);
  for (const r of runIds) { await kv.del('run:' + r, 'rq:' + r, 'res:' + r); await kv.srem('runs:active', r); }
  if (site.settings && site.settings.reportToken) await kv.del('report:' + site.settings.reportToken);
  await kv.del('site:' + site.id, 'hist:' + site.id, 'audit:' + site.id);
  await kv.srem('sites:all', site.id);
}

// Keeps at most `limit` sites tracked: tracked sites keep their place (oldest first), then sites that
// were waiting for a free slot fill it; sites the user paused stay paused.
async function enforceLimit(user) {
  const limit = limitsFor(user).sites;
  const sites = await getSites(user.siteIds || []);
  const byAge = (a, b) => (a.createdAt || 0) - (b.createdAt || 0);
  const on = sites.filter((s) => s.tracked).sort(byAge);
  const waiting = sites.filter((s) => !s.tracked && !s.pausedByUser && s.project && s.project.ready).sort(byAge);
  let changed = 0;
  for (let i = limit; i < on.length; i++) { await updateSite(on[i].id, (s) => { s.tracked = false; }); changed++; }
  for (let i = 0, free = limit - Math.min(on.length, limit); i < waiting.length && i < free; i++) { await updateSite(waiting[i].id, (s) => { s.tracked = true; }); changed++; }
  return changed;
}

// Removes a Webflow connection (its token is forgotten) and every site that came with it. This is what happens
// when Webflow no longer accepts the token: the app was uninstalled or its access was removed there.
async function removeConnection(user, connId) {
  const conn = (user.connections || []).find((c) => c.id === connId);
  if (!conn) return null;
  user.connections = user.connections.filter((c) => c.id !== connId);
  const sites = await getSites(user.siteIds || []);
  const gone = sites.filter((s) => s.connectionId === connId);
  for (const site of gone) await deleteSite(site);
  user.siteIds = (user.siteIds || []).filter((id) => !gone.some((s) => s.id === id));
  // no authorization left: the day from which the account itself is kept for ACCOUNT_KEEP_DAYS more days
  if (!user.connections.length) user.noAccessAt = Date.now();
  conn._sites = gone.map((s) => s.name);
  return conn;
}
// The in-app Disconnect: the sites of one Webflow authorization leave AI SEO Deck and what is kept about them is
// deleted. The authorization itself stays as it is in Webflow and here, so the sites can be connected again
// without asking Webflow for a new authorization. Access to Webflow ends when the app is uninstalled in Webflow.
async function disconnectSites(user, connId) {
  const conn = (user.connections || []).find((c) => c.id === connId);
  if (!conn) return null;
  const sites = await getSites(user.siteIds || []);
  const gone = sites.filter((x) => x.connectionId === connId);
  for (const site of gone) await deleteSite(site);
  user.siteIds = (user.siteIds || []).filter((id) => !gone.some((x) => x.id === id));
  return { label: conn.label || '', sites: gone.map((x) => x.name) };
}

// Keywords used by all of a user's sites (the plan's keyword limit is a shared pool)
async function keywordCount(user, exceptSiteId) {
  const sites = await getSites(user.siteIds || []);
  return sites.filter((s) => s.id !== exceptSiteId).reduce((a, s) => a + (s.keywords || []).length, 0);
}

// Monthly counters on the user record: keyword checks on demand and free first checks of new keywords.
const monthOf = (t) => new Date(t || Date.now()).toISOString().slice(0, 7);
function usageOf(user, now) {
  const u = user.usage && user.usage.month === monthOf(now) ? user.usage : { month: monthOf(now), rechecks: 0, newChecks: 0 };
  return { month: u.month, rechecks: u.rechecks || 0, newChecks: u.newChecks || 0 };
}
async function addUsage(userId, kind, n, now) {
  const user = await getUser(userId);
  if (!user) return null;
  const u = usageOf(user, now);
  u[kind] = (u[kind] || 0) + n;
  user.usage = u;
  await saveUser(user);
  return u;
}

/* ---------- runs ---------- */
// Google AI Overviews and AI Mode answer searches, so they get the keyword itself; the chat engines get the questions.
const SEARCH_ENGINES = ['aio', 'aimode'];

// keywords: the keywords to check ([{ id, text, questions }]). partial: a check of some keywords only (on demand or new
// keywords); it updates those keywords and leaves the weekly schedule alone.
async function createRun(site, user, engines, reason, keywords, partial) {
  const id = random(10);
  const kws = (keywords || site.keywords || []).map((k) => ({ id: k.id, text: k.text, questions: (k.questions || []).filter(Boolean).slice(0, QUESTIONS) }));
  const units = [];
  for (const k of kws) {
    units.push({ id: k.id + '.k', k: k.id, q: 'k', text: k.text });
    (k.questions.length ? k.questions : [k.text]).forEach((t, i) => units.push({ id: k.id + '.' + i, k: k.id, q: String(i), text: t }));
  }
  const tasks = [];
  for (const u of units) for (const e of engines) if ((u.q === 'k') === SEARCH_ENGINES.includes(e)) tasks.push(u.id + '|' + e + '|0');
  const p = site.project;
  const run = {
    id, siteId: site.id, userId: user.id, at: Date.now(), reason: reason || 'scheduled', status: 'running', partial: !!partial,
    engines, keywords: kws, units, total: tasks.length, lastProgressAt: Date.now(),
    project: { brand: p.brand, aliases: p.aliases || [], domains: p.domains || [], competitors: p.competitors || [], country: p.country || '', language: p.language || '' }
  };
  await kv.setJSON('run:' + id, run);
  for (let i = 0; i < tasks.length; i += 200) await kv.rpush('rq:' + id, ...tasks.slice(i, i + 200));
  await kv.sadd('runs:active', id);
  return run;
}
async function getRun(id) { return id ? kv.getJSON('run:' + id) : null; }
async function saveRun(run) { return kv.setJSON('run:' + run.id, run); }
async function activeRunIds() { return kv.smembers('runs:active'); }
async function takeTasks(runId, n) { return kv.lpopN('rq:' + runId, n); }
async function requeue(runId, ...tasks) { return tasks.length ? kv.rpush('rq:' + runId, ...tasks) : 0; }
async function tasksLeft(runId) { return kv.llen('rq:' + runId); }
async function saveResult(runId, field, result) { return kv.hsetJSON('res:' + runId, field, result); }
async function results(runId) { return runId ? kv.hgetallJSON('res:' + runId) : {}; }
async function resultCount(runId) { return kv.hlen('res:' + runId); }
async function endRun(runId) { await kv.srem('runs:active', runId); await kv.del('rq:' + runId); }
// keep: run ids whose answers are still the latest for some keyword (never deleted here)
async function pushHistory(siteId, entry, keep) {
  await kv.lpushJSON('hist:' + siteId, entry);
  const all = await kv.lrangeJSON('hist:' + siteId, HISTORY_KEEP + 5);
  // Full answers are kept for the latest runs only; older runs keep their summary
  for (const old of all.slice(RESULTS_KEEP)) if (old.runId && !(keep || []).includes(old.runId)) { await kv.del('res:' + old.runId); await kv.del('run:' + old.runId); }
  if (all.length > HISTORY_KEEP) await kv.command('LTRIM', 'hist:' + siteId, '0', String(HISTORY_KEEP - 1));
}
async function history(siteId, n) { return kv.lrangeJSON('hist:' + siteId, n || HISTORY_KEEP); }
// Checks of single keywords are not in the history; their answers expire on their own after 90 days.
async function expireRun(runId, days) {
  const sec = String(Math.round((days || 90) * 86400));
  await kv.expire('res:' + runId, sec);
  await kv.expire('run:' + runId, sec);
}

// Cost guard: at most MAX_DAILY_CALLS engine calls per day across all users.
async function takeCalls(n) {
  const max = parseInt(process.env.MAX_DAILY_CALLS || '', 10) || 1500;
  const key = 'calls:' + day();
  const used = await kv.incrBy(key, n);
  if (used === n) await kv.expire(key, 3 * 86400);
  if (used > max) { await kv.incrBy(key, -n); return false; }
  return true;
}
async function callsToday() { return parseInt((await kv.command('GET', 'calls:' + day())) || '0', 10) || 0; }
// The SerpApi searches of this calendar month, as we count them (an answer counts the searches it took). SerpApi's free
// plan has 250 a month, and counts only searches that succeed and none it answers from its cache, so this count is
// never below SerpApi's own by much.
async function addSerp(n) {
  if (!(n > 0)) return 0;
  const key = 'serp:' + monthOf();
  const used = await kv.incrBy(key, n);
  if (used === n) await kv.expire(key, 40 * 86400);
  return used;
}
async function serpThisMonth() { return parseInt((await kv.command('GET', 'serp:' + monthOf())) || '0', 10) || 0; }
// The SerpApi searches of this clock hour (UTC). SerpApi's plans allow a number of searches an hour (50 on the free
// plan). A check counts a search before it sends it, so calls running at the same time cannot pass the cap together,
// and the hour's count is set to the cap when SerpApi says the hour's searches are used.
const hourOf = (t) => new Date(t || Date.now()).toISOString().slice(0, 13);
function nextHourAt(t) { const d = new Date(t || Date.now()); d.setUTCMinutes(60, 0, 0); return d.getTime(); }
const HOUR_KEEP_S = 2 * 3600;
async function addSerpHour(n) {
  if (!n) return 0;
  const key = 'serph:' + hourOf();
  const used = await kv.incrBy(key, n);
  if (used === n) await kv.expire(key, HOUR_KEEP_S);
  return used;
}
// Counts n searches for this hour when the hour stays within cap; false, with nothing counted, when it would not.
async function takeSerpHour(n, cap) {
  const used = await addSerpHour(n);
  if (used > cap) { await addSerpHour(-n); return false; }
  return true;
}
async function serpThisHour() { return parseInt((await kv.command('GET', 'serph:' + hourOf())) || '0', 10) || 0; }
async function fillSerpHour(cap) { return kv.command('SET', 'serph:' + hourOf(), String(cap), 'EX', String(HOUR_KEEP_S)); }

/* ---------- audits, drafts, reports ---------- */
// Site health results. Only what was read through the Webflow Data API counts: a record left by the version that
// read published websites (before 23 November 2026) is treated as if the site had never been read.
const AUDIT_SOURCE = 'webflow-data-api';
async function getAudit(siteId) {
  const a = await kv.getJSON('audit:' + siteId);
  return a && a.source === AUDIT_SOURCE ? a : null;
}
async function saveAudit(siteId, audit) { return kv.setJSON('audit:' + siteId, audit); }
// Suggestions waiting for the user (kept 14 days). They carry the number of the way they were made: 2 means
// written from what the Webflow API returned. A draft without it was written by the earlier version from a
// published page, and is not shown.
const DRAFT_VERSION = 2;
async function getDraft(siteId, key) {
  const d = await kv.getJSON(`draft:${siteId}:${key}`);
  return d && d.v === DRAFT_VERSION ? d : null;
}
async function saveDraft(siteId, key, value) { return kv.setJSON(`draft:${siteId}:${key}`, Object.assign({}, value, { v: DRAFT_VERSION }), 14 * 86400); }

async function ensureReportToken(site) {
  if (site.settings.reportToken) return site.settings.reportToken;
  const t = random(12);
  await kv.setJSON('report:' + t, { siteId: site.id });
  await updateSite(site.id, (s) => { s.settings.reportToken = t; });
  site.settings.reportToken = t;
  return t;
}
async function siteIdForReport(token) { const r = await kv.getJSON('report:' + token); return r ? r.siteId : null; }
async function deleteReport(token) { return token ? kv.del('report:' + token) : 0; }

async function deleteUser(user) {
  for (const s of await getSites(user.siteIds || [])) if (s.userId === user.id) await deleteSite(s);
  await kv.del('user:' + user.id);
  await kv.srem('users:all', user.id);
  if (user.email) await kv.del('email:' + String(user.email).toLowerCase());
}

async function digestDone(runId) { return !(await kv.setNX('digest:' + runId, { at: Date.now() }, 30 * 86400)); }
async function lock(name, ttl) { return kv.setNX('lock:' + name, { at: Date.now() }, ttl || 55); }
async function unlock(name) { return kv.del('lock:' + name); }

/* ---------- a new SESSION_SECRET (crypto.js) ---------- */
// One account record for rekey, changed in place unless dry. move: SESSION_SECRET_NEXT is set, so tokens that
// SESSION_SECRET opens are encrypted again with it. sig: the legacySig the account is to keep ('' for none).
function rekeyAccount(user, move, sig, dry) {
  const r = { tokens: 0, now: 0, next: 0, unreadable: 0, rekeyed: 0, billing: !!(user.billing && user.billing.subscriptionId), hadSig: false, addSig: false };
  for (const c of user.connections || []) {
    if (!c || !c.tokenEnc) continue;
    r.tokens++;
    const k = sealedWith(c.tokenEnc);
    if (k === 'next') { r.next++; continue; }
    if (!k) { r.unreadable++; continue; }
    r.now++;
    if (!move) continue;
    r.rekeyed++;
    if (!dry) c.tokenEnc = reseal(c.tokenEnc);
  }
  const have = [].concat(user.legacySig || []);
  if (sig && !have.includes(sig)) { r.addSig = true; if (!dry) user.legacySig = have.length ? have.concat(sig) : sig; }
  else r.hadSig = have.length > 0;
  r.changed = r.rekeyed > 0 || r.addSig;
  return r;
}
// /cron/rekey, run on the deployment where SESSION_SECRET is the old secret and SESSION_SECRET_NEXT the new one.
// For every account, each stored Webflow token that the old secret opens is encrypted again with the new one, and
// the account keeps the billing signature its checkouts carried until now (legacySig, as billing.sign made it with
// the old secret), so webhooks of a subscription made before the change still find it once only the new secret is
// left. Every account gets legacySig, also one with no billing data yet: a subscription whose first webhook never
// arrived is matched too. Done work is not done again, so it can run any number of times.
// dry: count, write nothing. A dry run also works without SESSION_SECRET_NEXT: it then counts what this deployment
// can open, which checks a deployment that has the new secret before it takes over.
async function rekey(opts) {
  opts = opts || {};
  const dry = !!opts.dry;
  const keys = keyIds();
  const move = !!(keys.SESSION_SECRET && keys.SESSION_SECRET_NEXT);
  if (!dry && !move) return { error: 'SESSION_SECRET_NEXT must be set and differ from SESSION_SECRET. Nothing was changed.', keyIds: keys };
  if (!dry && !(await lock('rekey', 90))) return { error: 'Another run is going on. Nothing was changed.', keyIds: keys };
  try {
    return (await rekeyWalk(keys, { dry, budgetMs: opts.budgetMs })).out;
  } finally {
    if (!dry) await unlock('rekey');
  }
}
// The accounts in id order, after opts.after when given, until the end or until opts.budgetMs is used. At least one
// account is handled, so every call moves on. Returns the counts that rekey reports, and last: the last account id
// handled.
async function rekeyWalk(keys, opts) {
  const billing = require('./billing');
  const move = !!(keys.SESSION_SECRET && keys.SESSION_SECRET_NEXT);
  const dry = !!opts.dry;
  const started = Date.now();
  const budget = opts.budgetMs != null ? opts.budgetMs : 40000;
  const out = { dry, keyIds: keys, accounts: 0, withBilling: 0, tokens: { total: 0, SESSION_SECRET: 0, SESSION_SECRET_NEXT: 0, unreadable: 0 }, rekeyed: 0, legacySig: { had: 0, added: 0 }, written: 0, gone: 0, done: true };
  let last = opts.after || '';
  let handled = false;
  const ids = (await allUserIds()).slice().sort().filter((id) => !opts.after || id > opts.after);
  for (let i = 0; i < ids.length && out.done; i += 100) {
    const batch = ids.slice(i, i + 100);
    const seen = await kv.mgetJSON(batch.map((id) => 'user:' + id));
    for (let j = 0; j < batch.length; j++) {
      if (handled && Date.now() - started > budget) { out.done = false; break; }
      const id = batch[j];
      handled = true;
      last = id;
      let user = seen[j];
      if (!user) continue;
      const sig = move ? billing.legacySigOf(id) : '';
      // the change is made on the record as it is at this moment, so a change made meanwhile is kept
      if (!dry && rekeyAccount(user, move, sig, true).changed) {
        user = await getUser(id);
        if (!user) { out.gone++; continue; }
      }
      const r = rekeyAccount(user, move, sig, dry);
      out.accounts++;
      if (r.billing) out.withBilling++;
      out.tokens.total += r.tokens;
      out.tokens.SESSION_SECRET += r.now;
      out.tokens.SESSION_SECRET_NEXT += r.next;
      out.tokens.unreadable += r.unreadable;
      out.rekeyed += r.rekeyed;
      if (r.addSig) out.legacySig.added++; else if (r.hadSig) out.legacySig.had++;
      if (dry || !r.changed) continue;
      // SET XX: an account deleted meanwhile is not brought back
      if (await kv.setJSONIfExists('user:' + id, user)) out.written++; else out.gone++;
    }
  }
  return { out, last };
}

// The regular cron's part (the tick), with budgetMs for both parts together. While SESSION_SECRET_NEXT is set, one
// slice of rekey runs from where the last one stopped (rekey:pass). A pass that reaches the end after changing
// something starts a new one; a whole pass that finds nothing left to move sets rekey:done for the new key id, and
// the slices stop. Once an hour each deployment also logs what it can read. The log lines hold counts and key ids
// only, never a secret or a value made from one.
const REKEY_KEEP_S = 30 * 86400;
async function rekeySlice(keys, budgetMs) {
  const kid = keys.SESSION_SECRET_NEXT;
  const finished = await kv.getJSON('rekey:done');
  if (finished && finished.kid === kid) return null;
  if (!(await lock('rekey', 90))) return null; // a run by hand, or another slice, is on it
  try {
    const was = await kv.getJSON('rekey:pass');
    const pass = was && was.kid === kid ? was : { kid, after: '', changed: 0 };
    const { out, last } = await rekeyWalk(keys, { after: pass.after, budgetMs });
    const changed = (pass.changed || 0) + out.rekeyed + out.legacySig.added;
    const slice = { accounts: out.accounts, rekeyed: out.rekeyed, legacySig: { added: out.legacySig.added }, unreadable: out.tokens.unreadable, written: out.written, gone: out.gone, passComplete: out.done, done: false };
    if (!out.done) await kv.setJSON('rekey:pass', { kid, after: last, changed, at: Date.now() }, REKEY_KEEP_S);
    else if (changed) await kv.setJSON('rekey:pass', { kid, after: '', changed: 0, at: Date.now() }, REKEY_KEEP_S);
    else { await kv.setJSON('rekey:done', { kid, at: Date.now() }, REKEY_KEEP_S); await kv.del('rekey:pass'); slice.done = true; }
    log.info('[rekey] slice ' + JSON.stringify(slice));
    return slice;
  } finally {
    await unlock('rekey');
  }
}
// The key ids name the deployment, so the old one and the new one each log once an hour from the same database.
async function rekeyStatus(keys, budgetMs) {
  if (!(await kv.setNX('rekey:status:' + keys.SESSION_SECRET + ':' + (keys.SESSION_SECRET_NEXT || 'none'), { at: Date.now() }, 3600))) return null;
  const next = !!keys.SESSION_SECRET_NEXT;
  const { out } = await rekeyWalk(keys, { dry: true, budgetMs });
  const byKeyId = { [keys.SESSION_SECRET]: out.tokens.SESSION_SECRET };
  if (next) byKeyId[keys.SESSION_SECRET_NEXT] = out.tokens.SESSION_SECRET_NEXT;
  const left = next ? out.rekeyed + out.legacySig.added : 0;
  let done = false;
  if (next) {
    const finished = await kv.getJSON('rekey:done');
    done = !!(finished && finished.kid === keys.SESSION_SECRET_NEXT);
    // something to move came back after the slices stopped (a write that raced one of them): they start again
    if (done && left) { await kv.del('rekey:done'); done = false; }
  }
  const status = { next, keyIds: keys, accounts: out.accounts, withBilling: out.withBilling, tokens: { total: out.tokens.total, byKeyId, unreadable: out.tokens.unreadable }, legacySig: { had: out.legacySig.had, accounts: out.accounts }, left, done, complete: out.done };
  log.info('[rekey] status ' + JSON.stringify(status));
  return status;
}
async function rekeyCron(budgetMs) {
  const out = { slice: null, status: null };
  const keys = keyIds();
  if (!keys.SESSION_SECRET) return out;
  const part = Math.floor((budgetMs || 6000) / 2);
  try {
    if (keys.SESSION_SECRET_NEXT) out.slice = await rekeySlice(keys, part);
    out.status = await rekeyStatus(keys, part);
  } catch (e) {
    log.error('[rekey] cron', e.message);
  }
  return out;
}

module.exports = {
  day, HISTORY_KEEP, RESULTS_KEEP,
  getUser, saveUser, findUserByEmail, createLoginToken, peekLoginToken, consumeLoginToken, loginRateOk, rateOk, allUserIds, saveOauthState, takeOauthState, dueForTokenCheck, tokenCheckAgainSoon, tokenCheckCursor, setTokenCheckCursor, TOKEN_CHECK_EVERY, ACCOUNT_KEEP_DAYS, ACCOUNT_KEEP_MS, newUser, addConnection, tokenOf, tokenForSite, tokenLocked, rekey, rekeyCron,
  primaryUrl, bareHost, domainsOf, localeOf, newSite, normalizeSite, refreshMeta, getSite, getSites, saveSite, updateSite, allSiteIds, deleteSite, enforceLimit, removeConnection, disconnectSites, keywordCount,
  monthOf, usageOf, addUsage, SEARCH_ENGINES, createRun, getRun, saveRun, activeRunIds, takeTasks, requeue, tasksLeft, saveResult, results, resultCount, endRun, pushHistory, history, expireRun, takeCalls, callsToday, addSerp, serpThisMonth, hourOf, nextHourAt, addSerpHour, takeSerpHour, serpThisHour, fillSerpHour,
  getAudit, saveAudit, getDraft, saveDraft, ensureReportToken, siteIdForReport, deleteReport, deleteUser, digestDone, lock, unlock
};
