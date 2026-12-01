# Second resubmission: the checklist

Every item comes from Webflow's two reviews (23 November, ticket #1221544; 30 November, ticket #1225904), the notification email of 23 November, and the pages those emails link to: Marketplace Guidelines, Submitting your App (submission artifacts, Preflight, app updates), Publishing your App, the Hybrid authentication guide and "Add SEO title and meta description" in Webflow's help. Each item names its evidence. Nothing is submitted until every box is ticked and the owner has read this list.

Sources read on 1 December 2026: developers.webflow.com/apps/docs/marketplace-guidelines, .../marketplace/submitting-your-app, .../publishing-your-app, .../authenticating-users-with-id-tokens; the form's own code at webflow-app-form.webflow.io/app-form/complete-form.

## Finding 1: review files that match the installed panel

- [x] One build: panel 2.1.1 (`VERSION` in `app.js`), shown at the foot of every screen of the panel. Evidence: `test/panel.js` "the foot of the panel shows its version". 2.1.1 adds to 2.1.0 that the title and description shown as "On this page now, in the Designer" are read again when the editor opens and when the user goes back to the page (`readAgain()`; `test/panel.js`, "a change made in the page settings while the panel is open", which fails without it).
- [x] `bundle.zip` made by Webflow CLI 2.16.0 from the committed source: 139,517 bytes, SHA-256 `28d3d348930ca24c57f494c9641439b2dce98bf68e4e52283486e2d5d1ba6fdd`. `scripts/package-extension.js` checked: seven files, same bytes as the source, no source map, manifest unchanged, under 5 MB. (The 2.1.0 bundle, 139,244 bytes, `039a5a80…f1d9`, is replaced.)
- [x] `bundle.zip` published in the app's settings ("Publish extension version", internal testing, the only choice offered), and listed in Version history. 2.1.0 on 1 December at about 12:30 (Europe/Istanbul), after the owner signed in; 2.1.1 at about 12:50, with notes that say it replaces 2.1.0 and give its SHA-256. Both times "Successfully submitted extension".
- [x] The testing site's panel shows "AI SEO Deck panel 2.1.1" (Apps, AI SEO Deck, Launch App, not the development app; "Current version published December 1, 2026"). Seen on 1 December at about 12:55.
- [ ] `review.zip` made from that bundle, with the README naming 2.1.1 and the bundle's SHA-256; made again after the last README change, and its SHA-256 recorded. Made on 1 December: 143,545 bytes, SHA-256 `b13de270a7ed7bdc32d7743d0cd55ca2d36efa5a9f4aae257d273f579b9bac6e` (to be made again if `extension/README.md` changes before the submission; the bundle stays).
- [ ] App Review Preflight run in the Designer of the testing site on exactly that `bundle.zip` and `review.zip`; receipt `wfpre_` + 32 hex characters; result `ready` or `needs_review`, never `changes_required`.
- [ ] The form: "Does this update include a new or changed app bundle?" Yes; `review.zip` in "Source map artifact", seen in the form with its name and size right before Submit; the receipt pasted.
- [ ] A copy of `review.zip` on a public address (GitHub release) with its SHA-256, named in the notes. (A link does not replace the upload; it is a second way to the same file.)

## Finding 2: schema, and the scope justification

- [x] No schema feature in the deployed build: no code path reads or writes schema markup; `/app/fix/schema` and the panel's FAQ route answer 404. Evidence: `test/app.js` ("the panel route that wrote FAQ schema is gone", "and so is the route that wrote schema markup", "every Webflow call of the run was on the stable /v2 API, except the one that resolves the ID token").
- [x] The deployed commit is public: `/version` answered `8fc05c65…` on 1 December.
- [x] The scope justification is rewritten (`REVIEW.md`, "Scope justification"): every scope, its feature and every endpoint, `GET /v2/pages/{page_id}/dom` included, no schema operation, `/beta/token/resolve` for identity only.
- [ ] Because the form hides its scope field while the scopes are unchanged, the justification goes at the top of the developer notes, and in a reply on the ticket thread if the owner agrees.
- [x] Review files, listing, guide and Terms agree: writes are a page's SEO title and description and CMS draft items; no schema anywhere (checked with a search of every public page on 1 December).

## Finding 3: data only from the Webflow API, shown

- [x] Panel copy: it says its findings were "read from Webflow by Site health" and that suggestions are written "from this page as the Webflow API returned it". No sentence about published pages.
- [x] The sources of Site health and AI suggestions are listed (`REVIEW.md`, "Where each workflow gets its data") and in the guide, section 14.
- [x] The app shows them as it works: Site health ("The last read of your pages made these calls to Webflow's API and no other request: …") and under each suggestion. The counts come from the calls as they are sent. Evidence: `test/app.js` "the read keeps the Webflow API calls it made … and they are every request it sent to Webflow".
- [ ] On the live app: Site health read again so its screen shows the calls; a suggestion shows them.
- [ ] Demonstration on the testing site: an unpublished change of a page's SEO title in Webflow appears in Site health, a page's Fix screen and the panel, while the published page still has the old title. In the demo video, with timestamps in the notes.

## Finding 4: Apply bound to its page

- [x] Code: `target()`, per-page drafts, `setOnPage`, the server takes the page by id. Evidence: `test/panel.js` tests 5, 6, 7; the same tests fail on mutations A and B.
- [x] In the real Designer on the testing site: Write with AI, open another page before it arrives: that page's editor is untouched; back on the first page the suggestion waits. Done on 1 December with 2.1.0: Write with AI on Home, About opened at once; About's editor showed its own values with no label after 8 seconds; back on Home the editor held the suggestion, "Written by AI from this page as the Webflow API returned it", both fields "Suggested by AI". (Still to film for the video.)
- [x] In the real Designer: Apply to this page on a static page; the page's SEO settings (Page settings, SEO settings: title tag and meta description) show both values. Done on 1 December on Licenses: the Designer's notification "Title and description set on Licenses (/licenses)", and Licenses settings showed the new title tag and meta description; the old values were put back afterwards. (Still to film for the video.)
- [x] 2.1.1 in the real Designer: the title tag of Changelog changed in its page settings while the panel was open; the editor opened on the new title; back on the page and in the editor again after the title was put back, the old one. Done on 1 December at about 12:55.

## Everything the guidelines and the first review still ask

- [ ] End-to-end on the live app with the testing site, every core workflow: install approved and denied, setup, first check, keyword page, Site health, page fix and Apply, keyword fixes and CMS drafts, the panel, Disconnect and Connect, Uninstall in Webflow (where), with the testing site left installed and connected.
- [ ] Google AI Overviews and AI Mode come through SerpApi: DataForSEO paused our account on 30 November ("unusual activity") and takes USD 50 at the least, which is not spent now. `SERPAPI_API_KEY` set in Vercel by the owner; a fresh check answers on both. Free plan: 250 searches a month, scheduled checks use at most 150 of them (`SERPAPI_SCHEDULED_SHARE`), checks people start are never held back.
- [x] Keyword data (search volumes, keywords cited in AI Overviews) is off without `DATAFORSEO_KEYWORDS=1`, and nothing promises it: the app shows no volume and no such section, related searches are Google's own through SerpApi, and the landing page, guide, privacy policy, terms, README, review notes and listing say so (`test/app.js`, "keyword data off").
- [x] The five screenshots made again from this build (panel 2.1.0 at the foot of the panel, no volumes), and the alt text of the second one changed; the form needs "Update App Screenshots" on and the five files uploaded.
- [ ] Every AI engine answers on a fresh check (ChatGPT, Google AI Overviews, Google AI Mode, Gemini, Claude, Grok).
- [x] Reviewer access: `@webflow.com` accounts get Agency with no card; the access code (`COMPLIMENTARY_CODE`) unchanged since 25 November.
- [x] Install URL with a one-time `state`; callback refuses a missing, changed, used or foreign state (`test/app.js`).
- [x] Two-factor authentication on the owner's Webflow account (checked 24 November; Publish extension version is disabled without it, and it was enabled on 1 December).
- [ ] Demo video, 2 to 5 minutes, English captions: install approved and denied, setup and core features, the Webflow integration in detail, the page binding in the Designer, Apply on a static page with both values in SEO settings, the unpublished-change demonstration. Unlisted on YouTube, playable without signing in.
- [ ] Developer notes under 5,000 characters, starting with the scope justification; every number and name in them checked against this build.
- [ ] Every field of the form read after "Load Existing App Data"; nothing left from the first submission that this build contradicts.
- [ ] The owner's explicit yes before Submit.
