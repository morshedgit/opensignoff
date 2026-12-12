# Public pages and forms (issue #44)

How an approved landing page is served on the business's own domain, and how the form on it reaches the contact list. This is pillar 6 in CLAUDE.md (public pages and forms) and the base for the first-party "website and landing pages" plugin. It is a design: nothing here is built yet. The owner's decisions on the open points are in section 13, the build issues in section 14.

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
                                                             ├── POST /_os/f/<plugin>/<formId>    a form submission
                                                             ├── GET, POST /_os/c/<token>   a sign-up confirmation (issue #157)
                                                             ├── GET, POST /_os/u/<token>   the unsubscribe link (issue #162)
                                                             └── POST /_os/p/<provider>     signed provider events (issue #162)

owner, AI ──> app.example.com (Custom Domain on the same opensignoff Worker, default entrypoint)
                 ├── /          admin shell (static assets)
                 ├── /api/*     kernel API, signed in
                 └── /mcp       MCP server, token
```

The two ways in reach two different entrypoints of the same Worker. The business site binds to a **named entrypoint**, `PublicSite`, not to the default export. Cloudflare's Wrangler configuration lets a service binding name an `entrypoint` (a `WorkerEntrypoint` class the Worker exports); without one, the binding reaches the default export. `PublicSite.fetch` serves only the three public routes above. It has no `/api`, no `/mcp`, no shell, no test routes, whatever path the site forwards. The default entrypoint, reached through `app.example.com`, does not serve the public routes at all.

This split is the main structural guard. A mistake in the site's forwarding (for example forwarding `/api/*`) cannot reach the kernel API, because the code behind the binding has no such route.

**Verified locally (#77), not yet on Cloudflare:** a request through a service binding to `PublicSite` does not pass through the Worker's static assets layer: `scripts/public-site.test.ts` shows `/`, `/index.html`, `/_headers` and every `/_astro/*` file answering `200` from the default entrypoint and the router's own `404` (its fixed text and headers) through the binding. Before #77 this was **not verified:** whether a request through a service binding passes through the Worker's static assets layer before reaching the code. Cloudflare documents that matching asset requests "are served before your Worker runs" for normal traffic; the docs we read do not say what happens on a binding to a named entrypoint. If they did pass through, the shell's `index.html` and scripts could appear on `example.com`. Build issue 5 tests this locally and section 12 lists the post-deploy check (`/index.html` and `/_astro/*` through the binding must be 404). If assets do answer on the binding, the fix is `assets.run_worker_first` for the binding's paths, or moving the shell's files under a prefix the site never forwards.

## 3. Which paths the site forwards

Two kinds of path:

- **`/_os/*`, always.** Form posts, page images, sign-up confirmation links (`/_os/c/`, issue #157), unsubscribe links (`/_os/u/`) and provider events (`/_os/p/`, issue #162). The prefix is reserved: no page may be published under it.
- **Published page paths, such as `/holidays-landingpage`.** Owner decision 1 (section 13): the site handles the request first, and only when its own answer is `404` for a `GET` or `HEAD` does it ask opensignoff. If opensignoff also answers `404`, the site's own `404` goes back to the visitor.

Why the site goes first: the business's own pages always win. A plugin can never shadow `/login`, `/checkout` or any other real page by publishing at that path, and a new page needs no change to the site Worker. The cost is one extra binding call on the site's own 404s. Cloudflare documents that service bindings add no latency and no extra cost; the opensignoff Worker's own CPU still counts.

This 404 fallback is the default. Only a site that never answers `404` (a single-page app that serves `index.html` for every path) cannot use it; for such a site the snippet has one switch, a fixed prefix chosen once (for example `/p/*`) and forwarded before the site runs.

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

- **Plugin CSS can mislead within its own page.** It can hide or cover text, the form included. The kernel's cascade layer (section 5) only stops plugin CSS from overriding the properties the kernel pins on the form's own elements. Styles on the form's ancestors (`opacity`, `clip-path`, `filter`, `transform`, a zero height with `overflow: hidden`) or an element placed over the form can still hide or cover the consent text and checkbox, and nothing in CSS can stop that. The control for this is the rendered page on the sign-off card: the approver sees what visitors will see. The owner chose to allow one plugin stylesheet knowing this (decision 4).
- **Links open in the same tab only, with one exception.** The sandbox does not grant `allow-popups`, so a normal click navigates in place. In Chromium (checked, section 12) a ctrl-click or middle-click still opens a new, working tab, and that tab has no opener (`window.opener` is null). If popups are ever allowed, `allow-popups-to-escape-sandbox` must come with them, or the outside site opens sandboxed and broken.
- **Same-site links.** A link on the page to `/account/delete?yes=1` on the business site is a top-level `GET` that carries the business's cookies. A well-built site does not change state on `GET`. The card flags every same-site link that is not a published page.
- **The snippet runs in the business's code.** If the owner edits it to forward more, the named entrypoint still serves only the three public routes.

### Tie to the trusted tier (risk 4, still open)

Option C puts every plugin, first-party included, on a no-script tier for public pages. That is enough for landing pages, forms and simple sites. It is not enough for interactive pages (a booking widget, a calculator, a carousel). This design does not decide the trusted tier. It leaves two doors open: a later trusted tier could let reviewed first-party pages carry one kernel-hashed script, or option B's framed document could hold richer plugin pages in an opaque frame. Either is a separate owner decision.

## 5. The allowlist and the serializer

**Refuse, do not strip.** `PAGES.requestPublish` (section 9) returns a list of problems instead of a ticket when the HTML uses anything outside the allowlist, the way `validateBundle` does. Silent stripping would make the served page differ from what the AI meant and could hide that a plugin tried something. A refused publish never reaches the queue.

**What the plugin supplies.** A body fragment (no `<html>`, `<head>` or `<body>`), an optional title and description, and an optional stylesheet as text. The kernel writes the document around it: doctype, `<meta charset>`, viewport, title, one kernel `<style>` element (the layer order, the kernel's form rules and base CSS, then the plugin's CSS wrapped in the last layer), then the fragment.

**Allowed elements:** `h1` to `h6`, `p`, `br`, `hr`, `a`, `strong`, `em`, `b`, `i`, `u`, `s`, `small`, `mark`, `sub`, `sup`, `abbr`, `blockquote`, `q`, `cite`, `code`, `pre`, `ul`, `ol`, `li`, `dl`, `dt`, `dd`, `img`, `figure`, `figcaption`, `table`, `caption`, `thead`, `tbody`, `tfoot`, `tr`, `th`, `td`, `section`, `article`, `header`, `footer`, `nav`, `main`, `aside`, `div`, `span`, `details`, `summary`, `address`, `time`, and the kernel placeholder `<os-form ref="<formId>"></os-form>`.

Not allowed, among others: `script`, `style` (CSS goes in the separate field), `iframe`, `frame`, `object`, `embed`, `form`, `input`, `button`, `select`, `textarea`, `base`, `meta`, `link`, `svg`, `math`, `template`, `noscript`, `video`, `audio`, `canvas`. A plugin never writes form markup: it places `<os-form ref="signup">` and the kernel renders the form from the manifest declaration (section 7), so the fields, the target and the consent text are the kernel's.

**Allowed attributes:** `class`, `id`, `lang`, `dir`, `title`, `alt`, `width`, `height`, `colspan`, `rowspan`, `scope`, `datetime`, `open` (on `details`), `href` (on `a`), `src` (on `img`). No `style`, no `on*`, no `target`, no `srcset`, no `data-*` in v1. (HTML email runs the same sanitizer in an email mode that adds inline `style`, the old email attributes and `<font color>`; docs/store.md section 6. A page never gets them.)

- `href`: classified only after parsing. The kernel resolves every `href` with the WHATWG URL parser (the `URL` class in workerd, the same algorithm browsers use) against `PUBLIC_ORIGIN` plus the page path, and decides by the **resolved** URL, never by the string: scheme `https:` (same origin or not), `mailto:` or `tel:` pass; everything else (`javascript:`, `data:`, `http:`, `blob:`, `file:`, any other) is refused. A URL with a username or password is refused. The kernel then serves the resolved URL it classified, not the plugin's spelling: same-origin links as a path, others as the full serialized URL, with `rel="noopener noreferrer"` on off-site links. So `/\evil.test/x`, a slash, tab, slash form and character-entity spellings all resolve, by the browser's own rules, to `evil.test`, and are listed on the card as off-site links to `evil.test`; `https://example.com@evil.test/` resolves to host `evil.test` with a username and is refused.
- `src` on `img`: only `asset:<assetId>`, which the kernel rewrites to `/_os/a/<assetId>`. External images are refused: they would tell a third party about every visitor.
- `class` and `id`: letters, digits, `-` and `_`. The prefix `os-` is reserved for the kernel.

**CSS:** at most 50 KiB, checked on CSS tokens, not on text. Refused: `@import`, `@font-face`, `@layer`, `@namespace`; `</`; `\` escapes; `expression(`; every function or string that can load a resource (`url()`, `image-set()`, `-webkit-image-set()`, `src()`, `image()`, `cross-fade()`, `element()`) except `url(asset:<assetId>)`, which the kernel rewrites; selectors that name the `os-` prefix or the types `form`, `input`, `label`, `button`, `select` and `textarea`, and the universal selector `*`, attribute selectors and `:has()`, which would reach the form's elements without naming them; unbalanced `{` and `}`, so a stray `}` cannot close the kernel's `@layer plugin { ... }` wrapper early. CSP would block an outside load anyway, but this first layer holds on its own.

**Cascade layers.** The kernel's `<style>` starts with `@layer os-forms, os-base, plugin;`. The kernel's form rules (the consent label and checkbox visible, the honeypot off-screen, the submit button usable) are in `os-forms` with `!important`; the base CSS is in `os-base`; the plugin's CSS is wrapped by the kernel in `@layer plugin { ... }`. An important declaration in an earlier layer beats an important declaration in a later layer, whatever the specificity, so a plugin rule cannot override a property the kernel pins with `!important` on the form's own elements: the consent label's and checkbox's `display`, `visibility`, `opacity`, `transform`, `clip-path`, `position` and size, plus the label's `color` and `font-size` (so the text cannot be made invisible against the background or too small to read), and the honeypot's off-screen position. That is all the layer gives. Normal declarations go the other way (later layers win), so any property the kernel does not pin is the plugin's to set, and styles on the form's ancestors or an overlay can still hide or cover the form (section 4). The rendered preview on the sign-off card is the control for that. The CSP allows exactly this one `<style>` by one SHA-256 hash, computed over the whole text the kernel wrote (the plugin's CSS included).

**Serializer.** The kernel parses the fragment into its own small tree of allowed nodes, then writes the output itself: every text node escaped, every attribute value quoted and escaped, every element closed explicitly. The served HTML is the kernel's serialization, never the plugin's bytes. Because the output contains no raw-text element (`script`, `style` inside the body, `textarea`, `title` in the body), no comments and no foreign content (`svg`, `math`), a browser parses it the same way the kernel built it. That closes the parser-difference tricks that defeat strip-based sanitizers.

The parser: HTMLRewriter (built into workerd) as a tokenizer, feeding element, text and end-tag callbacks into the tree, or a small hand-written tokenizer if HTMLRewriter's callbacks cannot report everything the allowlist needs (for example comments and doctype inside the fragment, which must be refused). Build issue 3 decides by test.

**Decided in build issue 3 (#75): a strict hand-written tokenizer** (`worker/kernel/page-sanitizer.ts`). In workerd, HTMLRewriter does report comments and doctypes, but a stray end tag (`</div>` with nothing open) produces no event, misnested end tags are reported under the wrong name (`<b><i>x</b></i>` gives the end of `b` twice and nothing for `</i>`), an unclosed element reports nothing, and text and attribute values arrive with character references undecoded. `scripts/page-sanitizer.test.ts` pins this. The grammar has no error recovery.

**Stricter than the lists above (decided by the manager on 2026-12-04, after the security review of PR #87).** The kernel refuses:

- **Nesting a browser would rearrange.** A non-text-level element inside `p`, `h1` to `h6`, `pre`, `summary` or a text-level element; `a` inside `a`; `<os-form>` inside `p` or `a`, or with any content; `li` outside `ul`/`ol`, `dt`/`dd` outside `dl`, `summary` outside `details`, `figcaption` outside `figure`; `tr` outside `thead`/`tbody`/`tfoot` ("wrap the rows in `<tbody>`"), cells outside `tr`, and text or other elements directly in `table`, a row group, `tr`, `ul`, `ol` or `dl`.
- **Loose markup.** `/>` except on `br`, `hr` and `img`; an end tag on those three; a bare `<` in text (write `&lt;`); attributes not separated by whitespace; a repeated attribute, or more than 16 on one element; control characters other than tab and line feed.
- **Character references the kernel does not know.** Numeric references, the Latin-1 names (`&nbsp;` to `&yuml;`) and a short list of others (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&mdash;`, `&hellip;`, `&euro;`, `&Tab;`, `&colon;`, `&sol;` and so on) are accepted, each only as exactly `&name;` with its semicolon. Anything else is refused, including a bare `&` before a letter (write `&amp;`, also in link URLs such as `?a=1&amp;b=2`): browsers know about 2,200 names and match some of them without the semicolon. A numeric reference to NUL, a C1 control, a surrogate or a value out of range is refused.
- **At-rules outside an allowlist.** Only `@media`, `@supports`, `@container` and `@keyframes` (and `@-webkit-keyframes`) are allowed, nested at most 16 deep (`css.too-deep`). Style rules hold declarations only: no nested rules. An unterminated comment, string or `url(`, unbalanced `(`, `[` or `{`, and `<!--` or `-->` are refused.
- **Compound selectors with no type, class or id.** Every compound outside a function needs one, or is exactly `:root`, because `:checked`, `:not(.x)` or `.a > :first-child` reach the form's elements like `*`.
- **Type selectors outside the page's own elements.** A type selector may name only an allowed element above, `html` or `body`. Anything else, such as `option`, `fieldset` or `legend`, can only be in the kernel's form markup. This is checked inside `:is()`, `:where()`, `:not()` and after `of` in `:nth-child()`.
- **The kernel's `os-` names.** Class, id, element and keyframes names starting with `os-`, and custom properties starting with `--os-`.
- **A long title or description.** Each is at most 200 and 500 characters, on one line.
- **A malformed form id.** A form id in `ref` matches `^[a-z][a-z0-9-]{0,39}$`, the manifest schema's pattern for form ids.
- **A non-https public origin.** `PUBLIC_ORIGIN` must be `https:`.

`os-base` starts with `*, *::before, *::after { box-sizing: border-box }`, because a plugin cannot write `*`.

**Work bounds.** Each problem's position is found from line starts computed once, and the checks stop once 50 problems are listed. `scripts/page-sanitizer.test.ts` times the worst inputs found within the size limits; each must take well under a second.

**Limits:** fragment at most 200 KiB, at most 5,000 elements, nesting at most 64 levels. Added in the security review of PR #94: at most 200 different links (`page.too-many-links`), 50 different images (`page.too-many-images`) and 10 different forms (`page.too-many-forms`) on one page, because the sign-off lists each and the kernel looks each up; and at most 250 KiB of HTML and CSS once escaped (`page.too-large`).

**Images and assets.** Plugins refer to uploaded assets by id, as today (owner, 2026-12-02: "People upload, plugins refer"). Only raster images go public: `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`. SVG, PDF and text assets stay private: an SVG is a document that can carry script, and the others are not page images. An asset is public only while a live published page refers to it, or once an approved email campaign uses it (docs/store.md section 6): `GET /_os/a/<assetId>` answers `404` otherwise, so publishing a page never exposes the other private approval assets. The router finds the image with one indexed lookup in a `live_page_assets(asset_id, path, sha256)` table, which every publish, replacement and unpublish rewrites for its path in the same D1 batch as the page change (#97), so a flood of random ids never reads the pages themselves; an image no live page uses is then looked up by key in `email_assets(asset_id, sha256, campaign_id, published_at)`. Served with its stored `content-type`, `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; sandbox`, and `cache-control: public, max-age=300`.

## 6. Publish and unpublish

**Publish is a sign-off ticket.** CLAUDE.md section 1: publishing waits in the approval queue. A plugin holding the new scope `pages.publish` calls `PAGES.requestPublish({ path, title, description?, html, css? })`. The kernel validates and serializes it (section 5), checks the path, and stores a ticket with the exact serialized document. Nothing is served yet. Before that, a plugin holding `pages.manage` can call `PAGES.check` with the same input to get the problems, or the serialized HTML and a signed-in preview (section 9a), without creating a ticket.

**Paths:** lowercase letters, digits, `-` and `/`, starting with `/`, at most 100 characters, no `//`, no trailing `/` except the root, not `/` itself, not under `/_os/`. One live page per path. Publishing to a path that holds another plugin's page is refused; publishing to its own path replaces the page once approved.

**Who decides.** The same rule as other scope tickets: `mayDecide` in `approvals.ts` lets Owners decide. The person who ran the action is recorded like `run_by` on a gated send (issue #52): they can read the ticket and its outcome, and it does not block them. A one-Owner business can publish its own page: the Owner may approve a publish their own action or AI client asked for, alone (owner decision 5). The same holds when an AI client asks through `request_approval`: the person who asked may approve it (issue #213); no MCP tool approves anything.

**What the approver sees (risk 3).** The card is built by the kernel from the stored ticket:

1. The full public URL (`https://example.com/holidays-landingpage`), from the deploy's `PUBLIC_ORIGIN` (section 10).
2. **The real rendered page**, at desktop and phone widths, in a frame from a session-gated kernel route (`GET /api/pages/preview/<ticketId>`). Its document is the bytes that will be served with two differences: image URLs, and the form's per-request token and UTM fields (below). That route uses the public page's CSP with three changes: `sandbox` without `allow-forms`, `frame-ancestors 'self'`, and `img-src` set to the preview's own image path on the app origin (`https://app.example.com/api/pages/preview/<ticketId>/a/`) instead of `/_os/a/`. The preview runs on `app.example.com`, the origin that holds the session cookie, so it gets at least the public page's isolation: opaque origin, no script, no forms.

   **Preview images.** A document with an opaque origin probably does not send the `SameSite=Strict` session cookie with its image requests (not verified), so session-gated image URLs could show the approver broken images. The preview therefore does not rely on the cookie: each image URL is a capability link, `/api/pages/preview/<ticketId>/a/<assetId>?t=<hmac>`, signed for that ticket and asset and valid for 15 minutes, which serves the same bytes as the public `/_os/a/<assetId>`. The digest covers each asset's SHA-256, so the approver sees the same image the public will.
3. **The real HTML diff:** the serialized HTML and CSS against the page live at that path now, or "new page". The kernel builds this item itself; plugin-supplied diff items keep their 100,000-character cap, the page item has its own 250 KiB cap per side, well inside the 2 MB ticket row.
4. Every link, classified by its resolved URL (section 5): every off-site host listed, each `mailto:` and `tel:` target listed, and every same-site link that is not a published page flagged.
5. Every form on the page: its fields, which contact fields they fill, the event it starts, and the consent text, word for word.
6. Every image used, shown.

`shownDigest` covers the exact served document (the serialized HTML and CSS bytes, title, path), the form declarations from the installed manifest version, and each asset id with its SHA-256. The only parts of the served page that are not covered are what the kernel adds per request inside its own form markup: the render token and the UTM fields (section 7).

**Shell changes.** The shell's node tree has no `iframe` today and its CSP is pinned by a test. Build issue 4 adds one kernel-owned node type for the preview frame: the source must be a same-origin `/api/pages/preview/` path and the `sandbox` attribute is fixed to the empty value. The pinned CSP gains an explicit `frame-src 'self'`, and the test changes with it on purpose.

**Built in issue #76** (docs/kernel.md section 14): the store, the publish check (with `thanksPath`, manager decision on #76: a page placing a form whose `thanksPath` is not a live page, and is not the page itself, is refused, and checked again on approval), the ticket and its payload, the preview routes and image links, draft previews, unpublish and the MCP tools. The kernel lists every hidden character in the payload (`hiddenCharacters`) and keeps the page bytes exact; the preview shows the exact served bytes with no form placeholder. The card itself (the frame, the diff with markers, a notice beside the frame listing each hidden character, links, forms, images), the Pages view and the identity settings screen are issue #93 (docs/shell.md sections 3 and 3b); a page with hidden characters keeps Approve, with the markers and the notice as the warning (owner answer a23, 2026-12-09: "Keep Approve, show markers and a warning (recommended)."). Issue #77 must not deploy before #93, because the card is the control for risk 3.

**After approval** the kernel stores the page as the live version at that path (D1 table `pages`, plus `page_versions` for history), and it is served from the next request on. No edge cache is used (section 8), so there is nothing to purge.

**Unpublish is immediate,** with no sign-off: it removes something from the public, it does not publish. Owners and Marketers can unpublish from the shell's Pages view, an AI client through an MCP tool, and the plugin through `PAGES.unpublish(path)` in an action an Owner or a Marketer ran: the kernel refuses the plugin's take-down when the person who ran the action is Staff, or when no person ran it (an event handler, a workflow step), with `{ ok: false, problems }` (`role.not-allowed`), and the page stays live (issue #109; owner, 2026-12-09: "Yes (recommended)."; it narrows the 2026-12-02 rule that any workspace user may run any plugin action, for this one stub). The page answers `404` from the next request; its images answer `404` once no live page refers to them, within the 5-minute asset cache. Each unpublish is recorded with who did it; a plugin's take-down is logged with the plugin and the person who ran the action.

**Roll back** a page by publishing an earlier version from `page_versions`: that is a publish, so it is a ticket with the diff.

## 7. Forms

**Declared in the manifest, rendered by the kernel.** A plugin declares its forms under `public.forms` (section 9). A page places one with `<os-form ref="<formId>">`. The kernel renders the form: `method="post"`, `action="/_os/f/<plugin>/<formId>"` (built in #78 with the plugin name in the path, so form ids may repeat across plugins; docs/kernel.md section 16), one labelled input per declared field, the honeypot, the hidden render token, the hidden UTM fields, the consent checkbox if declared, and a submit button with the declared label. A form can change only through a plugin upgrade, which is a sign-off with consent for what changed.

**Built in issue #78** (docs/kernel.md section 16): the form is rendered into the stored document at publish, so the approver sees the form visitors get; only the token and UTM fields are added per request; a form whose declaration changes after approval is served as "This form is no longer available." rather than re-rendered.

**Request limits on `POST /_os/f/<plugin>/<formId>`:**

- `content-type: application/x-www-form-urlencoded` only (no multipart, no file uploads in v1), else `415`.
- Body at most 16 KiB, read with a hard cap, else `413`.
- Only declared field names plus the kernel's own (`_os_t` token, `_os_hp` honeypot, `_os_consent`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`). Any other name, or a repeated name, is `400`.
- Each value checked against its declaration: type (`text`, `email`, `tel`, `textarea`, `select`, `checkbox`), `required`, `maxLength` (at most 5,000, default 200), `options` for `select`. Email and phone are format-checked by the same code as `crm.ts`.
- The validator caps the sum of a form's `maxLength` values at 6,000 characters, so the timeline entry (its `data` is at most 16 KiB, docs/kernel.md section 5) fits even with every value wrapped as untrusted text. If the wrapped entry would still be larger (for example text full of characters that JSON escapes), the post is refused with `413` before anything is written.
- The form must be declared by an installed plugin and placed on a live page; otherwise `404`.

**The render token.** When the kernel serves a page it writes into each form a token, `_os_t` = `v1.<page version id>.<rendered at, ms>.<thanksPath or empty>.<HMAC-SHA-256>`, the HMAC over the plugin name, the form id, the page version id, the time and the thanks path (as built in #78; docs/kernel.md section 16). The page version binds a post to the exact document, and so the consent text, the visitor saw; a token for a version that is no longer live is `404`. The key is derived from `VAULT_KEY` with HKDF and a fixed label (`opensignoff-form-token-v1`), so no third secret is needed and the vault key itself is never used for anything else. On submit the kernel checks the signature against the plugin and form id in the URL, and the age. The token shows the post came from a page the kernel rendered at some point in the last 24 hours; it replaces the `Origin` check, which cannot work from a sandboxed page. It is a spam heuristic, not proof of each post: a token can be reused until it expires, so the 3-second check stops only bots that post without waiting. The rate limits below do the real bounding. Requests that carry an `Origin` other than `null` or the public origin are refused as well.

**Spam (owner answer 3).**

- **Honeypot.** A text field named `_os_hp`, labelled "Leave this field empty", moved off-screen by a kernel rule in the `os-forms` layer (section 5, so plugin CSS cannot reveal it and make real visitors fill it), with `tabindex="-1"` and `autocomplete="off"`. A non-empty value is answered with the normal thank-you page and nothing is stored, so a bot learns nothing.
- **Minimum time to submit.** A token younger than 3 seconds is answered the same way. Older than 24 hours is `400` with "This form has expired. Reload the page and try again."
- **Turnstile hook.** The checks run as a list (`spamChecks`), so Turnstile can be added later as one more check. It would need script on the page: the CSP would gain one kernel-hashed script and `https://challenges.cloudflare.com` in `script-src` and `frame-src`, and the sandbox would gain `allow-scripts`. Plugin HTML would still carry no script (the sanitizer is unchanged), but the second barrier against script would then be the hashes alone. That is why it waits for the owner.

**Order of checks: cheap first, D1 last.** D1 is the kernel's only database, shared with sign-in, the shell and every plugin's CRM writes, so a refused post must cost as little as possible.

1. Method, `content-type` and `content-length`; the body read with a hard 16 KiB cap. No I/O.
2. Parse the body: at most 30 names, no repeated name, every value at most 5,000 characters. No I/O.
3. The render token: HMAC check (the derived key is cached per isolate) for the plugin and form id in the URL, age between 3 seconds and 24 hours. The honeypot. No I/O.
4. The Workers rate-limit binding, a coarse front gate (below). No D1.
5. D1: one read, the page version named by the token (live, placing this form, the form still declared exactly as rendered, the plugin still holding `forms.collect`), so a post for a form that is gone moves no counter; then one batch for the exact counters (below), whose guard checks again that the version is live and places the form.
6. Field values against the form's declaration, then the writes.

A post refused at steps 1 to 4 costs Worker CPU only, with no D1 query. A post refused at step 5 costs one D1 read, plus the batch when the form is still valid. A honeypot or too-fast post is answered at step 3 with the normal thank-you page, so it learns nothing and costs nothing more.

**Who counts as one client.** The client IP from `cf-connecting-ip`; an IPv6 address is keyed by its /64 prefix, because one client usually holds a whole /64 and could rotate through it. IPv4 is keyed by the full address, IPv4-mapped IPv6 as IPv4. Keys are never the address: the client part of a key is an HMAC-SHA-256 of the address, truncated to 32 hex characters, with a key derived from `VAULT_KEY` by HKDF (label `opensignoff-form-client-v1`).

**Front gate: the Workers rate-limit binding.** Cloudflare documents its counts as per location and approximate, with periods of 10 or 60 seconds. That is fine for a gate: it is cheap, it is not D1, and it stops a burst from one client before the database sees it. Working assumption: 10 posts a minute per client key, and 60 a minute per form for posts that carry an IP. The gate asks the client key first and asks the form key only when the client key passes, so a client over its own gate does not use up the form's gate. Posts without an IP have no client key, so they use their own per-form gate key (`n:<HMAC of the plugin and form>`, 10 a minute) and never the per-form key that visitors with an IP share (`f:<HMAC of the plugin and form>`); the client key is `c:<HMAC of the address>`. Rate Limiting counters are shared by every Worker in the account that uses the same `namespace_id`, and each business runs its own Worker, so every gate key is an HMAC under the deploy's own `VAULT_KEY`-derived key: one business's flood on a form named `contact` never uses up another business's gate. Two bindings (`FORM_CLIENT_GATE`, 10 a minute, and `FORM_GATE`, 60 a minute); their `namespace_id`s are account-unique integers, not secrets, and go in `wrangler.jsonc`.

**Exact limits: fixed-window counters in D1.** One row per key and window, `(key, window_start, lim, n)`, where `lim` is that key's limit. A post counts against every one of its keys, or against none: a post refused by any key increments nothing, so a client over its own limit, or a post without an IP over the no-IP limit, never moves the form's hourly or daily counter. One D1 batch (a transaction) does it in two statements:

1. `INSERT OR IGNORE` a row with `n = 0` for each of the post's keys and current windows, so every row exists.
2. One guarded `UPDATE`: `SET n = n + 1 WHERE (key, window_start) IN (<the post's keys>) AND NOT EXISTS (SELECT 1 FROM form_counters WHERE (key, window_start) IN (<the post's keys>) AND n >= lim) RETURNING key`.

The guard reads every key and the update writes every key in the same statement, so either all keys move or none do, and two posts at once cannot both take the last slot. If the update returns every key, the post is accepted; if it returns none, the post is refused, and only then does the kernel read the rows to say which limit was hit (for `Retry-After` and the Owner notice). A post costs a few row writes, never a count over many rows. The scheduled handler deletes windows that have ended. Working assumptions for the owner to change:

| Key | Limit |
|-----|-------|
| Client, per form | 5 in 10 minutes |
| Client, all forms | 20 in an hour |
| Posts with no client IP, per form | 30 in an hour |
| Per form | 300 in an hour, 2,000 in a day |

**Deploy-wide daily cap (owner answer a24, issue #101).** On top of the keys above, every post also counts against one deploy-wide key, `dd:all`, with a cap of 5,000 accepted posts per UTC day over all forms (the kernel constant `FORM_LIMITS.deployDay` in `worker/kernel/forms.ts`; no setting changes it). It is one more key in the same counter batch, so it follows the same rule: a post counts only when it passes every limit, a post refused by any limit (a per-form cap or this one) moves nothing, and the window is the UTC day, so the count starts again at midnight UTC. A post is counted at this step, before its values are checked, exactly as the per-form counters count it. Past the cap a visitor gets the same `429` refusal as at a per-form cap, with `Retry-After` up to midnight UTC, and no contact is written. The first refused post of the day sends the Owners one `notify.team` notice ("Public forms reached the daily limit"); an `INSERT OR IGNORE` marker row keyed by the day makes it one notice per UTC day, even when many posts are refused at once. Tests lower the cap through `TEST_FORM_LIMITS`, which works only with the test routes on. Turnstile stays later.

Over a limit: `429` with a plain page and `Retry-After`. When a form hits its hourly or daily cap, the Owners get one `notify.team` notice per form per day.

**When the visitor IP is missing.** **Not verified:** that `cf-connecting-ip` arrives unchanged through the binding when the snippet forwards the original request. Cloudflare documents that same-zone subrequests keep the client IP in `CF-Connecting-IP`; the docs we read do not cover service bindings. Without the header, every such post shares one "no IP" key per form with its own small limit (30 an hour, table above). So clients without an IP can use up only that bucket, never the form's whole hourly or daily cap, and visitors whose IP is present keep getting through. The kernel logs once per hour that posts arrive without an IP. A post-deploy check confirms the header (section 12).

**What a submission writes (owner answer 5).** All of it is kernel code; no plugin code runs on a public request.

1. **The contact: identifiers are never added to an existing contact.** `upsertContact` today replaces given fields. On a public form that would let anyone change a contact's details by knowing their email. Filling only empty fields is not enough either: many salon walk-ins have a phone and no email, so a stranger who types a new email with that person's phone would attach their own email to the contact, and a later `notify.contact` ticket reads the recipient from the contact (`notify.ts`, `prepareContactMessage`), so the approver would see a plausible address and the message would go to the stranger. The same holds the other way round for a newsletter contact with an email and no phone. So public submissions use a new kernel mode of the CRM write:
   - Match by email, then phone, as today.
   - **No match:** create the contact with the submitted name, email and phone.
   - **Match:** never write `email` or `phone` on it, even when the field is empty. Any submitted identifier that is not already the contact's own goes only into the timeline entry ("submitted email X"), for the owner to add by hand if it is right. `name` is filled only when the stored name is empty, never overwritten. The form's tags are added.
   - When the email and the phone match two different contacts, the email's contact is used, and the phone goes only to its timeline entry.
   - Every value that differs from what is stored is in the timeline entry, so the owner sees "submitted name X, stored name Y".

   This is a kernel rule in `crm.ts`, not a contract change.
2. **A timeline entry** on that contact: `source` the declaring plugin, `kind` `form.submitted`, `data` holding the form id, page path, every submitted value, and the UTM fields. All submitted text is untrusted (risk 2): stored and returned as `UntrustedText` and `UntrustedData` with source `form` (contract section 8), shown as text in the shell and as quoted data over MCP.
3. **A consent record** if the form declares consent and the box was ticked (below).
4. **The form's event,** `<plugin>.<event>` as declared, with the contact id, form id, page path and the submitted values (wrapped as untrusted). Workflows and subscribers start from it. The plugin itself learns about the submission through this event, not by being called.

Then a `303` to the form's declared thank-you page, or a plain kernel thank-you page. `thanksPath` must be a live page when a page placing the form is published (else the publish is refused with that problem); if it is unpublished later, the kernel thank-you page is used.

**Budgets.** A public request never loads a plugin's Dynamic Worker, so a flood costs Worker CPU and, past the front gate, D1, not new plugin isolates. A refused post costs at most one D1 batch (the order of checks above). The CRM writes are chainless, so their core events count against the declaring plugin's existing write budget of 1000 a minute (docs/kernel.md section 12); the form limits above (300 an hour per form) keep a flood far below it. The form's own event counts against the plugin's emit budget of 60 a minute; over it, the submission is still saved and only the event is cut, with a line in the plugin log, as today.

**Consent (CASL, risk 5).** A form may declare `consent: { purpose: "marketing", text }`. The kernel renders an unticked checkbox with that exact text; it is never ticked in advance and never required to submit. The kernel appends the business's identity line from the workspace settings (business name and a mailing address or web address, and that the person can unsubscribe at any time), and refuses to publish a page with a consent form until those settings are filled. When the box is ticked, the kernel stores in a new D1 table `consents`: contact id, purpose, the exact text shown (and its SHA-256), the form id, the page path and version, the time, and the declaring plugin. Unticked means no record; the contact is still created. Issue #157 (contract 0.3) adds the rest, docs/kernel.md section 17: the ticked box is also consent to marketing **email** in `contact_consents`, pending until the person confirms it (double opt-in, on unless the form declares `doubleOptIn: false`) through a confirmation email whose link is `/_os/c/<token>`; a marketing `notify.contact` without valid consent for its channel is refused when the ticket is made and again when the approved message is sent; withdrawal is recorded by the kernel only and outweighs any implied consent. The confirmation email goes through the kernel's email channel, Cloudflare Email Service (#156, docs/kernel.md section 11); without the `EMAIL` binding, or before an Owner sets the sender address, it is not sent and such consent stays pending. The unsubscribe link, the suppression list and provider events are docs/kernel.md section 19 (issue #162). This design is not legal advice.

**Remaining risk: submissions are not proof of identity.** Anyone can type someone else's email, tick the consent box, and so create a contact, add the form's tags to an existing contact, and store a consent record in that person's name. The form cannot know who typed it. The record says so plainly (it stores "given through a public form", not "confirmed"), and a marketing send should not rely on it alone: a confirmation email (double opt-in) before the first marketing message is the usual answer, and it belongs with issue 11, behind the usual sign-off.

## 8. The public router

`PublicSite` is a separate Hono app with its own route table, mounted only in the `PublicSite` entrypoint:

| Route | Answer |
|-------|--------|
| `GET`/`HEAD` `<page path>` | The live page, or `404` |
| `GET` `/_os/a/:assetId` | A public image (section 5), or `404` |
| `POST` `/_os/f/:plugin/:formId` | Section 7 |
| `GET`, `POST` `/_os/c/:token` | The double opt-in confirmation (issue #157, docs/kernel.md section 17): `GET` shows a Confirm button and changes nothing, `POST` confirms; a bad token is `404` |
| `GET`, `POST` `/_os/u/:token` | The unsubscribe link (issue #162, docs/kernel.md section 19): `GET` shows an Unsubscribe button and changes nothing, `POST` withdraws consent for that channel; a bad token gets the same pages |
| `POST` `/_os/p/:provider` | Signed events from an email or SMS provider (issue #162, docs/kernel.md section 19) |
| anything else | `404`, plain text |

- **No session, no cookies.** It never reads `Cookie` or `Authorization` and never sets a cookie. It has no access to identity routes.
- **Its own error handler.** The default Worker's `onError` returns the error's name and message; the public one returns a fixed plain `500` page and logs the detail to the kernel log only.
- **Its own route-table test,** like `API_ROUTES`: the test compares the declared table with Hono's registered routes, sends every method to every path, and checks that `/api/me`, `/mcp`, `/index.html`, `/test/*` and `/spike/*` are `404` through the entrypoint.

**Headers on a page:**

```
content-type: text/html; charset=utf-8
content-security-policy: default-src 'none'; img-src https://example.com/_os/a/; style-src 'sha256-<the page style>'; form-action https://example.com/_os/f/; base-uri 'none'; frame-ancestors 'none'; sandbox allow-forms
x-content-type-options: nosniff
referrer-policy: no-referrer
permissions-policy: camera=(), microphone=(), geolocation=(), payment=()
cache-control: no-store
```

The origin in the CSP is the public origin, taken from the deploy's `PUBLIC_ORIGIN`, not from the request's `Host`.

**No `Cross-Origin-Opener-Policy`.** The HTML Standard ("create navigation params by fetching") turns a top-level navigation into a network error when the response's sandbox flags are not empty and its COOP is anything but `unsafe-none`. With the CSP `sandbox` directive, `cross-origin-opener-policy: same-origin` would make every published page fail to load for visitors, while the sign-off preview (a frame, where COOP does not apply) still looked fine. COOP would add nothing here anyway: no script runs, popups are not allowed, and off-site links carry `noopener`. Build issue 5's test pins this exact header set, so COOP cannot come back by accident. `no-store` because each page with a form carries a fresh render token, and because it makes unpublish immediate. A small business's page traffic is well within what the Worker can render per request. Edge caching of form-free pages can come later.

**One Worker per business (owner answer 4).** The `pages` table has no workspace column, and paths are global to the deploy.

## 9. Contract addition

The contract is the product's main API, so this is a deliberate minor version: every addition is optional, so existing bundles keep validating. It is contract **0.2** (owner decision 2): pages and forms ship alone as 0.2, and issues #12, #14 and #22, which were named for 0.2, move to 0.3.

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

`pages.publish` implies `pages.manage` (`implies` in `scopes.json`, as the CRM write scopes imply read); a gated scope implying an ungated one keeps the existing rule that no scope implies a gated one. The consent texts promise only what the kernel itself enforces; browser behaviour that is not yet verified (section 12) is not promised there. The consent screen lists every declared form under `forms.collect` with its fields, the contact fields they fill, its consent text and its event. `pages.publish` sets `requiresApproval: true`, as the existing test requires for any publish scope. `check(input)` returns the problems, or the serialized HTML and a preview id, without creating a ticket. `requestPublish` returns an `ApprovalTicket`, or, for a page outside the allowlist, `{ ok: false, problems }` with no ticket, as section 5 says (decided on PR #88, issue #74; this sentence first said only "returns an `ApprovalTicket`"). `unpublish(path)` works only on the plugin's own pages, and only in an action an Owner or a Marketer ran; otherwise it returns `{ ok: false, problems }` with `role.not-allowed` and takes nothing down (issue #109).

**Types and digest:** `types.ts` gains `PagesStub`, `PublicForm`, `PublishInput` and `PublishProblem`; `types-check.ts` proves `PAGES` is absent without the scope. `contract/digest.ts` changes, so the shell and kernel must be deployed together (docs/deploy.md section 1 already enforces this).

**Upgrades:** an added or changed form (new field, changed consent text, changed contact mapping) is listed by `validateUpgrade` as `changedForms` and needs consent, like a new scope.

Removals, and what happens to live pages:

- **A form removed, or `forms.collect` dropped.** `validateUpgrade` lists the live pages that place the form as `affectedPages`, and the upgrade card warns that their forms stop working. After the upgrade, a page's `<os-form>` for a form that no longer exists renders a fixed kernel line, "This form is no longer available.", and posts to it are `404`. The page itself stays live until someone unpublishes it. Since #78 the same holds for a form the upgrade **changes**: a live page shows its form exactly as approved and is never re-rendered, so it serves that line until the page is published again, and `affectedPages` lists it.
- **`pages.publish` and `pages.manage` dropped.** Approved pages stay live: they were signed off as content, and taking them down is a separate, immediate act. The upgrade card lists them. The plugin can no longer publish, list or unpublish; Owners and Marketers still unpublish from the shell.

## 9a. The first-party pages plugin

`plugins/pages`, on the same contract as any generated plugin (CLAUDE.md section 4, "website and landing pages"). Scopes: `pages.publish` (with `pages.manage`), `forms.collect`, `events.emit`. An Owner installs it like any other plugin, through the install sign-off (owner, 2026-12-09, issue #110: "Normal install with sign-off; fix the doc (recommended)."; this sentence first said it was "the plugin an owner gets by default"). A campaign plugin the AI writes can do the same with its own forms.

- **Drafts and versions** live in its own SQLite: path, title, HTML, CSS, which forms it places, and every saved version. Actions: `saveDraft`, `listDrafts`, `getDraft`, `checkDraft`, `requestPublish`, `unpublish`. Every action is an MCP tool, so the owner's AI client writes and edits drafts in plain language.
- **Signed-in preview.** `checkDraft` calls `PAGES.check`. When the draft passes, the kernel keeps the serialized page for one hour as a preview and returns its id. The preview is shown by the same sandboxed preview route as a ticket (`/api/pages/preview/p/<previewId>`, session-gated, images through capability links) to the person who ran the action or an Owner. The kernel's Pages view lists the open draft previews to Owners and Marketers (each sees the ones they may open) with a link to that route (issue #111), and over MCP the AI gets the problems or the serialized HTML. ui.json gets no new component for this in v1: the plugin's own pages list drafts in a DataTable, and the rendered view is kernel-owned. A `PagePreview` ui component is left for later.
- **Publish** is `requestPublish`, the sign-off of section 6. The card shows the diff against what is live, so an edit to a live page is reviewed as a change.
- **Roll back.** The plugin keeps every draft version and the kernel keeps every published version (`page_versions`). Rolling back publishes an earlier version, which is a ticket like any publish.
- **Forms.** It ships two declared forms: a contact form (name, email, phone, message) and a newsletter form (email, marketing consent). A different form is a plugin upgrade, with consent for the new fields.

**Built in issue #80** (`plugins/pages`, contract 0.2, scopes exactly `pages.publish`, `forms.collect`, `events.emit`; no CRM scope, so only the kernel writes contacts from its forms):

- Drafts are keyed by path. Every save is a new row in `draft_versions` (path, version, title, description, HTML, CSS, the forms it places, who saved it); saving the same content again makes no new version. `publish_requests` records which version went to which ticket. Nothing is ever deleted, so rolling back is `requestPublish` with an earlier `version`.
- The plugin does not re-check paths or HTML: `checkDraft` and `requestPublish` pass the kernel's problems through unchanged (including `page.too-many-pending`), as `{ ok: false, problems }`. A missing draft or version is `draft.unknown` or `draft.version-unknown` in the same shape. `checkDraft` returns the serialized document, the preview id and its path, `/api/pages/preview/p/<previewId>`.
- Whether a draft is live comes from `PAGES.list()` on each read, never from the plugin's own tables, because the shell and MCP `unpublish_page` can take a page down without the plugin.
- `unpublish` refuses Staff (`role.not-allowed`), the same rule as the kernel's own unpublish, although any workspace user may run a plugin action. It is marked `destructive`. Since issue #109 the `PAGES` stub enforces the same rule for every plugin; this plugin keeps its own check and passes a kernel refusal on.
- The contact form: name (required), email, phone, message (required, at most 2,000 characters); the kernel requires an email or a phone. Tag `website-contact`, event `pages.contact_submitted`. The newsletter form: email (required) and the marketing consent "Send me the newsletter by email.", tag `newsletter`, event `pages.newsletter_signup`. Neither declares a `thanksPath`, so the kernel's thank-you page is used and a publish never depends on another page being live.
- ui.json: a Drafts page (a DataTable of drafts with a live or draft badge, and an ApprovalCard of pending publishes) and an Edit page with a form for `saveDraft`. `checkDraft`, `requestPublish` and `unpublish` have no form: they answer a refusal as a result (`{ ok: false, problems }`, the shape `PAGES.requestPublish` itself uses), and the shell's Form shows "Saved." for any answer that is not an error, so a refused publish or take-down would look done. They are run over MCP, where the AI reads the problems; Owners and Marketers take pages down from the kernel's Pages view. `checkDraft` returns the preview path, and the kernel's Pages view lists the open draft previews (issue #111).
- No default install, by decision (issue #110, owner 2026-12-09: "Normal install with sign-off; fix the doc (recommended)."): an Owner installs it like any plugin, through the install sign-off.
- Tests: `plugins/pages/tests/pages.test.ts`, with the stand-in business site wearing the real snippet (`scripts/fixtures/site-snippet-worker.ts`) bound to the kernel's `PublicSite`: over MCP the AI drafts, checks and asks to publish; the Owner approves in the inbox; the page serves through the site; contact and newsletter submissions reach the contact, the timeline and the consent records.

## 10. Deploy config stays out of the repo

The business domain and a new install's name must never be committed (owner, 2026-12-02). docs/deploy.md section 4 currently says to add `routes` to `wrangler.jsonc` once a domain exists. That would commit the domain, so it changes (build issue 1):

- A local file, `deploy.local.json`, gitignored, holds `{ "appDomain": "app.example.com", "publicOrigin": "https://example.com" }` and, only for a separate install, an optional `"instance": "example-signoff"`. Every key is optional; `appDomain` and `publicOrigin` come together or not at all, so `{ "instance": "example-signoff" }` alone is a workers.dev install (docs/deploy.md section 4).
- **Instance (issue #124, replaces `workerName`).** The deployed Worker today is `opensignoff`, the generic name already in `wrangler.jsonc`, and it keeps that name. Renaming only the Worker was not enough: the D1 database, the four Workflows and the rate-limit namespace ids are account-wide too, so a second Worker with the same config would share the first one's database and form counters and clash on Workflow names. `instance` names all of them together: Worker `<instance>`, database `<instance>-db`, Workflows `<instance>-<workflow>`, rate-limit ids from a block picked by a hash of the name. The default `opensignoff` keeps today's names exactly, so the live deploy keeps its data. Secrets and Durable Object state belong to the Worker, so a new instance starts empty; when `instance` is anything but `opensignoff`, the deploy stops unless `--new-worker` is passed, and says why. The deploy also refuses a new instance whose Workflow names belong to another Worker or whose database exists before its first deploy (read-only `wrangler` lookups). The site binding's `service` is the instance's Worker name.
- `npm run deploy` reads it and writes the derived names, and with a domain `routes: [{ "pattern": "<appDomain>", "custom_domain": true }]` and the var `PUBLIC_ORIGIN`, into the temporary `wrangler.deploy.json` it already generates and deletes. With `appDomain` set, `workers_dev` stays false and the `--workers-dev` flag is refused.
- `npm run predeploy:check` refuses: `routes`, `route` or `PUBLIC_ORIGIN` in `wrangler.jsonc`; a `name`, database name, Workflow name or rate-limit id in it other than the default instance's; `deploy.local.json` tracked by git or not ignored; a malformed `instance` or the old `workerName` key; an `appDomain` without a `publicOrigin` or the reverse; a `publicOrigin` that is not `https:` with no path. With `--account` it also runs the clash lookups.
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
- Rate Limiting binding (and its changelog of Nov 4, 2026): per location, approximate, periods of 10 or 60 seconds; used only as the front gate in section 7.
- HTMLRewriter (Apr 23, 2026): a streaming rewriter with element, text and comment handlers.
- Workers cache between Workers: the callee's cache is used on a binding only if the callee enables caching; this design does not.

**Browser spike run (#81), 2026-12-09, headless Edge 158 (Chromium), fresh profile, against a throwaway Worker.** All 8 checks of the checklist hold:

1. The throwaway Worker sent the section 8 header set plus an explicit `script-src 'none'` (redundant with `default-src 'none'`, so the result applies to production's header too). The CSP was `default-src 'none'; script-src 'none'; img-src <origin>/_os/a/; style-src 'sha256-...'; form-action <origin>/_os/f/; base-uri 'none'; frame-ancestors 'none'; sandbox allow-forms`, with `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, a `permissions-policy`, `cache-control: no-store`, and no `cross-origin-opener-policy`.
2. The origin is opaque: `document.cookie`, `localStorage` and `sessionStorage` throw `SecurityError` (sandboxed, no `allow-same-origin`), and `self.origin` is `"null"`.
3. No script ran: an inline script and an `onerror` handler were blocked.
4. An image under `/_os/a/` loaded (200).
5. The form post was sent with `Origin: null`, `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-User: ?1`, no `Referer` and no `Cookie` (the site cookie was blocked as `SchemefulSameSiteLax`), and the `303` was followed to the thank-you page.
6. The GET after the `303` does carry the business site's `SameSite=Lax` cookies, because it is a top-level navigation. The site snippet and `PublicSite` strip them (section 3).
7. `form-action` blocked a post to another path on the same site; no request was sent.
8. Links: a normal click navigates in place. Ctrl-click and middle-click open a new working tab with `window.opener` null; they do not do nothing, as this design first expected.

Also seen: the CSP blocks inline `style` attributes, which agrees with the sanitizer allowing none. Firefox and Safari are not checked (no such browser was available); #81 stays open for them.

Not verified, each with where it gets checked:

1. A binding to the named entrypoint does not serve static assets. **Verified locally in #77** (wrangler 4.170.0, workerd 1.20261129.1): through a second local Worker bound to `PublicSite`, `/`, `/index.html`, `/_headers` and each `/_astro/*` file are the router's own `404`, while the default entrypoint serves them with `200`. Still a post-deploy check: `/index.html` and `/_astro/*` through the site are `404`. Also seen locally: across the dev registry (two local Wrangler sessions) the binding collapses `//` in the path to `/` before `PublicSite` runs, so `//<page path>` serves that page; called in-process through `ctx.exports`, `//` reaches `PublicSite` and the router answers `404`. The same post-deploy check fetches `//<page path>` through the site and expects `404`.
2. `cf-connecting-ip` reaches `PublicSite` through the binding (post-deploy: two submissions from two networks land in two IP rows).
3. Browser behaviour, all of it (build issue 9, in current Chrome, Firefox and Safari): a top-level document with CSP `sandbox allow-forms` has an opaque origin (`document.cookie` throws or is empty) and runs no script; its form post carries `Origin: null`; `form-action` with a path blocks a post elsewhere on the same site; the `303` after a post is not blocked by `form-action`; images from the full-origin `img-src` load inside the sandbox; the business site's `SameSite=Lax` cookies are not attached to the post; **the page loads at top level with exactly the header set of section 8** (in particular, with no COOP); a ctrl-click on a link. **Chromium checked 2026-12-09, see below; Firefox and Safari are not checked (#81 stays open).** Section 4's table says what still holds if any of these fails.
4. ~~Whether HTMLRewriter reports comments and stray doctype inside a fragment in a way the allowlist can refuse (build issue 3).~~ Settled by #75: it reports those, but not stray or misnested end tags, so the kernel uses its own tokenizer (section 5).
5. Whether a sandboxed preview document sends the `SameSite=Strict` session cookie with its image requests. The design assumes it does not and uses capability links (section 6), so either answer is safe; build issue 4 tests that the links work without the cookie.
6. The headers that reach the visitor on the real site. The page's answer travels back through the business site's Worker, and a zone Transform Rule or the site's own header middleware could replace or drop the CSP. The sanitizer would still hold, but the second layer would be gone without anyone noticing. Post-deploy check: fetch a published page through the real site URL and compare every header with section 8, byte for byte.
7. One D1 handle per isolate. `database()` caches its migration check per database binding object (`env.DB`) per isolate, so a public request should cost only its own queries (0 extra per request; an image is one indexed lookup, #97). Not verified: that `env.DB` is the same object on every request reaching an isolate through the `PublicSite` entrypoint; if it is not, every request repeats the `_kernel_migrations` read. Post-deploy check: in D1 query insights or metrics, the count of the `SELECT name FROM _kernel_migrations` query stays flat while a burst of page and image requests goes through the site.
8. A binding reaches only `fetch` on `PublicSite`. The entrypoint defines no `scheduled` or `queue` handler, so the business site's binding cannot call either (post-deploy check: from the site Worker, `env.SIGNOFF.scheduled()` and `env.SIGNOFF.queue()` fail, and the kernel's cron still runs only from its own trigger).

## 13. Owner decisions (2026-12-04)

The owner answered the five open points on the dashboard on 2026-12-04, each as recommended. The sections above are written to these decisions.

1. **Where page paths live:** "Any path on site 404 (recommended)". A page is served at any path the business site answers with `404` (section 3); the site always wins. The fixed-prefix mode stays only as the snippet's switch for sites that never answer `404`.
2. **Contract version number:** "Yes (recommended)". Pages and forms ship alone as contract 0.2; #12, #14 and #22 move to 0.3 (section 9).
3. **Existing contacts and public forms:** "Yes (recommended)". A submission that matches an existing contact never adds or changes its email or phone, even when one is empty; a new identifier goes only to the timeline entry, for the owner to add by hand. The name is filled only when empty. A submission that matches nobody creates the contact in full (section 7).
4. **Plugin CSS on public pages:** "One plugin stylesheet (recommended)". One hashed plugin stylesheet, no outside URLs, no fonts, in a layer below the kernel's pinned form rules (section 5). Accepted with its limit: plugin CSS on the form's ancestors or an overlay can still hide or cover the form, and the control is the rendered page on the sign-off card (section 4).
5. **Who may approve a publish:** "Owner may approve alone (today's rule)". The gated-send rule applies: an Owner may approve a publish that their own action or AI client asked for (section 6).

## 14. Build issues

Proposed; the manager creates them from this list, with the owner's decisions in section 13. Sizes: S about a day, M a few days, L a week or more.

1. **Deploy config outside the repo.**
   Change: `deploy.local.json` (gitignored) for the app Custom Domain, `PUBLIC_ORIGIN` and, for a new install only, a Worker name behind `--new-worker`; `npm run deploy` writes them into `wrangler.deploy.json`; predeploy refusals from section 10; fix docs/deploy.md section 4.
   Done when: a deploy dry run with an `example.com` local file shows the route and var in the generated config and none in git; each refusal has a failing test case.
   Size: S. Depends on: nothing.

2. **Contract 0.2: `public.forms`, `pages.manage`, `pages.publish`, `forms.collect`.**
   Change: `contractVersion` `0.2` accepted by the kernel; manifest schema, `scopes.json` (consent texts above), `types.ts`, `types-check.ts`, validator rules and codes, `validateUpgrade` `changedForms`, digest, docs/contract.md.
   Done when: salon-walkin still validates unchanged; each new rule has a failing case; the per-scope test sees `pages.publish` gated with `requestPublish` as its only method and `pages.manage` ungated; `tsc` refuses `PAGES` without either scope and `requestPublish` with only `pages.manage`.
   Size: M. Depends on: nothing (owner decision 2: this is contract 0.2).

3. **Kernel page sanitizer and serializer.**
   Change: a kernel module that parses a fragment and CSS against section 5's allowlist, refuses with listed problems, and writes canonical HTML; asset rewriting.
   Done when: tests run in workerd and cover each refused element and attribute, `javascript:` in every spelling (entities, case, whitespace), comments, mismatched tags, nested-form and `noscript` parser tricks, oversized input; links are classified and served by their resolved URL, including `/\evil.test/x`, slash-tab-slash and entity spellings, each listed as an off-site link to `evil.test`, and `https://example.com@evil.test/` refused for its username; CSS refuses `image-set()`, `-webkit-image-set()` and `src()` with string URLs, `@layer`, and form-element selectors; serializing the output again gives the same bytes.
   Size: M. Depends on: nothing.

4. **Pages store, publish tickets, unpublish, and the sign-off card.**
   Change: D1 `pages` and `page_versions`; the business identity settings (name and mailing or web address) in the workspace, editable by Owners, and the publish check that refuses a page with a consent form until they are filled; the `PAGES` stub and its preview stub; publish ticket with the kernel-built page item and digest; `GET /api/pages/preview/:ticketId` and the one-hour draft previews of section 9a, with images through signed capability links; the shell's preview frame node, `frame-src 'self'` in the pinned CSP, the HTML diff, link hosts and form list on the card; a Pages view with Unpublish; MCP tools `list_public_pages` and `unpublish_page`.
   Done when (tested on the store directly; the public router is issue 5): a plugin's publish creates a ticket and stores nothing live; approving makes it the live version that the store returns for its path; unpublish removes it at once; preview images load without the session cookie and a capability link for another ticket or an expired one is refused; the shell digest covers the stored document and a changed page is refused with `approval.changed`; the preview route sends the preview CSP of section 6; a consent-form page is refused until the identity settings exist; an Owner approves a page their own action requested.
   Size: L. Depends on: 2, 3. Split on 2026-12-04: the kernel part is #76; the shell part (the preview frame node, `frame-src 'self'`, the card, the Pages view, the identity settings screen, `affectedPages` on the upgrade card) is #93.

5. **`PublicSite` entrypoint and public router.**
   Change: the named entrypoint, its route table, headers, error handler, public assets, cookie stripping; local test of a second Worker binding to it.
   Done when: through the binding, an approved page and its images serve, and the test pins the exact header set of section 8 (no COOP, nothing added or missing); an unpublished page is `404` on the next request; `/api/me`, `/mcp`, `/index.html`, `/_astro/*`, `/test/*` are `404`; no response sets a cookie; a request with business cookies behaves the same as one without.
   Size: M. Depends on: 4.

6. **Form endpoint.**
   Change: the kernel's form markup and its `os-forms` rules (section 5, with `color` and `font-size` pinned on the consent label); section 7 in full: the order of checks, request limits, render token, honeypot, timing, the rate-limit binding as front gate, fixed-window D1 counters and their purge, IPv6 keyed by /64, the no-IP bucket, the public CRM write rule, timeline entry, consent record (using issue 4's identity settings), event, thank-you, notices on caps.
   Done when: tests cover each refusal code; posts refused at the token, honeypot and timing steps make no D1 query; a known email cannot overwrite a stored name; a submission matching a contact by phone never adds its email, and one matching by email never adds its phone, both landing in the timeline entry instead; posts without an IP cannot use up the form's hourly cap; a client over its own limit does not move the form's counters (a refused post increments no key); the counter edge cases are pinned: one key at its limit minus one and another at its limit, then neither moves; every key at its limit minus one, then all move; the kernel's form rules keep the consent label's `color` and `font-size` against a plugin rule that sets them; submitted markup comes back as untrusted text over the API and MCP; the event starts a workflow; a flood stops at the per-form limit with one Owner notice; consent stores the exact text shown.
   Size: L. Depends on: 2, 4, 5.

7. **Site forwarding snippet and setup guide.**
   Change: the one-file snippet (fallback and prefix modes, cookie stripping), a section in docs/deploy.md for the binding and the Custom Domain.
   Done when: a local two-Worker test (a stand-in site plus opensignoff) shows the site's own pages win, unknown paths fall through to published pages, `/_os/*` always reaches opensignoff, and no cookie crosses.
   Size: S. Depends on: 5.

8. **First-party pages plugin.**
   Change: `plugins/pages` as in section 9a: drafts and versions in its SQLite, actions `saveDraft`, `listDrafts`, `getDraft`, `checkDraft`, `requestPublish`, `unpublish`; a contact form and a newsletter form with consent; ui.json pages; its own tests (contract section 13).
   Done when: from a sentence over MCP, the AI drafts a page, checks it, requests publish; the Owner approves in the inbox; the page serves through the stand-in site; a submission reaches the contact and the timeline.
   Size: M. Depends on: 4, 6, 12.

9. **Browser spike for the sandbox, early.**
   Change: before issues 3 and 4, a half-day spike: a throwaway local Worker serves one hand-written page and one form endpoint with exactly the headers of section 8, and someone checks every browser fact in section 12 point 3 by hand (or with Playwright, if the owner allows a dev dependency). Results recorded in this file. The same checks run again on the real pages once issues 5 and 6 are merged.
   Done when: each fact is marked verified or not for Chrome, Firefox and Safari, including "the page loads at top level with this header set", and any failure has an issue or a change to this design.
   Size: S. Depends on: nothing; do it first.

10. **Attribution (later).**
    Change: UTM on the contact and deal; Analytics Engine page counts; a StatCard source for page views.
    Done when: a submission with UTM shows it on the contact; page counts appear without any cookie or IP stored.
    Size: M. Depends on: 6.

11. **Consent check on marketing sends.** Built in issue #157 (contract 0.3; docs/kernel.md section 17), with the unsubscribe link, the suppression list and provider events in #162 (docs/kernel.md section 19) and the confirmation email sent through the email channel of #156; the confirmation is a kernel message, not a gated send, because the person asked for it.
    Change: `notify.contact` tickets for a marketing purpose show the contact's consent record, or a warning when there is none; a confirmation email (double opt-in) for consent given through a public form, itself a gated send; withdrawal (unsubscribe) records `withdrawn_at`.
    Done when: the approval card shows consent status, and a withdrawn contact's marketing send is refused when it is created.
    Size: M. Depends on: 6.

12. **Consent screens for forms at install and upgrade.**
    Change: the shell's install card lists each declared form under `forms.collect` (fields, the contact fields they fill, consent text, event); the upgrade card shows `changedForms` and `affectedPages` (section 9); MCP `get_approval` returns the same.
    Done when: shell tests render both cards from a bundle with forms, a changed consent text shows as a change needing consent, and a removed form lists the live pages it breaks.
    Size: S. Depends on: 2.
