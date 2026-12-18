# Public pages and forms

Two of the gate's three verbs face the public: **publish** (a plugin's page on the business site, served exactly as approved) and **receive** (a visitor's form post on that page). The third, **send**, is in docs/kernel.md section 21.

A plugin writes the page: its own HTML, CSS and scripts. The kernel freezes the whole document, an Owner approves it, and the public router serves that exact document. No plugin code runs on a public request.

| File | What it is |
|------|------------|
| `worker/kernel/pages.ts` | `GATE.publish` and `GATE.unpublish`, the live pages, the business identity |
| `worker/kernel/forms.ts` | The form endpoint, the render token, the rate limits, keep rules |
| `worker/kernel/public-site.ts` | The public router and its headers |
| `worker/kernel/media.ts` | Public files (`/_os/m/<id>/v<n>/<name>`, docs/kernel.md section 25) |
| `worker/kernel/unsubscribe.ts`, `suppression.ts` | The unsubscribe link and provider events (docs/kernel.md section 19) |
| `worker/kernel/engagement.ts` | Tracked links in email and the click redirect (docs/kernel.md section 31) |

Tests: `scripts/public-site.test.ts`, `scripts/slim-core.test.ts` (a page plugin publishes a styled page with a form, posts make contacts, the visit is kept, keep rules fill contact fields, an approved thank-you automation thanks each visitor), `scripts/hooks-entrypoint.test.ts`, `scripts/deploy.test.ts`.

## 1. In short

- A plugin with `gate.publish` calls `GATE.publish({ path, title, html, css?, form? })`. The card shows the whole page in a sandboxed frame. After an Owner's yes the page is live at `path` on the business site.
- A form on the page posts to `/_os/f<path>`. The kernel checks it, finds or makes the contact, records consent if the box was ticked, applies the page's keep rules, keeps the raw visit on the contact's timeline, and sends `form.sent` to the plugin that published the page and to every plugin holding `forms.read` (issue #276).
- A plugin reacts in its `form.sent` handler. To email the visitor, it sends an item of an automation kind (`approval: { on: { event: "form.sent", filter } }`, docs/store.md section 9), approved once with its trigger (this page's path), to the contact of that post. Keep pages and automations in separate plugins: a pages plugin publishes, an automations plugin subscribes and names its trigger, and either can be replaced without the other.

## 2. The shape

Issue #374: a standalone opensignoff Worker serves two subdomains of the business's domain, and the main site is not touched.

```
visitor, email ──> go.example.com (the public host: the opensignoff Worker)
                     ├── GET  <page path>             a published page
                     ├── GET  /_os/m/<id>/v<n>/<name> a public file version
                     ├── GET  /_os/s/<token>          a share link to an approved file
                     ├── POST /_os/f<page path>       a form post on that page
                     ├── GET, POST /_os/u/<token>     the unsubscribe link (and one-click)
                     ├── GET  /_os/c/<token>          a tracked link in an email
                     ├── GET  /_os/o/<token>          the open image in an email
                     ├── POST /_os/p/<provider>       signed provider events
                     └── GET, POST /_os/h/<plugin>/…  a call to a plugin, and its bot-check token

owner, AI ──> crm.example.com (the app host: the same Worker)
                 ├── /, /_os/app/*  the admin app
                 ├── /api/*         kernel API, signed in
                 └── /mcp           MCP server, token

visitor ──> example.com (the main site: not opensignoff; links to go.example.com,
             may embed its forms; a site Worker may call hooks through the Hooks binding)
```

**One host map.** `HOST_MAP` in `worker/kernel/host-dispatch.ts` assigns each route family to the app host or the public host; the dispatcher registers exactly those routes per host, and the other host answers them `404` (docs/deploy.md section 8). The public host never serves the shell, the API or MCP, and drops `Cookie` before any handler runs; the app host never serves a public route; any other host serves nothing. The Worker runs before its static files (`run_worker_first`), so the shell's files are only ever served on the app host.

**Why two hosts.** The app host holds the sign-in cookie. A script that runs on a public page (an uploaded SVG, a sanitizer bug, a pasted analytics snippet) must never run on the app's origin, where it could read the API and send approvals with the owner's cookie. The cookie is host-only (`__Host-`), and a state-changing `/api` request whose `Origin` is not the app's own is refused, the public host's included (same-site is not same-origin).

**Links.** Every link the kernel and plugins make to a public route (emails, unsubscribe, share links, the Forms embed snippet, the Site hooks address) is made by `publicUrl()` (`worker/kernel/env.ts`; a plugin uses `ctx.publicUrl(path)`), on the public host.

In embedded mode the kernel and the site are one Worker, and the same dispatcher and host map serve both families with the public host being the site's own host (docs/embed.md section 5).

## 3. The main site

The main website stays as it is: no Worker, no route and no forward, so its static page views stay free. It links to pages on the public host, and may embed a form from it: the Forms plugin's snippet frames `https://go.example.com/forms/<slug>`, and pages allow framing by the main site's origins (`SITE_ORIGINS`, detected by the deploy from the public host: `https://example.com` and `https://www.example.com`). A site with its own Worker in the same account calls a plugin's inbound action through a service binding to the `Hooks` entrypoint, without a key (docs/deploy.md section 9); any other site calls the public host over HTTPS.

The public router does not trust its caller: it drops `Cookie` and `Authorization` before any handler runs (on `/_os/h/` it hands the `Authorization` value to the inbound handler alone, section 8), never logs them, and removes any `Set-Cookie` from its answers. Visitors get no cookie from opensignoff.

## 4. Page content

A published page is the plugin's own document, scripts included. It is not sanitized: the Owner approves the exact document, and it is served only on the business site, never on the app's origin, so its scripts cannot reach the app, a session or the API.

Every page answer carries:

| Header | Value |
|--------|-------|
| `content-security-policy` | `base-uri 'self'; frame-ancestors 'self'` |
| `referrer-policy` | `no-referrer` |
| `permissions-policy` | `camera=(), microphone=(), geolocation=(), payment=()` |
| `x-content-type-options` | `nosniff` |
| `cache-control` | `no-store` |

So another site cannot frame it, it sends no referrer, and it asks for no camera, microphone, place or payment. Everything else (styles, fonts, images, scripts from any address) is the page's own choice, approved with it.

In the app the page is only ever shown in a sandboxed frame without scripts and without same-origin access (`GET /api/approvals/:id/content`, docs/shell.md section 3). What the approver sees is the document; what scripts would do on the live site is theirs to judge from it.

## 5. The served page and its form token

The router serves the stored document exactly as approved, with one change: right after the opening tag of each form whose action is this page's form endpoint (`/_os/f<path>`), it adds three hidden inputs: the render token `_os_t` (the time the page was served and the path, signed with a key derived from `VAULT_KEY`), and the visit, `_os_u` (the page address as requested, with its query string) and `_os_r` (the referrer). The page itself sends no referrer, so the visit has to travel in the form. Forms that post anywhere else are left alone.

## 6. Publish and unpublish

- **Path rules** (`pagePathProblem` in the contract's validator): starts with `/`, is not `/` itself, at most 100 characters, only lowercase letters, digits, `-` and `/`, no `//`, no trailing `/`. So nothing can be published under `/_os/`.
- **Checked when asked:** the path, a one-line title of 1 to 200 characters, the HTML, the CSS, the form settings (below), and that every keep rule names one of the plugin's contact fields. The whole document is at most 1,000,000 characters. A path that holds another plugin's page is refused until that page is taken down. A plugin may have at most 10 publish tickets waiting.
- **The document:** an `html` that starts with `<!doctype html` or `<html` is a whole document, and `css` goes in a `<style>` before `</head>`. Anything else is the body of a document the kernel writes around it with the title and the CSS.
- **After an Owner's yes:** the page is stored in `published_pages` as the live page at that path, replacing the plugin's earlier page there; the file versions it uses at `/_os/m/<id>/v<n>/<name>` become public (section 11); a `page.published` line goes to the plugin log. If the plugin no longer holds `gate.publish`, or another plugin's page took the path meanwhile, nothing is published and the ticket shows why.
- **Unpublish:** `GATE.unpublish(path)` takes down the plugin's own page at once. An Owner or a Marketer takes any page down from the app (`POST /api/pages/unpublish`) or MCP (`unpublish_page`), with no sign-off: it removes something from the public and publishes nothing. Visitors get `404` from the next request. Publishing again needs a new approval. Uninstalling a plugin takes its pages down.
- `GET /api/pages` and MCP `list_public_pages` list the live pages with their full URL, the plugin, when and the sign-off.

## 7. Forms

The receive verb. A page's form is ordinary HTML the plugin writes:

```html
<form method="post" action="/_os/f/spring-open-day">
  <input name="email" type="email" required>
  <input name="name">
  <input name="phone">
  <input name="interest">
  <label><input type="checkbox" name="consent"> Send me news by email.</label>
  <input name="_os_hp" style="display:none" tabindex="-1" autocomplete="off">
  <button>Send</button>
</form>
```

`email` or `phone` is required (issue #316: a form may ask for a phone number alone); an `email` that is given must be a valid address; `name` is optional; `consent` counts only when the page declared `form.consentText`; `_os_hp` is the honeypot. Every other field is the plugin's own.

A page's script may also post the same fields as JSON (issue #316): `content-type: application/json`, one object whose values are all strings, with the render token `_os_t` as a field like the HTML form's. Every check below applies the same way. A post accepted as JSON, or sent with `Accept: application/json`, is answered `200` with `{ "ok": true, "thanksPath": <the page's thanksPath or null> }` instead of the thank-you redirect; refusals stay plain text with their status, and a post the honeypot or the 3-second rule drops still gets the normal thank-you.

What `GATE.publish`'s `form` declares:

| Field | Meaning |
|-------|---------|
| `consentText` | The consent statement shown next to the `consent` box, as shown. A post with the box ticked records express consent to marketing email, with this exact text. |
| `tags` | Up to 10 tags added to the contact. |
| `thanksPath` | Where the visitor goes after sending: a page path. Omitted: a short thank-you page. |
| `keep` | Keep rules (section 9). |

The endpoint, cheap checks first, D1 last:

1. `Origin` (absent, `null` or the business site's own), content type (`application/x-www-form-urlencoded`, `multipart/form-data` or `application/json`), length, and the body with a hard 16 KiB cap.
2. The body parsed: at most 30 names, none repeated, names at most 64 characters, values at most 5,000 (as JSON: an object, every value a string).
3. The render token: signed, for this path, 3 seconds to 24 hours old. A filled honeypot or a post faster than 3 seconds gets the normal thank-you and nothing is recorded. A page that is no longer live is `404`.
4. The Workers Rate Limiting bindings (`FORM_CLIENT_GATE`, `FORM_GATE`), a coarse front gate keyed by HMACs under this deploy's key.
5. Fixed-window counters in D1, every key or none: per client per form 5 in 10 minutes, per client over all forms 20 an hour, posts without a client IP 30 an hour per form, per form 300 an hour and 2,000 a day, and 5,000 a day over every form of the deploy. A refused post gets `429` with `Retry-After`; the Owners get one notice per form per day when a form hits its own cap, and one per day for the deploy-wide cap.
6. The contact is found or made from `email`, `name` and `phone`, with the page's tags. Consent is recorded when the box is ticked, the contact's email is the one typed and the contact has not asked to stop: a ticked box never lifts a stop. A `form.sent` timeline entry keeps the answers, the visit and whether consent was given. The keep rules run. Then `form.sent` goes to the page's plugin only.

Refusals are plain text in the visitor's words ("This form has expired. Reload the page and try again."). A post with a bad email, or with neither an email nor a phone, gets the list of answers to fix.

## 8. The public router

| Method and path | Serves |
|-----------------|--------|
| `GET /_os/m/:fileId/:version/:name` | a file version an approved page or email uses (section 11) |
| `GET /_os/s/:token` | a signed link to a file of an approved share item, for 15 minutes, with `cache-control: no-store` (section 11; docs/kernel.md section 33) |
| `POST /_os/f/*` | a visitor's post on the published page at the rest of the path |
| `GET /_os/u/:token` | the unsubscribe page (changes nothing) |
| `POST /_os/u/:token` | an unsubscribe, also the one-click `List-Unsubscribe-Post` target |
| `GET /_os/c/:token` | a tracked link in an email: records the click and answers `302` to the link that was sent, with no referrer (docs/kernel.md section 31) |
| `GET /_os/o/:token` | the open image in an HTML email: records the open and always answers a 1x1 transparent image (docs/kernel.md section 31) |
| `POST /_os/p/:provider` | signed provider events (docs/kernel.md section 19) |
| `GET`, `POST`, `OPTIONS /_os/h/:plugin/*` | a call from outside to a plugin's inbound action (below; docs/kernel.md section 32) |
| `GET`, `OPTIONS /_os/h/_token/:plugin/*` | a one-time token for a call without a key to that plugin address (below) |
| `GET /*` | the published page at exactly this path |

`HEAD` is answered from the `GET` handler. Requests are classified on the raw URL path before any database query: a page path must be exactly a valid page path, so a different spelling (case, a trailing slash, `//`, `%`-escapes) is never mapped onto a page. Anything else is `404` with fixed plain text. An error is a fixed `500` page; the detail goes only to the Worker's log. Pages and forms need `PUBLIC_ORIGIN` to be an `https:` origin (`http:` only on localhost); without it the router serves no page and accepts no form.

**Calls from outside (issue #341).** `/_os/h/<plugin>/<rest>` reaches the one action a plugin declares in `inbound`, if it holds `inbound.receive`. It is the only route that reads `Authorization`: the public router still deletes the header from the request, and hands its value to this route alone. A call needs a key an Owner made for the plugin (`Authorization: Bearer <key>`), or, when the manifest allows it and an Owner turned it on, a browser on a listed origin (CORS for that origin only). Anything else is `401` before the plugin runs. A site behind HTTP Basic auth sends its own `Authorization` header with every request, so its calls without a key are taken as key calls and get `401`: use a key there. Every answer is JSON with `no-store` and `nosniff` and no cookie; errors carry a fixed code and no detail. Sizes, limits and idempotency are in docs/kernel.md section 32.

**Bot protection for calls without a key (issue #368).** A call from a browser without a key gets the check a page's form gets (section 7), before it is counted or the plugin runs: a token the core issued, in the field `_os_t`, and the honeypot `_os_hp` left empty. Unlike the render token, which can be posted again within its 24 hours, this token is spent by its first call, is bound to the plugin and the path after `/_os/h/<plugin>`, and lasts 2 hours; the 3-second minimum is the same. A refusal is a plain code (`token.missing`, `token.invalid`, `token.expired`, `token.too_fast`, `token.honeypot`, all `400`; `token.used`, `409`), never a fake success, because the answer is the plugin's. The kernel takes both fields out before the plugin sees the call. The built-in forms are unchanged.

A page the site's own server code renders (embedded mode) puts a token in its form:

```ts
import { env } from "cloudflare:workers";
import { inboundFormToken } from "opensignoff/worker";
const token = await inboundFormToken(env, "site-hooks", "/contact-form");
// <input type="hidden" name="_os_t" value="{token}">
// <input name="_os_hp" style="display:none" tabindex="-1" autocomplete="off">
```

A static page fetches one when the visitor first focuses the form, not on every page load (visitors who never touch the form then cost no token and no count against the token limits), from a website the plugin lists:

```js
let token;
form.addEventListener("focusin", () => {
  token = fetch("https://example.com/_os/h/_token/site-hooks/contact-form").then((r) => r.json()).then((j) => j.token);
}, { once: true });
// When the visitor sends the form:
const body = new FormData(form); // with the hidden _os_hp
body.set("_os_t", await token);
await fetch("https://example.com/_os/h/site-hooks/contact-form", { method: "POST", body });
```

The token address answers only when the plugin's calls without a key are on and the `Origin` (or, on a same-origin `GET`, which carries none, the `Referer`'s origin) is listed; it has its own limits (docs/kernel.md section 32).

## 9. The visit and keep rules

**The visit.** Every accepted post keeps the visit as it came, raw and untrusted, never read for meaning: on the timeline entry and in `form.sent` as `context`:

| Key | What it is |
|-----|------------|
| `url` | The page address as the visitor had it, every query parameter included (UTM tags, click ids, the plugin's own) |
| `referrer` | The referrer the visitor's browser sent for the page |
| `path` | The page path |
| `at` | When the post was accepted |
| `emailSend` | The send id when the visitor came from a link in a marketing email the kernel sent (the `os_s` parameter, docs/kernel.md section 11) |

Each value is cut to 2,000 characters.

**Keep rules.** `form.keep` lists up to 20 rules `{ input | param, field, keep }`: a form input or a query parameter of the page's address, written into one of the plugin's contact fields (docs/contract.md section 3). `keep: "first"` writes only when the field has no value yet (where a person first came from); `"latest"` overwrites (where they came from most recently). A value the field's type refuses is left on the timeline entry only. Anything a rule does not name stays only on the timeline entry.

**The `form.sent` event.** `{ contactId, path, answers, context, emailTyped }`, as untrusted data, to every subscriber holding `forms.read` and `crm.contacts.read` (the install card says the plugin "reads what visitors type into your forms"), and to the plugin that published the page, which needs only `gate.publish` for the posts on its own pages (issue #276). It needs `events.subscribe`. A plugin with neither scope never receives a post from another plugin's page; the kernel checks again at delivery.

**A post emails only the address typed in it** (issue #323). `emailTyped`, on the event and on the timeline entry, says whether the contact's email address is the one typed in this post. It is false for a phone-only post, and for one that matched a contact by phone whose address is another. Then the post causes no email to the contact. The post is the root of its own writes: the contact write, the timeline entry and the keep rules raise their events with a cause rooted at the post's `form.sent` (at depth 0, so the budgets are as for any write outside a chain), and so does everything handlers do about them. `GATE.send` under an item triggered by any event on that chain is refused, and a flow started by one skips its email steps (each is logged as not sent) and still runs its other steps, such as tags. An event whose root post is not recorded yet refuses too.

`get_contract` (`beforeYouBuild`) tells an AI client to ask the owner what a page is for, where visitors come from, which details they want later and what happens next, and then to design the fields, the URL parameters to keep and the names of the sources in its links.

## 10. Deploy config stays out of the repo

The business domain and an install's name are never committed.

- A local file, `deploy.local.json`, gitignored, holds `{ "appDomain": "crm.example.com", "publicDomain": "go.example.com" }` (the app host and the public host, issue #374), an optional `"siteOrigins"` and, for a separate install, an optional `"instance": "example-signoff"`. Every key is optional; `appDomain` and `publicDomain` come together or not at all.
- `instance` names the Worker, its D1 database (`<instance>-db`), its Workflows (`<instance>-<workflow>`) and its rate-limit ids together, so two installs in one account never share data. The default `opensignoff` keeps the names in `wrangler.jsonc`. A new instance needs `--new-worker`.
- `npm run deploy` writes the derived names, and with the two hosts their two custom domains and the vars `APP_HOST`, `PUBLIC_ORIGIN` and `SITE_ORIGINS`, into a temporary `wrangler.deploy.json` it deletes afterwards.
- `npm run predeploy:check` refuses `routes`, `route`, `APP_HOST`, `PUBLIC_ORIGIN` or `SITE_ORIGINS` in `wrangler.jsonc`, names other than the default instance's, a tracked or unignored `deploy.local.json`, half a host pair, the same host twice, and the old `publicOrigin` key.

docs/deploy.md has the steps.

## 11. Public images

A file of the workspace's store (docs/kernel.md section 25: uploaded by a person or imported by a plugin) is linked at `/_os/m/<id>/v<n>/<name>`, the address naming the version (issue #297). When a page or an email is sent for sign-off, the kernel finds the files it uses, pins each to its current version and sets their addresses to it, and the card shows them; the yes makes exactly those versions public on the business site, and they stay public: an email is read long after it is sent. The router serves a public file from R2 only under its own stored name, with `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; sandbox` and a one-day cache. Raster images (PNG, JPEG, GIF, WebP, AVIF) are shown inline; SVG, PDF and text files are downloads (`content-disposition: attachment`). A file version no approved page or email uses, another name, an address without a version, or another spelling is `404`. A newer version saved by an editor is not public until a new sign-off; the approved page keeps its address and bytes.

A share link (issue #350, docs/kernel.md section 33) is not a public file: `/_os/s/<token>` serves one file version of an approved share item while the token is unexpired (15 minutes), its signature holds and the approval is still active, with `cache-control: no-store`, `referrer-policy: no-referrer` and the same type rules and headers; anything else is a plain `404`. Approving a share item puts nothing under `/_os/m/`.

## 12. Verified and not verified

- Verified locally (`scripts/public-site.test.ts`, `scripts/slim-core.test.ts`, `scripts/hooks-entrypoint.test.ts`): over HTTP with the public host's name, only the public routes answer there, the shell, API and MCP are `404` even with a session and a token, the app host serves no public route, and another host serves nothing; a state-changing API request from the public origin is refused; cookies and `Authorization` are dropped and no answer sets a cookie; a page is served exactly as approved with the token added; a form post makes the contact, keeps the visit, applies keep rules and reaches the plugin; the limits and the honeypot.
- Not verified on Cloudflare: the Rate Limiting bindings, the two custom domains, `run_worker_first` keeping the shell's files off the public host, and the `Hooks` service binding. After a deploy, `https://go.example.com/_os/app/index.html` and `https://go.example.com/api/me` must be `404` (docs/deploy.md section 8).
