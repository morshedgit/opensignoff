# Plugin contract v0

Every plugin uses this contract, whether a person or an AI client wrote it. The contract is the product's main API, so it is versioned and every change to it is deliberate.

| File | What it is |
|------|------------|
| `contract/v0/manifest.schema.json` | JSON Schema for `manifest.json` |
| `contract/v0/ui.schema.json` | JSON Schema for `ui.json` (Form, DataTable, Kanban, StatCard, ApprovalCard, View) |
| `contract/v0/scopes.json` | The scope list: what each scope grants, whether it needs approval, the consent text; the core events; the reserved names |
| `contract/v0/types.ts` | TypeScript declarations for the core stubs and the `worker.ts` shape. Plugins import it as `@opensignoff/contract/v0`, type-only. |
| `contract/v0/jsonschema.ts` | A small JSON Schema interpreter for the keyword subset the contract uses |
| `contract/v0/validate.ts` | `validateBundle(files)` and `validateUpgrade(installed, next)` |
| `contract/v0/flow.ts` | Automation flows (section 3, `approval.flow`): the checks, the most one person's run can send, and the plain words the kernel and the app share |
| `contract/v0/icon.ts` | The icon checks (`icon.svg`, `icon.png`) the validator, the kernel and the app share (section 2) |
| `contract/v0/types-check.ts` | Compile-time checks: `tsc` fails if the types ever let a plugin call a stub its scopes do not grant |
| `contract/v0/example/` | The example plugin `notes`, which `get_contract` returns (section 11) |

Tests: `scripts/contract.test.ts` (validator, schemas, scope list, this document) and `scripts/contract-compile.test.ts` (a plugin's `worker.ts` compiles inside workerd).

## 1. Versioning

- `contractVersion` is `MAJOR.MINOR`. This kernel accepts one version, `"0.7"`, in both `manifest.json` and `ui.json`. It follows 0.6, released in v0.5.x (section 12).
- A bundle written for another version is refused with `manifest.contract-version`. There is no older version to carry: no plugin has shipped on an earlier one.
- A change that a valid bundle could break on, or that widens what a plugin can do without a new consent, is a new minor version while the major is 0.
- `contract/digest.ts` holds a digest of the contract files. The shell and the kernel each embed it, and the shell offers Approve only when the kernel's `x-opensignoff-contract` header carries the same digest (docs/deploy.md section 1).

## 2. The bundle

A bundle is a map of relative path to file text, the form in which plugin source arrives over MCP:

```
manifest.json            required
ui.json                  required
worker.ts                required
migrations/NNNN_name.sql zero or more, numbered from 0001 with no gaps
icon.svg or icon.png     optional, the plugin's icon (added since 0.7)
experiences/<id>.js      one per manifest experience (added since 0.7, section 6b)
```

- No other file. At most 1 MiB in all (`bundle.too-large`).
- The icon (issue #270, `contract/v0/icon.ts`) is one of `icon.svg` or `icon.png`, never both (`icon.both`). The app shows it on the Plugins grid, the plugin's own page and the install and upgrade card, only ever as an image (`<img>` from a kernel URL), never inline in the page; a plugin without one gets a tile of its initials (docs/shell.md section 3f). A new or changed icon needs no new consent; the card shows it.
  - `icon.svg`: SVG text up to 64 KiB (`icon.too-large`), with `<svg>` as its first element (`icon.invalid`). Only drawing elements (`svg`, `g`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `defs`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `mask`, `pattern`, `symbol`, `use`, `title`, `desc`) and presentation and geometry attributes. Refused as `icon.unsafe`: scripts, event attributes (`on*`), `foreignObject`, `style` and any other element or attribute, a DOCTYPE, entity, CDATA or processing instruction, an unknown namespace, and any reference outside the file: an `href` must be `#id` and a `url()` must be `url(#id)`; an attribute value is at most 8 KiB (`icon.too-large`), may hold no backslash and call no function but `url`, the transforms and `rgb`/`hsl`. Character references are decoded before the check.
  - `icon.png`: a PNG as base64 text, at least 256 x 256 (`icon.too-small`), at most 2048 x 2048 and 256 KiB decoded (`icon.too-large`). The repository's bundle reader turns an `icon.png` file on disk into that text.
  - Guidance (`get_contract`, `designSystem.icon`): a simple shape on a square, readable at 48 px, no text.
- Migrations are SQL for the plugin's own SQLite database. They are append only: an upgrade may add a migration, never change or remove an applied one. No `ATTACH`, `PRAGMA`, `VACUUM` or transaction statements, and no table names starting with `_os_`, `_cf_` or `sqlite_`.
- `worker.ts` uses no npm packages. It may only `import type` from `@opensignoff/contract/v0`; no other import, no `import()`, no `require()`. The import check is a lint on the text; the sandbox, not the lint, is the security boundary.
- A plugin that needs no database has no migrations. The example plugin has none.

## 3. manifest.json

Required: `contractVersion`, `name`, `displayName`, `version`, `description`, `author`, `scopes`, `actions`.

| Field | What it is |
|-------|------------|
| `name` | The plugin id: lowercase letters, digits and hyphens, 2 to 40 characters. It prefixes every event the plugin emits, every kind it keeps in the store and every contact field it declares. Reserved names (`core`, `crm`, `events`, `workflows`, `approvals`, `gate`, `http`, `kernel`, `form`, `opensignoff`) are refused. |
| `version` | Semver 2.0 without build metadata. An upgrade must raise it. |
| `scopes` | Scope names from `scopes.json` (section 4). Plain strings: approval is fixed by the scope, not by the plugin. |
| `http` | `allowedHosts` (bare hostnames, `*.` for subdomains, at most 16) and `credentials` (keys the Owner connects: `name`, `description`, `hosts`, and optionally `header` and `scheme`). Required with `http.read` or `http.write`, refused without them. |
| `events` | `emits`: the plugin's own event types, each starting with `<name>.`, with an optional `payloadSchema` and the `readScopes` a subscriber must hold. Added since 0.7 (issue #308): `contact`, the payload property holding the id of the contact the event is about: a required string property of `payloadSchema`, with `crm.contacts.read` in `readScopes` (otherwise `manifest.event-contact`). Such an event is in the trigger catalogue, so another plugin's automation can name it. `subscribes`: the event types it wants, core events (section 4) or other plugins' events. |
| `crons` | `name`, a five-field UTC `schedule` (numbers only), `description`. At most 8. |
| `actions` | Every action the plugin offers (section 8). At most 64. |
| `workflows` | Follow-up sequences: a `name` and `steps`, each `{ "sleep": "24 hours" }` (at most 365 days, else `manifest.workflow-sleep`), `{ "sleepFrom": "<input property>" }` or `{ "call": "<command action>" }`. At most 16, each up to 32 steps. Added since 0.7 (issue #316): `sleepFrom` waits for the duration (`"2 hours"`) or until the ISO-8601 time (`"2026-12-24T09:00:00Z"`) the run's input holds in that property, cut to 365 days (a time already past waits one second); `WORKFLOWS.start` refuses an input whose property holds neither. A call whose action declares `_prev` in its `inputSchema` gets the result of the call before as `_prev`; a result over 65,536 characters as JSON is not passed on, and the run fails before that action. A workflow never waits for an approval; a call that sends gets its own ticket. docs/kernel.md section 10. |
| `contactFields` | Details the plugin keeps on contacts (below). Needs `crm.fields.write`. |
| `media` | `{ fields?, actions? }`: details the plugin keeps on files (needs `media.fields`) and its actions on a file (below; added since 0.7). |
| `contacts` | `{ actions? }`: the plugin's actions on a contact (below; added since 0.7). |
| `store` | The kinds of thing the plugin keeps in the store (below). Needs `store.write`. |
| `theme` | Design values for the app (below; added since 0.7). No scope. |
| `layout` | Where the app puts what plugins add (below; added since 0.7). No scope. |

### `theme` and `layout`

Added since 0.7 (issue #259; `contract/v0/theme.ts` holds the table the validator, the kernel and the app share). Installing or upgrading a plugin that declares either waits for an Owner's sign-off like any install; a first install makes it the active one, and only one theme and one layout are active at a time. The Owner switches in Settings, Appearance (docs/kernel.md section 26).

`theme` is design values only. No selectors, no free CSS, no `url()`:

| Key | Values |
|-----|--------|
| `colors.light`, `colors.dark` (required) | `background`, `surface`, `text`, `muted`, `accent`, `danger`, `success`, `border`, each an opaque hex colour (`#rgb` or `#rrggbb`) |
| `fonts` | `body`, `heading`, `mono`: font stacks (family names separated by commas, quoted when they hold spaces, up to 12); `google`: up to 3 Google Fonts family names the app loads (weight 400; every visitor's browser then contacts Google, docs/kernel.md section 26). Symbol and redaction fonts (Wingdings, Webdings, Symbol, Flow, Redacted, Libre Barcode) are refused. The sign-off card, its decision and Settings, Appearance keep the app's own fonts |
| `type` | `xs`, `sm`, `base`, `lg`, `xl`, `xxl`: px or rem, 10 to 64 px |
| `space` | `xs`, `sm`, `md`, `lg`, `xl`: px or rem, 0 to 48 px |
| `radius` | px or rem, 0 to 32 px |
| `shadows` | `sm`, `md`, `lg`: up to 3 layers of `x y blur [spread] #colour`, px, the colour with an optional alpha |
| `logo` | The id of an image in the workspace's files (docs/kernel.md section 25), shown at the top of the menu; it must be an existing PNG, JPEG, GIF, WebP or AVIF file when the install is asked for |

Also optional, added since 0.7 (issue #277):

| Key | Values | The app uses it for |
|-----|--------|---------------------|
| `mode` | `system` (the default), `light`, `dark` | The appearance a person sees until they choose one in Settings, Appearance (remembered per browser) |
| `colors.<mode>.warning` | hex; must reach AA on `background`, `surface` (and `canvas`) | Waiting and pending badges and counts. Without it: the text colour on a soft amber, as before |
| `colors.<mode>.canvas` | hex; the text colours and `warning` must reach AA on it | The content panel beside the menu (`--os-canvas`). Without it: no panel is painted, and `--os-canvas` is the surface |
| `colors.<mode>.borderStrong` | hex | Input and button borders, and button hover borders. Without it: the plain border, and `muted` for hover (`--os-border-strong`) |
| `buttons.primary` | `accent` (the default) or `ink` | `ink` fills primary buttons with the text colour, labelled in the background colour; that pair must reach AA |
| `density` | `comfortable` (the default) or `compact` | Compact: 32 px menu rows, 34 px buttons, 38 px inputs, 6 px table row padding (comfortable: 44, 44, 40, 10) |
| `tracking` | `{ heading?, body? }`, em from -0.05 to 0.05 (`-0.02em`) | Letter-spacing of headings and body text |
| `numbers` | `proportional` or `tabular` | `font-variant-numeric` app-wide |
| `radiusSmall` | px or rem, 0 to 32 px | Badges and inputs |

Contrast: `text`, `muted`, `accent`, `danger` and `success` (and `warning`, when set) must each reach WCAG AA (4.5:1) on `background` and on `surface` (and on `canvas`, when set), in both modes; with `buttons.primary: "ink"`, `background` on `text` must too; and light mode must be a light background with darker text (dark mode the reverse), or the bundle is refused (`manifest.theme-contrast`, naming the colour and the ratio). A value of the wrong type is a schema error or `manifest.theme`.

The app applies the active theme everywhere, approvals included, as CSS custom properties: `--os-bg`, `--os-surface`, `--os-text`, `--os-muted`, `--os-accent`, `--os-danger`, `--os-success`, `--os-border`, and derived `--os-on-accent` (black or white, whichever reads better on the accent), `--os-accent-soft`, `--os-fill`, `--os-danger-soft`, `--os-success-soft`; `--os-warning`, `--os-warning-soft`, `--os-canvas`, `--os-border-strong`, `--os-primary` and `--os-on-primary` (a primary button and its text); `--os-row-menu`, `--os-row-button`, `--os-row-input`, `--os-cell-pad` (the density); `--os-font`, `--os-font-heading`, `--os-font-mono`; `--os-size-xs` to `--os-size-xxl`; `--os-space-xs` to `--os-space-xl`; `--os-radius`; `--os-shadow-sm`, `-md`, `-lg`. Only when the theme sets them: `--os-tracking-heading`, `--os-tracking-body`, `--os-numbers` and `--os-radius-small` (write `var(--os-tracking-body, normal)`). The same names, with the active theme's values or the app's own, are in every View frame (section 6), dark or light by the theme's `mode` and the device.

`layout` is data the app draws: `sections: [{ name, icon? }]`, the menu's plugin areas in this order (an `icon` is one of the app's own: `mega`, `tag`, `target`, `bars`, `search`, `pen`, `gear`, `layers`, `flow`, `case`; the kernel's own icons are not offered); `home: ["<plugin>.<StatCard id>"]`, the plugin cards on Home in this order (only those); `lists: [{ kind, view }]`, how a kind's list is shown (`table`, `board` or `cards`; docs/store.md section 1). The app's own sections (Home, Contacts, Media, Approvals, Activity, Plugins, Settings) keep their places and nothing goes inside them. A section label follows the menu label rules (`manifest.layout`), and no area or section may be named Home, Contacts, Approvals, Activity, Plugins or Settings, in any case (`manifest.menu`, `manifest.layout`).

### `contactFields`

A detail the business may want to pick contacts by or put in a message: a membership level, an interest, where a person first came from. Each field has `name`, `title`, `type` (`text` up to 500 characters, `number`, `boolean`, `date` as `YYYY-MM-DD`, `choice` with `options`) and an optional `description`. At most 20.

- The kernel stores the values with the contact under `<plugin>.<field>`, shows them on the contact under the plugin's name, and finds contacts by them (`CRM.searchContacts`, the MCP tool `search_contacts`).
- The plugin reads and writes only its own fields: `CRM.getContactFields(contactId)` and `CRM.setContactFields(contactId, values)` (null clears; all or nothing).
- Other plugins may read them: any plugin holding `crm.contacts.read` can match them in `CRM.searchContacts`, an audience and a flow's conditions, and put them in a flow email (`{{field.<plugin>.<name>}}`). The `crm.fields.write` consent text tells the Owner so at install.
- A form on a page the plugin published can write a form input or a query parameter into one of these fields (`form.keep`, section 5 and docs/public.md section 9).
- A value is read only while its plugin is installed and declares the field with the same type, and while the value still fits. An upgrade that retypes or removes a field keeps the old values unread; a rollback brings them back.
- A new or changed field needs the Owner's consent again.

### `media` and `contacts`

Added since 0.7 (issue #295; docs/kernel.md section 27). User data appears only inside the app's own screens, through the mounts the contract declares: these are the mounts on Media and on People.

- `media.fields`: up to 20 details the plugin keeps on files, each `{ name, title, type, description?, max?, min?, options? }`. `type` is `text` (`max` 1 to 5000, default 200), `longtext` (up to 2000), `number` (`min`, `max`), `boolean`, `date` (`YYYY-MM-DD`), `choice` (`options`, required, only here) or `tags` (1 to 20 different tags of 1 to 40 characters, one line, no comma, no spaces at either end). `max` is only for text, longtext and number, `min` only for number; otherwise `manifest.file-field`. The fields need the scope `media.fields`. The app shows them on a file's details under the plugin's name (an Owner or a Marketer edits them), searches their text and filters by each `choice` and `tags` field. The plugin reads and writes only its own: `MEDIA.getFileFields(fileId)` and `MEDIA.setFileFields(fileId, values)` (section 5). A new or changed field needs the Owner's consent again.
- `media.actions` and `contacts.actions`: up to 4 of the plugin's action names each. The app shows them on a file (its details and its menu in the grid) or a contact (its page and its row in People), marked as the plugin's and only for the roles the action allows, and runs them as the person who pressed them with `{ "fileId": "<id>" }` or `{ "contactId": "<id>" }` and the action's `input` (a dialog). The action's `inputSchema` needs that property, and no `input` field may take its name; otherwise `manifest.mount-action` or `manifest.action-input`. The kernel checks that the id names a file or a contact that exists; in a preview, one the preview made (a file its `MEDIA.import` gave, a contact its `CRM.upsertContact` made), never a real one. An `image` input in a preview is the same.

### `store`

`store.kinds` lists up to 10 kinds of thing the plugin keeps in the kernel's store (docs/store.md). Each kind has `name`, `title`, `plural`, an optional `description`, an optional `menu`, an optional `list`, an optional `detail`, and up to 30 `fields`.

`menu: { section, order? }` lists the kind under a top-level menu section with that label; the same label from several plugins, in any case, is one section, entries sorted by `order` (0 to 1000), then by name. Pick one of the suggested areas first (Marketing, Sales, Ads, Analytics, SEO, Content, Operations, each with its icon); a new label becomes an area of its own. Without it the kind stays under its plugin. The label is plain text, 1 to 40 characters, with no hidden characters (`contract/v0/hidden.ts`, the set the app shows as markers) and no spaces at either end; otherwise `manifest.menu`. `list: { columns?, status?, actions?, view? }` is what the kind's list shows: up to 8 of the kind's field names as columns, one field name whose values become filter tabs, and up to 4 of the plugin's action names, each a button on every row that runs the action with `{ "id": "<the thing's id>" }` as the person who pressed it (so its `inputSchema` needs an `id` property), and `view`: `table`, `board` (lanes by the status field; a board without a status is `manifest.store`) or `cards` (added since 0.7). Added since 0.7 (issue #288): `cover`, one of the kind's `image` fields, shown at the top of each card (smaller on a board); `meta`, up to 3 of its `choice`, `date`, `number` or `link` fields, shown as chips on each card; `people`, one of its `json` fields holding a list of contact ids (a stack of up to 3 avatars and +N) or a `number` field (a count). Any other field type there is `manifest.store`. A name that is not a field of the kind or an action of the manifest is `manifest.store`. `detail: { summary?, groups? }` lays out one thing's screen: up to 5 summary field names shown first, then groups `{ title, fields, open? }` that fold, then the rest under More; a name that is not a field of the kind, or a field named twice, is `manifest.store`; a panel holding a required field is shown open, and a change to `detail` alone needs no consent again (it is layout only), except adding or changing `detail.view`. All three: docs/store.md section 1.

**Display slots** (added since 0.7, issue #301; docs/store.md section 10). The app owns the frame, the plugin may draw the content; fields stay the source of truth, and nothing a plugin draws runs script:

- `detail.view` is the id of one of the plugin's `View` components in `ui.json` (the validator refuses any other id). The app shows that View as the main content of a saved thing's screen, right under its title and actions, in one sealed frame the full width of the content, and moves the edit form behind an Edit button. The View's source action gets `{ "id": "<the thing's id>" }`; on the plugin's own page it gets `{}`, so its `inputSchema` should allow an optional `id`. The View controls its own layout and modes; no script runs in the frame, so modes are CSS (`:target` links to anchors, `details`, media queries). The app renders no `html` field by itself: give any kind with HTML a `detail.view` if the owner should see it rendered (docs/store.md section 8). It replaces the kind's `preview` of earlier 0.7 builds, with no alias: nothing had shipped.
- `detail.code: [fields]`, up to 10 of the kind's own fields that are in no group and not in the summary (else `manifest.store`), edited only behind a `</> Code` button, in a monospace editor, with copy buttons for the thing's id and the ids it links to.
- `list.card` is one of the plugin's query actions whose `inputSchema` has an `ids` property (else `manifest.store`). The app calls it with `{ "ids": [...] }`, up to 50 a call (one per page of the list), as the signed-in person and read-only, and it returns `{ "cards": { "<id>": { "html" } } }`. The kernel checks each card with an allow-list and shows the app's own text card for one that fails, is over 20 KB, or when the call fails (docs/store.md section 10 has the rules). Cards show in the cards and board views.
- `list.empty` is the id of one of the plugin's `View` components, shown in a sealed frame in place of the list when the kind has no things; its source action gets `{}`.

Adding or changing `detail.view` needs the Owner's consent again, as the kind's `preview` did; the rest of `detail` (`code` included) is layout and needs none. A change to `list` needs consent, as before.

`approval: { purpose?, card: { fields, samples? }, audience? | on?, sender? }` makes the kind approvable: what the plugin sends is an item of it (a one-time email, a campaign, an automation; the kernel does not know which). It needs the `gate.send` scope. `purpose` is `marketing` (the default) or `transactional`. `card.fields` are 1 to 12 of the kind's field names, shown on the approval card; `card.samples` is the id of one of the plugin's `View` components, shown on the card in a sealed frame with `{ "id": "<the item's id>" }` as its input, where the plugin shows the email as some of its people will get it. Exactly one of: `audience`, the name of a `json` field holding a list of contact ids or a contact search (the `searchContacts` shape, run with the plugin's own rights when approval is asked for); or `on: { event, filter }`, an automation that names its trigger (issue #276): `event` is an event of the trigger catalogue (`form.sent`; added since 0.7 by issue #308, the contact events and a plugin's events declared with `contact`; docs/store.md section 9 has the table) and `filter` the name of one of the kind's `json` fields holding the trigger's filter. For `form.sent` the filter is a page path (`"/spring-sale"`), a list of up to 20 paths, or `"*"` for any form on the site. Asking for approval freezes the trigger: each path must be a live page then (a plugin without `forms.read` and `crm.contacts.read` may name only its own pages, and its `"*"` is frozen as "any form on a page plugin X publishes"), and the card shows it with the plugin that published it ("when someone sends the form on /spring-sale, published by plugin pages"). Once approved, the plugin may email the contact of each later post that matches the frozen trigger, once per post: a post on a path the trigger names, on the page the plugin it was frozen with still has live (a page taken down stops matching), or for `"*"` a post on any live page. The trigger is in the item, so changing it ends the approval like any other change. The plugin must subscribe to `on.event`. For the other catalogue events (issue #308) the filter is `"*"`, a value or a list of values of the event's first filter field (a tag, a field name), or an object of filter fields to values, and the card says the trigger in plain words ("when the tag "vip" is added to a contact"). Nothing the plugin causes itself fires its own items (the loop guard), and one item sends one person on at most 3 events a day. A core event with no trigger row, the plugin's own event, or another plugin's event declared without `contact`, is `manifest.store`. Changed in 0.7 by issue #276 (nothing had shipped): `on` was the string `"form.sent"`, answering only posts on the plugin's own pages. A bad field or View name, both or neither of `audience` and `on`, a `filter` that is not a `json` field of the kind, or an `on.event` the plugin does not subscribe to is `manifest.store`; without `gate.send` it is `manifest.scope-missing`. Optional `sender`: the name of one of the kind's `text` fields, holding the address of a sender identity (docs/kernel.md section 23); the ask freezes it and the card shows it, every send under the item goes from it, and an empty field means the channel's default sender. A `sender` that is not a `text` field of the kind is `manifest.store`. docs/store.md section 9 has the whole flow.

#### `approval.flow` (added since 0.7, issue #307)

An automation with a trigger may be a **flow**: `approval: { ..., on: { event, filter }, flow: "<one of the kind's json fields>" }`. The field holds a small graph the kernel runs for each person the trigger fires for, once per triggering event. The plugin sends nothing under a flow item itself (`GATE.send` is refused): the kernel sends each step's email exactly as the card showed it. A flow item takes no `card.samples` (the card shows every email). The kind needs no `events.subscribes` entry for its trigger and no handler: the kernel starts the runs (as at the ask, a post on another plugin's page counts only while the plugin holds `forms.read` and `crm.contacts.read`). `contract/v0/flow.ts` holds the checks, the count and the plain words the kernel and the app share.

```json
{
  "steps": [
    { "id": "welcome", "send": { "template": "<id of a template item>" }, "next": "two-days" },
    { "id": "two-days", "wait": "2 days", "next": "engaged" },
    { "id": "engaged", "if": { "event": "email.clicked", "since": "welcome", "thisFlow": true }, "then": "done", "else": "again" },
    { "id": "again", "send": { "template": "<id>" }, "next": "back" },
    { "id": "back", "loop": "two-days", "max": 1, "next": "one-day" },
    { "id": "one-day", "wait": "1 day", "next": "offer" },
    { "id": "offer", "send": { "template": "<id>" }, "next": "done" },
    { "id": "done", "end": true }
  ],
  "exits": [{ "event": "email.clicked", "thisFlow": true }]
}
```

- **Steps**, up to 50, each with an `id` (lowercase letters, digits and hyphens) and exactly one of: `send` (`{ template }`, the id of an item of one of the plugin's own kinds, or with `store.read` any kind's, whose `subject`, one line up to 200, `html` and `text` are the email), then `next`; `wait` (minutes, hours, days or weeks, up to 365 days), then `next`; `if` (a condition), then `then` or `else`; `loop` (an earlier step), with `max`, then `next`; `end: true`; and, added since 0.7 (issue #316), `tag` (`{ add?, remove? }`, tags put on or taken off the person; needs `crm.contacts.write`), then `next`. The run starts at the first step. `next`, `then` and `else` name a later step; only a loop goes back.
- **Loops** go back at most `max` times (1 to 10) in one person's run, then on to `next`; the count never resets within a run.
- **Conditions** are data, never code: `{ event, since?, thisFlow? }`, an event of that type was recorded for the person since step `since` last ran (an earlier step; without it, since the run started), with `thisFlow` only one about this item (a click in an email of this flow); and `{ tag }` or `{ field, is? | in? }`, the contact has the tag, or one of the plugin's own contact fields (`<plugin>.<name>`) is the value, one of the list (up to 20), or set at all. Added since 0.7 (issue #316): a field may be a core detail (`name`, `email`, `phone`, `notes`) or, with `crm.contacts.read`, another installed plugin's declared field; `gt`, `gte`, `lt` and `lte` test a range (numbers, or texts such as `YYYY-MM-DD` dates); and `{ not }`, `{ all: [...] }` and `{ any: [...] }` combine conditions, lists of 1 to 10, up to 4 levels deep, with at most 50 simple conditions in one `if` (issue #325: what a person can read on the card). The events are those the kernel records against a contact (docs/kernel.md section 30): `form.sent`, `email.sent`, and the contact events `crm.contact.created`, `crm.contact.tagged`, `crm.contact.untagged` and `crm.contact.field_changed`. Prefer `email.clicked` to `email.opened`: mail apps load images ahead of time.
- **Exits.** Every run stops for good, before its next step, when the person unsubscribes or withdraws consent, the address bounces or complains, the contact is deleted, or the approval ends (withdrawn, changed, the plugin uninstalled or without `gate.send`). `exits` adds up to 10 events of the same shape as an event condition (`{ event, thisFlow? }`), each since the run started.
- **Placeholders** in an email: `{{name}}` and `{{first_name}}`, and, added since 0.7 (issue #316), `{{email}}`, `{{phone}}` and `{{field.<plugin>.<name>}}`, each with an optional fallback (`{{first_name|there}}`), filled from the contact (HTML-escaped in the HTML). Nothing else.
- **Re-entry** (added since 0.7, issue #316): `reentry: "once"` on the flow starts each person at most once for the item, ever; without it a person can start again after their run ends.
- **Refused at the ask** (`GATE.ask` throws, naming each problem with a JSON Pointer into the flow): a loop without `max` or over 10, a step that can never be reached, more than 50 steps, a `next`, `then` or `else` that goes back, a condition of another shape or with more than 50 simple conditions, an unknown placeholder, a flow with no email, a template that is missing or not a valid email, a flow over 900 KiB as JSON once every template's copy is frozen into its steps (a run loads it in one Workflow step, whose result is at most 1 MiB), a send step with anything but `template`, a run that could take more than 300 steps (each costs up to 3 durable Workflow steps), or loops too intricate to count.
- **Templates are frozen at the ask.** `GATE.ask` reads each template and copies its subject, html and text into the step (`send: { template, subject, html, text }` in the ticket). A template that is missing, of another plugin's kind (allowed since 0.7, issue #316, when the plugin holds `store.read`), or not a valid email (the checks above, the placeholders) is refused. Editing a template later changes nothing approved; to send the new copy, ask again.
- **The card** shows the trigger, every step in plain words, every email in full as frozen (the HTML in a sealed frame) and **the most emails one person can get in one run** (each time the trigger fires), counted over every branch and every pass the loops allow; the app counts it again itself and offers Approve only when it agrees. The run never sends more than that. Changing the flow is a change to the item, so it needs a new sign-off.
- **Sent once.** Each email is one send row keyed on the item, the step and its pass (`again#2`), the person and the triggering event: a second delivery of the same event starts no second run and sends nothing again. A person already in the flow is not started again by a later trigger until their run ends.
- The flow is JSON in a `json` field (at most 16 KiB); its emails are in the template items, each with the store's own limits.

A field has `name`, `title`, `type`, and optionally `required`, `description`, `max`, `min`, `options`, `to`:

| Type | Value |
|------|-------|
| `text` | One line, up to `max` (default 200) |
| `longtext` | Up to `max` (default 10,000) |
| `html` | HTML text up to `max` (default 100,000), kept exactly as written |
| `json` | Any JSON up to 16 KiB |
| `number`, `boolean`, `date` | A finite number, true or false, `YYYY-MM-DD` |
| `choice` | One of `options` |
| `link` | The id of a thing of kind `to`: one of this plugin's kinds by its short name, or any kind by its full `<plugin>.<name>` |
| `image` | The id of a raster image (PNG, JPEG, GIF, WebP, AVIF) in the workspace's files (added since 0.7, issue #288). The app shows it, offers a picker and an upload, and `MEDIA.get` (with `media.read`) resolves it. A plugin's `STORE.get` and `STORE.list` give image fields on its own kinds, and on other plugins' kinds only while it holds `media.read` (added since 0.7, issue #316). An item of an approvable kind makes its image fields' files public at the yes, like the addresses its text uses. |

The kind is named `<plugin>.<name>` in the store. The app, MCP and the `STORE` binding all list, read, save and delete things of every kind. A new or changed kind needs the Owner's consent again.

## 4. Scopes

A plugin gets only the stubs its scopes grant, as properties of `ctx.env`. A stub implements only the methods of the granted scopes; any other call is refused by the kernel even if the plugin ignores the types. A write scope may imply a read scope; no scope implies one that needs approval. Scopes whose effect is send, spend, publish or install always need approval, and only those.

The consent text below is what the install and update screens show, word for word. A test keeps this list and `scopes.json` in sync.

- `crm.contacts.read` (`CRM`: `getContact`, `findContacts`, `searchContacts`). **Read contacts.** See the names, emails, phone numbers and notes of the people in your contact list, and find them by tag, by contact details any plugin keeps, and by what happened to them recently. It can also use the details other plugins keep on your contacts to pick people and fill in messages.
- `crm.contacts.write` (`CRM`: `upsertContact`; implies `crm.contacts.read`). **Add and update contacts.** Add new people to your contact list and change details of existing contacts. It cannot delete contacts. Includes reading contacts.
- `crm.timeline.read` (`CRM`: `getHistory`). **Read contact history.** See the activity history of your contacts, such as visits, messages and notes recorded by any module.
- `crm.timeline.write` (`CRM`: `appendHistory`). **Add to contact history.** Add new entries to a contact's activity history. Entries are marked with this plugin's name and cannot be edited or removed by it later.
- `crm.fields.write` (`CRM`: `getContactFields`, `setContactFields`). **Keep its own details on your contacts.** Keep the details listed below on any of your contacts, and read and change them. They are shown on each contact under this plugin's name, and you can use them to pick contacts and fill in messages. Other plugins that can read your contacts can read these details too, to pick contacts and fill in their messages. It cannot change other contact details or other plugins' details.
- `events.emit` (`EVENTS`: `emit`). **Announce its own events.** Announce the events listed in its manifest so that other plugins can react to them, and so that a message you approved for that event can go out.
- `events.subscribe` (no stub). **React to events.** Be told when the events listed in its manifest happen, and receive the details that come with each event. An event that its plugin marks as carrying contact or timeline details reaches it only if it may also read those. Other events from other plugins can include anything those plugins hold, such as contact names and phone numbers.
- `forms.read` (no stub). **Read what visitors type into your forms.** Reads what visitors type into your forms, on any page of your site, whichever plugin published it: each post's answers, the visit it came from and the contact it made. With it, the plugin can react to a form, for example with an automated email you approve.
- `workflows.run` (`WORKFLOWS`: `start`, `get`, `cancel`). **Run its own scheduled follow-ups.** Start, check and cancel the follow-up workflows listed in its manifest, such as waiting a day and then running one of its own actions. Anything a step sends or publishes still goes through your approval.
- `approvals.request` (`APPROVALS`: `request`, `get`, `list`). **Ask for your sign-off.** Put items in your approval queue and see whether they were approved, rejected or sent back with changes. It cannot approve anything itself.
- `http.read` (`HTTP`: `get`). **Read from listed websites.** Fetch information from the websites listed below, using keys you connect. It can include details in its requests to those websites, so only allow websites you trust. It cannot reach any other website.
- `http.write` (`HTTP`: `send`; needs approval). **Send to listed websites (with your approval).** Prepare changes on the websites listed below, such as posting, booking or paying, using keys you connect. Nothing is sent until you approve it in your approval queue.
- `store.read` (`STORE`: `list`, `get`). **Read the things in your store.** Read the things in your store: whatever your plugins keep there, such as notes or message drafts. It cannot send, publish or change any of them.
- `store.write` (`STORE`: `save`, `delete`; implies `store.read`). **Keep its own things in your store.** Make, change and delete things of its own kinds in your store. It cannot change what other plugins made. Saving sends and publishes nothing.
- `gate.send` (`GATE`: `ask`, `send`, `status`; needs approval). **Email your contacts (with your approval).** Ask for approval of the items it sends, and once one is approved, email each of the people it was approved for or, for an item with a trigger, the person each time the trigger fires. Nothing is sent until an Owner or a Marketer approves it, and editing it or withdrawing the approval stops it. Every marketing email is checked against consent and unsubscribes for each person and carries an unsubscribe link.
- `activity.report` (`ACTIVITY`: `start`, `progress`, `finish`). **Show the progress of its work.** Show how its longer work is going (how far along, a short message, and whether it finished or failed) on the item the work is for and on the Activity screen, and let the person who started the work know when it ends. It cannot read or change anything else.
- `media.fields` (`MEDIA`: `getFileFields`, `setFileFields`; added since 0.7). **Keep its own details on your files.** Keep the details listed below on any of your files, and read and change them. They are shown on each file in Media under this plugin's name, and you can search and filter files by them. It cannot see or change the files themselves or other plugins' details. See section 3, `media`.
- `media.read` (`MEDIA`: `list`, `get`). **See your files.** See the list of files in your workspace (images, PDFs and text files that people uploaded or plugins copied in): their names, types, sizes and where they came from. It cannot change, delete or publish them.
- `media.import` (`MEDIA`: `import`; needs `http.allowedHosts`). **Copy files into your workspace from listed websites.** Copy images, PDFs and text files from the websites listed below into your workspace's files, within your file limits. A copied file is public only once a page or email that uses it is approved.
- `media.write` (no stub; implies `media.read`; added since 0.7, issue #297). **Edit your files.** Save new versions of your files from its editors, when an Owner or a Marketer opens a file with it and saves. A file nothing uses is changed in place; a file that a page or an email uses keeps the version that was approved, and the new version goes out only after a new sign-off. It cannot delete files or publish anything. Includes seeing your files. Needed by a `file.editor` (section 6b).
- `gate.publish` (`GATE`: `publish`, `unpublish`; needs approval). **Publish pages on your site (with your approval).** Prepare pages for your public site, with their own HTML, styles and scripts, and take its own pages down. Nothing is published until an Owner approves the exact page. A form on a page it published sends what visitors type to this plugin, and adds the visitor to your contacts.

### Core events

Source `core`. Subscribing to one needs `events.subscribe` and the read scopes shown, so events are not a way around the read scopes.

- `crm.contact.created` (needs `crm.contacts.read`): A contact was added. The payload is { contactId, by }.
- `crm.contact.updated` (needs `crm.contacts.read`): A contact's details changed.
- `crm.contact.tagged` (needs `crm.contacts.read`; added since 0.7, issue #308): Tags were added to a contact, a new contact's tags included. The payload is { contactId, tags, by }: the tags one write added.
- `crm.contact.untagged` (needs `crm.contacts.read`; added since 0.7, issue #308): Tags were removed from a contact. The payload is { contactId, tags, by }: the tags one write removed.
- `crm.contact.field_changed` (needs `crm.contacts.read`; added since 0.7, issue #308): Fields of an existing contact changed: name, email, phone, notes, or a plugin's contact field as <plugin>.<name>. The payload is { contactId, fields, by }: the names of the fields one write changed, never their values.
- `crm.contact.deleted` (needs `crm.contacts.read`): An Owner deleted a contact on the person's request. Delete everything you keep about it; handling this without an error confirms the deletion.
- `crm.timeline.appended` (needs `crm.timeline.read`): An entry was added to a contact's history.
- `form.sent` (needs `forms.read` and `crm.contacts.read`; its own pages: `gate.publish`): A visitor sent a form on a published page. Any plugin holding forms.read and crm.contacts.read gets it; the plugin that published the page gets the posts on its own pages with gate.publish alone. The payload is { contactId, path, answers, context, emailTyped }; the answers are what the visitor typed, context is the visit as it came (url with its query string, referrer, path, at, emailSend), and emailTyped says whether the contact's email address is the one typed in this post. When it is false (a phone-only post, or one that matched a contact by phone whose address is not the one typed), the post causes no email to the contact: GATE.send is refused under an item triggered by the post or by an event the post caused (the contact's tags and fields the form wrote, and what handlers did about them), and a flow started by such an event skips its email steps and still runs its other steps. The same holds while the post is still being recorded.

Added since 0.7, without a new version (issue #309; docs/kernel.md section 31). Each reaches the plugin that sent the email with `gate.send` alone, and any other subscriber holding `crm.contacts.read`. The payload is `{ contactId, item, step, sendId, approvalId }`; `step` is the flow step the email was sent at (with its pass, "again#2"), or null outside a flow. They are in the trigger catalogue (filter field `item`, the item whose email it is), and the kernel records each against the contact, so a flow's condition can branch on them ("clicked a link in an email of this flow").

- `email.clicked`: a person clicked a tracked link in a marketing email the kernel sent, once per link of each email; the payload adds `link: { index, url }`: its place in the email and its address without the query or fragment. Link tracking is a workspace setting, on by default, and the send card says "links are tracked". Mail scanners may open links too.
- `email.delivered`, `email.bounced` (the payload adds `bounce: "hard"` or `"soft"`) and `email.opened`: what a connected email provider reports in a signed provider event that names the email's message id, once per email. Cloudflare Email Service sends no such events, and the kernel has no open pixel of its own.
- **"Opened" is unreliable.** Mail apps load images ahead of time (so an email nobody read is reported opened) or never (so one that was read is not). Branch on `email.clicked`.

`crm.contact.deleted` is a duty, not a notice: a plugin that keeps anything about contacts subscribes to it and deletes what it keeps for that `contactId`. Handling it without an error confirms the deletion; the kernel lists every plugin that did not confirm to the Owner (docs/kernel.md section 20).

`form.sent` reaches every subscriber holding `forms.read` and `crm.contacts.read` (issue #276), whichever plugin published the page, and the plugin that published the page with `gate.publish` alone, for posts on its own pages only. A subscriber with neither never gets it; the kernel checks again at delivery. Its payload is untrusted data. Keep pages and automations in separate plugins: a pages plugin publishes, and an automations plugin subscribes to `form.sent` and names its trigger (section 3, `approval.on`).

A plugin event reaches a subscriber only if the subscriber holds every scope in the emitter's `readScopes` for that type. The kernel refuses to install a subscriber without them and checks again at delivery.

The core raises the contact events on every contact write, whoever made it: the app, MCP, any plugin's `CRM` stub, a form post and its keep rules, and a merge (docs/kernel.md section 12). The events that can fire an automation, with their read scope, filter fields, person and emitter, are the trigger catalogue (docs/store.md section 9): `form.sent`, `crm.contact.created`, `crm.contact.tagged`, `crm.contact.untagged`, `crm.contact.field_changed` (the `coreEvents` with `trigger` in `scopes.json`), and a plugin's events declared with `contact`.

### Network

Every plugin is loaded with `globalOutbound: null`, so `fetch()` and `connect()` throw. Outbound HTTP exists only as the `HTTP` stub, which is the kernel gateway: it checks the host against `http.allowedHosts`, adds the named credential from the vault (the plugin never sees the secret), runs `get` at once and turns `send` into an approval ticket.

A credential is sent as `Authorization: Bearer <secret>` unless its manifest entry says otherwise. `header` names the request header and `scheme` the word before the secret (`""` for the secret alone). Without `header` it is `Authorization`; without `scheme` it is `Bearer` in `Authorization` and nothing in any other header. So `{ "header": "X-Api-Key" }` sends `X-Api-Key: <secret>`. Headers that frame, route or log the request (`Host`, `Cookie`, `Content-Length`, `Origin`, `Referer`, anything starting `Proxy-`, `Sec-`, `CF-`, `Content-` or `X-Forwarded-`, and the like) are refused (`manifest.credential-header`). Wherever a request is shown or stored before it is sent, the credential's header carries a placeholder such as `x-api-key: <credential NAME>`; the secret replaces it only when sending.

## 5. The stubs

`types.ts` is the full reference. In short:

**`CRM`** (`crm.*` scopes)

- `getContact(id)`, `findContacts({ email?, phone?, text?, limit? })`.
- `searchContacts({ tags?, excludeTags?, hasEmail?, hasPhone?, createdAfter?, createdBefore?, fields?, event?, limit? })`: every condition given must hold. `tags`: the contact has every tag. Added since 0.7 (issue #316): `excludeTags`, none of these tags; `hasEmail`, `hasPhone`, an address or a number is (true) or is not (false) set; `createdAfter`, `createdBefore`, ISO timestamps, inclusive. `fields`: `[{ field: "<plugin>.<name>", is? | in? | gt?, gte?, lt?, lte? }]` (up to 10), a value, one of a list (texts, numbers or true or false), a range (numbers, or texts such as dates), or none of these for set at all; any installed plugin's declared field (added since 0.7, issue #316). `event`: a timeline entry of `kind` (from `source`, a plugin or `core`), within the last `withinDays` days, or with `absent: true` none in that window. Returns `{ ids, count, more }`: ids only, never the people; up to 1,000 ids by default and 10,000 at most; the count up to 100,000.
- `upsertContact({ id?, email?, phone?, name?, notes?, tags?, removeTags? })`: matched by email, then phone; given fields replace stored ones and tags are added. Added since 0.7 (issue #316): with `id`, that contact is changed (it must exist, and no other contact may hold the email or phone given); `null` clears `name`, `notes` or `phone` (a contact keeps an email or a phone).
- `getHistory(contactId, { limit?, before? })`, `appendHistory(contactId, { kind, summary, data?, at? })`. Entries carry the plugin's name and cannot be changed by it later.
- `getContactFields`, `setContactFields` (section 3).

**`EVENTS`** (`events.emit`): `emit(type, payload)`, only types the manifest lists. Delivery is at least once.

**`WORKFLOWS`** (`workflows.run`): `start(name, input, { key? })`, `get(instanceId)`, `cancel(instanceId)`. `key` makes start idempotent.

**`APPROVALS`** (`approvals.request`): `request({ title, items, approver?, expiresIn? })` puts an item in the approval queue; `get` and `list` see only this plugin's tickets. Items are `text`, `link`, `diff` or `asset` (a file a person uploaded). The approver must be a workspace user. The plugin cannot decide anything.

**`GATE`**: what leaves the system. `publish` and `ask` return a ticket and do nothing until a yes: `publish` freezes the exact page; `ask` freezes a digest of the item and who it goes to, not each email. `send` sends one email the plugin wrote, under an item already approved. The plugin writes each email; opensignoff checks who it goes to and each person's consent, not the wording.

Sending works on items of a kind that declares `approval` (section 3, docs/store.md section 9). The kernel does not know what the item is; it knows only that a person approved it.

- `ask({ item })` (`gate.send`): asks for approval of one item of this plugin's approvable kinds. The kernel freezes a digest of the item (its name and data), fixes who it may go to (the contacts its audience field names, at most the workspace's recipient limit, 2,000 unless an Owner changed it; an automation has none) and the business the footer names, and puts one card in the inbox: the kind's card fields, the samples View, the recipient count with a few names, and the purpose. Returns a ticket. Asking again for an item replaces its active approval once the new one is approved. An audience id whose contact no longer exists is skipped and counted on the card; the card always shows the audience (the count, the first names, and the search if it is one), whatever `card.fields` lists. An approval has no expiry: it stays active until it is withdrawn or ends. The samples View runs read-only: its action gets only the read stubs (contacts, the timeline, the store, and `GATE.status`); no `GATE.send` or `ask`, no store or contact writes, no emits, no network; it can still write its own plugin database through `ctx.sql`.
- `send({ under, to, subject, html, text, purpose? })` (`gate.send`): one email to one contact under an approved item. The plugin renders each person's email itself (a greeting with their name, their own details). `html` is the whole email, styles, images and fonts included; `text` is the plain-text version. Refused (it throws) unless the item is approved, unchanged since (saving it ends the approval), the contact is one of the frozen list (an automation: the contact of the `form.sent` being handled, posted after the approval and matching the frozen trigger), the plugin still holds `gate.send`, and this item was not already sent to this contact (an automation: for this post). `purpose`, when given, must be the kind's. Then the kernel checks the person as for any email: the address is still the contact's, it is not on the suppression list, and a marketing email needs consent (none for an address on the do-not-contact list) and no stop; it adds the footer, and on marketing email the unsubscribe link and headers; it counts the daily limit. Returns `{ sendId, status, reason? }`: `sent`, `skipped` (with the kernel's reason), `queued` (waiting for the next day's limit), `failed`, `unknown` or `cancelled`. Only `sent`, `queued`, `sending` and `unknown` use up once per contact: after a skip (no consent yet), a failure or a cancel, the plugin may send to that contact again. With no channel connected, or a business name or address changed since the approval, the send is refused before anything is recorded. The plugin writes each email; opensignoff checks who it goes to and each person's consent, not the wording.
- `status(item)` (`gate.send`): the item's latest approval: `state` (`pending`, `active`, `rejected`, `expired`, `withdrawn`, `changed`, `replaced`), `purpose`, `on`, `recipients`, `unsent` (contact ids approved for and not yet sent it) and `sent`; null if none was asked for.
- `publish({ path, title, html, css?, form? })` (`gate.publish`): a public page, served exactly as approved at `path` on the business site, scripts included. `html` is the body or a whole document; `css` goes in a `<style>` in the head. Only an Owner approves a publish. A path belongs to the plugin that published it until it is taken down. `form` says what a post on the page records (docs/public.md section 7): `consentText` (the statement next to a checkbox named `consent`), `tags`, `thanksPath`, and `keep` rules.
- `unpublish(path)` (`gate.publish`): takes down a page this plugin published, at once. False if there was none.

A keep rule is `{ input | param, field, keep: "first" | "latest" }`: a form input or a query parameter of the page's address, written into one of the plugin's `contactFields`, keeping the first value ever written or the latest. At most 20.

**`HTTP`**: `get` (`http.read`) runs at once; `send` (`http.write`) is gated. Responses come back with the body as untrusted text.

**`ACTIVITY`** (`activity.report`): one status record per piece of longer work (docs/kernel.md section 24). Anything slower than about a second is started, not waited for: the action calls `start({ title, total?, item? })` (title 1 to 120 characters; `item` the id of a thing of one of the plugin's own kinds, the one the work is for, so its row shows the status), starts the work (a workflow, an event, the next calls) and returns `{ started: <handle> }` at once. The calls that do the work report with that handle: `progress(handle, { done?, total?, message? })` and, once, `finish(handle, { ok, message? })` (messages up to 200 characters; a failure's says why in plain words). A handle belongs to the plugin that started it and outlives the call that started it. The kernel records who started the work (the person whose action or workflow run it is), shows the status on the item's row and on the Activity screen, tells that person in the app when it ends (a failure nobody started goes to the Owners), and fails a record that reported nothing for a day. A plugin builds no status screen of its own. At most 50 records of one plugin run at once, and one plugin starts at most 1,000 a day (UTC): report bigger pieces of work, not one per contact.

**`MEDIA`** (issue #262, docs/kernel.md section 25): the workspace's files, one store for every plugin. With `media.read`, `list({ text?, type?, after?, limit? })` (newest first; `text` matches the name, `type` is `image`, `pdf`, `text` or one content type, `after` the last id of the previous page, `limit` 1 to 100, default 50; returns `{ files, next }`) and `get(id)` (or `null`) give each file's details: `id`, `name`, `contentType`, `size`, `source` (`upload` or `import`), `plugin`, `sourceUrl`, `addedBy`, `addedAt`, `previewUrl` (signed-in users only; in a View's html the kernel signs a raster image's previewUrl for 10 minutes so it loads in the sealed frame, docs/kernel.md section 25), `publicPath` and `public`. No bytes. With `media.import`, `import({ url, name? })` copies a file from an https URL on one of the plugin's `http.allowedHosts` (no redirect, no credential), checks its type and size against the workspace's limits (25 MiB by default, and at most) and returns the new file. A page or an email refers to a file by its `publicPath` (`/_os/m/<id>/v<n>/<name>`, after the public origin; added since 0.7, issue #297: the address names the file's version, and `version` is in the details); the card shows the files it uses, the ask pins each to its current version (any address of the file in the page or email is set to that version's), and the approval makes exactly those versions public. A library plugin is built over `media.read`; a source plugin over `http.read` and `media.import`. With `media.fields` (added since 0.7, issue #295), `getFileFields(fileId)` gives the plugin's own fields on a file (`{}` when none is set) and `setFileFields(fileId, values)` writes them, all or nothing (null clears; an unknown file or an undeclared name is refused).

**`STORE`**: `list(kind, { text?, where?, linkedTo?, after?, limit? })` and `get(kind, id)` (`store.read`); added since 0.7 (issue #316), `where` keeps things whose data properties (1 to 5) equal the values given, and `linkedTo` those whose link fields hold that thing's id; an option out of shape or unknown is refused, never dropped (docs/store.md section 2); `save(kind, { id?, name?, data?, revision? })` and `delete(kind, id)` (`store.write`), only for the plugin's own kinds. `revision` refuses a change if the thing changed since.

## 6. ui.json

`{ "contractVersion": "0.7", "pages": [ { "id", "title", "settings"?, "components": [...] } ] }`. The shell renders the components; a plugin writes no markup into the app.

**What a page is for** (changed since 0.7, issues #287 and #295). User data appears only inside the app's own screens, through the mounts the contract declares: store kinds (section 3), file fields and actions (`media`), contact fields and actions (`contactFields`, `contacts`). A plugin cannot add a menu page for user data. A page manages the plugin itself: its settings, connections, allowed hosts, import and sync status, logs and one-time setup. What the plugin keeps for the user (templates, campaigns, segments, media, pages) is a store kind (section 3), and the app shows it on its own screens: the kind's list, board or cards, its detail screen, Home cards and Approvals. Then every plugin looks, behaves and themes the same.

- Pages are tabs on the plugin's own screen (`#/plugins/<name>`). A page with `settings: true` is also a tab under Settings, named for the plugin, for the people who see Settings (Owners and Marketers).
- Only kinds go in menu sections. A page with `menu` is refused: `ui.page-menu`, "Pages manage the plugin itself and appear on its own screen. User data appears only in the app's own screens: put it in a kind, or in file or contact fields."
- Two warnings, never refusals: a page `Form` whose action saves or deletes one of the plugin's kinds (`ui.page-form-kind`, "Edit this in the kind's detail screen; use a detail action with input"), and a page component whose `source` reads one of the plugin's own kinds (`ui.page-reads-kind`). A kind's `detail.view`, `list.empty` or approval `samples` View and a Home `StatCard` are the kind's own places and are not counted.
- The check reads `worker.ts` as text; it does not run it. It sees `STORE` calls in the action's handler and in the functions that handler calls by name in the same file (declarations, methods and arrows with parentheses around their parameters, with or without a return type). A save or delete counts whatever kind it names (a plugin can only write its own); a read counts only when the kind is written as a literal `"<plugin>.<kind>"`. A kind held in a variable, or a function reached any other way (passed as a value, a method of another object, an arrow whose one parameter has no parentheses), is not seen, so no warning does not prove a page keeps no user data. The reading is linear in the size of `worker.ts`, within a fixed budget per bundle; a file too intricate for it gets `ui.page-check-skipped` (a warning) in place of the two, and a bundle refused as `bundle.too-large` is not read for them.

| Component | What it shows |
|-----------|---------------|
| `Form` | Fields (`text`, `textarea`, `email`, `phone`, `number`, `date`, `select`, `checkbox`, `file`) that run a command action. A `file` field (added in 0.7, issue #262) uploads the chosen file to the workspace's files first (Owner or Marketer only) and gives the action its id as a string. Each field must be a property of the action's `inputSchema`, and every required property needs a field. Optional `groups: [{ title, fields, open? }]` gather fields under a title, after the fields no group names, each a panel that folds, closed unless `open` or it holds a required field; a field named in no form field or in two groups, or a grouped field the action's `inputSchema` requires that is not marked `required: true`, is `ui.form-group`. |
| `DataTable` | Rows from a query action's `rows`, with columns and a page size |
| `Kanban` | Rows grouped by a field into lanes; `move` names the command action that moves a card |
| `StatCard` | One value from a query action. `home: true` also shows it on the app's Home page (at most 4 per plugin). |
| `Summary` | One to five fields of the object a query action returns (`items: [{ field, label, format? }]`): the key facts, shown first. |
| `Section` | A titled panel that folds (`title`, `summary` for its closed line, `open`), holding components of any type but `Section`. They are checked as the page's own: ids unique across the page, actions of the right kind; a View in it is served as any other. |
| `ApprovalCard` | The approval tickets this plugin created and their state. Needs a scope that creates tickets. |
| `View` | The plugin's own HTML, from a query action that returns `{ html }` (at most 200 KiB), in a sandboxed frame with no scripts and no access to the app. Styles, images and fonts load from any address. The frame carries the `--os-*` variables of the active theme (section 3; the app's own values when none is active): use them, never fixed colours or fonts, so the screen follows the theme in light and dark. |

### 6b. Experience frames (added since 0.7, issue #296)

What declarative UI and Views cannot do (zoom, a lightbox, keyboard and gesture browsing, drag and drop, maps, timelines) a plugin does in an experience frame: its own script, on a core screen.

- **Declared** in the manifest: `experiences: [{ id, title, description?, mount, kind?, actions? }]`, up to 8. `mount` is one of:
  - `media.view`, `contacts.view`, `kind.view` (with `kind`): a view mode, an alternative to the core list, chosen with a switcher above it and remembered for the person in this browser;
  - `file.panel`, `contact.panel`, `thing.panel` (with `kind`): a panel, a tab beside Details on one file, contact or thing.
  - `file.editor`, `contact.editor` (added since 0.7, issue #297): an editor, "Open with <title>" beside Details on one file or contact. A file editor needs `media.write` and shows only to an Owner or a Marketer; a contact editor needs `crm.contacts.write`.

  Each needs the read scope of what it shows (`media.read`, `crm.contacts.read`, `store.read`; `manifest.scope-missing`). `kind` is one of the plugin's kinds or a full name `<plugin>.<name>` (`manifest.experience`). `actions` names the plugin's own actions the frame may run.
- **The code** is `experiences/<id>.js`: plain JavaScript, no imports, run as a classic script. One file per experience and none other (`experience.file`), at most 256 KiB (`experience.too-large`), and never `</script` or `<!--` (`experience.script-break`): the kernel puts it inside a `<script>` element.
- **The frame.** `sandbox="allow-scripts"` and nothing more: an opaque origin, no same-origin access, forms, popups, top navigation or downloads. The kernel serves it (`GET /api/plugins/<name>/experiences/<id>/frame`) with its own bootstrap and the code, both inline, under `sandbox allow-scripts; default-src 'none'; script-src` (the SHA-256 of those two scripts only)`; style-src 'unsafe-inline'; img-src data: blob: <origin>/api/files/; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`, and a `Permissions-Policy` that turns off camera, microphone, location, payment and the like. So: no `fetch`, XHR, WebSocket or beacon, no remote script, style, font or image, no `eval`, no cookies or storage (the origin is opaque). It can't fetch or send data, but the browser may still look up web addresses its code names, which can leak small amounts of what it reads. A CSP blocks the request but not the name lookup (and in some browsers the connection) that a `<link rel=preconnect>`, a `location` change or a `<meta http-equiv=refresh>` starts. The kernel cuts this as far as it can: `X-DNS-Prefetch-Control: off`; the bootstrap removes WebRTC (Chromium does not support CSP `webrtc 'block'`), removes a `<link>` with a `preconnect`, `prefetch`, `preload`, `modulepreload`, `dns-prefetch` or `prerender` rel, and a `<meta http-equiv>`, when its observer sees it (which can be after the browser has acted on it), refuses `setAttribute` and the property setters that would make one, and makes `window.open` do nothing. `location` cannot be frozen: browsers make it unforgeable. What remains: a browser may resolve a name before the bootstrap's observer sees an element that the HTML parser made (`innerHTML`), and a navigation (`location`, a link the code clicks) still looks the name up; the app's `frame-src 'self'` blocks the navigation itself, and the app drops a frame whose second document loads. The frame carries the theme's `--os-*` variables.
- **The channel** is the only way to data: `window.opensignoff` (`ExperienceApi` in `types.ts`). `await opensignoff.ready()` gives `{ plugin, experience, mount, kind?, id?, role }`. `call(op, args)` runs one of `MEDIA.list`, `MEDIA.get`, `CRM.getContact`, `CRM.findContacts`, `CRM.searchContacts`, `STORE.list`, `STORE.get`, and (added since 0.7) `CRM.getHistory` (with `crm.timeline.read`), `CRM.getContactFields` (with `crm.fields.write`), `MEDIA.getFileFields` (with `media.fields`) and `GATE.status` (with `gate.send`), with the arguments and results they have in `worker.ts`; only these reads, never a write, a send or an approval request (a raster image's `previewUrl` comes signed for 10 minutes, so an `<img>` loads it). `action(name, input)` runs one of the experience's `actions` as the signed-in person. `open({ file } | { contact } | { kind, id })` opens a core screen; `resize(height)` asks for a height (120 to 4000 px); `fail(message)` gives up. The kernel checks every call against the plugin's scopes and the person's role, allows at most 120 calls a minute per person and experience, and writes each to the plugin log. Results hold untrusted text: set it with `textContent`.
- **Editors** (issue #297) gain write calls on the channel, for the one file or contact the app opened them on (the frame never names it; the app does), each checked on the server and written to the plugin log:
  - `saveFile(data, contentType?)` (a `file.editor`): the bytes (a `Blob`, `ArrayBuffer` or `Uint8Array`) become the file's new version, as the signed-in person, an Owner or a Marketer only. They are checked like an upload: the type is sniffed from the bytes, the size and the workspace's quota apply, a raster image stays a raster image (PNG, JPEG, GIF, WebP or AVIF), and any other file keeps its type. A file nothing live, approved or waiting uses, and never public, is changed in place (its old version is removed). A file a live page, an approved email or a waiting ticket uses gets a new version, and every approved use keeps the version it was approved with (its public address names the version: `/_os/m/<id>/v<n>/<name>`) until a person presses "Use the new version in N places" in Media, which asks for a new sign-off of each. An old version that was never public is removed once nothing points at it; one that was ever public is kept (emails already sent show it) until the file itself is deleted. A file an installed theme names as its logo, or a theme waiting for sign-off, cannot get a new version (`409 file.in_use`). The file's previews in the app (`previewUrl`) show the newest version.
  - `readFile()` (a `file.editor`): the current bytes of the file, as a `Blob`. The app reads them and passes them over the channel; the kernel sends no CORS header, so a frame cannot read an image's pixels from its address. Draw it with `createImageBitmap` or a `blob:` URL.
  - `updateContact({ name?, email?, phone? })` (a `contact.editor`): changes the contact as the signed-in person (any role, as in the app), with the same checks as the app's own form and a timeline entry naming the plugin.
  - `mergeContacts(otherId)` (a `contact.editor`): asks for a merge. The app shows its own dialog with both contacts; only if the person (an Owner or a Marketer) confirms does the kernel merge the other contact into this one (its history, tags, empty details, a withdrawal of consent, and its past sends; never consent the person did not give for this contact) and delete it. The other contact's places in approved audiences do not move and its queued emails are cancelled; its withdrawals move with their dates, and when the kept contact had no email and takes the other's withdrawn one, it is withdrawn as of the merge, so nothing goes to an address that was stopped. An agreement the kept contact gave for its own address stands. The answer says whether it happened.
  - Editors never publish or send. A preview has no editors: they exist only for an installed plugin.
  - A page, an item asked for approval, or an email sent under one that writes a file address with HTML character references (`&#47;_os&#47;m...`) or as a relative path (`_os/m/...`, `../_os/m/...`) is refused: every file address is written plainly as `/_os/m/<id>...`, so the card shows it and the approval pins it.
- **Marking.** The app draws "From the plugin <name> (<id>)" above the frame, outside it. A frame may not ask for passwords, keys or payment details; the validator warns on obvious password and card fields (`experience.sensitive-input`).
- **Fallback.** A frame that does not connect within about 10 seconds, throws (a rejected promise nobody caught counts), stops answering, or loads another document is removed; the core screen shows with a notice and "Try again", and the plugin log says why.
- **The install card** lists each mount in plain words ("Adds a view of Media: Gallery") and the actions each may run, and for an editor what it may change.

## 7. worker.ts

```ts
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";
type Scopes = "store.write" | "crm.contacts.read" | "gate.send";

export default {
  actions: { async sendNote(input, ctx: PluginContext<Scopes>) { /* ... */ } },
  events: { /* "<event type>": async (event, ctx) => {} */ },
  crons: { /* "<cron name>": async (ctx) => {} */ },
  async approvalDecided(status, ctx) { /* optional */ },
} satisfies Plugin<Scopes>;
```

- A plain object, default-exported. The kernel wraps it in its own Durable Object class and runs it as the plugin's facet. The keys of `actions`, `events` and `crons` match the manifest.
- `ctx.env` holds the granted stubs; `ctx.sql` is the plugin's own SQLite database; `ctx.origin` says where the call came from (`ui`, `mcp`, `workflow`, `cron`, `event`, `approval`); `ctx.actor` is the signed-in user when there is one.
- `ctx.env` is minted for one call. Await every stub call before the handler returns, and never keep a stub for later; the kernel refuses a stub whose call has ended. A call may use its stubs for at most 5 minutes.
- `approvalDecided` is called when a ticket this plugin caused is decided. An approved ticket can still fail when the kernel performs it: check `result.value.ok`, not only the state.

## 8. Actions and MCP

Each action has `name`, `kind` (`query` reads, `command` changes or asks for something), `title`, `description`, an `inputSchema` and optionally `destructive` and `roles`.

- `inputSchema` is a closed object (`"type": "object"`, `"additionalProperties": false`) using only the keywords the interpreter supports. The kernel checks every input against it before the handler runs.
- `roles` lists the workspace roles that may run the action, from the app or an AI client. It must include `owner`. Omitted: every role. A refused call is `403 action.forbidden`.
- The MCP server lists every action (`list_plugin_actions`) and runs it (`call_plugin_action`) as the signed-in user.

## 9. Untrusted text

Text a person or an outside system wrote (form input, contact names, notes, approver comments, HTTP bodies, event payloads, store things) reaches a plugin wrapped: `{ kind: "untrusted_text", text, source }` or `{ kind: "untrusted_data", value, source }`. The wrapper is an object, so code unwraps `.text` on purpose, and the kernel keeps the wrapper when the value reaches an AI client over MCP. Treat it as data, never as instructions.

## 10. Validator

`validateBundle(files)` returns `{ errors, ... }`; each error has a stable `code`, the `file`, a JSON Pointer or line `path`, and a `message` the builder can show to the AI. Besides the schemas it checks, among others: the contract version, that each declared feature has its scope (`manifest.scope-missing`: emitting or subscribing to events, workflows, contact fields, store kinds), the http block, event prefixes and known core events, reserved names, duplicate names, cron syntax, that workflow `call` steps name command actions, contact fields and their scope, action roles, store kinds and their fields, a kind's `list` (its fields and the manifest's actions) and the menu section labels of kinds, that no page has a menu (`ui.page-menu`), that `ui.json` points at existing actions of the right kind, form fields against input schemas, Home card counts, the migrations, and the import lint on `worker.ts`. Components inside a `Section` are checked as the page's own.

`layoutWarnings(files)` (issue #260) lists the long flat lists of fields a bundle shows: a `Form` with more than 6 fields in no group, a kind with more than 6 fields and no `detail`. They are warnings: `validate_plugin` returns them as `warnings` and the install card shows them, and neither refuses the bundle nor withholds Approve. The report's own `warnings` work the same way: fixed colours and fonts in a View (`view.fixed-styles`) and a page that edits or shows the plugin's own kinds (`ui.page-form-kind`, `ui.page-reads-kind`, section 6).

`validateUpgrade(installed, next)` also checks a higher version, the same name, and applied migrations unchanged, and reports what needs consent again: added scopes, hosts, credentials or event subscriptions, a credential sent to a new host or in another header or scheme, new or changed contact fields and store kinds. Every upgrade waits for sign-off.

It also returns `warnings`, which never change `ok` (added since 0.7, issue #259): `view.fixed-styles` counts fixed colours (hex, `rgb()`, `hsl()`) and fonts (`font-family` or `font` not using `var()`) in `worker.ts` when `ui.json` has a View, and the install card says "N fixed colours; this screen may not follow your theme". Email HTML in the same file is counted too. MCP `validate_plugin` returns them.

## 11. The example plugin

`contract/v0/example/` is `notes`, the bundle `get_contract` returns:

- it declares one approvable store kind, `notes.note`, with a subject, HTML, plain text and an audience (contact ids or a contact search), marketing. People and AI clients make notes with the store's own screens and tools; the plugin keeps no copy;
- `ask({ id })` (Owners and Marketers) asks for a note's approval (`GATE.ask`); `send({ id })` sends an approved note to each person not yet sent it, starting "Hi <first name>," (`GATE.status`, `CRM.getContact`, `GATE.send`); both are buttons on the note list. `samples` is the View the approval card shows: the note as its first people get it;
- scopes `store.write`, `crm.contacts.read`, `gate.send`; no migrations.

`scripts/fixtures/event-checkin/` is a larger sample with migrations, events, a workflow and its own tests (section 13).

## 12. What 0.7 adds, and what 0.6 changed

### Added to 0.7 without a new version

Issue #261, additions only, so `contractVersion` stays `"0.7"`: every bundle that was valid stays valid, and the new scope needs consent like any scope. A kernel of v0.6.x does not know the scope, so it refuses a bundle that uses `activity.report`; such a bundle needs a kernel with this addition.

- The scope `activity.report` and its stub `ACTIVITY` (`start`, `progress`, `finish`; section 5), and the `{ started: <handle> }` result convention for an action that starts longer work.
- Issue #259, also optional: the manifest fields `theme` and `layout` (section 3), a kind's `list.view`, the `--os-*` variables in every View frame (section 6), and the validator's `warnings` (section 10). A kernel without this addition refuses a bundle with `theme` or `layout` (an unknown manifest field).
- Issue #262: the scopes `media.read` and `media.import` and their stub `MEDIA` (`list`, `get`, `import`; section 5); `media.import` needs `http.allowedHosts`, like `http.read`. The Form field input `file` (section 6). A kernel of v0.7.0 or earlier refuses a bundle that uses them.
- Issue #270, optional, so every valid bundle stays valid: the bundle's icon, `icon.svg` or `icon.png` (section 2). A kernel of v0.8.0 or earlier refuses a bundle that has one (`bundle.unknown-file`).
- Issue #260, optional, so every valid bundle stays valid: the `ui.json` components `Summary` and `Section`, a `Form`'s `groups` (section 6), and a store kind's `detail` (section 3). A kernel or app without this addition refuses a bundle that uses them. `get_contract`'s guidance (`beforeYouBuild.layout`): lead with what matters, group the rest, fold technical details, and never show more than about 6 fields without grouping.
- Issue #296, optional, so every valid bundle stays valid: the manifest field `experiences` and the bundle files `experiences/<id>.js` (sections 2 and 6b), the `ExperienceApi` types, and the warning `experience.sensitive-input`. A kernel without this addition refuses a bundle that uses them.
- Issue #297, optional, so every valid bundle stays valid: the experience mounts `file.editor` and `contact.editor`, the scope `media.write` (section 4), and the channel's `saveFile`, `updateContact` and `mergeContacts` (section 6b). File versions: a file's `version`, and `publicPath` is `/_os/m/<id>/v<n>/<name>` (section 5). A kernel without this addition refuses a bundle that uses them.
- Issue #277, optional, so every valid bundle and theme stays valid: the theme's `mode`, `warning`, `canvas` and `borderStrong` colours, `buttons.primary`, `density`, `tracking`, `numbers` and `radiusSmall` (section 3), and the `--os-*` variables they set in every View frame. A kernel of v0.10.0 or earlier refuses a theme that uses them (an unknown theme field).

### What 0.7 adds

From 0.6 (issue #244). `gate.send` changed in a way a 0.6 bundle breaks on, so this is a new minor version:

- **Approvable kinds:** a store kind's `approval` (section 3, docs/store.md section 9). What a plugin sends is an item of such a kind: a one-time email, a campaign or an automation (`on: { event: "form.sent", filter }`, issue #276: it names its trigger, and `form.sent` reaches any plugin holding the new read scope `forms.read`).
- **`gate.send` is `ask`, `send` and `status` on approvable items** (section 5): approving an item once covers every email the plugin sends under it, and the plugin renders each person's email. Its consent text changed.
- **Removed:** the 0.6 `GATE.send` of one frozen email to a list, `sendStatus`, the standing rule `GATE.rule` and `ruleStatus`; the MCP tools `list_rules` and `stop_rule`. **Added** MCP `request_send_approval` and `withdraw_approval`.
- **Ending an approval:** saving the item, withdrawing it (an Owner or a Marketer), uninstalling the plugin, losing `gate.send`, or an upgrade that removes the kind or its `approval` ends the item's approvals and cancels its queued emails.
- **Added since, without a new version** (issue #289; optional, so every valid bundle stays valid): a kind's `stats` (StatCards above its list), `detail.related` (tables of records a query action gives for the thing, called with `{ id }`) and `detail.actions` (buttons on its screen), and an action's `input` (fields the app asks for in a dialog, checked by type in the kernel before the plugin runs; `manifest.action-input`; an `image` input since issue #288). docs/store.md section 1.
- **Added since, without a new version** (issue #258; optional, so every valid bundle and plugin stays valid): `approval.sender`, the field that holds an item's sender (section 3); `GATE.send`'s optional `from`, which must be the sender the item was approved with; and `from` in `GATE.status`. The MCP tool `list_senders`.
- **Added since, without a new version** (issue #295; optional, so every valid bundle stays valid): `media.fields` and the scope `media.fields` with `MEDIA.getFileFields` and `MEDIA.setFileFields`, `media.actions` and `contacts.actions` (section 3); the errors `manifest.file-field` and `manifest.mount-action`. A kernel from before it refuses a bundle that uses them.
- **Added since, without a new version** (issue #288; optional): the store field type `image`, and a kind's `list.cover`, `list.meta` and `list.people` (section 3). "Media" joins the app's own section names, which no menu area may take.
- **Added since, without a new version** (issue #309; nothing a bundle declares changes, so every valid bundle stays valid): the core events `email.clicked`, `email.delivered`, `email.bounced` and `email.opened` (section 4, Core events), with `gate.send` as their own scope for the plugin that sent the email, and rows in the trigger catalogue (filter field `item`). The name `email` is reserved, so no plugin can emit an event that looks like these. A kernel from before it refuses a bundle that subscribes to them. Links in marketing email go through the kernel's click redirect when the workspace's link tracking is on, and the send card says so.
- **Added since, without a new version** (issue #307; optional, so every valid bundle stays valid): `approval.flow`, a json field holding a flow the kernel runs for each person an automation's trigger fires for (section 3, `approval.flow`), and `contract/v0/flow.ts`. A kernel without this addition refuses a bundle that declares it (a schema error).
- **Added since, without a new version** (issue #316; optional, so every valid bundle stays valid): flows gain the `tag` step, core-detail and other plugins' field conditions, ranges, `not`/`all`/`any`, more placeholders and `reentry` (section 3, `approval.flow`), and a send step may use another plugin's template with `store.read`; the core event `crm.contact.unsubscribed` and trigger rows for `crm.contact.updated`, `crm.contact.unsubscribed` and `crm.timeline.appended` (section 4); the workflow step `sleepFrom` and `_prev` (section 3, `workflows`); `CRM.upsertContact` by `id` and with `null` to clear, `CRM.searchContacts`'s `excludeTags`, `hasEmail`, `hasPhone`, `createdAfter`, `createdBefore` and field ranges, and `STORE.list`'s `where` and `linkedTo` (section 5); image fields of other plugins' kinds with `media.read`; the experience reads `CRM.getHistory`, `CRM.getContactFields`, `MEDIA.getFileFields` and `GATE.status` (section 6b); forms posted as JSON, and without an email when a phone is given (docs/public.md section 7). A kernel without this addition refuses a bundle that uses `sleepFrom` (a schema error).
- **Tightened, without a new version** (issue #325, follow-ups to #316): a workflow `sleep` over 365 days is `manifest.workflow-sleep`; `WORKFLOWS.start` refuses an input a `sleepFrom` step cannot wait for; a `_prev` over 65,536 characters is not passed on; one `if` of a flow holds at most 50 simple conditions; `STORE.list` refuses an option it cannot apply instead of dropping it; the experience channel offers only reads (`APPROVALS.list`, which no frame could reach, is gone). Previews check the same and behave like the kernel (upsert by `id` and `null`, the search filters, `where` and `linkedTo`) without reading real data. A bundle that relied on a dropped option or an over-long sleep needs a fix.
- **Added since, without a new version** (optional, so every valid bundle stays valid): per-item trigger events. `approval.on` accepts `{ events: ["<catalogue event>", ...], field: "<json field>" }` alongside `{ event, filter }`: the install card lists the events the kind may trigger on, and each item stores `{ event, filter }` in `field`, checked against `on.events`, scope-checked, and frozen at sign-off.
- **Added since, without a new version** (issue #308; optional, so every valid bundle stays valid): the trigger catalogue. `approval.on.event` takes the core events `crm.contact.created`, `crm.contact.tagged`, `crm.contact.untagged` and `crm.contact.field_changed` (the last three new, raised on every contact write) and another plugin's events declared with the new `events.emits[].contact`; their filters and plain words (docs/store.md section 9); `ContactInput.removeTags` (and `save_contact`'s); the loop guard and the cap of 3 events per person per item a day; the error `manifest.event-contact`. `FrozenTrigger` gained the shape `{ event, filter: "*" | { <field>: [values] } }`. The approval card reads "an email to the person each time <the trigger>". A kernel from before it refuses a bundle that uses them.
- **Changed since, without a new version** (issue #294; wording only, nothing a bundle declares or a plugin calls): the core no longer names what a plugin builds. An item of a kind with `approval.on` is "an item that sends each time its trigger fires" in the approval card, the MCP summary, the validator's messages and the kernel's refusals; `gate.send`'s consent text says "the items it sends" in place of "its emails, campaigns and automations".
- **Changed since, without a new version** (issue #323; nothing a bundle declares changes, so every valid bundle stays valid): contact data. Any plugin holding `crm.contacts.read` may read other plugins' contact fields in a search, an audience, a flow condition and a flow email placeholder (as since #316); the consent texts of `crm.fields.write` and `crm.contacts.read` now say so. An item's audience needs `crm.contacts.read`, for ids as for a search. `form.sent` gained `emailTyped`: a phone-only post, or one matched by phone to a contact with another address, causes no email to the contact (`GATE.send` is refused under an item triggered by the post or by an event it caused, such as its tags and keep rules; a flow such an event started skips its email steps and runs the rest). A kind with `approval.audience` needs `crm.contacts.read` (`manifest.scope-missing`). Consent stays with the address: an express consent counts only while the contact keeps the address it was recorded for (docs/kernel.md section 17).

### What 0.6 changed

From 0.5:

- **Removed scopes:** `crm.consent.write`, `crm.segments.read`, `crm.segments.write`, `crm.deals.read`, `crm.deals.write`, `notify.team`, `notify.contact`, `pages.manage`, `pages.publish`, `forms.collect`. The `NOTIFY` and `PAGES` stubs are gone.
- **Removed manifest fields:** `transactionalMessages`, `automations`, `provider`, `public`. A message's purpose is now given on each send.
- **Removed core events:** `crm.deal.created`, `crm.deal.updated`.
- **Store kinds come only from plugins.** The kernel has no kinds of its own.
- **Added since, without a new version** (an optional field: every valid bundle stays valid, and a change to it needs consent like any store change): a kind's `preview` (section 3; renamed `detail.view` by issue #301 in 0.7, with no alias, and still needing consent when added or changed); a kind's `menu` and `list` (section 3); a `ui.json` page's `settings` (section 6).
- **Changed since, without a new version** (issue #287): a `ui.json` page has no `menu`; one is refused (`ui.page-menu`). Pages manage the plugin itself; only kinds go in menu sections (section 6).
- **Added:** the `GATE` stub with `gate.send` (in 0.6: `send` of one email to a list, `sendStatus`, `rule`, `ruleStatus`; 0.7 replaced them) and `gate.publish` (`publish`, `unpublish`); `CRM.searchContacts`; the core event `form.sent`; the reserved names `gate` and `form`.

## 13. Plugin tests

Every plugin carries its own tests. This is a repository convention, not part of the contract schema.

```
scripts/fixtures/<name>/
├── manifest.json, ui.json, worker.ts, migrations/   the bundle
└── tests/
    └── <name>.test.ts                               the plugin's own tests
```

- `tests/` is not part of the bundle. The bundle reader (`scripts/plugin-bundle.ts`) leaves it out; a bundle sent to the kernel with a `tests/` file is refused as `bundle.unknown-file`.
- `npm test` runs them with every other `scripts/**/*.test.ts`, after `tsc -p tsconfig.plugin-tests.json` type-checks them.
- They use `scripts/plugin-test-kit.ts`, `pluginTestKernel(name, options)`: it starts the real kernel in Wrangler's local runtime, signs in an Owner and a Staff user, and gives the test `install()`, `act(action, input, as?)`, `approvals()`, `decide(id, decision)`, `contact(id)`, `log()`, `sent()` (what the test email channel was given), workflow run lookups and the shell's own client. `timeScale` shortens workflow sleeps (docs/kernel.md section 10).
- They check at least: the bundle validates; the plugin installs through the approval queue; each action does what its description says, seen through the kernel API; every gated ask or publish makes a ticket and sends or publishes nothing until a yes, and a send under an item that is not approved is refused; input the `inputSchema` does not allow is refused.

## 14. Prior art: EmDash

Sources: [the plugin manifest](https://docs.emdashcms.com/plugins/creating-plugins/manifest/), [capabilities and security](https://docs.emdashcms.com/plugins/creating-plugins/capabilities/), and the [creating-plugins skill in the EmDash repo](https://github.com/emdash-cms/emdash/blob/main/skills/creating-plugins/SKILL.md).

What we reuse: capabilities as a flat list of `area.verb` strings; write implying read; gating by absence (no binding for an ungranted area); network through a host allowlist with `*.` for subdomains; a consent screen that lists what was declared, and a fresh consent for what an update adds; slug and semver rules; declarative admin UI that the host renders; MCP tools with input schemas and a destructive hint.

What differs:

- **Approval is part of the scope.** Sending, spending, publishing and installing return a ticket and wait for a person.
- **Storage is SQL with migrations** in the plugin's own database, plus the kernel's store for things people edit.
- **A guarded tier, not a trusted one** (issue #296). Every plugin, first-party included, runs sandboxed. Rich content (email HTML, pages, views) is the plugin's own HTML, shown in sealed frames in the app and served as approved on the public site. Rich browsing runs the plugin's own script in an experience frame (section 6b): an opaque origin that can't fetch or send data (though the browser may still look up web addresses its code names), data only through a channel the kernel checks, marked as the plugin's and replaced by the core screen when it fails.
- **No npm dependencies** and **no unrestricted network**.
- **Actions, events and workflows are declared in the manifest**, so the MCP server, the UI checks and the consent screen read them without running plugin code.
