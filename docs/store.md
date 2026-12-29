# One store, one gate

The kernel has one store for things people and plugins make (a template, a list, a note, a product), and one gate for what leaves the system (an email, a page). The kernel gives no kind of thing a meaning of its own: every kind comes from a plugin. What a thing is for, and when it is sent or published, is the plugin's code, and every send or publish goes through the gate with a person's sign-off.

| File | What it is |
|------|------------|
| `worker/kernel/kinds.ts` | A kind and its fields, the field checks (pure: the kernel, the preview and the tests load it) |
| `worker/kernel/things.ts` | The store as the app, MCP and plugins use it: kinds from installed plugins, create, change, list, read, delete |
| `worker/kernel/store.ts` | The store's tables; only this module reads or writes them |
| `worker/kernel/sends.ts`, `pages.ts`, `forms.ts` | The gate (section 4); approvable items and sending under them (section 9) |

Tests: `scripts/display-slots.test.ts`, `scripts/card-sanitizer.unit.test.ts` and `scripts/shell-slots.test.ts` (display slots: cards, the main view, code fields and the empty state, issue #301, section 10), `scripts/kind-extras.test.ts` (a kind's stats, related records, detail actions and actions with input, issue #289), `scripts/slim-core.test.ts` (plugins for templates, campaigns, a page and a thank-you automation, written as an AI client would, use the store and the gate), `scripts/approvable-kinds.test.ts` (section 9), `scripts/thing-preview.test.ts` (section 8, and a kind's `menu` and `list`), `scripts/shell.test.ts` (the menu sections and the list screen), `scripts/kernel.test.ts`, `scripts/contract.test.ts`.

## 1. Kinds

A kind is declared in a plugin's manifest under `store.kinds` (docs/contract.md section 3) and named `<plugin>.<name>`. A plugin that holds `store.write` may declare up to 10 kinds. `GET /api/kinds` and MCP `list_kinds` list every kind of every installed plugin, empty until a plugin declares one.

Each kind has a title, a plural, an optional description and up to 30 fields. Field types: `text`, `longtext`, `html`, `json`, `number`, `boolean`, `date`, `choice`, `link`, `image`, `file` (issue #350: the id of any file the workspace keeps). Every write is checked against the kind as installed now: required fields, types, lengths, choices, that a link points at an existing thing of the right kind, and that an image field holds the id of a raster image the workspace keeps (a file field, of any file it keeps).

**Image fields** (added since 0.7, issue #288). The value is a file's id (docs/kernel.md section 25), and only a PNG, JPEG, GIF, WebP or AVIF image is accepted. The app's form shows the image, a picker over the workspace's images with a search by name, an upload (the file is uploaded first, as a plugin form's file field does, and its id saved), and Remove; a thing's summary and a list column show it as a thumbnail. `STORE.get` gives the id and `MEDIA.get` resolves it (scope `media.read`). A plugin reads image fields on its own kinds, and on other plugins' kinds only while it holds `media.read` (issue #316): without it, `STORE.get` and `STORE.list` leave them out of other plugins' things. Showing them needs no scope, because the app shows them. When an item of an approvable kind is asked for, the files its image fields hold are on the card with the files its text uses, and the yes makes them public.

### Where a kind appears, and what its list shows

Three optional declarations on a kind, all for the app; none changes what the store keeps or who may do what.

- **`menu: { section, order? }`** puts the kind's list in a top-level menu section with that label, so templates, segments and campaigns from several plugins can sit under one "Marketing". The same label from any plugin, in any case, is one section, shown as the first one spelled it. Only kinds go in sections: a `ui.json` page manages the plugin itself and has no `menu`. User data appears only inside the app's own screens, through the mounts the contract declares: kinds, and file and contact fields and actions (docs/contract.md section 6, issues #287 and #295). Where sections go and how they sort: docs/shell.md section 1. A kind without `menu` stays under "From your plugins".
  - The label is plain text, 1 to 40 characters, with no hidden characters (controls, bidi controls, zero-width characters, line separators, variation selectors) and no spaces at either end: the validator refuses the same characters the app shows as markers (`contract/v0/hidden.ts`, used by both). The app's own section names (Home, Contacts, Media, Approvals, Activity, Plugins, Settings) are refused in any case, so no plugin area passes for one; any other label is allowed. The app shows it as text.
  - `order` is a whole number from 0 to 1000.
- **`list: { columns?, status?, actions? }`** is what the kind's list shows besides the name, who made it and when it changed:
  - `columns`: up to 8 of the kind's own field names, each a column after the name.
  - `status`: one of its field names. The list shows it as a column, and tabs above the table: All, then each value present on the page (a choice field's values in the order of its options). The list is the 50 most recently changed things, so the tabs filter those.
  - `actions`: up to 4 names of the plugin's own actions. Each is a button on every row, labelled with the action's `title`, shown only to the roles the action allows. Pressing it runs the action through the plugin action route (`POST /api/plugins/<plugin>/actions/<action>` with `{ "input": { "id": "<the thing's id>" } }`) as the person who pressed it. The row then shows what the action returned, or why it failed. An action that asks to send or publish returns its ticket, and the send waits for sign-off as any other.
  - `view` (added since 0.7, issue #259): `table` (the default), `board` (one lane per value of the `status` field, a choice field's options in their order, each card with the row's name, columns, status line and buttons; the lanes take the tabs' place) or `cards`. A board needs `status`. The active layout (docs/kernel.md section 26) may choose another view for any kind; a board for a kind without a status stays a table. `GET /api/kinds` gives the view in force.
  - `cover`, `meta`, `people` (added since 0.7, issue #288), for cards and boards:
    - `cover`: one of the kind's `image` fields, shown at the top of each card at 16:9 (`object-fit: cover`, the theme's radius and canvas); smaller on a board. A card with no image, or whose image was deleted, shows a quiet placeholder with the icon of the kind's menu area.
    - `meta`: up to 3 of the kind's `choice`, `date`, `number` or `link` fields, each a small chip on the card (a link shows its target's name, or "(gone)").
    - `people`: a `json` field holding a list of contact ids, shown as a stack of up to 3 avatars (initials) and "+N"; or a `number` field, shown as a count.
    - `GET /api/store/:kind` and `GET /api/store/:kind/:id` add `refs`: the details of each image a thing holds (a file not there is gone), the names of the things the meta links point at, and the names of the first 3 people of each thing, so a page of cards needs no request per card.
  - The validator refuses a column or a status that is not one of the kind's fields, a board without a status, and an action the manifest does not declare (`manifest.store`), a `cover` that is not an image field, a `meta` field of another type, a `people` field that is neither json nor number, and a bad label (`manifest.menu`). An action's `inputSchema` is a closed object, so an action used on a row needs an `id` property.
- **`menu.under`** (added since 0.7): the short name of another of the plugin's kinds in the same section. The kind has no entry of its own: it is a tab on that kind's list. Use it for what belongs to something people already look for, such as email footers under Templates. An `under` that names itself, a kind without an entry, or one that is itself under another is refused (`manifest.menu`).
- **Menu areas** (issue #259). A section is an area of the menu with an icon, and it folds. The app suggests Marketing, Sales, Ads, Analytics, SEO, Content and Operations (`MENU_AREAS` in `contract/v0/theme.ts`, each with its icon); pick one of those before naming a new one, which becomes an area of its own with a generic icon. The active layout may order the areas and give them icons.

- **Display slots** (added since 0.7, issue #301, section 10): `list.card`, a query action that draws each thing's card; `list.empty`, a View shown while the list has no things; `detail.view`, a View that is the main content of a saved thing's screen (the form moves behind Edit); `detail.panel` (issues #318 and #324), one of the plugin's `thing.panel` experiences that a saved thing opens on, under the app's own header; `detail.code`, fields edited only behind the `</> Code` button.

- **`detail: { summary?, groups? }`** (issue #260) is how one thing's screen is laid out: `summary`, up to 5 of the kind's field names, shown first; `groups`, up to 8 of `{ title, fields, open? }`, each a panel that folds, closed unless `open`; the fields named nowhere come last, under More, closed. A panel holding a required field is shown open, so nothing a save needs is hidden. The layout is for the app only: a change to `detail` alone needs no consent again, except adding or changing `detail.view` (section 10). Lead with what a person looks at first and fold the rest. A name that is not a field of the kind, or a field named twice, is `manifest.store`. A kind with more than 6 fields and no `detail` gets a warning on the install card and from `validate_plugin` (`layoutWarnings`), never a refusal.

- **Stats, related records and actions with input** (added since 0.7, issue #289). Display only: none gives the plugin new access, and a change to `stats` or `detail` alone needs no consent again (`detail.view` aside, section 10).
  - **`stats: ["<StatCard id>", ...]`**, up to 4 ids of the plugin's StatCards in `ui.json` (on a page or, added since 0.7, issue #467, in its `components` list, which is shown only where a kind or an approval names it; docs/contract.md section 6), shown as stat cards above the kind's list. They run their `source` queries in one request (`POST /api/plugins/<plugin>/queries`) as the signed-in person, as Home does; a StatCard with `home: true` still shows on Home too. An id that is not a StatCard of the plugin is `manifest.store`.
  - **`detail.related: [{ title, source, columns, empty? }]`**, up to 4 tables under a saved thing's groups. `source` is one of the plugin's query actions whose `inputSchema` has an `id` property (else `manifest.store`); the app calls them in one request with `{ "input": { "id": "<the thing's id>" } }` on the same route, as the signed-in person with the plugin's own scopes, and shows each one's `{ rows }` as a table of `columns` (`{ field, label, format? }`, as a DataTable's), 10 rows a page, or `empty` when there are none. A row may carry `contactId`: the kernel answers `contacts`, the ids among them that are real contacts, and only those rows link to `#/contacts/<id>` from their first cell. Nothing about the contact is added to the rows or given to the plugin. With an input, the route takes only `{ id }`.
  - **`detail.actions: ["<action>", ...]`**, up to 4 of the plugin's actions, buttons on a saved thing's screen under its facts, called with `{ id }` like a row's, shown only to the roles the action allows.
  - **An action's `input: [fields]`** (on the action in `manifest.actions`), up to 10, with a kind's field types (`text`, `longtext`, `html`, `json`, `number`, `boolean`, `date`, `choice` with `options`, `link` with `to`, and `image` (issue #288: the id of a raster image in the workspace's files, chosen in the dialog with the image field's picker); their own list, so a type added to kinds later is not an input until the app asks for it). Each is a property of the action's `inputSchema`, never `id`, and `required: true` where the `inputSchema` requires it (else `manifest.action-input`). Run from a row or a detail screen, such an action's button ("Move…") opens a modal dialog with one input per field; the app checks the values, leaves out empty optional ones, and calls the action with `{ id, ...input }`. A link input's `to` follows a kind's link field rule (one of the plugin's kinds, or a full `<plugin>.<name>`). The kernel checks every value against its field type (`kinds.ts` `actionInputProblems`, the same checks as a store write), leaves out an empty optional one (`""` or null) and refuses an empty required one, then checks the `inputSchema`, that an image names a raster image the workspace keeps (the image field's check; files are the workspace's, so in a preview too: the made-up id a preview's `MEDIA.import` returns is not a file, so a preview cannot use it as an image input), and that a link names a thing of its kind that exists (in a preview, only an id the preview's store made, `preview-<uuid>`: a preview reads no real thing), before the plugin is called, from any caller: a bad value is `400 input.invalid` with an issue per field, and the dialog stays open showing them.

`GET /api/kinds` gives all three: `menu` and `detail` as declared, and `list` with `columns`, `status`, and each action as `{ name, title, roles? }`. Since issue #289 it also gives `stats`, `detail.actions` resolved as the list's are, and each action's `input` (a link input's `to` as a full kind name).

## 2. The store

Two D1 tables:

- `things (id, kind, owner, name, data, created_by, created_at, updated_by, updated_at, revision)`: `data` is the JSON object of the thing's fields. `owner` is the plugin that made it, or `core` when a person made it.
- `thing_links (from_id, field, to_id)`: one row per link field that holds an id, rewritten with every write, so "what points at this" is one indexed query.

A change may name the revision it read; if the thing changed since, it is refused as `409 thing.changed`. A thing's name is up to 120 characters; its data up to 64 KiB; a kind holds up to 1,000 things.

**Who may do what** (`/api`, MCP and the `STORE` binding alike):

| Who | Read and list | Create, change, delete |
|-----|---------------|------------------------|
| Owner, Marketer | every kind | every kind |
| Staff | every kind | nothing |
| A plugin with `store.read` | every kind | nothing |
| A plugin with `store.write` | every kind | things of its own kinds only |

Text a plugin wrote leaves the kernel wrapped as `untrusted_text` with source `plugin`; text a person wrote, with source `user`.

### API

| Route | Access | |
|-------|--------|---|
| `GET /api/kinds` | any role | every kind with its fields |
| `GET /api/store/:kind?text=&after=&limit=` | any role | the things of a kind, most recently changed first, 50 a page (at most 100) |
| `GET /api/store/:kind/:id` | any role | one thing, with what it links to and what links to it |
| `POST /api/store/:kind` | owner, marketer | `{ name, data }` |
| `POST /api/store/:kind/:id` | owner, marketer | `{ name?, data, revision? }`; `data` replaces the fields given, keeps the rest, and a key set to null is cleared |
| `POST /api/store/:kind/:id/delete` | owner, marketer | |

### The STORE binding

`STORE.list(kind, options?)` gives a kind's things, most recently changed first, with `next` to page on. Its options (`store.ts` `listOptionsProblem`):

- `text`: part of the name, at most 200 characters.
- `where` (issue #316): 1 to 5 data properties, each equal to a text, a number or true or false (`{ "status": "open", "featured": true }`). A property name is a plain identifier (a letter, then letters, digits or `_`, at most 40).
- `linkedTo` (issue #316): the id of a thing one of the kind's link fields holds.
- `after`: the `next` of the page before. `limit`: 1 to 100, 50 when left out.

Any other option, or one of these out of shape, is refused (`store.list-options: ...`), never dropped, so a list is never wider than the plugin asked for (issue #325). A preview's `STORE.list` checks the same options and reads nothing. `STORE.get(kind, id)` gives one thing or null.

### MCP

`list_kinds`, `list_things`, `get_thing`, `save_thing` (create, or change with `id`), `delete_thing`. Saving sends and publishes nothing.

### What happens to a plugin's things

Uninstalling keeps them with the plugin's kept database for 30 days, unseen while its kinds are gone. They are deleted with that database (the uninstall with "delete data", the Owner's delete, the expiry, a clean reinstall) and come back with a restore.

## 3. Links

A `link` field holds the id of another thing: one of the plugin's own kinds by its short name, or any kind by its full name. Links are live inside the store: a thing shows its target as it is now. A thing can be deleted while others link to it; reading them shows the link as gone. An approved item (section 9) is frozen by its digest, which covers its own name and data, not the things it links to: keep what is sent on the item itself.

## 4. The gate

What leaves the system goes through the gate with a person's sign-off.

| What | Stub | Who approves | Docs |
|------|------|--------------|------|
| Email: an item of an approvable kind (a one-time email, a campaign, an automation), approved once, then sent by the plugin to each person it covers | `GATE.ask`, then `GATE.send` | Owner or Marketer, once per item | section 9, docs/kernel.md section 21 |
| Publish a page | `GATE.publish` | Owner | docs/public.md section 6 |
| Receive a form post on a published page | (the public router) | the page's approval | docs/public.md section 7 |

Each has two checks:

- **Ask**, before a ticket exists: for email, the item's kind declares approval and is the plugin's, the audience resolves to at least one contact with an address, the business identity and sender are set; for a page, the content's shape and size, the path, the keep rules. A problem throws and nothing is queued.
- **Release**, after the yes, each time something leaves: for email, the item still approved and unchanged, the contact one it was approved for and not yet sent it, then per person the address still the contact's, the suppression list, consent for marketing (none on the do-not-contact list), the business unchanged, a channel connected, the daily limit; for a page, that the plugin still holds the scope and the path is still its own.

A plugin that builds a campaign therefore declares a campaign kind with `approval` whose items hold the content and the audience (contact ids or a contact search), asks for one item's approval, and once it is approved renders each person's email and sends it with `GATE.send`. The kernel never renders or interprets a template.

## 5. Plugins declare the kinds

A manifest field `store` (docs/contract.md section 3):

```json
"store": {
  "kinds": [
    { "name": "note", "title": "Note", "plural": "Notes",
      "fields": [
        { "name": "subject", "title": "Subject", "type": "text", "required": true, "max": 200 },
        { "name": "html", "title": "HTML", "type": "html", "required": true },
        { "name": "text", "title": "Plain text", "type": "longtext", "required": true }
      ] }
  ]
}
```

- Needs `store.write` (stub `STORE`: `list`, `get`, `save`, `delete`). Neither store scope needs approval: nothing in the store leaves the system.
- The install and update cards show the declaration. `validateUpgrade` reports a kind added, changed or removed, which needs consent again.
- The app gives every kind an entry in the sidebar, under its `menu` section or else under "From your plugins", a list and an edit screen built from its fields (section 1, docs/shell.md section 3b).
- A kind may add `"detail": { "view": "<View id>" }`, one of the plugin's Views, shown as a saved thing's main content (section 8), and the other display slots (section 10).

## 6. Email as HTML with a plain-text version

An email that goes through the gate has both parts, written by the plugin:

- **`html`**: the whole email, styles, images and fonts from any address, rendered by the plugin for one person. The kernel adds only its footer before the last `</body>`, and for marketing email the `os_s` marker (the send's id) on links to the business site (docs/kernel.md section 11). Added since 0.7 (issue #477): the email may place the footer itself, styled as it likes: `{{business.name}}` and `{{business.address}}` in text, and on marketing email `{{unsubscribe_url}}` as the whole quoted href of an `<a>` (`<a href="{{unsubscribe_url}}">Unsubscribe</a>`). The kernel fills them for each person and adds only the parts the email does not place; a placeholder anywhere else is left out. A plugin that fills its own values into the email (a name, a field) breaks every `{{` in them first (`&#123;{` in the HTML, `{ {` in the text), so no value becomes a footer placeholder.
- **`text`**: the plain-text version, for mail apps that show no HTML. The kernel adds the same footer as text, and fills the same placeholders anywhere in it (each part is checked apart).
- **Files** of the workspace's store are linked at `<public origin>/_os/m/<id>/v<n>/<name>` (the `publicPath` that `MEDIA.get` returns); the card shows the files the item's fields use, the ask pins each to its current version (every email sent under the approval names that version, issue #297), and approving it makes exactly those versions public (docs/kernel.md section 25), so put every file the emails use in the item. Refer to a file by its id; files from any other address are the plugin's choice.
- **The card** shows the item's card fields as text and, when the kind names one, the plugin's samples View in a sealed frame (section 9). The digest covers the card as shown.

## 7. A plugin's view

A component in `ui.json`, `View`, for something the other components cannot show (a preview of an email, a chart):

```json
{ "type": "View", "id": "preview", "title": "Preview", "source": "renderPreview", "height": 480 }
```

- `source` is a query action that returns `{ html }` (at most 200 KiB). The kernel runs it as the signed-in user and answers `GET /api/plugins/:name/views/:id` with the HTML as the plugin wrote it, under `content-security-policy: sandbox; default-src 'none'; img-src <app origin>/api/files/ <public origin>/_os/m/ data:; style-src 'unsafe-inline' data:; font-src <app origin>/api/files/ <public origin>/_os/m/ data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'` (the public origin only when the deploy has one) and `referrer-policy: no-referrer`. So a view runs no script, has no same-origin access and sends no form, and it loads images and fonts only from the workspace's files (the app's `/api/files/`, signed for a View, and the public file route an approved email or page links) and `data:`, and styles only inline or as `data:` (issue #428): a View is written from what the plugin can read when it is shown, and an image address on another host could carry that data out with no host on any card. An image or font on another host does not show in a View; put it in the workspace's files.
- A view only shows. Editing goes through a `Form`.
- A View that only a kind or an approval shows (its `detail.view`, `list.empty` or `card.samples`) goes in `ui.json`'s `components` list (added since 0.7, issue #467; docs/contract.md section 6), not on a page, so the plugin's own screen does not show it. It is served at the same route, read-only.

## 8. A thing's main view

The core renders no HTML of its own: showing a thing is the plugin's job. A kind that names `"detail": { "view": "<View id>" }` (docs/contract.md section 3; issue #301, which replaced the kind's `preview` with no alias) gets that View as the main content of a saved thing's screen, right under its title and actions, and the edit form moves behind an Edit button (docs/shell.md section 3b). A kind without one gets no view, `html` fields included: the field is a text area like any other.

- **One sealed frame**, the same as a View's (section 7): `sandbox` with no flags, so no script and no same-origin access, under the View's CSP, so images and fonts load only from the workspace's files and `data:` (section 7; issue #428), not from another host as they would in the email or page. `GET /api/store/:kind/:id/view` runs the View's source action with `{ id }`, the thing's id, as the signed-in user, any role.
- **The plugin decides how it looks.** The frame fills the content width (the window minus the menu column) and is as tall as the window under the header, at least 420 px; the document scrolls inside it. With no script in the frame it cannot tell the app its height, so this fixed height is the simplest honest choice. The core has no toggles, modes or sizes of its own. Any modes the plugin offers (a phone width, dark mode, the plain-text version) are its own: CSS such as `:target` links to anchors in its document, `details`, or media queries. Links that leave the document are not a way to switch modes: the frame's requests come from an opaque origin, so the app's `SameSite=Strict` session cookie may not go with them.
- **The thing as saved.** Unsaved text is not shown: the person saves, and the frame shows what was saved. A new thing has no view: its form is the screen.
- **Over MCP**, `get_thing` adds `view`, the address of the thing's screen in the app (`<origin>/#/store/<kind>/<id>`), for a kind with a `detail.view`.

| Route | Access | |
|-------|--------|---|
| `GET /api/store/:kind/:id/view` | any role | the kind's `detail.view` for this thing, for a frame |

A srcdoc frame would inherit the app's own CSP (`img-src 'self'; style-src 'self'`) and show the email without its images and styles, so every view is a kernel document.

## 9. Approvable kinds

What goes out is a one-time email, a campaign or an automation, and whichever it is, approving it is enough. The kernel does not know which: a plugin registers a kind that needs approval, and the kernel knows only that a person approved one item of it. Each person's email is the plugin's work, so values such as "Hi Ann" are rendered by the plugin.

**Sharing files instead** (issue #350). A kind with `approval.share` and the scope `gate.share` sends no email: approving one of its items lets the plugin give anyone a 15-minute link to exactly the versions of the files the item names (`GATE.shareLink`). Everything below about email, audiences, triggers and senders does not apply to it; the digest, the card's fields, ending on any change and Withdraw do. docs/contract.md section 3 (`approval.share`) and docs/kernel.md section 33.

**Telling the team instead** (issue #367). A kind with `approval.purpose: "internal"`, `approval.on` and `approval.team` emails the business's own people, not contacts: an Owner approves who is told (fixed addresses and roles) and the subject and text, and on each matching event the core fills them in from the event as plain text and sends them itself. It needs no consent and has no unsubscribe link; the plugin cannot send under it or change who gets it. docs/kernel.md section 35.

**Register.** A kind declares `approval` (docs/contract.md section 3), with the `gate.send` scope:

```json
{ "name": "campaign", "title": "Campaign", "plural": "Campaigns",
  "fields": [
    { "name": "subject", "title": "Subject", "type": "text", "required": true },
    { "name": "html", "title": "HTML", "type": "html", "required": true },
    { "name": "text", "title": "Plain text", "type": "longtext", "required": true },
    { "name": "audience", "title": "Audience", "type": "json", "required": true }
  ],
  "approval": { "purpose": "marketing", "card": { "fields": ["subject", "text"], "samples": "samples" }, "audience": "audience" } }
```

The audience field holds a list of contact ids or a contact search (`{ "tags": ["news"] }`, the `searchContacts` shape). An item that sends each time its trigger fires has `"on"` in place of `audience`: either a fixed event with its filter field (`"on": { "event": "form.sent", "filter": "trigger" }`, issue #276; any event of the trigger catalogue since issue #308, below) or a list of allowed trigger events with a field holding each item's `{ "event", "filter" }` (`"on": { "events": ["form.sent", "crm.contact.tagged", "crm.contact.created", "email.clicked"], "field": "trigger" }`). Either way it names one of the kind's `json` fields, and the install card lists the events the kind may trigger on.

**A flow** (issue #307). An item with a trigger may also name a json field holding a flow: `"approval": { ..., "on": { ... }, "flow": "flow" }`. The flow is a small graph of steps (send an email from one of the plugin's template items, frozen at the ask, wait, branch on an event or a contact detail, loop back with a `max`, end) that the kernel runs for each person the trigger fires for and sends exactly as the card shows it; the plugin sends nothing under it. docs/contract.md section 3 (`approval.flow`) has the shape and docs/kernel.md section 30 how it runs.

**The sender** (issue #258). The kind may name the field that holds who it is sent from, the same way it names the audience: `"approval": { ..., "sender": "from" }`, one of its `text` fields. The field holds the address of a sender identity (docs/kernel.md section 23): the app's form offers the ones the person may use, and an AI client reads them with `list_senders`. Empty, or with no sender field, the channel's default is used. Kinds without approval (templates, pages) have no sender, and publishing has none.

**Ask.** `GATE.ask({ item })` from the plugin, or `request_send_approval { id }` over MCP. The kernel:

- freezes a digest of the item (its name and data);
- reads the sender and freezes it: the identity the sender field names, or the channel's default. The identity must exist for the channel, and the people who created the item and last changed it must both be allowed to use it and still active (an item a plugin made or last saved may use only identities open to everyone); otherwise the ask is refused;
- resolves the audience to a fixed list of contacts now, with the plugin's own search rights (at most the recipient limit; a search that matches more is refused); contacts with no email address are left out, and ids whose contact no longer exists are skipped, both counted on the card;
- makes one card: the kind's card fields, the samples View in a sealed frame (`GET /api/approvals/:id/samples` runs the View's source with `{ id }`, the item's id, read-only: only the read stubs and `GATE.status`, so it cannot send, ask, emit, write to the store or the contacts, or reach the network; it can still write its own plugin database through `ctx.sql`), the audience whatever `card.fields` lists (the recipient count with the first few names, and the search criteria if the audience is a search), the purpose, the sender (and its Reply-To, when it has one; "the default sender" when it is the default), the business the footer names, and this sentence: "The plugin writes each email; opensignoff checks who it goes to and each person's consent, not the wording."

An approval has no expiry: it stays active until it is withdrawn, the item changes, or the plugin loses the kind, its `approval` or `gate.send`.

Approve, Reject and Request changes work as for any ticket; Owners and Marketers decide. The pending cap counts it like any send request.

**Send.** `GATE.send({ under, to, subject, html, text, purpose?, from? })`, one call per person. The kernel refuses (the call throws) unless:

- the item is approved, and its digest is unchanged: saving the item again ends the approval (state `changed`), pending or active;
- `to` is in the frozen list, or for an item with a trigger is the contact of the event being handled (section below);
- the plugin still holds `gate.send`;
- this item was not already sent to this contact, and is not waiting to go (for an item with a trigger, for this event). Only an email `sent`, `queued`, `sending` or `unknown` counts: one `skipped` (for example no consent yet), `failed` or `cancelled` frees the contact, so the plugin may send to them again, for example after they opt in or after a re-approval. Once per contact is per item, across approvals: approving an edited item again sends nothing twice to the people already sent it.
- a channel is connected and the business name and address are the ones approved; otherwise the send is refused before anything is recorded;
- `from`, when given, is the sender the item was approved with, and that sender is still an identity as approved (the default not changed in Settings) that the item's creator and last editor may use. Every email under the item goes from it; changing the sender field is a change to the item and needs a new approval.

The plugin writes each email; opensignoff checks who it goes to and each person's consent, not the wording.

Then every check for one person applies, as for any email: consent and stops for marketing, the suppression list, the do-not-contact list for marketing, the footer, the unsubscribe link and List-Unsubscribe headers on marketing, the daily limit (an email over it is `queued` for the next day), the pending cap at the ask. Links to the business site carry `os_s`, the send's id. Each email sent is a `message.sent` entry on the contact's timeline.

`GATE.status(item)` gives the latest approval's state and `unsent`, the contacts approved for and not yet sent it, so a plugin's send action loops over `unsent`.

**Items with a trigger** (issue #276). A kind with `"on": { "event": "form.sent", "filter": "<a json field>" }` has no audience; it names its trigger, and each of its items sends each time its trigger fires (a plugin may call it an automation, for example a thank-you). The trigger is data, not code: the core event, plus a filter, which for `form.sent` is a page path (`"/spring-sale"`), a list of up to 20 paths, or `"*"` for any form on the site. An empty field never means any form: the ask is refused.

```json
{ "name": "thanks", "title": "Thank-you", "plural": "Thank-yous",
  "fields": [
    { "name": "subject", "title": "Subject", "type": "text", "required": true },
    { "name": "html", "title": "HTML", "type": "html", "required": true },
    { "name": "text", "title": "Plain text", "type": "longtext", "required": true },
    { "name": "trigger", "title": "Trigger", "type": "json", "required": true }
  ],
  "approval": { "purpose": "transactional", "card": { "fields": ["subject", "text"] }, "on": { "event": "form.sent", "filter": "trigger" } } }
```

- **Ask.** The kernel freezes the trigger into the approval: `"*"`, or each path with the plugin that has a page live there now (a path with no live page is refused: publish the page first). The card shows it: "when someone sends the form on /spring-sale, published by plugin pages", or "when someone sends any form on your site", and that the plugin may email that person once per post and at most 3 posts a day. A plugin without `forms.read` and `crm.contacts.read` receives only the posts on its own pages, so the card says only that: a path whose page another plugin published is refused, and `"*"` is frozen with the plugin's own name ("any form on a page plugin X publishes") and matches only its own pages. The card's digest covers it, and the filter field is part of the item, so changing the trigger ends the approval like any other change: ask again.
- **Send.** Once an item is approved, a `form.sent` handler (or a workflow it starts) may send it to the contact of that post: the kernel reads the post from the call's causation chain, so only a `form.sent` posted after the approval counts, only its contact, and only when the post matches the frozen trigger: a path it names, on the page the plugin it was frozen with still has live (a page taken down stops matching; republished by another plugin, it does not match), or for `"*"` any page still live from the plugin that published it. The plugin must also still receive the post: its own page, or it holds `forms.read` and `crm.contacts.read`. Once per post. A transactional automation needs no consent.
- **An email already queued goes after a takedown.** Delivery (the daily limit can hold such an email for a day) does not check the trigger again. The post matched when it was handled, which is what the person approved; delivery still checks the approval, the item, the sender, the business, consent and the suppression list for every email, and withdrawing the approval or uninstalling the plugin cancels what is queued.
- **Who receives the post.** `form.sent` reaches every subscriber holding `forms.read` and `crm.contacts.read`, and the plugin that published the page with `gate.publish` alone. So keep pages and automations in separate plugins: a pages plugin publishes, and an automations plugin subscribes and names its trigger; either can be replaced without the other.

**The trigger catalogue** (issue #308, added since 0.7). `on.event` (or each entry of `on.events`) is any event that resolves to one person. When a kind uses `on: { events: [...], field: "trigger" }`, each item stores `{ "event": "<one of on.events>", "filter": ... }` in that field; at sign-off the kernel checks the event is on the kind's list, checks its read scope, freezes the trigger, and shows it in plain words on the card. The validator checks the read scopes of every core event a kind lists, a flow kind's included, as for a subscription (issue #324); another plugin's event is checked at sign-off against its emitter. The install and update cards list each event in plain words, the ones an update adds marked new. One table, kept in two places: the core's rows are the `coreEvents` of `contract/v0/scopes.json` that have `trigger`, and a plugin's rows are the events it declares in `events.emits` with `contact`. `triggerEntry` in `contract/v0/validate.ts` reads both; a row for a new event (#309's email events, for example) is one `trigger` entry in `scopes.json` and the kernel code that raises the event.

| Event | Read scope it needs | Filter (the item's filter field) | The person | Raised by |
|-------|---------------------|----------------------------------|------------|-----------|
| `form.sent` | `forms.read` and `crm.contacts.read` (its own pages: `gate.publish`) | `path`: a page path, a list of up to 20, or `"*"` | `contactId` | the core, when a visitor sends a form on a published page |
| `crm.contact.created` | `crm.contacts.read` | `"*"` only | `contactId` | the core, on every contact write that adds a contact |
| `crm.contact.tagged` | `crm.contacts.read` | `tags`: a tag, a list, or `"*"`; matches when the write added any of them | `contactId` | the core, on every contact write that adds tags (a new contact's tags included) |
| `crm.contact.untagged` | `crm.contacts.read` | `tags`, as above, for tags taken off | `contactId` | the core, on every contact write that removes tags |
| `crm.contact.field_changed` | `crm.contacts.read` | `fields`: `name`, `email`, `phone`, `notes` or `<plugin>.<field>` (a field an installed plugin declares), a list, or `"*"` | `contactId` | the core, on every write that changes a field of an existing contact |
| `email.clicked` | `crm.contacts.read` | `item`: the id of the item whose email it is, a list, or `"*"` | `contactId` | the core, on the first click on each tracked link of a marketing email (docs/kernel.md section 31) |
| `email.delivered` | `crm.contacts.read` | `item`, as above | `contactId` | the core, when a connected email provider reports a delivery (signed) |
| `email.bounced` | `crm.contacts.read` | `item`, as above | `contactId` | the core, when a connected email provider reports a bounce (signed), once per kind |
| `email.opened` | `crm.contacts.read` | `item`, as above | `contactId` | the core, when a connected email provider reports an open (signed); unreliable: trigger on clicks |
| `<plugin>.<event>` declared with `contact` | the emitter's `readScopes`, which then include `crm.contacts.read` | the payload's top-level string, number and boolean properties: `{ "<property>": value or [values] }`, or `"*"` | the property `contact` names | that plugin, with `EVENTS.emit` |

"Every contact write" is every path that changes a contact: the app (add, change, merge), MCP `save_contact`, any plugin's `CRM.upsertContact` and `CRM.setContactFields`, a form post and its keep rules. `CRM.upsertContact` and `save_contact` take `removeTags` (added since 0.7) to take tags off. An uninstall that drops a plugin's field values and a contact deletion raise none of these. The payloads carry field names, never values: a plugin reads only its own contact fields.

- **The filter.** The item's filter field holds `"*"`, a value or a list of values of the row's first filter field (`"vip"` for `crm.contact.tagged`), or an object of filter fields to a value or a list. An event matches when, for every field named, its payload value (or one of the values of a list field) is one of them. The ask refuses a field the row does not have, a value of the wrong type, a value with hidden characters, an empty field, and for `crm.contact.field_changed` a field no contact has. Frozen as `{ event, filter: "*" | { <field>: [values] } }`.
- **Who may use it.** The plugin subscribes to the event (`events.subscribes`), so it needs the read scope at validation (a core event) or at install (a plugin event, `manifest.event-scope-missing`). The ask checks again with the emitter installed then: a plugin event whose emitter is not installed or does not declare it with `contact`, or whose `readScopes` the plugin does not hold, is refused. At the send the kernel checks once more that the plugin still receives the event (`mayReceiveNow`); an emitter upgraded to need a scope the automation lacks stops it.
- **The card** says it in plain words, after "when": "a contact is added", "the tag "vip" is added to a contact", "the field "shop.level" of a contact changes", "plugin shop reports shop.visit about a contact, where kind is "class"". Values are quoted; a trigger the shell cannot put in words is unknown, and the card offers no Approve.
- **Any event: `on.events: "*"`** (issue #344, added since 0.7). A kind with `on: { events: "*", field: "trigger" }` lets each item name any event of the catalogue, the core's or any plugin's, also one installed later; the ask checks the event and its read scope exactly as for a listed one, and the install card says "any event of the trigger catalogue". `GATE.triggers()` (with `gate.send`, read-only) lists the rows the plugin may use now, each with the kernel's label, its filter fields and its emitter, so the plugin can offer them without knowing them in advance. A wildcard names no plugin, so it needs no `uses` entry.
- **The send** is as for `form.sent`: in the handler of the event (or a workflow it started), to the event's person, for an event raised after the approval, once per event.
- **Values the event carries** (issue #416, added since 0.7). An event may carry named values in its payload's `data`, declared by its emitter in `events.emits[].data` with a type each (`text`, `url`, `number`) and checked by the kernel at every emit (docs/contract.md section 3, `events`); `form.sent` carries its answers there, each as text. `GATE.triggers()` gives each row's `data`, so a plugin can check the names an item uses when it is asked for. The kernel only carries and checks the values: the plugin that sends under the item fills them in, as it fills in "Hi Ann", and they are as untrusted as the rest of the payload (a keyless website call or a form post means anyone typed them). A plugin never writes another plugin's contact fields to pass a value on.
- **No email when no email was typed** (issue #344, the rule `form.sent` has since issue #323, for every event). An event whose payload has `emailTyped: false` (a plugin declares it as a boolean in its `payloadSchema`; any other type is refused, `manifest.event-email-typed`) causes no email: `GATE.send` is refused when it is the triggering event or the root of the chain the triggering event is on, and a flow it started skips its email steps and runs the rest. The kernel checks those two events only.
- **The loop guard: cycle detection** (issue #322). Any event may fire any item, the plugin's own events included (its own write or emit, its own email's engagement, a tag its own flow added). The kernel refuses only a real cycle: a send of item X to person P (or a flow run of X for P) whose causing event already has X for P on its cause chain, its lineage (docs/kernel.md section 12, "Event loops"). The send throws, and the plugin's log gets one plain line (`send.cycle`, or `flow.cycle` for a flow). So an item's own email, its engagement and its `message.sent` timeline entry never send that item to that person again; item A's email may still start item B; and two automations that set each other off stop after one round. A handler still never receives an event its own handling caused (no echo, docs/kernel.md section 12). There is no per-item daily cap. A chain the plugin breaks itself (acting later from its own cron) is not seen; the Owner's ceiling (docs/kernel.md section 18) is the backstop.

**Withdraw.** An Owner or a Marketer withdraws an active approval: Withdraw on the card in the approval list, `POST /api/approvals/:id/withdraw`, or MCP `withdraw_approval`. Sending stops at once, queued emails included (they end `cancelled`). Uninstalling the plugin withdraws its approvals and cancels its queued emails, and so does an upgrade that drops `gate.send`, the kind, or the kind's `approval`. The approval list is where approvals are seen and withdrawn: each send card shows where its approval stands (`active`, `changed`, `withdrawn`, `replaced`) and how many emails went out under it.

| Route | Access | |
|-------|--------|---|
| `GET /api/approvals/:id/samples` | any role that may read the ticket | the kind's samples View for this item, for a frame |
| `POST /api/approvals/:id/withdraw` | Owner, Marketer | withdraws an active send approval; `409 approval.not_active` otherwise |

## 10. Display slots (issue #301)

The app owns the frame; a plugin may draw the content. Fields stay the source of truth, and nothing a plugin draws runs script. Five optional slots on a kind (docs/contract.md section 3, added since 0.7):

- **`list.card`**: a query action called with `{ "ids": [...] }`, up to 50 a call, answering `{ "cards": { "<id>": { "html" } } }`. The app asks once per page of the list (a list of 100 things is 2 calls), only in the cards and board views, and keeps each card by the thing's revision and the plugin's install (`build`, its version and install time) in a cache of 500 cards, the least recently used going first. A refused card is kept as refused; a failed call keeps nothing. Each card sits in the app's own frame: the name links to the thing, the row's buttons, status and who made it stay the app's, outside the card. A card that cannot be shown is the app's text card.
- **`detail.view`**: a View, the main content of a saved thing's screen (section 8). Adding or changing it needs the Owner's consent again. The form is folded behind Edit (open while the name or a required field is empty, or when the person left it open).
- **`detail.panel`** (issues #318 and #324): one of the plugin's `thing.panel` experiences on this kind (docs/contract.md section 6b). A saved thing opens straight on it: its tab first, Details one click away, and Details shown by itself if the panel fails. The app's own header stays above the tabs, on the panel and on Details alike: the thing's name, where its approval stands (an approvable kind, its latest approval: waiting for sign-off, approved, rejected, approval expired, approval withdrawn, changed since approval, asked again, or not asked for sign-off; `GET /api/store/:kind/:id` answers `approval: { state }` or null, with no approval id), Save and Delete. Under the panel the fields fold behind Edit in the same form, so Save keeps them. Adding or changing it needs the Owner's consent again. No experience may be titled "Details" or "Standard", in any case, so a plugin's tab cannot pass for the app's.
- **`detail.code`**: up to 10 fields, out of the summary, the groups and More, edited behind `</> Code` in a monospace text area, with the thing's id and the ids it links to, each with a Copy button. The panel opens when one of them is required and empty. The inputs stay in the form, so Save keeps them.
- **`list.empty`**: a View, in a sealed frame in place of the list while the kind has no things.

Every slot runs read-only: the card action, and a `detail.view` or `list.empty` View wherever it is drawn (its own frame or the plugin's page), and any View in `ui.json`'s `components` list (issue #467). A write to the store from one is refused. A slot View may sit on a page or in the `components` list (docs/contract.md section 6); the list is the place for it, since the plugin's pages manage the plugin itself.

### The card route

| Route | Access | |
|-------|--------|---|
| `POST /api/kinds/:kind/cards` | any role | `{ ids }`, 1 to 50 different thing ids; `{ build, cards: { <id>: { nodes, css } }, refused: { <id>: reason }, error? }` |

The kernel calls the action as the signed-in person, read-only (a write to the store is refused), and answers only for the ids asked for. `404 card.none` for a kind without `list.card`; a failed call is `error`, and the app shows text cards.

### The card sanitizer

`worker/kernel/card-sanitizer.ts` is the security boundary. It is built from the #75 page sanitizer: a strict tokenizer that refuses a card rather than repairing it, allow-lists only, and output that is the kernel's own serialization. The app never gets the plugin's HTML: it gets a tree (`[tag, [[name, value]], children]`, text as strings) and the card's CSS, builds it with `createElement` and `setAttribute` in a closed shadow root and adopts the CSS as a constructed stylesheet (so the app's CSP, `style-src 'self'; img-src 'self'`, stays as it is). The app checks the tree again against the same lists (`src/shell/card-host.ts`).

- **Size**: at most 20 KB, 500 elements, 32 deep. The check is linear in the card's size.
- **Text**: no control characters and no bidi embeddings, overrides or isolates (U+202A to U+202E, U+2066 to U+2069), written or as references.
- **Elements**: text, lists, tables, headings, `a`, `img`, `figure`, `details`, `time` and the like. No `script`, `style` (except one at the top level with no attributes, the card's CSS), `iframe`, `object`, `embed`, `form` or inputs, `base`, `meta`, `link`, `svg`, `math`, `template`.
- **Attributes**: `class`, `id`, `lang`, `dir`, `title`; `href` on `a`; `src`, `alt`, `width`, `height` on `img`; table spans; `datetime`; `open`. No `on*` and no `style`.
- **Links**: an `https://` address (no credentials, reserialized; opened in a new tab with `rel="noopener noreferrer"`) or an app route `#/store/...`. Values are never resolved against a base, so `//host`, `javascript:` (entity- or unicode-encoded too) and `data:` are refused.
- **Images**: only workspace files, `/api/files/<id>`. Outside hosts and `data:` are refused (the app's CSP has `img-src 'self'`).
- **CSS**: only `@media`, `@supports` and `@container`; selectors scoped to the card (no `*`, attribute selectors, `:has`, `::part` or `:host-context`); properties and functions from allow-lists; `position` only `static`, `relative` or `absolute`; a rule on `:host` sets only how the box looks (colours, backgrounds, fonts, text, border colour and radius), never its margin, padding, border width, offsets, size, display, stacking, overflow or shadow (`css.host`); the app also pins those and wraps the host in its own frame that clips it (`overflow: clip; contain: paint`); `var()` only of the theme's `--os-*` variables, and no custom properties set; `url()` only to `/api/files/<id>`; no `!important`, `expression(`, `@import`, `\`, `</` or comments in markup form.

Tests: `scripts/card-sanitizer.unit.test.ts` (the attacks), `scripts/display-slots.test.ts` (the validator, the route, 100 things in 2 calls), `scripts/shell-slots.test.ts` (the app).
