# AI SEO Deck: review notes for the resubmission

Reply to the review of 30 November 2026 (ticket #1225904). The notes field of the submission form takes 5,000 characters, so the form carries a summary of this file and links here for the detail and the evidence. Everything in this file describes the build that is live at aiseodeck.silitlabs.com and version 2.1.1 of the Designer panel. `https://aiseodeck.silitlabs.com/version` names the commit of this public repository that is deployed, so the backend code that answers a request can be read at that commit.

Status: panel 2.1.1 published for internal testing and installed on the testing site on 1 December 2026; at the submission, the backend code of commit `75d4a15` deployed; on 2 December 2026, after the submission, one backend change deployed, the code of commit `962e756` (#30; later commits on `main` change documents only): Google AI Overviews and AI Mode wait for the next hour when SerpApi's searches of an hour are used, instead of showing "Could not read" (see "Google answers and SerpApi's hourly limit"; the panel, its files, the scopes and every Webflow call are unchanged); end-to-end run on 1 and 2 December 2026; demo video of 1 December 2026; Preflight receipt `wfpre_c8f3b8bb8b4f0848d6354ae50a7356fe` (2 December 2026); submitted on 2 December 2026 at 11:51 (Europe/Istanbul), Reference ID `9c1eb418-fe64-4063-be42-0e8f13d07793`.

## What the review of 30 November read, and why it was not this build

The findings quote the panel source and the scope justification of our first submission (16 November 2026): "Add FAQ schema", the sentence "It reads your published pages and lists the fixes for each one" and the three schema-markup operations are in those, and in nothing we submitted on 25 November (the review ZIP of 25 November, SHA-256 `06d32b2fce8890b3612b4897143e655ff4d806c912e225c6f054287e02d715e3`, holds neither the schema feature nor that sentence, and does hold "Refresh in Site health" and "Read this page again"). Two facts on our side, and what is different this time:

1. **The bundle.** For this app, "Publish extension version" in the app's settings offers internal testing only; the other choice reads "Submit an App before publishing a Designer Extension for review". The new panel is therefore published for internal testing, which is what installs it on the testing site. This time the version is visible in the panel itself ("AI SEO Deck panel 2.1.1" at the foot of every screen) and named in the review ZIP, whose README ends with the SHA-256 of the bundle and of each file, so the installed panel, the bundle and the review files can be matched to each other.
2. **The scope justification.** In an App Update the form shows its scope justification field only when the scopes change. Ours did not change, so the justification of the first submission stayed on file. The new one is below, under "Scope justification", and at the top of the developer notes of the form.

## The four findings

| # | Finding | What was done | Evidence |
| --- | --- | --- | --- |
| 1 | The review files did not match the installed panel. | One bundle, version 2.1.1, is published in the app's settings (internal testing, the only choice offered for this app) and installed on the testing site, and the review ZIP holds the seven files of that bundle byte for byte, with a README that ends with the SHA-256 of the bundle and of each file. The panel shows "AI SEO Deck panel 2.1.1" at the foot of every screen; `VERSION` at the top of `app.js` says the same. App Review Preflight ran on that bundle and that review ZIP. | `bundle.zip` and `review.zip` under "Bundle, review ZIP and Preflight". `scripts/package-extension.js` refuses to make the review ZIP unless every file is the same bytes as the source and the README names the version of `app.js`. |
| 2 | Beta schema dependency, and the scope justification. | No schema feature is active in the deployed build: nothing reads or writes schema markup, in the web app, the panel or the server. The routes that did (`/app/fix/schema`, the panel's FAQ schema route) answer 404. The scope justification below names no schema operation; the only call outside `/v2` is `POST /beta/token/resolve`, for the identity of the Designer panel. The review files, listing, guide and Terms say the same: writes to Webflow are a page's SEO title and meta description and CMS draft items. | `node test/app.js`: "every Webflow call of the run was on the stable /v2 API, except the one that resolves the ID token of the Designer panel", "the panel route that wrote FAQ schema is gone", "and so is the route that wrote schema markup". The list of every endpoint called during the run is printed by the test. |
| 3 | The audit's API-only implementation was not substantiated. | The scope justification names `GET /v2/pages/{page_id}/dom`. The panel says only that its headings, text and image findings were "read from Webflow by Site health". The sources of Site health and of every AI suggestion are in the table under "Where each workflow gets its data". The app now shows them as it works: Site health names the Webflow API calls of its last read and how many of each, and each suggestion names the calls it was written from, with the time. These lists are made from the calls themselves, as they are sent. | In the app: Site health, a page's Fix screen, a keyword's fixes. In the Designer: the answer of `/ext/suggest` carries `pageId` and `api` (the calls). `node test/app.js`: "the read keeps the Webflow API calls it made, counted by endpoint, and they are every request it sent to Webflow", "the published website of the customer was never requested". Demo video, 1:57 to 2:36: the SEO title of Contact is changed in the Designer and not published; Site health (after Refresh from Webflow) and the page's Fix screen show the new title, the published page still has the old one, and the suggestion written from the page names its two calls. |
| 4 | Designer Apply must stay bound to the page the user selected. | Each suggestion and each Apply takes a frozen copy of the page when it starts (`target()` in `app.js`) and uses that copy until it is done. A suggestion is kept under the id of the page it was asked for, only when the server's answer names that same page, and only that page's editor shows it. Apply sets the title and then the description on the page object of that copy. The server takes the page by the id the panel sends, never by a path. | `node test/panel.js`, section "moving between pages while something is still on its way": another page opened while a suggestion is written (5), another page opened between the two writes of an Apply (6), an answer that names another page (7). The same tests fail when the description is set through the shared page reference, or when a late suggestion goes to the page shown when it arrives. Demo video, 2:53 to 3:40: Write with AI on Contact and About opened before the suggestion arrives; About's editor keeps About's own values, the suggestion waits in Contact's editor; Apply to this page on Contact, and both values in Contact's SEO settings in Webflow. |

## Scope justification

This replaces the scope justification of the first submission. The scopes are the same six; the Install URL asks for exactly these.

- **authorized_user:read.** The account: `GET /v2/token/authorized_by` (the Webflow user's id, name and email, and whether a stored token still works). The identity of the Designer panel: `POST /beta/token/resolve`, which resolves the ID token from `webflow.getIdToken()`, as Webflow's Hybrid authentication guide describes. It is used for identity only.
- **sites:read.** The sites, their addresses and their languages: `GET /v2/sites`, `GET /v2/sites/{site_id}`. Setup and Settings show the addresses read-only; no screen asks for a website address.
- **pages:read.** Site health: `GET /v2/sites/{site_id}/pages` (the page list, with each page's SEO and Open Graph settings) and `GET /v2/pages/{page_id}/dom` (the text, headings, images and alt text of a static page). AI suggestions on a page's Fix screen, in a keyword's fixes and in the Designer panel: `GET /v2/pages/{page_id}` (the page's SEO title and description, and the site it belongs to, which must be the authorized site) and `GET /v2/pages/{page_id}/dom` (its text). The values shown as "Now in Webflow" before a write: `GET /v2/pages/{page_id}`.
- **pages:write.** Apply on a page's Fix screen or on a keyword's fixes: `PUT /v2/pages/{page_id}` with `seo.title` and `seo.description`, only when the user presses Apply. The change arrives unpublished.
- **cms:read.** The collection picker for drafts: `GET /v2/sites/{site_id}/collections`, `GET /v2/collections/{collection_id}`.
- **cms:write.** CMS drafts: `POST /v2/collections/{collection_id}/items` with `isDraft: true`, only when the user presses Apply or "Add the draft to Webflow".

No schema-markup operation, no other `/beta` endpoint and no Custom Code API. The app requests no published website. The Designer panel sets a title and description through the Designer API (`page.setTitle`, `page.setDescription`), not through the Data API.

## Where each workflow gets its data

| Workflow | Webflow API calls | Code | Where the app shows it |
| --- | --- | --- | --- |
| Site health | `GET /v2/sites/{site_id}`, `GET /v2/sites/{site_id}/pages`, `GET /v2/pages/{page_id}/dom` for each static page | `runAudit` in `api/_lib/jobs.js`; `auditSite` and `readContent` in `api/_lib/health.js`; `listPages` and `pageDom` in `api/_lib/webflow.js` | Site health: "The last read of your pages made these calls to Webflow's API and no other request", with the count of each |
| Suggestion on a page's Fix screen | `GET /v2/pages/{page_id}`, `GET /v2/pages/{page_id}/dom` | `pageForWriting` in `api/index.js`, `fixes.suggestMeta`, `fixes.suggestFaq` | Under the suggestion: "Suggestion written from this page as Webflow's API returned it", with the calls and the time |
| A keyword's fixes | `GET /v2/pages/{page_id}`, `GET /v2/pages/{page_id}/dom` (or, for a new page, `GET /v2/pages/{page_id}/dom` of the home page and up to three more) | `handleKeywordPlan` in `api/index.js` | Under the fixes: "Written from this page as Webflow's API returned it", with the calls and the time |
| Suggestion in the Designer panel | `GET /v2/pages/{page_id}`, `GET /v2/pages/{page_id}/dom` | `extSuggest` and `pageForWriting` in `api/index.js` | The answer of `/ext/suggest`: `pageId` and `api`; the panel says "Written by AI ... from this page as the Webflow API returned it (its SEO settings and its text)" |
| Keyword ideas | `GET /v2/sites/{site_id}/pages` (to find the home page and its SEO settings) and `GET /v2/pages/{page_id}/dom` of the home page | `discoverFor` in `api/index.js` (called by `handleSetupSuggest` and `handleDiscover`) | Setup, after **Suggest keywords from my site**; Keyword ideas, after **Find keywords** |
| The site's addresses and languages | `GET /v2/sites/{site_id}` | `store.refreshMeta`, `store.domainsOf` | Setup and Settings: "Read from Webflow" with the time and a Refresh button |

Every call goes through one function, `request` in `api/_lib/webflow.js`, which counts it by endpoint for the screens above. The answers come from the authorized site's own token: the token stored for that site, decrypted on the server at the moment of the call. `node test/app.js` runs the whole app against a stand-in for Webflow and a stand-in for the customer's published website; the published website receives no request, and the list of every Webflow endpoint called is compared with the list in this file.

An easy way to see that the data is the API's and not the published site's: change a page's SEO title in the Designer and do not publish. Site health (after Refresh from Webflow), a page's Fix screen and the panel show the new title, and the suggestion is written from it, while the published page still has the old one.

## The Designer panel

- Version 2.1.1. Files: `extension/webflow.json`, and in `extension/public/` the page `index.html`, `app.css`, `app.js` and the folder `fonts/`. Plain HTML, CSS and JavaScript written by hand and shipped as they are: no framework, no code dependency, no bundler, no minifier, so there are no source maps. `fonts/` holds Inter, the typeface of Webflow's interface: two `.woff2` files for Latin text and the text of their license (SIL Open Font License 1.1). The review ZIP holds all of these files byte for byte and a README.
- Designer API calls: `webflow.getSiteInfo`, `webflow.getCurrentPage`, the page getters (`getName`, `isHomepage`, `getPublishPath`, `getSlug`, `getTitle`, `getDescription`, `getCollectionId`), `page.setTitle`, `page.setDescription`, `webflow.getIdToken`, `webflow.setExtensionSize`, `webflow.subscribe('currentpage')`, `webflow.notify`.
- `setTitle` and `setDescription` run only in the click handler of **Apply to this page**. Nothing changes on load or when the page changes.
- **A suggestion and an Apply stay with the page where they started.** `S.info` is the page shown now, and the panel replaces it when the user opens another page. Work that is still on its way never reads it. "Write with AI" and "Apply to this page" each take a frozen copy of the page when pressed (`target()`): the site id, the page id, the path, the name and the Designer's page object.
  - A suggestion is asked for with that page id. The server's answer names the page it was written for; the panel keeps the suggestion only when that is the page it asked about, under that page's id, and the editor of a page shows only that page's entry. A suggestion that arrives after the user opened another page never reaches that page's fields: it waits, labelled "Suggested by AI", in the editor of its own page.
  - Apply sets the title and then the description on the page object of the copy (`setOnPage`). Both go to the page Apply was pressed for, also when the user opens another page between the two writes, and the Designer's notification names that page. If the Designer takes the title and not the description, the panel says exactly that.
  - The server takes the page by the id the panel sends. A path that belongs to another page never moves the work to that page, and a suggestion is written from the page whose id was sent.
- It calls one server, `https://aiseodeck.silitlabs.com/ext/` (`context`, `suggest`, `applied`), with POST. Each request carries a fresh ID token from `webflow.getIdToken()`, the site id, the page id and the page path, and no other credential. The token is asked for every request and never kept.
- The server resolves the ID token with `POST /beta/token/resolve`, using the stored token of the site named in the request, and answers only when Webflow says the token belongs to that same site. A site id sent by the panel is never trusted on its own. A caller that cannot be confirmed gets one and the same answer whatever the reason.
- CORS: `/ext/*` names one allowed origin, the extension's own (`https://6af730d2ef364c450fd995ce.webflow-ext.com`), and answers 403 to any other origin or to none. CORS is not what authorizes a call; the ID token is.
- The panel has no inline handlers or styles, no `eval`, no HTML built from strings, no timers, no keyboard shortcuts, no `message` handler, no browser storage, no cookies and no iframe. It leaves no global variable and does not name the window around it. Links to the app open in a new tab when clicked, and one function lets them point only to the app's own address.
- "As the Designer has them now" holds: the title and description are read from the Designer when a page opens, again when the editor opens and when the user goes back to the page (`readAgain()`), so a change made in the page's settings while the panel is open is what the panel shows. `node test/panel.js`, section "a change made in the page settings while the panel is open".
- What it says about its data: the title and description are "as the Designer has them now"; the headings, text and image findings are "read from Webflow by Site health", with the time; a suggestion is "written by AI ... from this page as the Webflow API returned it". It does not say that anything reads a published page, because nothing does.
- **Design and accessibility.** Webflow's CSS variables for apps with the default dark theme as fallback, Inter at 11.5px and 13px in two weights, 4px corners. Every control is a native button, link or field with a visible focus ring and a name; no state is told by color alone; text has a contrast of at least 4.5 to 1 and icons at least 3 to 1 in Webflow's dark and light themes (`node test/panel.js` measures them).

## The app

- **Type:** Hybrid. A Data Client (OAuth, server side) and a Designer Extension.
- **No code on customer sites.** The app registers and injects no script, uses no Custom Code API and adds no element to a site.
- **Install URL:** `https://aiseodeck.silitlabs.com/auth`. **Redirect URI:** `https://aiseodeck.silitlabs.com/callback`.
- **Documentation:** the AI SEO Deck guide, `https://aiseodeck.silitlabs.com/docs`. **Privacy policy:** `https://aiseodeck.silitlabs.com/privacy`. **Terms:** `https://aiseodeck.silitlabs.com/terms`. **Support:** info@silitlabs.com.
- **Testing site:** `https://aiseodeck-demo.webflow.io` (published; panel 2.1.1 is installed on it and the site is connected).
- **Demo video:** https://youtu.be/eY5kpZCPZ8w (unlisted, 4 minutes 5 seconds, 1920 x 1080, English captions), recorded on the live app and the testing site on 1 December 2026. Review point 3 at 1:57 to 2:36, point 1 at 2:36, point 4 at 2:53 to 3:40. Its scenes and captions: `assets/marketplace/resubmission-2026-12/demo-video-scenes.json`.
- **Deployed backend:** `https://aiseodeck.silitlabs.com/version` names the commit; this file describes the code at that commit.

## Authorization (OAuth)

- Every authorization starts at the Install URL, `/auth`. It creates a random `state` for that one request, stores its hash on the server with the hash of a value held by the starting browser in an HttpOnly, Secure, SameSite=Lax cookie, for ten minutes, and then redirects to `webflow.com/oauth/authorize`.
- `/callback` reads and deletes that record in one operation before the code is used. A callback with no `state`, a changed `state`, a `state` given twice, one used before, one older than ten minutes or one started in another browser is refused, and no code exchange happens. The code is exchanged once and never stored or logged. A cancelled request ends on a page that says nothing was stored.
- The Install button under Apps & Integrations in the developer Workspace sends no `state`, so it ends on that refusal. It is not a customer path.
- OAuth runs at install and when the user chooses to authorize another site or Workspace. Signing in again is by an emailed one-time link, not by OAuth.

## Tokens: the three attestations

Silit Labs attests, for the Webflow OAuth access token of AI SEO Deck:

1. **Encrypted at rest.** The token is stored encrypted with AES-256-GCM in the server-side database, and decrypted only on the server at the moment of a call to Webflow.
2. **Stored server-side only.** It never reaches the browser or the Designer panel, is never part of a response or an address, and is never logged.
3. **Deleted on uninstall or revocation.** It is deleted when Webflow no longer accepts it (the app was uninstalled or its access removed), and when the user deletes the account.

## Disconnect, uninstall and delete

- **The app never calls `/oauth/revoke_authorization`.** Access to Webflow ends when the user removes the app in Webflow.
- **Disconnect** deletes what the app keeps about those sites and leaves the authorization alone. The Sites page lists the sites the authorization covers, read from `GET /v2/sites`, and **Connect** brings one back with no new authorization.
- **Uninstall.** There is no uninstall webhook, so the app learns of it from a 401. One call to `GET /v2/token/authorized_by` settles it: refused there too, the app stops asking Webflow anything with that token, forgets the token and deletes the sites of that authorization with everything kept about them, at the next thing the user does and at the latest within a day (an hourly job asks about every stored token once every 20 hours).
- **A 401 is never retried.** A 429 is: the app waits as long as `Retry-After` says, at most three more times, and stops when the wait is longer than ten seconds.
- **What stays in Webflow** after any of these: the titles and descriptions the user applied, and the CMS draft items. The guide says how to change or delete them.
- **Delete account** deletes the account, its sites, answers, Site health results and tokens, and cancels a paid plan.

## What is written to Webflow

Two things, and only when the user presses a button for that page or that draft:

1. A page's SEO title and meta description: `PUT /v2/pages/{page_id}` from the web app, or `page.setTitle` and `page.setDescription` in the Designer panel. Just before a write from the web app, the page is read again; if the title or description is no longer what the user was shown, nothing is written and the new values are shown.
2. `POST /v2/collections/{collection_id}/items` with `isDraft: true`.

Nothing is written on a schedule or on page load. Nothing is published or deleted by the app. After an Apply the app tells the user to publish in Webflow. Suggestions written by AI are labelled as suggestions and stay apart from the values read from Webflow.

## Localization

The server reads, checks and writes the primary locale only, and the web app says so next to every Apply button on a site with more than one language.

| Operation | Locale |
| --- | --- |
| Read pages and their content (Data API) | No `localeId`: Webflow answers with the primary locale. |
| `PUT /v2/pages/{page_id}` | No `localeId`: Webflow writes the primary locale. Webflow refuses a primary locale id on this endpoint, so none is sent. |
| `POST /v2/collections/{collection_id}/items` | No `cmsLocaleId`: the draft is created in the primary locale. |
| Secondary locales (Data API) | Never read and never written by the server. |
| `page.setTitle`, `page.setDescription` in the panel | The Designer API takes no locale. The panel sets the values on the page as the Designer shows it; on a site with more than one language the editor says so before anything is applied and names the language the suggestion was written from. |

## The backend

- Every `/app/*` route needs a signed-in session and checks that the site belongs to that account. Forms are refused from other origins. `/cron/*` needs a secret. The billing webhook checks its signature.
- The app requests only fixed addresses: Webflow's API, the AI providers, SerpApi, Resend, Polar and its database. No address comes from user input.
- The app has no third-party code dependencies. Log lines pass through one function that takes out email addresses and anything long enough to be a token.

## What goes to other services

- **AI engines** (OpenAI, Google, Anthropic, xAI) get the user's keywords, the questions written for them and the market, to produce the answers that are measured. **SerpApi** gets the keyword itself with the market's country and language, to read Google AI Overviews and AI Mode for it, and Google's related searches when the user presses **Show related searches**.
- **When the user asks for a suggestion**, the title, description and part of the text of that page, as the Webflow API returns them (at most 6,000 characters), go to one AI provider to write it.
- Nothing else leaves. The privacy policy lists what is stored and for how long.

## Google answers and SerpApi's hourly limit

Changed on 2 December 2026, after the submission. Google AI Overviews and AI Mode are read through SerpApi, whose plans allow a number of searches an hour (50 on its free plan).

- A check uses at most 45 SerpApi searches in a clock hour (`SERPAPI_HOURLY_CAP`), counted before each search is sent. Past that, the Google tasks of a check wait in its queue for the next hour while the other engines answer. They are not tried, not counted as failed, and the check finishes when they are in.
- When SerpApi answers 429, its Account API (`GET https://serpapi.com/account.json`, free and not counted as a search; only the key is sent) tells the hour's limit from an account with no searches left. The hour: the task waits as above, with no attempt counted. No searches left: the task fails once and the owner gets an email, as before.
- A check waits for SerpApi in at most 3 different hours in which SerpApi refused it; after that a refusal fails like any other error, so every check ends.
- The page that shows the check says that Google waits for the next hour and for how many minutes, and asks the server again once a minute instead of at once. The guide says it in section 3. **Show related searches** uses one search of the same hour and, when the hour is used, says when it can be used again.
- Before this change, a 429 from SerpApi was tried three times and then shown as "Could not read".
- Nothing in Webflow changed: no Webflow call, scope or write, and nothing in the Designer panel. Tests: `node test/app.js`, sections "keywords: add, plan limit, related" (the open page during a check), "keyword data off" (related searches) and "plain errors for customers, alerts for the owner" (the queue, SerpApi's 429 and its Account API, the 3 hours, the counts).

## Prices and access for review

All prices in US dollars. Free: USD 0, 3 keywords on 1 site, monthly checks on 3 engines, no Apply. Solo: USD 19 a month or USD 190 a year. Studio: USD 49 a month or USD 490 a year. Agency: USD 149 a month or USD 1,490 a year. Paid plans start with a 7-day free trial, once per customer across the products of Silit Labs: Polar takes a card, charges nothing during the trial, emails a reminder before it ends, and charges the plan's price on day 8 unless the user cancels.

**Reviewers:** an account with an `@webflow.com` email gets the Agency plan, the highest one, with no checkout and no card, for as long as the account exists. On another address, open **Account** and enter the access code given with this submission under **Plan**, in **Access code**. Neither kind of account expires.

## How to test

1. Open the Install URL and approve for your site. Setup opens. (Denied path: open it again and cancel on Webflow's screen.)
2. Setup: brand name, rivals by name, then **Suggest keywords from my site** or type a keyword. Save. The first check runs for a few minutes.
3. Keywords: open a keyword to read each engine's answer.
4. Site health: **Read my pages from Webflow**. Under the list, the calls the read made to Webflow's API. Open a page with **Fix**: "Now in Webflow" on the left, **Write a suggestion with AI** (the calls it was written from stand under it), then **Apply to Webflow**. The change is in the page's SEO settings in Webflow, unpublished.
5. Keyword page, **Write the fixes**, tick the CMS box, **Apply to Webflow**: draft items appear in the collection.
6. In the Designer: Apps, AI SEO Deck. The foot of the panel shows "AI SEO Deck panel 2.1.1". On a static page: **Fix**, **Write with AI**, **Apply to this page**; both values are in the page's SEO settings. To see the binding: press **Write with AI** and open another page before the suggestion arrives; that page's editor stays as it was, and the suggestion waits in the editor of the first page.
7. Site Settings, **Disconnect this site**; then Sites, **Add a site**, **Connect**: no Webflow screen appears.
8. Uninstall the app in Webflow (Site settings, Apps & Integrations, Connected Apps, **View details** next to AI SEO Deck, **Uninstall App**). Open the app again and press anything that reads Webflow: the Sites page says access was removed and the site is gone.

## Bundle, review ZIP and Preflight

- **`bundle.zip`**: made by Webflow CLI 2.16.0 from `extension/public/` as committed (unchanged since panel 2.1.1, #26): 139,517 bytes, SHA-256 `28d3d348930ca24c57f494c9641439b2dce98bf68e4e52283486e2d5d1ba6fdd`. Seven files with the same bytes as the source, no source map, the manifest unchanged.
- **Published**: in the app's settings with "Publish extension version" (internal testing, the only choice offered for this app) on 1 December 2026 at about 12:50 (Europe/Istanbul), with notes that say it replaces 2.1.0 and give its SHA-256; Webflow answered "Successfully submitted extension" and Version history lists it. On the testing site, Apps, AI SEO Deck reads "Current version published December 1, 2026", and Launch App (not the development app) shows "AI SEO Deck panel 2.1.1" at the foot of the panel (demo video, 2:36).
- **`review.zip`**: made by `node scripts/package-extension.js` from that bundle: 143,545 bytes, SHA-256 `b13de270a7ed7bdc32d7743d0cd55ca2d36efa5a9f4aae257d273f579b9bac6e`. Its README names panel 2.1.1, the bundle's SHA-256 and the SHA-256 of each of the seven files. A copy for download: `assets/marketplace/resubmission-2026-12/review.zip`.
- **App Review Preflight**: run in the Designer of the testing site on exactly these two files on 2 December 2026 at 11:14 (Europe/Istanbul). Receipt `wfpre_c8f3b8bb8b4f0848d6354ae50a7356fe`. 0 security blockers, 0 required updates, 1 suggested update: "External API Calls", one place, the panel's `fetch` to `https://aiseodeck.silitlabs.com/ext/` (`app.js`, line 231): HTTPS, the production address, and no credential header (the Webflow ID token travels in the body to our server, which resolves it with Webflow). The run is listed as "Runtime test needed", as the run of 24 November was: the app adds no script to published sites, so the published-runtime test has nothing to load, and it was not prepared. The advisory boot test was not run.

## Checks run on this build

- At the submission: `node test/app.js` 478 passed, 0 failed; `node test/panel.js` 74 passed; `node test/contrast.js` 81 passed. Run on 1 December 2026 at commit `75d4a15`.
- After the change of 2 December 2026 (Google answers and SerpApi's hourly limit), at commit `962e756`: `node test/app.js` 497 passed, 0 failed (19 new tests); `node test/panel.js` 74 passed; `node test/contrast.js` 81 passed. `/version` answered `962e756a…` (production, google `serpapi`) the same day, and the guide shows the new paragraph in section 3.
- End-to-end on the live app with the testing site, 1 December 2026: the install denied (Cancel on Webflow's screen; the app says it has no access and stored nothing) and approved; Disconnect, then Connect with no Webflow screen; Setup with the address read from Webflow and keyword ideas from the home page; the first check, with an answer from every engine (ChatGPT, Gemini, Claude, Grok, and Google AI Overviews and AI Mode through SerpApi); a keyword's answers and its related searches; Site health with the list of its API calls; the unpublished-change test of review point 3; a suggestion with its calls and Apply to Webflow; the panel 2.1.1 in the Designer, the binding across two pages, Apply to this page and both values in Page settings; the editor reading a Page settings change; where Uninstall App is in Webflow. Contact got its title and description back afterwards. On 2 December 2026: keyword fixes for "executive coaching for founders" (best page `/`), Apply with the title and description and five answers as draft items in Posts; the five drafts were seen in the Designer's CMS as Draft, Not Published, and the home page got its title and description back. The testing site stays installed and connected.
