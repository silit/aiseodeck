// AI SEO Deck inside the Webflow Designer: the page that is open, its keyword, what to fix, and a title and
// description set on the page in place when the user presses Apply.
// The title and description shown as "now" are the ones the Designer has at this moment (Designer API). The
// headings, text and image findings come from Site health, which reads the page through the Webflow Data API.
// Talks to the app with a Webflow ID token; nothing else identifies the user.
(function () {
  'use strict';
  // The version of this panel. It stands at the foot of the panel and in the README of the review ZIP, so the panel
  // open in the Designer can be matched to its source.
  var VERSION = '2.1.1';
  var API = 'https://aiseodeck.silitlabs.com';
  var app = document.getElementById('app');
  var S = {
    view: 'page',
    // The page shown now. It is replaced when the user opens another page in the Designer, so work that is still on
    // its way never reads it: a suggestion and an Apply each take their own copy of the page when they start
    // (target(), below) and use that copy until they are done.
    info: null,
    ctx: null,
    // The editor of each page, under the id the Designer gives the page: the text of its two fields and the last
    // suggestion the AI wrote for it. A suggestion is kept under the id of the page it was asked for, and the editor
    // of a page shows that page's entry and no other.
    drafts: {},
    // Work on its way, page by page: 'write' while the AI writes for the page, 'apply' while the Designer sets its
    // title and description.
    jobs: {},
    msg: null
  };
  // Every read of the open page takes the next number. An answer that belongs to an earlier read (the user has
  // moved to another page since) is dropped, so the panel never shows one page under the name of another.
  var turn = 0;
  var live = document.getElementById('live');
  // The SVG namespace, read from the empty <svg> element of index.html.
  var SVG_NS = document.getElementById('svgns').namespaceURI;

  /* ---------- small helpers ---------- */
  // The events the interface listens to. In h() a key with one of these names adds a listener with
  // addEventListener; it is never written to the element as an attribute.
  var EVENTS = { click: true, submit: true };
  function h(tag, attrs) {
    var el = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (EVENTS[k] === true) el.addEventListener(k, v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) {
      c.forEach(function (x) {
        add(el, x);
      });
      return;
    }
    el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  function svg(d, cls) {
    var s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('viewBox', '0 0 16 16');
    s.setAttribute('aria-hidden', 'true');
    if (cls) s.setAttribute('class', cls);
    var p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    s.appendChild(p);
    return s;
  }
  var ICON = {
    n: 'M3.5 8.5l3 3 6-7',
    b: 'M3.5 8.5l3 3 6-7',
    i: 'M6.5 9.5l3-3M5.5 7.5l-1 1a2.1 2.1 0 003 3l1-1M10.5 8.5l1-1a2.1 2.1 0 00-3-3l-1 1',
    o: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
    x: 'M4 8h8',
    f: 'M8 4.5v4.2M8 11.3h.01',
    w: 'M4.5 8h.01M8 8h.01M11.5 8h.01'
  };
  var WORD = {
    n: 'names you',
    b: 'names you and links your site',
    i: 'links your site, does not name you',
    o: 'does not name you',
    x: 'shows no AI answer',
    f: 'could not be read',
    w: 'not checked yet'
  };
  function mark(st, label) {
    var m = h('span', { class: 'm st-' + st, role: 'img', 'aria-label': label, title: label });
    if (ICON[st]) m.appendChild(svg(ICON[st]));
    return m;
  }
  function logo() {
    var s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('viewBox', '0 0 32 32');
    s.setAttribute('width', '20');
    s.setAttribute('height', '20');
    s.setAttribute('aria-hidden', 'true');
    var parts = [
      ['rect', { width: 32, height: 32, rx: 9, fill: '#ECEDF2' }],
      ['circle', { cx: 11, cy: 11, r: 4, fill: '#E8C300' }],
      ['circle', { cx: 21, cy: 11, r: 4, fill: 'none', stroke: '#2F5BFF', 'stroke-width': 2.4 }],
      ['circle', { cx: 11, cy: 21, r: 2, fill: '#8A93B8' }],
      ['circle', { cx: 21, cy: 21, r: 4, fill: '#E8C300', stroke: '#2F5BFF', 'stroke-width': 2.4 }]
    ];
    parts.forEach(function (part) {
      var el = document.createElementNS(SVG_NS, part[0]);
      Object.keys(part[1]).forEach(function (k) {
        el.setAttribute(k, String(part[1][k]));
      });
      s.appendChild(el);
    });
    return s;
  }
  function plural(n, one, many) {
    return n + ' ' + (n === 1 ? one : many || one + 's');
  }
  function ago(ts) {
    if (!ts) return 'some time ago';
    var sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 60) return 'just now';
    if (sec < 3600) return Math.floor(sec / 60) + ' min ago';
    if (sec < 86400) return Math.floor(sec / 3600) + ' h ago';
    return plural(Math.floor(sec / 86400), 'day') + ' ago';
  }
  function andList(a) {
    return a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  }
  // Links to AI SEO Deck open in a new browser tab only when the user clicks them. A link can only point to the
  // app's own address: anything else is replaced by the address of the app.
  function link(url, cls, text) {
    var href = typeof url === 'string' && url.indexOf(API + '/') === 0 ? url : API + '/app';
    return h('a', { class: cls, href: href, target: '_blank', rel: 'noopener noreferrer' }, text);
  }
  // What a screen reader is told: one line, in a region that is always in the page. Errors are told by the
  // message box itself (role="alert").
  function say(text) {
    if (live && live.textContent !== text) live.textContent = text;
  }
  function notify(type, message) {
    try {
      webflow.notify({ type: type, message: message });
    } catch (e) {
      /* the message shows in the panel too */
    }
  }

  /* ---------- Webflow and the app ---------- */
  async function pageInfo() {
    var site = await webflow.getSiteInfo();
    var page = await webflow.getCurrentPage();
    var info = {
      siteId: site.siteId,
      siteName: site.siteName,
      domain: '',
      page: page,
      pageId: page ? page.id : '',
      name: '',
      path: '/',
      title: '',
      description: '',
      template: false,
      isPage: !!(page && page.type === 'Page')
    };
    var d =
      (site.domains || []).filter(function (x) {
        return x.default;
      })[0] || (site.domains || [])[0];
    info.domain =
      d && d.url
        ? String(d.url)
            .replace(/^https?:\/\//, '')
            .replace(/\/$/, '')
        : '';
    if (info.isPage) {
      var safe = function (p, dflt) {
        return p.then(
          function (v) {
            return v;
          },
          function () {
            return dflt;
          }
        );
      };
      info.name = await safe(page.getName(), '');
      var home = await safe(page.isHomepage(), false);
      var pp = await safe(page.getPublishPath(), null);
      var slug = await safe(page.getSlug(), '');
      info.path = home ? '/' : pp ? (pp.charAt(0) === '/' ? pp : '/' + pp) : '/' + slug;
      info.title = (await safe(page.getTitle(), '')) || '';
      info.description = (await safe(page.getDescription(), '')) || '';
      info.template = !!(await safe(page.getCollectionId(), null));
    }
    return info;
  }
  // The page an action works on, taken once, when the action starts: a frozen copy of the page shown at that
  // moment, with the Designer's page object. Opening another page replaces S.info and never this copy, so a
  // suggestion is kept for this page and the two values are set on this page, whichever page is open by the time the
  // work is done.
  function target() {
    var i = S.info;
    return Object.freeze({ siteId: i.siteId, pageId: i.pageId, page: i.page, path: i.path, name: i.name || i.path });
  }
  // Whether the page of a target is the page shown now. While the panel reads another page, no page is shown.
  function showing(t) {
    return !!(S.info && S.info.siteId === t.siteId && S.info.pageId === t.pageId);
  }
  // Every request carries a fresh ID token from the Designer. The token is short lived and is not kept.
  // info: the page the request is about, taken when the request starts.
  async function call(route, body, info) {
    info = info || S.info;
    var token;
    try {
      token = await webflow.getIdToken();
    } catch (e) {
      return {
        error: 'The Designer did not confirm who is using this panel. Close the app and open it again.'
      };
    }
    var payload = Object.assign(
      { idToken: token, siteId: info.siteId, pageId: info.pageId, path: info.path },
      body || {}
    );
    var res;
    try {
      res = await fetch(API + '/ext/' + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (e) {
      return { error: 'AI SEO Deck could not be reached. Check your connection and try again.' };
    }
    var j = {};
    try {
      j = await res.json();
    } catch (e) {
      j = {};
    }
    if (!res.ok && !j.error) j.error = 'AI SEO Deck could not answer. Try again in a minute.';
    return j;
  }
  async function load() {
    var mine = ++turn;
    S.view = 'page';
    S.msg = null;
    // no page is shown until the Designer has said which one is open
    S.info = null;
    render(h('p', { class: 'loading', text: 'Reading this page…' }), true);
    say('Reading this page');
    var info;
    try {
      info = await pageInfo();
    } catch (e) {
      if (mine !== turn) return;
      S.ctx = { error: 'The Designer did not give the page details. Switch to a page and try again.' };
      return draw();
    }
    if (mine !== turn) return;
    S.info = info;
    if (!info.isPage) {
      S.ctx = { error: 'Open a page in the Designer to see its fixes.' };
      return draw();
    }
    var ctx = await call('context', null, info);
    if (mine !== turn) return;
    S.ctx = ctx;
    draw();
    say(ctx && ctx.ok ? 'Showing ' + (info.name || info.path) : '');
  }

  /* ---------- screens ---------- */
  // Draws a screen. Every screen but the short one shown while a page is read ends with the panel's version.
  function render(node, bare) {
    app.textContent = '';
    add(app, node);
    if (!bare) add(app, versionLine());
  }
  function topBar(withBack, title) {
    if (withBack)
      return h(
        'header',
        { class: 'bar' },
        h(
          'button',
          {
            class: 'back',
            type: 'button',
            'aria-label': 'Back to this page',
            click: async function () {
              S.view = 'page';
              S.msg = null;
              // the page's findings are made again from what the Designer has now
              if (await readAgain()) draw();
            }
          },
          svg('M10 3.5L5.5 8l4.5 4.5')
        ),
        h('b', { text: title }),
        h('span', { class: 'path', title: S.info.path, text: S.info.path })
      );
    var c = S.ctx && S.ctx.site;
    return h(
      'header',
      { class: 'bar' },
      logo(),
      h('b', { text: 'AI SEO Deck' }),
      c && c.score != null
        ? h('span', {
            class: 'pill',
            title: 'Share of AI answers that name you, across all your keywords',
            text: 'Site ' + c.score + '%'
          })
        : null
    );
  }
  function msgBox(m) {
    m = m || S.msg;
    if (!m) return null;
    if (m.kind !== 'err') say(m.text);
    return h('div', {
      class: 'msg ' + m.kind,
      role: m.kind === 'err' ? 'alert' : null,
      text: m.text
    });
  }
  // The foot of every screen ends with the version of the panel.
  function versionLine() {
    return h('span', { class: 'ver', text: 'AI SEO Deck panel ' + VERSION });
  }
  // On a site with more than one language the panel cannot see which one the Designer is showing, so it says
  // what Apply does and where the suggestion comes from.
  function languagesNote() {
    var l = S.ctx && S.ctx.site && S.ctx.site.languages;
    if (!l || !l.others || !l.others.length) return null;
    return h('div', {
      class: 'msg info',
      'data-languages': '',
      text:
        'This site has other languages (' +
        andList(l.others) +
        '). Suggestions are written from the ' +
        (l.primary ? l.primary + ' page' : 'page in the primary language') +
        '. Apply sets the values on the page as the Designer shows it now, so check which language is open before you apply.'
    });
  }

  function draw() {
    var c = S.ctx || {};
    if (c.connect) {
      return render([
        topBar(),
        h(
          'div',
          { class: 'body' },
          h(
            'div',
            { class: 'card' },
            h('h2', { text: 'Connect this site to AI SEO Deck' }),
            h('p', {
              text: 'AI SEO Deck has nothing to show for this site here. If the site is not connected yet, connect it and choose your keywords, then come back. If it is connected, press Try again.'
            }),
            h(
              'div',
              { class: 'row' },
              link(c.connectUrl, 'btn primary', 'Connect'),
              h('button', { class: 'btn', type: 'button', click: load }, 'Try again')
            )
          )
        )
      ]);
    }
    if (c.error && !c.ok) {
      return render([
        topBar(),
        h(
          'div',
          { class: 'body' },
          h('div', { class: 'msg err', role: 'alert', text: c.error }),
          h('button', { class: 'btn', type: 'button', click: load }, 'Try again')
        )
      ]);
    }
    if (!c.site.ready) {
      return render([
        topBar(),
        h(
          'div',
          { class: 'body' },
          h(
            'div',
            { class: 'card' },
            h('h2', { text: 'Finish the setup' }),
            h('p', {
              text: 'Add your brand, rivals and keywords in AI SEO Deck. The first check runs right after.'
            }),
            link(c.site.setupUrl, 'btn primary', 'Open the setup')
          )
        )
      ]);
    }
    if (S.view === 'meta') return drawMeta();
    return drawPage();
  }

  function keywordCard(k) {
    var c = S.ctx;
    var named = c.engines
      .filter(function (e) {
        var s = k.states[e.id];
        return s === 'n' || s === 'b';
      })
      .map(function (e) {
        return e.label;
      });
    var line = !k.checked
      ? 'Not checked yet. It is checked with the next scheduled check.'
      : !k.answered
        ? 'No AI answer could be read yet.'
        : named.length === 0
          ? 'No engine names ' + c.site.name + ' yet.'
          : named.length === 1
            ? 'Only ' + named[0] + ' names ' + c.site.name + '.'
            : named.length + ' of ' + k.answered + ' engines name ' + c.site.name + '.';
    if (k.lostTo && k.lostTo.length) line += ' ' + andList(k.lostTo) + ' named instead.';
    var strip = h(
      'div',
      { class: 'strip' },
      c.engines.map(function (e) {
        var st = k.states[e.id] || 'w';
        return mark(st, e.label + ': ' + (WORD[st] || st));
      }),
      k.checked ? h('span', { class: 'n', text: k.named + ' of ' + k.answered }) : null
    );
    return h(
      'section',
      { class: 'card', 'aria-label': 'Keyword ' + k.text },
      h(
        'div',
        { class: 'kwhead' },
        h('span', { class: 'k', text: 'Keyword for this page' }),
        h('h2', { text: k.text })
      ),
      strip,
      h('p', { text: line })
    );
  }

  // What the title and description of the open page need, from the values the Designer has now.
  function metaState() {
    var r = S.ctx && S.ctx.rules;
    var t = (S.info.title || '').trim(),
      d = (S.info.description || '').trim();
    var out = { title: '', description: '', titleLength: t.length, descriptionLength: d.length };
    if (!t) out.title = 'missing';
    else if (r && (t.length < r.title.min || t.length > r.title.max)) out.title = 'length';
    if (!d) out.description = 'missing';
    else if (r && (d.length < r.description.min || d.length > r.description.max)) out.description = 'length';
    return out;
  }
  function aim(kind) {
    var r = S.ctx && S.ctx.rules;
    return r ? 'Aim for ' + r[kind].aimMin + ' to ' + r[kind].aimMax + ' characters' : '';
  }
  function isTemplate() {
    return !!(S.info.template || (S.ctx.page && S.ctx.page.template));
  }
  // The title and description of the page shown, read from the Designer again: they can have been changed in the
  // page's settings while the panel was open. Answers false when another page was opened in the meantime: that
  // page is being read, and its own view is drawn when it is.
  async function readAgain() {
    if (!S.info || !S.info.isPage) return false;
    var t = target();
    var keep = function (p) {
      return Promise.resolve(p).then(
        function (v) {
          return v == null ? '' : String(v);
        },
        function () {
          return null;
        }
      );
    };
    var title = await keep(t.page.getTitle());
    var description = await keep(t.page.getDescription());
    if (!showing(t)) return false;
    if (title != null) S.info.title = title;
    if (description != null) S.info.description = description;
    return true;
  }
  // The editor opens on what the Designer has at that moment.
  async function openEditor() {
    if (!(await readAgain())) return;
    S.view = 'meta';
    S.msg = null;
    draw();
  }
  function fixItems() {
    var p = S.ctx.page,
      items = [];
    if (isTemplate()) {
      items.push({
        info: true,
        title: 'Collection template',
        note: 'The title and description of collection pages come from the template settings in Webflow.'
      });
    } else {
      var m = metaState();
      if (m.title)
        items.push({
          title: m.title === 'missing' ? 'No SEO title' : 'Title length',
          note:
            (m.title === 'missing'
              ? 'Webflow shows the page name instead. '
              : m.titleLength + ' characters now. ') +
            aim('title') +
            (aim('title') ? ', with the keyword.' : ''),
          cta: m.title === 'missing' ? 'Write' : 'Fix',
          run: openEditor
        });
      if (m.description)
        items.push({
          title: m.description === 'missing' ? 'No meta description' : 'Description length',
          note:
            (m.description === 'missing' ? '' : m.descriptionLength + ' characters now. ') +
            aim('description') +
            (aim('description') ? '.' : ''),
          cta: m.description === 'missing' ? 'Write' : 'Fix',
          run: openEditor
        });
      if (!m.title && !m.description)
        items.push({ ok: true, title: 'Title and description are fine', cta: 'Edit', run: openEditor });
    }
    // the findings Site health made when it read this page from Webflow
    (p.issues || []).forEach(function (x) {
      if (['title_missing', 'title_length', 'desc_missing', 'desc_length'].indexOf(x.code) > -1) return;
      items.push({ title: x.label, note: x.text });
    });
    (p.unknown || []).forEach(function (x) {
      items.push({
        info: true,
        title: x.label + ': not determined',
        note: x.text
      });
    });
    return items;
  }

  function drawPage() {
    var c = S.ctx,
      p = c.page;
    var body = h('div', { class: 'body' });
    add(
      body,
      h(
        'div',
        { class: 'here' },
        h('span', { class: 'k', text: 'This page' }),
        h('span', { class: 'nm', text: S.info.name || p.path }),
        h('span', { class: 'p', text: p.path })
      )
    );
    add(body, msgBox());
    if (c.keywords.length)
      c.keywords.forEach(function (k) {
        add(body, keywordCard(k));
      });
    else
      add(
        body,
        h(
          'section',
          { class: 'card' },
          h('h2', { text: 'No keyword is tracked for this page' }),
          h('p', {
            text: 'Track the search this page should win, and AI SEO Deck checks it on every AI engine in your plan.'
          }),
          link(c.site.keywordsUrl, 'btn', 'Add a keyword')
        )
      );
    var items = fixItems();
    var todo = items.filter(function (x) {
      return !x.ok && !x.info;
    }).length;
    var list = h(
      'ul',
      { class: 'fixes' },
      items.map(function (it) {
        var kind = it.ok ? 'good' : it.info ? 'info' : 'warn';
        var ic = h('span', { class: 'ic ' + kind }, svg(it.ok ? 'M5 8.3l2 2 4-4.3' : 'M8 4.8v3.6M8 11h.01'));
        var circle = document.createElementNS(SVG_NS, 'circle');
        circle.setAttribute('cx', '8');
        circle.setAttribute('cy', '8');
        circle.setAttribute('r', '6.5');
        ic.firstChild.insertBefore(circle, ic.firstChild.firstChild);
        return h(
          'li',
          null,
          ic,
          h(
            'span',
            { class: 'tx' },
            h('b', { text: it.title }),
            it.note ? h('span', { class: 'nt', text: it.note }) : null
          ),
          it.cta
            ? h('button', { class: it.ok ? 'btn' : 'btn primary', type: 'button', click: it.run }, it.cta)
            : null
        );
      })
    );
    add(
      body,
      h(
        'section',
        { class: 'sec', 'aria-labelledby': 'fixh' },
        h(
          'div',
          { class: 'hd' },
          h('h2', { id: 'fixh', text: 'Fix this page' }),
          h('span', { text: todo ? plural(todo, 'thing') + ' to fix' : 'Nothing to fix' })
        ),
        list,
        h(
          'p',
          { class: 'note' },
          'Title and description: as the Designer has them now. ',
          p.audited
            ? 'Headings, text and images: read from Webflow by Site health ' +
                ago(p.readAt || p.auditAt) +
                '. '
            : 'Headings, text and images are checked by Site health, which has not read this page yet. ',
          link(c.site.healthUrl, '', p.audited ? 'Refresh in Site health' : 'Open Site health'),
          ' ',
          h('button', { class: 'linkbtn', type: 'button', click: load }, 'Read this page again')
        )
      )
    );
    var report = c.keywords[0] ? c.keywords[0].url : c.site.url;
    render([
      topBar(),
      body,
      h(
        'footer',
        { class: 'foot' },
        link(report, 'btn wide', 'Open the full report'),
        h('span', {
          class: 'note',
          text: c.plan.canApply
            ? 'Fixes go into this page in the Designer. Publish the site when you are ready.'
            : 'Applying fixes is part of the paid plans. You can write and copy them on the free plan.'
        })
      )
    ]);
  }

  // How long a field is, and whether that is inside the length to aim for.
  function counter(n, kind) {
    var r = S.ctx && S.ctx.rules;
    if (!r) return h('span', { class: 'count ok', text: plural(n, 'character') });
    var ok = n >= r[kind].aimMin && n <= r[kind].aimMax;
    return h('span', {
      class: 'count' + (ok ? ' ok' : ''),
      text: plural(n, 'character') + ', aim for ' + r[kind].aimMin + ' to ' + r[kind].aimMax
    });
  }

  // What goes with a suggestion: what it was written for and from, and that nothing changes before Apply.
  function writtenNote(r) {
    return (
      (r.keyword
        ? 'Written by AI for the keyword ' + r.keyword + ', from this page as the Webflow API returned it'
        : 'Written by AI from this page as the Webflow API returned it') +
      ' (its SEO settings and its text). It is a suggestion: nothing is changed until you press Apply.'
    );
  }

  // Sets the title, then the description, on the page object of a target: the page Apply was pressed for. Nothing
  // here reads the page shown now. Answers what the Designer took.
  async function setOnPage(t, title, description) {
    var took = { title: false, description: false };
    try {
      await t.page.setTitle(title);
      took.title = true;
      await t.page.setDescription(description);
      took.description = true;
    } catch (e) {
      /* `took` says how far the Designer got */
    }
    return took;
  }

  // The editor of the page shown now, bound to that page: `here` is taken when the editor is drawn, the text of its
  // fields is kept under that page's id, and both of its buttons work on `here` until they are done.
  function drawMeta() {
    var c = S.ctx;
    var here = target();
    var pageName = S.info.name;
    var template = isTemplate();
    var d = S.drafts[here.pageId] || null;
    var now = { title: S.info.title || '', description: S.info.description || '' };
    var m = d || now;
    var title = h('input', { type: 'text', id: 'mt', maxlength: '90', value: m.title });
    var desc = h('textarea', { id: 'md', maxlength: '200', rows: '4' });
    desc.value = m.description;
    var tCount = h('span'),
      dCount = h('span');
    var tTag = h('span', { class: 'tag', text: 'Suggested by AI' }),
      dTag = h('span', { class: 'tag', text: 'Suggested by AI' });
    var serpT = h('span', { class: 't' }),
      serpD = h('span', { class: 'd' });
    // Keeps the text of the fields for this page. Fields that hold the page's own values and no suggestion keep
    // nothing, so the editor opens on what the page has now.
    function sync() {
      var cur = S.drafts[here.pageId];
      var ai = cur ? cur.ai : null;
      if (ai || title.value !== now.title || desc.value !== now.description)
        S.drafts[here.pageId] = {
          title: title.value,
          description: desc.value,
          ai: ai,
          note: cur ? cur.note : ''
        };
      else delete S.drafts[here.pageId];
      tCount.replaceWith((tCount = counter(title.value.length, 'title')));
      dCount.replaceWith((dCount = counter(desc.value.length, 'description')));
      // the label stays only while the field holds exactly what the AI wrote
      tTag.hidden = !(ai && ai.title === title.value);
      dTag.hidden = !(ai && ai.description === desc.value);
      serpT.textContent = title.value || pageName || 'Page title';
      serpD.textContent = desc.value || 'The description shows here.';
    }
    title.addEventListener('input', sync);
    desc.addEventListener('input', sync);
    var busy = S.jobs[here.pageId] || '';
    var kwId = c.keywords[0] ? c.keywords[0].id : '';
    var write = h(
      'button',
      {
        class: 'btn',
        type: 'button',
        disabled: !!busy || template,
        click: async function () {
          // the page this suggestion is for: the page of this editor
          var t = here;
          S.jobs[t.pageId] = 'write';
          S.msg = { kind: 'info', text: 'Writing from this page, this takes a few seconds…' };
          drawMeta();
          var r = (await call('suggest', { what: 'meta', keywordId: kwId }, t)) || {};
          delete S.jobs[t.pageId];
          // A suggestion is kept only when the app says it was written for this page, and only under this page's id:
          // it can reach the editor of this page and of no other.
          var ok = !!(r.ok && r.meta && r.pageId === t.pageId);
          if (ok)
            S.drafts[t.pageId] = {
              title: r.meta.title,
              description: r.meta.description,
              ai: { title: r.meta.title, description: r.meta.description },
              note: writtenNote(r)
            };
          // another page is open now: its own view is on screen, and the suggestion waits in the editor of its page
          if (!showing(t)) return;
          S.msg = ok
            ? { kind: 'ok', text: writtenNote(r) }
            : {
                kind: 'err',
                text: r.ok
                  ? 'The answer was not about this page, so it is not shown. Try again.'
                  : r.error || 'No suggestion this time.'
              };
          // drawn in the view the user is in now: someone who went back to the page finds the suggestion in the
          // editor when they open it again
          draw();
        }
      },
      d && d.ai ? 'Write again' : 'Write with AI'
    );
    var apply = h(
      'button',
      {
        class: 'btn primary',
        type: 'button',
        disabled: !!busy || !c.plan.canApply || template,
        click: async function () {
          // The page Apply was pressed for: the page of this editor. Both values are set on it, also when the user
          // opens another page in the Designer before the Designer has taken them.
          var t = here;
          var tv = title.value.replace(/\s+/g, ' ').trim(),
            dv = desc.value.replace(/\s+/g, ' ').trim();
          if (tv.length < 5 || dv.length < 20) {
            S.msg = {
              kind: 'err',
              text: 'Write a title of at least 5 characters and a description of at least 20.'
            };
            return drawMeta();
          }
          S.jobs[t.pageId] = 'apply';
          S.msg = null;
          drawMeta();
          var took = await setOnPage(t, tv, dv);
          delete S.jobs[t.pageId];
          var where = t.name === t.path ? t.path : t.name + ' (' + t.path + ')';
          if (!took.description) {
            var text = took.title
              ? 'The Designer took the title but not the description. Try again.'
              : 'The Designer did not take the change. Switch to Design mode and try again.';
            // another page is open now: the Designer's notification says what happened, with the page's name
            if (!showing(t)) return notify('Error', where + ': ' + text);
            // what the Designer took is what the page has now
            if (took.title) S.info.title = tv;
            S.msg = { kind: 'err', text: text };
            return draw();
          }
          delete S.drafts[t.pageId];
          // tells the app that this keyword got a fix; the app reads the page's values from Webflow itself
          await call('applied', { keywordId: kwId }, t);
          notify('Success', 'Title and description set on ' + where + '. Publish the site to make them live.');
          // another page is open now: it is on screen already, and the notification above has said what was done
          if (!showing(t)) return;
          await load();
          if (showing(t) && S.ctx && S.ctx.ok && S.ctx.site.ready) {
            S.msg = {
              kind: 'ok',
              text: 'Title and description set on this page. Publish the site to make them live.'
            };
            drawPage();
          }
        }
      },
      busy === 'apply' ? 'Applying…' : 'Apply to this page'
    );
    // The message of the moment; without one, what is still on its way for this page, or the note of a suggestion
    // that waits in the fields.
    var shown =
      S.msg ||
      (busy === 'write' ? { kind: 'info', text: 'Writing from this page, this takes a few seconds…' } : null) ||
      (d && d.ai && d.note && d.title === d.ai.title && d.description === d.ai.description
        ? { kind: 'ok', text: d.note }
        : null);
    var body = h(
      'form',
      {
        class: 'body',
        submit: function (e) {
          e.preventDefault();
        }
      },
      msgBox(shown),
      languagesNote(),
      template
        ? h('div', {
            class: 'msg info',
            text: 'This is a Collection template. Its title and description usually come from collection fields; change them in the template settings in Webflow.'
          })
        : null,
      h(
        'div',
        { class: 'now', 'aria-label': 'On this page now' },
        h('span', { class: 'k', text: 'On this page now, in the Designer' }),
        h('span', { class: 'v', text: now.title.trim() || '(no SEO title)' }),
        h('span', { class: 'v sub', text: now.description.trim() || '(no meta description)' })
      ),
      h(
        'div',
        { class: 'field' },
        h('div', { class: 'lh' }, h('label', { for: 'mt', text: 'New title' }), tTag),
        title,
        tCount
      ),
      h(
        'div',
        { class: 'field' },
        h('div', { class: 'lh' }, h('label', { for: 'md', text: 'New description' }), dTag),
        desc,
        dCount
      ),
      h(
        'div',
        { class: 'field' },
        h('span', { class: 'flabel', text: 'How the new values can show in search' }),
        h(
          'div',
          { class: 'serp' },
          h('span', {
            class: 'u',
            text:
              (S.info.domain || 'yoursite.com') +
              (S.info.path === '/' ? '' : ' › ' + S.info.path.replace(/^\//, '').replace(/\//g, ' › '))
          }),
          serpT,
          serpD
        )
      )
    );
    render([
      topBar(true, 'Title and description'),
      body,
      h(
        'footer',
        { class: 'foot' },
        h('div', { class: 'row' }, apply, write),
        // why Apply is off stands right under it
        c.plan.canApply
          ? h('span', {
              class: 'note',
              text: 'Apply sets the two values on this page in the Designer. Publish the site when you are ready.'
            })
          : h(
              'span',
              { class: 'note' },
              'Applying is part of the paid plans. Copy the text into the page settings in Webflow, or ',
              link(c.plan.upgradeUrl, '', 'see the plans'),
              '.'
            )
      )
    ]);
    sync();
  }

  /* ---------- start ---------- */
  if (typeof webflow === 'undefined') {
    render(h('p', { class: 'empty', text: 'Open AI SEO Deck from the Apps panel in the Webflow Designer.' }));
    return;
  }
  (async function () {
    try {
      await webflow.setExtensionSize({ width: 320, height: 600 });
    } catch (e) {
      try {
        await webflow.setExtensionSize('comfortable');
      } catch (e2) {
        /* keeps the size from the manifest */
      }
    }
    try {
      webflow.subscribe('currentpage', function () {
        load();
      });
    } catch (e) {
      /* the panel still works for the page it opened on */
    }
    load();
  })();
})();
