# One store, one gate

The kernel has one store for things people and plugins make (a template, a list, a note, a product), and one gate for what leaves the system (an email, a page). The kernel gives no kind of thing a meaning of its own: every kind comes from a plugin. What a thing is for, and when it is sent or published, is the plugin's code, and every send or publish goes through the gate with a person's sign-off.

| File | What it is |
|------|------------|
| `worker/kernel/kinds.ts` | A kind and its fields, the field checks (pure: the kernel, the preview and the tests load it) |
| `worker/kernel/things.ts` | The store as the app, MCP and plugins use it: kinds from installed plugins, create, change, list, read, delete |
| `worker/kernel/store.ts` | The store's tables; only this module reads or writes them |
| `worker/kernel/sends.ts`, `pages.ts`, `forms.ts` | The gate (section 4) |

Tests: `scripts/slim-core.test.ts` (plugins for templates, segments and campaigns, written as an AI client would, use the store and the gate), `scripts/thing-preview.test.ts` (section 8, and a kind's `menu` and `list`), `scripts/shell.test.ts` (the menu sections and the list screen), `scripts/kernel.test.ts`, `scripts/contract.test.ts`.

## 1. Kinds

A kind is declared in a plugin's manifest under `store.kinds` (docs/contract.md section 3) and named `<plugin>.<name>`. A plugin that holds `store.write` may declare up to 10 kinds. `GET /api/kinds` and MCP `list_kinds` list every kind of every installed plugin, empty until a plugin declares one.

Each kind has a title, a plural, an optional description and up to 30 fields. Field types: `text`, `longtext`, `html`, `json`, `number`, `boolean`, `date`, `choice`, `link`. Every write is checked against the kind as installed now: required fields, types, lengths, choices, and that a link points at an existing thing of the right kind.

### Where a kind appears, and what its list shows

Two optional declarations on a kind, both for the app; neither changes what the store keeps or who may do what.

- **`menu: { section, order? }`** puts the kind's list in a top-level menu section with that label, so templates, segments and campaigns from several plugins can sit under one "Marketing". The same label from any plugin, in any case, is one section, shown as the first one spelled it. A `ui.json` page may declare the same (docs/contract.md section 6). Where sections go and how they sort: docs/shell.md section 1. A kind without `menu` stays under "From your plugins".
  - The label is plain text, 1 to 40 characters, with no hidden characters (controls, bidi controls, zero-width characters, line separators, variation selectors) and no spaces at either end: the validator refuses the same characters the app shows as markers (`contract/v0/hidden.ts`, used by both). Any other label is allowed, a kernel section's name too: plugin sections have their own place in the menu. The app shows it as text.
  - `order` is a whole number from 0 to 1000.
- **`list: { columns?, status?, actions? }`** is what the kind's list shows besides the name, who made it and when it changed:
  - `columns`: up to 8 of the kind's own field names, each a column after the name.
  - `status`: one of its field names. The list shows it as a column, and tabs above the table: All, then each value present on the page (a choice field's values in the order of its options). The list is the 50 most recently changed things, so the tabs filter those.
  - `actions`: up to 4 names of the plugin's own actions. Each is a button on every row, labelled with the action's `title`, shown only to the roles the action allows. Pressing it runs the action through the plugin action route (`POST /api/plugins/<plugin>/actions/<action>` with `{ "input": { "id": "<the thing's id>" } }`) as the person who pressed it. The row then shows what the action returned, or why it failed. An action that asks to send or publish returns its ticket, and the send waits for sign-off as any other.
  - The validator refuses a column or a status that is not one of the kind's fields, and an action the manifest does not declare (`manifest.store`), and a bad label (`manifest.menu`, `ui.menu` for a page). An action's `inputSchema` is a closed object, so an action used on a row needs an `id` property.

`GET /api/kinds` gives both: `menu` as declared, and `list` with `columns`, `status`, and each action as `{ name, title, roles? }`.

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

### MCP

`list_kinds`, `list_things`, `get_thing`, `save_thing` (create, or change with `id`), `delete_thing`. Saving sends and publishes nothing.

### What happens to a plugin's things

Uninstalling keeps them with the plugin's kept database for 30 days, unseen while its kinds are gone. They are deleted with that database (the uninstall with "delete data", the Owner's delete, the expiry, a clean reinstall) and come back with a restore.

## 3. Links

A `link` field holds the id of another thing: one of the plugin's own kinds by its short name, or any kind by its full name. Links are live inside the store: a thing shows its target as it is now. A thing can be deleted while others link to it; reading them shows the link as gone. Once a plugin hands content to the gate, it is frozen there: changing a thing afterwards changes nothing that goes out.

## 4. The gate

Three verbs. Each freezes what it is given, puts it on an approval card with the real content, and does it only after a yes.

| Verb | Stub | Who approves | Docs |
|------|------|--------------|------|
| Send one email to a list of contacts | `GATE.send` | Owner or Marketer | docs/kernel.md section 21 |
| A standing rule: on an event, email the contact it names | `GATE.rule` | Owner or Marketer, once | docs/kernel.md section 21 |
| Publish a page | `GATE.publish` | Owner | docs/public.md section 6 |
| Receive a form post on a published page | (the public router) | the page's approval | docs/public.md section 7 |

Each has two checks:

- **Ask**, before a ticket exists: the content's shape and size, the recipients or path, the business identity and sender for email, the keep rules for a page. A problem throws and nothing is queued.
- **Release**, after the yes, each time something leaves: for email, per recipient, the address still the contact's, the suppression list, consent for marketing, the business unchanged, a channel connected, the daily limit; for a page, that the plugin still holds the scope and the path is still its own.

A plugin that builds a campaign therefore keeps its template and its list in the store (its own kinds), finds the recipients with `CRM.searchContacts`, and calls `GATE.send` with the rendered subject, HTML and text. The kernel never renders or interprets a template.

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
- A kind may add `"preview": "<View id>"`, one of the plugin's Views, shown below a saved thing's form (section 8).

## 6. Email as HTML with a plain-text version

An email that goes through the gate has both parts, written by the plugin:

- **`html`**: the whole email, styles, images and fonts from any address. It goes out exactly as approved; the kernel adds only its footer before the last `</body>`, and for marketing email the `os_s` marker on links to the business site (docs/kernel.md section 11).
- **`text`**: the plain-text version, for mail apps that show no HTML. The kernel adds the same footer as text.
- **Images** a person uploaded are linked at `<public origin>/_os/a/<id>`; approving the email makes them public there (docs/public.md section 11). Images from any other address are the plugin's choice.
- **The card** shows the email twice, each in a sandboxed frame without scripts and without same-origin access (`GET /api/approvals/:id/content`): as it is sent, with its styles, and with every style refused (`/content/bare`), as some mail apps show it. Text a style hides in the first view shows in the second. The text version is shown under them. The digest covers the document and the text.

## 7. A plugin's view

A component in `ui.json`, `View`, for something the other components cannot show (a preview of an email, a chart):

```json
{ "type": "View", "id": "preview", "title": "Preview", "source": "renderPreview", "height": 480 }
```

- `source` is a query action that returns `{ html }` (at most 200 KiB). The kernel runs it as the signed-in user and answers `GET /api/plugins/:name/views/:id` with the HTML as the plugin wrote it, under `content-security-policy: sandbox; default-src 'none'; img-src * data:; style-src * data: 'unsafe-inline'; font-src * data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'` and `referrer-policy: no-referrer`. So a view runs no script, has no same-origin access and sends no form; images, styles and fonts load from any address.
- A view only shows. Editing goes through a `Form`.

## 8. A thing's preview

The core renders no HTML of its own: a preview is the plugin's job. A kind that names `"preview": "<View id>"` (docs/contract.md section 3) gets that View on a saved thing's screen, below the form (docs/shell.md section 3b). A kind without one gets no preview, `html` fields included: the field is a text area like any other.

- **One sealed frame**, the same as a View's (section 7): `sandbox` with no flags, so no script and no same-origin access, under the View's CSP, so images, styles and fonts load from any address, as they would in the email or page. `GET /api/store/:kind/:id/view` runs the View's source action with `{ id }`, the thing's id, as the signed-in user, any role.
- **The plugin decides how it looks.** The frame fills the content width (the window minus the menu column) and is as tall as the window under the header, at least 420 px; the document scrolls inside it. With no script in the frame it cannot tell the app its height, so this fixed height is the simplest honest choice. The core has no toggles, modes or sizes of its own. Any modes the plugin offers (a phone width, dark mode, the plain-text version) are its own: CSS such as `:target` links to anchors in its document, `details`, or media queries. Links that leave the document are not a way to switch modes: the frame's requests come from an opaque origin, so the app's `SameSite=Strict` session cookie may not go with them.
- **The thing as saved.** Unsaved text is not previewed: the person saves, and the frame shows what was saved. A new thing shows "Save it to see the preview."
- **Over MCP**, `get_thing` adds `preview`, the address of the thing's screen in the app (`<origin>/#/store/<kind>/<id>`), for a kind with a `preview`.

| Route | Access | |
|-------|--------|---|
| `GET /api/store/:kind/:id/view` | any role | the kind's preview View for this thing, for a frame |

A srcdoc frame would inherit the app's own CSP (`img-src 'self'; style-src 'self'`) and show the email without its images and styles, so every preview is a kernel document.
