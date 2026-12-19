'use strict';
const log = require('./log');
// Background work, driven by one cron address (every few minutes) and by the dashboard while a run is open:
// start runs that are due, ask the engines, finish runs (summary, history, email). Nothing here reads or writes a
// Webflow site: Site health is read from Webflow only when the user asks for it (runAudit).
const store = require('./store');
const engines = require('./engines');
const alerts = require('./alerts');
const analyze = require('./analyze');
const health = require('./health');
const wf = require('./webflow');
const email = require('./email');
const { limitsFor, DAY } = require('./plans');
const billing = require('./billing');

const insights = require('./insights');
const STALE_MS = 3 * 60000; // a run with no tasks left and no progress for this long is finished as it is
const MAX_ATTEMPTS = 3;
// An answer cut short by our own time window is tried again with "|w" on its task id, and then only starts
// when the window can give it the full 40 seconds (slow engines such as Google AI Mode or Grok need it).
const FULL_WINDOW_MS = 43000; // 40 seconds for the answer, 3 to spare
const windowRetry = (uid, engine, attempt) => uid + '|' + engine + '|' + attempt + '|w';
const canStartTask = (task, msLeft) => String(task).split('|')[3] !== 'w' || msLeft >= FULL_WINDOW_MS;

const appUrl = () => (process.env.APP_URL || '').replace(/\/+$/, '');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x) => Math.round((x || 0) * 100) + '%';

/* ---------- starting runs ---------- */

// How many of this site's keywords the plan covers now: the plan's pool minus what the user's older tracked sites use.
async function allowedKeywords(site, user, limits) {
  const sites = (await store.getSites(user.siteIds || [])).filter((s) => s.tracked).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  let left = limits.keywords;
  for (const s of sites) {
    const n = (s.keywords || []).length;
    if (s.id === site.id) return Math.max(0, Math.min(n, left));
    left -= n;
  }
  return Math.max(0, Math.min((site.keywords || []).length, left));
}

// Google AI Overviews and AI Mode come through SerpApi, whose plan has a number of searches a month. Scheduled checks
// may use SERPAPI_SCHEDULED_SHARE of them (150 by default, of the free plan's 250); past that, a scheduled check asks
// the other engines only, and the rest of the month stays for the checks people start (first checks, new keywords,
// Check now and Check again), which are never held back.
function scheduledShare() { const n = parseInt(process.env.SERPAPI_SCHEDULED_SHARE || '', 10); return n >= 0 ? n : 150; }
// SerpApi's plans also allow a number of searches an hour (the free plan 50). Checks use at most SERPAPI_HOURLY_CAP of
// them in a clock hour (45 by default). Past that, or when SerpApi itself says the hour's searches are used, the tasks
// of Google AI Overviews and AI Mode wait in the queue for the next hour while the other engines go on: they are not
// tried, not counted as failed, and nobody is alarmed. SerpApi's refusals make a check wait in at most
// SERP_REFUSED_HOURS different hours; after that a refusal fails like any other error, so every check ends.
function serpHourlyCap() { const n = parseInt(process.env.SERPAPI_HOURLY_CAP || '', 10); return n > 0 ? n : 45; }
const usesSerp = (engine) => store.SEARCH_ENGINES.includes(engine) && engines.googleSource() === 'serpapi';
const SERP_REFUSED_HOURS = 3;
async function waitForNextHour(run, e) {
  if (!(await engines.serpHourUsed(e))) return false; // the account has no searches left: the owner is told
  const hours = Array.isArray(run.serpRefused) ? run.serpRefused : [];
  const hour = store.hourOf();
  if (!hours.includes(hour)) {
    if (hours.length >= SERP_REFUSED_HOURS) return false;
    run.serpRefused = hours.concat(hour);
  }
  await store.fillSerpHour(serpHourlyCap());
  log.info('[aiseodeck] SerpApi says this hour\'s searches are used: Google waits for the next hour');
  return true;
}
async function enginesForRun(limits, reason) {
  const list = engines.forLimits(limits);
  if (reason !== 'scheduled' || engines.googleSource() !== 'serpapi' || !list.some((e) => store.SEARCH_ENGINES.includes(e))) return list;
  if ((await store.serpThisMonth()) < scheduledShare()) return list;
  log.info('[aiseodeck] scheduled check without Google: this month\'s SerpApi share for scheduled checks is used');
  return list.filter((e) => !store.SEARCH_ENGINES.includes(e));
}

// opts.keywordIds: check only these keywords (a keyword check on demand, or keywords just added). While another
// check of the site is running they wait and start right after it.
async function startRun(site, user, reason, opts) {
  opts = opts || {};
  const limits = limitsFor(user);
  const list = await enginesForRun(limits, reason);
  if (!list.length) return { error: 'No AI engine is set up yet.' };
  const allowed = (site.keywords || []).slice(0, await allowedKeywords(site, user, limits));
  const only = opts.keywordIds ? allowed.filter((k) => opts.keywordIds.includes(k.id)) : allowed;
  if (!only.length) return { error: opts.keywordIds ? 'This keyword is over your plan\'s keyword limit, so it is not checked.' : 'No keywords to check. Add keywords first, or stay within your plan\'s keyword limit.' };
  if (site.sched && site.sched.runId) {
    if (!opts.keywordIds) return { error: 'A check is already running.' };
    await store.updateSite(site.id, (s) => { s.sched.pendingKw = [...new Set((s.sched.pendingKw || []).concat(only.map((k) => k.id)))]; });
    return { queued: true };
  }
  const partial = !!opts.keywordIds;
  const run = await store.createRun(site, user, list, reason, only, partial);
  await store.updateSite(site.id, (s) => {
    s.sched.runId = run.id;
    s.sched.pendingKw = (s.sched.pendingKw || []).filter((id) => !only.some((k) => k.id === id));
  });
  return { run };
}

/* ---------- when Webflow no longer accepts a token ---------- */
const removedNotice = (removed) => {
  const one = !!(removed._sites && removed._sites.length === 1);
  return 'AI SEO Deck no longer has access to Webflow for ' + (removed.label || 'one authorization') + ': the app was uninstalled or its access was removed in Webflow. Its ' + (one ? 'site was' : 'sites were') + ' deleted from AI SEO Deck with everything kept about ' + (one ? 'it' : 'them') + '. Install the app again to start over.';
};
// added when that was the account's last authorization and it has no paid plan
const KEPT_NOTICE = ' Your account has no Webflow authorization now: it is kept for ' + store.ACCOUNT_KEEP_DAYS + ' days in case you install again, and is deleted after that.';
const paidOrComplimentary = (user) => limitsFor(user).plan !== 'free' || billing.hasLiveSubscription(user);

// Webflow answered 401 to a call made with this connection's token. One question settles what that means:
// GET /v2/token/authorized_by with the same token (`known` skips it when that answer is already at hand).
// Refused there too: the app was uninstalled or its access was removed. From that moment nothing more is asked of
// Webflow with that token: it is forgotten with the connection, and the connection's sites are deleted with all
// that is kept about them. Accepted there: the token works and the 401 was about something else.
async function accessRemoved(user, connId, known) {
  const conn = (user.connections || []).find((c) => c.id === connId);
  if (!conn) return null;
  const token = store.tokenOf(conn);
  // a stored token that no key here opens (store.tokenLocked) was not refused by Webflow: nothing is removed
  const st = known || (token ? await wf.tokenStatus(token) : store.tokenLocked(conn) ? 'locked' : 'revoked');
  if (st !== 'revoked') return null;
  const removed = await store.removeConnection(user, connId);
  if (removed) { user.notice = removedNotice(removed) + (user.noAccessAt && !paidOrComplimentary(user) ? KEPT_NOTICE : ''); await store.saveUser(user); }
  return removed;
}

// What is left of an account after the app was uninstalled everywhere: the Webflow user id, name and email, and the
// settings. With no paid plan and no complimentary access, that account is deleted ACCOUNT_KEEP_DAYS days after its
// last authorization ended. An account that authorizes again in that time starts counting from nothing
// (store.addConnection). Answers true when the account was deleted.
async function leftBehind(id, now) {
  const user = await store.getUser(id); // the record as it is at this moment
  if (!user || (user.connections || []).length || (user.siteIds || []).length || paidOrComplimentary(user)) return false;
  // an account that was already without an authorization when this rule arrived starts its days now
  if (!user.noAccessAt) { user.noAccessAt = now; await store.saveUser(user); return false; }
  if (now - user.noAccessAt < store.ACCOUNT_KEEP_MS) return false;
  await store.deleteUser(user);
  return true;
}

// There is no uninstall webhook, and the checks of this app ask the AI engines, not Webflow. So every stored token
// is asked whether Webflow still accepts it (GET /v2/token/authorized_by) once every 20 hours: that is how an
// uninstall is noticed, within a day, for a site nobody opens.
// A pass starts at most once an hour (the hourly job /cron/tokens, and the tick when it has time left) and stops
// after `budgetMs`. A pass that ran out of time is continued by the next tick from the account it stopped at, so
// every account is reached however many there are. When Webflow did not say whether a token works (no answer, an
// error, a request to slow down), nothing is removed, that token is asked about again an hour later, and the next
// pass waits its hour.
async function checkConnections(now, budgetMs) {
  if (!(await store.lock('conncheck', 3600))) return { asked: 0, removed: 0 };
  const started = Date.now();
  const budget = budgetMs || 8000;
  const out = { asked: 0, removed: 0 };
  const ids = (await store.allUserIds()).slice().sort();
  const from = await store.tokenCheckCursor();
  const order = from ? ids.filter((id) => id > from).concat(ids.filter((id) => id <= from)) : ids;
  let last = '', cut = false, unsure = 0;
  for (const id of order) {
    if (Date.now() - started > budget) { cut = true; break; }
    const seen = await store.getUser(id);
    let whole = true;
    for (const c of (seen && seen.connections) || []) {
      if (Date.now() - started > budget) { whole = false; break; }
      if (!(await store.dueForTokenCheck(c.id))) continue;
      const token = store.tokenOf(c);
      // a stored token that no key here opens (store.tokenLocked): Webflow is not asked and nothing is removed
      if (!token && store.tokenLocked(c)) { out.locked = (out.locked || 0) + 1; continue; }
      const st = token ? await wf.tokenStatus(token) : 'revoked';
      out.asked++;
      if (st === 'unknown') { unsure++; await store.tokenCheckAgainSoon(c.id); continue; }
      if (st !== 'revoked') continue;
      // the record as it is now: it may have changed while Webflow was asked
      const user = await store.getUser(id);
      if (user && (await accessRemoved(user, c.id, 'revoked'))) out.removed++;
    }
    if (!whole) { cut = true; break; }
    if (seen && !(seen.connections || []).length && (await leftBehind(id, now || Date.now()))) out.deleted = (out.deleted || 0) + 1;
    last = id;
  }
  if (cut) {
    await store.setTokenCheckCursor(last || from);
    out.more = true;
    // continue at the next tick, unless Webflow is not answering: then the next pass waits its hour
    if (!unsure) await store.unlock('conncheck');
  } else await store.setTokenCheckCursor('');
  if (unsure) out.unsure = unsure;
  return out;
}

async function scheduleDue(now, max) {
  const ids = await store.allSiteIds();
  const sites = await store.getSites(ids);
  let started = 0;
  let silent = false; // Webflow did not answer about a token in this pass
  for (const site of sites) {
    if (started >= (max || 20)) break;
    if (!site.tracked || !site.project || !site.project.ready || !(site.keywords || []).length) continue;
    if (site.sched.runId) continue;
    if (site.sched.nextRunAt && site.sched.nextRunAt > now) continue;
    const user = await store.getUser(site.userId);
    if (!user) continue;
    // Our checks do not touch Webflow, so an uninstalled app would never be noticed: ask Webflow first.
    // When Webflow does not say (no answer, an error), the check runs all the same, since it asks the AI engines
    // only, and Webflow is not asked again in this pass.
    const token = store.tokenForSite(user, site);
    // a stored token that no key here opens (store.tokenLocked) is not a refusal: the check runs, nothing is removed
    const locked = !token && store.tokenLocked((user.connections || []).find((c) => c.id === site.connectionId));
    const st = locked ? 'locked' : !token ? 'revoked' : silent ? 'unknown' : await wf.tokenStatus(token);
    if (st === 'unknown') silent = true;
    if (st === 'revoked') { await accessRemoved(user, site.connectionId, 'revoked'); continue; }
    const r = await startRun(site, user, site.sched.firstRunDone ? 'scheduled' : 'first');
    if (r.run) started++;
    else await store.updateSite(site.id, (s) => { s.sched.nextRunAt = now + DAY; s.sched.note = r.error; }); // try again tomorrow
  }
  return started;
}

/* ---------- doing the work ---------- */

async function doTask(run, task, deadline) {
  const [uid, engine, attemptRaw] = String(task).split('|');
  const attempt = parseInt(attemptRaw, 10) || 0;
  const unit = (run.units || []).find((u) => u.id === uid);
  const field = uid + '|' + engine;
  if (!unit) return 'skip';
  const serp = usesSerp(engine);
  // this hour's Google searches are used: the task waits in the queue for the next hour (workRun puts it back)
  if (serp && !(await store.takeSerpHour(1, serpHourlyCap()))) return 'later';
  if (!(await store.takeCalls(1))) { if (serp) await store.addSerpHour(-1); await store.requeue(run.id, task); return 'budget'; }
  const timeoutMs = Math.min(40000, Math.max(5000, (deadline || Date.now() + 40000) - Date.now() - 2000));
  const base = { p: uid, k: unit.k, q: unit.q, e: engine };
  try {
    const ans = await engines.ask(engine, unit.text, { country: run.project.country, language: run.project.language, timeoutMs });
    if (ans.searches) {
      await store.addSerp(ans.searches);
      if (serp && ans.searches > 1) await store.addSerpHour(ans.searches - 1); // the first one was counted before the call
    }
    if (ans.none) { // Google showed no AI answer for this search
      await store.saveResult(run.id, field, Object.assign(base, { ok: true, none: true, at: Date.now(), ms: ans.ms, model: ans.model }));
      return 'ok';
    }
    const a = analyze.analyzeAnswer(run.project, ans);
    await store.saveResult(run.id, field, Object.assign(base, { ok: true, at: Date.now(), ms: ans.ms, model: ans.model, text: ans.text.slice(0, engines.ANSWER_KEPT), queries: (ans.queries || []).slice(0, 6) }, a));
    return 'ok';
  } catch (e) {
    // a timeout caused by our own short time window is not the engine's fault: try again without counting it
    if (e.message === 'timed out' && timeoutMs < 40000) { await store.requeue(run.id, windowRetry(uid, engine, attempt)); return 'retry'; }
    // SerpApi refused the search because this hour's searches are used: no attempt is counted, it waits for the next hour
    if (serp && e.status === 429 && (await waitForNextHour(run, e))) return 'later';
    // a refused account (credit ran out, key stopped working) tells the owner and is not tried again in this check
    const kind = await alerts.report(alerts.serviceOf(engine), e, 'answers from ' + (engines.LABEL[engine] || engine));
    if (e.retry && kind !== 'account' && attempt + 1 < MAX_ATTEMPTS) { await store.requeue(run.id, uid + '|' + engine + '|' + (attempt + 1)); return 'retry'; }
    await store.saveResult(run.id, field, Object.assign(base, { ok: false, at: Date.now(), kind, err: String(e.message || e).slice(0, 200) }));
    return 'failed';
  }
}

// Works on one run until the time budget is used or its queue is empty. Engines run in parallel, each
// within its own limit of calls at the same time.
async function workRun(runId, deadline) {
  if (!(await store.lock('run:' + runId, 60))) return { busy: true };
  const out = { ok: 0, failed: 0, retry: 0, budget: false };
  try {
    const run = await store.getRun(runId);
    if (!run || run.status !== 'running') { await store.endRun(runId); return out; }
    const running = new Set();
    const busy = {};
    let queue = [];
    let empty = false;
    const engineOf = (t) => String(t).split('|')[1];
    const free = (t) => (busy[engineOf(t)] || 0) < (engines.PARALLEL[engineOf(t)] || 2);
    // Once this hour's Google searches are used, Google's tasks are set aside here and go back to the queue at the end,
    // so the other engines' tasks behind them are worked on.
    let serpFull = false;
    const parked = [];
    const park = () => { if (serpFull) queue = queue.filter((t) => (usesSerp(engineOf(t)) ? (parked.push(t), false) : true)); };
    for (;;) {
      if (out.budget || deadline - Date.now() < 12000) break; // not enough time left to wait for another answer
      const msLeft = deadline - Date.now();
      // take more when nothing taken can start now (its engine is busy, or it waits for a full window)
      if (!empty && queue.length < 36 && !queue.some((t) => free(t) && canStartTask(t, msLeft))) {
        const more = await store.takeTasks(runId, 12);
        if (!more.length) empty = true; else queue.push(...more);
        park();
      }
      // start what each engine's limit of parallel calls allows
      for (let i = 0; i < queue.length; i++) {
        const engine = engineOf(queue[i]);
        if (!free(queue[i])) continue;
        if (!canStartTask(queue[i], deadline - Date.now())) continue; // waits for a window long enough to finish
        const task = queue.splice(i, 1)[0];
        i--;
        busy[engine] = (busy[engine] || 0) + 1;
        const p = doTask(run, task, deadline).then((r) => {
          if (r === 'ok') out.ok++; else if (r === 'failed') out.failed++; else if (r === 'retry') out.retry++; else if (r === 'budget') out.budget = true;
          else if (r === 'later') { serpFull = true; parked.push(task); }
        }).catch(() => { out.failed++; }).finally(() => { busy[engine]--; running.delete(p); });
        running.add(p);
      }
      if (!running.size) {
        if (!empty && queue.length < 36) continue; // take more tasks
        break; // nothing left that can start in this window: the rest goes back to the queue
      }
      await Promise.race(running); // a slot frees up
      park();
    }
    await Promise.all(running);
    park();
    // tasks taken but not started go back to the queue, and so do Google's tasks that wait for the next hour
    if (queue.length || parked.length) await store.requeue(runId, ...queue, ...parked);
    if (serpFull) {
      out.later = true;
      out.waitUntil = store.nextHourAt();
      // nothing but Google's tasks is left, so there is nothing to do before the next hour
      out.waiting = !queue.length && (await store.tasksLeft(runId)) === parked.length;
      run.serpWait = out.waitUntil;
    }
    if (out.ok || out.failed) run.lastProgressAt = Date.now();
    if (out.ok || out.failed || serpFull) await store.saveRun(run);
  } finally {
    await store.unlock('run:' + runId);
  }
  return out;
}

async function maybeFinish(runId, now) {
  const run = await store.getRun(runId);
  if (!run) { await store.endRun(runId); return false; }
  if (run.status !== 'running') { await store.endRun(runId); return false; }
  const left = await store.tasksLeft(runId);
  if (left > 0) return false;
  const done = await store.resultCount(runId);
  if (done < run.total && now - (run.lastProgressAt || run.at) < STALE_MS) return false; // answers still coming in
  // A worker on this run (an open page or the background job) may have its last answers in flight, taken off
  // the queue: never finish under it, or those answers are lost and the run ends without them.
  if (!(await store.lock('run:' + runId, 60))) return false;
  try {
    if ((await store.tasksLeft(runId)) > 0) return false; // its work went back to the queue
    const fresh = await store.getRun(runId);
    if (!fresh || fresh.status !== 'running') return false;
    if ((await store.resultCount(runId)) < fresh.total && now - (fresh.lastProgressAt || fresh.at) < STALE_MS) return false;
    if (!(await store.lock('finish:' + runId, 90))) return false; // another worker is finishing it
    try {
      await finishRun(fresh, now);
    } finally { await store.unlock('finish:' + runId); }
  } finally { await store.unlock('run:' + runId); }
  return true;
}

// Writes each checked keyword's new summary (and a point on its trend), then adds up the site.
async function finishRun(run, now) {
  now = now || Date.now();
  const res = await store.results(run.id);
  const list = Object.values(res).filter(Boolean);
  const sums = {};
  for (const k of run.keywords || []) sums[k.id] = analyze.keywordSummary(run.project, run.engines, list.filter((r) => r.k === k.id));
  let described = null;
  if (!run.partial) { try { described = await insights.describe(run, list); } catch (e) { log.error('[aiseodeck] insights', e.message); } }
  run.status = 'done';
  run.finishedAt = now;
  run.summary = { keywords: Object.keys(sums).length, ok: list.filter((r) => r.ok && !r.none).length, total: list.length };
  await store.saveRun(run);
  await store.endRun(run.id);
  const user = await store.getUser(run.userId);
  const limits = user ? limitsFor(user) : { everyMs: 7 * DAY };
  let prev = null;
  let pending = [];
  const site = await store.updateSite(run.siteId, (s) => {
    prev = s.latest;
    const ids = new Set((s.keywords || []).map((k) => k.id));
    for (const [id, sum] of Object.entries(sums)) {
      if (!ids.has(id)) continue; // removed while it was being checked
      const trend = (((s.kw[id] && s.kw[id].trend) || []).concat([[now, Math.round(sum.vis * 100)]])).slice(-12);
      s.kw[id] = Object.assign(sum, { at: now, runId: run.id, trend });
    }
    for (const id of Object.keys(s.kw)) if (!ids.has(id)) delete s.kw[id];
    const summary = analyze.siteSummary(s.project, s.keywords, s.kw);
    summary.gaps = insights.gaps(s.keywords, s.kw);
    summary.insights = described || (s.latest && s.latest.insights) || null;
    s.latest = Object.assign({ runId: run.id, at: run.at, finishedAt: now, engines: run.engines, partial: !!run.partial }, summary);
    s.sched.runId = '';
    if (!run.partial) {
      s.sched.lastRunAt = now;
      s.sched.firstRunDone = true;
      s.sched.nextRunAt = now + limits.everyMs;
      delete s.sched.note;
    }
    pending = (s.sched.pendingKw || []).slice();
  });
  if (!site) return null;
  const keep = Object.values(site.kw || {}).map((k) => k.runId).filter(Boolean);
  const l = site.latest;
  if (run.partial) await store.expireRun(run.id, 90);
  else await store.pushHistory(site.id, { runId: run.id, at: run.at, finishedAt: now, score: l.score, mentionRate: l.mentionRate, citationRate: l.citationRate, avgRank: l.avgRank, ok: l.ok, total: l.total, keywords: l.keywords, kwNamed: l.kwNamed, engines: run.engines, reason: run.reason }, keep);
  // keywords added while this check was running
  if (pending.length && user) { try { await startRun(site, user, 'new', { keywordIds: pending }); } catch (e) { log.error('[aiseodeck] pending keywords', e.message); } }
  if (!run.partial && user && user.settings && user.settings.digest && run.reason !== 'manual' && !(await store.digestDone(run.id))) {
    try { await sendDigest(user, site, l, prev); } catch (e) { log.error('[aiseodeck] digest email failed', e.message); }
  }
  return l;
}

function digestHtml(site, s, prev) {
  const url = appUrl() + '/app/site?id=' + encodeURIComponent(site.id);
  const delta = prev && typeof prev.score === 'number' && !prev.partial ? s.score - prev.score : null;
  const kws = (site.keywords || []).filter((k) => site.kw[k.id]);
  const rows = kws.map((k) => ({ k, v: Math.round((site.kw[k.id].vis || 0) * 100), t: site.kw[k.id].trend || [] }))
    .sort((a, b) => b.v - a.v).slice(0, 8)
    .map(({ k, v, t }) => {
      const d = t.length > 1 ? t[t.length - 1][1] - t[t.length - 2][1] : null;
      return `<tr><td style="padding:6px 14px 6px 0;border-top:1px solid #E3E6F2">${esc(k.text)}</td><td style="padding:6px 0;border-top:1px solid #E3E6F2;text-align:right;font-weight:700">${v}%</td><td style="padding:6px 0 6px 10px;border-top:1px solid #E3E6F2;text-align:right;color:${d > 0 ? '#138A5A' : d < 0 ? '#C93C34' : '#6B7194'}">${d == null ? '' : (d > 0 ? '+' : '') + d}</td></tr>`;
    }).join('');
  const top = (s.voice || []).filter((v) => !v.own && v.n > 0).slice(0, 3).map((v) => esc(v.name) + ' (' + pct(v.share) + ')').join(', ');
  return `<div style="font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#0F1433;max-width:560px">
<p style="font-size:13px;color:#5A6080;margin:0 0 6px">AI SEO Deck scheduled check</p>
<h2 style="margin:0 0 8px;font-size:21px">${esc(site.project.brand || site.name)}: visible in ${s.score}% of AI answers${delta == null ? '' : ` (${delta >= 0 ? '+' : ''}${delta})`}</h2>
<p style="font-size:14px;margin:0 0 14px;color:#5A6080">Named by at least one AI engine for ${s.kwNamed || 0} of ${s.keywords || 0} keywords. Your site was cited in ${pct(s.citationRate)} of answers.</p>
${rows ? `<table style="border-collapse:collapse;font-size:14px;margin-bottom:14px;min-width:320px"><tr><th style="text-align:left;font-size:12px;color:#5A6080;padding-bottom:4px">Keyword</th><th style="text-align:right;font-size:12px;color:#5A6080">Visible</th><th></th></tr>${rows}</table>` : ''}
${top ? `<p style="font-size:14px;margin:0 0 14px">Rivals named most: ${top}</p>` : ''}
<p><a href="${esc(url)}" style="display:inline-block;background:#FFE45C;color:#1B1600;padding:10px 16px;border-radius:10px;text-decoration:none;font-weight:700">Open your deck</a></p>
<p style="font-size:12px;color:#5A6080">You get this email after each scheduled check. Turn it off on your Account page in AI SEO Deck.</p></div>`;
}
async function sendDigest(user, site, summary, prev) {
  const to = (user.settings && user.settings.reportEmail) || user.email;
  if (!to) return;
  await email.send({ to, subject: `AI visibility for ${site.project.brand || site.name}: ${summary.score}% of answers`, html: digestHtml(site, summary, prev), text: `AI visibility for ${site.project.brand || site.name}: named in ${summary.score}% of AI answers for ${summary.keywords || 0} keywords, cited in ${pct(summary.citationRate)}. ${appUrl()}/app/site?id=${site.id}` });
}

/* ---------- site health ---------- */
// Reads the site's pages from Webflow (the page list, then the content of each static page) and keeps what to fix.
// It runs only when the user presses the button. A site with more pages than fit in `budgetMs` is read in parts:
// opts.resume continues the read that is not complete yet instead of starting again.
async function runAudit(site, user, budgetMs, opts) {
  const limits = limitsFor(user);
  const token = store.tokenForSite(user, site);
  if (!token) throw new Error('The Webflow connection for this site is missing. Connect again.');
  const before = opts && opts.resume ? await store.getAudit(site.id) : null;
  const resume = before && before.source === 'webflow-data-api' && !before.complete && Date.now() - (before.readAt || 0) < 6 * 3600000 ? before : null;
  // Every Webflow API call of this read is counted by endpoint and kept with the result (audit.api), so Site health
  // can say exactly what it read. A read that continues an earlier one adds its calls to that one's.
  let meta = null;
  const { value: audit, calls } = await wf.record(async () => {
    meta = await wf.getSite(token, site.id);
    const pages = await wf.listPages(token, site.id, 500);
    const fresh = Object.assign({}, site, meta && meta.id ? { url: store.primaryUrl(meta) || site.url, locale: store.localeOf(meta) } : {});
    return health.auditSite(token, fresh, pages, { maxPages: limits.auditPages, budgetMs: budgetMs || 35000, resume });
  });
  audit.api = wf.addTally(resume && resume.api, calls);
  await store.saveAudit(site.id, audit);
  const issues = audit.pages.reduce((a, p) => a + (p.issues || []).length, 0);
  await store.updateSite(site.id, (s) => { s.audit = { at: audit.at, readAt: audit.readAt, score: audit.score, issues, pages: audit.pagesChecked, complete: audit.complete }; if (meta && meta.id) store.refreshMeta(s, meta); });
  return audit;
}

/* ---------- the cron tick ---------- */
// budgetMs: the usual length of a tick. maxMs: the most it may take (the function may run 60 seconds).
async function tick(opts) {
  opts = opts || {};
  const startedAt = Date.now();
  const now = opts.now || startedAt;
  const deadline = startedAt + (opts.budgetMs || 45000);
  if (!(await store.lock('tick', 58))) return { skipped: 'another tick is running' };
  const out = { started: 0, worked: 0, finished: 0 };
  try {
    out.started = await scheduleDue(now, 20);
    let ids = await store.activeRunIds();
    // The run that moved least recently goes first and may use the whole window, so in turn every run gets a
    // window long enough for slow engines (Google AI Mode, Grok), even when scheduling took a few seconds.
    const runs = (await Promise.all(ids.map((id) => store.getRun(id)))).filter(Boolean)
      .sort((a, b) => (a.lastProgressAt || a.at || 0) - (b.lastProgressAt || b.at || 0));
    const workEnd = Math.min(startedAt + (opts.maxMs || 52000), Math.max(deadline, Date.now() + FULL_WINDOW_MS + 1000));
    for (const run of runs) {
      if (Date.now() > workEnd - 15000) break;
      const r = await workRun(run.id, workEnd);
      if (r.budget) { out.budget = true; break; }
      out.worked += (r.ok || 0) + (r.failed || 0);
    }
    for (const id of await store.activeRunIds()) if (await maybeFinish(id, Date.now())) out.finished++;
    // with time left, the look at the stored Webflow tokens (the hourly job /cron/tokens does the same)
    if (!out.budget && Date.now() < deadline - 12000) {
      const c = await checkConnections(now, 8000);
      if (c.asked) out.tokens = c;
    }
    // with time left, one slice of a move to a new SESSION_SECRET and its hourly status line (store.rekeyCron)
    if (Date.now() < deadline - 8000) await store.rekeyCron(6000);
  } finally {
    await store.unlock('tick');
  }
  return out;
}

module.exports = { tick, startRun, enginesForRun, serpHourlyCap, SERP_REFUSED_HOURS, workRun, maybeFinish, finishRun, runAudit, scheduleDue, accessRemoved, checkConnections, leftBehind, removedNotice, allowedKeywords, digestHtml, canStartTask, windowRetry, FULL_WINDOW_MS };
