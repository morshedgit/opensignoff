# Admin app (the shell)

The admin app is the web UI for the Owner and the team. It shows the kernel's own sections (Home, Contacts, Approvals, Plugins, Settings), the menu sections plugins name (such as one Marketing section with kinds from several plugins), one entry for each kind of thing an installed plugin keeps in the store, and each plugin's own pages from its `ui.json`, rendered with the core components.

| Path | What it is |
|------|------------|
| `astro.config.mjs` | Astro config: static output to `dist/`, no adapter, no Vite plugins |
| `src/pages/index.astro` | The one static page. It holds the frame and loads `src/shell/app.ts`. |
| `src/shell/` | The app, in plain TypeScript with no framework |
| `src/styles/shell.css`, `src/styles/icons/` | All styles and the menu's icons. Plugins ship no CSS into the app. System fonts only, light and dark from the system setting, a menu column beside the page and a slide-in menu on a phone. |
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
| `#/store/<kind>`, `#/store/<kind>/<id>`, `#/store/<kind>/new` | A kind a plugin keeps in the store: its list and its editor (section 3b) |
| `#/plugins` | Installed plugins. Owners also uninstall here and see the kept data of uninstalled plugins, with "Delete now". |
| `#/plugins/<name>/<page>` | A page from the plugin's `ui.json` |
| `#/settings/business` | Owner: the business name and address every email's footer shows, and the email sender |
| `#/settings/sending` | Owner and Marketer: sending limits (Owners edit and see every change) |
| `#/team`, `#/tokens` | Owner: workspace users and invites; MCP tokens (section 3a) |
| `#/sign-in`, `#/setup`, `#/invite` | Sign in; create the first Owner with the setup token; set a password from an invite |

Every route but the last three needs a session.

**The menu** (`nav.ts`, `menu.ts`). Header: the business name over the word opensignoff. Then Home, Contacts and Approvals (with the number waiting). Then the sections plugins name: every store kind and `ui.json` page that declares `menu: { section, order? }` (docs/store.md section 1) is an entry under a heading with that label, and the same label from several plugins is one section. Sections follow in the order of their labels; in a section, entries sort by `order` (lower first, entries without one after), then by name (a kind's plural, a page's title). Each entry names its plugin on a second line. The kernel's own sections stay fixed: a plugin's label may not be one of them, and plugin sections always sit between Approvals and Plugins. Then, under "From your plugins", one entry per store kind with no `menu` (its plural, with the plugin named in its title). A page with no `menu` stays on its plugin's own screen (`#/plugins/<name>`, reached from Plugins), whose tabs list only those pages; a placed page opens from its section, under its label. Then Plugins and Settings (the first settings page the person may open; the settings pages show tabs to each other). At the foot, who is signed in and Sign out. Up to 800 px wide the menu slides in from a top bar; focus moves into it, the page behind it is `inert`, and Escape or the dimmed area closes it.

Tables scroll sideways in their own frame, so a wide table never makes the page wider than a phone. A name, email or phone number stays whole in a cell.

## 2. How the app renders

- **Plain TypeScript, no framework.** Renderers return a small node tree (`vdom.ts`); `dom.ts` turns it into DOM with `createElement`, `createTextNode`, `setAttribute` and `addEventListener`. There is no way to put an HTML string into the tree, so every string a plugin or a person wrote becomes a text node. Tests scan `src/` and the built JavaScript for HTML-parsing sinks.
- **Fixed tags and attributes.** No `script`, `style`, `object` or `svg`; no `on*` attributes and no `style`. `href` and `src` only for `http:` and `https:` URLs, same-origin paths and `#/` routes.
- **Sandboxed frames are the only frames.** `previewFrame` in `vdom.ts` is the one way to make one. Its source must be one of `/api/approvals/<id>/content`, `/api/approvals/<id>/content/bare` (a gate ticket's email or page), `/api/plugins/<name>/views/<id>` (a plugin's View), or a thing's previews (docs/store.md section 8): `/api/store/<kind>/<id>/html/<field>`, `/api/drafts/<kind>/<field>` and `/api/store/<kind>/<id>/view`. There is no `srcdoc`, and `sandbox` is fixed to the empty value. `dom.ts` checks both again and sets `sandbox` before `src`. The kernel serves those documents under a CSP with `sandbox` and `default-src 'none'`, so whatever the document holds runs no script, has no same-origin access and sends no form.
- **Validated before render.** `ui.ts` checks `ui.json` with the contract's own interpreter and `contract/v0/ui.schema.json`. A component that breaks its schema shows an error box naming the problem, and the rest of the page still renders.
- **Content-Security-Policy** (`public/_headers`): `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'none'`. The build has no inline scripts or styles.
- **One part of the page.** After a form or a button the app renders the page again, or, for a search box, only the list under it (`replaceById`), so the person keeps their caret and keyboard.

Components:

| Component | Calls | Shows |
|-----------|-------|-------|
| `Form` | The command `action` with the field values | One input per field. Required fields and options are checked before sending; the kernel checks the `inputSchema` again. On failure the kernel's message is shown and the typed values are kept. |
| `DataTable` | The query `source` with `{}` | `rows` as a table, `pageSize` rows a page |
| `Kanban` | The query `source`; `move` with `{ id, to }` | One lane per `lanes` entry; each card has a "Move to" control |
| `StatCard` | The query `source` | `field` of the result, with `format` |
| `View` | `GET /api/plugins/<name>/views/<id>` | The plugin's HTML as it wrote it, in a sandboxed frame, under a line naming the plugin (docs/store.md section 7) |
| `ApprovalCard` | `GET /api/approvals?plugin=<name>&state=<status>` | The tickets the plugin caused, with their state and a link to the inbox |

Values that arrive as contract wrappers are shown by their text. Hidden characters (controls, bidi controls, zero-width characters) in plugin text are shown as markers such as `<U+202E>` (`visible.ts`).

## 3. Approval inbox

Each card shows what will actually happen if it is approved, never a summary written by the AI or the plugin. The heading and metadata are written by the app from facts the kernel holds (the kind of request, the plugin id, the scope). Every string a plugin wrote sits in a dashed box tagged "Written by the plugin".

| Payload | The card shows |
|---------|----------------|
| `email_send` (`GATE.send`) | What approving does ("sends this exact email to each of the N contacts listed, one at a time, and to nobody else"), the subject, the purpose and what it means, the recipient count, how many were left out for having no email address, the first five recipients, the footer the kernel adds (the business name and address, and for marketing an unsubscribe link made for each person). Then the email twice, in two sandboxed frames: "As it is sent, with its styles" (`/content`) and "Without styles, as some mail apps show it" (`/content/bare`, every style refused). Then the text version. |
| `email_rule` (`GATE.rule`) | The same email views, and a notice: each time the event happens, this exact email goes to the contact the event names, with no further sign-off. |
| `page_publish` (`GATE.publish`) | The address, the page it replaces (and whose it is), the title, the form settings (consent text, tags, thanks page), and the whole page as it will be served in a sandboxed frame |
| `http_send` (`HTTP.send`) | Method, URL, headers and body exactly as the gateway will send them, the name of the key the kernel adds (never the key), and the plugin's stated purpose next to the request |
| `request` (`APPROVALS.request`, `request_approval`) | Each item: text in full, links, before and after as a line diff, and uploaded files |
| `plugin_install`, `plugin_upgrade`, `plugin_uninstall` | Every permission with its consent text, websites, keys, events, workflows, contact fields, store kinds (each with its menu section, list columns, status and row actions), the `ui.json` pages placed in the menu, and every file (in full, or as a line diff for an upgrade). A rollback says the data is not rolled back and lists newer migrations. An uninstall says what stops and what happens to the data. |

- **Gate cards in the list.** The list carries email and page cards without their documents. "Open it to review it" loads the full ticket (with its documents and digest); the decision form appears once it is open.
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
- **Code and Preview on the edit screen** (docs/store.md section 8). A kind with an `html` field or a `preview` View gets two toggles at the top of its form (`#store-toggles`): **Code | Preview**, and in Preview, **Landscape | Portrait**. Each mode takes the full content width (the window minus the menu column; this screen lifts the page's usual maximum width), never two narrow columns.
  - **Code**: the form, with each `html` field as a monospace text area. No frame.
  - **Preview**: a sealed frame per `html` field (`#preview-<field>`), then the kind's View (`#thing-preview`), one under the other. No text area: the form keeps every value in hidden inputs, so Save still saves what was typed. Landscape fills the width; Portrait is phone-wide (390 px, centred). A frame is as tall as the window under the header (at least 420 px).
  - **Switching** is a button in the form, so the app keeps what the form holds. Going to Preview keeps each `html` field that differs from the saved value as the person's draft (Owner and Marketer) and its frame shows the draft; otherwise it shows the saved value. The kind's View shows the thing as saved. A new thing shows "Nothing to show yet" until something is written, and the View once it is saved.
  - **Remembered** per browser in `localStorage` (`opensignoff.store.mode`, `opensignoff.store.shape`). Without storage, or when it refuses, the screen opens on Code and Landscape and the choice lasts the page.
- **Plugin pages** (`plugin-view.ts`): each page of a plugin's `ui.json`, its components rendered as in section 2.

## 3c. Contacts

- **People** (`#/contacts`): search by name or email; "Add a contact" (name, email, phone) adds a contact and never changes one: an email or phone a contact already has opens that contact.
- **A contact's page**: details with Edit (name, email, phone); the fields plugins keep, as text, each under its plugin's name; the marketing email consent state, who recorded it, how and when, and whether the address is on the suppression list; buttons to record what the person said (a stop, or, by role, that they agreed); and for an Owner, Delete on request after a confirm step.
- **Owner tabs**: Deletions, Do-not-contact (check an address, remove it after a confirm step, past removals) and Suppressions (each entry with its reason, date and contact, and Remove after a confirm step).

## 4. Kernel API the shell calls

The shell's API is part of the kernel's `/api` (docs/kernel.md section 3 lists every route and its access). It is not part of the plugin contract: plugins never call it. `src/shell/client.ts` holds the shell's types for it; `scripts/fixtures/fake-kernel.ts` answers it for the app's own tests.

- **Errors**: `{ "error": { "code", "message", "issues"? } }`. The app shows `message`, and `issues` as a list.
- **`GET /api/plugins`**: the installed plugins (name, display name, version, scopes). **`GET /api/plugins/:name/ui`**: the plugin's `ui.json`.
- **`POST /api/plugins/:name/actions/:action`**: `{ input }`, answered `{ result }`. A command that sends or publishes answers the plugin's ticket.
- **`GET /api/approvals?state=&plugin=&view=`**: `{ approvals: [{ approval, digest }] }`, newest first; `view=requested` for the read-only tab. Gate payloads come without their documents.
- **`GET /api/approvals/:id`**: one ticket in full, with its digest.
- **`GET /api/approvals/:id/content`** and **`/content/bare`**: the document of an `email_send`, `email_rule` or `page_publish` ticket, for a frame. CSP `sandbox; default-src 'none'; img-src * data:; media-src * data:` and styles and fonts from any address, or none for `/bare`; `form-action 'none'; base-uri 'none'`; `referrer-policy: no-referrer`.
- **`POST /api/approvals/:id/decision`**: `{ decision: "approve" | "reject" | "request_changes", comment?, shownDigest }`. The kernel builds the payload again from the stored request and refuses with `409 approval.changed` when the digest differs, and `400 digest.required` for Approve without one.
- **The digest** (`src/shell/digest.ts`, used by both sides): SHA-256 over canonical JSON of the payload (keys sorted, no whitespace).
- **`GET /api/store/:kind/:id/html/:field`**, **`GET /api/drafts/:kind/:field`**, **`GET /api/store/:kind/:id/view`**: a thing's previews for a frame, under a View's CSP; **`POST /api/drafts/:kind/:field`** `{ html }` keeps the person's draft (docs/store.md section 8).
- **`GET /api/assets/:id`**: an uploaded file, with `x-content-type-options: nosniff` and `content-security-policy: default-src 'none'; sandbox`.
- **Every response** carries `x-opensignoff-contract`, the contract digest the kernel was built with. The app sends its own; a state-changing request that names another digest is refused with `409 contract.mismatch`.

## 5. The fixture kernel

`scripts/fixtures/fake-kernel.ts` answers the API above with fixed data for the app's own tests and for a look in a browser (`npm run shell:fake`; run by hand it takes a port and a role, for example `node scripts/fixtures/serve-fake-kernel.ts 8790 marketer`). It is not the kernel. `scripts/first-run.test.ts` and the kernel tests drive the app against the real kernel.

## 6. Tests

`scripts/shell.test.ts` renders every view against the fixture with a small DOM stand-in and checks: routes and the menu by role; that plugin text is always a text node and hidden characters show as markers; that only sandboxed frames of the allowed paths can be made; the components and their error boxes; every approval card and when Approve is offered; the digest sent with a decision; the store screens and their preview frames; contacts and their tabs; and the built files (no inline scripts or styles, the CSP in `_headers`).
