# Public pages and forms (issue #44)

How an approved landing page is served on the business's own domain, and how the form on it reaches the contact list. This is pillar 6 in CLAUDE.md (public pages and forms) and the base for the first-party "website and landing pages" plugin. It is a design: nothing here is built yet. New owner questions are in section 13, the build issues in section 14.

Example names used throughout: the business site is `example.com`, served by the business's own Worker; opensignoff is a separate Worker called `example-signoff` in the same Cloudflare account; the admin shell and MCP live at `app.example.com`. No real domain or Worker name is ever committed (section 10).

## 1. Owner answers this design follows

From issue #44, 2026-12-04 (CLAUDE.md section 7, "Public pages and forms design"):

1. **Service Binding.** The business site Worker forwards agreed paths to the opensignoff Worker with `env.SIGNOFF.fetch(request)`. The admin shell and MCP are on a subdomain through a Custom Domain.
2. **Plugin-written HTML** for page content, served by the kernel in a strict sandbox.
3. **Spam:** a honeypot field and a minimum time to submit. No Turnstile for now, with a hook for it later.
4. **One opensignoff Worker per business.** No multi-tenant page routing.
5. **No sign-off before a submission creates or updates the contact.** Anything sent to that person still waits for sign-off. Marketing forms capture consent (CASL).

## 2. The shape

```
visitor ──> example.com (business site Worker)
              ├── its own pages, as today
              └── /_os/* and published page paths ──> env.SIGNOFF.fetch(request)
                                                       └── opensignoff Worker, entrypoint PublicSite
                                                             ├── GET  <page path>       a published page
                                                             ├── GET  /_os/a/<assetId>   an image on a published page
                                                             └── POST /_os/f/<formId>    a form submission

owner, AI ──> app.example.com (Custom Domain on the same opensignoff Worker, default entrypoint)
                 ├── /          admin shell (static assets)
                 ├── /api/*     kernel API, signed in
                 └── /mcp       MCP server, token
```

The two ways in reach two different entrypoints of the same Worker. The business site binds to a **named entrypoint**, `PublicSite`, not to the default export. Cloudflare's Wrangler configuration lets a service binding name an `entrypoint` (a `WorkerEntrypoint` class the Worker exports); without one, the binding reaches the default export. `PublicSite.fetch` serves only the three public routes above. It has no `/api`, no `/mcp`, no shell, no test routes, whatever path the site forwards. The default entrypoint, reached through `app.example.com`, does not serve the public routes at all.

This split is the main structural guard. A mistake in the site's forwarding (for example forwarding `/api/*`) cannot reach the kernel API, because the code behind the binding has no such route.

**Not verified:** whether a request through a service binding passes through the Worker's static assets layer before reaching the code. Cloudflare documents that matching asset requests "are served before your Worker runs" for normal traffic; the docs we read do not say what happens on a binding to a named entrypoint. If they did pass through, the shell's `index.html` and scripts could appear on `example.com`. Build issue 5 tests this locally and section 12 lists the post-deploy check (`/index.html` and `/_astro/*` through the binding must be 404). If assets do answer on the binding, the fix is `assets.run_worker_first` for the binding's paths, or moving the shell's files under a prefix the site never forwards.

## 3. Which paths the site forwards

Two kinds of path:

- **`/_os/*`, always.** Form posts and page images. The prefix is reserved: no page may be published under it.
- **Published page paths, such as `/holidays-landingpage`.** The recommended way (owner question 1): the site handles the request first, and only when its own answer is `404` for a `GET` or `HEAD` does it ask opensignoff. If opensignoff also answers `404`, the site's own `404` goes back to the visitor.

Why the site goes first: the business's own pages always win. A plugin can never shadow `/login`, `/checkout` or any other real page by publishing at that path, and a new page needs no change to the site Worker. The cost is one extra binding call on the site's own 404s. Cloudflare documents that service bindings add no latency and no extra cost; the opensignoff Worker's own CPU still counts.

A site that never answers `404` (a single-page app that serves `index.html` for every path) cannot use the fallback. For that case the snippet also supports a fixed prefix the owner chooses once, for example `/p/*`, forwarded before the site runs.

**The snippet.** opensignoff publishes one small file for the site's repo (build issue 7). In outline:

1. If the path starts with `/_os/`, forward it.
2. Otherwise run the site's own handler. If the answer is `404` and the method is `GET` or `HEAD`, forward the request; if opensignoff answers anything but `404`, return that, else return the site's `404`.
3. Before forwarding, copy the request and delete `Cookie` and `Authorization`. The business site's cookies are for the business site, not for opensignoff.

The site adds one binding to its own Wrangler config: `{ "binding": "SIGNOFF", "service": "example-signoff", "entrypoint": "PublicSite" }`. Both Workers must be in the same Cloudflare account.

The kernel does not trust the snippet to strip cookies: `PublicSite` ignores `Cookie` and `Authorization` on every request, never logs them, and never answers with `Set-Cookie` (a test checks every public response). Visitors get no cookie from opensignoff, ever.

## 4. Page content: options for the sandbox

The hard part. A published page is served on `example.com`, the business's own origin. Plugin-written HTML there must not be able to:

- run script with the business origin's privileges;
- read the business site's cookies or storage;
- post anywhere but the kernel's form endpoint, in particular not to the business site's own endpoints, where the browser would attach the business's cookies;
- pull in outside resources that track visitors.

Three options.

### Option A: top-level page, allowlist sanitizer and a strict CSP

The kernel serves the page as a normal document on `example.com`. Plugin HTML passes an allowlist at publish time (section 5). Every response carries a strict Content-Security-Policy: no script, images only from the kernel's asset path, the one stylesheet by hash, `form-action` limited to `https://example.com/_os/f/`, no frames, no `<base>`.

- Good: a normal page for visitors, search engines, screen readers and phones. Simple.
- Weak: there is one real barrier against script, the sanitizer. CSP is a second barrier only in browsers that enforce it. If the sanitizer ever lets something through and the browser ignores CSP, it runs as `example.com` and can read the business site's non-HttpOnly cookies.

### Option B: a kernel wrapper page that frames the plugin HTML

The kernel serves a tiny page of its own at the path, containing `<iframe sandbox="allow-forms">` whose document holds the plugin HTML, either as `srcdoc` (an opaque origin) or from a different registrable domain. A subdomain such as `pages.example.com` is not enough: it is same-site with `example.com`, so cookies set with `Domain=example.com` reach it.

- Good: the strongest isolation. It could later let plugin pages run their own script inside the frame (a richer tier) without touching `example.com`.
- Bad: the frame cannot size itself to its content without script, so long pages scroll inside a box. Search engines do not credit framed content to the page well. A separate domain costs the business a second domain. Links out need `allow-top-navigation`, which lets the frame navigate the visitor anywhere. Worse for accessibility on phones.

### Option C (recommended): option A plus the CSP `sandbox` directive

As option A, and the CSP header also carries `sandbox allow-forms`. A document served with the `sandbox` directive gets an opaque origin even at top level: it is not `example.com` to the browser, so it cannot read `example.com` cookies or storage even if script ran, and script is off because `allow-scripts` is not granted.

- Good: two independent barriers against script (the sanitizer, and the sandbox plus `script-src 'none'`), and a third against cookie theft (opaque origin), while the visitor still gets a normal top-level page that sizes, scrolls, indexes and prints like any other.
- Cost: the form post comes from an opaque origin, so its `Origin` header is expected to be `null`. The kernel's `/api` CSRF rule (JSON body and an equal `Origin`, docs/kernel.md section 3) cannot apply anyway, because an HTML form cannot send JSON. The public form endpoint uses a signed per-render token instead (section 7). Visitors' password managers and anything else that needs a real origin do not work on these pages; a landing page needs none of that.

**Recommendation: option C.** It keeps what the visitor sees normal and makes the security not depend on any single layer.

How option C stays safe if one browser fact turns out wrong (none of them is verified yet; section 12):

| If this is wrong | What still holds |
|------------------|------------------|
| A browser ignores CSP `sandbox` at top level | No script exists in the output (sanitizer), and `script-src 'none'` |
| A browser ignores CSP entirely | No script, no `<form>` but the kernel's, no `<base>`, no frames in the output (sanitizer and kernel templates) |
| `'self'` does not match inside a sandboxed document | Nothing uses `'self'`: the kernel writes full origins and paths (`img-src https://example.com/_os/a/`), so at worst images fail to load, which the sign-off preview shows |
| The form post's `Origin` is not `null` | The endpoint does not rely on `Origin`; the token decides |
| SameSite rules attach business cookies to the post | The snippet strips `Cookie`, and the kernel ignores it anyway |

**The security boundary** is the kernel's allowlist and its own serializer (section 5), with CSP and the sandbox as the second layer. HTMLRewriter, if used, is only the tokenizer that feeds the allowlist; it is not a sanitizer (contract.md treats its lints the same way).

### What risk remains

**Content, not code.** An approved page can say anything and link anywhere. A plugin, or an AI client talked into it by text it read (risk 2), can write a convincing fake login page, a false offer, or a link to a look-alike site, and it will appear on the business's real domain. No sandbox can judge that. The only control is the human sign-off, so the sign-off card is built to make it visible (section 6): the real rendered page, the full HTML diff, every outbound link host listed, every same-site link that is not a published page flagged, and every form with the exact fields it collects. The approver is still the last line.

Smaller remaining risks:

- **Plugin CSS can mislead within its own page.** It can hide or cover text, including the kernel's consent wording. The kernel's form CSS comes last with `!important` on the consent label and checkbox, and the approver sees the rendered result, but CSS is powerful. Owner question 4 offers to drop plugin CSS.
- **Same-site links.** A link on the page to `/account/delete?yes=1` on the business site is a top-level `GET` that carries the business's cookies. A well-built site does not change state on `GET`. The card flags every same-site link that is not a published page.
- **The snippet runs in the business's code.** If the owner edits it to forward more, the named entrypoint still serves only the three public routes.

### Tie to the trusted tier (risk 4, still open)

Option C puts every plugin, first-party included, on a no-script tier for public pages. That is enough for landing pages, forms and simple sites. It is not enough for interactive pages (a booking widget, a calculator, a carousel). This design does not decide the trusted tier. It leaves two doors open: a later trusted tier could let reviewed first-party pages carry one kernel-hashed script, or option B's framed document could hold richer plugin pages in an opaque frame. Either is a separate owner decision.

## 5. The allowlist and the serializer

**Refuse, do not strip.** `PAGES.requestPublish` (section 9) returns a list of problems instead of a ticket when the HTML uses anything outside the allowlist, the way `validateBundle` does. Silent stripping would make the served page differ from what the AI meant and could hide that a plugin tried something. A refused publish never reaches the queue.

**What the plugin supplies.** A body fragment (no `<html>`, `<head>` or `<body>`), an optional title and description, and an optional stylesheet as text. The kernel writes the document around it: doctype, `<meta charset>`, viewport, title, the kernel's base CSS, the plugin's CSS, then the fragment.

**Allowed elements:** `h1` to `h6`, `p`, `br`, `hr`, `a`, `strong`, `em`, `b`, `i`, `u`, `s`, `small`, `mark`, `sub`, `sup`, `abbr`, `blockquote`, `q`, `cite`, `code`, `pre`, `ul`, `ol`, `li`, `dl`, `dt`, `dd`, `img`, `figure`, `figcaption`, `table`, `caption`, `thead`, `tbody`, `tfoot`, `tr`, `th`, `td`, `section`, `article`, `header`, `footer`, `nav`, `main`, `aside`, `div`, `span`, `details`, `summary`, `address`, `time`, and the kernel placeholder `<os-form ref="<formId>"></os-form>`.

Not allowed, among others: `script`, `style` (CSS goes in the separate field), `iframe`, `frame`, `object`, `embed`, `form`, `input`, `button`, `select`, `textarea`, `base`, `meta`, `link`, `svg`, `math`, `template`, `noscript`, `video`, `audio`, `canvas`. A plugin never writes form markup: it places `<os-form ref="signup">` and the kernel renders the form from the manifest declaration (section 7), so the fields, the target and the consent text are the kernel's.

**Allowed attributes:** `class`, `id`, `lang`, `dir`, `title`, `alt`, `width`, `height`, `colspan`, `rowspan`, `scope`, `datetime`, `open` (on `details`), `href` (on `a`), `src` (on `img`). No `style`, no `on*`, no `target`, no `srcset`, no `data-*` in v1.

- `href`: `https:` URLs, `mailto:`, `tel:`, a path on the same site, or `#fragment`. Nothing else (`javascript:`, `data:`, `http:` are refused). The kernel adds `rel="noopener noreferrer"` to external links.
- `src` on `img`: only `asset:<assetId>`, which the kernel rewrites to `/_os/a/<assetId>`. External images are refused: they would tell a third party about every visitor.
- `class` and `id`: letters, digits, `-` and `_`. The prefix `os-` is reserved for the kernel.

**CSS:** at most 50 KiB. No `@import`, no `@font-face`, no `url()` except `url(asset:<assetId>)`, no `</`, no `\` escapes, no `expression(`. Selectors may not name the `os-` prefix. The CSP allows exactly this stylesheet and the kernel's by SHA-256 hash.

**Serializer.** The kernel parses the fragment into its own small tree of allowed nodes, then writes the output itself: every text node escaped, every attribute value quoted and escaped, every element closed explicitly. The served HTML is the kernel's serialization, never the plugin's bytes. Because the output contains no raw-text element (`script`, `style` inside the body, `textarea`, `title` in the body), no comments and no foreign content (`svg`, `math`), a browser parses it the same way the kernel built it. That closes the parser-difference tricks that defeat strip-based sanitizers.

The parser: HTMLRewriter (built into workerd) as a tokenizer, feeding element, text and end-tag callbacks into the tree, or a small hand-written tokenizer if HTMLRewriter's callbacks cannot report everything the allowlist needs (for example comments and doctype inside the fragment, which must be refused). Build issue 3 decides by test.

**Limits:** fragment at most 200 KiB, at most 5,000 elements, nesting at most 64 levels.

**Images and assets.** Plugins refer to uploaded assets by id, as today (owner, 2026-12-02: "People upload, plugins refer"). Only raster images go public: `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`. SVG, PDF and text assets stay private: an SVG is a document that can carry script, and the others are not page images. An asset is public only while a live published page refers to it: `GET /_os/a/<assetId>` answers `404` otherwise, so publishing a page never exposes the other private approval assets. Served with its stored `content-type`, `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; sandbox`, and `cache-control: public, max-age=300`.

## 6. Publish and unpublish

**Publish is a sign-off ticket.** CLAUDE.md section 1: publishing waits in the approval queue. A plugin holding the new scope `pages.publish` calls `PAGES.requestPublish({ path, title, description?, html, css? })`. The kernel validates and serializes it (section 5), checks the path, and stores a ticket with the exact serialized document. Nothing is served yet. Before that, a plugin holding `pages.manage` can call `PAGES.check` with the same input to get the problems, or the serialized HTML and a signed-in preview (section 9a), without creating a ticket.

**Paths:** lowercase letters, digits, `-` and `/`, starting with `/`, at most 100 characters, no `//`, no trailing `/` except the root, not `/` itself, not under `/_os/`. One live page per path. Publishing to a path that holds another plugin's page is refused; publishing to its own path replaces the page once approved.

**Who decides.** The same rule as other scope tickets: `mayDecide` in `approvals.ts` lets Owners decide. The person who ran the action is recorded like `run_by` on a gated send (issue #52): they can read the ticket and its outcome, and it does not block them. A one-Owner business can publish its own page. When an AI client asks through `request_approval` instead, the existing `requested_by` rule applies and that user cannot approve it.

**What the approver sees (risk 3).** The card is built by the kernel from the stored ticket:

1. The full public URL (`https://example.com/holidays-landingpage`), from the deploy's `PUBLIC_ORIGIN` (section 10).
2. **The real rendered page**, at desktop and phone widths, in a frame from a session-gated kernel route (`GET /api/pages/preview/<ticketId>`). Its document is the bytes that will be served with two differences: image URLs, and the form's per-request token and UTM fields (below). That route uses the same CSP as the public page, with `sandbox` and no `allow-forms`, plus `frame-ancestors 'self'`. The preview runs on `app.example.com`, the origin that holds the session cookie, so it gets at least the public page's isolation: opaque origin, no script, no forms.

   **Preview images.** A document with an opaque origin probably does not send the `SameSite=Strict` session cookie with its image requests (not verified), so session-gated image URLs could show the approver broken images. The preview therefore does not rely on the cookie: each image URL is a capability link, `/api/pages/preview/<ticketId>/a/<assetId>?t=<hmac>`, signed for that ticket and asset and valid for 15 minutes, which serves the same bytes as the public `/_os/a/<assetId>`. The digest covers each asset's SHA-256, so the approver sees the same image the public will.
3. **The real HTML diff:** the serialized HTML and CSS against the page live at that path now, or "new page". The kernel builds this item itself; plugin-supplied diff items keep their 100,000-character cap, the page item has its own 250 KiB cap per side, well inside the 2 MB ticket row.
4. Every outbound link host, listed. Every same-site link that is not a published page, flagged.
5. Every form on the page: its fields, which contact fields they fill, the event it starts, and the consent text, word for word.
6. Every image used, shown.

`shownDigest` covers the exact served document (the serialized HTML and CSS bytes, title, path), the form declarations from the installed manifest version, and each asset id with its SHA-256. The only parts of the served page that are not covered are what the kernel adds per request inside its own form markup: the render token and the UTM fields (section 7).

**Shell changes.** The shell's node tree has no `iframe` today and its CSP is pinned by a test. Build issue 4 adds one kernel-owned node type for the preview frame: the source must be a same-origin `/api/pages/preview/` path and the `sandbox` attribute is fixed to the empty value. The pinned CSP gains an explicit `frame-src 'self'`, and the test changes with it on purpose.

**After approval** the kernel stores the page as the live version at that path (D1 table `pages`, plus `page_versions` for history), and it is served from the next request on. No edge cache is used (section 8), so there is nothing to purge.

**Unpublish is immediate,** with no sign-off: it removes something from the public, it does not publish. Owners and Marketers can unpublish from the shell's Pages view, an AI client through an MCP tool, and the plugin through `PAGES.unpublish(path)`. The page answers `404` from the next request; its images answer `404` once no live page refers to them, within the 5-minute asset cache. Each unpublish is recorded with who did it.

**Roll back** a page by publishing an earlier version from `page_versions`: that is a publish, so it is a ticket with the diff.

## 7. Forms

**Declared in the manifest, rendered by the kernel.** A plugin declares its forms under `public.forms` (section 9). A page places one with `<os-form ref="<formId>">`. The kernel renders the form: `method="post"`, `action="/_os/f/<formId>"`, one labelled input per declared field, the honeypot, the hidden render token, the hidden UTM fields, the consent checkbox if declared, and a submit button with the declared label. A form can change only through a plugin upgrade, which is a sign-off with consent for what changed.

**Request limits on `POST /_os/f/<formId>`:**

- `content-type: application/x-www-form-urlencoded` only (no multipart, no file uploads in v1), else `415`.
- Body at most 16 KiB, read with a hard cap, else `413`.
- Only declared field names plus the kernel's own (`_os_t` token, `_os_hp` honeypot, `_os_consent`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`). Any other name, or a repeated name, is `400`.
- Each value checked against its declaration: type (`text`, `email`, `tel`, `textarea`, `select`, `checkbox`), `required`, `maxLength` (at most 5,000, default 200), `options` for `select`. Email and phone are format-checked by the same code as `crm.ts`.
- The validator caps the sum of a form's `maxLength` values at 6,000 characters, so the timeline entry (its `data` is at most 16 KiB, docs/kernel.md section 5) fits even with every value wrapped as untrusted text. If the wrapped entry would still be larger (for example text full of characters that JSON escapes), the post is refused with `413` before anything is written.
- The form must be declared by an installed plugin and placed on a live page; otherwise `404`.

**The render token.** When the kernel serves a page it writes into each form a token: the form id, the page path and the time it was rendered, signed with HMAC-SHA-256. The key is derived from `VAULT_KEY` with HKDF and a fixed label (`opensignoff-form-token-v1`), so no third secret is needed and the vault key itself is never used for anything else. On submit the kernel checks the signature, that the form id matches the URL, and the age. The token proves the post came from a page the kernel rendered; it replaces the `Origin` check, which cannot work from a sandboxed page. Requests that carry an `Origin` other than `null` or the public origin are refused as well.

**Spam (owner answer 3).**

- **Honeypot.** A text field named `_os_hp`, labelled "Leave this field empty", moved off-screen by the kernel's CSS, with `tabindex="-1"` and `autocomplete="off"`. A non-empty value is answered with the normal thank-you page and nothing is stored, so a bot learns nothing.
- **Minimum time to submit.** A token younger than 3 seconds is answered the same way. Older than 24 hours is `400` with "This form has expired. Reload the page and try again."
- **Turnstile hook.** The checks run as a list (`spamChecks`), so Turnstile can be added later as one more check. It would need script on the page: the CSP would gain one kernel-hashed script and `https://challenges.cloudflare.com` in `script-src` and `frame-src`, and the sandbox would gain `allow-scripts`. Plugin HTML would still carry no script (the sanitizer is unchanged), but the second barrier against script would then be the hashes alone. That is why it waits for the owner.

**Rate limits.** In D1, like the login limit (`login_attempts`, docs/kernel.md section 2): SHA-256 keys, conditional inserts, purged by the scheduled handler. Working assumptions for the owner to change:

| Key | Limit |
|-----|-------|
| Client IP, per form | 5 in 10 minutes |
| Client IP, all forms | 20 in an hour |
| Per form | 300 in an hour, 2,000 in a day |

Over a limit: `429` with a plain page and `Retry-After`. When a form hits its hourly or daily cap, the Owners get one `notify.team` notice per form per day. The Workers rate-limit binding was considered and not used: Cloudflare documents its counts as per location and approximate, with periods of only 10 or 60 seconds.

The client IP is read from `cf-connecting-ip`. **Not verified:** that this header arrives unchanged through the binding when the snippet forwards the original request. Cloudflare documents that same-zone subrequests keep the client IP in `CF-Connecting-IP`; the docs we read do not cover service bindings. Without the header (some local setups, or if the binding drops it) only the per-form limits apply and the kernel logs once per hour that IP limits are off. A post-deploy check confirms it (section 12).

**What a submission writes (owner answer 5).** All of it is kernel code; no plugin code runs on a public request.

1. **The contact, fill only.** `upsertContact` today replaces given fields. On a public form that would let anyone change a contact's name or phone by knowing their email. So public submissions use a new kernel mode of the CRM write: match by email, then phone, as today; **fill fields that are empty, never overwrite a stored value**; add the form's tags. When the email and the phone match two different contacts, the email's contact wins and the phone is not stored on it. Values that differ from what is stored go only into the timeline entry, so the owner can see "submitted name X, stored name Y". This is a kernel rule in `crm.ts`, not a contract change.
2. **A timeline entry** on that contact: `source` the declaring plugin, `kind` `form.submitted`, `data` holding the form id, page path, every submitted value, and the UTM fields. All submitted text is untrusted (risk 2): stored and returned as `UntrustedText` and `UntrustedData` with source `form` (contract section 8), shown as text in the shell and as quoted data over MCP.
3. **A consent record** if the form declares consent and the box was ticked (below).
4. **The form's event,** `<plugin>.<event>` as declared, with the contact id, form id, page path and the submitted values (wrapped as untrusted). Workflows and subscribers start from it. The plugin itself learns about the submission through this event, not by being called.

Then a `303` to the form's declared thank-you page (a published path), or a plain kernel thank-you page.

**Budgets.** A public request never loads a plugin's Dynamic Worker, so a flood costs D1 writes and Worker CPU, not new plugin isolates. The CRM writes are chainless, so their core events count against the declaring plugin's existing write budget of 1000 a minute (docs/kernel.md section 12); the form limits above (300 an hour per form) keep a flood far below it. The form's own event counts against the plugin's emit budget of 60 a minute; over it, the submission is still saved and only the event is cut, with a line in the plugin log, as today.

**Consent (CASL, risk 5).** A form may declare `consent: { purpose: "marketing", text }`. The kernel renders an unticked checkbox with that exact text; it is never ticked in advance and never required to submit. The kernel appends the business's identity line from the workspace settings (business name and a mailing address or web address, and that the person can unsubscribe at any time), and refuses to publish a page with a consent form until those settings are filled. When the box is ticked, the kernel stores in a new D1 table `consents`: contact id, purpose, the exact text shown (and its SHA-256), the form id, the page path and version, the time, and the declaring plugin. Unticked means no record; the contact is still created. Withdrawal is a later issue. This records consent; it does not yet stop a marketing send to someone without it. That check belongs on `notify.contact` and is listed as a follow-up (section 14, issue 11). This design is not legal advice.

**Remaining risk: submissions are not proof of identity.** Anyone can type someone else's email, tick the consent box, and so create a contact, add the form's tags to an existing contact, and store a consent record in that person's name. The form cannot know who typed it. The record says so plainly (it stores "given through a public form", not "confirmed"), and a marketing send should not rely on it alone: a confirmation email (double opt-in) before the first marketing message is the usual answer, and it belongs with issue 11, behind the usual sign-off.

## 8. The public router

`PublicSite` is a separate Hono app with its own route table, mounted only in the `PublicSite` entrypoint:

| Route | Answer |
|-------|--------|
| `GET`/`HEAD` `<page path>` | The live page, or `404` |
| `GET` `/_os/a/:assetId` | A public image (section 5), or `404` |
| `POST` `/_os/f/:formId` | Section 7 |
| anything else | `404`, plain text |

- **No session, no cookies.** It never reads `Cookie` or `Authorization` and never sets a cookie. It has no access to identity routes.
- **Its own error handler.** The default Worker's `onError` returns the error's name and message; the public one returns a fixed plain `500` page and logs the detail to the kernel log only.
- **Its own route-table test,** like `API_ROUTES`: the test compares the declared table with Hono's registered routes, sends every method to every path, and checks that `/api/me`, `/mcp`, `/index.html`, `/test/*` and `/spike/*` are `404` through the entrypoint.

**Headers on a page:**

```
content-type: text/html; charset=utf-8
content-security-policy: default-src 'none'; img-src https://example.com/_os/a/; style-src 'sha256-<kernel css>' 'sha256-<plugin css>'; form-action https://example.com/_os/f/; base-uri 'none'; frame-ancestors 'none'; sandbox allow-forms
x-content-type-options: nosniff
referrer-policy: no-referrer
cross-origin-opener-policy: same-origin
permissions-policy: camera=(), microphone=(), geolocation=(), payment=()
cache-control: no-store
```

The origin in the CSP is the public origin, taken from the deploy's `PUBLIC_ORIGIN`, not from the request's `Host`. `no-store` because each page with a form carries a fresh render token, and because it makes unpublish immediate. A small business's page traffic is well within what the Worker can render per request. Edge caching of form-free pages can come later.

**One Worker per business (owner answer 4).** The `pages` table has no workspace column, and paths are global to the deploy.

## 9. Contract addition

The contract is the product's main API, so this is a deliberate minor version: every addition is optional, so existing bundles keep validating. The version number is owner question 2, because "0.2" is already named for issues #12, #14 and #22.

**Manifest:** a new optional `public` object.

```json
"public": {
  "forms": [{
    "id": "signup",
    "title": "Holiday offer sign-up",
    "submitLabel": "Send",
    "fields": [
      { "name": "name", "type": "text", "label": "Your name", "required": true, "maxLength": 100, "contactField": "name" },
      { "name": "email", "type": "email", "label": "Email", "required": true, "contactField": "email" },
      { "name": "phone", "type": "tel", "label": "Phone", "contactField": "phone" },
      { "name": "shade", "type": "select", "label": "Favourite shade", "options": ["red", "nude", "pink"] }
    ],
    "tags": ["holiday-2026"],
    "consent": { "purpose": "marketing", "text": "Send me holiday offers by email." },
    "event": "holiday.signup.submitted",
    "thanksPath": "/holidays-thanks"
  }]
}
```

Rules the validator adds: form ids unique, lowercase, at most 40 characters; field names unique, not starting with `_os_` or `utm_`; at most 20 fields; `contactField` is `name`, `email` or `phone`, each at most once; a form needs an `email` or `phone` field mapped to the contact, so every submission reaches one contact; `options` only on `select`; no `pattern` (contract section 9); `event` starts with `<name>.` and is listed in `events.emits` (so subscribers see it at install), and the existing rule that `events.emits` needs `events.emit` (`manifest.scope-missing`) stays as it is, so a form with an event needs that scope too, although the kernel is the one that emits it; `thanksPath` follows the path rules in section 6; `public.forms` needs the scope `forms.collect`.

**Pages are not files in the bundle.** Page HTML is runtime data: the plugin keeps drafts in its own SQLite and passes HTML to `PAGES.requestPublish`. So `bundle.unknown-file` does not change, and a bundle that ships `.html` files is still refused.

**Three new scopes** in `scopes.json`. Contract section 4 says a gated scope's methods return a ticket, and the per-scope test is driven by `scopes.json`, so the gated method sits alone in its own scope:

| Scope | Stub | Methods | Approval | Consent text |
|-------|------|---------|----------|--------------|
| `pages.manage` | `PAGES` | `check`, `list`, `unpublish` | no | Check draft web pages, list the pages it has published on your website, and take its own pages down at once. It cannot publish anything with this permission. |
| `pages.publish` | `PAGES` | `requestPublish` (and the `pages.manage` methods) | **yes** | Prepare web pages to be shown to the public on your website. Nothing is published until you approve it in your approval queue, where you see the page itself. Includes checking, listing and taking down its own pages. |
| `forms.collect` | none | (the kernel serves the forms listed below) | no | Collect the details listed below from visitors through forms on your published pages. Each submission adds a new contact or fills in missing details of an existing one, without asking you first. Messages to those people still wait for your approval. |

`pages.publish` implies `pages.manage` (`implies` in `scopes.json`, as the CRM write scopes imply read); a gated scope implying an ungated one keeps the existing rule that no scope implies a gated one. The consent texts promise only what the kernel itself enforces; browser behaviour that is not yet verified (section 12) is not promised there. The consent screen lists every declared form under `forms.collect` with its fields, the contact fields they fill, its consent text and its event. `pages.publish` sets `requiresApproval: true`, as the existing test requires for any publish scope. `check(input)` returns the problems, or the serialized HTML and a preview id, without creating a ticket. `requestPublish` returns an `ApprovalTicket`. `unpublish(path)` works only on the plugin's own pages.

**Types and digest:** `types.ts` gains `PagesStub`, `PublicForm`, `PublishInput` and `PublishProblem`; `types-check.ts` proves `PAGES` is absent without the scope. `contract/digest.ts` changes, so the shell and kernel must be deployed together (docs/deploy.md section 1 already enforces this).

**Upgrades:** an added or changed form (new field, changed consent text, changed contact mapping) is listed by `validateUpgrade` as `changedForms` and needs consent, like a new scope.

## 9a. The first-party pages plugin

`plugins/pages`, on the same contract as any generated plugin (CLAUDE.md section 4, "website and landing pages"). Scopes: `pages.publish` (with `pages.manage`), `forms.collect`, `events.emit`. It is the plugin an owner gets by default; a campaign plugin the AI writes can do the same with its own forms.

- **Drafts and versions** live in its own SQLite: path, title, HTML, CSS, which forms it places, and every saved version. Actions: `saveDraft`, `listDrafts`, `getDraft`, `checkDraft`, `requestPublish`, `unpublish`. Every action is an MCP tool, so the owner's AI client writes and edits drafts in plain language.
- **Signed-in preview.** `checkDraft` calls `PAGES.check`. When the draft passes, the kernel keeps the serialized page for one hour as a preview and returns its id. The preview is shown by the same sandboxed preview route as a ticket (`/api/pages/preview/p/<previewId>`, session-gated, images through capability links) to the person who ran the action or an Owner. The shell shows it from the kernel's Pages view, and over MCP the AI gets the problems or the serialized HTML. ui.json gets no new component for this in v1: the plugin's own pages list drafts in a DataTable, and the rendered view is kernel-owned. A `PagePreview` ui component is left for later.
- **Publish** is `requestPublish`, the sign-off of section 6. The card shows the diff against what is live, so an edit to a live page is reviewed as a change.
- **Roll back.** The plugin keeps every draft version and the kernel keeps every published version (`page_versions`). Rolling back publishes an earlier version, which is a ticket like any publish.
- **Forms.** It ships two declared forms: a contact form (name, email, phone, message) and a newsletter form (email, marketing consent). A different form is a plugin upgrade, with consent for the new fields.

## 10. Deploy config stays out of the repo

The business domain and the Worker name must never be committed (owner, 2026-12-02). docs/deploy.md section 4 currently says to add `routes` to `wrangler.jsonc` once a domain exists. That would commit the domain, so it changes (build issue 1):

- A local file, `deploy.local.json`, gitignored, holds `{ "appDomain": "app.example.com", "publicOrigin": "https://example.com" }` and, only for a fresh install, an optional `"workerName": "example-signoff"`.
- **Worker name.** The deployed Worker today is `opensignoff`, the generic name already in `wrangler.jsonc`, and it should keep that name. Secrets and Durable Object state belong to the Worker: deploying under another name creates a new Worker with no `VAULT_KEY` or `SETUP_TOKEN` (the deploy's secret check stops it) and with empty Durable Objects, so the approval queue, the plugin supervisors and every plugin's own database would start empty. The D1 database is found by its name and would be shared. So `workerName` is for a new install only: when it is set to anything but `opensignoff`, the deploy stops unless `--new-worker` is passed, and says why. The site binding's `service` is whatever name is deployed.
- `npm run deploy` reads it and writes the name, `routes: [{ "pattern": "<appDomain>", "custom_domain": true }]` and the var `PUBLIC_ORIGIN` into the temporary `wrangler.deploy.json` it already generates and deletes. With `appDomain` set, `workers_dev` stays false and the `--workers-dev` flag is refused.
- `npm run predeploy:check` refuses: `routes`, `route` or `PUBLIC_ORIGIN` in `wrangler.jsonc`; a `name` other than `opensignoff` in it; `deploy.local.json` tracked by git or not ignored; a `publicOrigin` that is not `https:` with no path.
- The site snippet holds only the binding name `SIGNOFF`. The service name goes in the site's own Wrangler config, in the owner's site repo, which is the owner's business.

## 11. Attribution (later, pillar 6)

Designed for, not built now:

- The kernel copies `utm_*` from the page URL into hidden fields of its own form markup, so they reach the timeline entry with the submission without any script or cookie. Later they go on the contact and the deal.
- Cookie-less page counts: `PublicSite` writes one Analytics Engine data point per page view (path, referrer host, UTM, country), never the IP. Analytics Engine is sampled and keeps three months (CLAUDE.md section 6), so exact attribution stays in D1.

## 12. Verified and not verified

Checked in the Cloudflare docs on 2026-12-04 (each page's "Last updated" date in brackets where it showed one):

- Service bindings, overview and HTTP (Nov 12, 2026): a Worker forwards a `Request` with `env.BINDING.fetch(request)`; bindings add no latency and no cost; both Workers in one account.
- Wrangler configuration, service bindings: the optional `entrypoint` names a `WorkerEntrypoint` class; without it the default export is used.
- Custom Domains (Nov 12, 2026): a Worker on a Custom Domain is the origin for that hostname; Cloudflare creates the DNS record and certificate; `routes: [{ pattern, custom_domain: true }]` in Wrangler.
- Routes (Oct 18, 2026): routes cannot be the target of a same-zone `fetch()`; not used here.
- Static assets, routing and `run_worker_first` (Nov 12, 2026): asset matches are served before the Worker runs; `run_worker_first` changes that. Nothing about bindings to named entrypoints.
- HTTP headers, "CF-Connecting-IP in Worker subrequests": same-zone subrequests reflect the client IP; cross-zone ones do not. Nothing about service bindings.
- Rate Limiting binding (and its changelog of Nov 4, 2026): per location, approximate, periods of 10 or 60 seconds.
- HTMLRewriter (Apr 23, 2026): a streaming rewriter with element, text and comment handlers.
- Workers cache between Workers: the callee's cache is used on a binding only if the callee enables caching; this design does not.

Not verified, each with where it gets checked:

1. A binding to the named entrypoint does not serve static assets (build issue 5 locally; post-deploy check: `/index.html` and `/_astro/*` through the site are `404`).
2. `cf-connecting-ip` reaches `PublicSite` through the binding (post-deploy: two submissions from two networks land in two IP rows).
3. Browser behaviour, all of it (build issue 9, in current Chrome, Firefox and Safari): a top-level document with CSP `sandbox allow-forms` has an opaque origin (`document.cookie` throws or is empty) and runs no script; its form post carries `Origin: null`; `form-action` with a path blocks a post elsewhere on the same site; the `303` after a post is not blocked by `form-action`; images from the full-origin `img-src` load inside the sandbox; the business site's `SameSite=Lax` cookies are not attached to the post. Section 4's table says what still holds if any of these fails.
4. Whether HTMLRewriter reports comments and stray doctype inside a fragment in a way the allowlist can refuse (build issue 3).
5. Whether a sandboxed preview document sends the `SameSite=Strict` session cookie with its image requests. The design assumes it does not and uses capability links (section 6), so either answer is safe; build issue 4 tests that the links work without the cookie.

## 13. New questions for the owner

1. **Where page paths live.** Recommended: any path, served only when the business site itself answers `404` (the site always wins, no list to keep in sync). The alternative is a fixed prefix such as `/p/`, forwarded before the site runs; needed only for sites that never answer `404`. The snippet supports both; which is the default?
2. **Contract version number.** "0.2" is already named for #12, #14 and #22, which wait for your word. Recommended: this addition ships alone as 0.2 and those move to 0.3, so public pages are not held up by them.
3. **Existing contacts and public forms.** Recommended: a public submission fills empty fields only and never overwrites a stored name, email or phone; differences go to the timeline. The alternative is today's upsert rule, which lets anyone who knows an email change that contact's details.
4. **Plugin CSS on public pages.** Recommended: allow one plugin stylesheet (hashed, no outside URLs, no fonts), because a landing page without styling will not look like the business. The alternative is a fixed kernel theme with a few colour settings: safer (plugin CSS cannot hide the consent text) but plain.

## 14. Build issues

Proposed; the manager creates them after the owner agrees. Sizes: S about a day, M a few days, L a week or more.

1. **Deploy config outside the repo.**
   Change: `deploy.local.json` (gitignored) for the app Custom Domain, `PUBLIC_ORIGIN` and, for a new install only, a Worker name behind `--new-worker`; `npm run deploy` writes them into `wrangler.deploy.json`; predeploy refusals from section 10; fix docs/deploy.md section 4.
   Done when: a deploy dry run with an `example.com` local file shows the route and var in the generated config and none in git; each refusal has a failing test case.
   Size: S. Depends on: nothing.

2. **Contract minor version: `public.forms`, `pages.manage`, `pages.publish`, `forms.collect`.**
   Change: manifest schema, `scopes.json` (consent texts above), `types.ts`, `types-check.ts`, validator rules and codes, `validateUpgrade` `changedForms`, digest, docs/contract.md.
   Done when: salon-walkin still validates unchanged; each new rule has a failing case; the per-scope test sees `pages.publish` gated with `requestPublish` as its only method and `pages.manage` ungated; `tsc` refuses `PAGES` without either scope and `requestPublish` with only `pages.manage`.
   Size: M. Depends on: owner question 2.

3. **Kernel page sanitizer and serializer.**
   Change: a kernel module that parses a fragment and CSS against section 5's allowlist, refuses with listed problems, and writes canonical HTML; asset rewriting.
   Done when: tests run in workerd and cover each refused element and attribute, `javascript:` in every spelling (entities, case, whitespace), comments, mismatched tags, nested-form and `noscript` parser tricks, oversized input; serializing the output again gives the same bytes.
   Size: M. Depends on: nothing.

4. **Pages store, publish tickets, unpublish, and the sign-off card.**
   Change: D1 `pages` and `page_versions`; the `PAGES` stub and its preview stub; publish ticket with the kernel-built page item and digest; `GET /api/pages/preview/:ticketId` and the one-hour draft previews of section 9a, with images through signed capability links; the shell's preview frame node, `frame-src 'self'` in the pinned CSP, the HTML diff, link hosts and form list on the card; a Pages view with Unpublish; MCP tools `list_public_pages` and `unpublish_page`.
   Done when: a plugin's publish creates a ticket and serves nothing; approving serves it; preview images load without the session cookie and a capability link for another ticket or an expired one is refused; the shell digest covers the served bytes and a changed page is refused with `approval.changed`; the preview route sends the sandbox CSP; unpublish is `404` on the next request; an Owner approves a page their own action requested.
   Size: L. Depends on: 2, 3.

5. **`PublicSite` entrypoint and public router.**
   Change: the named entrypoint, its route table, headers, error handler, public assets, cookie stripping; local test of a second Worker binding to it.
   Done when: through the binding, pages and images serve with the exact headers; `/api/me`, `/mcp`, `/index.html`, `/_astro/*`, `/test/*` are `404`; no response sets a cookie; a request with business cookies behaves the same as one without.
   Size: M. Depends on: 4.

6. **Form endpoint.**
   Change: section 7 in full: request limits, render token, honeypot, timing, D1 rate limits and purge, the fill-only CRM write, timeline entry, consent record and workspace identity settings, event, thank-you, notices on caps.
   Done when: tests cover each refusal code; a known email cannot overwrite a stored name or phone; submitted markup comes back as untrusted text over the API and MCP; the event starts a workflow; a flood stops at the per-form limit with one Owner notice; consent stores the exact text shown.
   Size: L. Depends on: 2, 5.

7. **Site forwarding snippet and setup guide.**
   Change: the one-file snippet (fallback and prefix modes, cookie stripping), a section in docs/deploy.md for the binding and the Custom Domain.
   Done when: a local two-Worker test (a stand-in site plus opensignoff) shows the site's own pages win, unknown paths fall through to published pages, `/_os/*` always reaches opensignoff, and no cookie crosses.
   Size: S. Depends on: 5.

8. **First-party pages plugin.**
   Change: `plugins/pages` as in section 9a: drafts and versions in its SQLite, actions `saveDraft`, `listDrafts`, `getDraft`, `checkDraft`, `requestPublish`, `unpublish`; a contact form and a newsletter form with consent; ui.json pages; its own tests (contract section 13).
   Done when: from a sentence over MCP, the AI drafts a page, checks it, requests publish; the Owner approves in the inbox; the page serves through the stand-in site; a submission reaches the contact and the timeline.
   Size: M. Depends on: 4, 6.

9. **Browser checks for the sandbox.**
   Change: a manual (or Playwright, if the owner allows a dev dependency) check of every browser fact in section 12 point 3 against a local or deployed page; results recorded in this file.
   Done when: each fact is marked verified or not for Chrome, Firefox and Safari, and any failure has an issue.
   Size: S. Depends on: 5, 6.

10. **Attribution (later).**
    Change: UTM on the contact and deal; Analytics Engine page counts; a StatCard source for page views.
    Done when: a submission with UTM shows it on the contact; page counts appear without any cookie or IP stored.
    Size: M. Depends on: 6.

11. **Consent check on marketing sends (later).**
    Change: `notify.contact` tickets for a marketing purpose show the contact's consent record, or a warning when there is none; a confirmation email (double opt-in) for consent given through a public form, itself a gated send; withdrawal (unsubscribe) records `withdrawn_at`.
    Done when: the approval card shows consent status, and a withdrawn contact's marketing send is refused when it is created.
    Size: M. Depends on: 6.
