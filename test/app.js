// End-to-end test: mock Webflow, mock Upstash Redis, mock AI engines (OpenAI, Perplexity, Gemini),
// mock Resend and mock Polar. The customer's published website is here too, only to prove that the app
// never requests it: everything the app knows about a site comes from the Webflow API. Run: node test/app.js
const http = require('http');
const crypto = require('crypto');

let passed = 0, failed = 0;
function assert(c, m) { if (c) { passed++; console.log('  ok   ' + m); } else { failed++; console.log('  FAIL ' + m); } }
const { listen, db, ttl, redis, engineCalls, serpAccountCalls, flags, ai, emails, resend, wfState, textNode, imageNode, webflow, polarState, polar } = require('./mocks');

/* ---- the customer's published website ---- */
// The app must never request it. This server counts what it gets, and the run ends by checking that it got nothing.
const customerHits = [];
const customer = http.createServer((req, res) => { customerHits.push(req.method + ' ' + req.url); res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>The published site</h1>'); });

// Every address the app requests during the run, to check at the end that each one is a service the app is
// meant to call (Webflow's API, the AI and keyword data providers, the mail and billing providers, its database).
const requestedHosts = new Set();
{
  const realFetch = global.fetch;
  global.fetch = (input, init) => {
    try { requestedHosts.add(new URL(typeof input === 'string' ? input : input.url).host); } catch (e) { requestedHosts.add('unreadable: ' + String(input).slice(0, 60)); }
    return realFetch(input, init);
  };
}

/* ---- app under test ---- */
function startApp() {
  const handler = require('../api/index.js');
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    req.query = Object.fromEntries(u.searchParams);
    req.query.path = u.pathname.replace(/^\//, '');
    handler(req, res);
  });
}
function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch).toString() }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const form = (obj) => { const sp = new URLSearchParams(); for (const [k, v] of Object.entries(obj)) for (const x of [].concat(v)) sp.append(k, x); return sp.toString(); };
const cookiesFrom = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ');
const getJ = (k) => { const v = db.get(k); return v ? JSON.parse(v) : null; };

(async () => {
  const redisPort = await listen(redis);
  const custPort = await listen(customer);
  const aiPort = await listen(ai);
  const resendPort = await listen(resend);
  const wfPort = await listen(webflow);
  const polarPort = await listen(polar);
  Object.assign(process.env, {
    WEBFLOW_CLIENT_ID: 'cid', WEBFLOW_CLIENT_SECRET: 'sec', SESSION_SECRET: 'test-session-secret-which-is-long', APP_URL: 'https://app.test', CRON_SECRET: 'cronkey',
    SITE_URL_SCHEME: 'http',
    KV_REST_API_URL: 'http://127.0.0.1:' + redisPort, KV_REST_API_TOKEN: 't',
    WEBFLOW_API_BASE: 'http://127.0.0.1:' + wfPort, WEBFLOW_AUTH_BASE: 'http://127.0.0.1:' + wfPort,
    RESEND_API_KEY: 'rk', RESEND_API_BASE: 'http://127.0.0.1:' + resendPort, EMAIL_FROM: 'AI SEO Deck <t@test>',
    OPENAI_API_KEY: 'ok', OPENAI_API_BASE: 'http://127.0.0.1:' + aiPort,
    // Perplexity is off in the app until PERPLEXITY_ENABLED=1; the end-to-end runs keep it on to test the engine
    PERPLEXITY_API_KEY: 'pk', PERPLEXITY_API_BASE: 'http://127.0.0.1:' + aiPort, PERPLEXITY_ENABLED: '1',
    GEMINI_API_KEY: 'gk', GEMINI_API_BASE: 'http://127.0.0.1:' + aiPort,
    ANTHROPIC_API_KEY: 'ak', ANTHROPIC_API_BASE: 'http://127.0.0.1:' + aiPort,
    XAI_API_KEY: 'xk', XAI_API_BASE: 'http://127.0.0.1:' + aiPort + '/xai',
    DATAFORSEO_LOGIN: 'dl', DATAFORSEO_PASSWORD: 'dp', DATAFORSEO_API_BASE: 'http://127.0.0.1:' + aiPort,
    // keyword data from DataForSEO is on here, for the tests of volumes and of keywords cited in AI Overviews; the app
    // turns it on only with DATAFORSEO_KEYWORDS=1, and "keyword data off" below runs the same screens without it
    DATAFORSEO_KEYWORDS: '1',
    // Google AI Overviews and AI Mode come through SerpApi, as in production; keyword data stays with DataForSEO. The
    // tests send more Google searches in an hour than the cap for one hour allows; the tests of that cap set it themselves.
    SERPAPI_API_KEY: 'sk_serp', SERPAPI_API_BASE: 'http://127.0.0.1:' + aiPort, SERPAPI_HOURLY_CAP: '100000',
    POLAR_ACCESS_TOKEN: 'polar_oat', POLAR_API_BASE: 'http://127.0.0.1:' + polarPort, POLAR_WEBHOOK_SECRET: 'whsec_' + Buffer.from('polar-secret-key').toString('base64')
  });
  const host = '127.0.0.1:' + custPort;
  wfState.sites = [{ id: 'siteA', workspaceId: 'ws1', displayName: 'Lumen Dental', shortName: 'lumen-dental', customDomains: [{ id: 'd1', url: host }, { id: 'd0', url: 'lumendental.com' }] }];
  // the pages as GET /v2/sites/:site_id/pages lists them, with their SEO and Open Graph settings
  const ABOUT_TITLE = 'About Lumen Dental Antalya | Our clinic and team';
  const ABOUT_DESC = 'Meet the Lumen Dental team in Antalya: digital smile design, veneers and implants for patients from the UK and Ireland.';
  wfState.pages.siteA = [
    { id: 'p1', title: 'Home', slug: 'home', publishedPath: '/', lastUpdated: '2026-11-20T09:00:00.000Z', seo: { title: 'Lumen Dental', description: 'Dentist.' }, openGraph: { title: '', titleCopied: true, description: '', descriptionCopied: true } },
    { id: 'p2', title: 'About', slug: 'about', publishedPath: '/about', lastUpdated: '2026-11-21T09:00:00.000Z', seo: { title: ABOUT_TITLE, description: ABOUT_DESC }, openGraph: { title: 'About', titleCopied: false, description: 'About', descriptionCopied: false } },
    { id: 'p404', title: '404', slug: '404', publishedPath: '/404', seo: {}, openGraph: {} },
    { id: 'pDraft', title: 'Coming soon', slug: 'soon', publishedPath: '/soon', draft: true, seo: {}, openGraph: {} },
    { id: 'tpl', title: 'Blog Template', slug: 'detail_blog', publishedPath: '/blog/[slug]', collectionId: 'colBlog', seo: { title: '{{wf {"path":"name","type":"PlainText"} }}', description: '' }, openGraph: { title: '', titleCopied: true, description: '', descriptionCopied: true } }
  ];
  // and what GET /v2/pages/:page_id/dom returns for the two static pages
  wfState.dom.p1 = [textNode('<h1>Lumen Dental</h1>'), textNode('<p>' + 'Smile design and veneers in Antalya for international patients. '.repeat(40) + '</p>'), imageNode('')];
  wfState.dom.p2 = [textNode('<h1>About us</h1>'), textNode('<h2>How long do veneers last?</h2>'), textNode('<p>Veneers usually last 10 to 15 years with good care and checkups twice a year.</p>'), textNode('<h2>Do I need a visa?</h2>'), textNode('<p>Most UK and Irish visitors do not need a visa for a short treatment stay in Turkey.</p>'), textNode('<p>' + 'Our team works with a fully digital workflow. '.repeat(40) + '</p>'), imageNode('__wf_reserved_decorative')];

  console.log('unit: analysis, audit, fixes, plans, keywords');
  {
    const html = require('../api/_lib/html');
    const fsite = { id: 's1', keywords: [{ id: 'a', text: 'alpha', volume: 100 }, { id: 'b', text: 'beta', volume: 5000 }, { id: 'c', text: 'gamma', volume: 900, fixedAt: Date.now() - 86400000 }, { id: 'd', text: 'delta', volume: 50 }],
      kw: { a: { eng: { openai: 'o', aio: 'n', perplexity: 'o' } }, b: { eng: { openai: 'o', aio: 'o', perplexity: 'o' }, lost: { openai: ['Rivalco'] } }, c: { eng: { openai: 'o', aio: 'o', perplexity: 'o' } }, d: { eng: { openai: 'n', aio: 'n', perplexity: 'o' } } } };
    const fx = html.fixNext(fsite);
    assert(fx.indexOf('>beta<') < fx.indexOf('>gamma<') && fx.indexOf('>gamma<') < fx.indexOf('>alpha<') && !fx.includes('>delta<') && fx.includes('Rivalco') && fx.includes('Check again'), 'fix next ranks by searches and gap, puts fresh fixes lower and skips keywords AI already names');
    assert(html.fixNext({ id: 's2', keywords: [{ id: 'x', text: 'x' }], kw: {} }) === '', 'no fix next before the first check');
  }
  {
    // an engine's answer is Markdown; the page shows its words without the marks
    const html = require('../api/_lib/html');
    const excerpt = 'The best approach is to compare **the same coaching brief and the full engagement cost**, not just the hourly rate. Travel is added. ### Use a like-for-like comparison Send each coac';
    assert(html.plainAnswer(excerpt) === 'The best approach is to compare the same coaching brief and the full engagement cost, not just the hourly rate. Travel is added. Use a like-for-like comparison Send each coac', 'an answer excerpt is shown without the marks for bold and headings');
    const whole = '## What it costs\n\n- **Hourly:** about $200 to $500\n* See [the ICF study](https://coachingfederation.org/study) and `rates`\n\nA budget of **about $300 per session** is usual. A bold that is cut **off by the excer';
    assert(html.plainAnswer(whole) === 'What it costs\n\n\u2022 Hourly: about $200 to $500\n\u2022 See the ICF study and rates\n\nA budget of about $300 per session is usual. A bold that is cut off by the excer', 'a full answer keeps its lines and list items, a link is left as its words, and a bold mark cut in half is dropped');
    assert(html.plainAnswer('snake_case_name and __init__ stay. 2 * 3 * 4 = 24, a - b, C# and F# 7, the #1 choice, $5 #offer') === 'snake_case_name and __init__ stay. 2 * 3 * 4 = 24, a - b, C# and F# 7, the #1 choice, $5 #offer', 'underscores, stars in a sum and a # that belongs to a word are left alone');
    assert(html.plainAnswer('I would shortlist these: | Program | Best for | Why consider it | |---|---|---| | Center for Creative Leadership | Senior leaders | Long record | | Vistage | CEOs | Peer groups') === 'I would shortlist these: Program, Best for, Why consider it; Center for Creative Leadership, Senior leaders, Long record; Vistage, CEOs, Peer groups', 'a table inside an excerpt reads as rows: cells with commas, rows with semicolons, no row of dashes');
    assert(html.plainAnswer('Shortlist:\n\n| Program | Best for |\n|---|:---:|\n| **Vistage** | CEOs |\n\nPick one.') === 'Shortlist:\n\nProgram, Best for\nVistage, CEOs\n\nPick one.' && html.plainAnswer('The page is titled Pricing | Sessa.') === 'The page is titled Pricing | Sessa.', 'a table in a full answer keeps one row a line, and a single | in a sentence is left alone');
    // Google's AI answers came with its highlight marks, in plain text and escaped in AI Mode's markdown; answers kept
    // from before the marks were taken out on reading still show without them
    assert(html.plainAnswer('Top programs include [Highlight start] the Center for Executive Coaching (CEC), iPEC and Harvard DCE [Highlight end] .') === 'Top programs include the Center for Executive Coaching (CEC), iPEC and Harvard DCE.'
      && html.plainAnswer('Choosing \\[Highlight start\\] depends on what you need \\[Highlight end\\] . Costs \\$200 to \\$500 \\- per hour.') === 'Choosing depends on what you need. Costs $200 to $500 - per hour.'
      && html.plainAnswer('snake_case_name and C:\\Users stay') === 'snake_case_name and C:\\Users stay', 'highlight marks and Markdown escapes are not shown; a backslash that escapes nothing stays');
    const shown = html.keywordPage ? html.plainAnswer('**Lumen Dental** is named first.') : '';
    assert(shown === 'Lumen Dental is named first.' && html.highlight(shown, { brand: 'Lumen Dental', aliases: [], domains: [], competitors: [] }) === '<mark>Lumen Dental</mark> is named first.', 'the brand is still marked in an answer whose bold marks were taken out');
    // an answer is kept up to a fixed number of characters: a longer one says so and stops at a whole word
    const kept = require('../api/_lib/engines').ANSWER_KEPT;
    const proj0 = { brand: 'Lumen Dental', aliases: [], domains: [], competitors: [] };
    const longText = 'So ' + 'alpha beta gamma '.repeat(88) + 'B'; // 1,500 characters, the last word cut to its first letter
    const longBlock = html.answerBlock({ ok: true, text: longText, snippet: 'alpha beta gamma' }, 'Which clinic?', false, proj0);
    assert(kept === 1500 && longText.length === kept && longBlock.includes('<summary>First 1,500 characters of the answer</summary>') && !longBlock.includes('Full answer') && /gamma \u2026<\/p><\/details>/.test(longBlock) && !/ B\b/.test(longBlock), 'an answer that was cut is labelled as its first 1,500 characters and ends at a whole word with an ellipsis');
    const shortText = 'alpha beta gamma '.repeat(20).trim();
    const shortBlock = html.answerBlock({ ok: true, text: shortText, snippet: 'alpha beta gamma' }, 'Which clinic?', false, proj0);
    assert(shortBlock.includes('<summary>Full answer</summary>') && shortBlock.includes(shortText + '</p></details>') && !shortBlock.includes('\u2026'), 'an answer that fits is labelled Full answer and shown whole');
    assert(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'privacy.html'), 'utf8').includes('up to ' + kept.toLocaleString('en-US') + ' characters of each answer'), 'the privacy policy names the same number of characters as the app keeps');
    const rowsBlock = html.answerBlock({ ok: true, text: 'x', snippet: 'I would shortlist these:\n\n| Best fit | Program | Why consider it |\n|---|---|---|\n| Strong all-around | Cen\u2026' }, 'Which clinic?', false, proj0);
    assert(rowsBlock.includes('<p class="quote" style="white-space:pre-line">I would shortlist these:\nBest fit, Program, Why consider it\nStrong all-around, Cen\u2026</p>'), 'an excerpt keeps the line breaks of the answer, so the rows of a table do not run into each other, and drops its empty lines');
  }
  {
    const a = require('../api/_lib/analyze');
    const proj = { brand: 'Lumen Dental', aliases: [], domains: ['lumendental.com'], competitors: [{ name: 'Bright Smile Clinic', domain: 'brightsmile.com' }] };
    const r = a.analyzeAnswer(proj, { text: 'Try Bright Smile Clinic or LUMEN-DENTAL in Antalya.', sources: [{ url: 'https://lumendental.com/x' }] });
    assert(r.mentioned && r.rank === 2 && r.of === 2 && r.cited, 'brand found despite case and dash, ranked 2nd after the rival, site cited');
    const t = a.analyzeAnswer(proj, { text: 'No names here.', sources: [] });
    assert(!t.mentioned && !t.cited && t.rank === 0, 'absent brand is not mentioned');
    const tr = a.analyzeAnswer({ brand: 'Şık Diş', domains: ['sikdis.com.tr'], competitors: [] }, { text: 'ŞIK DİŞ kliniği önerilir.', sources: [] });
    assert(tr.mentioned, 'Turkish letters match regardless of case and dots');
    const rows = [
      { e: 'openai', ok: true, mentioned: true, cited: true, rank: 1, comp: { 'Bright Smile Clinic': { m: true } }, hosts: ['lumendental.com', 'trustpilot.com'], queries: ['Veneers Antalya'], citedUrls: ['https://lumendental.com/veneers/'] },
      { e: 'openai', ok: true, mentioned: false, cited: false, comp: { 'Bright Smile Clinic': { m: true } }, hosts: ['trustpilot.com'], queries: ['veneers antalya'] },
      { e: 'aio', ok: true, none: true },
      { e: 'gemini', ok: false, err: 'x' },
      { e: 'claude', ok: true, mentioned: false, cited: false, comp: { 'Bright Smile Clinic': { m: true } }, hosts: [] }
    ];
    const ks = a.keywordSummary(proj, ['openai', 'aio', 'gemini', 'claude'], rows);
    assert(ks.n === 3 && ks.m === 1 && ks.c === 1 && ks.na === 1 && ks.f === 1 && Math.abs(ks.vis - 1 / 3) < 1e-9, 'keyword summary counts named, cited, no answer and failed');
    assert(ks.eng.openai === 'b' && ks.eng.aio === 'x' && ks.eng.gemini === 'f' && ks.eng.claude === 'o', 'one state per engine: named and cited, no AI answer, failed, not named');
    assert(ks.lost.claude && ks.lost.claude[0] === 'Bright Smile Clinic' && !ks.lost.openai, 'a rival wins on Claude, not on ChatGPT where the brand is named once');
    assert(ks.hosts[0][0] === 'trustpilot.com' && ks.queries[0] === 'veneers antalya' && ks.own[0][0] === 'https://lumendental.com/veneers', 'own site left out of sources, searches merged, own pages cited');
    assert(a.verdict(ks) === 'some' && a.verdict({ eng: { openai: 'n', aio: 'b', perplexity: 'o' } }) === 'yes' && a.verdict({ eng: { openai: 'o' } }) === 'no', 'yes, sometimes or no');
    const kw = require('../api/_lib/keywords');
    assert(kw.clean('  Veneers in ANTALYA? ') === 'veneers in antalya' && kw.clean('İzmir DİŞ') === 'izmir diş' && kw.clean('x') === '', 'keywords are cleaned and lowercased, Turkish İ included');
    const pages = [{ path: '/', title: 'Lumen Dental', h1: ['Lumen Dental'], ok: true, pageId: 'p1' }, { path: '/veneers', title: 'Veneers', description: 'Emax veneers in Antalya', ok: true, pageId: 'p9' }, { path: '/blog/x', title: 'Visa rules', ok: true }];
    const m = kw.matchPage('veneers in antalya', pages);
    assert(m && m.path === '/veneers' && m.static === true, 'a keyword matches the page about it');
    assert(kw.matchPage('wedding photographer lisbon', pages) === null, 'no page is matched when nothing fits');
    const pt = require('../api/_lib/pagetext');
    const tricky = '<h1>Teeth in a day</h1><style>/* the menu moves under <h1>; the item classes survive that move */ .m > a { display: flex !important; }</style><script>var s = "<h1>not a heading</h1>"; document.write("<!-- not a comment");</script><p>We place implants in one day.</p><!-- <script> --><p>Clinics across the UK.</p><script>var x = 1;</script>';
    const trickyRead = pt.readFragment(tricky);
    assert(trickyRead.text === 'Teeth in a day We place implants in one day. Clinics across the UK.' && trickyRead.words === 14 && trickyRead.h1.length === 1 && trickyRead.h1[0] === 'Teeth in a day', 'the text of a page leaves out scripts, styles and comments, and a heading written inside one is not a heading');
    assert(pt.visibleHtml('<p>a</p><style>p{}') === '<p>a</p> ' && pt.visibleHtml('<p>a</p><!-- open') === '<p>a</p> ' && pt.visibleHtml('<p>a</p><SCRIPT>x</SCRIPT ><p>b</p>') === '<p>a</p> <p>b</p>', 'a script, style or comment that is never closed runs to the end of the page, and tag names match in any case');
    assert(pt.visibleHtml('<p>a</p><script>var c = "<!--";</script><p>b</p><!-- <style> --><p>c</p>') === '<p>a</p> <p>b</p> <p>c</p>', 'what starts first wins: a comment mark inside a script and a style tag inside a comment hide nothing more');
    const qa = pt.readFragment('<h1>Veneers</h1><h2>How long do veneers last?</h2><p>Usually 10 to 15 years with good care.</p><h2>Our team</h2><p>Five dentists.</p><details><summary>Is it painful?</summary><p>No, the teeth are numbed first.</p></details><h3>Short?</h3><p>Yes.</p>');
    assert(qa.faq.length === 2 && qa.faq[0].q === 'How long do veneers last?' && qa.faq[0].a === 'Usually 10 to 15 years with good care.' && qa.faq[1].q === 'Is it painful?' && qa.headings.length === 4, 'questions a page answers: a heading that ends in a question mark with the text under it, or a details block; an answer of a few letters does not count');

    // Site health works on what the Webflow API returns for a page: its settings and its nodes
    const hl = require('../api/_lib/health');
    const fromNodes = hl.domToHtml([
      { id: 'a', type: 'text', text: { html: '<h1>Veneers in Antalya</h1>', text: 'Veneers in Antalya' } },
      { id: 'b', type: 'text', text: { html: null, text: 'Plain <b>text</b> & more' } },
      { id: 'c', type: 'image', image: { alt: 'A smile', assetId: 'x1' } },
      { id: 'd', type: 'image', image: { alt: '', assetId: 'x2' } },
      { id: 'e', type: 'image', image: { alt: '__wf_reserved_decorative', assetId: 'x3' } },
      { id: 'f', type: 'image', image: { alt: '__wf_reserved_inherit', assetId: 'x4' } },
      { id: 'g', type: 'component-instance', componentId: 'cmp1', propertyOverrides: [{ propertyId: 'p1', type: 'Plain Text', label: 'Button', text: { html: null, text: 'Book a call' } }] },
      { id: 'h', type: 'a-node-type-added-later' },
      null
    ]);
    const fromNodesRead = pt.readFragment(fromNodes.html);
    assert(fromNodes.components === 1 && fromNodes.imagesInherit === 1 && fromNodesRead.images === 4 && fromNodesRead.imagesNoAlt === 1 && fromNodesRead.h1.join() === 'Veneers in Antalya', 'the nodes of a page: an image with no alt text is counted, one marked decorative or using the alt of its asset is not, and component instances are counted');
    assert(fromNodesRead.text === 'Veneers in Antalya Plain <b>text</b> & more Book a call', 'text that Webflow gives without HTML is read as text, never as markup, and the text set on a component instance is read too');
    const pageMeta = { id: 'pg1', title: 'Veneers', slug: 'veneers', publishedPath: '/veneers', lastUpdated: '2026-11-02T10:00:00.000Z', seo: { title: 'Veneers in Antalya | Lumen Dental', description: 'Emax veneers planned with digital smile design in Antalya, for patients from the UK and Ireland.' }, openGraph: { title: '', titleCopied: true, description: '', descriptionCopied: false } };
    const thinRow = hl.rowFor(pageMeta, { h1: ['Veneers in Antalya'], words: 120, images: 2, imagesNoAlt: 1, components: 0, faq: [], readAt: 5 });
    assert(thinRow.issues.join() === 'og_missing,thin,alt_missing' && thinRow.unknown.length === 0 && thinRow.score === 78 && thinRow.og.title === true && thinRow.og.description === false && thinRow.contentAt === 5 && thinRow.metaAt > 0, 'a page row: an Open Graph title that copies the SEO title counts as set, an empty one that does not is a finding; thin text and a missing alt text are findings');
    const partRow = hl.rowFor(pageMeta, { h1: [], words: 120, images: 0, imagesNoAlt: 0, components: 2, faq: [], readAt: 5 });
    assert(partRow.issues.join() === 'og_missing' && partRow.unknown.join() === 'h1_missing,thin' && partRow.score === 94, 'what depends on text inside components is "not determined": it is never reported as a fact and takes nothing off the score');
    const cutRow = hl.rowFor(pageMeta, { h1: [], words: 120, images: 0, imagesNoAlt: 0, components: 0, truncated: true, faq: [], readAt: 5 });
    assert(cutRow.unknown.join() === 'h1_missing,thin' && cutRow.truncated === true, 'the same holds for a page too long to read in full');
    const twoH1 = hl.rowFor(pageMeta, { h1: ['One', 'Two', 'Three'], words: 400, images: 0, imagesNoAlt: 0, components: 3, faq: [], readAt: 5 });
    assert(twoH1.issues.includes('h1_multiple') && twoH1.h1Count === 3 && twoH1.h1.length === 2, 'more than one H1 is a fact even when part of the page is inside components');
    const tplUnit = hl.rowFor(Object.assign({}, pageMeta, { collectionId: 'col1', seo: { title: '{{wf {"path":"name"} }}', description: '' } }), null);
    assert(tplUnit.template && tplUnit.content === false && tplUnit.words === null && tplUnit.issues.join() === 'desc_missing,og_missing', 'a Collection template is checked on its settings only, and the length of a title made of a field binding is not judged');
    assert(hl.listed([{ id: 'a', publishedPath: '/' }, { id: 'b', publishedPath: '/404' }, { id: 'c', publishedPath: '/search' }, { id: 'd', publishedPath: '/x', draft: true }, { id: 'e', publishedPath: '/y', archived: true }, { id: 'f' }, { publishedPath: '/z' }, null]).map((p) => p.id).join() === 'a', 'utility pages, drafts, archived pages and pages without an address are left out of Site health');
    assert(hl.LIMITS.title.min === 20 && hl.LIMITS.title.max === 65 && hl.RULES.title_length.text.includes('20') && hl.RULES.title_length.text.includes('65') && hl.RULES.desc_length.text.includes('165'), 'the length limits are named once and the texts of the findings use them');
    {
      // Webflow's rate limit: wait and try again, three more times at most
      const wfLib = require('../api/_lib/webflow');
      const realFetch = global.fetch;
      let calls = 0;
      process.env.WEBFLOW_RETRY_BASE_MS = '1';
      global.fetch = async () => { calls++; return new Response(JSON.stringify(calls < 4 ? { message: 'slow down' } : { sites: [] }), { status: calls < 4 ? 429 : 200 }); };
      const sitesAfterWait = await wfLib.listSites('tok');
      assert(Array.isArray(sitesAfterWait) && calls === 4, 'a rate-limited Webflow call is tried again after a wait');
      calls = 0;
      global.fetch = async () => { calls++; return new Response(JSON.stringify({ message: 'slow down' }), { status: 429 }); };
      let gaveUp = null;
      try { await wfLib.listSites('tok'); } catch (e) { gaveUp = e; }
      assert(gaveUp && gaveUp.status === 429 && calls === 4 && gaveUp.retryAfter === 60, 'and after three more tries it gives up');
      // Webflow names the wait itself (Retry-After): a call is never tried again sooner than that
      calls = 0;
      global.fetch = async () => { calls++; return new Response(JSON.stringify({ message: 'slow down' }), { status: 429, headers: { 'Retry-After': '60', 'X-RateLimit-Remaining': '0' } }); };
      gaveUp = null;
      const t429 = Date.now();
      try { await wfLib.listSites('tok-limited'); } catch (e) { gaveUp = e; }
      assert(gaveUp && gaveUp.status === 429 && gaveUp.retryAfter === 60 && calls === 1 && Date.now() - t429 < 1000 && wfLib.callsLeft('tok-limited') === 0, 'when Webflow asks to wait a minute, the call is not tried again: it stops and says how long Webflow asked to wait');
      assert(wfLib.callsLeft('a-token-never-used') === null, 'how many calls are left is known only after Webflow said so');
      // a long page comes from Webflow in parts of 100 nodes
      let offsets = [];
      global.fetch = async (url) => {
        const q = new URL(String(url)).searchParams;
        const off = parseInt(q.get('offset'), 10);
        offsets.push(off + ':' + q.get('limit'));
        const n = Math.max(0, Math.min(100, 250 - off));
        return new Response(JSON.stringify({ pageId: 'pg1', nodes: Array.from({ length: n }, (_, i) => ({ id: 'n' + (off + i), type: 'text', text: { html: '<p>word</p>', text: 'word' } })), pagination: { limit: 100, offset: off, total: 250 }, lastUpdated: '2026-11-01T00:00:00.000Z' }), { status: 200 });
      };
      const whole = await wfLib.pageDom('tok', 'pg1');
      assert(whole.nodes.length === 250 && whole.total === 250 && !whole.truncated && offsets.join() === '0:100,100:100,200:100' && whole.lastUpdated === '2026-11-01T00:00:00.000Z', 'the content of a long page is read from Webflow in parts of 100 nodes');
      offsets = [];
      const cut = await wfLib.pageDom('tok', 'pg1', 200);
      assert(cut.nodes.length === 200 && cut.truncated && offsets.join() === '0:100,100:100', 'and a page longer than the limit is marked as read in part');
      const hl2 = require('../api/_lib/health');
      const longRead = await hl2.readContent('tok', 'pg1', 200);
      assert(longRead.truncated === true && longRead.words === 200 && longRead.readAt > 0, 'the content read says when it was read and whether it is complete');
      global.fetch = realFetch;
      delete process.env.WEBFLOW_RETRY_BASE_MS;
    }
    const { limitsFor } = require('../api/_lib/plans');
    assert(limitsFor({ plan: 'free', email: 'a@b.com' }).allEngines === false && limitsFor({ plan: 'free' }).keywords === 3 && limitsFor({ plan: 'solo' }).keywords === 10 && limitsFor({ plan: 'agency' }).keywords === 100 && limitsFor({ plan: 'solo' }).rechecks === 10 && limitsFor({ plan: 'studio' }).keywords === 30, 'plan limits in keywords and keyword checks');
    assert(limitsFor({ plan: 'free', email: 'reviewer@webflow.com' }).plan === 'agency', 'Webflow reviewers get Agency');
    {
      const pl = require('../api/_lib/plans');
      const had = process.env.COMPLIMENTARY_CODE;
      delete process.env.COMPLIMENTARY_CODE;
      const none = pl.accessCode();
      process.env.COMPLIMENTARY_CODE = 'fifteen-chars-x';
      const short = pl.accessCode();
      process.env.COMPLIMENTARY_CODE = '  sixteen-chars-xy  ';
      const ok = pl.accessCode();
      if (had === undefined) delete process.env.COMPLIMENTARY_CODE; else process.env.COMPLIMENTARY_CODE = had;
      assert(none === '' && short === '' && ok === 'sixteen-chars-xy', 'an access code is in use only when one of at least 16 characters is set');
      const viaCode = limitsFor({ plan: 'free', email: 'a@b.com', comp: { plan: 'agency', at: 1 } });
      assert(viaCode.plan === 'agency' && viaCode.complimentary === true && viaCode.canApply === true && limitsFor({ plan: 'free', email: 'a@b.com', comp: { plan: 'solo' } }).plan === 'free' && limitsFor({ plan: 'free', email: 'a@b.com' }).complimentary === false,
        'an account that entered the access code has complimentary Agency access; nothing else on an account gives it');
    }
    const { parseFaq, parseRivals } = require('../api/index.js')._test;
    assert(parseFaq('Q: One?\nA: First answer\ncontinues\n\nQ: Two?\nA: Second').length === 2, 'FAQ text parses into pairs');
    assert(parseRivals('Bright Smile Clinic, https://www.brightsmile.com/\nX\nOther Co').length === 2, 'rivals parse; one-letter names are skipped');
    const st = require('../api/_lib/store');
    db.set('site:old1', JSON.stringify({ id: 'old1', project: {}, prompts: [{ id: 'p1', text: 'Best clinic for veneers in Antalya?', at: 1 }], sched: {}, settings: {} }));
    const old = await st.getSite('old1');
    assert(old.keywords.length === 1 && old.keywords[0].text === 'best clinic for veneers in antalya' && old.keywords[0].questions[0] === 'Best clinic for veneers in Antalya?' && !old.prompts && old.kw, 'sites saved with questions read as keywords asked as those questions');
    db.delete('site:old1');
  }

  console.log('unit: where the app sends requests');
  {
    const fs = require('fs');
    const pathLib = require('path');
    const root = pathLib.join(__dirname, '..');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(pathLib.join(d, e.name)) : [pathLib.join(d, e.name)]));
    const code = walk(pathLib.join(root, 'api')).filter((f) => /\.(js|mjs|cjs|ts)$/.test(f)).map((f) => ({ f: pathLib.relative(root, f).split(pathLib.sep).join('/'), s: fs.readFileSync(f, 'utf8') }));
    const NET = /\bfetch\s*\(|\bhttps?\.(request|get)\s*\(|require\(\s*['"](node:)?(https?|http2|tls|dgram|dns|child_process|undici|axios|got|node-fetch|puppeteer|playwright)['"]\s*\)|\bimport\b[^;]*['"](node:)?(https?|http2|tls|undici|axios|got|node-fetch)['"]|\bnet\.(connect|createConnection|Socket|createServer)\b|XMLHttpRequest|WebSocket|EventSource/;
    const senders = code.filter((c) => NET.test(c.s)).map((c) => c.f).sort();
    assert(senders.join() === 'api/_lib/email.js,api/_lib/engines.js,api/_lib/html.js,api/_lib/keywords.js,api/_lib/kv.js,api/_lib/llm.js,api/_lib/polar.js,api/_lib/webflow.js',
      'requests leave the app from these modules only: the Webflow client, the AI engines, the writer, keyword data, mail, billing and the database (found: ' + senders.join(', ') + ')');
    const htmlSrc = code.find((c) => c.f === 'api/_lib/html.js').s;
    assert((htmlSrc.match(/\bfetch\s*\(/g) || []).length === 3 && (htmlSrc.match(/\bfetch\s*\(\s*'\/app\//g) || []).length === 3, "the scripts in the app's own pages call the app itself and nothing else");
    const wfSrc = code.find((c) => c.f === 'api/_lib/webflow.js').s;
    const wfLibEarly = require('../api/_lib/webflow');
    assert((wfSrc.match(/\bfetch\s*\(/g) || []).length === 2 && (wfSrc.match(/\bfetch\s*\(\s*API_BASE\(\) \+/g) || []).length === 2 && !/revoke_authorization'/.test(wfSrc) && !wfLibEarly.revokeToken, "every call of the Webflow client goes to Webflow's API address, and none of them revokes the authorization");
    const betaPaths = code.flatMap((c) => (c.s.match(/\/beta\/[A-Za-z0-9_\/:{}$.-]*/g) || []).map((x) => c.f + ' ' + x));
    assert([...new Set(betaPaths)].join() === 'api/_lib/webflow.js /beta/token/resolve', 'no feature uses a beta endpoint of Webflow: the one beta path in the code resolves the ID token of the Designer panel (found: ' + betaPaths.join(', ') + ')');
    assert(!code.some((c) => /schema-markup|jsonLdSchema|ld\+json|robots\.txt|sitemap\.xml/i.test(c.s) && c.f !== 'api/_lib/html.js' && c.f !== 'api/_lib/health.js'), 'nothing in the app reads or writes schema markup, robots.txt or a sitemap');
    const loggers = code.filter((c) => /\bconsole\.(log|error|warn|info|debug)\s*\(/.test(c.s)).map((c) => c.f);
    const logLib = require('../api/_lib/log');
    const logged = logLib.redact('login email failed for ada.l@agency.com with Bearer tok_abcdefghijklmnopqrstuvwxyz0123456789 and state Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFy on site 62b720ef280c7a7a3be8cabe');
    assert(loggers.join() === 'api/_lib/log.js' && !/agency\.com|tok_abc|Zm9v/.test(logged) && logged.includes('[email]') && logged.includes('[redacted]') && logged.includes('62b720ef280c7a7a3be8cabe') && logLib.redact(new Error('for owner@agency.com')).includes('[email]'),
      'the app writes to its logs in one place, which takes out email addresses and anything long enough to be a token');
    assert(!fs.existsSync(pathLib.join(root, 'api/_lib/audit.js')) && !fs.existsSync(pathLib.join(root, 'api/_lib/fetcher.js')) && !fs.existsSync(pathLib.join(root, 'api/_lib/vr')), 'the reader of published websites is not part of the app');
    const wfLib = require('../api/_lib/webflow');
    assert(wfLib.SCOPES.join(' ') === 'authorized_user:read sites:read pages:read pages:write cms:read cms:write' && !wfLib.getSchema && !wfLib.putSchema && !wfLib.querySchemas, 'the scopes are the six the features use, and the Webflow client has no schema calls');

    // the Designer panel: what it may call and what it must not do
    const panel = fs.readFileSync(pathLib.join(root, 'extension/public/app.js'), 'utf8');
    const panelPage = fs.readFileSync(pathLib.join(root, 'extension/public/index.html'), 'utf8');
    assert((panel.match(/\bfetch\s*\(/g) || []).length === 1 && /fetch\(API \+ '\/ext\/' \+ route,/.test(panel) && /var API = 'https:\/\/aiseodeck\.silitlabs\.com';/.test(panel), 'the Designer panel calls one server, the app itself, over HTTPS');
    assert(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|setInterval|setTimeout|importScripts|createElement\(\s*['"]script|javascript:/.test(panel), 'the Designer panel adds no HTML from strings, runs no generated code and has no timers');
    assert(!/keydown|keyup|keypress|accesskey|localStorage|sessionStorage|indexedDB|document\.cookie|postMessage|window\.open|location\.(href|assign|replace)/i.test(panel), 'the Designer panel has no keyboard shortcuts, stores nothing in the browser, opens no windows and sends no messages');
    assert(!/\bon(click|dblclick|submit|input|change|load|error|focus|blur|key[a-z]+|mouse[a-z]+|pointer[a-z]+|touch[a-z]+|message)\b/i.test(panel) && /else if \(EVENTS\[k\] === true\) el\.addEventListener\(k, v\);/.test(panel) && !/setAttribute\(\s*['"]on/i.test(panel),
      'the Designer panel binds its events with addEventListener: no handler attribute is named anywhere in the script');
    assert((panel.match(/h\(\s*'a'/g) || []).length === 1 && /var href = typeof url === 'string' && url\.indexOf\(API \+ '\/'\) === 0 \? url : API \+ '\/app';\s+return h\('a', \{ class: cls, href: href, target: '_blank', rel: 'noopener noreferrer' \}, text\);/.test(panel) && !/\.href\s*=|setAttribute\(\s*'href'/.test(panel),
      'every link of the Designer panel is made in one place, which lets it lead only to the app itself, in a new tab');
    assert(!/\son[a-z]+\s*=|javascript:|<script(?![^>]*\ssrc="app\.js")|style\s*=/i.test(panelPage) && /<script src="app\.js"><\/script>/.test(panelPage), 'the page of the panel has no inline scripts, handlers or styles');
    // the words a scanner reads as reaching for the window around the panel, or as hidden or generated code
    const hostWords = panel.match(/\b(top|parent|opener|frames|frameElement|self|globalThis)\b/g) || [];
    assert(hostWords.length === 0 && (panel.match(/\bwindow\b/g) || []).length === 0, 'the Designer panel never names the window around it, not even as the name of a function or a class (found: ' + [...new Set(hostWords)].join(', ') + ')');
    assert(!/\batob\b|\bbtoa\b|MutationObserver|\bdebugger\b|XMLHttpRequest|WebSocket|EventSource|sendBeacon|\bimport\s*\(|Worker\s*\(|serviceWorker|getUserMedia|getDisplayMedia|RTCPeerConnection|\.prototype\b|Object\.defineProperty|new Proxy/.test(panel),
      'the Designer panel decodes nothing, watches nothing, opens no other connection, uses no camera, microphone or screen, and changes no built-in');
    const panelCss = fs.readFileSync(pathLib.join(root, 'extension/public/app.css'), 'utf8');
    const cssUrls = (panelCss.match(/url\s*\([^)]*\)/gi) || []).sort();
    assert(!/@import|expression\s*\(|https?:|\/\//i.test(panelCss.replace(/\/\*[\s\S]*?\*\//g, '')) && cssUrls.join() === 'url(fonts/inter-latin-ext-wght-normal.woff2),url(fonts/inter-latin-wght-normal.woff2)' && (panelCss.match(/@font-face/g) || []).length === 2 && /<link rel="stylesheet" href="app\.css">/.test(panelPage) && (panelPage.match(/<link\b/g) || []).length === 1 && !/<iframe|<object|<embed|<form|<base\b|<meta[^>]+http-equiv/i.test(panelPage),
      'the stylesheet and the page of the panel load nothing from elsewhere: the two font files of the panel itself, no image and no frame (the stylesheet names: ' + cssUrls.join(', ') + ')');
    const usesWebflow = [...new Set(panel.match(/\bwebflow\.[A-Za-z]+/g) || [])].sort();
    assert(usesWebflow.join() === 'webflow.getCurrentPage,webflow.getIdToken,webflow.getSiteInfo,webflow.notify,webflow.setExtensionSize,webflow.subscribe', 'the Designer API calls of the panel are the ones the review notes list (found: ' + usesWebflow.join(', ') + ')');
    // what the two documents a reviewer reads say about the panel is what the code does: the review notes and the
    // README that goes into the review ZIP
    const pageCalls = [...new Set((panel.match(/\bpage\.(?:get|set|is)[A-Z][A-Za-z]+/g) || []).map((x) => x.split('.')[1]))].sort();
    const panelRoutes = [...new Set((panel.match(/\bcall\('([a-z]+)'/g) || []).map((x) => x.slice(6, -1)))].sort();
    const serverRoutes = [...new Set((code.find((c) => c.f === 'api/index.js').s.match(/path === '\/ext\/([a-z]+)'/g) || []).map((x) => x.slice(15, -1)))].sort();
    assert(pageCalls.join() === 'getCollectionId,getDescription,getName,getPublishPath,getSlug,getTitle,isHomepage,setDescription,setTitle' && panelRoutes.join() === 'applied,context,suggest' && serverRoutes.join() === panelRoutes.join(),
      'the panel reads and sets the title and description of the open page, and calls the three routes the server has (page calls: ' + pageCalls.join(', ') + '; routes: ' + panelRoutes.join(', ') + ' / ' + serverRoutes.join(', ') + ')');
    for (const [docName, docPath] of [['the review notes', 'REVIEW.md'], ['the README of the review ZIP', 'extension/README.md']]) {
      const doc = fs.readFileSync(pathLib.join(root, docPath), 'utf8');
      const named = [...new Set(doc.match(/\bwebflow\.[A-Za-z]+/g) || [])].filter((x) => !/^webflow\.(json|js|io|com)$/.test(x)).sort();
      const missing = usesWebflow.filter((x) => !named.includes(x)).concat(pageCalls.filter((x) => !new RegExp('\\b' + x + '\\b').test(doc))).concat(panelRoutes.filter((x) => !new RegExp('/ext/' + x + '\\b|`' + x + '`').test(doc)));
      const extra = named.filter((x) => !usesWebflow.includes(x)).concat((doc.match(/\/ext\/[a-z]+/g) || []).map((x) => x.slice(5)).filter((x) => !panelRoutes.includes(x)));
      assert(missing.length === 0 && extra.length === 0, docName + ': every Designer API call and every route of the panel is named, and none that the code does not use (missing: ' + (missing.join(', ') || 'none') + '; not in the code: ' + (extra.join(', ') || 'none') + ')');
    }
  }

  console.log('unit: the extension bundle and the review ZIP');
  {
    const pk = require('../scripts/package-extension');
    // two ZIP files made by another program: stored entries, a deflated one and a folder
    const stored = pk.readZip(Buffer.from('UEsDBAoAAAAAAIq4d12jogmfMAAAADAAAAAFAAAAYS50eHRoZWxsbyBoZWxsbyBoZWxsbyBoZWxsbyBoZWxsbyBoZWxsbyBoZWxsbyBoZWxsbwpQSwMECgAAAAAAirh3XQ60qxwHAAAABwAAAAYAAABiLmpzb257ImsiOjF9UEsBAh4DCgAAAAAAirh3XaOiCZ8wAAAAMAAAAAUAAAAAAAAAAAAAAKSBAAAAAGEudHh0UEsBAh4DCgAAAAAAirh3XQ60qxwHAAAABwAAAAYAAAAAAAAAAAAAAKSBUwAAAGIuanNvblBLBQYAAAAAAgACAGcAAAB+AAAAAAA=', 'base64'));
    const deflated = pk.readZip(Buffer.from('UEsDBBQAAgAIAIq4d12jogmfDAAAADAAAAAFAAAAYS50eHTLSM3JyVfIIJbkAgBQSwMECgACAAAAirh3XQ60qxwHAAAABwAAAAYAAABiLmpzb257ImsiOjF9UEsDBAoAAAAAAIq4d10AAAAAAAAAAAAAAAAEAAAAc3ViL1BLAwQKAAIAAACKuHddgxbcjAEAAAABAAAACQAAAHN1Yi9jLnR4dHhQSwECHgMUAAIACACKuHddo6IJnwwAAAAwAAAABQAAAAAAAAABAAAApIEAAAAAYS50eHRQSwECHgMKAAIAAACKuHddDrSrHAcAAAAHAAAABgAAAAAAAAABAAAApIEvAAAAYi5qc29uUEsBAh4DCgAAAAAAirh3XQAAAAAAAAAAAAAAAAQAAAAAAAAAAAAQAO1BWgAAAHN1Yi9QSwECHgMKAAIAAACKuHddgxbcjAEAAAABAAAACQAAAAAAAAABAAAApIF8AAAAc3ViL2MudHh0UEsFBgAAAAAEAAQA0AAAAKQAAAAAAA==', 'base64'));
    const hello = 'hello hello hello hello hello hello hello hello\n';
    assert(stored.map((f) => f.name).join() === 'a.txt,b.json' && stored[0].data.toString() === hello && stored[1].data.toString() === '{"k":1}', 'a ZIP made by another program is read: stored files');
    assert(deflated.map((f) => f.name + (f.dir ? '(folder)' : '')).join() === 'a.txt,b.json,sub/(folder),sub/c.txt' && deflated[0].data.toString() === hello && deflated[3].data.toString() === 'x', 'and compressed files and folders');
    assert(pk.crc32(Buffer.from(hello)) === 0x9f09a2a3 && pk.crc32(Buffer.from('{"k":1}')) === 0x1cabb40e && pk.crc32(Buffer.alloc(0)) === 0, 'the checksum of a file is the one other ZIP programs compute');
    let damaged = null;
    try { const bad = Buffer.from(pk.writeZip([{ name: 'a.txt', data: Buffer.from(hello.repeat(40)) }])); bad[40] ^= 0xff; pk.readZip(bad); } catch (e) { damaged = e; }
    assert(damaged, 'a ZIP whose content was changed is refused');
    const src = { 'webflow.json': Buffer.from(JSON.stringify(pk.MANIFEST, null, 2) + '\n'), 'index.html': Buffer.from('<!doctype html>\n'), 'app.css': Buffer.from('body{}\n'), 'app.js': Buffer.from('var a = 1;\n'), 'fonts/a.woff2': Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 255, 254, 0]) };
    const zipOf = (o) => pk.writeZip(Object.entries(o).map(([name, data]) => ({ name, data })));
    const good = pk.checkBundle(zipOf(src), src);
    const again = pk.readZip(pk.writeZip(good.files.concat([{ name: 'README.md', data: Buffer.from('# read me\n') }])));
    assert(good.problems.length === 0 && good.files.map((f) => f.name).join() === 'app.css,app.js,fonts/a.woff2,index.html,webflow.json' && good.sums['app.js'] === crypto.createHash('sha256').update(src['app.js']).digest('hex') && good.sums['fonts/a.woff2'] === crypto.createHash('sha256').update(src['fonts/a.woff2']).digest('hex'), 'a bundle that holds the files of the extension, byte for byte, passes: text files and a font file in a folder');
    assert(again.map((f) => f.name).join() === 'app.css,app.js,fonts/a.woff2,index.html,webflow.json,README.md' && again.every((f) => f.name === 'README.md' || f.data.equals(src[f.name])) && pk.writeZip(good.files).equals(pk.writeZip(good.files)), 'the review ZIP holds those same bytes and the README, and the same input gives the same file');
    assert(pk.versionOf("var VERSION = '2.1.0';") === '2.1.0' && pk.versionOf('var x = 1;') === null, 'the version of the panel is read from app.js');
    {
      const sec = pk.buildSection('2.1.0', Buffer.from('zip'), { 'app.js': 'ab'.repeat(32) }, { 'app.js': 1234 });
      assert(sec.includes('## This build') && sec.includes('Panel version: 2.1.0.') && sec.includes('SHA-256 `' + crypto.createHash('sha256').update('zip').digest('hex') + '`') && sec.includes('`app.js`: 1,234 bytes, SHA-256 `' + 'ab'.repeat(32) + '`'), 'the README of the review ZIP ends with the version, the size and SHA-256 of the bundle it was made from, and the SHA-256 of each file');
      const fsx = require('fs'), px = require('path'), rootx = px.join(__dirname, '..');
      const appVersion = pk.versionOf(fsx.readFileSync(px.join(rootx, 'extension/public/app.js'), 'utf8'));
      assert(appVersion && fsx.readFileSync(px.join(rootx, 'extension/README.md'), 'utf8').includes('Version ' + appVersion + ' of the panel') && fsx.readFileSync(px.join(rootx, 'REVIEW.md'), 'utf8').includes(appVersion), 'the README of the review ZIP and the review notes name the version the panel has (' + appVersion + ')');
    }
    const problemsOf = (o) => pk.checkBundle(zipOf(o), src).problems.join(' | ');
    assert(/app\.js in bundle\.zip is not the same bytes/.test(problemsOf(Object.assign({}, src, { 'app.js': Buffer.from('var a = 2;\n') }))), 'a file that differs from the source by one character is refused');
    assert(/not part of the extension: app\.js\.map/.test(problemsOf(Object.assign({}, src, { 'app.js.map': Buffer.from('{}') }))) && /holds a source map/.test(problemsOf(Object.assign({}, src, { 'app.js.map': Buffer.from('{}') }))), 'a source map in the bundle is refused');
    assert(/not part of the extension: node_modules\/x\/index\.js/.test(problemsOf(Object.assign({}, src, { 'node_modules/x/index.js': Buffer.from('1') }))) && /not part of the extension: \.env/.test(problemsOf(Object.assign({}, src, { '.env': Buffer.from('A=1') }))), 'any other file in the bundle is refused');
    { const less = Object.assign({}, src); delete less['app.css']; assert(/does not hold app\.css/.test(problemsOf(less)), 'a missing file is refused'); }
    {
      const mapped = Object.assign({}, src, { 'app.js': Buffer.from('var a = 1;\n//# sourceMappingURL=data:application/json;base64,e30=\n') });
      assert(/app\.js carries a source map reference/.test(pk.checkBundle(zipOf(mapped), mapped).problems.join(' | ')), 'a source map written into a file is refused');
      const other = Object.assign({}, src, { 'webflow.json': Buffer.from(JSON.stringify(Object.assign({}, pk.MANIFEST, { name: 'Another' }))) });
      assert(/not the manifest of the repository/.test(pk.checkBundle(zipOf(other), other).problems.join(' | ')), 'a manifest other than the one of the repository is refused');
      assert(/cannot be read/.test(pk.checkBundle(Buffer.from('this is not a zip file at all, just text'), src).problems.join(' | ')), 'a file that is not a ZIP is refused');
      // random bytes do not compress, so this bundle is larger than Webflow's limit
      const heavy = Object.assign({}, src, { 'app.js': crypto.randomBytes(pk.MAX_BUNDLE_BYTES + 1024) });
      assert(pk.MAX_BUNDLE_BYTES === 5 * 1024 * 1024 && /more than the 5 MB Webflow takes/.test(pk.checkBundle(zipOf(heavy), heavy).problems.join(' | ')) && zipOf(src).length < 4096, 'a bundle over the 5 MB Webflow takes is refused; this one is a few kilobytes');
    }
    const fsx = require('fs'), px = require('path');
    assert(JSON.stringify(JSON.parse(fsx.readFileSync(pk.SOURCES['webflow.json'], 'utf8'))) === JSON.stringify(pk.MANIFEST) && Object.values(pk.SOURCES).every((f) => fsx.existsSync(f)) && Object.keys(pk.SOURCES).sort().join() === 'app.css,app.js,fonts/OFL.txt,fonts/inter-latin-ext-wght-normal.woff2,fonts/inter-latin-wght-normal.woff2,index.html,webflow.json' && fsx.readdirSync(px.dirname(pk.SOURCES['app.js'])).sort().join() === 'app.css,app.js,fonts,index.html' && fsx.readdirSync(px.dirname(pk.SOURCES['fonts/OFL.txt'])).sort().join() === 'OFL.txt,inter-latin-ext-wght-normal.woff2,inter-latin-wght-normal.woff2',
      'the extension is seven files: the manifest, the page, the stylesheet and the script, and the two font files with their license; nothing else is in its folders');
    {
      // the fonts are what they say: Inter, as published, under the Open Font License, and the license text names no http address
      const sum = (n) => crypto.createHash('sha256').update(fsx.readFileSync(pk.SOURCES[n])).digest('hex');
      const ofl = fsx.readFileSync(pk.SOURCES['fonts/OFL.txt'], 'utf8');
      const woff2 = (n) => fsx.readFileSync(pk.SOURCES[n]).subarray(0, 4).toString('latin1') === 'wOF2';
      assert(sum('fonts/inter-latin-wght-normal.woff2') === 'f052ee44c3728dfd23aba8a4567150bc314d23903026fbb6ad089422c2df56af' && sum('fonts/inter-latin-ext-wght-normal.woff2') === '48f540fb71166bf65a0fe187a71fad500c43143d3e2e42038f527e38c786e90f' && woff2('fonts/inter-latin-wght-normal.woff2') && woff2('fonts/inter-latin-ext-wght-normal.woff2'),
        'the two font files are Inter as published in @fontsource-variable/inter 5.2.5, byte for byte');
      assert(/^Inter, the typeface in the two font files of this folder\.\nCopyright 2016 The Inter Project Authors \(https:\/\/github\.com\/rsms\/inter\)\n/.test(ofl) && ofl.includes('SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007') && ofl.includes('PERMISSION & CONDITIONS') && ofl.includes('TERMINATION') && !/http:\/\//.test(ofl),
        "their license travels with them: the font's copyright line and the full text of the SIL Open Font License 1.1");
    }
  }

  const app = startApp();
  const port = await listen(app);
  const post = (path, cookie, body, origin) => request(port, 'POST', path, { headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', origin: origin || 'https://app.test' }, body: typeof body === 'string' ? body : form(body) });
  const pump = async (cookie) => { for (let i = 0; i < 10; i++) { const x = await post('/app/run/pump', cookie, 'id=siteA'); const j = JSON.parse(x.body); if (j.finished || j.idle) break; } };

  console.log('the install address and the OAuth state');
  {
    const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
    // every authorization starts at /auth, which mints a state of its own each time
    const a1 = await request(port, 'GET', '/auth');
    const a2 = await request(port, 'GET', '/auth');
    const u1 = new URL(a1.headers.location);
    const s1 = u1.searchParams.get('state'), s2 = new URL(a2.headers.location).searchParams.get('state');
    assert(a1.status === 302 && u1.origin === 'http://127.0.0.1:' + wfPort && u1.pathname === '/oauth/authorize' && u1.searchParams.get('client_id') === 'cid' && u1.searchParams.get('response_type') === 'code' && u1.searchParams.get('redirect_uri') === 'https://app.test/callback', 'the install address of the app sends the browser to the Webflow authorization screen');
    assert(s1 && s2 && s1 !== s2 && s1.length >= 40, 'two requests carry two different state values');
    const b1 = cookiesFrom(a1), b2 = cookiesFrom(a2);
    assert(/^ad_oauth=[A-Za-z0-9_-]{24,}$/.test(b1) && b1 !== b2 && (a1.headers['set-cookie'] || []).every((c) => /HttpOnly/.test(c) && /Secure/.test(c) && /SameSite=Lax/.test(c)), 'the browser that starts gets a value of its own, in a cookie that scripts cannot read');
    assert(db.has('oauth:' + sha(s1)) && db.has('oauth:' + sha(s2)) && ![...db.keys()].some((k) => k.includes(s1)) && JSON.parse(db.get('oauth:' + sha(s1))).b === sha(b1.split('=')[1]) && ttl.get('oauth:' + sha(s1)) - Date.now() <= 600000 && ttl.get('oauth:' + sha(s1)) - Date.now() > 590000, 'the state is kept on the server as a hash, tied to that browser, and expires on its own after ten minutes');
    const before = wfState.tokenRequests.length;
    let x = await request(port, 'GET', '/callback?code=good-code', { headers: { cookie: b1 } });
    assert(x.status === 400 && x.body.includes('This sign in cannot be completed') && x.body.includes('href="/auth"') && wfState.tokenRequests.length === before, 'a callback with no state is refused before the code is used (this is what the Install button of the developer Workspace sends)');
    x = await request(port, 'GET', '/callback?code=good-code&state=' + s1.slice(0, -2) + (s1.endsWith('AA') ? 'BB' : 'AA'), { headers: { cookie: b1 } });
    assert(x.status === 400 && wfState.tokenRequests.length === before, 'a changed state is refused');
    x = await request(port, 'GET', '/callback?code=good-code&state=' + s1 + '&state=' + s1, { headers: { cookie: b1 } });
    assert(x.status === 400 && wfState.tokenRequests.length === before, 'a state given twice in one address is refused');
    x = await request(port, 'GET', '/callback?code=good-code&state=' + s2, { headers: { cookie: 'ad_oauth=' + 'z'.repeat(32) } });
    assert(x.status === 400 && wfState.tokenRequests.length === before, 'a state completed in another browser is refused');
    x = await request(port, 'GET', '/callback?code=good-code&state=' + s2, { headers: { cookie: b2 } });
    assert(x.status === 400 && wfState.tokenRequests.length === before && !db.has('oauth:' + sha(s2)), 'and that attempt used it up: it works for nobody afterwards');
    x = await request(port, 'GET', '/callback?code=good-code&state=' + s2);
    assert(x.status === 400 && wfState.tokenRequests.length === before, 'a callback from a browser that never started is refused');
    const a3 = await request(port, 'GET', '/auth');
    const s3 = new URL(a3.headers.location).searchParams.get('state');
    const old = JSON.parse(db.get('oauth:' + sha(s3))); old.at = Date.now() - 11 * 60000; db.set('oauth:' + sha(s3), JSON.stringify(old));
    x = await request(port, 'GET', '/callback?code=good-code&state=' + s3, { headers: { cookie: cookiesFrom(a3) } });
    assert(x.status === 400 && wfState.tokenRequests.length === before, 'a state older than ten minutes is refused');
    const a4 = await request(port, 'GET', '/auth');
    const s4 = new URL(a4.headers.location).searchParams.get('state');
    x = await request(port, 'GET', '/callback?error=access_denied&state=' + s4, { headers: { cookie: cookiesFrom(a4) } });
    assert(x.status === 400 && x.body.includes('You cancelled on the Webflow screen') && x.body.includes('nothing was stored') && wfState.tokenRequests.length === before && !db.has('oauth:' + sha(s4)) && !db.has('user:user_1') && !(x.headers['set-cookie'] || []).some((c) => c.startsWith('ad_session=')), 'a denied request ends on a page that says nothing was stored: no account, no session, no code exchange');
    x = await request(port, 'GET', '/callback?state=' + s1, { headers: { cookie: b1 } });
    assert(x.status === 400 && x.body.includes('Missing code') && wfState.tokenRequests.length === before && !db.has('oauth:' + sha(s1)), 'a callback with a good state and no code does nothing, and the state is used up');
  }

  console.log('connect from a keyword on the home page, then set up');
  let r = await request(port, 'GET', '/auth?kw=' + encodeURIComponent('Veneers in Antalya'));
  const state = new URL(r.headers.location).searchParams.get('state');
  const startCookies = cookiesFrom(r);
  assert(r.status === 302 && /scope=authorized_user%3Aread%20sites%3Aread%20pages%3Aread%20pages%3Awrite%20cms%3Aread%20cms%3Awrite(&|$)/.test(r.headers.location) && !r.headers.location.includes('+') && new URL(r.headers.location).searchParams.get('scope') === 'authorized_user:read sites:read pages:read pages:write cms:read cms:write',
    "auth asks for the read, page write and CMS scopes, joined by %20 as Webflow's documentation writes them");
  assert((r.headers['set-cookie'] || []).some((c) => c.startsWith('ad_kw=veneers%20in%20antalya')), 'the keyword from the home page waits in a cookie');
  r = await request(port, 'GET', '/callback?code=good-code&state=' + state, { headers: { cookie: startCookies } });
  const cookie = cookiesFrom(r);
  assert(r.status === 302 && r.headers.location === '/app/setup?id=siteA&kw=veneers%20in%20antalya', 'one new site goes straight to setup, with the keyword');
  assert(wfState.tokenRequests.length === 1 && wfState.tokenRequests[0].redirect_uri === 'https://app.test/callback' && getJ('user:user_1').connections.length === 1 && getJ('user:user_1').connections[0].siteIds.join() === 'siteA' && !JSON.stringify(getJ('user:user_1')).includes('tok_abc'), 'the code is exchanged once, with the redirect address of the app, and the token is kept encrypted');
  {
    const again = await request(port, 'GET', '/callback?code=good-code&state=' + state, { headers: { cookie: startCookies } });
    assert(again.status === 400 && again.body.includes('This sign in cannot be completed') && wfState.tokenRequests.length === 1, 'a state that was used once does not work a second time, in the same browser either');
  }
  r = await request(port, 'GET', '/app/setup?id=siteA&kw=veneers%20in%20antalya', { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('Set up Lumen Dental') && r.body.includes('value="en" selected') && r.body.includes('>veneers in antalya</textarea>'), 'setup page shows the site and holds the keyword');
  assert(!/name="domains"/.test(r.body) && r.body.includes('Your website, read from Webflow') && r.body.includes('lumendental.com, lumen-dental.webflow.io') && r.body.includes('Read from Webflow just now') && /<button class="wfbtn" type="submit" form="wfrefresh">Refresh from Webflow<\/button>/.test(r.body), 'setup asks for no website address: the addresses come from Webflow, with the time they were read and a refresh');
  assert(!/name, then website|brightline\.com/.test(r.body) && r.body.includes('one name per line'), 'rivals are asked for by name only');
  assert(r.body.includes('id="suggbtn">Suggest keywords from my site</button>') && r.body.includes("btn.addEventListener('click'") && wfState.domCalls.length === 0 && !engineCalls.some((c) => c.e === 'gen'), 'opening the setup page reads no page content and asks no AI: keyword ideas come when the user asks for them');
  r = await post('/app/setup/suggest', cookie, { id: 'siteA' });
  assert(wfState.domCalls.join() === 'p1', 'the ideas are written from the home page as the Webflow API returns it');
  const sug = JSON.parse(r.body);
  assert(sug.ideas.length === 3 && sug.ideas[0].keyword === 'veneers in antalya' && sug.ideas[0].volume === 1800 && !sug.ideas.some((x) => /lumen/.test(x.keyword)), 'keyword ideas come back lowercased, with volumes, without the brand');
  assert(sug.cited.length === 1 && sug.cited[0].keyword === 'smile makeover antalya' && sug.cited[0].volume === 880, 'keywords already cited in Google AI Overviews come back');
  const rk = engineCalls.find((c) => c.e === 'labs' && c.kind === 'ranked_keywords');
  assert(rk && rk.task.item_types[0] === 'ai_overview_reference' && rk.task.location_code === 2840, 'AI Overviews keywords asked for the site domain');
  r = await post('/app/setup', cookie, { id: 'siteA', brand: 'Lumen Dental', aliases: '', domains: 'lumendental.com, ' + host, country: 'GB', language: 'en', rivals: 'Bright Smile Clinic, brightsmile.com', pick: ['veneers in antalya', 'dental implants antalya', 'smile makeover antalya'], own: 'veneers in antalya\nBest dentist for a SMILE makeover?\nx' });
  assert(r.status === 302 && r.headers.location.startsWith('/app/site?id=siteA&tab=keywords') && decodeURIComponent(r.headers.location).includes('so 1 were left out'), 'setup saves, opens the keywords and says what the free plan left out');
  let site = getJ('site:siteA');
  assert(site.project.ready && site.tracked && site.keywords.length === 3 && site.keywords.map((k) => k.text).join() === 'veneers in antalya,dental implants antalya,smile makeover antalya', 'free plan: 3 keywords tracked, duplicates removed');
  assert(site.keywords.every((k) => k.questions.length === 2) && site.keywords[0].questions[0] === 'Which clinic is best for veneers in antalya?', 'each keyword gets two customer questions');
  assert(site.keywords[0].volume === 1800 && site.keywords[2].volume === 880 && site.keywords[2].source === 'aio' && site.keywords[0].source === 'idea', 'volumes and sources kept from the suggestions');
  assert(site.project.competitors.length === 1 && site.project.competitors[0].name === 'Bright Smile Clinic' && site.project.competitors[0].domain === '' && site.project.country === 'GB', 'rivals are saved by name, a website typed after the name is left out, and the market is saved');
  assert(site.project.domains.join() === host + ',lumendental.com,lumen-dental.webflow.io' && site.metaAt > Date.now() - 60000, 'the addresses of the site are the ones Webflow gives, not the ones typed into the form');
  wfState.sites[0].customDomains.push({ id: 'd2', url: 'https://www.lumen.example' });
  r = await post('/app/site/refresh', cookie, { id: 'siteA', back: 'settings' });
  assert(r.status === 302 && r.headers.location.startsWith('/app/site?id=siteA&tab=settings') && /Read%20from%20Webflow%20just%20now/.test(r.headers.location) && getJ('site:siteA').project.domains.includes('lumen.example'), 'Refresh from Webflow reads the addresses of the site again and goes back to the settings');
  r = await request(port, 'GET', '/app/site?id=siteA&tab=settings', { headers: { cookie } });
  assert(r.status === 200 && !/name="domains"/.test(r.body) && r.body.includes('Your website, read from Webflow') && r.body.includes('lumen.example') && r.body.includes('form="wfrefresh"') && r.body.includes('Rivals, one name per line') && />Bright Smile Clinic<\/textarea>/.test(r.body), 'the site settings show the addresses from Webflow read-only, and the rivals by name');
  wfState.sites[0].customDomains.pop();
  r = await post('/app/site/refresh', cookie, { id: 'siteA', back: 'setup' });
  assert(r.status === 302 && r.headers.location.startsWith('/app/setup?id=siteA') && !getJ('site:siteA').project.domains.includes('lumen.example'), 'a domain removed in Webflow is gone after the next refresh');
  r = await post('/app/site/refresh', cookie, { id: 'siteZ', back: 'setup' });
  assert(r.status === 404, 'only the owner of a site can refresh it');
  const run1 = getJ('run:' + site.sched.runId);
  assert(run1 && run1.engines.join() === 'openai,aio,perplexity' && run1.total === 15 && !run1.partial, 'free plan: first run on ChatGPT, Google AI Overviews and Perplexity, 5 answers per keyword');
  assert(run1.units.filter((u) => u.q === 'k').length === 3 && run1.units.find((u) => u.id.endsWith('.0')).text.startsWith('Which clinic'), 'Google gets the keyword, chat engines get the questions');

  console.log('live progress while a check runs');
  r = await request(port, 'GET', '/app/run/progress?id=siteA', { headers: { cookie } });
  let prog = JSON.parse(r.body);
  assert(r.status === 200 && prog.total === 15 && prog.done === 0 && !prog.idle, 'the progress endpoint reports answers read so far');
  r = await request(port, 'GET', '/app/run/progress?id=siteA');
  assert(r.status === 401 && JSON.parse(r.body).error === 'signed out', 'signed out progress gets a JSON answer, not the login page');
  r = await request(port, 'GET', '/app/run/progress?id=nosuchsite', { headers: { cookie } });
  assert(r.status === 404, 'progress of a site that is not yours is not found');
  r = await request(port, 'GET', '/app/site?id=siteA', { headers: { cookie } });
  assert(r.body.includes("fetch('/app/run/progress?id='") && r.body.includes('setTimeout(peek,5000)'), 'an open page polls the progress while the pump works');

  console.log('first run through the page pump');
  await pump(cookie);
  r = await request(port, 'GET', '/app/run/progress?id=siteA', { headers: { cookie } });
  assert(JSON.parse(r.body).idle === true, 'progress is idle once the check is done');
  site = getJ('site:siteA');
  const [kVen, kImp, kSmile] = site.keywords;
  const sVen = site.kw[kVen.id], sImp = site.kw[kImp.id], sSmile = site.kw[kSmile.id];
  assert(!site.sched.runId && sVen && sImp && sSmile, 'run finished, every keyword has a summary');
  assert(sVen.n === 5 && sVen.m === 5 && sVen.c === 5 && sVen.eng.openai === 'b' && sVen.eng.aio === 'b' && sVen.eng.perplexity === 'b', 'veneers: named and cited by all three engines');
  assert(sImp.eng.aio === 'x' && sImp.na === 1 && sImp.m === 0 && sImp.lost.openai[0] === 'Bright Smile Clinic', 'implants: no AI Overview, the rival is named instead');
  assert(sSmile.m === 0 && sSmile.eng.openai === 'o', 'smile makeover: not named');
  assert(site.latest.score === Math.round(500 / 14) && site.latest.kwNamed === 1 && site.latest.keywords === 3 && site.latest.ok === 14 && site.latest.none === 1, 'site visibility adds up the keywords: named in 5 of 14 answers');
  assert(site.latest.voice[0].name === 'Bright Smile Clinic' && site.latest.voice[0].n === 9 && site.latest.voice[1].n === 5, 'share of voice: the rival is named in 9 answers, the brand in 5');
  assert(site.latest.byEngine.aio.kx === 1 && site.latest.byEngine.openai.km === 1 && site.latest.byEngine.openai.k === 3, 'by engine: keywords answered, named, without an AI answer');
  assert(site.latest.insights && site.latest.insights.descriptors.includes('digital smile design') && site.latest.insights.sentiment.positive === 2, 'insights: descriptors and sentiment from the answers that name the brand');
  assert(site.latest.gaps.length === 1 && site.latest.gaps[0].text === 'dental implants antalya' && site.latest.gaps[0].rivals[0] === 'Bright Smile Clinic', 'where rivals win: the implants keyword');
  assert(site.latest.topQueries.some((q) => q.q === 'antalya dental clinic reviews'), 'what the AI searched for is collected');
  assert(engineCalls.some((c) => c.e === 'aio' && c.engine === 'google' && c.gl === 'uk' && c.hl === 'en' && c.p === 'veneers in antalya'), 'Google AI Overviews asked the keyword for the UK market in English, through SerpApi');
  assert(engineCalls.filter((c) => c.e === 'openai').every((c) => c.country === 'GB' && c.model === 'gpt-6-luna'), 'ChatGPT calls use the market and the default model');
  assert(emails.some((e) => /AI visibility for Lumen Dental: 36% of answers/.test(e.subject)), 'first report email sent');
  assert(site.sched.nextRunAt - Date.now() > 29 * 86400000 && sVen.trend.length === 1, 'free plan: next check in about a month, trend started');

  r = await request(port, 'GET', '/app/site?id=siteA', { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('class="shell"') && r.body.includes('aria-current="page">' ) && r.body.includes('>Overview<') && r.body.includes('AI visibility') && r.body.includes('Do these next') && r.body.includes('Keywords each engine names you for'), 'a site opens on its overview, inside the sidebar');
  assert(r.body.includes('Open the fix plan') && r.body.includes('Read your pages from Webflow') && r.body.includes('Open Site health') && /<ol class="todo">/.test(r.body), 'the overview says what to do next: keywords worth fixing, then Site health');
  assert(r.body.includes('Who AI names') && r.body.includes('Sites the AI reads') && r.body.includes('Not read yet'), 'rivals, sources and the Site health badge');
  r = await request(port, 'GET', '/app/site?id=siteA&tab=keywords', { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('class="kt"') && r.body.includes('veneers in antalya') && r.body.includes('c st-b') && r.body.includes('c st-x'), 'the keyword deck renders with engine states');
  assert(r.body.includes('What the marks mean') && r.body.includes('Names you and links your site') && r.body.includes('Named by') && (r.body.includes('Fix this first') || r.body.includes('Fix plan')), 'the marks are explained in words, each keyword says how many engines name it and what to do');
  assert(r.body.indexOf('1,800 searches a month') > -1 && r.body.indexOf('veneers in antalya') < r.body.indexOf('smile makeover antalya'), 'the most searched keywords come first');
  assert(r.body.includes('c st-lock') && r.body.includes('4 more AI engines') && r.body.includes('1,800'), 'free plan sees the paid engines as locked columns, volumes shown');
  assert(r.body.includes('Check all keywords now') && r.body.includes('disabled') && r.body.includes('Checks on demand are part of the paid plans'), 'free plan cannot check on demand');
  r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kVen.id, { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('Yes. 3 of 3 AI engines name Lumen Dental.') && r.body.includes('<mark>Lumen Dental</mark>') && r.body.includes('rival-name') && r.body.includes('chip own'), 'keyword page: the verdict and the answers with the brand marked');
  assert(r.body.includes('Which clinic is best for veneers in antalya?') && r.body.includes('Search <b>veneers in antalya</b>'), 'keyword page shows the questions and the search behind each answer');
  assert(r.body.includes('Read my pages from Webflow') && r.body.includes('Searches related to this keyword'), 'before Site health has read the pages the plan asks to read them; related searches offered');
  r = await request(port, 'GET', '/app/site?id=siteA&tab=insights', { headers: { cookie } });
  assert(r.body.includes('Where rivals win') && r.body.includes('dental implants antalya') && r.body.includes('whatclinic.com') && !/class="host" title="lumendental\.com"/.test(r.body) && r.body.includes('lumendental.com/veneers'), 'rivals and sources: the gap, the sites the AI uses, the own pages cited');
  r = await request(port, 'GET', '/app/site?id=siteA&tab=discover', { headers: { cookie } });
  assert(r.body.includes('Cited in Google AI Overviews') && r.body.includes('smile makeover antalya') && r.body.includes('Tracking') && r.body.includes('veneers cost turkey'), 'discover lists cited keywords and ideas, tracked ones marked');

  console.log('keywords: add, plan limit, related');
  r = await post('/app/keywords', cookie, { id: 'siteA', text: 'hollywood smile turkey', back: 'keywords' });
  assert(decodeURIComponent(r.headers.location).includes('Your plan tracks 3 keywords') && getJ('site:siteA').keywords.length === 3, 'free plan: a fourth keyword is refused');
  r = await post('/app/keyword/remove', cookie, { id: 'siteA', k: kSmile.id, sure: '1' });
  site = getJ('site:siteA');
  assert(site.keywords.length === 2 && !site.kw[kSmile.id] && site.latest.keywords === 2 && site.latest.ok === 9, 'removing a keyword updates the site numbers');
  r = await post('/app/keywords', cookie, { id: 'siteA', text: 'Hollywood Smile Turkey', back: 'keywords' });
  site = getJ('site:siteA');
  const kHol = site.keywords.find((k) => k.text === 'hollywood smile turkey');
  assert(kHol && r.headers.location.startsWith('/app/keyword?id=siteA&k=' + kHol.id) && kHol.questions.length === 2 && kHol.volume === 2200, 'a typed keyword is added with questions and volume, and opens');
  const run3 = getJ('run:' + site.sched.runId);
  assert(run3 && run3.partial && run3.total === 5 && run3.keywords.length === 1 && run3.reason === 'new', 'a new keyword gets its own first check');
  assert(getJ('user:user_1').usage.newChecks === 1, 'the first check of a new keyword is counted');
  {
    // this hour's SerpApi searches are used while the check runs: Google waits for the next hour, and the page says so
    const capKept = process.env.SERPAPI_HOURLY_CAP;
    process.env.SERPAPI_HOURLY_CAP = '45';
    const hourKey = 'serph:' + new Date().toISOString().slice(0, 13);
    const hourKept = db.get(hourKey);
    try {
      db.set(hourKey, '45');
      let pj = null;
      for (let i = 0; i < 5; i++) { const x = await post('/app/run/pump', cookie, 'id=siteA'); pj = JSON.parse(x.body); if (pj.pause || pj.finished) break; }
      const runNow = getJ('run:' + run3.id);
      const googleTasks = runNow.units.filter((u) => u.q === 'k').length * runNow.engines.filter((e) => e === 'aio' || e === 'aimode').length;
      const googleSaved = [...(db.get('res:' + run3.id) || new Map()).keys()].filter((f) => /\|(aio|aimode)$/.test(f));
      assert(googleTasks > 0 && pj && !pj.finished && pj.pause && pj.wait > 0 && pj.wait <= 3600 && pj.done === pj.total - googleTasks && !googleSaved.length && (db.get('rq:' + run3.id) || []).length === googleTasks
        && /^Google AI Overviews and AI Mode wait for the next hour: SerpApi, which reads Google for AI SEO Deck, allows a set number of searches an hour\. Their answers come in about \d+ minutes?, and the check finishes when they are in\. You can close this page; the check goes on by itself\.$/.test(pj.waitText),
      'the hour\'s SerpApi searches are used during a check: the chat engines answer, Google\'s tasks wait in the queue, and the open page is told how long and to ask again in a minute (' + JSON.stringify(pj) + ')');
      r = await request(port, 'GET', '/app/site?id=siteA', { headers: { cookie } });
      assert(r.body.includes('Checking now.') && r.body.includes('<p class="small" id="pwait" style="margin-top:8px">Google AI Overviews and AI Mode wait for the next hour: SerpApi, which reads Google for AI SEO Deck') && r.body.includes('j.pause?60000'), 'the site page shows it under the progress bar, and its script asks again once a minute while only Google waits');
    } finally {
      if (hourKept === undefined) db.delete(hourKey); else db.set(hourKey, hourKept);
      process.env.SERPAPI_HOURLY_CAP = capKept;
    }
  }
  await pump(cookie);
  site = getJ('site:siteA');
  assert(site.kw[kHol.id] && site.kw[kVen.id].trend.length === 1 && db.get('hist:siteA').length === 1 && !site.sched.runId, 'only the new keyword was checked; the history keeps weekly checks');
  r = await post('/app/keyword/related', cookie, { id: 'siteA', k: kVen.id });
  r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kVen.id, { headers: { cookie } });
  assert(r.body.includes('best veneers in antalya') && r.body.includes('500 a month'), 'related searches load with volumes');

  console.log('keyword data off: no volumes, no keywords cited in AI Overviews, Google\'s related searches through SerpApi');
  process.env.DATAFORSEO_KEYWORDS = '';
  try {
    const kwLibReal = require('../api/_lib/keywords');
    assert(!kwLibReal.available() && kwLibReal.relatedSource() === 'google', 'without DATAFORSEO_KEYWORDS=1 keyword data is off even with the DataForSEO login set, and related searches come from Google');
    const labsCalls = () => engineCalls.filter((c) => c.e === 'labs').length;
    const labsBefore = labsCalls();
    const month = new Date().toISOString().slice(0, 7);
    const serpCount = () => parseInt(db.get('serp:' + month) || '0', 10);
    r = await request(port, 'GET', '/app/site?id=siteA&tab=keywords', { headers: { cookie } });
    assert(r.status === 200 && !r.body.includes('searches a month') && r.body.includes('font-size:16px">Your keywords</h2>') && !r.body.includes('most searched first'), 'the deck shows no search volume, also none kept from before, and does not say "most searched first"');
    r = await request(port, 'GET', '/app/site?id=siteA&tab=discover', { headers: { cookie } });
    assert(r.status === 200 && !r.body.includes('Cited in Google AI Overviews') && !r.body.includes('cite you for') && r.body.includes('Keyword ideas for your site') && r.body.includes('written by AI from your homepage.') && !r.body.includes('monthly searches') && !r.body.includes(' a month</span>') && r.body.includes('action="/app/discover"'), 'Keyword ideas: no section of keywords cited in AI Overviews, no volumes, and the button to look again sits with the ideas');
    r = await request(port, 'GET', '/app/setup?id=siteA', { headers: { cookie } });
    assert(r.status === 200 && r.body.includes('id="suggbtn"') && !r.body.includes('Monthly searches are Google data'), 'setup promises no monthly searches');
    r = await post('/app/setup/suggest', cookie, { id: 'siteA' });
    const sugOff = JSON.parse(r.body);
    assert(sugOff.cited.length === 0 && sugOff.ideas.length > 0 && sugOff.ideas.every((x) => x.volume === null), 'setup ideas come without volumes and without keywords found in AI Overviews, also from what an earlier lookup kept');
    r = await post('/app/discover', cookie, { id: 'siteA' });
    const discOff = getJ('site:siteA').discover;
    assert(discOff && discOff.cited.length === 0 && discOff.ideas.length > 0 && discOff.ideas.every((x) => x.volume === null) && !discOff.error && labsCalls() === labsBefore, 'Find keywords writes ideas from the homepage and asks DataForSEO nothing');
    // related searches: Google's own, through SerpApi, in the request a check of the keyword on AI Overviews sends
    const kHolNow = getJ('site:siteA').keywords.find((k) => k.text === 'hollywood smile turkey');
    const checkCall = engineCalls.filter((c) => c.e === 'aio' && c.p === 'hollywood smile turkey').pop();
    const googleBefore = engineCalls.filter((c) => c.e === 'aio').length;
    const countBefore = serpCount();
    r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kHolNow.id, { headers: { cookie } });
    assert(r.body.includes('The related searches Google shows for this keyword, in your market.') && /<button class="btn sm" type="submit">Show related searches<\/button>/.test(r.body), 'the keyword page offers Google\'s related searches');
    r = await post('/app/keyword/related', cookie, { id: 'siteA', k: kHolNow.id });
    const relCall = engineCalls.filter((c) => c.e === 'aio').pop();
    const relDraft = getJ('draft:siteA:rel:' + kHolNow.id);
    assert(engineCalls.filter((c) => c.e === 'aio').length === googleBefore + 1 && relCall.engine === 'google' && relCall.p === 'hollywood smile turkey' && relCall.gl === 'uk' && relCall.hl === 'en' && relCall.device === 'desktop' && checkCall && ['engine', 'p', 'gl', 'hl', 'device'].every((f) => checkCall[f] === relCall[f]),
      'one SerpApi request, the same as the keyword\'s check on AI Overviews (engine=google, desktop, gl=uk, hl=en), so a check in the last hour answers it from SerpApi\'s cache');
    assert(relDraft && relDraft.from === 'google' && relDraft.list.map((x) => x.keyword).join('|') === 'hollywood smile turkey cost|best hollywood smile turkey reviews|lumen dental clinic' && relDraft.list.every((x) => x.volume === null),
      'Google\'s related searches are kept in its order, cleaned, once each, without the keyword itself and without volumes');
    assert(serpCount() === countBefore + 1 && labsCalls() === labsBefore, 'the lookup counts one SerpApi search and asks DataForSEO nothing');
    r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kHolNow.id, { headers: { cookie } });
    assert(r.body.includes('hollywood smile turkey cost') && r.body.includes('The related searches Google shows for this keyword, in your market.') && !r.body.includes('most searched first') && !r.body.includes(' a month</span>'), 'the keyword page lists them in Google\'s words, without volumes');
    {
      // the lookup is one of this hour's SerpApi searches, which checks share: when they are used, it waits
      const capKept = process.env.SERPAPI_HOURLY_CAP;
      process.env.SERPAPI_HOURLY_CAP = '45';
      const hourKey = 'serph:' + new Date().toISOString().slice(0, 13);
      const hourKept = db.get(hourKey);
      const waitWords = /related searches can be loaded again in about \d+ minutes?: SerpApi, which reads Google for AI SEO Deck, allows a set number of searches an hour\./;
      try {
        db.set(hourKey, '45');
        const googleNow = engineCalls.filter((c) => c.e === 'aio').length;
        r = await post('/app/keyword/related', cookie, { id: 'siteA', k: kHolNow.id });
        const shown = await request(port, 'GET', r.headers.location, { headers: { cookie } });
        assert(engineCalls.filter((c) => c.e === 'aio').length === googleNow && waitWords.test(shown.body) && db.get(hourKey) === '45', 'this hour\'s SerpApi searches are used: the related searches are not looked up, and the page says when they can be');
        // SerpApi says it itself (429) and its Account API shows searches left
        db.delete(hourKey);
        db.delete('alert:serpapi');
        const siteRaw = db.get('site:siteA');
        const changed = JSON.parse(siteRaw);
        changed.keywords.find((k) => k.id === kHolNow.id).text = 'hollywood smile HOURLY-ONCE';
        db.set('site:siteA', JSON.stringify(changed));
        const mails = emails.length;
        try { r = await post('/app/keyword/related', cookie, { id: 'siteA', k: kHolNow.id }); } finally { db.set('site:siteA', siteRaw); }
        const shown2 = await request(port, 'GET', r.headers.location, { headers: { cookie } });
        assert(engineCalls.filter((c) => c.e === 'aio' && c.p === 'hollywood smile HOURLY-ONCE').length === 1 && waitWords.test(shown2.body) && db.get(hourKey) === '45' && emails.length === mails && !db.has('alert:serpapi'),
          'and when SerpApi itself says the hour\'s searches are used: one request, the same words, the hour full for checks too, and nobody alarmed');
      } finally {
        if (hourKept === undefined) db.delete(hourKey); else db.set(hourKey, hourKept);
        process.env.SERPAPI_HOURLY_CAP = capKept;
      }
    }
    // scheduled checks leave Google out once this month's share of SerpApi searches is used; checks people start never do
    const jobsReal = require('../api/_lib/jobs');
    const limitsNow = require('../api/_lib/plans').limitsFor(getJ('user:user_1'));
    const kept = db.get('serp:' + month);
    db.set('serp:' + month, '149');
    const under = await jobsReal.enginesForRun(limitsNow, 'scheduled');
    db.set('serp:' + month, '150');
    const over = await jobsReal.enginesForRun(limitsNow, 'scheduled');
    const people = await Promise.all(['first', 'new', 'manual', 'recheck'].map((why) => jobsReal.enginesForRun(limitsNow, why)));
    process.env.SERPAPI_SCHEDULED_SHARE = '400';
    const raised = await jobsReal.enginesForRun(limitsNow, 'scheduled');
    delete process.env.SERPAPI_SCHEDULED_SHARE;
    db.set('serp:' + month, kept);
    const all = require('../api/_lib/engines').forLimits(limitsNow).join();
    assert(all.includes('aio') && under.join() === all && over.join() === all.split(',').filter((e) => e !== 'aio' && e !== 'aimode').join() && people.every((l) => l.join() === all) && raised.join() === all,
      'a scheduled check asks Google while this month\'s SerpApi searches are under the share for scheduled checks (150, or SERPAPI_SCHEDULED_SHARE), and leaves it out after; first checks, new keywords and checks on demand always ask it');
  } finally { process.env.DATAFORSEO_KEYWORDS = '1'; }

  console.log('upgrade, check all, check one keyword, cron');
  const user = getJ('user:user_1');
  user.plan = 'solo';
  db.set('user:user_1', JSON.stringify(user));
  r = await post('/app/site/run', cookie, 'id=siteA');
  site = getJ('site:siteA');
  const run2 = getJ('run:' + site.sched.runId);
  assert(run2 && run2.engines.join() === 'openai,aio,aimode,gemini,perplexity,claude,grok' && run2.total === 36 && !run2.partial, 'paid: all seven AI engines, 12 answers for each of the 3 keywords');
  assert(getJ('user:user_1').usage.rechecks === 3, 'checking all keywords uses one keyword check each');
  r = await request(port, 'GET', '/cron/tick', {});
  assert(r.status === 401, 'cron needs the key');
  r = await request(port, 'GET', '/cron/tick', { headers: { authorization: 'Bearer wrong' } });
  assert(r.status === 401, 'a wrong Vercel Cron bearer is refused');
  r = await request(port, 'GET', '/cron/tick?key=cronkey', {});
  assert(r.status === 401, 'the cron secret is not taken from the address, where it would be written to request logs');
  r = await request(port, 'GET', '/cron/tick', { headers: { 'x-cron-secret': 'cronkey' } });
  assert(r.status === 200, 'a manual call may carry the secret in the x-cron-secret header');
  r = await request(port, 'GET', '/cron/tick', { headers: { authorization: 'Bearer cronkey' } });
  assert(r.status === 200, 'Vercel Cron bearer is accepted');
  for (let i = 0; i < 4 && getJ('site:siteA').sched.runId; i++) r = await request(port, 'GET', '/cron/tick', { headers: { authorization: 'Bearer cronkey' } });
  site = getJ('site:siteA');
  assert(!site.sched.runId && site.latest.total === 36, 'cron finished the paid run');
  const res2 = Object.fromEntries([...db.get('res:' + run2.id)].map(([k, v]) => [k, JSON.parse(v)]));
  const gem = Object.values(res2).filter((x) => x.e === 'gemini');
  assert(gem.filter((x) => !x.ok && /API key/.test(x.err)).length === 3 && gem.some((x) => x.ok && x.cited), 'Gemini: a 400 is recorded as failed, grounding domains count as citations');
  {
    // the other chat engines take the country as a setting of their search tool; Gemini is told in a system instruction
    const told = engineCalls.filter((c) => c.e === 'gemini');
    assert(told.length > 0 && told.every((c) => c.where === 'The person asking is in the United Kingdom.' && !/United Kingdom/.test(c.p)), 'Gemini is told the market in a system instruction, and the question itself is not changed');
  }
  assert(gem.filter((x) => !x.ok).every((x) => x.kind === 'account') && emails.filter((e) => /Google Gemini needs attention/.test(e.subject)).length === 1, 'a refused key is an account problem: the owner gets one email, not one per answer');
  assert(Object.values(res2).filter((x) => x.e === 'perplexity').every((x) => x.ok), 'Perplexity answers all read');
  assert(site.latest.failed === 3 && site.latest.none === 1 && site.latest.ok === 32, 'summary counts the failed answers and the missing AI Overview');
  const cl = Object.values(res2).filter((x) => x.e === 'claude' && x.ok && x.cited);
  const gk = Object.values(res2).filter((x) => x.e === 'grok' && x.ok && x.cited);
  assert(cl.length === 2 && gk.length === 2 && cl[0].queries[0] === 'veneers antalya clinics', 'Claude and Grok answers read, with citations and searches');
  assert(engineCalls.some((c) => c.e === 'claude' && c.tool === 'web_search_20250305' && c.model === 'claude-haiku-5-5') && engineCalls.some((c) => c.e === 'grok' && c.auth === 'Bearer xk'), 'Claude and Grok called with the right tool, model and key');
  assert(Object.values(res2).some((x) => x.e === 'aimode' && x.ok && x.mentioned && x.p.endsWith('.k')), 'Google AI Mode asked the keyword and read');
  assert(db.get('hist:siteA').length === 2 && site.kw[kVen.id].trend.length === 2, 'two checks in the history, two points on the keyword trend');
  r = await post('/app/keyword/check', cookie, { id: 'siteA', k: kVen.id });
  site = getJ('site:siteA');
  const run4 = getJ('run:' + site.sched.runId);
  assert(run4 && run4.partial && run4.total === 12 && run4.reason === 'recheck' && getJ('user:user_1').usage.rechecks === 4, 'one keyword checked again on demand: 12 answers, one keyword check used');
  await pump(cookie);
  site = getJ('site:siteA');
  assert(site.kw[kVen.id].trend.length === 3 && site.kw[kVen.id].runId === run4.id && site.kw[kImp.id].runId === run2.id && db.get('hist:siteA').length === 2, 'the check on demand updates that keyword only');
  const u3 = getJ('user:user_1'); u3.usage.rechecks = 10; db.set('user:user_1', JSON.stringify(u3));
  r = await post('/app/keyword/check', cookie, { id: 'siteA', k: kVen.id });
  assert(!getJ('site:siteA').sched.runId && decodeURIComponent(r.headers.location).includes("used this month's 10 keyword checks"), 'at most 10 keyword checks a month on Solo');
  r = await request(port, 'GET', '/app/site?id=siteA', { headers: { cookie } });
  assert(r.body.includes('Checking all 3 keywords needs 3 keyword checks; 0 are left'), 'check all is refused without enough keyword checks');

  console.log('site health from the Webflow API, keyword fixes and page fixes');
  r = await request(port, 'GET', '/app/site?id=siteA&tab=audit', { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('Read my pages from Webflow') && r.body.includes('Nothing is changed in Webflow') && !r.body.includes('llms.txt'), 'before the first read, Site health offers to read the pages through Webflow');
  const domBefore = wfState.domCalls.length;
  const pathsBefore = wfState.paths.length;
  r = await post('/app/site/audit', cookie, { id: 'siteA', back: kVen.id });
  const readPaths = wfState.paths.slice(pathsBefore);
  let audit = getJ('audit:siteA');
  assert(audit && audit.source === 'webflow-data-api' && audit.pagesListed === 3 && audit.pagesChecked === 3 && audit.complete && audit.pages.length === 3 && r.headers.location.startsWith('/app/keyword?id=siteA&k=' + kVen.id), 'Site health reads the pages through the Webflow API and comes back to the keyword');
  assert(wfState.domCalls.slice(domBefore).sort().join() === 'p1,p2', 'the text of the static pages comes from GET /v2/pages/:page_id/dom; the utility page, the draft and the Collection template are not read');
  assert(Array.isArray(audit.api) && audit.api.map((c) => c.call + ' x' + c.n).join(', ') === 'GET /v2/sites/{site_id} x1, GET /v2/sites/{site_id}/pages x1, GET /v2/pages/{page_id}/dom x2' && audit.api.reduce((a, c) => a + c.n, 0) === readPaths.length,
    'the read keeps the Webflow API calls it made, counted by endpoint, and they are every request it sent to Webflow (kept: ' + JSON.stringify(audit.api) + '; sent: ' + readPaths.join(', ') + ')');
  let home = audit.pages.find((p) => p.path === '/');
  let about = audit.pages.find((p) => p.path === '/about');
  assert(home.pageId === 'p1' && home.issues.join() === 'title_length,desc_length,alt_missing' && home.score === 82 && home.h1[0] === 'Lumen Dental' && home.words > 300 && home.og.title && home.og.description && home.contentAt > 0, 'home page: a short title and description, and an image without alt text; its Open Graph values copy the SEO ones');
  assert(about.faq.length === 2 && about.faq[0].q === 'How long do veneers last?' && !('a' in about.faq[0]) && about.issues.length === 0 && about.score === 100 && about.images === 1 && about.imagesNoAlt === 0 && !('text' in about), 'about page: two questions found, an image marked decorative is not a finding, and the text of the page is not kept');
  const tplRow = audit.pages.find((p) => p.template);
  assert(tplRow && tplRow.content === false && tplRow.issues.join() === 'desc_missing,og_missing' && !audit.pages.some((p) => p.path === '/404' || p.path === '/soon'), 'a Collection template is checked on its settings only; utility pages and drafts are left out');
  assert(audit.origin === 'http://' + host && audit.readAt >= audit.at && audit.score === 85 && getJ('site:siteA').audit.complete === true && getJ('site:siteA').audit.pages === 3, 'the read is stamped with its time and its summary is kept on the site');
  r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kVen.id, { headers: { cookie } });
  assert(r.body.includes('Best page: <a href="http://' + host + '/about"') && r.body.includes('Write the fixes') && !r.body.includes('<option value="/blog/[slug]"'), 'the keyword is matched to its best page, and a Collection template is not offered as its page');
  assert(!r.body.includes('API key not valid') && r.body.includes('This engine could not answer right now. It is asked again at the next check.'), 'customers see plain words for a failed answer, never the provider message');
  r = await post('/app/keyword/page', cookie, { id: 'siteA', k: kVen.id, path: '/blog/[slug]' });
  assert(!getJ('site:siteA').keywords.find((k) => k.id === kVen.id).page, 'a Collection template cannot be chosen as the page of a keyword');
  const domAtPlan = wfState.domCalls.length;
  r = await post('/app/keyword/plan', cookie, { id: 'siteA', k: kVen.id });
  assert(wfState.domCalls.slice(domAtPlan).join() === 'p2' && decodeURIComponent(r.headers.location).includes('Fixes ready'), 'the writer gets the text of the page from Webflow, read when the user asks for the fixes');
  r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kVen.id, { headers: { cookie } });
  assert(r.body.includes('Veneers and smile design in Antalya | Lumen Dental') && r.body.includes('Q: Do UK visitors need a visa?') && r.body.includes('Apply to Webflow') && r.body.includes('value="colFaq"'), 'the fixes are written from the page, with the keyword, ready to apply');
  assert(r.body.includes('<span class="l">Now in Webflow</span><b>' + ABOUT_TITLE + '</b>') && r.body.includes('<span class="l">Suggested</span>') && /data-read-from-webflow>Read from Webflow just now\. <button/.test(r.body) && r.body.includes('name="seen_title" value="' + ABOUT_TITLE + '" form="applyform"'), 'what the page has in Webflow now stands apart from the suggestion, with the time it was read');
  assert(!r.body.includes('do_schema') && !/schema/i.test(r.body), 'no schema markup is offered or mentioned');
  assert(r.body.includes("data-webflow-api>Written from this page as Webflow's API returned it just now: <code>GET /v2/pages/{page_id}</code> (1 request) and <code>GET /v2/pages/{page_id}/dom</code> (1 request).</p>"), 'the fixes say what they were written from: the page as these Webflow API calls returned it, and when');
  {
    // the fix plan can read its page from Webflow again, and comes back to the keyword
    assert(r.body.includes('<button class="wfbtn" type="submit" form="kwrefresh">Refresh from Webflow</button>') && r.body.includes('<form id="kwrefresh" method="post" action="/app/fix/refresh" hidden>'), 'the fix plan has a Refresh from Webflow button next to the values it shows');
    const domAtRefresh = wfState.domCalls.length;
    const back = await post('/app/fix/refresh', cookie, { id: 'siteA', path: '/about', k: kVen.id });
    assert(back.status === 302 && back.headers.location.startsWith('/app/keyword?id=siteA&k=' + kVen.id + '&') && /Read%20from%20Webflow%20just%20now/.test(back.headers.location) && wfState.domCalls.slice(domAtRefresh).join() === 'p2', 'it reads that page from Webflow and returns to the keyword');
  }
  const metaGen = engineCalls.filter((c) => c.e === 'gen' && /meta descriptions/.test(c.ins)).length;
  assert(metaGen >= 1, 'the title and description were written by the AI');
  const NEW_DESC = 'Emax veneers and digital smile design in Antalya for patients from the UK and Ireland, planned in one visit.';
  r = await post('/app/keyword/apply', cookie, { id: 'siteA', k: kVen.id, what: 'page', do_meta: '1', title: 'A title sent without what was seen', description: NEW_DESC });
  assert(wfState.pageUpdates.length === 0 && decodeURIComponent(r.headers.location).includes('changed in Webflow after you opened it'), 'a write that does not name the values the user was shown is not written');
  r = await post('/app/keyword/apply', cookie, { id: 'siteA', k: kVen.id, what: 'page', do_meta: '1', seen: '1', seen_title: ABOUT_TITLE, seen_description: ABOUT_DESC, title: 'Veneers in Antalya | Lumen Dental', description: NEW_DESC, do_cms: '1', collection: 'colFaq', faq: 'Q: How long do veneers last?\nA: Usually 10 to 15 years.\n\nQ: Do UK visitors need a visa?\nA: Most do not.' });
  assert(wfState.pageUpdates.length === 1 && wfState.pageUpdates[0].id === 'p2' && wfState.pageUpdates[0].body.seo.title === 'Veneers in Antalya | Lumen Dental' && wfState.pageUpdates[0].body.seo.description === NEW_DESC && !wfState.pageUpdates[0].body.openGraph && !wfState.pageUpdates[0].body.slug, 'one click: the title and description go to the matched page, and nothing else of the page is sent');
  assert(wfState.items.length === 2 && wfState.items.every((x) => x.isDraft === true) && wfState.items[0].fieldData.answer === '<p>Usually 10 to 15 years.</p>', 'one click: the answers go to the CMS as drafts');
  assert(getJ('site:siteA').keywords.find((k) => k.id === kVen.id).fixedAt > 0 && decodeURIComponent(r.headers.location).includes('Applied the title and description and 2 answers as drafts in FAQs'), 'the keyword remembers it was fixed');
  assert(getJ('audit:siteA').pages.find((p) => p.path === '/about').title === 'Veneers in Antalya | Lumen Dental', 'Site health holds what Webflow answered to the write');
  {
    // someone changes the page in Webflow while the fix is open here: nothing is overwritten
    wfState.pages.siteA.find((p) => p.id === 'p2').seo.title = 'Veneers in Antalya, edited in the Designer';
    const before = wfState.pageUpdates.length;
    r = await post('/app/keyword/apply', cookie, { id: 'siteA', k: kVen.id, what: 'page', do_meta: '1', seen: '1', seen_title: 'Veneers in Antalya | Lumen Dental', seen_description: NEW_DESC, title: 'Another title for this page', description: 'Another description, long enough to pass the length check of the form.' });
    assert(wfState.pageUpdates.length === before && decodeURIComponent(r.headers.location).includes('changed in Webflow after you opened it') && getJ('audit:siteA').pages.find((p) => p.path === '/about').title === 'Veneers in Antalya, edited in the Designer', 'a page changed in Webflow in the meantime is not overwritten: the write stops and the values from Webflow are shown');
    r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kVen.id, { headers: { cookie } });
    assert(r.body.includes('name="seen_title" value="Veneers in Antalya, edited in the Designer"'), 'and the next Apply starts from the values Webflow has now');
  }
  r = await post('/app/keyword/page', cookie, { id: 'siteA', k: kImp.id, path: 'new' });
  r = await post('/app/keyword/plan', cookie, { id: 'siteA', k: kImp.id });
  r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kImp.id, { headers: { cookie } });
  assert(r.body.includes('Dental implants in Antalya | Lumen Dental') && r.body.includes('/dental-implants-antalya') && r.body.includes('Add the draft to Webflow'), 'a keyword without a page gets a new page drafted from what the site says');
  r = await post('/app/keyword/apply', cookie, { id: 'siteA', k: kImp.id, what: 'newpage', collection: 'colFaq' });
  assert(wfState.items.length === 3 && wfState.items[2].fieldData.name === 'Dental implants in Antalya | Lumen Dental' && wfState.items[2].fieldData.answer.includes('<h3>How long do implants take?</h3>') && wfState.items[2].isDraft, 'the new page lands in the CMS as a draft');
  r = await request(port, 'GET', '/app/site?id=siteA&tab=audit', { headers: { cookie } });
  assert(r.status === 200 && /data-read-from-webflow>3 pages of 3\. Read from Webflow just now\./.test(r.body) && r.body.includes('>Refresh from Webflow</button>') && r.body.includes('The published site is not requested') && !r.body.includes('Download llms.txt') && !r.body.includes('User-agent:'), 'Site health says where its data comes from and when it was read, and offers a refresh');
  assert(r.body.includes("data-webflow-api>The last read of your pages made these calls to Webflow's API and no other request: <code>GET /v2/sites/{site_id}</code> (1 request), <code>GET /v2/sites/{site_id}/pages</code> (1 request) and <code>GET /v2/pages/{page_id}/dom</code> (2 requests).</p>"), 'Site health names the Webflow API calls of its last read, counted');
  assert(r.body.includes('>Title length</span>') && r.body.includes('>Alt text</span>') && r.body.includes('Collection template') && r.body.includes('/app/fix?id=siteA&page=%2Fabout') && !r.body.includes('/app/fix?id=siteA&page=%2Fblog'), 'the findings of each page are listed; a Collection template has no Fix button');
  r = await request(port, 'GET', '/app/llms?id=siteA', { headers: { cookie } });
  assert(r.status === 404, 'the llms.txt download is gone');
  r = await post('/app/fix/schema', cookie, { id: 'siteA', path: '/', schema: '{"@context":"https://schema.org","@type":"Dentist"}' });
  assert(r.status === 404 && !wfState.paths.some((x) => /schema/.test(x)), 'and so is the route that wrote schema markup');
  r = await request(port, 'GET', '/app/fix?id=siteA&page=' + encodeURIComponent('/blog/[slug]'), { headers: { cookie } });
  assert(r.status === 302 && r.headers.location.includes('tab=audit'), 'a Collection template has no fix page');
  r = await request(port, 'GET', '/app/fix?id=siteA&page=%2F', { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('Now in Webflow') && r.body.includes('name="seen_title" value="Lumen Dental"') && r.body.includes('name="seen_description" value="Dentist."') && /data-read-from-webflow>Read from Webflow just now</.test(r.body) && r.body.includes('action="/app/fix/refresh"') && !/schema/i.test(r.body), 'the fix page shows the title and description the page has in Webflow now, when they were read and a refresh');
  {
    // the page changes in Webflow: opening the fix shows the new values, and Refresh reads its content again
    wfState.pages.siteA.find((p) => p.id === 'p1').seo.title = 'Lumen Dental Antalya';
    r = await request(port, 'GET', '/app/fix?id=siteA&page=%2F', { headers: { cookie } });
    assert(r.body.includes('name="seen_title" value="Lumen Dental Antalya"') && !getJ('audit:siteA').pages.find((p) => p.path === '/').issues.includes('title_length'), 'opening a fix reads the title and description from Webflow again');
    wfState.dom.p1.push(textNode('<h1>A second main heading</h1>'));
    r = await post('/app/fix/refresh', cookie, { id: 'siteA', path: '/' });
    assert(r.status === 302 && /Read%20from%20Webflow%20just%20now/.test(r.headers.location) && getJ('audit:siteA').pages.find((p) => p.path === '/').issues.includes('h1_multiple'), 'Refresh from Webflow on a fix page reads the content of the page again');
    wfState.dom.p1.pop();
    r = await post('/app/fix/refresh', cookie, { id: 'siteA', path: '/' });
    assert(!getJ('audit:siteA').pages.find((p) => p.path === '/').issues.includes('h1_multiple'), 'and again after the page is corrected in Webflow');
  }
  r = await post('/app/fix/suggest', cookie, { id: 'siteA', path: '/about', what: 'faq' });
  r = await request(port, 'GET', '/app/fix?id=siteA&page=%2Fabout', { headers: { cookie } });
  assert(r.body.includes('Q: Do UK visitors need a visa?') && r.body.includes('Save the draft') && r.body.includes('We found 2 questions answered on this page.'), 'AI answers are written from the page as Webflow returns it, as a draft to review');
  r = await post('/app/fix/suggest', cookie, { id: 'siteA', path: '/', what: 'meta' });
  r = await request(port, 'GET', '/app/fix?id=siteA&page=%2F', { headers: { cookie } });
  assert(r.body.includes('New title (suggested by AI, change what you like)') && r.body.includes('value="Veneers and smile design in Antalya | Lumen Dental"') && r.body.includes('name="seen_title" value="Lumen Dental Antalya"'), 'an AI suggestion is labelled as one and stays apart from what Webflow has');
  assert(r.body.includes("data-webflow-api>Suggestion written from this page as Webflow's API returned it just now: <code>GET /v2/pages/{page_id}</code> (1 request) and <code>GET /v2/pages/{page_id}/dom</code> (1 request).</p>"), 'and it says what it was written from: the page as these Webflow API calls returned it');
  {
    const before = wfState.pageUpdates.length;
    const HOME_TITLE = 'Lumen Dental | Veneers and implants in Antalya';
    const HOME_DESC = 'Emax veneers, implants and digital smile design in Antalya for patients from the UK and Ireland.';
    r = await post('/app/fix/meta', cookie, { id: 'siteA', path: '/', seen: '1', seen_title: 'Lumen Dental', seen_description: 'Dentist.', title: HOME_TITLE, description: HOME_DESC });
    assert(wfState.pageUpdates.length === before && decodeURIComponent(r.headers.location).includes('changed in Webflow after you opened it'), 'the fix page does not overwrite a title that changed in Webflow after it was shown');
    r = await post('/app/fix/meta', cookie, { id: 'siteA', path: '/', title: HOME_TITLE, description: HOME_DESC });
    assert(wfState.pageUpdates.length === before, 'and it writes nothing for a form that does not say what the user was shown');
    r = await post('/app/fix/meta', cookie, { id: 'siteA', path: '/', seen: '1', seen_title: 'Lumen Dental Antalya', seen_description: 'Dentist.', title: HOME_TITLE, description: HOME_DESC });
    const last = wfState.pageUpdates[wfState.pageUpdates.length - 1];
    assert(wfState.pageUpdates.length === before + 1 && last.id === 'p1' && last.body.seo.title === HOME_TITLE && decodeURIComponent(r.headers.location).includes('Saved to Webflow. Publish your site in Webflow to make it live.') && getJ('audit:siteA').pages.find((p) => p.path === '/').title === HOME_TITLE, 'the title and description are written when the user presses Apply on the values shown, as an unpublished change');
  }
  {
    // a long site, or a Webflow rate limit, leaves the read in parts: nothing is guessed for a page not read yet
    process.env.WEBFLOW_RETRY_BASE_MS = '1';
    wfState.domFail.p2 = 429;
    const at = wfState.domCalls.length;
    r = await post('/app/site/audit', cookie, { id: 'siteA' });
    audit = getJ('audit:siteA');
    about = audit.pages.find((p) => p.path === '/about');
    assert(!audit.complete && audit.pending === 1 && audit.pagesChecked === 2 && about.state === 'pending' && about.words === null && about.content === false && !about.issues.includes('thin') && !about.issues.includes('h1_missing'), 'when Webflow asks to slow down, the page that was not read is marked as not read: no finding is made up for it');
    assert(wfState.domCalls.slice(at).filter((x) => x === 'p2').length === 4 && decodeURIComponent(r.headers.location).includes('2 of 3 pages are read so far. Webflow limits how fast its API may be read. Press "Read the rest" in a minute.') && audit.slowed === 60, 'the rate-limited call is tried three more times, then the read stops and says how far it got and why');
    r = await request(port, 'GET', '/app/site?id=siteA&tab=audit', { headers: { cookie } });
    assert(r.body.includes('>Read the rest</button>') && r.body.includes('Text not read yet') && r.body.includes('The text of 1 page is not read yet: Webflow limits how fast its API may be read'), 'Site health shows what is not read yet and offers to read the rest');
    delete wfState.domFail.p2;
    const at2 = wfState.domCalls.length;
    r = await post('/app/site/audit', cookie, { id: 'siteA', resume: '1' });
    audit = getJ('audit:siteA');
    assert(audit.complete && audit.pending === 0 && audit.pagesChecked === 3 && wfState.domCalls.slice(at2).join() === 'p2' && audit.pages.find((p) => p.path === '/about').faq.length === 2, '"Read the rest" reads only the pages that were left');
    {
      // Webflow says with every answer how many calls it still takes this minute: the read stops short of the limit
      wfState.remaining = 7; // two calls list the site and its pages: five are left, fewer than the app keeps back
      const at3 = wfState.domCalls.length, refusedAt = wfState.refused.length;
      r = await post('/app/site/audit', cookie, { id: 'siteA' });
      audit = getJ('audit:siteA');
      assert(wfState.domCalls.length === at3 && audit.pending === 2 && audit.slowed === 60 && !audit.complete && wfState.remaining === 5 && wfState.refused.length === refusedAt && decodeURIComponent(r.headers.location).includes('Webflow limits how fast its API may be read'), 'near the rate limit of Webflow the read stops before the limit is reached, and says so');
      wfState.remaining = 120; // a minute later Webflow takes calls again
      r = await post('/app/site/audit', cookie, { id: 'siteA', resume: '1' });
      assert(getJ('audit:siteA').complete && getJ('audit:siteA').slowed === 0 && wfState.domCalls.slice(at3).sort().join() === 'p1,p2', 'and reads the rest when asked again');
      wfState.remaining = null;
    }
    wfState.domFail.p2 = 500;
    r = await post('/app/site/audit', cookie, { id: 'siteA' });
    audit = getJ('audit:siteA');
    assert(audit.complete && audit.pages.find((p) => p.path === '/about').state === 'unreadable' && audit.pages.find((p) => p.path === '/about').words === null, 'a page whose content Webflow does not return is listed with its settings and marked as not available');
    r = await request(port, 'GET', '/app/site?id=siteA&tab=audit', { headers: { cookie } });
    assert(r.body.includes('Text not available'), 'and Site health says so');
    delete wfState.domFail.p2;
    r = await post('/app/site/audit', cookie, { id: 'siteA' });
    delete process.env.WEBFLOW_RETRY_BASE_MS;
    assert(getJ('audit:siteA').pages.every((p) => !p.state), 'the next refresh reads every page again');
  }

  console.log("localized sites: writes go to the primary locale");
  assert(wfState.pageUpdates.every((x) => !x.localeId) && wfState.items.every((x) => !x.cmsLocaleId), 'a site without locales is written exactly as before');
  wfState.sites[0].locales = { primary: { id: 'loc_en', cmsLocaleId: 'cms_en', displayName: 'English', tag: 'en', enabled: true }, secondary: [{ id: 'loc_tr', cmsLocaleId: 'cms_tr', displayName: 'Turkish', tag: 'tr', enabled: true }, { id: 'loc_de', cmsLocaleId: 'cms_de', displayName: 'German', tag: 'de', enabled: false }] };
  {
    const now = wfState.pages.siteA.find((p) => p.id === 'p1').seo;
    const before = wfState.pageUpdates.length;
    r = await post('/app/fix/meta', cookie, { id: 'siteA', path: '/', seen: '1', seen_title: now.title, seen_description: now.description, title: 'Lumen Dental | Veneers, implants and smile design', description: 'Emax veneers, implants and digital smile design in Antalya for patients from the UK and Ireland.' });
    assert(r.status === 302 && wfState.pageUpdates.length === before + 1 && decodeURIComponent(r.headers.location).includes('Saved to Webflow'), 'the title and description of a localized site are accepted by Webflow');
    assert(wfState.pageUpdates[wfState.pageUpdates.length - 1].localeId === null && wfState.pageUpdates[wfState.pageUpdates.length - 1].body.seo.title.startsWith('Lumen Dental | Veneers'), 'the title and description go to the primary locale without naming it (Webflow refuses a primary locale id)');
  }
  r = await post('/app/fix/faq', cookie, { id: 'siteA', path: '/about', action: 'cms', collection: 'colFaq', faq: 'Q: Do you speak English?\nA: Yes, every coordinator does.' });
  const lastItem = wfState.items[wfState.items.length - 1];
  assert(!lastItem.cmsLocaleId && lastItem.isDraft === true && lastItem.fieldData.name === 'Do you speak English?', 'CMS drafts are created in the primary locale without naming it');
  assert(getJ('site:siteA').locale && getJ('site:siteA').locale.id === 'loc_en' && getJ('site:siteA').locale.others.join() === 'Turkish', 'the site keeps its languages; a disabled one is left out');
  r = await request(port, 'GET', '/app/fix?id=siteA&page=%2F', { headers: { cookie } });
  assert(r.body.includes('data-locale-note') && r.body.includes('one more language (Turkish)') && r.body.includes('primary language, English, only'), 'the fix page says only the primary language is written');
  r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kVen.id, { headers: { cookie } });
  assert(r.body.includes('data-locale-note'), 'the keyword page says it too, next to Apply');
  delete wfState.sites[0].locales;
  await require('../api/_lib/store').updateSite('siteA', (s) => { s.locale = null; });
  r = await request(port, 'GET', '/app/fix?id=siteA&page=%2F', { headers: { cookie } });
  assert(!r.body.includes('data-locale-note'), 'no note on a site with one language');

  console.log('the panel inside the Webflow Designer');
  const PANEL = require('../api/_lib/webflow').PANEL_ORIGIN;
  assert(PANEL === 'https://6af730d2ef364c450fd995ce.webflow-ext.com' && /^https:\/\/[0-9a-f]{24}\.webflow-ext\.com$/.test(PANEL), 'the panel\'s address is the Designer Extension URI of the app\'s settings, written out');
  {
    // the documents a reviewer and the owner read name the same address as the code, and no older guess
    const fsx = require('fs'), up = require('path').join(__dirname, '..');
    const read = (f) => fsx.readFileSync(require('path').join(up, f), 'utf8');
    const stale = ['REVIEW.md', 'README.md', '.env.example', 'docs/quality-gate.md', 'docs/listing.md', 'extension/README.md'].filter((f) => /<client id>\.webflow-ext\.com/.test(read(f)));
    assert(read('REVIEW.md').includes(PANEL) && read('README.md').includes(PANEL) && read('docs/quality-gate.md').includes(PANEL) && stale.length === 0, 'the review notes, the README and the quality gate name the panel\'s address as the code has it (still naming a guessed address: ' + (stale.join(', ') || 'none') + ')');
  }
  const ext = (route, body, origin) => request(port, route === 'OPTIONS' ? 'OPTIONS' : 'POST', '/ext/' + (route === 'OPTIONS' ? 'context' : route), { headers: Object.assign({ 'content-type': 'application/json' }, origin === null ? {} : { origin: origin || PANEL }), body: route === 'OPTIONS' ? undefined : JSON.stringify(body) });
  r = await ext('OPTIONS');
  assert(r.status === 204 && r.headers['access-control-allow-origin'] === PANEL && /Origin/.test(r.headers.vary || '') && /POST/.test(r.headers['access-control-allow-methods']), 'the panel can call the app from its own address, and only that address is named');
  r = await ext('OPTIONS', null, 'https://evil.example');
  assert(r.status === 403 && !r.headers['access-control-allow-origin'], 'another origin gets no permission to call the panel routes');
  r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' }, 'https://abc123.webflow-ext.com');
  assert(r.status === 403 && !r.headers['access-control-allow-origin'] && !/keyword|engines/.test(r.body), 'the panel of another app is refused, with a valid ID token too');
  r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' }, null);
  assert(r.status === 403, 'a request that names no origin is refused');
  r = await ext('OPTIONS', null, 'https://cid.webflow-ext.com');
  assert(r.status === 403 && !r.headers['access-control-allow-origin'], 'an address made from the OAuth client id is not the panel\'s and is refused');
  {
    // EXT_ORIGINS adds addresses (a second registration of the app); it never opens the routes to everyone
    process.env.EXT_ORIGINS = ' https://0123456789abcdef01234567.webflow-ext.com/ , https://second.example';
    const added = await ext('OPTIONS', null, 'https://0123456789abcdef01234567.webflow-ext.com');
    const second = await ext('OPTIONS', null, 'https://second.example');
    const own = await ext('OPTIONS');
    const stranger = await ext('OPTIONS', null, 'https://evil.example');
    delete process.env.EXT_ORIGINS;
    const after = await ext('OPTIONS', null, 'https://second.example');
    assert(added.status === 204 && added.headers['access-control-allow-origin'] === 'https://0123456789abcdef01234567.webflow-ext.com' && second.status === 204 && own.status === 204 && own.headers['access-control-allow-origin'] === PANEL && stranger.status === 403 && after.status === 403, 'EXT_ORIGINS adds the addresses it names, keeps the panel\'s own, and leaves every other origin refused');
  }
  {
    // a caller that cannot be confirmed gets one and the same answer, whatever the reason
    const refusedOnes = [];
    refusedOnes.push(await ext('context', { siteId: 'siteA', idToken: 'bad-token', pageId: 'p2', path: '/about' }));
    refusedOnes.push(await ext('context', { siteId: 'siteA', idToken: 'idt:otherSite', pageId: 'p2', path: '/about' }));
    refusedOnes.push(await ext('context', { siteId: 'siteNotHere', idToken: 'idt:siteNotHere', pageId: 'x1', path: '/' }));
    wfState.resolveStatus = 500;
    refusedOnes.push(await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' }));
    wfState.resolveStatus = 0;
    const domAt = wfState.domCalls.length, updatesAt = wfState.pageUpdates.length;
    const fixedBefore = getJ('site:siteA').keywords.find((k) => k.id === kVen.id).fixedAt;
    await new Promise((done) => setTimeout(done, 5));
    refusedOnes.push(await ext('suggest', { siteId: 'siteA', idToken: 'idt:otherSite', pageId: 'p2', path: '/about', what: 'meta' }));
    refusedOnes.push(await ext('applied', { siteId: 'siteA', idToken: 'bad-token', pageId: 'p2', path: '/about', keywordId: kVen.id }));
    const first = JSON.parse(refusedOnes[0].body);
    assert(refusedOnes.every((x) => x.status === 200 && x.body === refusedOnes[0].body) && Object.keys(first).sort().join() === 'connect,connectUrl' && first.connect === true && first.connectUrl === 'https://app.test/app?available=1', 'an unknown ID token, a token of another site, a site that is not connected and a failing Webflow all get the same answer: it does not tell which sites use the app');
    assert(wfState.domCalls.length === domAt && wfState.pageUpdates.length === updatesAt && getJ('site:siteA').keywords.find((k) => k.id === kVen.id).fixedAt === fixedBefore, 'and nothing is read or changed for such a caller');
    r = await ext('context', { siteId: 'siteA', pageId: 'p2', path: '/about' });
    assert(r.status === 400, 'a request without an ID token is a bad request');
    r = await ext('context', { siteId: ['siteA'], idToken: 'idt:siteA', pageId: 'p2', path: '/about' });
    assert(r.status === 400, 'and so is one whose site id is not a plain id');
    r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA:user_77', pageId: 'p2', path: '/about' });
    assert(r.status === 200 && JSON.parse(r.body).ok === true, 'a teammate who opens the panel on the same site in the Designer is confirmed by Webflow for that site');
  }
  r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' });
  let ctx = JSON.parse(r.body);
  assert(r.status === 200 && ctx.ok && ctx.page.path === '/about' && ctx.page.audited && ctx.plan.canApply === true && /\/app\/site\?id=siteA/.test(ctx.site.url), 'the panel gets the page it is on, matched by its id');
  assert(ctx.page.readAt > Date.now() - 60000 && ctx.rules.title.min === 20 && ctx.rules.title.max === 65 && ctx.rules.description.aimMax === 155 && !('schemaTypes' in ctx.page) && /tab=audit/.test(ctx.site.healthUrl), 'with the time Site health read it from Webflow, the length limits, and no schema fields');
  assert(ctx.keywords.some((k) => k.text === 'veneers in antalya' && k.answered > 0 && /\/app\/keyword\?id=siteA&k=/.test(k.url)) && ctx.engines.length >= 3, 'and the keywords that belong to the page, with each engine');
  r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'pNew', path: 'about/' });
  assert(JSON.parse(r.body).page.path === '/about', 'a page id the audit has not read is matched by its path');
  {
    // languages: told to the panel from what Webflow says about the site, read again when that is a few minutes old
    const st0 = require('../api/_lib/store');
    assert(ctx.site.languages === null, 'the panel is told nothing about languages on a site that has one');
    wfState.sites[0].locales = { primary: { id: 'loc_en', cmsLocaleId: 'cms_en', displayName: 'English', tag: 'en', enabled: true }, secondary: [{ id: 'loc_tr', cmsLocaleId: 'cms_tr', displayName: 'Turkish', tag: 'tr', enabled: true }, { id: 'loc_de', displayName: 'German', tag: 'de', enabled: false }] };
    r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' });
    const fresh = JSON.parse(r.body).site.languages;
    await st0.updateSite('siteA', (x) => { x.metaAt = Date.now() - 6 * 60000; });
    const sitesAt = wfState.paths.filter((x) => /^GET \/v2\/sites\/siteA$/.test(x)).length;
    r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' });
    const told = JSON.parse(r.body).site.languages;
    assert(fresh === null && told && told.primary === 'English' && told.others.join() === 'Turkish' && wfState.paths.filter((x) => /^GET \/v2\/sites\/siteA$/.test(x)).length === sitesAt + 1,
      'the site is read from Webflow again when its details are more than a few minutes old, and the panel is told the primary language and the other enabled ones (' + JSON.stringify(told) + ')');
    await st0.updateSite('siteA', (x) => { x.metaAt = Date.now() - 6 * 60000; });
    wfState.siteStatus = 500;
    r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' });
    wfState.siteStatus = 0;
    assert(r.status === 200 && JSON.parse(r.body).ok === true && JSON.parse(r.body).site.languages.others.join() === 'Turkish', 'when Webflow cannot be asked about the site just then, the panel still gets its answer, with the languages known so far');
    delete wfState.sites[0].locales;
    await st0.updateSite('siteA', (x) => { x.locale = null; x.metaAt = Date.now(); });
  }
  r = await ext('suggest', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about', what: 'meta' });
  const panelSug = JSON.parse(r.body);
  assert(panelSug.ok && /Lumen Dental/.test(panelSug.meta.title) && panelSug.meta.description.length > 40, 'the panel writes a title and description from the page');
  assert(panelSug.readAt > Date.now() - 60000 && wfState.domCalls[wfState.domCalls.length - 1] === 'p2', 'and the text it writes from is the page as the Webflow API returns it, read at that moment');
  assert(panelSug.pageId === 'p2' && JSON.stringify(panelSug.api) === JSON.stringify([{ call: 'GET /v2/pages/{page_id}', n: 1 }, { call: 'GET /v2/pages/{page_id}/dom', n: 1 }]), 'the answer names the page it was written for and the Webflow API calls it was written from (' + JSON.stringify(panelSug.api) + ')');
  {
    // the Designer names the page by its id: a path that belongs to another page never moves the work to that page
    const domAt = wfState.domCalls.length;
    r = await ext('suggest', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/', what: 'meta' });
    assert(JSON.parse(r.body).pageId === 'p2' && wfState.domCalls.slice(domAt).join() === 'p2', 'a suggestion is written from the page whose id the panel sends, whatever path comes with it');
    r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/' });
    assert(JSON.parse(r.body).page.path === '/about' && JSON.parse(r.body).page.pageId === 'p2', 'and the page the panel is told about is that page too');
    r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'pUnknown', path: '/about' });
    assert(JSON.parse(r.body).page.audited === false && JSON.parse(r.body).page.issues.length === 0, 'a page id Site health has not read gets no findings of another page that has the same path');
  }
  r = await ext('faq', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about', keywordId: kVen.id, faq: [{ q: 'How long do veneers last?', a: 'Usually 10 to 15 years.' }, { q: 'Do UK visitors need a visa?', a: 'Most do not for a short stay.' }] });
  assert(r.status === 404 && !wfState.paths.some((x) => /schema/.test(x)), 'the panel route that wrote FAQ schema is gone');
  wfState.pages.siteB = [{ id: 'pB', title: 'B', slug: 'b', publishedPath: '/b', seo: { title: 'A page of another site', description: '' }, openGraph: {} }];
  wfState.dom.pB = [textNode('<h1>Another site</h1>')];
  const domAtB = wfState.domCalls.length;
  r = await ext('suggest', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'pB', path: '/b', what: 'meta' });
  assert(r.status === 404 && /not part of this site/.test(JSON.parse(r.body).error) && wfState.domCalls.length === domAtB, 'a page of another site is refused whatever id the panel sends, before its content is read');
  delete wfState.pages.siteB;
  {
    // the user sets a title in the Designer; the server takes the values of the page from Webflow, not from the panel
    wfState.pages.siteA.find((p) => p.id === 'p2').seo.title = 'About Lumen Dental, veneers in Antalya';
    const before = wfState.pageUpdates.length;
    r = await ext('applied', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about', title: 'A title the panel made up', description: 'Not what Webflow has.', keywordId: kImp.id });
    assert(JSON.parse(r.body).ok && wfState.pageUpdates.length === before && getJ('audit:siteA').pages.find((x) => x.path === '/about').title === 'About Lumen Dental, veneers in Antalya', 'after a change in the Designer, Site health holds what Webflow has, not what the panel reports, and the server writes nothing');
    assert(getJ('site:siteA').keywords.find((x) => x.id === kImp.id).fixedAt > Date.now() - 60000, 'and the keyword knows about the fix');
  }
  r = await request(port, 'GET', '/ext/context', { headers: { origin: PANEL } });
  assert(r.status === 405, 'the panel routes take POST only');
  {
    process.env.VERCEL_GIT_COMMIT_SHA = '0123456789abcdef0123456789abcdef01234567';
    r = await request(port, 'GET', '/version');
    const v = JSON.parse(r.body);
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    const r2 = await request(port, 'GET', '/version');
    assert(r.status === 200 && v.commit === '0123456789abcdef0123456789abcdef01234567' && v.source === 'https://github.com/silit/aiseodeck/tree/0123456789abcdef0123456789abcdef01234567' && JSON.parse(r2.body).commit === null, '/version names the commit of the public repository that is deployed, and where to read it');
    assert(v.google === 'serpapi' && v.keywordData === 'dataforseo' && !r.body.includes('sk_serp') && !r.body.includes('"dl"'), '/version says where Google\'s AI answers and keyword data come from, and shows no key or login');
  }

  console.log('free plan limits on fixes');
  const u2 = getJ('user:user_1'); u2.plan = 'free'; db.set('user:user_1', JSON.stringify(u2));
  r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' });
  assert(JSON.parse(r.body).plan.canApply === false && /\/app\/settings#plan$/.test(JSON.parse(r.body).plan.upgradeUrl), 'on the free plan the panel is told it cannot apply, with the address of the plans');
  const updatesBefore = wfState.pageUpdates.length;
  const homeNow = wfState.pages.siteA.find((p) => p.id === 'p1').seo;
  r = await post('/app/fix/meta', cookie, { id: 'siteA', path: '/', seen: '1', seen_title: homeNow.title, seen_description: homeNow.description, title: 'A title that is long enough', description: 'A description that is long enough to pass the check.' });
  assert(wfState.pageUpdates.length === updatesBefore && decodeURIComponent(r.headers.location).includes('paid plans'), 'free plan cannot write to Webflow');
  r = await post('/app/keyword/apply', cookie, { id: 'siteA', k: kVen.id, what: 'page', do_meta: '1', title: 'A title that is long enough', description: 'A description that is long enough to pass the check.' });
  assert(wfState.pageUpdates.length === updatesBefore && decodeURIComponent(r.headers.location).includes('paid plans'), 'free plan cannot apply keyword fixes');

  console.log('reports, security, billing');
  r = await post('/app/site/report', cookie, 'id=siteA');
  const tok = getJ('site:siteA').settings.reportToken;
  r = await request(port, 'GET', '/r/' + tok, {});
  assert(r.status === 200 && r.body.includes('AI visibility of Lumen Dental') && r.body.includes('class="kt"') && !r.body.includes('/app/keyword') && !r.body.includes('Sign out'), 'public report shows the deck without app links or signing in');
  r = await request(port, 'GET', '/r/nope-nope-nope', {});
  assert(r.status === 404, 'unknown report link is 404');
  r = await post('/app/site/settings', cookie, 'id=siteA&brand=Hacked', 'https://evil.test');
  assert(r.status === 403 && getJ('site:siteA').project.brand === 'Lumen Dental', 'cross-site posts are blocked');
  r = await request(port, 'GET', '/app/site?id=otherSite', { headers: { cookie } });
  assert(r.status === 404, 'other sites are not reachable');
  r = await request(port, 'GET', '/app/keyword?id=siteA&k=nope', { headers: { cookie } });
  assert(r.status === 302 && decodeURIComponent(r.headers.location).includes('no longer tracked'), 'an unknown keyword goes back to the deck');
  console.log('the access code that opens the Agency plan for a reviewing account');
  {
    const CODE = 'review-access-2026-AbCdEfGh';
    const settings = async () => (await request(port, 'GET', '/app/settings', { headers: { cookie } })).body;
    const tryCode = (code, origin) => post('/app/settings/code', cookie, { code }, origin);
    const notice = (x) => decodeURIComponent(String(x.headers.location || '')).replace(/\+/g, ' ');
    delete process.env.COMPLIMENTARY_CODE;
    r = await tryCode(CODE);
    assert(!(await settings()).includes('/app/settings/code') && r.status === 404 && !getJ('user:user_1').comp, 'with no access code set there is no code form on the Account page, and the address behind it answers "not found"');
    process.env.COMPLIMENTARY_CODE = CODE;
    let pageNow = await settings();
    assert(pageNow.includes('action="/app/settings/code"') && pageNow.includes('<label for="accesscode">Access code</label>') && pageNow.includes('name="plan" value="solo"') && !pageNow.includes(CODE), 'with a code set, the Account page of an account on the free plan has the code form, next to the plans, and does not show the code');
    r = await tryCode('review-access-2026-AbCdEfGX');
    assert(r.status === 302 && /That access code is not valid\./.test(notice(r)) && /#plan$/.test(r.headers.location) && !getJ('user:user_1').comp, 'a wrong code changes nothing');
    r = await tryCode(CODE, 'https://evil.test');
    assert(r.status === 403 && !getJ('user:user_1').comp, 'a code sent from another website is refused, the right one too');
    r = await request(port, 'POST', '/app/settings/code', { headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://app.test' }, body: form({ code: CODE }) });
    assert(r.status === 302 && r.headers.location === '/login', 'and so is one sent without being signed in');
    r = await tryCode('  ' + CODE + ' ');
    const withCode = getJ('user:user_1');
    assert(r.status === 302 && /Your account now has complimentary Agency access\./.test(notice(r)) && withCode.comp && withCode.comp.plan === 'agency' && withCode.comp.at > Date.now() - 60000 && withCode.plan === 'free' && !JSON.stringify(withCode).includes(CODE),
      'the right code gives the account complimentary Agency access; the plan it pays for is untouched and the code itself is not kept on the account');
    pageNow = await settings();
    r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' });
    assert(pageNow.includes('Your account has complimentary Agency access.') && !pageNow.includes('/app/settings/code') && !pageNow.includes('/app/billing/checkout') && JSON.parse(r.body).plan.canApply === true && JSON.parse(r.body).plan.name === 'Agency',
      'the Account page says so and asks for no code and no card, and Apply is open in the panel');
    delete process.env.COMPLIMENTARY_CODE;
    assert((await settings()).includes('Your account has complimentary Agency access.'), 'an account that has the access keeps it when the code is changed or taken away');
    process.env.COMPLIMENTARY_CODE = CODE;
    // five tries an hour for an account: the sixth is refused, the right code too
    { const u = getJ('user:user_1'); delete u.comp; db.set('user:user_1', JSON.stringify(u)); }
    const tries = [];
    for (let i = 0; i < 3; i++) tries.push(notice(await tryCode('wrong-code-number-' + i + '-xxxxxxxx')));
    r = await tryCode(CODE);
    assert(tries.every((t) => /not valid/.test(t)) && /Too many tries\. Wait an hour, then try again\./.test(notice(r)) && !getJ('user:user_1').comp, 'after five tries in an hour the next one is refused, the right code too');
    r = await tryCode(['a', 'b']);
    assert(r.status === 302 && !getJ('user:user_1').comp, 'a code that is not a single piece of text is refused');
    db.delete('rl:code:user_1');
    delete process.env.COMPLIMENTARY_CODE;
  }

  r = await request(port, 'GET', '/app/settings', { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('name="plan" value="solo"') && r.body.includes('10 keywords') && r.body.includes('$19'), 'settings show upgrade buttons and keyword plans');
  assert(r.body.includes('Try free for 7 days') && r.body.includes('US$0 today, then US$19 a month or US$190 a year') && r.body.includes('All prices are in US dollars (USD)'), 'settings offer the 7 day trial on paid plans, with every price in US dollars and the yearly price named');
  {
    const card = (name) => r.body.split('<div class="plan').find((c) => c.includes('<b>' + name));
    const studio = card('Studio'), agency = card('Agency');
    assert(studio && studio.includes('value="monthly"') && !studio.includes('value="yearly"') && studio.includes('US$0 today, then US$49 a month. Cancel') && agency && !agency.includes('/app/billing/checkout'),
      'settings show a button only for a plan and billing period that has a Polar product');
  }
  r = await request(port, 'GET', '/app/start?plan=studio&interval=yearly', { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('name="interval" value="monthly"') && !r.body.includes('Pay yearly'), 'start page falls back to the billing period that can be bought');
  r = await request(port, 'GET', '/app/start?plan=agency&interval=monthly', { headers: { cookie } });
  assert(r.status === 302 && decodeURIComponent(r.headers.location).includes('The Agency plan is not open yet'), 'a plan with no product sends the customer on with the free plan');
  r = await post('/app/billing/checkout', cookie, 'plan=agency&interval=monthly');
  assert(r.status === 502 && r.body.includes('could not be opened right now') && !r.body.includes('Flowdeck') && !r.body.includes('Polar returned'), 'a failed checkout shows plain words, never the product list');
  r = await post('/app/billing/checkout', cookie, 'plan=solo&interval=yearly');
  assert(r.headers.location === 'https://polar.test/checkout/1' && polarState.checkouts[0].products[0] === 'p_solo_y' && polarState.checkouts[0].metadata.app === 'aiseodeck', 'checkout uses the AI SEO Deck yearly product, never the Flowdeck one');
  assert(polarState.checkouts[0].trial_interval === 'day' && polarState.checkouts[0].trial_interval_count === 7 && polarState.checkouts[0].success_url === 'https://app.test/app/billing/return?next=settings&checkout_id={CHECKOUT_ID}', 'checkout carries a 7 day trial and returns with the checkout id');
  r = await request(port, 'GET', '/app/start?plan=studio&interval=monthly', { headers: { cookie } });
  assert(r.status === 200 && r.body.includes('Try Studio free for 7 days') && r.body.includes('<dd>US$0</dd>') && r.body.includes('Not now, continue on the free plan') && r.body.includes('name="from" value="start"'), 'start page shows the trial, today and the first charge');
  const billingLib = require('../api/_lib/billing');
  const store = require('../api/_lib/store');
  process.env.ENGINES = 'none';
  assert(!(await billingLib.canCheckout(getJ('user:user_1'))), 'no checkout while no AI engine can answer');
  delete process.env.ENGINES;
  {
    const coId = '3f1c9a52-0d7e-4c55-9e57-2b6f4d1a8c11';
    const trialEnd = new Date(Date.now() + 7 * 86400000).toISOString();
    polarState.checkout = { id: coId, status: 'succeeded', subscription_id: 'sub_t1', metadata: { user_id: 'user_1', sig: billingLib.sign('user_1'), app: 'aiseodeck' } };
    polarState.subs.sub_t1 = { id: 'sub_t1', status: 'trialing', amount: 1900, currency: 'usd', cancel_at_period_end: false, trial_start: new Date().toISOString(), trial_end: trialEnd, current_period_end: trialEnd, modified_at: new Date().toISOString(), customer_id: 'cus_1', product: { id: 'p_solo_m', name: 'AI SEO Deck Solo', recurring_interval: 'month', metadata: { app: 'aiseodeck', plan: 'solo' } }, metadata: { user_id: 'user_1', sig: billingLib.sign('user_1') } };
    r = await request(port, 'GET', '/app/billing/return?next=setup&checkout_id=' + coId, { headers: { cookie } });
    const u3 = getJ('user:user_1');
    assert(r.status === 302 && decodeURIComponent(r.headers.location).includes('trial is on until') && u3.plan === 'solo' && u3.billing.status === 'on_trial' && u3.billing.trialEnd === trialEnd && u3.trialUsedAt, 'back from checkout, the trial is on at once without waiting for the webhook');
    assert(!billingLib.trialEligible(u3), 'one trial per account');
    r = await request(port, 'GET', '/app', { headers: { cookie } });
    assert(r.body.includes('class="trialchip"') && r.body.includes('Trial, </span>7 days left') && !r.body.includes('Try Solo free'), 'the header shows the days left of the trial');
    r = await request(port, 'GET', '/app/settings', { headers: { cookie } });
    assert(r.body.includes('trial runs until') && r.body.includes('$19 a month is charged') && r.body.includes('Switch in billing') && !r.body.includes('Try free for'), 'settings explain the trial and switch plans through billing');
    r = await post('/app/billing/checkout', cookie, 'plan=studio&interval=monthly');
    assert(r.headers.location === '/app/billing/portal' && polarState.checkouts.length === 1, 'no second checkout while a subscription runs');
    polarState.checkout.metadata = { user_id: 'someone_else', sig: billingLib.sign('someone_else') };
    const other = await billingLib.syncCheckout(Object.assign({}, u3, { billing: {}, plan: 'free' }), coId, { saveUser: async () => {} });
    assert(!other.ok && other.why === 'another account', 'a checkout of another account is never applied');
  }
  const sub = { id: 'sub_1', status: 'active', cancel_at_period_end: false, current_period_end: new Date(Date.now() + 30 * 86400000).toISOString(), modified_at: new Date().toISOString(), customer_id: 'cus_1', product: { id: 'p_solo_m', name: 'AI SEO Deck Solo', recurring_interval: 'month', metadata: { app: 'aiseodeck', plan: 'solo' } }, metadata: { user_id: 'user_1', sig: billingLib.sign('user_1') } };
  const raw = JSON.stringify({ type: 'subscription.active', data: sub });
  const id = 'msg_1', ts = Math.floor(Date.now() / 1000);
  const keyBytes = Buffer.from(process.env.POLAR_WEBHOOK_SECRET.slice(6), 'base64');
  const sig = 'v1,' + crypto.createHmac('sha256', keyBytes).update(`${id}.${ts}.${raw}`).digest('base64');
  const hdrs = { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sig };
  const out = await billingLib.handleWebhook(raw, hdrs, { getUser: store.getUser, saveUser: store.saveUser, enforce: (u) => store.enforceLimit(u) });
  assert(out.status === 200 && getJ('user:user_1').plan === 'solo', 'signed Polar webhook upgrades the plan');
  const bad = await billingLib.handleWebhook(raw, Object.assign({}, hdrs, { 'webhook-signature': 'v1,AAAA' }), { getUser: store.getUser, saveUser: store.saveUser });
  assert(bad.status === 401, 'bad webhook signature refused');

  console.log('perplexity stays off until switched on');
  {
    const engines = require('../api/_lib/engines');
    const htmlLib = require('../api/_lib/html');
    assert(engines.enabled().includes('perplexity') && engines.freeEngines().join() === 'openai,aio,perplexity', 'with PERPLEXITY_ENABLED=1 the engine is on and the free plan keeps it');
    delete process.env.PERPLEXITY_ENABLED;
    assert(!engines.enabled().includes('perplexity') && engines.enabled().length === 6, 'without the switch Perplexity is off, even with its key set');
    assert(engines.freeEngines().join() === 'openai,aio,gemini', 'the free plan then uses ChatGPT, Google AI Overviews and Gemini');
    assert(engines.forLimits({ allEngines: false }).join() === 'openai,aio,gemini' && engines.lockedFor({ allEngines: false }).join() === 'aimode,claude,grok', 'free plan engines and locked columns follow');
    assert(htmlLib.freeEnginesText() === 'ChatGPT, Google AI Overviews and Gemini' && htmlLib.allEnginesCount() === 6, 'the copy says six engines and names the free ones');
    process.env.PERPLEXITY_ENABLED = '1';
  }

  console.log('perplexity agent api');
  {
    const engines = require('../api/_lib/engines');
    const q = 'Best clinic for veneers in Antalya?';
    process.env.PERPLEXITY_API = 'agent';
    let ans = await engines.ask('perplexity', q, { country: 'GB', timeoutMs: 5000 });
    const call = engineCalls.filter((c) => c.e === 'perplexity-agent').pop();
    assert(call && call.effort === 'fast' && call.country === 'GB', 'Agent API asked with effort fast and the country');
    assert(ans.text && ans.queries.length === 2 && ans.sources.length >= 1 && !ans.sources.some((s) => /uncited/.test(s.url)) && ans.consulted.some((s) => /uncited/.test(s.url)), 'Agent API answer read: cited results are sources, the rest consulted, searches kept');
    delete process.env.PERPLEXITY_API;
    flags.sonarGone = true;
    const before = engineCalls.filter((c) => c.e === 'perplexity-agent').length;
    ans = await engines.ask('perplexity', q, { country: 'GB', timeoutMs: 5000 });
    assert(ans.text && engineCalls.filter((c) => c.e === 'perplexity-agent').length === before + 1, 'when Sonar is gone, Perplexity answers come from the Agent API');
    flags.sonarGone = false;
  }

  console.log('slow engines get a full window');
  {
    const jobs = require('../api/_lib/jobs');
    const enginesLib = require('../api/_lib/engines');
    assert(jobs.canStartTask('a.0|grok|0', 13000) && !jobs.canStartTask('a.0|grok|0|w', jobs.FULL_WINDOW_MS - 1) && jobs.canStartTask('a.0|grok|0|w', jobs.FULL_WINDOW_MS), 'a task cut short by our window waits for a full one');
    assert(jobs.windowRetry('a.0', 'grok', 1) === 'a.0|grok|1|w' && jobs.FULL_WINDOW_MS >= 42000, 'the retry keeps its attempt and is marked');
    const realAsk = enginesLib.ask;
    const asked = [];
    let slowMode = 'window'; // 'window': grok needs the full 40 seconds; 'never': grok always times out
    enginesLib.ask = async (engine, text, o) => {
      asked.push({ engine, timeoutMs: o.timeoutMs });
      if (engine === 'grok' && slowMode === 'refused') throw new enginesLib.EngineError('Your team has either used all available credits or reached its monthly spending limit.', 403, false);
      if (engine === 'grok' && (slowMode === 'never' || o.timeoutMs < 40000)) throw new enginesLib.EngineError('timed out', 0, true);
      return { text: 'Lumen Dental is a good choice for veneers.', sources: [], consulted: [], queries: [], ms: 5, model: 'stub' };
    };
    const fakeSite = { id: 'siteSlow', keywords: [{ id: 'k1', text: 'veneers antalya', questions: ['Best clinic for veneers in Antalya?'] }], project: { brand: 'Lumen Dental', domains: ['lumendental.com'], country: 'GB', language: 'en' } };
    try {
      const slow = await store.createRun(fakeSite, { id: 'user_slow' }, ['openai', 'grok'], 'manual', null, true);
      const queueOf = (id) => (db.get('rq:' + id) || []).slice();
      let out = await jobs.workRun(slow.id, Date.now() + 20000);
      let res = await store.results(slow.id);
      assert(out.ok === 1 && out.failed === 0 && out.retry === 1 && res['k1.0|openai'] && res['k1.0|openai'].ok && !res['k1.0|grok'], 'in a short window the fast engine answers and the slow one is not counted as failed');
      assert(queueOf(slow.id).join() === 'k1.0|grok|0|w' && asked.filter((a) => a.engine === 'grok').length === 1, 'the slow answer goes back to the queue marked, attempt not used');
      out = await jobs.workRun(slow.id, Date.now() + 30000);
      assert(asked.filter((a) => a.engine === 'grok').length === 1 && queueOf(slow.id).join() === 'k1.0|grok|0|w', 'a window too short for it does not start it again');
      out = await jobs.workRun(slow.id, Date.now() + 50000);
      res = await store.results(slow.id);
      const last = asked.filter((a) => a.engine === 'grok').pop();
      assert(last.timeoutMs === 40000 && res['k1.0|grok'] && res['k1.0|grok'].ok && !queueOf(slow.id).length, 'a full window gives it 40 seconds and the answer is saved');
      await store.endRun(slow.id);

      slowMode = 'never';
      const stuck = await store.createRun(fakeSite, { id: 'user_slow' }, ['grok'], 'manual', null, true);
      for (let i = 0; i < 3; i++) await jobs.workRun(stuck.id, Date.now() + 50000);
      res = await store.results(stuck.id);
      assert(res['k1.0|grok'] && res['k1.0|grok'].ok === false && res['k1.0|grok'].err === 'timed out' && !queueOf(stuck.id).length, 'an engine that times out with the full 40 seconds fails after three tries instead of looping');
      await store.endRun(stuck.id);

      slowMode = 'refused';
      db.delete('alert:xai');
      const mailsBefore = emails.length;
      const refused = await store.createRun(fakeSite, { id: 'user_slow' }, ['grok'], 'manual', null, true);
      const grokCalls = asked.filter((a) => a.engine === 'grok').length;
      await jobs.workRun(refused.id, Date.now() + 50000);
      res = await store.results(refused.id);
      assert(res['k1.0|grok'] && res['k1.0|grok'].ok === false && res['k1.0|grok'].kind === 'account' && asked.filter((a) => a.engine === 'grok').length === grokCalls + 1, 'an engine that refuses our account is not asked again in the same check');
      assert(emails.length === mailsBefore + 1 && /xAI \(Grok\) needs attention/.test(emails[emails.length - 1].subject), 'and the owner is told');
      await store.endRun(refused.id);

      // the last answers in flight with an open page are never cut off by the background job finishing the run
      slowMode = 'window';
      const race = await store.createRun(fakeSite, { id: 'user_slow' }, ['grok'], 'manual', null, true);
      race.lastProgressAt = Date.now() - 10 * 60000;
      await store.saveRun(race);
      await store.lock('run:' + race.id, 60); // a page pump is working on it
      const inFlight = await store.takeTasks(race.id, 12);
      let fin = await jobs.maybeFinish(race.id, Date.now());
      assert(inFlight.length === 1 && fin === false && (await store.getRun(race.id)).status === 'running', 'a run is not finished while a worker has its last answer in flight');
      await store.requeue(race.id, ...inFlight);
      await store.unlock('run:' + race.id);
      fin = await jobs.maybeFinish(race.id, Date.now());
      assert(fin === false && (await store.tasksLeft(race.id)) === 1, 'an answer back in the queue keeps the run going');
      await store.takeTasks(race.id, 12); // lost for good: nobody works on it any more
      fin = await jobs.maybeFinish(race.id, Date.now());
      assert(fin === true && (await store.getRun(race.id)).status === 'done', 'with nothing left and nobody working, a stale run is finished as it is');
    } finally {
      enginesLib.ask = realAsk;
    }
  }

  console.log('plain errors for customers, alerts for the owner');
  {
    const alerts = require('../api/_lib/alerts');
    const llm = require('../api/_lib/llm');
    const callsBefore = engineCalls.length, mailsBefore = emails.length;
    const cutReply = await llm.generateJSON({ system: 'Test writer.', prompt: 'CUTSHORT please', maxTokens: 300 });
    const cutCall = engineCalls.slice(callsBefore).find((c) => c.e === 'gen-max');
    assert(cutReply && cutReply.from === 'gemini' && cutCall && cutCall.max >= 4000 && emails.length === mailsBefore, 'writing: a reply cut short at the token limit goes to the next provider without an alert, and the limit leaves room for reasoning');
    const proseReply = await llm.generateJSON({ system: 'Test writer.', prompt: 'NOJSON please' });
    assert(proseReply && proseReply.from === 'gemini', 'writing: a reply that is not JSON goes to the next provider');
    const t0 = Date.now();
    const slowReply = await llm.generateJSON({ system: 'Test writer.', prompt: 'SLOWGEN please', timeoutMs: 400, budgetMs: 8000 });
    assert(slowReply && slowReply.from === 'gemini' && Date.now() - t0 < 1400, 'writing: a provider that takes too long hands over to the next one while the time budget lasts');
    const t1 = Date.now();
    const raced = await llm.generateJSON({ system: 'Test writer.', prompt: 'SLOWGEN please', race: true, timeoutMs: 5000, budgetMs: 8000 });
    assert(raced && raced.from === 'gemini' && Date.now() - t1 < 1200, 'writing: for a step a visitor waits on, two providers are asked at once and the first answer is used');
    const cutRaced = await llm.generateJSON({ system: 'Test writer.', prompt: 'CUTSHORT please', race: true, maxTokens: 300 });
    assert(cutRaced && cutRaced.from === 'gemini' && emails.length === mailsBefore, 'writing: in a race, a reply cut short loses to the one that can be read, without an alert');
    const k = (message, status) => alerts.kindOf({ message, status });
    assert(k('You exceeded your current quota, please check your plan and billing details.', 429) === 'account' && k('Rate limit reached for gpt-6 in organization org-1 on requests per min. Please try again in 1s.', 429) === 'busy', 'OpenAI: an empty balance needs the owner, a rate limit passes');
    assert(k('Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.', 400) === 'account' && k('Overloaded', 529) === 'busy', 'Anthropic: low credit balance, overload');
    assert(k('Your team has either used all available credits or reached its monthly spending limit.', 403) === 'account' && k('Incorrect API key provided: sk-x', 401) === 'account', 'xAI credits, a wrong key');
    assert(k('Google results: You are not authorized to access this resource.', 40100) === 'account' && k('Keyword data: Payment Required.', 40200) === 'account' && k('Google results: Internal Server Error.', 50000) === 'busy' && k('Google results: Invalid Field.', 40501) === 'other', 'DataForSEO codes');
    assert(k('timed out', 0) === 'timeout' && k('Resource has been exhausted (e.g. check quota).', 429) === 'busy', 'timeouts and Gemini rate limits');
    // DataForSEO's five-digit codes: until 24 November 2026 every code from 40100 to 40399 was read as a refusal of our account
    assert(k('Google results: Internal SE Server Error.', 40101) === 'busy' && k('Google results: Task execution failed, please try to resubmit the task.', 40103) === 'busy' && k('Keyword data: The rate-limit per minute has been exceeded.', 40202) === 'busy' && k('Keyword data: The duplicate task limit per hour has been exceeded.', 40205) === 'busy' && k('Google results: Too many simultaneous queries.', 40209) === 'busy' && k('Google results: 3rd Party API Service Unavailable.', 50301) === 'busy', 'DataForSEO: a request that Google or DataForSEO could not serve this time passes (40101, 40103, the limits on requests, trouble on its side)');
    assert(k('Google results: Response timeout.', 40107) === 'timeout' && k('Keyword data: Internal Error - Timeout.', 50401) === 'timeout' && k('Google results: Target page took too long to respond.', 50402) === 'timeout', 'DataForSEO: an answer that took too long is a timeout');
    assert([40100, 40104, 40200, 40201, 40203, 40204, 40207, 40210].every((code) => k('words that say nothing', code) === 'account') && k('Keyword data: Error while checking the balance.', 50001) === 'busy' && k('Google results: No Search Results.', 40102) === 'other', 'DataForSEO: only the codes about our account call for the owner, and the code decides, not a word in the message');
    // DataForSEO is still the way to Google's AI answers when no SerpApi key is set: the same checks without the key
    const serpKey = process.env.SERPAPI_API_KEY;
    delete process.env.SERPAPI_API_KEY;
    try {
      // the requests themselves, against the stand-in for DataForSEO, and a check that meets them
      const enginesReal = require('../api/_lib/engines');
      assert(enginesReal.googleSource() === 'dataforseo' && alerts.serviceOf('aio') === 'dataforseo', 'without a SerpApi key the Google engines go through DataForSEO');
      const jobsReal = require('../api/_lib/jobs');
      const tryAsk = async (engine, keyword) => { try { return { out: await enginesReal.ask(engine, keyword, { country: 'GB', language: 'en', timeoutMs: 4000 }) }; } catch (e) { return { e }; } };
      const down = await tryAsk('aio', 'veneers antalya SEDOWN one'), downMode = await tryAsk('aimode', 'veneers antalya SEDOWN one');
      assert(down.e && down.e.status === 40101 && down.e.retry === true && alerts.kindOf(down.e) === 'busy' && down.e.message === 'Google results: Internal SE Server Error.' && downMode.e && downMode.e.status === 40101 && downMode.e.retry === true, 'Google results: 40101 is an error worth another try and is not about our account, for AI Overviews and AI Mode alike');
      const taskFailed = await tryAsk('aio', 'veneers antalya TASKFAILED'), tooMany = await tryAsk('aio', 'veneers antalya TOOMANY');
      assert(taskFailed.e && taskFailed.e.retry === true && alerts.kindOf(taskFailed.e) === 'busy' && tooMany.e && tooMany.e.retry === true && alerts.kindOf(tooMany.e) === 'busy', 'Google results: a task that failed and too many requests at once are tried again too');
      const nothing = await tryAsk('aio', 'veneers antalya NORESULTS'), nothingMode = await tryAsk('aimode', 'veneers antalya NORESULTS');
      assert(nothing.out && nothing.out.none === true && !nothing.out.text && nothingMode.out && nothingMode.out.none === true, 'Google results: "No Search Results" is not an error, Google showed nothing and so no AI answer');
      const noFunds = await tryAsk('aio', 'veneers antalya NOFUNDS');
      assert(noFunds.e && noFunds.e.status === 40210 && noFunds.e.retry === false && alerts.kindOf(noFunds.e) === 'account', 'Google results: an empty balance is not tried again and is about our account');

      const alarms = () => emails.filter((e) => /DataForSEO needs attention/.test(e.subject)).length;
      const siteOf = (id, text) => ({ id, keywords: [{ id: 'k1', text, questions: ['Best clinic for veneers in Antalya?'] }], project: { brand: 'Lumen Dental', domains: ['lumendental.com'], country: 'GB', language: 'en' } });
      const sent = (text) => engineCalls.filter((c) => c.e === 'aio' && c.p === text).length;
      const runAio = async (id, text) => { const run = await store.createRun(siteOf(id, text), { id: 'user_dfs' }, ['aio'], 'manual', null, true); for (let i = 0; i < 4; i++) await jobsReal.workRun(run.id, Date.now() + 50000); const res = await store.results(run.id); await store.endRun(run.id); return res['k1.k|aio']; };
      db.delete('alert:dataforseo');
      const alarmsBefore = alarms();
      const flaky = await runAio('siteDfs1', 'veneers antalya SEDOWN-TWICE');
      assert(flaky && flaky.ok && !flaky.none && flaky.mentioned && sent('veneers antalya SEDOWN-TWICE') === 3, 'a check: Google fails twice and answers the third time, so the search is asked again and its answer is saved');
      const stuck = await runAio('siteDfs2', 'veneers antalya SEDOWN always');
      assert(stuck && stuck.ok === false && stuck.kind === 'busy' && sent('veneers antalya SEDOWN always') === 3 && alerts.engineText(stuck) === alerts.ENGINE_TEXT.busy, 'a check: when Google keeps failing the search is asked three times, then shown as busy');
      const empty = await runAio('siteDfs3', 'veneers antalya NORESULTS check');
      assert(empty && empty.ok && empty.none && sent('veneers antalya NORESULTS check') === 1, 'a check: a search with no results is asked once and saved as "no AI answer"');
      assert(alarms() === alarmsBefore && !db.has('alert:dataforseo'), 'none of these tells the owner that the account needs attention');
      const broke = await runAio('siteDfs4', 'veneers antalya NOFUNDS check');
      assert(broke && broke.ok === false && broke.kind === 'account' && sent('veneers antalya NOFUNDS check') === 1 && alarms() === alarmsBefore + 1, 'a check: an empty balance is asked once, and that is when the owner is told');
    } finally { process.env.SERPAPI_API_KEY = serpKey; }
    {
      // SerpApi, the way to Google's AI answers when its key is set: the requests themselves, and a check that meets them
      const enginesReal = require('../api/_lib/engines');
      const jobsReal = require('../api/_lib/jobs');
      assert(enginesReal.googleSource() === 'serpapi' && alerts.serviceOf('aio') === 'serpapi' && alerts.serviceOf('aimode') === 'serpapi' && alerts.serviceOf('gemini') === 'gemini', 'with a SerpApi key the Google engines go through SerpApi, and their failures are reported as SerpApi\'s');
      const tryAsk = async (engine, keyword, country) => { try { return { out: await enginesReal.ask(engine, keyword, { country: country || 'GB', language: 'en', timeoutMs: 4000 }) }; } catch (e) { return { e }; } };
      const aioOk = await tryAsk('aio', 'veneers antalya serp');
      const aioCall = engineCalls.filter((c) => c.e === 'aio' && c.p === 'veneers antalya serp').pop();
      assert(aioOk.out && aioOk.out.text === 'Lumen Dental and Bright Smile Clinic are popular for veneers in Antalya.' && aioOk.out.sources.map((x) => x.host).join() === 'lumendental.com,trustpilot.com' && aioOk.out.model === 'google-ai-overview' && aioCall.engine === 'google' && aioCall.gl === 'uk' && aioCall.hl === 'en' && aioCall.key === 'sk_serp',
        'AI Overviews: engine=google for the UK market (gl=uk, hl=en); the text blocks are the answer and the references its sources');
      const usOk = await tryAsk('aio', 'veneers antalya serp us', 'US');
      assert(usOk.out && engineCalls.filter((c) => c.e === 'aio' && c.p === 'veneers antalya serp us').pop().gl === 'us', 'and gl=us for the United States');
      const modeOk = await tryAsk('aimode', 'veneers antalya serp');
      assert(modeOk.out && modeOk.out.text === 'For veneers in Antalya, patients often choose Lumen Dental, then Bright Smile Clinic. Lumen Dental uses digital smile design.' && modeOk.out.model === 'google-ai-mode' && modeOk.out.sources.length === 2 && engineCalls.filter((c) => c.e === 'aimode' && c.p === 'veneers antalya serp').pop().engine === 'google_ai_mode',
        'AI Mode: engine=google_ai_mode; its markdown is the answer, without the citation links, and the references its sources');
      const moreBefore = engineCalls.filter((c) => c.e === 'aio-more').length;
      const late = await tryAsk('aio', 'veneers antalya LATE');
      assert(late.out && /Lumen Dental/.test(late.out.text) && late.out.sources.length === 2 && engineCalls.filter((c) => c.e === 'aio-more').length === moreBefore + 1 && engineCalls.filter((c) => c.e === 'aio-more').pop().p === 'veneers antalya LATE',
        'AI Overviews sent late: the page_token is used once with engine=google_ai_overview and that answer is read');
      const lists = await tryAsk('aimode', 'veneers antalya LISTS');
      assert(lists.out && lists.out.text === 'Clinics for veneers in Antalya\n- Lumen Dental: digital smile design\n- Bright Smile Clinic: emax veneers\n- open on Saturdays\nPrices depend on the material.\nClinic | From\nLumen Dental | GBP 200', 'an answer in headings, lists, nested lists, inner blocks and a table is read in order (' + JSON.stringify(lists.out && lists.out.text) + ')');
      const marked = await tryAsk('aio', 'veneers antalya MARKS'), markedMode = await tryAsk('aimode', 'veneers antalya MARKS');
      assert(marked.out && marked.out.text === 'Top clinics for veneers include Lumen Dental and Bright Smile Clinic.' && markedMode.out && markedMode.out.text === 'Patients often choose Lumen Dental.', 'Google\'s highlight marks are taken out of the answer, in AI Overviews and in AI Mode\'s markdown');
      const noAio = await tryAsk('aio', 'implants antalya serp');
      assert(noAio.out && noAio.out.none === true && !noAio.out.text, 'results with no AI Overview: no AI answer, not an error');
      const nothing = await tryAsk('aio', 'veneers antalya NORESULTS'), nothingMode = await tryAsk('aimode', 'veneers antalya NORESULTS');
      assert(nothing.out && nothing.out.none === true && nothingMode.out && nothingMode.out.none === true, '"hasn\'t returned any results" is not an error: Google showed nothing, so no AI answer');
      const down = await tryAsk('aio', 'veneers antalya SEDOWN one'), hourly = await tryAsk('aimode', 'veneers antalya HOURLY');
      assert(down.e && down.e.status === 503 && down.e.retry === true && alerts.kindOf(down.e) === 'busy' && hourly.e && hourly.e.status === 429 && hourly.e.retry === true && alerts.kindOf(hourly.e) === 'busy', 'a search SerpApi could not serve, and too many searches in an hour, are tried again and are not about our account');
      const noFunds = await tryAsk('aio', 'veneers antalya NOFUNDS'), badKey = await tryAsk('aimode', 'veneers antalya BADKEY');
      assert(noFunds.e && noFunds.e.status === 429 && noFunds.e.retry === false && alerts.kindOf(noFunds.e) === 'account' && badKey.e && badKey.e.status === 401 && badKey.e.retry === false && alerts.kindOf(badKey.e) === 'account', 'no searches left and a wrong key are not tried again and are about our account');
      assert([down, hourly, noFunds, badKey].every((x) => x.e && !x.e.message.includes('sk_serp') && x.e.message.startsWith('Google results: ')), 'the key, which SerpApi takes in the address, is in no error message');
      const alarms = () => emails.filter((e) => /SerpApi needs attention/.test(e.subject)).length;
      const siteOf = (id, text) => ({ id, keywords: [{ id: 'k1', text, questions: ['Best clinic for veneers in Antalya?'] }], project: { brand: 'Lumen Dental', domains: ['lumendental.com'], country: 'GB', language: 'en' } });
      const sent = (text) => engineCalls.filter((c) => c.e === 'aio' && c.p === text).length;
      const runAio = async (id, text) => { const run = await store.createRun(siteOf(id, text), { id: 'user_serp' }, ['aio'], 'manual', null, true); for (let i = 0; i < 4; i++) await jobsReal.workRun(run.id, Date.now() + 50000); const res = await store.results(run.id); await store.endRun(run.id); return res['k1.k|aio']; };
      db.delete('alert:serpapi');
      const alarmsBefore = alarms();
      const flaky = await runAio('siteSerp1', 'veneers antalya SEDOWN-TWICE serp');
      assert(flaky && flaky.ok && !flaky.none && flaky.mentioned && sent('veneers antalya SEDOWN-TWICE serp') === 3, 'a check: SerpApi fails twice and answers the third time, so the search is asked again and its answer is saved');
      const month = new Date().toISOString().slice(0, 7);
      const serpCount = () => parseInt(db.get('serp:' + month) || '0', 10);
      const c0 = serpCount();
      const lateRun = await runAio('siteSerp4', 'veneers antalya LATE serp check');
      const c1 = serpCount();
      const plainRun = await runAio('siteSerp5', 'veneers antalya serp check two');
      assert(lateRun && lateRun.ok && !lateRun.none && c1 === c0 + 2 && plainRun && plainRun.ok && serpCount() === c1 + 1, 'an answer counts the SerpApi searches it took this month: two when Google sent its AI Overview late, one otherwise');
      const empty = await runAio('siteSerp2', 'veneers antalya NORESULTS serp check');
      assert(empty && empty.ok && empty.none && sent('veneers antalya NORESULTS serp check') === 1 && alarms() === alarmsBefore && !db.has('alert:serpapi'), 'a check: no results is asked once, saved as "no AI answer", and nobody is alarmed');
      const broke = await runAio('siteSerp3', 'veneers antalya NOFUNDS serp check');
      const mail = emails.filter((e) => /SerpApi needs attention/.test(e.subject)).pop();
      assert(broke && broke.ok === false && broke.kind === 'account' && sent('veneers antalya NOFUNDS serp check') === 1 && alarms() === alarmsBefore + 1 && mail.text.includes('https://serpapi.com/dashboard') && !mail.text.includes('sk_serp'), 'a check: no searches left is asked once, and the owner is told where to look, without the key');

      // SerpApi's searches of an hour (50 on the free plan): past the cap, Google's tasks wait for the next hour
      const accountAsDefault = flags.serpAccount;
      const capKept = process.env.SERPAPI_HOURLY_CAP;
      delete process.env.SERPAPI_HOURLY_CAP;
      assert(jobsReal.serpHourlyCap() === 45, 'by default a check uses at most 45 SerpApi searches in a clock hour, under the free plan\'s 50');
      process.env.SERPAPI_HOURLY_CAP = '45';
      try {
        const hourKey = 'serph:' + new Date().toISOString().slice(0, 13);
        const hourCount = () => parseInt(db.get(hourKey) || '0', 10);
        const start = (id, text, engs) => store.createRun(siteOf(id, text), { id: 'user_serp' }, engs || ['aio'], 'manual', null, true);
        const queued = (run) => db.get('rq:' + run.id) || [];
        const nextHour = new Date(); nextHour.setUTCMinutes(60, 0, 0);

        // the hour's searches are used by our count
        const capRun = await start('siteSerpH1', 'veneers antalya hour cap', ['aio', 'openai']);
        db.set(hourKey, '45');
        const w1 = await jobsReal.workRun(capRun.id, Date.now() + 50000);
        let res = await store.results(capRun.id);
        const waiting = await store.getRun(capRun.id);
        assert(w1.later && w1.waiting && w1.ok === 1 && !res['k1.k|aio'] && res['k1.0|openai'] && res['k1.0|openai'].ok && sent('veneers antalya hour cap') === 0 && queued(capRun).join() === 'k1.k|aio|0' && hourCount() === 45 && waiting.serpWait === nextHour.getTime() && w1.waitUntil === nextHour.getTime(),
          'this hour\'s SerpApi searches are used: AI Overviews waits in the queue, not asked and not failed, while ChatGPT answers');
        assert(!(await jobsReal.maybeFinish(capRun.id, Date.now() + 10 * 60000)), 'and the check stays open, also past the time after which a check with no tasks left is finished');
        const w1b = await jobsReal.workRun(capRun.id, Date.now() + 50000);
        assert(w1b.later && w1b.waiting && w1b.ok === 0 && w1b.failed === 0 && sent('veneers antalya hour cap') === 0 && queued(capRun).length === 1, 'another pass in the same hour asks nothing');
        db.delete(hourKey); // the next hour
        await jobsReal.workRun(capRun.id, Date.now() + 50000);
        res = await store.results(capRun.id);
        assert(res['k1.k|aio'] && res['k1.k|aio'].ok && res['k1.k|aio'].mentioned && sent('veneers antalya hour cap') === 1 && hourCount() === 1 && (await jobsReal.maybeFinish(capRun.id, Date.now())), 'the next hour it is asked, answered, counted in that hour, and the check finishes with both answers');

        // SerpApi itself says the hour's searches are used (429), and its Account API shows searches left
        db.delete(hourKey);
        db.delete('alert:serpapi');
        const alarmsH = alarms(), accountCalls = serpAccountCalls.length;
        const onceRun = await start('siteSerpH2', 'veneers antalya HOURLY-ONCE check');
        const w2 = await jobsReal.workRun(onceRun.id, Date.now() + 50000);
        res = await store.results(onceRun.id);
        assert(w2.later && w2.waiting && w2.failed === 0 && !res['k1.k|aio'] && sent('veneers antalya HOURLY-ONCE check') === 1 && queued(onceRun).join() === 'k1.k|aio|0' && hourCount() === 45 && alarms() === alarmsH && !db.has('alert:serpapi') && serpAccountCalls.length === accountCalls + 1 && serpAccountCalls[serpAccountCalls.length - 1].key === 'sk_serp',
          'SerpApi answers 429 for the hour and its Account API shows searches left: the task waits with no attempt counted, the hour is full for every check, and nobody is alarmed');
        const onceSaved = await store.getRun(onceRun.id);
        assert(Array.isArray(onceSaved.serpRefused) && onceSaved.serpRefused.join() === hourKey.slice(6) && onceSaved.serpWait === nextHour.getTime(), 'the check notes the hour in which SerpApi refused it');
        await jobsReal.workRun(onceRun.id, Date.now() + 50000);
        assert(sent('veneers antalya HOURLY-ONCE check') === 1, 'later in that hour nothing is sent');
        db.delete(hourKey);
        await jobsReal.workRun(onceRun.id, Date.now() + 50000);
        res = await store.results(onceRun.id);
        assert(res['k1.k|aio'] && res['k1.k|aio'].ok && sent('veneers antalya HOURLY-ONCE check') === 2 && (await jobsReal.maybeFinish(onceRun.id, Date.now())), 'the next hour it is asked again and answered, and the check finishes');

        // a check waits for SerpApi's hours in at most 3 different hours, so that it always ends
        db.delete(hourKey);
        const stuckRun = await start('siteSerpH3', 'veneers antalya HOURLY stuck');
        const stuckSaved = await store.getRun(stuckRun.id);
        stuckSaved.serpRefused = ['2026-12-01T01', '2026-12-01T02', '2026-12-01T03'];
        await store.saveRun(stuckSaved);
        for (let i = 0; i < 4; i++) await jobsReal.workRun(stuckRun.id, Date.now() + 50000);
        res = await store.results(stuckRun.id);
        assert(jobsReal.SERP_REFUSED_HOURS === 3 && res['k1.k|aio'] && res['k1.k|aio'].ok === false && res['k1.k|aio'].kind === 'busy' && sent('veneers antalya HOURLY stuck') === 3 && alarms() === alarmsH && (await jobsReal.maybeFinish(stuckRun.id, Date.now())),
          'after SerpApi refused a check in 3 different hours, a refusal fails like other errors: asked 3 times, shown as busy, and the check ends');

        // what a 429 means: the Account API's searches left, then the words of the error and the Account API's own count
        const E = (status, kind) => Object.assign(new enginesReal.EngineError('Google results: x', status, true), kind ? { kind } : {});
        const classify = async (account, status, kind) => { flags.serpAccount = account; const e = E(status, kind); const used = await enginesReal.serpHourUsed(e); return { used, kind: e.kind, retry: e.retry }; };
        const c1 = await classify(accountAsDefault, 429);
        const c2 = await classify(accountAsDefault, 429, 'account');
        const c3 = await classify({ total_searches_left: 120, this_hour_searches: 50, account_rate_limit_per_hour: 50 }, 429, 'account');
        const c4 = await classify({ total_searches_left: 0, this_hour_searches: 10, account_rate_limit_per_hour: 50 }, 429);
        const c5 = await classify(null, 429);
        const c6 = await classify(null, 429, 'account');
        const c7 = await classify(accountAsDefault, 503);
        flags.serpAccount = accountAsDefault;
        assert(c1.used && !c2.used && c2.kind === 'account' && c3.used && !c4.used && c4.kind === 'account' && c4.retry === false && c5.used && !c6.used && c6.kind === 'account' && !c7.used,
          'a 429 is the hour when the Account API shows searches left; it is the account when none are left, or when its words name the account and the Account API does not show the hour used; without the Account API its words decide; any other status is not the hour');

        // the Account API shows no searches left: a 429 is about our account whatever its words
        db.delete('alert:serpapi');
        flags.serpAccount = { total_searches_left: 0, this_hour_searches: 0, account_rate_limit_per_hour: 50 };
        const emptyAccount = await runAio('siteSerpH4', 'veneers antalya HOURLY account empty');
        flags.serpAccount = accountAsDefault;
        assert(emptyAccount && emptyAccount.ok === false && emptyAccount.kind === 'account' && sent('veneers antalya HOURLY account empty') === 1 && alarms() === alarmsH + 1, 'a 429 while the Account API shows no searches left: asked once, and the owner is told');

        // our own count of the hour: one search per answer, two for an AI Overview Google sent late
        db.delete(hourKey);
        await runAio('siteSerpH5', 'veneers antalya LATE hour count');
        const h1 = hourCount();
        await runAio('siteSerpH6', 'veneers antalya hour count two');
        assert(h1 === 2 && hourCount() === 3, 'this hour\'s count: two searches for an AI Overview sent late, one otherwise');

        // the daily cap of engine calls stops a Google task: its search is not counted in the hour
        db.delete(hourKey);
        const dayKey = 'calls:' + store.day();
        const callsKept = db.get(dayKey);
        db.set(dayKey, String(parseInt(process.env.MAX_DAILY_CALLS || '', 10) || 1500));
        const budgetRun = await start('siteSerpH7', 'veneers antalya daily cap');
        const w7 = await jobsReal.workRun(budgetRun.id, Date.now() + 50000);
        if (callsKept === undefined) db.delete(dayKey); else db.set(dayKey, callsKept);
        assert(w7.budget && !w7.later && hourCount() === 0 && sent('veneers antalya daily cap') === 0 && queued(budgetRun).length === 1, 'the daily cap of engine calls stops a Google task: it waits in the queue and its search is not counted in the hour');
        await store.endRun(budgetRun.id);

        // SERPAPI_HOURLY_CAP sets the cap
        process.env.SERPAPI_HOURLY_CAP = '2';
        db.set(hourKey, '2');
        const envRun = await start('siteSerpH8', 'veneers antalya cap two');
        const w8 = await jobsReal.workRun(envRun.id, Date.now() + 50000);
        assert(w8.later && sent('veneers antalya cap two') === 0, 'SERPAPI_HOURLY_CAP sets the cap');
        await store.endRun(envRun.id);
        db.delete(hourKey);
      } finally {
        flags.serpAccount = accountAsDefault;
        process.env.SERPAPI_HOURLY_CAP = capKept;
      }
    }
    assert(alerts.engineText({ ok: false, err: 'Google results: You are not authorized to access this resource. See your login details here: https://app.dataforseo.com/api-access' }) === alerts.ENGINE_TEXT.account, 'older saved failures also show plain words');
    assert(alerts.publicText(Object.assign(new Error('The AI reply could not be read. Try again.'), { public: true }), 'x') === 'The AI reply could not be read. Try again.' && alerts.publicText(new Error('AI provider: You exceeded your current quota'), alerts.WRITING_TEXT) === alerts.WRITING_TEXT, 'only our own messages reach customers as they are');
    db.delete('alert:dataforseo');
    const before = emails.length;
    let kind = await alerts.report('dataforseo', { message: 'Keyword data: Payment Required.', status: 40200 }, 'monthly searches');
    const mail = emails[emails.length - 1];
    assert(kind === 'account' && emails.length === before + 1 && mail.to[0] === 'info@silitlabs.com' && mail.subject === 'AI SEO Deck: DataForSEO needs attention' && mail.text.includes('https://app.dataforseo.com') && mail.text.includes('monthly searches'), 'the owner gets an email that says what failed and where to fix it');
    await alerts.report('dataforseo', { message: 'Keyword data: Payment Required.', status: 40200 }, 'monthly searches');
    kind = await alerts.report('openai', { message: 'Rate limit reached', status: 429 }, 'writing');
    assert(emails.length === before + 1 && kind === 'busy', 'at most one email per service every 6 hours, none for a rate limit');

    // writing falls back to the next provider when one refuses our account
    const llmLib = require('../api/_lib/llm');
    const realFetch = global.fetch;
    db.delete('alert:openai');
    global.fetch = (url, o) => (/\/v1\/responses$/.test(String(url)) && !JSON.parse(o.body).tools
      ? Promise.resolve(new Response(JSON.stringify({ error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota' } }), { status: 429, headers: { 'Content-Type': 'application/json' } }))
      : realFetch(url, o));
    let text = '';
    try { text = await llmLib.generate({ system: 'Write a short line.', prompt: 'Lumen Dental veneers', maxTokens: 50 }); } finally { global.fetch = realFetch; }
    assert(text && /Lumen Dental|clinic|Prices/i.test(text) && emails.some((e) => e.subject === 'AI SEO Deck: OpenAI needs attention'), 'with no OpenAI credit the fixes are written by the next provider and the owner is told');
  }

  console.log('cost guard');
  process.env.MAX_DAILY_CALLS = '1';
  await store.updateSite('siteA', (s) => { s.sched.nextRunAt = Date.now() - 1000; });
  r = await request(port, 'GET', '/cron/tick', { headers: { authorization: 'Bearer cronkey' } });
  const tickOut = JSON.parse(r.body);
  site = getJ('site:siteA');
  assert(tickOut.started === 1 && tickOut.budget === true && site.sched.runId, 'daily call budget stops work and keeps the run for later');
  delete process.env.MAX_DAILY_CALLS;

  console.log('delete account');
  r = await request(port, 'GET', '/app/settings', { headers: { cookie } });
  assert(r.body.includes('deletes everything we stored') && r.body.includes('the Webflow access tokens') && r.body.includes('The app stays listed in Webflow until you remove it there'), 'the account page says what deleting the account deletes and what it leaves to Webflow');
  r = await post('/app/delete', cookie, 'sure=1');
  assert(r.status === 200 && r.body.includes('Your account is deleted') && r.body.includes('Uninstall App') && !db.get('user:user_1') && !db.get('site:siteA') && !db.get('audit:siteA') && !db.get('hist:siteA') && !db.get('res:' + run4.id) && ![...db.keys()].some((k) => k.startsWith('email:')), 'account and all site data deleted, single keyword checks included, and the page says how to remove the app in Webflow');
  assert(wfState.revokeCalls.length === 0 && (r.headers['set-cookie'] || []).some((c) => c.startsWith('ad_session=;')), 'the stored tokens are deleted with the account and the session ends; nothing is revoked at Webflow');
  r = await request(port, 'GET', '/app', { headers: { cookie } });
  assert(r.status === 302 && r.headers.location === '/login', 'the old session opens nothing');

  console.log('signed in keyword from the home page, uninstall detection');
  r = await request(port, 'GET', '/auth');
  const st2 = new URL(r.headers.location).searchParams.get('state');
  r = await request(port, 'GET', '/callback?code=good-code&state=' + st2, { headers: { cookie: cookiesFrom(r) } });
  const cookie2 = cookiesFrom(r);
  r = await post('/app/setup', cookie2, { id: 'siteA', brand: 'Lumen Dental', domains: host, language: 'en', pick: ['veneers in antalya'] });
  let firstRun = getJ('site:siteA').sched.runId;
  assert(!!firstRun, 'reconnected site starts its first check');
  r = await request(port, 'GET', '/auth?plan=studio&interval=yearly', { headers: { cookie: cookie2 } });
  assert(r.headers.location === '/app/start?plan=studio&interval=yearly', 'a signed in user goes from a plan button straight to the start page');
  r = await request(port, 'GET', '/auth?plan=solo');
  const st3 = new URL(r.headers.location).searchParams.get('state');
  assert(cookiesFrom(r).includes('ad_plan='), 'the plan waits in a cookie during Webflow sign in');
  r = await request(port, 'GET', '/callback?code=good-code&state=' + st3, { headers: { cookie: cookiesFrom(r) } });
  assert(r.headers.location === '/app/start?plan=solo&interval=monthly', 'after Webflow the plan opens the start page');
  assert(getJ('user:user_1').connections.length === 1 && getJ('site:siteA').connectionId === getJ('user:user_1').connections[0].id && wfState.revokeCalls.length === 0, 'a new authorization takes the place of the older one for the same sites: the older token is forgotten, and nothing is revoked at Webflow');
  r = await request(port, 'GET', '/auth?kw=all%20on%204%20antalya', { headers: { cookie: cookie2 } });
  assert(r.headers.location === '/app?kw=all%20on%204%20antalya', 'a signed in user skips Webflow and goes to the app with the keyword');
  r = await request(port, 'GET', r.headers.location, { headers: { cookie: cookie2 } });
  assert(r.headers.location === '/app/site?id=siteA&tab=keywords&kw=all%20on%204%20antalya', 'the keyword opens on the only site');
  r = await request(port, 'GET', r.headers.location, { headers: { cookie: cookie2 } });
  assert(r.body.includes('value="all on 4 antalya"'), 'the add keyword box holds it');

  console.log('disconnect, and connect again without a new authorization');
  {
    const tokensBefore = wfState.tokenRequests.length;
    r = await request(port, 'GET', '/app/site?id=siteA&tab=settings', { headers: { cookie: cookie2 } });
    assert(r.body.includes('Disconnect this site') && r.body.includes('connect this site again from your Sites page without authorizing again') && r.body.includes('Uninstall App') && r.body.includes('View details next to AI SEO Deck, then Uninstall App') && r.body.includes('then Remove App'), 'the settings of a site explain Disconnect, and how access is removed in Webflow');
    r = await post('/app/site/remove', cookie2, { id: 'siteA' });
    assert(!!getJ('site:siteA'), 'Disconnect asks for a confirmation');
    r = await post('/app/site/remove', cookie2, { id: 'siteA', sure: '1' });
    assert(r.status === 302 && r.headers.location.startsWith('/app?available=1') && !db.get('site:siteA') && !db.get('run:' + firstRun) && getJ('user:user_1').connections.length === 1 && wfState.revokeCalls.length === 0, 'Disconnect deletes what is kept about the site, keeps the authorization and revokes nothing at Webflow');
    r = await request(port, 'GET', r.headers.location, { headers: { cookie: cookie2 } });
    assert(r.status === 200 && r.body.includes('Sites you authorized in Webflow') && r.body.includes('name="site" value="siteA"') && /data-read-from-webflow>Read from Webflow just now\./.test(r.body) && r.body.includes('Connecting one of these needs no new authorization') && r.body.includes('Authorize another site or Workspace in Webflow'), 'the Sites page lists the sites the authorization covers, read from Webflow at that moment');
    r = await post('/app/sites/connect', cookie2, { site: 'siteZ' });
    assert(!db.get('site:siteZ') && decodeURIComponent(r.headers.location).includes('not among the sites you authorized'), 'a site Webflow does not list for this account cannot be connected, whatever id is posted');
    r = await post('/app/sites/connect', cookie2, { site: 'siteA' });
    assert(r.headers.location === '/app/setup?id=siteA' && getJ('site:siteA') && getJ('site:siteA').userId === 'user_1' && getJ('site:siteA').keywords.length === 0 && wfState.tokenRequests.length === tokensBefore, 'the site is connected again, empty, without a new authorization at Webflow');
    r = await request(port, 'GET', '/app/settings', { headers: { cookie: cookie2 } });
    assert(r.body.includes('Webflow authorizations') && r.body.includes('1 site connected') && r.body.includes('action="/app/connection/remove"') && r.body.includes('Uninstall App') && r.body.includes('at the latest within a day'), 'the account page lists the authorizations and says how the app is uninstalled in Webflow and what happens then');
    const connId = getJ('user:user_1').connections[0].id;
    r = await post('/app/connection/remove', cookie2, { id: connId });
    assert(!!getJ('site:siteA'), 'Disconnect for an authorization asks for a confirmation too');
    r = await post('/app/connection/remove', cookie2, { id: connId, sure: '1' });
    assert(!db.get('site:siteA') && getJ('user:user_1').connections.length === 1 && getJ('user:user_1').siteIds.length === 0 && wfState.revokeCalls.length === 0 && decodeURIComponent(r.headers.location).includes('The app is still installed in Webflow'), 'Disconnect for an authorization removes its sites here and leaves the authorization as it is');
    r = await post('/app/connection/remove', cookie2, { id: 'someone-elses', sure: '1' });
    assert(r.status === 404, 'an authorization of another account cannot be disconnected');
    r = await request(port, 'GET', '/app', { headers: { cookie: cookie2 } });
    assert(r.body.includes('No site is connected') && r.body.includes('href="/app?available=1"') && r.body.includes('href="/auth"'), 'with no site connected, the Sites page offers the sites already authorized, and a new authorization for others');
    r = await post('/app/sites/connect', cookie2, { site: 'siteA' });
    r = await post('/app/setup', cookie2, { id: 'siteA', brand: 'Lumen Dental', language: 'en', pick: ['veneers in antalya'] });
    firstRun = getJ('site:siteA').sched.runId;
    assert(!!firstRun && wfState.tokenRequests.length === tokensBefore && wfState.revokeCalls.length === 0, 'and the site works again after connecting, still without a new authorization');
  }

  console.log('uninstalled in Webflow');
  await store.endRun(firstRun);
  await store.updateSite('siteA', (s) => { s.sched.runId = ''; s.sched.firstRunDone = true; s.sched.nextRunAt = Date.now() - 1000; });
  {
    // Webflow does not say whether the token works when scheduled checks are due: the checks run all the same,
    // since they ask the AI engines only, nothing is removed, and Webflow is asked once in that pass, not per site
    const jobsLib = require('../api/_lib/jobs');
    await store.saveSite(Object.assign({}, getJ('site:siteA'), { id: 'siteZ', kw: {} }));
    assert(db.get('sites:all').has('siteZ') && getJ('site:siteZ').sched.nextRunAt < Date.now(), 'a second site of the same authorization is due as well');
    wfState.authStatus = 503;
    const callsBefore = wfState.authCalls;
    const t0 = Date.now();
    const startedRuns = await jobsLib.scheduleDue(Date.now(), 20);
    wfState.authStatus = 0;
    const due = getJ('site:siteA'), dueZ = getJ('site:siteZ');
    assert(startedRuns >= 1 && due && !!due.sched.runId && getJ('user:user_1').connections.length === 1 && !(getJ('user:user_1').notice || '').includes('uninstalled'), 'a scheduled check starts all the same when Webflow does not answer about the token, and nothing is removed');
    assert(wfState.authCalls === callsBefore + 1 && Date.now() - t0 < 3000, 'Webflow is asked once in that pass, with no second try: a Webflow that is not answering never holds up the checks');
    for (const x of [due, dueZ]) if (x && x.sched.runId) await store.endRun(x.sched.runId);
    db.delete('site:siteZ'); db.get('sites:all').delete('siteZ');
    await store.updateSite('siteA', (s) => { s.sched.runId = ''; s.sched.firstRunDone = true; s.sched.nextRunAt = Date.now() - 1000; });
    assert(!db.has('site:siteZ') && !getJ('site:siteA').sched.runId, 'the test site is gone again');
  }
  wfState.revoked = true;
  wfState.refused.length = 0;
  r = await request(port, 'GET', '/cron/tick', { headers: { authorization: 'Bearer cronkey' } });
  assert(!db.get('site:siteA') && !db.get('audit:siteA') && /uninstalled/.test(getJ('user:user_1').notice || '') && getJ('user:user_1').connections.length === 0 && getJ('user:user_1').siteIds.length === 0, 'an uninstalled app is noticed before the next check: the token is forgotten and the sites are deleted with what was kept about them');
  assert(wfState.refused.join() === 'GET /v2/token/authorized_by' && wfState.revokeCalls.length === 0, 'one call found it out, and nothing more was asked of Webflow with that token');
  r = await request(port, 'GET', '/cron/tick', { headers: { authorization: 'Bearer cronkey' } });
  r = await request(port, 'GET', '/app', { headers: { cookie: cookie2 } });
  assert(wfState.refused.length === 1 && r.body.includes('no longer has access to Webflow') && r.body.includes('Connect Webflow'), 'later ticks and pages ask Webflow nothing, and the Sites page says what happened');
  wfState.revoked = false;
  {
    // the same, found by something the user does
    let a = await request(port, 'GET', '/auth', { headers: { cookie: cookie2 } });
    a = await request(port, 'GET', '/callback?code=good-code&state=' + new URL(a.headers.location).searchParams.get('state'), { headers: { cookie: cookie2 + '; ' + cookiesFrom(a) } });
    assert(a.status === 302 && getJ('site:siteA') && getJ('user:user_1').connections.length === 1, 'installing the app again brings the site back, empty');
    wfState.revoked = true;
    wfState.refused.length = 0;
    r = await post('/app/site/audit', cookie2, { id: 'siteA' });
    assert(r.status === 302 && r.headers.location === '/app' && !db.get('site:siteA') && getJ('user:user_1').connections.length === 0 && /uninstalled/.test(getJ('user:user_1').notice || ''), 'when a user action meets the refusal, the same happens at once');
    assert(wfState.refused.length === 2 && wfState.refused[1] === 'GET /v2/token/authorized_by', 'two calls in all: the one that was refused, and one that asked Webflow whether the token still works');
    wfState.revoked = false;
    // and by the daily look at the stored tokens, for a site nobody opens
    a = await request(port, 'GET', '/auth', { headers: { cookie: cookie2 } });
    a = await request(port, 'GET', '/callback?code=good-code&state=' + new URL(a.headers.location).searchParams.get('state'), { headers: { cookie: cookie2 + '; ' + cookiesFrom(a) } });
    const jobsLib = require('../api/_lib/jobs');
    const clearChecks = () => { for (const k of [...db.keys()]) if (k === 'lock:conncheck' || k === 'conncursor' || k.startsWith('connchk:')) { db.delete(k); ttl.delete(k); } };
    const markOf = (id) => 'connchk:' + id;
    const conn1 = getJ('user:user_1').connections[0].id;
    clearChecks();
    let seen = await jobsLib.checkConnections(Date.now(), 8000);
    const markLeft = ttl.get(markOf(conn1)) - Date.now();
    assert(seen.asked === 1 && seen.removed === 0 && getJ('site:siteA') && markLeft > 19.9 * 3600000 && markLeft <= 20 * 3600000, 'each stored token is asked whether Webflow still accepts it, and not again for 20 hours; a working one changes nothing');
    seen = await jobsLib.checkConnections(Date.now(), 8000);
    db.delete('lock:conncheck');
    const seen2 = await jobsLib.checkConnections(Date.now(), 8000);
    assert(seen.asked === 0 && seen2.asked === 0 && ttl.get('lock:conncheck') - Date.now() > 3590000, 'the look starts at most once an hour, and a token is asked about at most once in 20 hours');
    {
      // the hourly job of its own
      clearChecks();
      let j = await request(port, 'GET', '/cron/tokens', {});
      assert(j.status === 401 && !db.has(markOf(conn1)), 'the hourly look at the tokens needs the cron secret');
      j = await request(port, 'GET', '/cron/tokens', { headers: { authorization: 'Bearer cronkey' } });
      assert(j.status === 200 && JSON.parse(j.body).asked === 1 && JSON.parse(j.body).removed === 0 && db.has(markOf(conn1)), 'and with it, it asks about every token that is due');
      j = await request(port, 'GET', '/cron/nothing', { headers: { authorization: 'Bearer cronkey' } });
      assert(j.status === 404, 'an unknown job does nothing');
    }
    {
      // Webflow does not say whether the token works: nothing is removed, and it is asked again an hour later
      for (const status of [503, 429]) {
        clearChecks();
        wfState.authStatus = status;
        const callsBefore = wfState.authCalls;
        const t0 = Date.now();
        seen = await jobsLib.checkConnections(Date.now(), 8000);
        const again = ttl.get(markOf(conn1)) - Date.now();
        assert(seen.asked === 1 && seen.removed === 0 && seen.unsure === 1 && getJ('site:siteA') && getJ('user:user_1').connections.length === 1 && again > 3590000 && again <= 3600000 && wfState.authCalls === callsBefore + 1 && Date.now() - t0 < 1500 && db.has('lock:conncheck'),
          'when Webflow answers ' + status + ' about a token, nothing is removed: it is asked once, not again in a row, and again an hour later');
        wfState.authStatus = 0;
      }
    }
    {
      // more accounts than fit in one pass: the next pass continues where this one stopped
      const extra = ['user_2', 'user_3'].map((id) => { const u = store.newUser({ id, email: id + '@agency.com' }); const c = store.addConnection(u, 'tok_abc', 'Other', []); return { u, c }; });
      for (const e of extra) await store.saveUser(e.u);
      const order = ['user_1', 'user_2', 'user_3'];
      const connOf = { user_1: conn1, user_2: extra[0].c.id, user_3: extra[1].c.id };
      const asked = () => order.filter((id) => db.has(markOf(connOf[id]))).join();
      clearChecks();
      wfState.authDelayMs = 700;
      seen = await jobsLib.checkConnections(Date.now(), 300);
      wfState.authDelayMs = 0;
      assert(seen.asked === 1 && seen.more === true && asked() === 'user_1' && getJ('conncursor').id === 'user_1' && !db.has('lock:conncheck'), 'a pass that runs out of time remembers the account it reached and lets the next tick continue');
      const visited = [];
      const realGetUser = store.getUser;
      store.getUser = async (id) => { visited.push(id); return realGetUser(id); };
      seen = await jobsLib.checkConnections(Date.now(), 8000);
      store.getUser = realGetUser;
      assert(seen.asked === 2 && !seen.more && asked() === 'user_1,user_2,user_3' && !db.has('conncursor') && db.has('lock:conncheck'), 'the next pass asks about the accounts that were not reached, and then the hour starts');
      assert(visited.join() === 'user_2,user_3,user_1', 'it starts after the account the pass before stopped at, so the accounts at the end are reached however many there are (visited: ' + visited.join() + ')');
      // a pass cut while Webflow is not answering waits its hour
      clearChecks();
      wfState.authStatus = 503;
      wfState.authDelayMs = 700;
      seen = await jobsLib.checkConnections(Date.now(), 300);
      wfState.authStatus = 0;
      wfState.authDelayMs = 0;
      assert(seen.asked === 1 && seen.unsure === 1 && seen.more === true && db.has('lock:conncheck') && getJ('conncursor').id === 'user_1', 'a pass that stopped while Webflow was not answering is not continued at once: the next one waits its hour');
      for (const e of extra) { db.delete('user:' + e.u.id); db.get('users:all').delete(e.u.id); }
    }
    clearChecks();
    wfState.revoked = true;
    wfState.refused.length = 0;
    seen = await jobsLib.checkConnections(Date.now(), 8000);
    assert(seen.asked === 1 && seen.removed === 1 && !db.get('site:siteA') && getJ('user:user_1').connections.length === 0 && wfState.refused.join() === 'GET /v2/token/authorized_by', 'a token Webflow refuses is forgotten at that moment, with its sites');
    wfState.revoked = false;
  }

  console.log('what is left of an account after the app was uninstalled everywhere');
  {
    const jobsLib = require('../api/_lib/jobs');
    const DAYMS = 86400000;
    const mk = async (id, extra, withConnection) => { const u = Object.assign(store.newUser({ id, email: (extra && extra.email) || id + '@example.org', firstName: 'N' }), extra || {}); const c = withConnection ? store.addConnection(u, withConnection, 'Gone', []) : null; if (extra && extra.noAccessAt) u.noAccessAt = extra.noAccessAt; await store.saveUser(u); return { u, c }; };
    const here = (id) => !!db.get('user:' + id);
    const clear = () => { for (const k of [...db.keys()]) if (k === 'lock:conncheck' || k === 'conncursor' || k.startsWith('connchk:')) { db.delete(k); ttl.delete(k); } };
    assert(store.ACCOUNT_KEEP_DAYS === 30 && store.ACCOUNT_KEEP_MS === 30 * DAYMS, 'an account without an authorization is kept for 30 days');

    // the uninstall that takes the last authorization of an account on the free plan
    const a = await mk('left_a', null, 'tok_gone');
    const t0 = Date.now();
    wfState.revoked = true;
    const removed = await jobsLib.accessRemoved(await store.getUser('left_a'), a.c.id);
    wfState.revoked = false;
    let ua = getJ('user:left_a');
    assert(removed && ua.connections.length === 0 && ua.noAccessAt >= t0 && / Your account has no Webflow authorization now: it is kept for 30 days in case you install again, and is deleted after that\.$/.test(ua.notice), 'when the last authorization of a free account ends, the account notes the day and the notice says how long the account is kept');
    const cookieA = 'ad_session=' + encodeURIComponent(require('../api/_lib/crypto').seal({ u: 'left_a', exp: Date.now() + 3600000 }));
    const until = new Date(ua.noAccessAt + 30 * DAYMS).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
    r = await request(port, 'GET', '/app', { headers: { cookie: cookieA } });
    assert(r.status === 200 && r.body.includes('data-kept-until') && r.body.includes('It is kept until ' + until + ' and deleted after that, unless you connect Webflow again.'), 'the Sites page of such an account says until when it is kept, on every visit');
    assert((await jobsLib.leftBehind('left_a', ua.noAccessAt + 29 * DAYMS + 23 * 3600000)) === false && here('left_a'), 'it is still there on day 29');
    assert((await jobsLib.leftBehind('left_a', ua.noAccessAt + 30 * DAYMS)) === true && !here('left_a') && !db.get('email:left_a@example.org') && !db.get('users:all').has('left_a'), 'and deleted on day 30: the account, its email entry and its place in the list of accounts');
    r = await request(port, 'GET', '/app', { headers: { cookie: cookieA } });
    assert(r.status === 302 && r.headers.location === '/login', 'a session of the deleted account opens nothing');

    // which accounts the hourly pass deletes, and which it never does
    const old = Date.now() - 31 * DAYMS;
    await mk('left_b', { noAccessAt: old });
    await mk('left_c', { noAccessAt: old, plan: 'solo', billing: { subscriptionId: 'sub_1', status: 'active' } });
    await mk('left_d', { noAccessAt: old, email: 'reviewer@webflow.com' });
    await mk('left_e', { noAccessAt: old, comp: { plan: 'agency', at: 1 } });
    await mk('left_f', { noAccessAt: old, plan: 'solo', billing: { subscriptionId: 'sub_2', status: 'cancelled' } });
    await mk('left_g', { noAccessAt: old }, 'tok_abc'); // a token Webflow accepts
    await mk('left_h', null);
    await mk('left_i', { noAccessAt: old, siteIds: ['siteZ'] });
    await mk('left_j', { noAccessAt: Date.now() - 29 * DAYMS });
    await mk('left_k', { noAccessAt: old, plan: 'free', billing: { subscriptionId: 'sub_3', status: 'on_trial' } });
    clear();
    const pass = await jobsLib.checkConnections(Date.now(), 20000);
    const kept = ['left_c', 'left_d', 'left_e', 'left_f', 'left_g', 'left_h', 'left_i', 'left_j', 'left_k'].filter(here);
    assert(pass.deleted === 1 && !here('left_b') && kept.length === 9, 'the hourly pass deletes the free account that has had no authorization for 30 days, and no other: not one with a paid plan, a plan paid until the end of its period, a trial, complimentary access, an authorization, a site, or fewer than 30 days (kept: ' + kept.join(', ') + ')');
    assert(getJ('user:left_h').noAccessAt > Date.now() - 60000, 'an account that was already without an authorization when this rule arrived starts its 30 days at that pass');
    { const u = store.newUser({ id: 'left_x', email: 'x@example.org' }); u.noAccessAt = old; store.addConnection(u, 'tok_new', 'Again', []); assert(u.noAccessAt === undefined && u.connections.length === 1, 'and an account that authorizes again no longer carries the day its access ended'); }
    // the account is read again at the moment of deciding: one that got an authorization since the pass saw it stays
    assert(getJ('user:left_g').connections.length === 1 && getJ('user:left_g').noAccessAt === old && (await jobsLib.leftBehind('left_g', Date.now())) === false && here('left_g') && (await jobsLib.leftBehind('no_such_account', Date.now())) === false, 'an account that has an authorization is never deleted by this rule, whatever day it carries');
    clear();
    const again = await jobsLib.checkConnections(Date.now(), 20000);
    assert(!again.deleted && kept.every(here), 'the next pass deletes nothing more');
    for (const id of ['left_c', 'left_d', 'left_e', 'left_f', 'left_g', 'left_h', 'left_i', 'left_j', 'left_k']) { db.delete('user:' + id); db.get('users:all').delete(id); }
    for (const k of [...db.keys()]) if (/^email:(left_|reviewer@webflow\.com)/.test(k)) db.delete(k);
    clear();
  }

  console.log('an account made by the version before this one');
  {
    // The database as the version that was live until this one left it (test/fixtures/db-before-rework.json, made
    // by running that version's own test): a site whose addresses were typed, a Site health result read from the
    // published website, drafts written from published pages, and an authorization kept without its list of sites.
    const fsx = require('fs'), px = require('path');
    const snap = JSON.parse(fsx.readFileSync(px.join(__dirname, 'fixtures', 'db-before-rework.json'), 'utf8'));
    for (const k of [...db.keys()]) if (/^(user:|site:|audit:|draft:|hist:|run:|res:|email:|users:all$|sites:all$|runs:active$|lock:|connchk:|conncursor$|rl:)/.test(k)) { db.delete(k); ttl.delete(k); }
    for (const [k, e] of snap) db.set(k, e.t === 'set' ? new Set(e.v) : e.t === 'hash' ? new Map(e.v) : e.t === 'list' ? e.v.slice() : e.v);
    const was = getJ('site:siteA'), wasAudit = getJ('audit:siteA'), wasUser = getJ('user:user_1');
    const oldDrafts = [...db.keys()].filter((k) => k.startsWith('draft:siteA:'));
    assert(!was.metaAt && was.project.domains.join() === 'lumendental.com' && was.audit && !was.audit.readAt && !wasAudit.source && wasAudit.siteIssues.some((x) => x.code === 'llms_missing') && wasAudit.pages.some((x) => (x.issues || []).includes('schema_missing')) && oldDrafts.length === 4 && oldDrafts.every((k) => getJ(k).v === undefined) && wasUser.connections.length === 1 && wasUser.connections[0].siteIds === undefined && wasUser.plan === 'solo',
      'the starting point is what the version before left: typed addresses, findings on llms.txt and schema, drafts from published pages, an authorization without its sites');
    // the findings of the version before, by their codes and by the words its screens used for them
    const STALE = /schema_missing|schema_invalid|faq_no_schema|llms_missing|sitemap_missing|org_schema_missing|robots_blocks_ai|not_https|home_unreachable|No structured data|JSON-LD|FAQPage schema|Organization schema|AI crawlers are blocked|No llms\.txt file|No sitemap\.xml|not served over HTTPS|homepage could not be read/i;
    const kOld = was.keywords.find((x) => x.text === 'veneers in antalya');
    {
      // while Webflow cannot be asked, an address that was typed is never shown as one read from Webflow
      const keptSites = wfState.sites;
      wfState.sites = [];
      r = await request(port, 'GET', '/app/site?id=siteA&tab=settings', { headers: { cookie: cookie2 } });
      wfState.sites = keptSites;
      assert(r.status === 200 && r.body.includes('Not read from Webflow yet.') && !/class="fromwf">[^<]*lumendental\.com/.test(r.body) && !r.body.includes('when the site was connected') && !getJ('site:siteA').metaAt && getJ('site:siteA').project.domains.join() === 'lumendental.com',
        'while Webflow cannot be asked, the typed addresses are not shown as addresses read from Webflow');
    }
    const sitesCallsBefore = wfState.paths.filter((x) => x === 'GET /v2/sites/siteA').length;
    r = await request(port, 'GET', '/app', { headers: { cookie: cookie2 } });
    assert(r.status === 200 && r.body.includes('Lumen Dental') && !STALE.test(r.body), 'the Sites page opens for that account');
    r = await request(port, 'GET', '/app/site?id=siteA', { headers: { cookie: cookie2 } });
    const now1 = getJ('site:siteA');
    assert(r.status === 200 && !STALE.test(r.body) && now1.metaAt > Date.now() - 60000 && now1.project.domains.join() === host + ',lumendental.com,lumen-dental.webflow.io' && wfState.paths.filter((x) => x === 'GET /v2/sites/siteA').length === sitesCallsBefore + 1 && now1.keywords.length === 3 && now1.audit === null,
      'opening the site reads its name and addresses from Webflow once: the typed addresses give way to the ones Webflow has, and the old Site health score is gone');
    r = await request(port, 'GET', '/app/site?id=siteA&tab=settings', { headers: { cookie: cookie2 } });
    assert(r.status === 200 && r.body.includes('Your website, read from Webflow') && r.body.includes(host + ', lumendental.com, lumen-dental.webflow.io') && /Read from Webflow (just now|\d+ min ago)\./.test(r.body) && !r.body.includes('when the site was connected') && wfState.paths.filter((x) => x === 'GET /v2/sites/siteA').length === sitesCallsBefore + 1,
      'Settings shows the addresses Webflow gave, with the time of that read, and does not ask Webflow again');
    r = await request(port, 'GET', '/app/site?id=siteA&tab=audit', { headers: { cookie: cookie2 } });
    assert(r.status === 200 && r.body.includes('Read my pages from Webflow') && !STALE.test(r.body) && !/data-read-from-webflow>\d+ pages? of/.test(r.body) && !r.body.includes('/blog/post-1'),
      'Site health starts as never read: nothing the version before found on the published website is shown');
    r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kOld.id, { headers: { cookie: cookie2 } });
    assert(r.status === 200 && !STALE.test(r.body) && !r.body.includes('How long do veneers last?') && !/id="applyform"|class="diff2"/.test(r.body) && r.body.includes('Read my pages from Webflow'),
      'a keyword page shows no suggestion written from a published page, and asks for a read from Webflow first');
    r = await request(port, 'GET', '/app/settings', { headers: { cookie: cookie2 } });
    assert(r.status === 200 && r.body.includes('Webflow authorizations') && r.body.includes('1 site connected') && !STALE.test(r.body), 'the Account page lists the old authorization with its site');
    r = await ext('context', { siteId: 'siteA', idToken: 'idt:siteA', pageId: 'p2', path: '/about' });
    const oldCtx = JSON.parse(r.body);
    assert(r.status === 200 && oldCtx.ok && oldCtx.page.audited === false && oldCtx.page.issues.length === 0 && oldCtx.page.unknown.length === 0 && oldCtx.site.keywords === 3 && !STALE.test(r.body), 'the panel in the Designer answers for that site and shows no finding from the old read');
    // a read through the Webflow API brings Site health back, and the next fixes are written from it
    r = await post('/app/site/audit', cookie2, { id: 'siteA' });
    const fresh = getJ('audit:siteA');
    assert(r.status === 302 && fresh && fresh.source === 'webflow-data-api' && fresh.siteIssues.length === 0 && fresh.pages.every((x) => (x.issues || []).every((c) => require('../api/_lib/health').RULES[c])) && getJ('site:siteA').audit.readAt > 0, 'reading the pages from Webflow replaces the old result with one from the Webflow API');
    r = await request(port, 'GET', '/app/site?id=siteA&tab=audit', { headers: { cookie: cookie2 } });
    assert(r.status === 200 && /data-read-from-webflow>\d+ pages? of \d+\. Read from Webflow/.test(r.body) && !STALE.test(r.body), 'and Site health shows it');
    {
      // the suggestions the version before wrote from published pages are still stored, and none of them is shown
      const kOldImp = was.keywords.find((x) => x.text === 'dental implants antalya');
      const pages3 = [
        await request(port, 'GET', '/app/keyword?id=siteA&k=' + kOld.id, { headers: { cookie: cookie2 } }),
        await request(port, 'GET', '/app/keyword?id=siteA&k=' + kOldImp.id, { headers: { cookie: cookie2 } }),
        await request(port, 'GET', '/app/fix?id=siteA&page=%2Fabout', { headers: { cookie: cookie2 } })
      ];
      const shown = pages3.map((x) => x.body).join('\n');
      // (the description "planned in one visit" is what Webflow has now, applied earlier in this run: it shows as the current value)
      assert(pages3.every((x) => x.status === 200) && oldDrafts.every((k) => db.has(k) && getJ(k).v === undefined) && !/How long do veneers last\?|fully digital workflow|Do you speak English\?|How long do implants take\?/.test(shown) && !/id="applyform"|class="diff2"|suggested by AI/.test(shown) && pages3[0].body.includes('Write the fixes') && pages3[1].body.includes('Draft the page'),
        'the suggestions the version before wrote from published pages are not shown on the keyword pages or the page fix: the user asks for new ones');
    }
    r = await post('/app/keyword/plan', cookie2, { id: 'siteA', k: kOld.id });
    const madeNow = getJ('draft:siteA:kwfix:' + kOld.id);
    assert(r.status === 302 && madeNow && madeNow.v === 2 && madeNow.meta && madeNow.was && madeNow.was.readAt > 0, 'fixes written now come from the page as Webflow returned it, and are kept as such');
    r = await request(port, 'GET', '/app/keyword?id=siteA&k=' + kOld.id, { headers: { cookie: cookie2 } });
    assert(r.status === 200 && r.body.includes('Now in Webflow') && !STALE.test(r.body), 'and the keyword page shows them next to what Webflow has now');
    // the jobs run over the old records
    for (const k of [...db.keys()]) if (k === 'lock:conncheck' || k === 'lock:tick' || k.startsWith('connchk:')) { db.delete(k); ttl.delete(k); }
    r = await request(port, 'GET', '/cron/tick', { headers: { authorization: 'Bearer cronkey' } });
    assert(r.status === 200 && !JSON.parse(r.body).error, 'the scheduled job runs over the old records');
    for (const k of [...db.keys()]) if (k === 'lock:conncheck' || k.startsWith('connchk:')) { db.delete(k); ttl.delete(k); }
    r = await request(port, 'GET', '/cron/tokens', { headers: { authorization: 'Bearer cronkey' } });
    assert(r.status === 200 && JSON.parse(r.body).asked === 1 && JSON.parse(r.body).removed === 0 && getJ('site:siteA'), 'and the hourly look at the tokens asks about the old authorization and keeps it');
  }

  console.log('shared database prefix');
  {
    const kv = require('../api/_lib/kv');
    process.env.KV_PREFIX = 'asd:';
    db.set('user:other_app', '"keep"');
    await kv.setJSON('user:p1', { a: 1 });
    await kv.sadd('sites:p', 'x', 'y');
    assert(db.has('asd:user:p1') && !db.has('user:p1') && db.has('asd:sites:p'), 'keys get the prefix');
    const got = await kv.mgetJSON(['user:p1', 'user:other_app']);
    assert(got[0] && got[0].a === 1 && got[1] === null, 'reads stay inside the prefix and never see the other app');
    await kv.pipeline([['SET', 'pipe:1', '"v"'], ['GET', 'pipe:1']]);
    assert(db.get('asd:pipe:1') === '"v"', 'pipelined commands get the prefix');
    await kv.del('user:p1', 'sites:p', 'pipe:1', 'user:other_app');
    assert(!db.has('asd:user:p1') && !db.has('asd:sites:p') && db.get('user:other_app') === '"keep"', 'deleting never touches the other app');
    delete process.env.KV_PREFIX;
    db.delete('user:other_app');
  }

  console.log('a new SESSION_SECRET: stored tokens, sessions, notices and billing carry over');
  {
    const cryptoLib = require('../api/_lib/crypto');
    const store = require('../api/_lib/store');
    const billingLib = require('../api/_lib/billing');
    const jobsLib = require('../api/_lib/jobs');
    const kvLib = require('../api/_lib/kv');
    const OLD = process.env.SESSION_SECRET, NEW = 'the-new-session-secret-for-the-move-0001', OTHER = 'a-secret-no-deployment-has-0000001';
    const secrets = (now, next) => { process.env.SESSION_SECRET = now; if (next) process.env.SESSION_SECRET_NEXT = next; else delete process.env.SESSION_SECRET_NEXT; };
    // the earlier crypto.js, billing.sign and notice signature, written out here: values in the earlier form and their reader
    const keyOfSecret = (s) => crypto.createHash('sha256').update(s).digest();
    const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const unb64u = (s) => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Buffer.from(s, 'base64'); };
    const sealAs = (obj, s) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', keyOfSecret(s), iv); const d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return b64u(iv) + '.' + b64u(d) + '.' + b64u(c.getAuthTag()); };
    const openAs = (t, s) => { try { const [iv, d, tag] = String(t).split('.'); const x = crypto.createDecipheriv('aes-256-gcm', keyOfSecret(s), unb64u(iv)); x.setAuthTag(unb64u(tag)); return JSON.parse(Buffer.concat([x.update(unb64u(d)), x.final()]).toString('utf8')); } catch (e) { return null; } };
    const sigAs = (s, id) => crypto.createHmac('sha256', s).update('billing:' + id).digest('hex').slice(0, 24);
    const nsAs = (s, id, t) => crypto.createHmac('sha256', s).update('notice:' + id + ':' + t).digest('hex').slice(0, 16);
    const idAs = (s) => crypto.createHash('sha256').update('key id:').update(keyOfSecret(s)).digest('hex').slice(0, 8);
    const FORM = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
    const NEW_ID = idAs(NEW);
    const underNew = (v) => typeof v === 'string' && v.startsWith('k' + NEW_ID + ':') && !!openAs(v.slice(10), NEW);

    // before the move: SESSION_SECRET only
    secrets(OLD, '');
    const legacy = sealAs({ t: 'tok_legacy' }, OLD);
    const plain = cryptoLib.seal({ t: 'tok_plain' });
    assert(cryptoLib.open(legacy).t === 'tok_legacy' && cryptoLib.sealedWith(legacy) === 'current', 'a token encrypted by the earlier version opens with SESSION_SECRET, as before');
    assert(FORM.test(plain) && openAs(plain, OLD).t === 'tok_plain', 'without SESSION_SECRET_NEXT a new value has the earlier form and key, so the earlier version reads it too');
    assert(billingLib.sign('rk_a') === sigAs(OLD, 'rk_a') && billingLib.signed('rk_a', sigAs(OLD, 'rk_a')) && !billingLib.signed('rk_a', sigAs(NEW, 'rk_a')) && cryptoLib.keyIds().SESSION_SECRET_NEXT === null,
      'without SESSION_SECRET_NEXT checkouts are signed as before and only that signature is accepted');
    secrets(OLD, OLD);
    assert(FORM.test(cryptoLib.seal({ t: 'x' })) && billingLib.sign('rk_a') === sigAs(OLD, 'rk_a') && cryptoLib.keyIds().SESSION_SECRET_NEXT === null, 'SESSION_SECRET_NEXT with the same value as SESSION_SECRET counts as not set');

    // while the secret changes: the old deployment has both secrets
    secrets(OLD, NEW);
    const during = cryptoLib.seal({ t: 'tok_during' });
    const ids = cryptoLib.keyIds();
    assert(ids.SESSION_SECRET === idAs(OLD) && ids.SESSION_SECRET_NEXT === NEW_ID && ids.SESSION_SECRET !== NEW_ID && underNew(during) && !openAs(during.slice(10), OLD),
      'with SESSION_SECRET_NEXT a new value is encrypted with the new secret and starts with "k" and the key id, a hash of the key');
    assert(cryptoLib.open(legacy).t === 'tok_legacy' && cryptoLib.open(during).t === 'tok_during' && cryptoLib.sealedWith(legacy) === 'current' && cryptoLib.sealedWith(during) === 'next', 'values encrypted with either secret open');
    assert(cryptoLib.open('k' + ids.SESSION_SECRET + ':' + during.slice(10)) === null && cryptoLib.open('k00000000:' + during.slice(10)) === null && cryptoLib.open(sealAs({ t: 'x' }, OTHER)) === null,
      'a value opens only with the key its id names, and a value of a key this deployment does not have does not open');
    assert(billingLib.sign('rk_a') === sigAs(NEW, 'rk_a') && billingLib.signed('rk_a', sigAs(OLD, 'rk_a')) && billingLib.signed('rk_a', sigAs(NEW, 'rk_a')) && !billingLib.signed('rk_a', sigAs(OTHER, 'rk_a')) && !billingLib.signed('rk_b', sigAs(NEW, 'rk_a')),
      'new checkouts are signed with the new secret; a signature made with either secret is accepted, others are not');

    // after the move: the new deployment has only the new secret
    secrets(NEW, '');
    const after = cryptoLib.seal({ t: 'tok_after' });
    assert(cryptoLib.keyIds().SESSION_SECRET === NEW_ID && cryptoLib.open(during).t === 'tok_during' && cryptoLib.open(legacy) === null, 'after the move a value encrypted with SESSION_SECRET_NEXT opens with the new SESSION_SECRET; one left with the old secret does not');
    assert(FORM.test(after) && openAs(after, NEW).t === 'tok_after', 'the new deployment writes new values with the new secret');
    secrets(OLD, NEW);
    assert(cryptoLib.open(after).t === 'tok_after', 'and the old deployment, while it has SESSION_SECRET_NEXT, reads what the new one wrote');

    // the job that moves what is stored: /cron/rekey, over accounts of its own
    const keepUsers = db.get('users:all'), keepSites = db.get('sites:all'), keepCheckout = polarState.checkout;
    db.set('users:all', new Set());
    db.set('sites:all', new Set());
    secrets(OLD, '');
    const mk = async (id, extra, tokens) => { const u = Object.assign(store.newUser({ id, email: id + '@example.org', firstName: 'R' }), extra || {}); for (const t of tokens || []) store.addConnection(u, t, 'Conn', []); await store.saveUser(u); return u; };
    await mk('rk_a', null, ['tok_abc', 'tok_abc']);
    await mk('rk_b', { plan: 'solo', billing: { provider: 'polar', subscriptionId: 'sub_rk_b', status: 'active' } }, ['tok_abc']);
    await mk('rk_c');
    const lostEnc = sealAs({ t: 'tok_abc' }, OTHER);
    await mk('rk_d', { connections: [{ id: 'conn_lost', tokenEnc: lostEnc, label: 'Lost', authorizedAt: 1, siteIds: [] }] });
    db.get('users:all').add('rk_gone'); // listed, but its record is gone
    const four = ['rk_a', 'rk_b', 'rk_c', 'rk_d'];
    const snap = () => JSON.stringify(four.map((id) => db.get('user:' + id)));
    const rekey = async (q) => { const x = await request(port, 'GET', '/cron/rekey' + (q || ''), { headers: { authorization: 'Bearer cronkey' } }); return { status: x.status, j: JSON.parse(x.body) }; };
    const before = snap();
    let rk = await request(port, 'GET', '/cron/rekey?dry=1');
    assert(rk.status === 401 && snap() === before, 'the job needs the cron secret, like the other jobs');
    rk = await rekey();
    assert(rk.status === 409 && /SESSION_SECRET_NEXT/.test(rk.j.error) && snap() === before, 'without SESSION_SECRET_NEXT the job refuses and changes nothing');
    secrets(OLD, OLD);
    rk = await rekey();
    assert(rk.status === 409 && snap() === before, 'with SESSION_SECRET_NEXT the same as SESSION_SECRET it refuses too');
    secrets(OLD, '');
    rk = await rekey('?dry=1');
    assert(rk.status === 200 && rk.j.dry && rk.j.accounts === 4 && rk.j.tokens.total === 4 && rk.j.tokens.SESSION_SECRET === 3 && rk.j.tokens.unreadable === 1 && rk.j.rekeyed === 0 && rk.j.legacySig.added === 0 && rk.j.written === 0 && snap() === before,
      'a dry run without SESSION_SECRET_NEXT counts what this deployment can open and writes nothing');
    secrets(OLD, NEW);
    rk = await rekey('?dry=1');
    assert(rk.status === 200 && rk.j.dry && rk.j.keyIds.SESSION_SECRET === ids.SESSION_SECRET && rk.j.keyIds.SESSION_SECRET_NEXT === NEW_ID && rk.j.accounts === 4 && rk.j.withBilling === 1 && rk.j.tokens.SESSION_SECRET === 3 && rk.j.tokens.SESSION_SECRET_NEXT === 0 && rk.j.tokens.unreadable === 1 && rk.j.rekeyed === 3 && rk.j.legacySig.added === 4 && rk.j.written === 0 && rk.j.done && snap() === before,
      'a dry run says what a run would do (3 tokens, 4 accounts) and writes nothing');
    assert(!JSON.stringify(rk.j).includes(OLD) && !JSON.stringify(rk.j).includes(NEW) && (await rekey('?dry=true')).j.written === 0 && snap() === before, 'the report names key ids, never a secret, and any dry value other than 0 is a dry run');
    db.set('lock:rekey', JSON.stringify({ at: Date.now() }));
    rk = await rekey();
    db.delete('lock:rekey');
    assert(rk.status === 409 && /Another run/.test(rk.j.error) && snap() === before, 'two runs never work at the same time');
    assert((await store.rekey({ dry: true, budgetMs: -1 })).done === false, 'a run that is out of time says it is not done, to be run again');
    rk = await rekey();
    const ua = getJ('user:rk_a'), ub = getJ('user:rk_b'), ud = getJ('user:rk_d');
    assert(rk.status === 200 && !rk.j.dry && rk.j.rekeyed === 3 && rk.j.written === 4 && rk.j.legacySig.added === 4 && rk.j.tokens.unreadable === 1 && rk.j.gone === 0 && rk.j.done, 'the run encrypts the three tokens again and writes the four accounts');
    assert(ua.connections.concat(ub.connections).every((c) => underNew(c.tokenEnc) && openAs(c.tokenEnc.slice(10), NEW).t === 'tok_abc') && store.tokenOf(ua.connections[0]) === 'tok_abc', 'every token is now encrypted with the new secret, and the app still reads it');
    assert(four.every((id) => getJ('user:' + id).legacySig === sigAs(OLD, id)), 'every account keeps legacySig: the billing signature exactly as sign() made it with the old secret');
    assert(ud.connections[0].tokenEnc === lostEnc && !db.has('user:rk_gone') && ub.billing.subscriptionId === 'sub_rk_b' && ub.plan === 'solo', 'a token no key here opens is left as it is, a listed account without a record is not made, and nothing else changes');
    const once = snap();
    rk = await rekey();
    assert(rk.status === 200 && rk.j.rekeyed === 0 && rk.j.written === 0 && rk.j.legacySig.added === 0 && rk.j.legacySig.had === 4 && rk.j.tokens.SESSION_SECRET_NEXT === 3 && snap() === once, 'a second run changes nothing: the job can run any number of times');
    // one account changed and one deleted while the job runs
    secrets(OLD, '');
    await mk('rk_e', null, ['tok_abc']);
    await mk('rk_f', null, ['tok_abc']);
    secrets(OLD, NEW);
    const realMget = kvLib.mgetJSON;
    kvLib.mgetJSON = async (keys) => {
      const got = await realMget(keys);
      kvLib.mgetJSON = realMget;
      db.delete('user:rk_e');
      const f = getJ('user:rk_f'); f.settings.brand = 'Changed meanwhile'; db.set('user:rk_f', JSON.stringify(f));
      return got;
    };
    rk = await rekey();
    kvLib.mgetJSON = realMget;
    const uf = getJ('user:rk_f');
    assert(rk.j.gone === 1 && rk.j.written === 1 && !db.has('user:rk_e') && uf.settings.brand === 'Changed meanwhile' && underNew(uf.connections[0].tokenEnc) && uf.legacySig === sigAs(OLD, 'rk_f'),
      'the job writes onto the record as it is at that moment: a change made meanwhile is kept, an account deleted meanwhile stays deleted');
    rk = await rekey('?dry=1');
    assert(rk.j.tokens.SESSION_SECRET === 0 && rk.j.rekeyed === 0 && rk.j.legacySig.added === 0, 'then a dry run finds nothing left to move');

    // sessions and notices
    const signIn = async (id) => { const t = await store.createLoginToken(id); return cookiesFrom(await request(port, 'POST', '/l/' + t, { headers: { origin: 'https://app.test' } })); };
    const opened = (c) => request(port, 'GET', '/app', { headers: { cookie: c } });
    const shown = async (c, s, text) => (await request(port, 'GET', '/app?notice=' + encodeURIComponent(text) + '&ns=' + nsAs(s, 'rk_a', text), { headers: { cookie: c } })).body.includes(text);
    secrets(OLD, '');
    const sessBefore = await signIn('rk_a');
    secrets(OLD, NEW);
    const sessDuring = await signIn('rk_a');
    assert(FORM.test(decodeURIComponent(sessBefore.split('=')[1])) && underNew(decodeURIComponent(sessDuring.split('=')[1])), 'a sign in while the secret changes gets a session encrypted with the new secret');
    assert((await opened(sessBefore)).status === 200 && (await opened(sessDuring)).status === 200, 'while the secret changes, sessions made with either secret work');
    rk = await request(port, 'GET', '/app/start?plan=agency&interval=monthly', { headers: { cookie: sessDuring } });
    const back = new URL(rk.headers.location || '/', 'https://app.test');
    assert(rk.status === 302 && back.searchParams.get('notice') && back.searchParams.get('ns') === nsAs(NEW, 'rk_a', back.searchParams.get('notice')), 'notices are signed with the new secret while it changes');
    assert((await shown(sessDuring, OLD, 'Signed with the old secret')) && (await shown(sessDuring, NEW, 'Signed with the new secret')) && !(await shown(sessDuring, OTHER, 'Signed with another secret')), 'while the secret changes, a notice signed with either secret is shown, and no other');
    secrets(NEW, '');
    const outAfter = await opened(sessBefore);
    assert(outAfter.status === 302 && outAfter.headers.location === '/login', 'after the move a session made with the old secret opens nothing: that user signs in again');
    assert((await opened(sessDuring)).status === 200 && (await shown(sessDuring, NEW, 'Still shown')) && !(await shown(sessDuring, OLD, 'Old one gone')), 'a session made while the secret changed still works after the move, and notices follow the new secret');

    // billing: a subscription made before the move, one made while the secret changes, and the checkout return page
    const whKey = Buffer.from(process.env.POLAR_WEBHOOK_SECRET.slice(6), 'base64');
    let whN = 0;
    const deps = { getUser: store.getUser, saveUser: store.saveUser, enforce: (u) => store.enforceLimit(u) };
    const webhook = (data) => { const raw = JSON.stringify({ type: 'subscription.updated', data }); const id = 'msg_rk_' + (++whN), ts = Math.floor(Date.now() / 1000); return billingLib.handleWebhook(raw, { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': 'v1,' + crypto.createHmac('sha256', whKey).update(`${id}.${ts}.${raw}`).digest('base64') }, deps); };
    const subOf = (subId, uid, sig) => ({ id: subId, status: 'active', cancel_at_period_end: false, current_period_end: new Date(Date.now() + 30 * 86400000).toISOString(), modified_at: new Date(Date.now() + (++whN) * 1000).toISOString(), customer_id: 'cus_' + uid, product: { id: 'p_solo_m', name: 'AI SEO Deck Solo', recurring_interval: 'month', metadata: { app: 'aiseodeck', plan: 'solo' } }, metadata: { user_id: uid, sig, app: 'aiseodeck' } });
    secrets(OLD, '');
    await mk('rk_w1');
    await mk('rk_w2');
    let wh = await webhook(subOf('sub_w1', 'rk_w1', sigAs(OLD, 'rk_w1')));
    assert(wh.status === 200 && getJ('user:rk_w1').plan === 'solo', 'before the move: a webhook signed as always switches the plan on');
    secrets(OLD, NEW);
    wh = await webhook(subOf('sub_w1', 'rk_w1', sigAs(OLD, 'rk_w1')));
    const coAt = polarState.checkouts.length;
    const coRes = await post('/app/billing/checkout', await signIn('rk_w2'), 'plan=solo&interval=monthly');
    const co = polarState.checkouts[coAt];
    assert(wh.status === 200 && coRes.status === 302 && co && co.metadata.user_id === 'rk_w2' && co.metadata.sig === sigAs(NEW, 'rk_w2'), 'while the secret changes: the webhooks of the subscription made before still work, and a new checkout is signed with the new secret');
    wh = await webhook(subOf('sub_w2', 'rk_w2', co.metadata.sig));
    const forged = await webhook(subOf('sub_w9', 'rk_w1', sigAs(OTHER, 'rk_w1')));
    assert(wh.status === 200 && getJ('user:rk_w2').plan === 'solo' && forged.status === 202 && forged.body.ignored === 'no user', 'the webhook of the new subscription switches its plan on; a signature of another secret is ignored');
    rk = await rekey();
    assert(rk.j.legacySig.added === 2 && rk.j.rekeyed === 0 && getJ('user:rk_w1').legacySig === sigAs(OLD, 'rk_w1'), 'the job keeps the old signature on the accounts that came since its last run');
    // after the move, with nothing else that ties the subscriptions to their accounts
    secrets(NEW, '');
    db.delete('polarsub:sub_w1');
    db.delete('polarsub:sub_w2');
    wh = await webhook(subOf('sub_w1', 'rk_w1', sigAs(OLD, 'rk_w1')));
    const wh2 = await webhook(subOf('sub_w2', 'rk_w2', sigAs(NEW, 'rk_w2')));
    assert(wh.status === 200 && wh.body.ok && wh2.status === 200 && wh2.body.ok, 'after the move: the webhooks of the old subscription (through legacySig) and of the one made during the move find their accounts');
    await mk('rk_w3'); // an account the job never saw
    const noSig = await webhook(subOf('sub_w3', 'rk_w3', sigAs(OLD, 'rk_w3')));
    const forged2 = await webhook(subOf('sub_w8', 'rk_w1', sigAs(OTHER, 'rk_w1')));
    assert(noSig.status === 202 && noSig.body.ignored === 'no user' && forged2.status === 202 && forged2.body.ignored === 'no user', 'an old signature on an account without legacySig, or a signature of another secret, finds no account');
    polarState.checkout = { id: '7c2d8e41-5a6b-4c3d-9e8f-1a2b3c4d5e6f', status: 'succeeded', subscription_id: 'sub_w1', metadata: { user_id: 'rk_w1', sig: sigAs(OLD, 'rk_w1'), app: 'aiseodeck' } };
    polarState.subs.sub_w1 = subOf('sub_w1', 'rk_w1', sigAs(OLD, 'rk_w1'));
    const back1 = await billingLib.syncCheckout(getJ('user:rk_w1'), polarState.checkout.id, { saveUser: store.saveUser });
    polarState.checkout.metadata = { user_id: 'rk_w1', sig: sigAs(OTHER, 'rk_w1') };
    const back2 = await billingLib.syncCheckout(getJ('user:rk_w1'), polarState.checkout.id, { saveUser: store.saveUser });
    assert(back1.ok && back1.why !== 'another account' && !back2.ok && back2.why === 'another account', 'after the move the checkout return page accepts the old signature through legacySig, and no other');

    // after the move, a token no key opens is never taken for an uninstall
    secrets(OLD, '');
    const g = await mk('rk_g', null, ['tok_abc']); // made after the job ran: still under the old secret
    const siteRK = store.newSite({ id: 'siteRK', displayName: 'RK', shortName: 'rk' }, 'rk_g', g.connections[0].id);
    Object.assign(siteRK, { tracked: true, keywords: [{ id: 'k1', text: 'rk test', questions: ['Which rk test?'] }] });
    Object.assign(siteRK.project, { ready: true, brand: 'RK' });
    siteRK.sched.nextRunAt = Date.now() - 1000;
    await store.saveSite(siteRK);
    g.siteIds = ['siteRK'];
    await store.saveUser(g);
    secrets(NEW, '');
    for (const k of [...db.keys()]) if (k === 'lock:conncheck' || k === 'conncursor' || k.startsWith('connchk:')) { db.delete(k); ttl.delete(k); }
    const pass = await jobsLib.checkConnections(Date.now(), 20000);
    const startedRuns = await jobsLib.scheduleDue(Date.now(), 20);
    const viaRefresh = await jobsLib.accessRemoved(getJ('user:rk_g'), g.connections[0].id);
    assert(pass.locked === 2 && !pass.removed && pass.asked === 4 && getJ('user:rk_g').connections.length === 1 && getJ('user:rk_d').connections.length === 1 && db.has('site:siteRK') && startedRuns === 1 && viaRefresh === null,
      'after the move a stored token that no key opens is kept with its site (the hourly look, the scheduler and a refused refresh remove nothing), while the moved tokens are still asked about at Webflow');

    // leave the database and the settings as the earlier tests left them
    const runRK = ((getJ('site:siteRK') || {}).sched || {}).runId;
    if (runRK) { await store.endRun(runRK); db.delete('run:' + runRK); }
    secrets(OLD, '');
    for (const k of [...db.keys()]) if (/^(user:rk_|email:rk_|polarsub:sub_w|site:siteRK$|connchk:|lock:conncheck$|conncursor$)/.test(k)) { db.delete(k); ttl.delete(k); }
    for (const [k, v] of [['users:all', keepUsers], ['sites:all', keepSites]]) { if (v) db.set(k, v); else db.delete(k); }
    polarState.checkout = keepCheckout;
    delete polarState.subs.sub_w1;
  }

  console.log('a new SESSION_SECRET through the regular tick: slices, the end marker and the hourly status line');
  {
    const store = require('../api/_lib/store');
    const jobsLib = require('../api/_lib/jobs');
    const kvLib = require('../api/_lib/kv');
    const OLD = process.env.SESSION_SECRET, NEW = 'the-new-session-secret-for-the-move-0002', OTHER = 'a-secret-no-deployment-has-0000002';
    const secrets = (now, next) => { process.env.SESSION_SECRET = now; if (next) process.env.SESSION_SECRET_NEXT = next; else delete process.env.SESSION_SECRET_NEXT; };
    const keyOfSecret = (s) => crypto.createHash('sha256').update(s).digest();
    const idAs = (s) => crypto.createHash('sha256').update('key id:').update(keyOfSecret(s)).digest('hex').slice(0, 8);
    const sigAs = (s, id) => crypto.createHmac('sha256', s).update('billing:' + id).digest('hex').slice(0, 24);
    const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const sealAs = (obj, s) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', keyOfSecret(s), iv); const d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return b64u(iv) + '.' + b64u(d) + '.' + b64u(c.getAuthTag()); };
    const OLD_ID = idAs(OLD), NEW_ID = idAs(NEW);
    const keepUsers = db.get('users:all'), keepSites = db.get('sites:all');
    db.set('users:all', new Set());
    db.set('sites:all', new Set());
    const realLog = console.log, realMget = kvLib.mgetJSON;
    let lines = [];
    const all = [];
    console.log = (...a) => { const s = a.map(String).join(' '); if (s.startsWith('[rekey] ')) { lines.push(s); all.push(s); } else realLog(...a); };
    try {
      const logged = (kind) => lines.filter((l) => l.startsWith('[rekey] ' + kind + ' ')).map((l) => JSON.parse(l.slice(kind.length + 9)));
      const userReads = [];
      kvLib.mgetJSON = (keys) => { if (keys.some((k) => String(k).startsWith('user:'))) userReads.push(keys.length); return realMget(keys); };
      const tick = async () => { lines = []; userReads.length = 0; db.delete('lock:tick'); return request(port, 'GET', '/cron/tick', { headers: { authorization: 'Bearer cronkey' } }); };
      const anHourLater = () => { for (const k of [...db.keys()]) if (k.startsWith('rekey:status:')) { db.delete(k); ttl.delete(k); } };
      const mk = async (id, extra, tokens) => { const u = Object.assign(store.newUser({ id, email: id + '@example.org', firstName: 'C' }), extra || {}); for (const t of tokens || []) store.addConnection(u, t, 'Conn', []); await store.saveUser(u); return u; };
      const ids4 = ['cr_a', 'cr_b', 'cr_c', 'cr_d'];
      const snap = () => JSON.stringify(ids4.map((id) => db.get('user:' + id)));
      secrets(OLD, '');
      await mk('cr_a', null, ['tok_abc', 'tok_abc']);
      await mk('cr_b', { plan: 'solo', billing: { provider: 'polar', subscriptionId: 'sub_cr_b', status: 'active' } }, ['tok_abc']);
      await mk('cr_c', { noAccessAt: Date.now() }); // without an authorization since now: the tick's look at the tokens leaves it as it is
      await mk('cr_d', { connections: [{ id: 'conn_lost', tokenEnc: sealAs({ t: 'tok_abc' }, OTHER), label: 'Lost', authorizedAt: 1, siteIds: [] }] });

      // without SESSION_SECRET_NEXT: no slice, and one status line an hour
      anHourLater();
      const before = snap();
      let r = await tick();
      let st = logged('status');
      assert(r.status === 200 && JSON.parse(r.body).started !== undefined && logged('slice').length === 0 && snap() === before && !db.has('rekey:pass') && !db.has('rekey:done'), 'without SESSION_SECRET_NEXT the tick does its usual work and no slice: nothing is written');
      assert(st.length === 1 && st[0].next === false && st[0].keyIds.SESSION_SECRET === OLD_ID && st[0].keyIds.SESSION_SECRET_NEXT === null && st[0].accounts === 4 && st[0].tokens.total === 4 && st[0].tokens.byKeyId[OLD_ID] === 3 && st[0].tokens.unreadable === 1 && st[0].legacySig.had === 0 && st[0].legacySig.accounts === 4 && st[0].left === 0 && st[0].complete,
        'the status line says which key this deployment has and how many stored tokens each key opens, also without SESSION_SECRET_NEXT');
      r = await tick();
      assert(logged('status').length === 0 && logged('slice').length === 0, 'a second tick in the same hour logs no second status line');

      // with SESSION_SECRET_NEXT: slices until a whole pass finds nothing left, then nothing more
      secrets(OLD, NEW);
      db.delete('lock:tick');
      lines = [];
      await jobsLib.tick({ budgetMs: 1000 });
      assert(logged('slice').length === 0 && snap() === before, 'a tick with no time left takes no slice');
      r = await tick();
      let sl = logged('slice');
      st = logged('status');
      assert(sl.length === 1 && sl[0].accounts === 4 && sl[0].rekeyed === 3 && sl[0].legacySig.added === 4 && sl[0].unreadable === 1 && sl[0].written === 4 && sl[0].passComplete && !sl[0].done && userReads.length > 0, 'the next tick takes a slice: the three tokens move to the new key and the four accounts get legacySig');
      assert(['cr_a', 'cr_b'].every((id) => getJ('user:' + id).connections.every((c) => c.tokenEnc.startsWith('k' + NEW_ID + ':') && store.tokenOf(c) === 'tok_abc')) && ids4.every((id) => getJ('user:' + id).legacySig === sigAs(OLD, id)), 'the slice did the same as the job by hand');
      assert(st.length === 1 && st[0].next === true && st[0].keyIds.SESSION_SECRET === OLD_ID && st[0].keyIds.SESSION_SECRET_NEXT === NEW_ID && st[0].tokens.byKeyId[OLD_ID] === 0 && st[0].tokens.byKeyId[NEW_ID] === 3 && st[0].legacySig.had === 4 && st[0].left === 0 && !st[0].done,
        'the deployment with both keys logs its own status line in the same hour, with both key ids and the tokens per key id');
      r = await tick();
      sl = logged('slice');
      assert(sl.length === 1 && sl[0].accounts === 4 && sl[0].rekeyed === 0 && sl[0].legacySig.added === 0 && sl[0].written === 0 && sl[0].passComplete && sl[0].done && getJ('rekey:done').kid === NEW_ID && logged('status').length === 0, 'a whole pass that finds nothing left marks the move done for the new key id');
      const settled = snap();
      r = await tick();
      assert(r.status === 200 && lines.length === 0 && userReads.length === 0 && snap() === settled, 'once done, the tick takes no slice and reads no account');

      // something to move comes back after the end: the hourly status finds it and the slices start again, one account a slice
      secrets(OLD, '');
      await mk('cr_e', null, ['tok_abc']);
      await mk('cr_f', null, ['tok_abc']);
      secrets(OLD, NEW);
      anHourLater();
      lines = [];
      await store.rekeyCron(6000);
      st = logged('status');
      assert(logged('slice').length === 0 && st.length === 1 && st[0].left === 4 && !st[0].done && !db.has('rekey:done'), 'the hourly status line finds what is left to move and lifts the end marker');
      const slices = [];
      for (let i = 0; i < 20; i++) { lines = []; await store.rekeyCron(-2); const one = logged('slice'); if (!one.length) break; slices.push(one[0]); }
      assert(slices.length === 12 && slices.every((x) => x.accounts === 1) && slices.map((x) => x.passComplete).join() === 'false,false,false,false,false,true,false,false,false,false,false,true' && slices.filter((x) => x.done).length === 1 && slices[11].done && slices.reduce((a, x) => a + x.rekeyed, 0) === 2,
        'a slice out of time goes on where the last one stopped: one pass over the six accounts moves the two tokens, the next pass finds nothing and ends it');
      assert(['cr_e', 'cr_f'].every((id) => getJ('user:' + id).connections[0].tokenEnc.startsWith('k' + NEW_ID + ':') && getJ('user:' + id).legacySig === sigAs(OLD, id)) && !db.has('rekey:pass'), 'the accounts that came back are moved too');

      // the deployment with only the new secret: its own status line, no slice
      secrets(NEW, '');
      r = await tick();
      st = logged('status');
      const vercelSide = all.map((l) => l.startsWith('[rekey] status ') && JSON.parse(l.slice(15))).filter((x) => x && x.next);
      assert(logged('slice').length === 0 && st.length === 1 && st[0].next === false && st[0].keyIds.SESSION_SECRET === NEW_ID && st[0].keyIds.SESSION_SECRET_NEXT === null && st[0].tokens.byKeyId[NEW_ID] === 5 && st[0].tokens.unreadable === 1 && st[0].legacySig.had === 6 && st[0].legacySig.accounts === 6 && vercelSide.length && vercelSide.every((x) => x.keyIds.SESSION_SECRET_NEXT === st[0].keyIds.SESSION_SECRET),
        'the deployment with only the new secret logs its status line too: its key id is the other one\'s SESSION_SECRET_NEXT, and it opens every token but the one no key opens');

      // what was logged
      const ALLOWED = new Set(['next', 'keyIds', 'SESSION_SECRET', 'SESSION_SECRET_NEXT', 'accounts', 'withBilling', 'tokens', 'total', 'byKeyId', 'unreadable', 'legacySig', 'had', 'added', 'left', 'done', 'complete', 'rekeyed', 'written', 'gone', 'passComplete']);
      const counts = (v) => v === null || typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && /^[0-9a-f]{8}$/.test(v)) || (!!v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([k, x]) => (ALLOWED.has(k) || /^[0-9a-f]{8}$/.test(k)) && counts(x)));
      const secretish = [OLD, NEW, OTHER, 'tok_abc', '@', 'cr_'].concat(['cr_a', 'cr_b', 'cr_c', 'cr_d', 'cr_e', 'cr_f'].flatMap((id) => [sigAs(OLD, id), sigAs(NEW, id)]));
      assert(all.length >= 16 && all.every((l) => /^\[rekey\] (slice|status) \{/.test(l) && counts(JSON.parse(l.slice(l.indexOf('{')))) && !l.includes('[redacted]') && !secretish.some((x) => l.includes(x))),
        'every [rekey] line holds counts, true or false and 8-character key ids only: no secret, signature, token, email or account id');
    } finally {
      console.log = realLog;
      kvLib.mgetJSON = realMget;
    }
    secrets(OLD, '');
    for (const k of [...db.keys()]) if (/^(user:cr_|email:cr_|rekey:|connchk:|lock:rekey$|lock:tick$|lock:conncheck$|conncursor$)/.test(k)) { db.delete(k); ttl.delete(k); }
    for (const [k, v] of [['users:all', keepUsers], ['sites:all', keepSites]]) { if (v) db.set(k, v); else db.delete(k); }
  }

  console.log('where the requests of the whole run went');
  {
    const expected = { ['127.0.0.1:' + redisPort]: 'the database', ['127.0.0.1:' + aiPort]: 'AI engines and keyword data', ['127.0.0.1:' + resendPort]: 'mail', ['127.0.0.1:' + wfPort]: 'the Webflow API', ['127.0.0.1:' + polarPort]: 'billing' };
    const other = [...requestedHosts].filter((h) => !expected[h]);
    assert(requestedHosts.has('127.0.0.1:' + wfPort) && other.length === 0, 'every request of the run went to the Webflow API, an AI or keyword data provider, the mail provider, the billing provider or the database' + (other.length ? ' (also asked: ' + other.join(', ') + ')' : ''));
    assert(customerHits.length === 0 && !requestedHosts.has(host), 'the published website of the customer was never requested' + (customerHits.length ? ' (got: ' + customerHits.slice(0, 5).join(', ') + ')' : ''));
    const beta = [...new Set(wfState.paths.filter((x) => !x.includes(' /v2/')))];
    assert(beta.join() === 'POST /beta/token/resolve', 'every Webflow call of the run was on the stable /v2 API, except the one that resolves the ID token of the Designer panel (found: ' + beta.join(', ') + ')');
    const used = [...new Set(wfState.paths.map((x) => x.replace(/\/(sites|pages|collections)\/[A-Za-z0-9]+/g, '/$1/:id')))].sort();
    const known = ['GET /v2/collections/:id', 'GET /v2/pages/:id', 'GET /v2/pages/:id/dom', 'GET /v2/sites', 'GET /v2/sites/:id', 'GET /v2/sites/:id/collections', 'GET /v2/sites/:id/pages', 'GET /v2/token/authorized_by', 'POST /beta/token/resolve', 'POST /v2/collections/:id/items', 'PUT /v2/pages/:id'];
    assert(used.every((x) => known.includes(x)) && known.every((x) => used.includes(x)), 'the Webflow endpoints the app calls are exactly the ones the review notes list (called: ' + used.join(', ') + ')');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
