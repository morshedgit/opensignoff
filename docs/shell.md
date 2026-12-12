# Admin shell (issue #6)

The admin shell is the owner's web UI. It renders each installed plugin's `ui.json` with the core components (Form, DataTable, Kanban, StatCard, ApprovalCard) and holds the approval inbox.

| Path | What it is |
|------|------------|
| `astro.config.mjs` | Astro config: static output to `dist/`, no adapter, no Vite plugins |
| `src/pages/index.astro` | The one static page. It holds the frame and loads `src/shell/app.ts`. |
| `src/shell/` | The shell, in plain TypeScript with no framework |
| `src/styles/shell.css` | All styles. Plugins ship no CSS. The "Studio" design (issues #207 and #210): system fonts only, light and dark from the system setting, a menu column beside the page and a slide-in menu on a phone, and a drawn mark beside the words of each state badge and each ok or error notice, so a state never rests on colour alone. |
| `src/styles/icons/` | The menu's icons, one small SVG file each. The stylesheet paints them as masks on empty `span`s, so they are the shell's own files (`img-src 'self'`) and the node tree still has no `svg` element. |
| `public/_headers` | Security headers for the static files, including the Content-Security-Policy |
| `tsconfig.shell.json` | Type-checks `src/` with the DOM library (kept apart from the Worker's `tsconfig.json`) |
| `scripts/build-shell.ts` | `npm run build`: runs Astro's build with telemetry off |
| `scripts/fixtures/fake-kernel.ts` | Test fixture that answers the kernel API below. Not the kernel. |
| `scripts/fixtures/serve-fake-kernel.ts` | `npm run shell:fake`: serves `dist/` and the fixture API on `http://127.0.0.1:8790/` for a look in a browser. Run by hand it takes a port and then a role: `node scripts/fixtures/serve-fake-kernel.ts 8790 marketer` (or `staff`) signs the fixture's one user in with that role (issue #218) |
| `scripts/shell.test.ts` | Tests (part of `npm test`) |
| `src/shell/account.ts` | Sign-in, setup, invites, the team page and MCP tokens (issue #29) |
| `src/shell/clipboard.ts` | Copying a shown value from a click, and selecting it instead when the browser refuses (issue #214, section 3a) |
| `src/shell/nav.ts`, `areas.ts`, `menu.ts`, `soon-view.ts` | The menu (issue #210): what it lists, the business areas and their screens that do not exist yet, what the menu does in the browser, and the page such a screen shows. See "Menu" below. |
| `scripts/first-run.test.ts` | The first-run flow through the shell against the real kernel (issue #29) |

## 1. Build and serving

`npm run build` writes the shell to `dist/`. `wrangler.jsonc` serves `dist/` through `"assets": { "directory": "./dist" }`. A request for a file in `dist/` is answered from the assets; any other path (`/spike/*` today, `/api/*` later) reaches the Worker as before. The Worker code is unchanged.

`npm test` and `npm run dev` build the shell first, because Wrangler needs `dist/` to exist once `assets` is configured.

Plugins are installed at run time, so their pages cannot be prerendered. The shell is one page with hash routes, rendered in the browser:

| Route | Shows |
|-------|-------|
| `#/` | Home, a page of cards (issue #154, contract 0.4): approvals waiting (the number, then up to five of them by the kernel's own one-line headline and when each was asked, each a link to the inbox; nothing is decided on Home), messages sent today against the daily limit, approved sends that failed, then the cards plugins declared (a `StatCard` with `home: true`), each in the dashed "Written by the plugin" frame. Each card loads on its own. |
| `#/plugins` | Installed plugins. Owners also get "Uninstall..." on each (asks for a `kernel.uninstall` sign-off, with a box to delete its data when approved) and the data of uninstalled plugins, with when it is deleted and "Delete now" behind a confirm step (issue #166, section 4 "Uninstall") |
| `#/plugins/<name>/<page>` | A page from the plugin's `ui.json` (the first page when `<page>` is empty) |
| `#/approvals` | Approvals waiting for a decision |
| `#/approvals/all` | Every approval the user may decide |
| `#/approvals/requested` | Requested by you: what the user asked for and the sends their actions queued, read only (issue #52) |
| `#/pages` | Live public pages, with Unpublish for Owners and Marketers (issue #93, section 3b) |
| `#/segments` | Segments: each with its rule in words and a Count button (the count, and with a consent clause how many can get marketing and why the others cannot, plus a short sample); Owners and Marketers build one clause at a time with the kernel's own checks, count the draft, save and delete (issue #158, `src/shell/segments-view.ts`, docs/kernel.md section 24) |
| `#/contacts` | Contacts and a search, with a read-only "Details from plugins" column (the contact fields installed plugins keep, each naming its plugin, as text; contract 0.4, docs/kernel.md section 22); Owners delete one on request after a confirm step and see past deletions with each plugin's confirmation (issue #163, `src/shell/contacts-view.ts`, docs/kernel.md section 20). Every role adds a contact with "Add a contact", and a contact's name opens its page; an Owner also gets a link to the suppression list (issue #218, section 3c) |
| `#/contacts/<id>` | One contact (issue #218, `src/shell/contact-view.ts`, section 3c): its details with Edit, and for email and for text messages the consent state, who recorded it, how and when, whether the address is on the suppression list and why, and the buttons to record what the person said |
| `#/contacts/suppressions` | The suppression list (Owner only, issue #218, `src/shell/suppressions-view.ts`, section 3c): the addresses a provider reported, each with the reason, the date, its contact and Remove after a confirm step |
| `#/settings/business` | The business name and address shown under consent forms, and the email sender (issue #214, section 3b): Owners edit, others read (issue #93) |
| `#/settings/sending` | Sending limits: messages per day, waiting send requests per plugin, recipients per campaign; Owners edit and see every change, others read (issue #164, docs/kernel.md section 18) |
| `#/automations/<plugin>` | A plugin's automations (Owner or Marketer, issue #167, `src/shell/automations-view.ts`, docs/kernel.md section 23): each one's title, trigger and message count, whether an approval turned it on (cap, end date, messages sent today), a form to ask for it to be turned on (daily cap, end date) and Pause, Resume and Stop. Linked from each plugin on the home screen. The approval card (`kind: "automation"`) shows the trigger, every step with its timing, every message in full, the cap and the end date, and withholds Approve when the plugin was updated and the automation changed since it was asked for. A message card whose automation did not cover it says why. |
| `#/campaigns` | Campaigns (Owner or Marketer, issue #160, `src/shell/campaigns-view.ts`, docs/kernel.md section 26): a form to write one message (name, saved segment, channel, subject for email, body with only the kernel's blanks, an open-tracking switch for email, off by default) and ask for sign-off; every campaign with its state, its progress (sent, skipped, failed, may have been sent, not sent, to go), when it waits for the daily limit, and Stop while it sends. Linked in the sidebar for Owners and Marketers. The approval card (`kind: "campaign"`) shows the message as written, the message rendered for the first three frozen recipients (Approve only when each is exactly the template rendered from its values), the footer, the segment's rule in words, the frozen count, every exclusion by reason, the per-campaign limit, how many days the daily limit spreads it over, the pixel switch, whether a channel is connected, and a link to the full list. From issue #214, when the kernel says some recipients' consent was recorded through an MCP client (`consentThroughMcp`), the card has a row "Consent recorded through an MCP client": how many of the list's contacts, that nobody typed those records in the app and opensignoff cannot check what the contacts said, and a line per workspace user the client acted for with their number (the name is shown as text; a user who is gone is "(a user who is no longer in the workspace)"). A list the shell cannot read (not a list, an empty one, a wrong name or number) gives "Who recorded consent through an MCP client could not be read, so this cannot be approved." and no Approve. |
| `#/campaigns/<id>` | One campaign: its message, progress, Stop, and its frozen recipients (name, address, outcome and reason, when), 100 at a time with Show more. |
| `#/sales/pipeline`, `#/sales/deals`, `#/ads/<campaigns, audiences, creatives, spend>`, `#/analytics/<overview, attribution, traffic, reports>`, `#/seo/<pages, ai-visibility, listings, reviews, technical>` | A screen that does not exist yet (issue #210, `src/shell/areas.ts`, `src/shell/soon-view.ts`): fixed text from the shell that says what will live there and that it arrives as a plugin, with "How it arrives" folded under a button and links to the area's other screens. No API call, nothing a plugin wrote. Any other `#/<area>/<name>` is "Page not found". |
| `#/team` | Workspace users and invites (Owner only, section 3a) |
| `#/tokens` | MCP tokens (Owner only, section 3a) |
| `#/sign-in` | Sign in |
| `#/setup` | Create the first Owner with the setup token |
| `#/invite` | An invited user pastes the invite code and sets a password |

Every route except the last three needs a session (section 3a).

**Menu (issues #154 and #210).** A signed-in page is a frame (`routes.ts`): the menu (`src/shell/nav.ts`), and beside it the page. Any other page (sign in, setup, an invite, the kernel not answering) has a plain header with the word opensignoff and a centred column; `Shell.render` adds it.

- **Header:** the business name from `GET /api/settings/business` over the word opensignoff, or opensignoff alone when no name is set or it cannot be read. It links to Home.
- **Top:** Home and Approvals. Approvals carries the number of waiting approvals (`GET /api/approvals?state=pending`, read with every render; no number when it is zero or cannot be read).
- **Business areas** (`src/shell/areas.ts`), each a section that folds, one open at a time: Marketing (Campaigns and Automations for Owners and Marketers like their views, Segments, Pages), Sales (Pipeline, Deals, Contacts), Ads (Ad campaigns, Audiences, Creatives, Spend), Analytics (Overview, Attribution, Traffic, Reports), SEO and GEO (Pages and keywords, AI visibility, Listings, Reviews, Technical). An entry tagged "soon" is a screen that does not exist yet (see the routes table).
- **Plugin pages:** a page an installed plugin put in a group (`group` on a page in `ui.json`, contract 0.4) is listed inside the area of the same name for `marketing`, `sales` and `analytics`. The groups `workflows` (shown as Workflows, not "Automations", which is the kernel section) and `library` have no area and are sections of their own, shown only while a plugin fills them. A page's title and the plugin's name are plugin text: shown as text, the entry tagged `plugin: <name>`. The shell reads each plugin's `ui.json` for this (checked again with `checkUi`; an unreadable or invalid one adds nothing) and keeps the result, with the business name, 15 seconds, reading it again on Home, Plugins and the business settings page. There are no `ui.json` groups for Ads or SEO and GEO yet.
- **Platform:** Plugins, and Settings for Owners and Marketers. Settings opens the first settings page the person may open; the four settings pages (`#/settings/business`, `#/settings/sending`, `#/team`, `#/tokens`) keep their routes and roles and show tabs to each other (`#settings-tabs`).
- **Foot:** who is signed in, and Sign out (`#session`, `#sign-out`).
- **The open page** is marked with `aria-current="page"` and its section is open. One campaign is marked under Campaigns and a plugin's automations under Automations. The page of a business area shows the area's name above its heading.

**Folding and the phone menu (`src/shell/menu.ts`).** Up to 800 px wide the menu is off screen. A top bar shows a menu button, the open page's name over the business name, and a link to Approvals with the waiting number. The button (`#menu-button`, `aria-expanded`, `aria-controls`) slides the menu in over the page; focus moves into the menu and the page behind it is `inert`. Escape, the dimmed area (a button, `#menu-scrim`) and choosing a link close it; Escape and the dimmed area give focus back to the button. Each section heading is a button with `aria-expanded` that shows or hides its list. Folding and opening change the page in place and never render it again, so nothing a person is typing is lost; which section is open is kept for the next render.

**Tables.** `routes.ts` puts every table of a signed-in page in a frame of its own (`.table-card`) that scrolls sideways, so a wide table never makes the page wider than a phone. A cell wraps between words only (issue #221): a name, an email address or a phone number stays whole, and the table scrolls in its frame when it is wider than the screen. By its own content a cell is at most about 32 characters wide (`max-width: calc(32ch + 2 * var(--pad))`), and only a word longer than that is broken (`overflow-wrap: break-word`). A badge never wraps, so a cell that holds one has no cap. A date in a table is a `time` element (`timeNode` in `common.ts`, also for a `date` or `datetime` column of a plugin's DataTable), which the stylesheet keeps on one line. The cap was checked in Edge; where a browser ignores `max-width` on a table cell, a very long word makes its column wider and the table still scrolls in its frame.

**Page headings.** An `h1` breaks a word that is longer than the line (`overflow-wrap: anywhere`, issue #218). A heading can carry typed text, such as a contact's name from a public form or a campaign's name, and a name of 200 characters without a space no longer makes the page wider than the screen.

Hash routes need no server fallback, so the Worker does not need `not_found_handling`.

## 2. How the shell renders

- **Plain TypeScript, no framework.** Renderers return a small node tree (`src/shell/vdom.ts`). `src/shell/dom.ts` turns it into DOM with `createElement`, `createTextNode`, `setAttribute`, `appendChild` and `addEventListener`. There is no way to put an HTML string into the tree, so every plugin-supplied string (labels, row values, approval content, error text) becomes a text node. A test scans `src/` for HTML-parsing sinks (`innerHTML` and the like) and another scans the built JavaScript.
- **Fixed tags and attributes.** The node tree only accepts a fixed list of tags (no `script`, `style`, `iframe`, `object`, `svg`) and attributes (no `on*` handlers, no `style`). `href` and `src` are set only for `http:` and `https:` URLs, same-origin paths and `#/` routes. A `javascript:` link from a plugin is shown as text.
- **One kernel-owned frame (issue #93).** The page sign-off's preview is the only frame, and only `previewFrame` in `vdom.ts` makes one: the source must be `/api/pages/preview/<id>` (same origin, one path segment of letters, digits, `_` and `-`) and `sandbox` is fixed to the empty value. `dom.ts` checks both again, sets `sandbox` before `src`, keeps only `title`, `class`, `referrerpolicy` and `loading`, and turns any other frame node into a text note. `h("iframe")` still throws.
- **Validated before render.** `src/shell/ui.ts` checks `ui.json` with the contract's own interpreter (`contract/v0/jsonschema.ts`) and `contract/v0/ui.schema.json`. The envelope (`contractVersion`, `pages`) must pass or nothing is rendered. Each component is then checked against its own `$defs` entry: an unknown component type or a component that breaks its schema shows an error box naming the problem as text, and the rest of the page still renders.
- **Content-Security-Policy.** `public/_headers` sets `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'self'; frame-ancestors 'none'` and more (`frame-src 'self'` since issue #93, for the preview frame; the pinned test changed with it). The build has no inline scripts or styles (Astro `inlineStylesheets: "never"`, Vite `assetsInlineLimit: 0`), and a test checks that.

Components:

| Component | Calls | Shows |
|-----------|-------|-------|
| `Form` | The command `action` with the field values | One input per field. Numbers become numbers, checkboxes booleans, empty optional fields are left out. Required fields and select options are checked before sending; the kernel checks the `inputSchema` again. On success the page reloads its data and shows "Saved." An action that answers `{ ok: false, problems }` (the shape of `PublishRefused`) is a refusal, not a success: the form shows each problem's `message` as text in the same error notice and keeps the typed values (issue #108). On failure the kernel's message and issues are shown and the typed values are kept. |
| `DataTable` | The query `source` with `{}` | `rows` as a table, `pageSize` rows per page (paging is done in the shell) |
| `Kanban` | The query `source` with `{}`; `move` with `{ id, to }` | One lane per `lanes` entry, rows grouped by `groupBy`. Each card has a "Move to" control instead of drag and drop. `id` is the row's own `id` value, sent back unchanged. Rows whose value matches no lane are listed under "Not in a lane". |
| `StatCard` | The query `source` with `{}` | `field` of the result, with `format` |
| `ApprovalCard` | `GET /api/approvals?plugin=<name>&state=<status>` | The approvals the plugin caused through a scope (`scope` not null), with their state and a link to the inbox. The kernel's own install and update items for the plugin are not listed there. |

Dates without a time (`2026-12-02`) are shown in UTC so they keep their day. Values that arrive as contract wrappers (`{ kind: "untrusted_text", text }`) are shown by their text.

## 3. Approval inbox

Each item shows what will actually happen if it is approved (CLAUDE.md risk 3), never a summary written by the AI or the plugin:

| Payload | The inbox shows |
|---------|-----------------|
| `contact_message` (`notify.contact`) | Channel, recipient name and phone or email, the subject, the exact message body, and (contract 0.3, issues #157 and #161) the purpose: marketing with the consent it relies on (express or implied, who recorded it, when, and an implied consent's expiry; from issue #214 "recorded by <name> through an MCP client" when the user's AI client recorded it), or transactional with the class title and description the Owner approved at install; for an email, a line saying opensignoff adds the business footer and, for marketing, the unsubscribe link; and (contract 0.4, issue #159) for a message written from a template, the template and a table of each placeholder, the value put in (as text) and where it came from |
| `http_send` (`http.write`) | Method, URL, headers and body exactly as the gateway will send them; the name of the connected key the kernel adds; and the plugin's `purpose`, labelled as written by the plugin and shown next to the request, not in place of it |
| `request` (`approvals.request`) | Each item: text in full, links (only http(s) URLs are clickable), before and after as a line diff, and assets as images (or a link for other file types) |
| `plugin_install` | Every permission with its consent text, websites, keys, subscribed events, workflow steps, each declared public form (fields, contact fields filled, consent text, event), and every file in full |
| `plugin_upgrade` | New and removed permissions with consent text, new websites and keys with the header each key is sent in (a placeholder, never the key), keys now sent to a new website or in a new header or form, newly subscribed events, new or changed public forms, removed forms with the live pages that place them (`affectedPages`), workflow steps, and a line diff of every changed file |
| `page_publish` (`pages.publish`, issue #93) | The full public address; the page itself at desktop (1280 px) and phone (390 px) widths in sandboxed frames of `/api/pages/preview/<id>`, the exact served bytes with only image addresses changed; a notice beside the frames listing each hidden character (field, line, column, marker, then "and N more" from `hiddenCharacterCount`); the title, description, HTML and CSS as line diffs against the page live at that path (or "new page"), and the whole served document in a fold; every link sorted by the kernel (off-site hosts with every off-site link, mailto and tel targets, same-site links that are not published pages flagged, links to published pages); every form with its fields, contact fields, consent text and event (ids only for a viewer who is not an Owner), and the business name and address added under consent forms; every image from `/api/assets/<id>` with its type and SHA-256. Forms are listed on the card; the preview shows no placeholder. The card is `src/shell/page-signoff.ts` |

For installs and updates the shell computes everything from the two bundles itself, with `validateBundle` and `validateUpgrade` from `contract/v0/validate.ts`. Consent text comes from the shell's own copy of `contract/v0/scopes.json`, never from the payload. Write scopes imply their read scope, so the pair is shown as one line (docs/contract.md section 4). A bundle that fails the validator is shown with the errors. The approve button says how many new things the owner consents to ("Approve and grant 1 new permission"), counting new scopes, websites, keys, keys sent to a new website, event subscriptions and new or changed forms. Form text is plugin text: it sits in a "Written by the plugin" region and is shown as text. Removed forms are listed by id, with the live pages that place them (`affectedPages`, from the kernel since #76), or "No live page places these forms."

**Kernel text and plugin text.** The card heading and metadata are written by the shell from facts the kernel holds: the kind of request, the plugin id (`plugin.name`, checked against the name pattern), the scope used, and for HTTP the method and host. Examples: "Sign-off requested by plugin holiday-campaign", "Install plugin salon-walkin version 1.2.0".

**Who asked (issue #27).** A sign-off a workspace user asked for through their AI client (MCP `request_approval`, plugin `core`) carries `requestedBy`, written by the kernel from the users table. Its heading names that user by email ("Sign-off requested by workspace user ana@example.test"), the metadata shows "Requested by" with name, email and role instead of a plugin, and the title and items sit in a box tagged "Written by the requester". The requester sees "(you)" in the heading and is not offered Approve; the kernel refuses that approval as well. A sign-off a plugin action asked for keeps its plugin heading and contents box, and adds an "Action run by" line naming the person who ran the action. That person is not offered Approve either.

**Rollbacks (issue #27).** An update that restores an earlier version's code (MCP `rollback_plugin`) carries `rollback` in its payload, written by the kernel. Its heading says "Roll back plugin rb-probe: restore the code of version 1.0.0 as version 2.0.1 (installed now: 2.0.0)", the card says the plugin's data is not rolled back, and it lists every migration added after the restored version, which stays applied: the restored code was not written for those tables (a column added as NOT NULL makes the old inserts fail). This is a warning; Approve is still offered. Migrations are never reversed. Every string the plugin wrote (the request title, item labels and contents, the plugin's display name, description and author, key descriptions, the message, the HTTP request and its `purpose`) is shown inside a dashed box tagged "Written by the plugin: ...", so a title such as "Install Salon walk-ins 1.2.0" or a display name such as "opensignoff kernel" cannot pass as kernel text.

**Hidden characters.** A lone carriage return, U+2028 and U+2029, bidirectional controls (U+202A to U+202E, U+2066 to U+2069), zero-width characters and every other control or format character (Unicode Cc and Cf, except tab and line feed) are shown as markers such as `<U+202E>` wherever plugin text appears (`src/shell/visible.ts`). Two exceptions. (1, issues #18 and #55) U+200D (zero width joiner) is not hidden when it sits directly between two emoji, with an optional U+FE0F after the first, so joined emoji such as a family, a profession or the rainbow flag pass. Each side must be an emoji on its own (Emoji_Presentation, Emoji_Modifier_Base or a skin tone modifier) or a pictograph followed by U+FE0F, so copyright sign, joiner, registered sign and joiners next to unassigned pictographic code points stay hidden. Working assumptions: a joined emoji typed without its U+FE0F where it needs one (for example woman running without the female sign selector) is shown with a marker, which is the safe side; and at most 10 joiners in one chain pass (real sequences have at most 4), the 11th and later are hidden. Doubled, leading, trailing, after a space or between letters it still counts as hidden. (2, issue #55) Variation selectors (U+FE00 to U+FE0F and U+E0100 to U+E01EF, nonspacing marks) are hidden unless they follow an Extended_Pictographic code point or a skin tone modifier, or, for U+FE0F only, a keycap base (0-9, # or *) that is followed by U+20E3. So a U+FE0F between two letters shows a marker. Working assumption: CJK ideographic variation sequences (U+E0100 to U+E01EF after a Han character) are flagged too, which is the safe side. Every other character above stays hidden. Flag tag sequences (U+E0020 to U+E007F) still count as hidden. The rule lives only in `visible.ts`; the inbox, the plugin pages and the workflow notice all import it. The file diff splits lines on every JavaScript line terminator (CRLF, LF, lone CR, U+2028, U+2029), as the TypeScript compiler does, so code after a lone CR shows on its own line. Lines that contain such characters are marked `!` and outlined, and the card lists them by file and line. For gated calls and requests the card counts the hidden characters at the top.

**Page sign-offs in the list (issue #93).** `GET /api/approvals` carries a page sign-off as `page_publish_summary` (address, path and title only). Its card shows those and an "Open the page to review it" button and no decision form. Opening loads `GET /api/approvals/:id` and keeps it while the card stays open (up to about 1.3 MB per page); it is loaded again when the card is reopened, when the listed ticket's state or decision changes, and after a decision on it fails (for example `409 approval.changed`). The digest sent with the decision is the one of that full payload. "Close the page" folds it back.

**Hidden characters on a page (owner ask a23).** The kernel lists them in `hiddenCharacters`; the shell also counts the new page's title, description, HTML, CSS and form text itself and shows the higher count. The page live now is not counted. The owner answered a23 on 2026-12-09 ("Keep Approve, show markers and a warning (recommended)."): Approve stays when there are any, with the markers in the diff and the notice beside the preview as the warning. Other payloads keep their rule (Approve withdrawn). The switch is `APPROVE_PAGE_WITH_HIDDEN_CHARACTERS` in `src/shell/page-signoff.ts` (true today; false withdraws Approve for such a page, and tests reach that branch through the inbox option `approvePageWithHiddenCharacters`).

**When Approve is offered.** Only when the shell showed every part of the item in full (`approvalProblems` in `src/shell/approvals.ts`). Otherwise the card lists why under "Approve is not offered because:" and keeps Request changes and Reject. Approve is not offered when:

- the plugin id, version or display name is missing or the id does not match the name pattern;
- the payload kind is unknown;
- the signed-in user asked for this sign-off (`requestedBy.you`), or `requestedBy` is present but malformed;
- `plugin_upgrade`: `rollback` is present but not complete (`restoredVersion`, `fromVersion`, a list of `newerMigrations`);
- `contact_message`: the message has no body, contact or valid channel, the recipient is missing, or the contact has no phone number (SMS) or email address (email) on file; the purpose is missing or unknown, a transactional class is incomplete or does not match the message's `messageClass`, or a marketing message has no valid consent; the template (issue #159) is incomplete, or rendering it again from the stored values does not give exactly the stored subject and body;
- `http_send`: the URL is not http(s), the method is not POST, PUT, PATCH or DELETE, the purpose is missing, or a header name or value contains a line break or hidden character;
- `request`: the title or item list is missing, or any item has an unknown kind or misses a required field (`text` needs `text`; `link` needs `url`; `diff` needs `before` and `after`; `asset` needs `assetId`, `contentType` and a same-origin `url`). An asset whose `url` is not a same-origin path is not shown (the CSP allows images from the shell's own origin only) and cannot be approved;
- `plugin_install` and `plugin_upgrade`: the bundle fails the validator, or any line of the new files contains a hidden character;
- `page_publish_summary`: never (open the card first);
- `page_publish` (issue #93): a field is missing or of an unknown shape (address, title, HTML, CSS, links, images, forms, the live page, the hidden-character list), the preview path is not `/api/pages/preview/<this approval>`, a placed form is not declared by the installed version (`declaration: null`), or, only if the switch is turned off, the page contains hidden characters (a23 above);
- the card fails to render. One broken item does not stop the rest of the inbox from rendering;
- the kernel runs another version of the plugin contract than the shell was built from, or did not say which (the `x-opensignoff-contract` header, docs/deploy.md section 1). Every card then says so.

The shell also refuses an Approve submitted for such an item before it reaches the kernel.

**An approved item whose action failed (issue #50).** The decision stands, so the state is `approved`, but `ShellApproval.failure { reason, detail? }` says the action did not go through (docs/kernel.md section 9). `reason` is kernel text; `detail` is the error text, capped and shown only as quoted data (`<pre class="quote">`, hidden characters revealed). Three places show it: the card in the All tab has a "Approved, but it failed" badge and a red box with the reason and detail ("Nothing will retry it": a retry is a new ticket and a new sign-off); the person who clicked Approve gets a notice at the top of the inbox (`#failed-<id>`, with a link to the All tab) that stays until they press Dismiss, because the card itself leaves the Waiting tab and would otherwise read as success; and the plugin page's ApprovalCard shows the same badge and the reason, with a link to the All tab (the detail stays in the inbox). The notice is kept in the page's memory only: it is gone after a reload or sign-out, and the card in the All tab and the plugin log line remain. The approver and the Owners also get an in-app notification (docs/kernel.md section 9, issue #52).

**Requested by you (issue #52).** A third tab, `#/approvals/requested`, lists the sign-offs the signed-in user asked for and the sends their plugin actions queued (for example a Staff member who checked in a client), whatever their state, from `GET /api/approvals?view=requested&state=all`. It is read only: no card in it has a decision form, not even Reject or Request changes on a pending ticket (pending cards say "Waiting for a decision. You can follow it here, but not decide it."), and the kernel's decision route refuses anyone who may not decide. A failed send shows the same "Approved, but it failed" badge and reason as in the All tab. A gated send carries `runBy`, shown as "Action run by"; unlike `requestedBy` it does not stop an Owner from approving, so an Owner who ran the action is still offered Approve in the Waiting tab. A Marketer who ran it (issue #165: Marketers decide sends to contacts) is not offered Approve; the card says "You ran the action that asked for this send, so an Owner or another Marketer must approve it." and keeps Reject.

Decisions are Approve, Reject and Request changes, with an optional comment. Request changes needs a comment. Each decision carries `shownDigest`, a digest of the payload the approver saw (section 4).

## 3a. Sign-in, setup, team and MCP tokens (issue #29)

The shell uses the kernel's existing identity and token routes (docs/kernel.md section 2, docs/mcp.md section 2). No kernel route was added for these pages, and every rule (setup only once and only with the token, Owner-only pages, password length, one-time codes) is enforced by the kernel; the shell's own checks only give the message before a request.

- **Who is signed in.** On every render of a page that needs a session, the shell calls `GET /api/me`. A `401` shows the sign-in form in place of the page ("Sign in to continue."); signing in there renders the page that was asked for. When the signed-in user changes (sign-in, sign-out, another account), the shell drops every cached view: plugin pages, the inbox, form messages and one-time codes. A person who is already signed in and opens `#/sign-in`, `#/setup` or `#/invite` is sent to the plugin list. A request for a one-time invite code or MCP token that finishes after the person left the page, or the signed-in user changed, is dropped, so the code is never held in memory.
- **Session bar.** At the top of every signed-in page: the user's name, email and role, links to **Team** and **MCP tokens** for an Owner, and **Sign out** (`POST /api/logout`, which deletes the session on the server and clears the cookie). The shell never sees the session token: the cookie is HttpOnly.
- **Setup** (`#/setup`): setup token, name, email, password twice, then `POST /api/setup`. The kernel answers `403` for a wrong token, `409` once an Owner exists and `503` when `SETUP_TOKEN` is not set; the shell shows its message. There is no route that says whether setup is still possible, so the sign-in screen always links to it.
- **Team** (`#/team`, Owner): the users with role and status ("Active", "Invited, has not set a password yet" or "Disabled"), an invite form (name, email, role; `POST /api/users`) and **New invite code** for an invited user who has not signed up (`POST /api/users/:id/invite`, which stops the old code).
- **Disable** (issue #21): on every row except the Owner's own and users already disabled. It first shows what happens ("signed out everywhere, cannot sign in again, and every MCP token for them stops working. An Owner can enable them again later; their sessions and tokens stay ended.") with **Disable now** and **Cancel**; **Disable now** calls `POST /api/users/:id/disable` and shows how many tokens were revoked. The kernel enforces every rule (Owner only, not yourself, not the last active Owner); hiding the button on your own row is only a convenience, and a refusal is shown as the kernel's message.
- **Enable** (issue #36): on a disabled user's row, the only button there. It first says what happens (they can sign in again with their existing password, or need a new invite code if they never set one; old sessions and MCP tokens stay ended) with **Enable now** and **Cancel**; **Enable now** calls `POST /api/users/:id/enable`. A user who never set a password comes back as "Invited, has not set a password yet" with **New invite code**, and the message says so.
- **Accept an invite** (`#/invite`): the invite code is pasted into a field, never carried in the URL, so it is not kept in browser history. `POST /api/invites/accept` signs the user in.
- **MCP tokens** (`#/tokens`, Owner): every token with label, the user it acts as, created, last used and status; a form to create one for any active user (`POST /api/mcp/tokens`); **Revoke**, then **Revoke now** or **Cancel** (`POST /api/mcp/tokens/:id/revoke`).
- **Shown once.** An invite code or MCP token is shown in a box until **Done** is clicked or the person leaves the page; it is held only in the page's memory, never in the URL, browser storage or the console, and never in the DOM again after that. The kernel keeps only hashes, so nothing can show it later. After a failed submit only email and name are put back in the form; passwords, setup tokens and codes are not.
- **The token card** (issue #214), the box a new MCP token is shown in. Besides the token it shows the **server address** (`<this origin>/mcp`), two buttons, **Copy token** and **Copy address**, and the steps to add it to Claude in the connector dialog's own words: open Customize, then Connectors, and add a custom connector; paste the server address; for "Sign-in method" choose "API key"; for "Send as" choose "Authorization: Bearer"; paste the token alone, without the word Bearer (docs/mcp.md section 6 says what is known about that dialog and what is not). It no longer points to doc files. A Copy button writes to the clipboard inside the click (`src/shell/clipboard.ts`: `writeText` is called before anything is awaited, because browsers allow it only while the click is being handled). When the browser refuses, or has no clipboard (an insecure origin, an old browser), the token or the address is selected on the page instead, after the re-render, and a note says so: "The token is copied.", "Your browser did not allow copying, so the token is selected instead. Copy it by hand.", or "Copying is not available here. Select the token and copy it by hand." The rules above still hold, with this one exception the person asks for: the token goes to the clipboard and nowhere else. It is never put into a form or an attribute, the note never repeats it, and the token, the note and the selection leave the page with **Done**. Not checked in a real browser or on a phone.
- **Sign-in rate limit** (issue #21): too many failed attempts get `429 auth.rate_limited`; the sign-in form shows the kernel's message ("Too many failed sign-in attempts. Wait a few minutes and try again.").

## 4. Kernel API the shell calls

This is the API between the shell and the kernel, for issues #3 (loader) and #4 (approval queue) to implement. It is not part of the plugin contract: plugins never call it. The Worker's kernel answers it (`worker/kernel/api.ts`, docs/kernel.md section 2); the fixture in `scripts/fixtures/fake-kernel.ts` answers it for the shell's own tests.

The client is `src/shell/client.ts` (`httpClient("/api")`). It sends and expects JSON and uses same-origin cookies. Every request carries the shell's contract digest in `x-opensignoff-contract`, and every kernel answer carries the kernel's (docs/deploy.md section 1).

### Errors

Any non-2xx answer has the body

```json
{ "error": { "code": "input.invalid", "message": "Human-readable text.", "issues": [{ "path": "/phone", "message": "..." }] } }
```

`issues` is optional. The shell shows `message` and each issue as text.

### Identity and tokens (issue #29)

The shell calls these kernel routes as documented in docs/kernel.md section 2: `GET /api/me`, `POST /api/login`, `POST /api/logout`, `POST /api/setup`, `POST /api/invites/accept`, `GET /api/users`, `POST /api/users`, `POST /api/users/:id/invite`, `POST /api/users/:id/disable` (issue #21), `POST /api/users/:id/enable` (issue #36), `GET /api/mcp/tokens`, `POST /api/mcp/tokens` and `POST /api/mcp/tokens/:id/revoke`. Every POST sends a JSON object, `{}` when there is nothing to send, because the kernel's CSRF rule requires `application/json`.

### Segments (issue #158)

`GET /api/segments` answers `{ segments, fields }`; `POST /api/segments/count` with `{ segmentId }` or `{ rule, channel? }` answers `{ count, audience, evaluatedAt, description, sample }`; `POST /api/segments` with `{ id?, name, rule }` answers `{ segment }` (Owner or Marketer); `POST /api/segments/:id/delete` (Owner or Marketer). Errors `400 segment.invalid` (one issue per problem), `422 segment.too-broad`, `404 segment.unknown`. Shapes and rules: docs/kernel.md section 24.

### Contacts, consent and the suppression list (issue #218)

`POST /api/contacts` with `{ name?, email?, phone? }` answers `{ contact, created, changed }`; `POST /api/contacts/:id` with the same fields answers `{ contact, changed }`; `GET /api/contacts/:id` answers `{ contact, history, deals }` (the shell reads `contact`). `GET /api/contacts/:id/consent` answers `{ consent: { marketing: { email, sms } }, stops: { email, sms } }`, which the client hands on per channel as `{ consent, withdrawal, suppressions }`; `POST /api/contacts/:id/consent` with `{ channel, basis }` (`express` or `withdrawn`) records what the person said. `GET /api/suppressions` answers `{ suppressions }` and `DELETE /api/suppressions/:id` (with `{}` as its JSON body) removes one; both are Owner only. Errors: `400 input.invalid` (the kernel's own sentence, for example "a contact needs an email or a phone"), `409 contact.stop-kept`, `404 contact.unknown`, `403 consent.refused`, `404 suppression.unknown`. Shapes and rules: docs/kernel.md sections 17 and 19.

### `GET /api/plugins`

```json
{ "plugins": [{ "name": "salon-walkin", "displayName": "Salon walk-ins", "version": "1.1.0" }] }
```

### `GET /api/plugins/:name/ui`

```json
{ "name": "salon-walkin", "displayName": "Salon walk-ins", "version": "1.1.0", "ui": { "contractVersion": "0.1", "pages": [] } }
```

`ui` is the installed `ui.json` as parsed JSON. `404` with `plugin.unknown` when the plugin is not installed.

### Uninstall (issue #166, Owner only)

- `POST /api/plugins/:name/uninstall` with `{ "deleteData": false }` answers `202 { ticket }`; nothing changes until an Owner approves the ticket. `409 uninstall.waiting` when one already waits.
- `GET /api/kept-data` answers `{ kept: [{ name, displayName, version, uninstalledAt, deleteAfter, uninstalledBy }] }`.
- `POST /api/kept-data/:name/delete` deletes that data now; `404 kept-data.unknown` when none is kept.

The inbox card for an uninstall (`kind: "plugin_uninstall"`) lists what approving it stops, read from kernel facts when it is shown: the plugin's waiting sign-offs, running workflows, live pages and connected keys, and whether its database is kept for `keepDays` or deleted at once. Approve is withdrawn when those facts are missing or the installed version changed (`sameVersion` false). An install card over kept data (`plugin_install` with `keptData`) says whether it restores that data or deletes it, names the uninstalled plugin (`displayName`, `author`, shown as plugin text) and says whether the new `worker.ts` is the same code (`sameCode`; different code over restored data is shown as a warning); Approve is withdrawn when the request made no choice or would restore data that is gone. A ticket the kernel withdrew (state `withdrawn`) shows the kernel's reason.

### `POST /api/plugins/:name/actions/:action`

Request: `{ "input": { ... } }` with `content-type: application/json`. Used for query and command actions alike.

Response: `{ "result": <the handler's return value> }`.

The kernel must:

- check that the action exists (`404 action.unknown`), that the user's role may run it when the manifest lists `roles` (contract 0.3, `403 action.forbidden`; the form shows the kernel's message), and validate `input` against the action's `inputSchema` (`400 input.invalid` with `issues`);
- call the handler with `ctx.origin = "ui"` and `ctx.actor` set to the signed-in user;
- return the result as JSON. Query results feed DataTable and Kanban (`{ rows: [...] }`) and StatCard (one object).

### `GET /api/approvals?state=<state>&plugin=<name>&view=<view>`

`state` is `pending` (the default), `approved`, `rejected`, `changes_requested`, `expired` or `all`. `plugin` is optional. `view` is `decide` (the default: what the user may decide) or `requested` (issue #52: what the user asked for or what their plugin action queued, read only; the inbox's "Requested by you" tab). Newest first.

```json
{ "approvals": [ShellApproval, ...] }
```

```ts
type ShellApproval = {
  approvalId: string;
  state: "pending" | "approved" | "rejected" | "changes_requested" | "expired";
  scope: string | null;            // scope that created it; null for install and upgrade
  plugin: { name: string; displayName: string; version: string };
  createdAt: string;               // ISO 8601
  decidedAt?: string;
  decidedBy?: { userId: string };
  comment?: string;                // the approver's comment
  // Issue #27: who asked for a sign-off through MCP (plugin "core"), from the
  // users table. `you`: the signed-in user asked for it. Outside the payload,
  // because it depends on the viewer.
  requestedBy?: { userId: string; email: string | null; name: string | null; role: string | null; you: boolean };
  // Issue #52: who ran the plugin action that queued a gated send, same shape.
  // Read only; it does not stop anyone from approving.
  runBy?: { userId: string; email: string | null; name: string | null; role: string | null; you: boolean };
  payload: ApprovalPayload;
};

type ApprovalPayload =
  | { kind: "contact_message"; message: ContactMessage; recipient: { contactId: string; name: string | null; email: string | null; phone: string | null }; purpose: MessagePurpose; consent: MessageConsent | null; template?: { subject?: string; body: string; vars: TemplateVar[] } }
  | { kind: "http_send"; request: HttpSendRequest }          // never the secret, only the credential name
  | { kind: "request"; title: string; items: ShellApprovalItem[] }
  | { kind: "plugin_install"; next: Bundle }
  | { kind: "plugin_upgrade"; installed: Bundle; next: Bundle;
      // Issue #27: set when the update restores an earlier version's code.
      rollback?: { restoredVersion: string; fromVersion: string; newerMigrations: string[] } };

// ApprovalItem from contract/v0/types.ts, with assets resolved to a URL:
type ShellApprovalItem = ApprovalItem | { kind: "asset"; label: string; assetId: string; url: string; contentType: string };
type Bundle = Record<string, string>;  // path to file text, as validate.ts takes it
```

`ContactMessage`, `HttpSendRequest` and `ApprovalItem` are the contract types in `contract/v0/types.ts`. The payload must be the stored request that the kernel will perform after approval, byte for byte, not a description of it. For `contact_message`, `recipient` is where the kernel will actually send it.

A page sign-off is listed as `{ kind: "page_publish_summary", url, path, title }` (issue #93): no page, no diff and no D1 query for it. The installed plugins are read once per list and each person once, so a list of 200 tickets costs a fixed number of D1 queries plus one per distinct person.

### `GET /api/approvals/:id`

One ticket in full (issue #93), for whoever may read it (the users the list would show it to): `{ "approval": ShellApproval }`, with a page sign-off's whole `page_publish` payload (docs/kernel.md section 14). `404 approval.unknown` otherwise. The inbox opens page cards with it.

### `GET /api/pages`, `GET /api/pages/previews`, `POST /api/pages/unpublish`, `GET`/`POST /api/settings/business`, `GET`/`POST /api/settings/email`

The Pages view and the identity screen (issue #93) call these kernel routes as docs/kernel.md section 14 describes them: the live pages (any role), the draft previews the caller may open (Owner or Marketer; issue #111), unpublish `{ path }` (Owner or Marketer), and the business name and address (read by anyone, set by an Owner, each one line of text). The email sender part (issue #214) calls `GET /api/settings/email` (any role: `{ sender, connected, carrier }`) and `POST /api/settings/email` (Owner: `{ fromAddress, fromName, replyTo }`; an empty name or reply-to clears it), docs/kernel.md section 11.

### `POST /api/approvals/:id/decision`

Request: `{ "decision": "approve" | "reject" | "request_changes", "comment"?: string, "shownDigest"?: string }` with `content-type: application/json`.

`shownDigest` is the digest of the `payload` the shell rendered (`src/shell/digest.ts`): canonical JSON of the payload (object keys sorted by UTF-16 code unit order, keys with an `undefined` value left out, no whitespace, arrays in order, strings and numbers as `JSON.stringify` writes them), then SHA-256 over its UTF-8 bytes as lowercase hex. The shell always sends it with Approve and sends it with the other decisions when it has it. The kernel must compute the same digest over the payload it stored and refuse a decision whose digest differs (`409 approval.changed`), and refuse an Approve without one (`400 digest.required`). This binds the decision to the content the approver saw. The fixture enforces both; the real check belongs to issue #4.

Response: `{ "approval": ShellApproval }` with the new state. `404 approval.unknown`, `409 approval.decided` when it is no longer pending, `409 approval.changed` when `shownDigest` does not match, `400 comment.required` for `request_changes` without a comment.

### `GET /api/assets/:id`

The bytes of an approval asset, with its `content-type`. The shell shows `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif` and `image/svg+xml` inline in an `<img>` and links to everything else. Serve assets with `x-content-type-options: nosniff` and a restrictive `content-security-policy` (for example `default-src 'none'; sandbox`), because they are plugin-supplied files on the shell's origin.

Asset URLs in approval payloads must be same-origin paths, normally `/api/assets/:id`. The CSP allows images from the shell's origin only, so an external URL would not be shown, and the shell does not offer Approve for an item with one.

### What the kernel side must add

- **Auth.** Every route needs the signed-in workspace user; decisions need a user who may approve that item.
- **CSRF.** The decision and action routes change state. Require `content-type: application/json` (the fixture answers `415` otherwise) and check `Origin`, so a form on another site cannot post to them.
- **Do not trust the shell.** The shell's checks (required fields, request-changes comment) are for the person using it. The kernel enforces the same rules itself.
- **Reject unsafe requests when they are created.** `HTTP.send` tickets with a header name or value containing a line break or control character should be refused by the gateway when the ticket is created; the shell shows them escaped and never offers Approve.

## 3b. Pages view and business identity (issue #93)

`#/pages` lists the live public pages from `GET /api/pages`: the full address, the title (plugin text, shown as text), the plugin, when it was published and how many forms it places. Owners and Marketers get Unpublish on each row; it asks "Take this page down now?" first (Unpublish now or Cancel), because it takes effect at once with no sign-off. Staff see the list only. Below it, Owners and Marketers see the draft previews from `GET /api/pages/previews` (issue #111): the unexpired one-hour previews a plugin's check made (docs/public.md section 9a) that they may open (an Owner all of them, a Marketer their own), each with its path, plugin, when it was made and an "Open preview" link to the kernel's sandboxed preview route in a new tab. The list is read-only; Staff get none and the shell does not ask for it. `#/settings/business` shows the business name and address that the kernel adds under every consent form; an Owner edits them in a form (both required, one line each; the kernel checks again), other roles read them. The code is `src/shell/pages-view.ts`.

**Email sender** (issue #214), a second part of `#/settings/business`, from `GET /api/settings/email` (docs/kernel.md section 11). It says which channel would carry an email now, from the answer's `carrier`: Cloudflare Email Service, a provider plugin by name, the test channel, or that no email channel is connected yet, so nothing can be sent. It says when no sender is set ("No sender address is set yet." for an Owner, "Not set yet." for others). An Owner gets a form with the from address (required), the from name and where replies go (both optional), sent to `POST /api/settings/email`; an empty from address is caught before a request, the kernel's refusal is shown with the typed values kept, and the from address must be on a domain set up for sending, which only the provider can check. Other roles read the values and "Only an Owner can change these." This is where `campaign.no-sender` sends the Owner (docs/kernel.md section 26). There is still no screen for picking a provider plugin as the channel (`POST /api/settings/channels`).

`#/settings/sending` (issue #164, docs/kernel.md section 18) shows the sending limits from `GET /api/settings/sending` and how many messages went out today (UTC). An Owner edits the three numbers in one form (whole numbers of at least 1; the kernel checks again) and sees every change below it, newest first, with who made it and whether it raised or lowered the limit. Other roles read the numbers only; the session bar links it for Owners and Marketers. An approved message that waits for the daily limit shows "Approved, waiting to send" on its card, with when it goes out, and offers no decision. The code is `src/shell/sending-view.ts`.

## 3c. Contacts: add and correct, a contact's page, the suppression list (issue #218)

The kernel's rules are docs/kernel.md sections 17 ("In the app") and 19 ("The way back"). The screens are built from the Studio cards, forms, badges, notices, `dl.meta` lists and confirm steps, and add no rule of their own. One shared rule changed with them: a page heading breaks a long word ("Page headings" in section 1), because the heading of a contact's page is the contact's name.

**Add a contact** (`src/shell/contacts-view.ts`). Every role gets "Add a contact" on `#/contacts`. It opens a form with name, email and phone; the boxes that were filled in go to `POST /api/contacts`. The answer says which of three things happened: the contact was added, a contact with this email or phone was already here and was changed, or nothing was changed. Each ends "Nothing was sent, and no consent was recorded." and links to the contact's page. A refusal shows the kernel's sentence and keeps the form with what was typed. Each name in the list is a link to that contact's page, and an Owner gets a "Suppression list" link beside the button.

**A contact's page** (`#/contacts/<id>`, `src/shell/contact-view.ts`), for every role, from `GET /api/contacts/:id` and `GET /api/contacts/:id/consent`. The id is 1 to 64 letters, digits and dashes; an unknown one shows the kernel's "No such contact."

- **Details**: name, email, phone, what plugins keep on the contact (as on the list) and when it was last changed. Edit opens the same three boxes, filled in. Save sends only the boxes that differ from what was shown to `POST /api/contacts/:id`, and sends nothing when none does. An empty box keeps what is stored, and the form says so: an email or a phone can be replaced, not removed. A refusal (another contact has the address, `contact.stop-kept`) is shown with the form kept.
- **Marketing consent**, one card for email and one for text messages. A badge gives the state in words: Agreed, Implied consent, Asked to stop, Waiting for their confirmation, Implied consent ran out, On the do-not-contact list or Nothing recorded, with "On the suppression list" beside it when it applies. A line says what that means for a send. Then the address, and for consent or a stop who recorded it (the user's name, "opensignoff" for the kernel's own records, or the plugin), how (the kernel's reason in words: they told your team, with "recorded through an MCP client" when so, a public form, a purchase, an enquiry, the unsubscribe link, a spam complaint, a STOP reply) and when, plus the confirmation time or the date implied consent runs out. A phone number kept without a country code is marked as one no text message can go to.
- **Recording.** "They asked to stop" is there for every role, unless a stop already stands. "They agreed" is there for an Owner or a Marketer when the channel has an address and express consent does not already stand; after a stop only for an Owner. Where a role has no button the card says who can record it, and nothing can be recorded for an address on the do-not-contact list. The kernel enforces the same rules, and a Marketer whose page is older than the stop gets its refusal.
- **Lifting a stop.** For an Owner, "They agreed" after a stop first shows a confirmation in the card: when the person asked to stop and how, that recording "agreed" lifts that stop so marketing can go to them again, to do it only if they said so, and, when the address is also on the suppression list, that it stays blocked until that entry is removed. "Yes, they agreed again" records it; Cancel records nothing. The page asks the kernel for the consent again before recording, so a stop that arrived after the page was drawn gets the confirmation too. A first "agreed" and "asked to stop" have no confirm step.
- **The suppression list on the page.** Each entry for the contact's address is a notice in the channel's card with the kernel's sentence and the date. An Owner gets "Remove from the list", which asks first and says that removing gives no consent by itself. Other roles read the entry and that only an Owner can remove it.
- The answer to a recording or a removal is shown in the card whose button was pressed; the answer to an edit is under the title.

**The suppression list** (`#/contacts/suppressions`, `src/shell/suppressions-view.ts`), from `GET /api/suppressions`. Owner only: other roles get a sentence that says so, and the list is not requested. The page says what the list holds (the addresses a provider reported: a permanent bounce, a spam complaint or a STOP reply), that an unsubscribe by the link in an email is not on it but is a stop kept with the contact, and that removing an entry gives no consent by itself. Each entry is a card, not a table row: the channel and the reason as badges, the address (or that it was not kept, after a deletion on request), the kernel's sentence, the date, a link to the contact that has the address, and who reported it. "Remove from the list" asks first, then calls `DELETE /api/suppressions/:id`. The kernel lists at most 500 entries, and the page says when that many are shown.

Not on these screens: a contact's timeline and deals, tags and notes, the default country for phone numbers (`POST /api/settings/phone`), and the consent settings.

## 5. The fixture kernel

`scripts/fixtures/fake-kernel.ts` is clearly marked as a test fixture and is never mounted in the Worker. It loads the `salon-walkin` plugin (`plugins/salon-walkin`), validates it, applies its migrations to an in-memory SQLite database (`node:sqlite`) and runs the plugin's real `worker.ts` handlers. It validates every action input against the `inputSchema`, gives the plugin only the stub methods its scopes grant (`bindingsFor`), and turns `NOTIFY.contact` into a pending approval with the exact message. Contacts live in memory, workflows are recorded but never run, and approving a message only records it as sent. It fakes identity with one Owner (`owner@example.test`, password `owner-password-1`, fixture values) and one session for the whole fixture, signed in from the start unless `createFakeKernel({ signedIn: false })`; setup always answers that an owner exists, and invite codes and tokens are made up. Public pages: `queuePage(payload)` queues a page sign-off with a payload the test writes (`examplePagePayload()` gives one in the kernel's shape); the list carries its summary and `GET /api/approvals/:id` the whole payload, approving makes it live, and `/api/pages`, `/api/pages/previews` (from `draftPreviews`), `/api/pages/unpublish`, `/api/settings/business`, `/api/settings/sending` (issue #164; `sentToday` is always 12) and a preview route answer as the kernel does. Segments (issue #158): `segments` feeds `GET /api/segments` with one field, `salon-walkin.tier`; save, delete and count check the rule with the kernel's `readRule` and `ruleProblems`, and a count is always 3 (2 sendable of 3 with a consent clause). Contacts (issue #163): `contacts` feeds `GET /api/contacts`, and `POST /api/contacts/:id/delete` (Owner) removes one and adds a made-up deletion to `contactDeletions` (`GET /api/contact-deletions`). Contacts in the app (issue #218): `POST /api/contacts` and `POST /api/contacts/:id` answer and refuse as the kernel does (an unknown field, a bad email or phone, no address, another contact's address, `contact.stop-kept`); `consents` (by `<contact id>:<channel>`) and `suppressions` feed `GET /api/contacts/:id/consent` with its `stops`, where an entry's id goes to an Owner only; `POST /api/contacts/:id/consent` enforces the kernel's role rules with its refusal sentences; `GET /api/suppressions` and `DELETE /api/suppressions/:id` are Owner only. With `demo: true` the made-up contacts cover each state the contact's page shows, and three suppression entries exist. `createFakeKernel({ role })` signs the fixture user in as another role. It seeds three approvals for the inbox: an update of `salon-walkin` to a made-up 1.4.0 (one more scope, a new migration, a changed message), a design sign-off with a banner, text, a diff and a link, and an outbound HTTP request.

## 6. Tests

`scripts/shell.test.ts` runs in Node without a browser. The renderer returns a node tree, so a test renders a page, finds the form and calls its submit handler the same way the DOM applier does. The kernel side is the fixture, reached through the real HTTP client with web `Request` and `Response` objects.

- `salon-walkin`'s `ui.json` validates and every component renders.
- The check-in form round trip: submit, then the StatCard count goes up, the Kanban shows the card, and the history table shows the row. Markup typed into the form shows up as literal text.
- A Kanban move sends the row's integer `id`; input the kernel rejects is shown on the form with the typed values kept; missing required fields are caught before a request.
- The DOM applier, through a small fake document whose `innerHTML` setter throws, builds the page and its submit path reaches the kernel.
- An unknown component (including `<img onerror>` and `constructor` as the type) shows an error box with the type as text, and the rest of the page still renders.
- Inbox: the contact message shows the exact body from `worker.ts`, inside the plugin region; Request changes without a comment is refused; approving sends it; an Approve after the stored payload changed is refused with `approval.changed`. A malformed or unknown item does not break the inbox and has no Approve button, and an approve for it is refused before the kernel.
- Approve is not offered for an unknown item kind inside an otherwise valid request, an asset without `url` and `contentType`, a text item without text, a message without a body, an external asset URL, or a header with line breaks; each card says why.
- The spoof case: display name "opensignoff kernel", title "Install Salon walk-ins 1.2.0" and item label "Kernel note" appear only inside "Written by the plugin" regions, and the heading is "Sign-off requested by plugin evil".
- Hidden characters: an upgrade whose `worker.ts` adds `// tidy up` + lone CR + `await ctx.sql.exec("DELETE FROM visits");`, a U+202E and a U+2028 shows the statement on its own line, marks the three lines with `!` and `<U+000D>`, `<U+202E>`, `<U+2028>`, leaves no raw hidden character in any text node, and offers no Approve. An update shows the diff and the consent text from `scopes.json`; an install folds implied scopes; an invalid bundle is flagged; `javascript:` links stay text.
- The build: `dist/index.html` exists, every script is an external file, there are no inline styles, the built JavaScript has no HTML-parsing sinks, and `_headers` holds exactly the expected CSP (adding `'unsafe-inline'`, `'unsafe-eval'` or `https:` fails the test).
- The Worker, started through Wrangler's local runtime, serves `dist/index.html` at `/` with exactly that CSP header, and `/spike/*` still reaches the Worker.
- Sign-in (fixture): signed out, every page shows the sign-in form and none of the page's data; the sign-in form built by the DOM applier reaches the kernel and the page asked for renders; sign-out goes to `#/sign-in`. A new token and an invite code are shown once and are gone after leaving the page or clicking Done. The hash routes include the new pages, and `#/invite/<code>` is not a route.
- Issue #214 (fixture): the token card's two Copy buttons call the clipboard inside the click with the token or the address, say what happened, fall back to selecting the text when the clipboard refuses or is missing, and the token is in no attribute and in no note; the steps for Claude are on the card and the pointer to doc files is gone; Done removes the token and the note. The email sender part of the Business screen: the channel line for each carrier, the missing-sender line, an Owner saving, clearing and being refused with the typed values kept, and other roles reading without a form. A campaign card with `consentThroughMcp` shows the row with each user's number, and a list it cannot read offers no Approve; a message card's consent line says "through an MCP client".
- Issue #218 (fixture): the two new routes parse and stay under Contacts in the menu; every role adds a contact and reads which of the three outcomes happened, and a refusal keeps the form; a contact's page shows the details and, per channel, each state with who recorded it, how and when, with names and plugin values as text; an edit sends only the changed boxes and is refused for another contact's address and for `contact.stop-kept`; an Owner records both statements, a Marketer "agreed" but not after a stop (the kernel refuses a page older than the stop), Staff a stop only; an Owner's "agreed" after a stop records nothing before the confirmation, also on a page older than the stop; a suppression entry is shown to every role and removed only by an Owner, after a confirm step; the suppression list page for an Owner, and nothing of it for other roles, on the screen or from the fixture; the demo data has a contact in each state.
- Issue #218 against the real kernel: `scripts/contact-way-back.test.ts` drives these screens with the real `httpClient` (docs/kernel.md section 19, Tests), and `scripts/contacts-app.test.ts` covers the routes.
- First run against the real kernel (`scripts/first-run.test.ts`, Wrangler's local runtime, no test routes, no fake core, an empty database), each "browser" the shell's renderer with the real `httpClient` and its own cookie jar: the sign-in screen; setup problems caught before a request; a wrong setup token refused with email and name kept and no secret back in the tree; setup with the right token signs in; a second setup refused; the Owner invites a Staff user and the code is shown once; a new invite code replaces the old one, which the kernel then refuses; the Staff user accepts in a second browser, has no Owner links and gets "Only an Owner" on both Owner pages; the Owner creates an MCP token, shown once, that a real MCP client (`@modelcontextprotocol/client`) uses to list tools; after leaving the page no `osmcp_` string is anywhere in the tree; revoke asks once more, then `/mcp` answers `401` for that token; sign out ends the session on the server (the old cookie gets `401`), a protected page shows the sign-in form, a wrong password is refused and the right one signs in again.
- Against the real kernel (issue #5, `scripts/demo1.test.ts`): the same renderer and the real `httpClient`, signed in through the kernel API, approve the salon-walkin install from the inbox (with the shell's own digest), submit the check-in form as Staff, show the visit on the history table and the waiting texts in the ApprovalCard, and approve a contact message from the inbox. No browser was used: the node tree is driven as above.

## 7. Open points in contract v0

These are flagged here and not changed in `contract/v0`:

1. **`currency` format.** `ui.schema.json` has `format: "currency"` but no currency code and no rule for minor units (`Deal.amount` is in minor units). The shell shows a number with two decimals and no symbol.
2. **`pageSize` with no paging input.** Query actions have no standard `limit` or cursor, so the shell calls the source with `{}` and pages the rows it gets back. A source that caps its result (salon-walkin returns 50 by default) cannot be paged past that.
3. **Kanban `move` needs an `id`.** The schema says `move` is called with `{ id, to }`, but nothing says the source rows must have an `id` field. The shell shows no move control on rows without one.
4. **ApprovalCard data.** The component lists "the approvals this plugin caused", but `ApprovalStatus` in `types.ts` has no title or content. The shell uses the kernel API's `ShellApproval` above, which the kernel must build from the stored request.
5. **CLAUDE.md section 2** still says "the React shell". The shell has no React; this file and the decision in CLAUDE.md section 7 (Astro and TypeScript) describe what was built.
