# Admin app (the shell)

The admin app is the web UI for the Owner and the team. It shows the kernel's own sections (Home, Contacts, Approvals, Plugins, Settings), the menu sections plugins name (such as one Marketing section with kinds from several plugins), one entry for each kind of thing an installed plugin keeps in the store, and each plugin's own pages from its `ui.json`, rendered with the core components.

| Path | What it is |
|------|------------|
| `astro.config.mjs` | Astro config: static output to `dist/`, no adapter, no Vite plugins |
| `src/pages/index.astro` | The one static page. It holds the frame and loads `src/shell/app.ts`. |
| `src/shell/` | The app, in plain TypeScript with no framework |
| `src/styles/shell.css`, `src/styles/icons/` | All styles and the menu's icons. Plugins ship no CSS into the app. The design values are `--os-*` custom properties with the app's own look as their values; an active theme replaces them from `/api/theme.css` (section 3e). System fonts unless a theme names others, light and dark from the person's choice, else the theme's, else the system setting, a menu column beside the page and a slide-in menu on a phone. |
| `public/_headers` | Security headers for the static files, including the Content-Security-Policy |
| `tsconfig.shell.json` | Type-checks `src/` with the DOM library |
| `scripts/build-shell.ts` | `npm run build` |
| `scripts/fixtures/fake-kernel.ts`, `serve-fake-kernel.ts` | A fixture that answers the kernel API for the app's own tests; `npm run shell:fake` serves `dist/` with it on `http://127.0.0.1:8790/` |
| `scripts/shell.test.ts` | Tests (part of `npm test`) |

## 1. Build and routes

`npm run build` writes the app to `dist/`; `wrangler.jsonc` serves it as static assets, and any other path reaches the Worker. Plugins are installed at run time, so their pages cannot be prerendered: the app is one page with hash routes, rendered in the browser.

| Route | Shows |
|-------|-------|
| `#/` | Home: cards from the kernel (approvals waiting, messages sent today against the daily limit, approved sends that failed), then the `StatCard`s plugins marked `home: true`, each in a dashed "Written by the plugin" frame. Each card loads on its own. |
| `#/contacts` | Contacts, the People tab: a search, "Add a contact" for every role, and a table of name, email, phone, one marketing consent label and the last change (section 3c) |
| `#/contacts/deletions`, `/do-not-contact`, `/suppressions` | Owner only: deletions on request with each plugin's confirmation; check and remove an address on the do-not-contact list; the suppression list (docs/kernel.md sections 19 and 20) |
| `#/contacts/<id>` | One contact: details with Edit, the fields plugins keep on it (read only, each naming its plugin), consent for each channel; an Owner deletes it on request here |
| `#/approvals`, `/all`, `/requested` | Approvals waiting, every approval the user may decide, and the ones they asked for or whose send their action queued (read only) (section 3) |
| `#/activity` | Work running and what finished in the last 7 days, newest first, with state, progress and errors (section 3d) |
| `#/store/<kind>`, `#/store/<kind>/<id>`, `#/store/<kind>/new` | A kind a plugin keeps in the store: its list and its editor (section 3b) |
| `#/plugins` | Installed plugins as a grid of app tiles (section 3f). Owners also see the kept data of uninstalled plugins, with "Delete now". |
| `#/plugins/<name>` | The plugin's own page: its icon and name, an "About this plugin" panel (its permissions; for an Owner its log and Uninstall), then its pages that name no menu section, as tabs (section 3f) |
| `#/plugins/<name>/<page>` | A page from the plugin's `ui.json` |
| `#/settings/business` | Owner: the business name and address every email's footer shows, and the email sender |
| `#/settings/sending` | Owner and Marketer: sending limits (Owners edit and see every change) |
| `#/settings/appearance` | The active theme and layout: an Owner chooses one of the installed ones or the app's own; others read. Every role picks light or dark for this browser (section 3e) |
| `#/team`, `#/tokens` | Owner: workspace users and invites; MCP tokens (section 3a) |
| `#/sign-in`, `#/setup`, `#/invite` | Sign in; create the first Owner with the setup token; set a password from an invite |

Every route but the last three needs a session.

**The menu** (`nav.ts`, `menu.ts`). Header: the active theme's logo, if it has one, and the business name over the word opensignoff. Then Home, Contacts, Approvals (with the number waiting) and Activity (with the number running; the phone's top bar has it too). Then the sections plugins name: every store kind and `ui.json` page that declares `menu: { section, order? }` (docs/store.md section 1) is an entry under a heading with that label, and the same label from several plugins, in any case, is one section, shown as the first entry spelled it. Each section is an area (issue #259): a button with the area's icon (a suggested area's, Marketing, Sales, Ads, Analytics, SEO, Content and Operations, or the active layout's, else a generic one), its label and a chevron, that folds and unfolds its entries in place (`aria-expanded`, `aria-controls`). Which areas a person closed is remembered in this browser (`localStorage`, `menu.ts` `areaStore`); the area holding the open page is always open. Areas follow the active layout's order, then the order of their labels, ignoring case; in an area, entries sort by `order` (lower first, entries without one after), then by name (a kind's plural, a page's title). Each entry names its plugin on a second line. The kernel's own sections stay fixed: plugin sections always sit between Approvals and Plugins, whatever their label, so a plugin cannot move into a kernel place. Then, under "From your plugins", one entry per store kind with no `menu` (its plural, with the plugin named in its title). A page with no `menu` stays on its plugin's own screen (`#/plugins/<name>`, reached from Plugins), whose tabs list only those pages; a placed page opens from its section, under its label. Then Plugins and Settings (the first settings page the person may open; the settings pages show tabs to each other). At the foot, who is signed in and Sign out. Up to 800 px wide the menu slides in from a top bar; focus moves into it, the page behind it is `inert`, and Escape or the dimmed area closes it.

Tables scroll sideways in their own frame, so a wide table never makes the page wider than a phone. A name, email or phone number stays whole in a cell.

## 2. How the app renders

- **Plain TypeScript, no framework.** Renderers return a small node tree (`vdom.ts`); `dom.ts` turns it into DOM with `createElement`, `createTextNode`, `setAttribute` and `addEventListener`. There is no way to put an HTML string into the tree, so every string a plugin or a person wrote becomes a text node. Tests scan `src/` and the built JavaScript for HTML-parsing sinks.
- **Fixed tags and attributes.** No `script`, `style`, `object` or `svg`; no `on*` attributes and no `style`. `href` and `src` only for `http:` and `https:` URLs, same-origin paths and `#/` routes.
- **Sandboxed frames are the only frames.** `previewFrame` in `vdom.ts` is the one way to make one. Its source must be one of `/api/approvals/<id>/content`, `/api/approvals/<id>/content/bare` (a gate ticket's email or page), `/api/plugins/<name>/views/<id>` (a plugin's View), or `/api/store/<kind>/<id>/view` (a kind's preview View for one thing, docs/store.md section 8), or `/api/theme/sample?t=<base64url>` (a theme's sample, drawn by the kernel, section 3e). There is no `srcdoc`, and `sandbox` is fixed to the empty value. `dom.ts` checks both again and sets `sandbox` before `src`. The kernel serves those documents under a CSP with `sandbox` and `default-src 'none'`, so whatever the document holds runs no script, has no same-origin access and sends no form.
- **Validated before render.** `ui.ts` checks `ui.json` with the contract's own interpreter and `contract/v0/ui.schema.json`. A component that breaks its schema shows an error box naming the problem, and the rest of the page still renders.
- **Content-Security-Policy** (`public/_headers`): `default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'none'`. The build has no inline scripts or styles.
- **One part of the page.** After a form or a button the app renders the page again, or, for a search box, a store row's button and an activity poll, only the part with that id (`replaceById`), so the person keeps their caret, their keyboard and what they typed elsewhere.
- **Panels keep their state** (issue #260). A `<details>` the app draws (an approval's line and its panels, a plugin's `Section` and form groups, a kind's detail groups) reports when the person opens or closes it (the `toggle` handler in `vdom.ts`), and the next render draws it the same way. Opening one draws nothing again.
- **A plugin page shows first and fills in** (issue #266). The page's queries (every `source` of its components, Sections included) go to the kernel in one request, `POST /api/plugins/<name>/queries`, and the page is drawn at once: forms, Views and Sections as they are, and each component that waits for data busy (`aria-busy`, "Loading…"), or with the data it showed last when the page is drawn again. As the data arrives, each component is drawn again in place (the app's `fill`, by the component's id: `stat-<id>`, `summary-<id>`, `approvals-<id>`, else `slot-<id>`), and a query that failed shows its error box there. A fill that arrives while the app is drawing is put in once the page is shown; it never draws the page again. Data for a page the person left is dropped. An ApprovalCard fills from its own `GET /api/approvals`.
- **Every tap answers at once** (issue #261). A button or form given a `busy` label shows it ("Working…", "Sending…") and is disabled until the request returns; a second press does nothing. A store row's answer shows in its own cell.

Components:

| Component | Calls | Shows |
|-----------|-------|-------|
| `Form` | The command `action` with the field values | One input per field. Required fields and options are checked before sending; the kernel checks the `inputSchema` again. On failure the kernel's message is shown and the typed values are kept. With `groups`, the fields no group names come first, then each group under its title as a panel, closed unless `open` or it holds a required field. |
| `DataTable` | The query `source` with `{}` | `rows` as a table, `pageSize` rows a page |
| `Kanban` | The query `source`; `move` with `{ id, to }` | One lane per `lanes` entry; each card has a "Move to" control |
| `StatCard` | The query `source` | `field` of the result, with `format` |
| `View` | `GET /api/plugins/<name>/views/<id>` | The plugin's HTML as it wrote it, in a sandboxed frame, under a line naming the plugin (docs/store.md section 7) |
| `Summary` | The query `source` | One to five of its fields as labelled facts in a row, at full width (issue #260) |
| `Section` | Nothing itself | A titled panel at full width that folds, closed unless `open`, with the plugin's `summary` on its closed line; inside it, its components as on a page. A Section in a Section is an error box. |
| `ApprovalCard` | `GET /api/approvals?plugin=<name>&state=<status>` | The tickets the plugin caused, with their state and a link to the inbox |

Values that arrive as contract wrappers are shown by their text. Hidden characters (controls, bidi controls, zero-width characters) in plugin text are shown as markers such as `<U+202E>` (`visible.ts`).

## 3. Approval inbox

Each card shows what will actually happen if it is approved, never a summary written by the AI or the plugin. The heading and metadata are written by the app from facts the kernel holds (the kind of request, the plugin id, the scope). Text a plugin wrote sits in a dashed box tagged "Written by the plugin", one per panel; in a send's headline, the kind title and the item name are each marked the same way, inline.

**Summary first** (issue #260). The list shows each card as one line (its state and headline) until the person opens it; the whole card is in the page either way. An open card shows first, always:

- the headline: what, to whom, how many, from whom (the frozen sender), the purpose and when, in one line (for a send: `Campaign "Spring": marketing email to 1,204 contacts, from Sara <sara@example.com>, which the plugin may send once approved, requested by plugin p`);
- the samples or the document, large;
- every warning that bears on the decision: hidden characters, the trust sentence, contacts left out or skipped, why Approve is not offered, a rollback or kept data;
- the decision buttons.

Then panels, closed, each with a closed line written from kernel facts: Recipients (N), Content (the card fields and the footer), Plugin and permissions (the plugin, who ran the action, the scope, the name the plugin shows for itself), Technical details (the approval and item ids, when it was asked for and decided). Approving never needs a panel opened: "shown in full" means the app received and could read every part (`approvalProblems`), not that the person opened it. A request a workspace user made shows who in the lead (`#requested-by-<id>`); an added sender's headline names who asked. Install and update cards keep every consent line and the file diff in the lead (an added or changed file open, an unchanged one closed, as before); only the plugin and technical panels fold. A requester or runner who is now disabled is a warning in the lead.

| Payload | The card shows |
|---------|----------------|
| `email_item` (`GATE.ask`, `request_send_approval`) | One item of a plugin's approvable kind (docs/store.md section 9). What approving does ("the plugin may email each of the N contacts below once, with no further sign-off; it writes each person's email itself"), or for an automation its frozen trigger ("when someone sends the form on /spring-sale, published by plugin pages", or any form on the site, issue #276) and a notice that each later matching post lets it email that person once. The item (kind and name), the purpose and what it means, the recipient count, how many were left out for having no email address, the first recipients, the footer the kernel adds. Then each card field the kind names, as text in a box written by the plugin, and, when the kind has one, the plugin's samples View in a sealed frame (`/samples`), where the plugin shows the email as some people will get it. Once decided, where the approval stands (active, changed, withdrawn, replaced) and how many emails went out under it; an active one has a Withdraw button for Owners and Marketers (`POST /api/approvals/:id/withdraw`). |
| `page_publish` (`GATE.publish`) | The address, the page it replaces (and whose it is), the title, the form settings (consent text, tags, thanks page), and the whole page as it will be served in a sandboxed frame |
| `http_send` (`HTTP.send`) | Method, URL, headers and body exactly as the gateway will send them, the name of the key the kernel adds (never the key), and the plugin's stated purpose next to the request |
| `request` (`APPROVALS.request`, `request_approval`) | Each item: text in full, links, before and after as a line diff, and uploaded files |
| `plugin_install`, `plugin_upgrade`, `plugin_uninstall` | Every permission with its consent text, websites, keys, events, workflows, contact fields, store kinds (each with its menu section, list columns, status and row actions), the `ui.json` pages placed in the menu, a theme (each colour in both modes as text, the fonts, the radius, and the kernel's sample in a sealed frame) and a layout, the validator's warnings (fixed colours and fonts in a View), and every file (in full, or as a line diff for an upgrade). A rollback says the data is not rolled back and lists newer migrations. An uninstall says what stops and what happens to the data. |

- **Gate cards in the list.** The list carries page cards without their documents. "Open it to review it" loads the full ticket (with its documents and digest); the decision form appears once it is open.
- **For installs and upgrades** the app computes everything from the two bundles itself with the contract's validator, and takes consent text from its own copy of `scopes.json`. The Approve button says how many new things the Owner consents to ("Approve and grant 1 new permission").
- **When Approve is offered.** Only when the app showed every part of the item in full (`approvalProblems`): a known payload kind with every field in the expected shape, a bundle that validates without hidden characters, a well-formed HTTP request, and the kernel running the same contract as the app (the `x-opensignoff-contract` header, docs/deploy.md section 1). Otherwise the card says why and keeps Reject and Request changes.
- **Decisions** are Approve, Reject and Request changes (which needs a comment). Each carries `shownDigest`, the digest of the payload the approver saw (section 4).
- **An approved item whose action failed** shows "Approved, but it failed" with the kernel's reason and the detail as quoted data, and says nothing will retry it. The person who approved gets a notice at the top of the inbox until they dismiss it.
- **Requested by you** lists, read only, what the user asked for and what their plugin actions queued, whatever their state.

## 3a. Sign-in, setup, team and MCP tokens

The app uses the kernel's identity and token routes (docs/kernel.md section 2, docs/mcp.md section 2); the kernel enforces every rule.

- **Who is signed in.** Every render of a page that needs a session calls `GET /api/me`; a `401` shows the sign-in form in place of the page. When the signed-in user changes, the app drops every cached view and one-time code.
- **Setup** (`#/setup`): setup token, name, email, password twice.
- **Team** (`#/team`, Owner): users with role and status, an invite form, New invite code, Disable and Enable (each with a confirm step that says what happens).
- **Accept an invite** (`#/invite`): the code is pasted into a field, never carried in the URL.
- **MCP tokens** (`#/tokens`, Owner): every token with its label, user, created and last used; create one for any active user; Revoke with a confirm step.
- **Shown once.** An invite code or MCP token is shown in a box until Done or the person leaves the page; it is held only in the page's memory, never in the URL, browser storage or the console.
- **The token card** shows the server address (`<this origin>/mcp`), Copy token and Copy address, and the steps to add it to Claude as a custom connector (docs/mcp.md section 6).

## 3b. Settings, the store and plugin pages

- **Settings, Business** (Owner edits, others read): the business name and address, which every email's footer carries; and the email sender (from address, name, reply-to), with whether email can be sent now.
- **Settings, Sending limits** (docs/kernel.md section 18).
- **The store screens** (`store-view.ts`): for every kind a plugin declares, a list (most recently changed first) and an editor made from the kind's fields: a text box, text area, number, checkbox, list of choices, date, or the id of a linked thing. Everyone reads; an Owner or a Marketer saves and deletes. Nothing here sends or publishes: that goes through a plugin's action and a sign-off.
- **A kind's `list`** (docs/store.md section 1). The table shows the name (a link to the editor), then the declared `columns` and the `status` field, then who made it and when it changed. With a `status`, buttons over the table (`#store-status`) filter the rows: All, then each value present. With `actions`, an Actions column holds one button per action (`#act-<action>-<id>`, labelled with the action's title, only for roles the action allows); pressing one runs the action with `{ id }` through `POST /api/plugins/<plugin>/actions/<action>` as the signed-in person, and the row shows what it returned, or the error (`#result-<id>`). A send or publish it asks for waits in the approval inbox as any other. The chosen tab and the row results last until the person leaves the store screens.
- **Board and cards** (issue #259). When the kind's list view (its own `list.view`, or the active layout's, as `GET /api/kinds` gives it) is `board`, the list is lanes (`#store-board`, `#lane-<n>`), one per value of the status field (a choice field's options in their order, empty lanes too, then other values present), each with its count, in place of the tabs; `cards` is a grid of cards (`#store-cards`) under the tabs. A card (`#row-<id>`) shows what a row shows: the name, the columns, who made it and when, its status line and its buttons.
- **A kind's `detail`** (docs/store.md section 1, issue #260). The editor shows the summary fields first (`#detail-summary`), then each group as a panel with its title and field count (`#detail-<n>`, closed unless the kind opens it), then the fields named nowhere under More (`#detail-more`, closed). A panel holding a required field is shown open. A closed panel keeps its inputs, so Save keeps what is in it. A kind without `detail` lists every field.
- **A thing's preview** (docs/store.md section 8). A kind that names a `preview` View shows it below the form of a saved thing (`#thing-preview`), in one sealed frame (`preview-frame`) that fills the content width (the window minus the menu column; this screen lifts the page's usual maximum width) and is as tall as the window under the header, at least 420 px. The core adds no toggles, modes or sizes: the plugin's View decides its own layout. A new thing shows "Save it to see the preview." A kind without a `preview` shows none, and an `html` field is a monospace text area.
- **Plugin pages** (`plugin-view.ts`): each page of a plugin's `ui.json`, its components rendered as in section 2.

## 3c. Contacts

- **People** (`#/contacts`): search by name or email; "Add a contact" (name, email, phone) adds a contact and never changes one: an email or phone a contact already has opens that contact.
- **A contact's page**: details with Edit (name, email, phone); the fields plugins keep, as text, each under its plugin's name; the marketing email consent state, who recorded it, how and when, and whether the address is on the suppression list; buttons to record what the person said (a stop, or, by role, that they agreed); and for an Owner, Delete on request after a confirm step.
- **Owner tabs**: Deletions, Do-not-contact (check an address, remove it after a confirm step, past removals) and Suppressions (each entry with its reason, date and contact, and Remove after a confirm step).

## 3d. Activity

Issue #261, docs/kernel.md section 24 (`activity-view.ts`).

- **The Activity screen** (`#/activity`): each record's start time (UTC, labelled so), what it is and its plugin, its state, its progress and message (a failure's in plain words), and a link where there is more (the approval list).
- **A store row** shows, under the thing's name, its newest record (`#activity-<id>`): "Running: 3 of 4, Importing", "Waiting: 1 of 3 sent, the rest tomorrow", "Waiting: Waiting for approval".
- **A row's action** that returns `{ started }` answers "Started"; a sign-off ticket answers "Asked for approval"; an error is shown as an alert.
- **Polling.** The app asks again every 5 seconds only while something moves (queued or running), never for work that only waits, and never while the page is hidden (it asks once when the page is shown again). A poll reads `GET /api/activity/summary`, and the list only on the Activity screen, or on a store list the records of the rows shown (`?item=` per row), and changes the badges, the notices, each row's status and the Activity list by their ids; the rest of the page stays as it is.
- **Notices.** When work a person started ends, a notice sits at the top of every page (`#activity-notices`) until they dismiss it.

## 3e. Themes and layouts

Issue #259, docs/kernel.md section 26 (`appearance-view.ts`, `nav.ts`, `menu.ts`).

- **The theme applies everywhere.** `index.html` links `/api/theme.css` (`#os-theme`) after the app's own stylesheet. `shell.css` keeps every design value in an `--os-*` custom property, with the app's own look as its value (the same values as `contract/v0/theme.ts`; a test keeps them equal), and the names its rules use (`--bg`, `--card`, `--accent`, `--radius`, the fonts and heading sizes) point at them, so a theme changes colours, fonts, sizes and radius on every screen, approvals included, in light and dark. It can hide or move nothing: a value has a type and nothing else. Plugin Views get the same variables in their frames.
- **Settings, Appearance** (`#/settings/appearance`): a Theme and a Layout choice, each "The app's own" or an installed plugin that declares one. An Owner saves; the app then asks for the stylesheet again and draws the menu and Home with the new layout. Others read.
- **Light or dark, per person** (issue #277). Every role picks, on the same screen, "The theme's default" (naming the theme's `mode`, or the app's: follow the device), Light, Dark or "Follow this device". The choice is kept in this browser (`localStorage`, `appearance-view.ts` `modeStore`) and nothing is sent to the kernel; `app.ts` puts it on the page's root as `data-mode` when it starts, signed in or not. `shell.css` holds the app's dark values twice, under `prefers-color-scheme: dark` for a root without `data-mode="light"` and for `data-mode="dark"` (a test keeps the two equal); `/api/theme.css` does the same for a theme, with its `mode` deciding a root with no choice. Plugin View frames follow the theme's mode and the device, not the person's choice. The stored choice is applied by the app's script, which loads after the page, so a page can show the default for a moment first.
- **The rest of the skin** (issue #277). `shell.css` points its rules at the theme's other values: waiting and pending badges and counts at `--os-warning` and `--os-warning-soft`; input and button borders at a theme's `borderStrong` (`--field-line`, set only by a theme that has one) and button hover borders at `--os-border-strong`; primary buttons (and Home's "waiting" link, which takes the button height too) at `--os-primary` and `--os-on-primary`; menu rows, buttons, inputs and table cell padding at the density's `--os-row-menu`, `--os-row-button`, `--os-row-input` and `--os-cell-pad`; the content column at a theme's `canvas` (`--canvas-bg`, set only by a theme that has one; `--os-canvas` is the surface otherwise); ink buttons hover toward the background (`--primary-mix`); and, with the app's own values as fallbacks, letter-spacing at `--os-tracking-heading` and `--os-tracking-body`, digits at `--os-numbers`, and badge and input corners at `--os-radius-small`.
- **Layout.** The active layout orders the menu's areas and gives them icons, picks the plugin cards on Home and their order (the kernel's cards stay first), and may show a kind's list as a board or cards (section 3b).
- **The install card** shows a bundle's theme: each colour of both modes as text (the optional ones when set), the fonts (and whether they load from Google Fonts), the radius, the rest of the skin in words ("Dark by default", "primary buttons in the text colour", "compact rows, buttons and inputs"), the logo, and the kernel's sample of the app in light and dark in a sealed frame (`/api/theme/sample`); a theme the validator refuses gets no sample. A layout: its areas in order, its Home cards and list views. And the validator's warnings, such as "3 fixed colours; this screen may not follow your theme". Only a first install says the theme or layout becomes active; an upgrade says it does not change which is active. The card itself, its decision buttons and Settings, Appearance stay in the kernel's own fonts, whatever the theme names.

## 3f. Plugin icons and the Plugins grid

Issue #270, docs/contract.md section 2 (`icon.ts`, `plugins-home.ts`, `plugin-view.ts`).

- **An icon is only ever an image.** The app shows a plugin's `icon.svg` or `icon.png` as `<img>` of a kernel address: `/api/plugins/<name>/icon?v=<version>` for an installed plugin, `/api/approvals/<id>/icon` on an install or upgrade card (the ticket's own bundle). Never inline SVG, never a `data:` URL, so the page's CSP (`img-src 'self'`) stays as it is; `pluginIcon` makes an image only of those two address shapes. The kernel serves the icon with `nosniff` and `content-security-policy: default-src 'none'; sandbox`, so the file opened on its own runs and loads nothing either.
- **No icon: a tile of initials.** The first letters of the first two words of the plugin's name (or two letters of one word), on one of four pairs of the theme's values picked from the plugin id (`.plugin-icon.tone-0` to `tone-3`: accent and on-accent, accent-soft and accent, success-soft and success, fill and text), so it follows the theme in light and dark.
- **The Plugins grid** (`#plugin-grid`): one tile per plugin (`#plugin-<name>`), the icon at 128 px, the name under it, the version, and for an Owner a badge for "Update waiting" (an upgrade waits for sign-off) or "Failing" (a failed workflow run or approved action in its log in the last day). The tile opens the plugin's own page. Up to 600 px wide the grid is three across and the icon takes its column's width; wider, as many 160 px columns as fit.
- **The plugin's own page** has the icon (48 px) by its name, and, for an Owner only (the kernel gives the scopes and the log to Owners), a folded panel, "About this plugin" (`#plugin-about`): every permission with its consent text (`#plugin-permissions`), the newest 20 lines of the plugin's log (`#plugin-log`, loaded when the panel opens) and Uninstall (moved here from the Plugins page; the same sign-off and kept-data choice as before).
- **The install and upgrade card** shows the bundle's icon with the plugin's name always under it (`#bundle-icon`, in the plugin's dashed box), or the initials tile and "No icon"; an upgrade says "A new icon", "A changed icon" or that it is removed. The Files list shows `icon.svg` as text like any file; `icon.png` is base64 and is not printed. A new or changed icon needs no new consent.

## 4. Kernel API the shell calls

The shell's API is part of the kernel's `/api` (docs/kernel.md section 3 lists every route and its access). It is not part of the plugin contract: plugins never call it. `src/shell/client.ts` holds the shell's types for it; `scripts/fixtures/fake-kernel.ts` answers it for the app's own tests.

- **Errors**: `{ "error": { "code", "message", "issues"? } }`. The app shows `message`, and `issues` as a list.
- **`GET /api/plugins`**: the installed plugins (name, display name, version, the icon's address or null; for an Owner, `updateWaiting` and `failing`). **`GET /api/plugins/:name/ui`**: the plugin's `ui.json` and icon, and for an Owner its scopes. **`GET /api/plugins/:name/icon`** and **`GET /api/approvals/:id/icon`**: an icon (section 3f). **`GET /api/plugins/:name/log`** (Owner): the plugin's log.
- **`POST /api/plugins/:name/actions/:action`**: `{ input }`, answered `{ result }`. A command that sends or publishes answers the plugin's ticket. The answer carries a `Server-Timing` header (docs/loader.md, "Speed of a call").
- **`POST /api/plugins/:name/queries`** (issue #266): `{ sources }`, 1 to 20 query action names, answered `{ results: { <source>: { result } | { error: { code, message, issues? } } } }`. The kernel runs them side by side in one supervisor call, each with `{}` as input and the checks of the action route; a command, an unknown action or a failure is that source's error and the others still answer.
- **`GET /api/approvals?state=&plugin=&view=`**: `{ approvals: [{ approval, digest }] }`, newest first; `view=requested` for the read-only tab. Gate payloads come without their documents.
- **`GET /api/approvals/:id`**: one ticket in full, with its digest, and for a send approval its `standing`.
- **`GET /api/approvals/:id/samples`**: an `email_item` ticket's samples View for its item, for a frame, under a View's CSP. **`POST /api/approvals/:id/withdraw`** (Owner, Marketer): withdraws an active send approval and returns the ticket.
- **`GET /api/approvals/:id/content`** and **`/content/bare`**: the document of a `page_publish` ticket, for a frame. CSP `sandbox; default-src 'none'; img-src * data:; media-src * data:` and styles and fonts from any address, or none for `/bare`; `form-action 'none'; base-uri 'none'`; `referrer-policy: no-referrer`.
- **`POST /api/approvals/:id/decision`**: `{ decision: "approve" | "reject" | "request_changes", comment?, shownDigest }`. The kernel builds the payload again from the stored request and refuses with `409 approval.changed` when the digest differs, and `400 digest.required` for Approve without one.
- **The digest** (`src/shell/digest.ts`, used by both sides): SHA-256 over canonical JSON of the payload (keys sorted, no whitespace).
- **`GET /api/activity?item=`**: `{ activity, running }`; **`GET /api/activity/summary`**: `{ running, moving, notices }`; **`POST /api/notifications/:id/read`** dismisses a notice (docs/kernel.md section 24).
- **`GET /api/store/:kind/:id/view`**: a kind's preview View for one thing, for a frame, under a View's CSP (docs/store.md section 8).
- **`GET /api/appearance`**, **`POST /api/appearance`** (Owner), **`GET /api/theme.css`** (public) and **`GET /api/theme/sample`**: the active theme and layout, the Owner's choice, the app's stylesheet and a theme's sample (docs/kernel.md section 26).
- **`GET /api/files/:id`**: a file of the workspace's store, with `x-content-type-options: nosniff` and `content-security-policy: default-src 'none'; sandbox`; non-images are downloads. **`POST /api/files?name=`**: a plugin form's `file` field uploads the chosen file here (the body is the file) before it runs the action with the new id. A sign-off card lists the files its page or email uses (`files`), each as a thumbnail or a name with its type and size (`src/shell/files-view.ts`).
- **Every response** carries `x-opensignoff-contract`, the contract digest the kernel was built with. The app sends its own; a state-changing request that names another digest is refused with `409 contract.mismatch`.

## 5. The fixture kernel

`scripts/fixtures/fake-kernel.ts` answers the API above with fixed data for the app's own tests and for a look in a browser (`npm run shell:fake`; run by hand it takes a port and a role, for example `node scripts/fixtures/serve-fake-kernel.ts 8790 marketer`). It is not the kernel. `scripts/first-run.test.ts` and the kernel tests drive the app against the real kernel.

## 6. Tests

`scripts/shell.test.ts` renders every view against the fixture with a small DOM stand-in and checks: routes and the menu by role; that plugin text is always a text node and hidden characters show as markers; that only sandboxed frames of the allowed paths can be made; the components and their error boxes; every approval card and when Approve is offered; the summary-first card (headline, samples, warnings and buttons outside closed panels, approved with none opened), `Summary`, `Section` and form groups, a kind's detail layout, and the install card's warning for a long flat list; the Plugins grid (an icon from the kernel's address, the initials tile, badges, three across in the CSS at phone width), the plugin's About panel (permissions, log, uninstall) and the icon with the name under it on install and upgrade cards (issue #270); the digest sent with a decision; the store screens and a kind's preview frame; a row button's busy state and its answer in place, row status and the Activity screen, polling only while something moves and never while hidden, and the notice of ended work; contacts and their tabs; and the built files (no inline scripts or styles, the CSP in `_headers`).
