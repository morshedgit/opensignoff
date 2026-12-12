# One store for built-in things, one gate for what leaves

Templates, campaigns, segments, forms, pages and automations are kinds the kernel defines. An MCP client or a person in the app creates, changes and uses them directly; plugins add to them (more fields, new kinds, a view) and do not hold them.

The model has three parts:

1. **The store.** Every built-in kind of thing is a description (its fields and its links to other things). The kernel keeps every thing of every kind in one table and gives the app and MCP the same four operations for every kind: create, read, change, list. Contacts stay the kernel's own record of people (docs/kernel.md section 5); they are not in the store.
2. **The gate.** Inside the system things are free to create and change. What leaves it (an email, a text message, a published page) is checked when it is asked for (consent, stops, the suppression and do-not-contact lists, the channel's conditions), frozen exactly as it will leave, held for a person's yes, and checked again when it leaves.
3. **Plugins extend the store.** With permission a plugin adds a kind, adds fields to a kind, or reads and writes things of a kind. Its records are in the same store, visible to campaigns and to AI clients. A plugin can also show a sandboxed custom view (a preview, an editor) next to the five declarative components.

| File | What it is |
|------|------------|
| `worker/kernel/kinds.ts` | The built-in kind descriptions, the field types, and the check of one thing against its kind (pure) |
| `worker/kernel/store.ts` | The `things` and `thing_links` tables: create, read, change, list, delete, plugin kinds and fields |
| `worker/kernel/gate.ts` | `channelProblem`: what a channel needs (sender, business, a STOP-capable provider), the one place it is checked |
| `worker/kernel/email-html.ts` | An HTML template's check, its rendering with escaped values, the kernel's footer in HTML, and the approval card's frame of it |
| `src/shell/store-view.ts` | The generic screen for every kind: the list, one thing, the form built from the description |

## 1. Kinds

A kind is a description:

```ts
type Kind = {
  name: string;          // "template", or "<plugin>.<name>" for a plugin's kind
  title: string;         // "Template"
  plural: string;        // "Templates"
  owner: "core" | string;// the kernel, or the plugin that declared it
  fields: FieldDecl[];   // in display order
};
type FieldDecl = {
  name: string;          // a key in the thing's data; "<plugin>.<name>" for a plugin's field
  title: string;
  type: "text" | "longtext" | "html" | "number" | "boolean" | "choice" | "date" | "link" | "json";
  required?: boolean;
  max?: number;          // characters for text kinds, the bound for numbers
  options?: string[];    // choice
  to?: string;           // link: the kind it points at
  description?: string;
  plugin?: string;       // set for a field a plugin added
};
```

Every thing also has `id`, `kind`, `name` (one line, 1 to 120 characters), `owner` (`core` for things made by people or the kernel, otherwise the plugin that made it), who made and last changed it and when, and a `revision` that counts changes.

Field types and their checks, the same for every kind:

| Type | Value | Check |
|------|-------|-------|
| `text` | string | one line, no control characters, at most `max` (default 200) |
| `longtext` | string | at most `max` (default 10,000); line breaks allowed |
| `html` | string | the email HTML check (section 6), at most `max` (default 100,000 bytes) |
| `number` | number | finite, within `max` when given |
| `boolean` | boolean | |
| `choice` | string | one of `options` |
| `date` | string | `YYYY-MM-DD` |
| `link` | string | the id of a thing of kind `to` that exists |
| `json` | any JSON | at most 16 KiB, and the kind's own check (below) |

A kind may add one check of its own for a `json` field or across fields. That is where a kind's meaning lives; the store itself knows only the table above.

**Built-in kinds** (`kinds.ts`):

| Kind | Fields | Its own check |
|------|--------|---------------|
| `template` | `subject` text 200, `text` longtext (required), `html` html | the placeholders of `subject`, `text` and `html` are the kernel's four blanks (`contact.name`, `contact.firstName`, `business.name`, `business.address`), with optional defaults |
| `segment` | `rule` json (required) | the segment rule language (docs/kernel.md section 24, `checkRule`); a plugin's rule follows `pluginRuleProblems` |
| `campaign` | `channel` choice email/sms (required), `segment` link to segment (required), `template` link to template, `subject` text 200, `body` longtext, `openTracking` boolean | a template or a body, not both; an SMS has no subject and no HTML |
| `form` | `formId` text 40 (required; an identifier, `[a-z][a-z0-9-]{0,39}`, unique among form things, and what a page places with `<os-form ref>`), `title` text 80, `fields` json (required), `submitLabel` text 40, `consent` json, `thanksPath` text 100 | the field list and consent of a `public.forms` entry (docs/contract.md section 3), by the validator's own form checks |
| `page` | `path` text 100 (required), `title` text 200 (required), `description` text 500, `html` longtext 200,000 (required), `css` longtext 50,000 | none in the store; the page check runs at the gate (section 4) |
| `automation` | `trigger` json (required), `steps` json (required), `dailyCap` number 1 to 100,000, `endsAt` date | a trigger `{ event: "crm.contact.created" \| "form.submitted", form? }` and 1 to 10 steps, each `{ sleep: "<duration>" }` (the manifest's duration format) or `{ send: "<template id>", channel }` |

The kinds a plugin declares (section 5) are listed next to these.

## 2. The store

D1 migration `0030_store`:

- `things (id, kind, owner, name, data, created_by, created_at, updated_by, updated_at, revision)`: `data` is the JSON object of the thing's fields. Indexes on `(kind, name)` and `(kind, owner)`.
- `thing_links (from_id, field, to_id)`: one row per link field that holds an id, rewritten in the same batch as every write, so "what points at this" is one indexed query. A link is checked when it is written; a thing can be deleted while others point at it, and the gate refuses an ask whose link is gone.

Reads and writes go through `store.ts`, never SQL in other modules. A write is checked against the kind as installed now and stored in one batch with its links; a change may name the revision it read (`revision`); if the thing changed since, it is refused as `409 thing.changed`.

**A plugin's field values** are kept in `data` under `<plugin>.<field>`. They are read only while the plugin is installed and declares that field with the same type, the rule for contact fields (docs/kernel.md section 22): an uninstalled plugin or a changed declaration never shows a stale value, and a rollback brings it back.

**Limits**: 1,000 things per kind and 64 KiB of data per thing.

**Who may do what** (`/api` and MCP alike):

| Who | Read and list | Create, change, delete |
|-----|---------------|------------------------|
| Owner, Marketer | every kind | every kind |
| Staff | every kind | nothing |
| A plugin with `store.read` | every kind | nothing |
| A plugin with `store.write` | every kind | things it owns, its own fields on any thing, and things of its own kinds |

A segment or campaign that would let a plugin read a contact's consent is not possible through the store: a segment thing holds a rule and never a member, and a campaign thing holds what to send, never how the send went. How a send went is the gate's record (section 4), readable by Owners and Marketers only.

### API

| Route | Access | |
|-------|--------|---|
| `GET /api/kinds` | any role | every kind with its fields, built-in and from plugins |
| `GET /api/store/:kind?text=&after=&limit=` | any role | the things of a kind, newest change first, 50 a page (at most 100) |
| `GET /api/store/:kind/:id` | any role | one thing, with what it links to and what links to it |
| `POST /api/store/:kind` | owner, marketer | `{ name, data }`; `201 { thing }` |
| `POST /api/store/:kind/:id` | owner, marketer | `{ name?, data, revision? }`; `data` replaces the fields given and keeps the rest |
| `POST /api/store/:kind/:id/delete` | owner, marketer | |
| `POST /api/store/campaign/:id/send` | owner, marketer | asks for sign-off on the campaign (section 4); the ticket's answer |
| `POST /api/store/page/:id/publish` | owner, marketer | asks for sign-off on publishing the page (section 4) |

Text that a plugin wrote leaves the kernel wrapped as `untrusted_text` with source `plugin`; text a person wrote, as source `user`. MCP adds the same wrapping as everywhere (docs/mcp.md section 7).

### MCP

`list_kinds`, `list_things`, `get_thing`, `save_thing` (create, or change with `id`), `delete_thing`, and the two asks: `send_campaign` and `publish_page`. The older `request_campaign` (a campaign written inline), `save_segment` and `list_segments` stay and use the store.

### The kinds that were tables before

- **Segments** moved: the `segments` table's rows became `segment` things with the same ids (migration `0030_store`); the old table is no longer read. `segments.ts` keeps its functions (`listSegments`, `getSegment`, `saveSegment`, `deleteSegment`) and its rules, and reads and writes the store. A plugin's segment is a thing it owns.
- **Campaigns** split in two: what to send is a `campaign` thing; the send (the frozen list, its state, who approved it, each recipient's outcome) stays in `campaigns` and `campaign_recipients`, which are the gate's record. Each `campaigns` row gained `thing_id` and `html`; the migration made one thing per existing row with the same id and pointed the row at it. A campaign thing can be asked for again once its last send has ended.
- **Templates** are new: before this, a template lived in the plugin that used it (docs/kernel.md section 21, still true for `NOTIFY.contact`'s inline templates).
- **Forms, pages and automations** were only plugin declarations; the plugin-declared ones work as before, and the kinds add ones that need no plugin. A page or form thing is published under the owner `core`: its forms post to `/_os/f/core/<form id>`, where the form id is the form thing's `formId` field, and the live page keeps a snapshot of each form, so changing the form thing later takes the form off the live page until the page is published again (the same rule as a plugin update).

## 3. Links

A `link` field holds the id of another thing. Links are live inside the store: a campaign shows the template as it is now. They are frozen at the gate: when a campaign is asked for, the template's subject, text and HTML are copied into the send record and the ticket, so changing the template while the ticket waits, or after it was approved, changes nothing that goes out. The card shows the template's id and revision as they were. A thing can be deleted while others link to it; reading them shows the link as gone, and a campaign whose template or segment is gone is refused when it is asked for.

## 4. The gate

Every path that sends or publishes has two checks, an ask and a release. The channel's conditions are checked only by `gate.ts channelProblem`, which both call.

- **Ask** (`notify.ts prepareContactMessage`; for a campaign `segments.ts resolveAudience`, the same recipient checks, and `channelProblem`; for a page `pages.ts preparePage`): before a ticket exists. For a message: the recipient (an address for the channel; for SMS a number in full international form), the suppression list, the do-not-contact list, consent for the purpose and channel, and the channel's conditions (`channelProblem`: for email the business name and address and, when the carrier sends from the Owner's address, a sender address; for a marketing text message a provider that reports STOP replies with its callback secret, and a business name for the opt-out line). It freezes the exact content (rendered text, rendered HTML, the footer or opt-out line, the business as it was) into the ticket. For a page: the page check (docs/kernel.md section 14) and the store checks.
- **Release** (`notify.ts deliverContactMessage`, `pages.ts publishFromTicket`): after the yes, every time something actually leaves. The same recipient checks again, the frozen address still the contact's, the business on the footer unchanged, the channel's conditions, the daily sending limit, then the channel.

The paths that use it:

| Path | Ask | Yes | Release |
|------|-----|-----|---------|
| `NOTIFY.contact` | per message | one ticket per message | per message |
| An approved automation (plugin) | per message, at the step | one ticket for the automation | per message |
| A campaign | per recipient, when the list is frozen | one ticket for the list | per recipient, from the cron |
| A page (plugin or store) | the page check | one ticket per publish | when approved |
| A double opt-in confirmation | none (the person just asked for it) | none | the release's recipient and channel checks |

A single message, an automation's message and every recipient of a campaign leave through `deliverContactMessage`; the channel's conditions are checked nowhere but `channelProblem`. A refusal at release that would hit every recipient of a campaign alike (no channel, no sender, the business changed) stops the campaign once with that reason.

## 5. Plugins extend the store (contract 0.5)

A manifest field `store`:

```json
"store": {
  "kinds": [
    { "name": "snippet", "title": "Snippet", "plural": "Snippets",
      "fields": [ { "name": "text", "title": "Text", "type": "longtext", "required": true } ] }
  ],
  "fields": [
    { "kind": "template", "name": "brandColor", "title": "Brand colour", "type": "text", "max": 7 }
  ]
}
```

- `kinds`: 1 to 10 kinds, each named `<plugin>.<name>` in the store; fields of the types in section 1 except `json` and `html`, and links to built-in kinds or the plugin's own.
- `fields`: 1 to 20 fields the plugin adds to a built-in kind (not to a plugin's kind). Stored as `<plugin>.<name>`; the plugin writes them, people see them in the app and over MCP.
- Scopes `store.read` (stub `STORE`: `list`, `get`) and `store.write` (`save`, `delete`; includes reading). Neither needs approval: nothing in the store leaves the system. A plugin reads and writes segments through `CRM` (`crm.segments.read`, `crm.segments.write`), which leaves out rules it may not read; `STORE` refuses the `segment` kind.
- The install and update cards show the declaration: the plugin's kinds and the fields it adds.
- A bundle that uses any of this says `0.5` (`manifest.contract-feature`). `validateUpgrade` lists `changedStore` (a kind or field added, changed or removed), which needs consent again.
- On uninstall the plugin's things stay with its kept data and are deleted with it (its things, and its fields on other things), like contact field values.

**What changes for installed plugins:** 0.1 to 0.4 bundles validate and run unchanged, with one difference: `NOTIFY.contact` for an email now throws at the ask (no ticket) when the business name and address or the sender address are not set, where before it made a ticket that failed after approval. `CRM.saveSegment` and `CRM.listSegments` keep their shape; they now read and write the store. A plugin that holds templates in its own database keeps doing so; to let campaigns use them it writes them to the store with `store.write`.

## 6. Email as HTML with a plain-text version

- A `template` thing holds `text` (required) and optionally `html`. A campaign with a template sends both: the HTML part and the text part, built from the same frozen template.
- **The HTML check** (`email-html.ts`) runs the page sanitizer's element and attribute safe list (docs/public.md section 5) on the HTML in its email mode: no script, no `<style>` element, no event handler, no form, every element closed and nested as a browser would build it. Problems are listed and the template is refused, never stripped. So the HTML cannot swallow what the kernel adds after it, and the kernel wraps the template in `<div style="overflow:hidden">`, so no style in it (a zero height, a huge line height, a float) can spill over the footer. The cost: a fixed-width table wider than the reading pane is cut off rather than scrolled.
- **Inline styles.** Email mode allows `style="..."` on any element, read with the page stylesheet's tokenizer and its pre-checks as a declaration list, `property: value; ...`. Properties: `color`, `background`, `background-color`, `font-family`, `font-size`, `font-weight`, `font-style`, `line-height`, `letter-spacing`, `text-align`, `text-decoration`, `text-transform`, `padding` and `margin` (and their sides), `border` (its sides, `border-color`, `border-style`, `border-width`), `border-radius`, `border-collapse`, `width`, `max-width`, `min-width`, `height`, `display`, `vertical-align`. Refused: `url()` and every other function but `rgb()`, `rgba()`, `hsl()` and `hsla()` (so no `expression()`, `image-set()`, `var()` or `calc()`), any at-rule, `\` escapes, `</`, braces and brackets, `!`, and negative numbers (a negative margin could pull the kernel's footer out of sight). Also refused: `display: none`, and the `font` shorthand. Other ways a style can hide text from the approver while a mail app that drops styles shows it (a tiny size, a huge margin, a colour matching the background) are not refused one by one: the card shows the email a second time without styles (below).
- **Old email attributes.** `align` on any element; `bgcolor`, `border`, `cellpadding`, `cellspacing`, `width` and `height` on `table`; `bgcolor` and `valign` on `tr`; `bgcolor`, `valign`, `width` and `height` on `td` and `th`; `border` on `img`; and `<font color>`. Values: colours as `#rgb`, `#rrggbb` or a name; `width` and `height` as pixels or a percentage; whole numbers; `align` and `valign` as their keywords.
- **Images.** `img` with `src="asset:<assetId>"` only, the uploaded assets pages use: the asset must exist and be a public raster type (PNG, JPEG, GIF, WebP, AVIF). Outside images are refused. A template stores `asset:<assetId>`; a campaign freezes the HTML with each image at its absolute public URL, `https://<public origin>/_os/a/<assetId>`, and each image's SHA-256. An image needs the workspace's public address (`publicOrigin`), or the template is refused. Approving the campaign makes its images public at that URL (table `email_assets`, docs/public.md section 5), with the bytes the approver saw; not before, and they stay public, since an email is read long after it is sent.
- **Rendering**: the four blanks are filled with the same values as the text, each HTML-escaped. Defaults are written by the template's author.
- **The footer in both parts**: the text part ends with the footer of docs/kernel.md section 11; the HTML part ends with the same lines as HTML after a rule (`<hr>`), with the unsubscribe link as a link. The kernel writes it; nothing in the template can change it.
- **The binding**: `env.EMAIL.send({ from, to, subject, text, html, replyTo, headers })`; `html` and `text` together are the documented form (developers.cloudflare.com, Email Service "Email Sending Workers API", checked 2026-12-12).
- **Provider plugins** (contract 0.4 descriptions) send the text part only: a description has no `html` field yet, and the campaign card says so when a provider carries email.
- **Blanks** in HTML are allowed in text only, never inside an attribute (a `style` included); links must be absolute `https:` or `mailto:`, and off-site links carry `rel="noopener noreferrer"`.
- **The card** shows the subject, the text part and the HTML part, and the footer the kernel adds. The HTML part of each sample is shown, styles and images as it will arrive, in a frame served by `GET /api/approvals/:id/email/:n` with `content-security-policy: default-src 'none'; img-src <app origin>/api/approvals/<id>/email-images/; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox` (no scripts, no other network, no same-origin). The images are not public yet and the sandboxed frame sends no session cookie, so each image is a signed link, `/api/approvals/<id>/email-images/<assetId>?t=<hmac>`, for that ticket and image, valid 15 minutes, as for page previews (docs/public.md section 6). Under it, labelled "Without styles: how some mail apps show it", the same email from `GET /api/approvals/:id/email/:n/bare` under the same CSP: the frozen HTML written out again with every `style` and old presentation attribute (`bgcolor`, `color`, `align`, `valign`, `border`, `cellpadding`, `cellspacing`, `width`, `height`) removed and `<font>` reduced to its content, images kept. A campaign freezes both versions at the ask. The digest covers both, which hold each image's URL.
- **Where the check runs**: when a template is saved (it is stored as the check wrote it out) and again when a campaign is asked for, which freezes the checked HTML in the send record and the ticket.

## 7. A plugin's view (contract 0.5)

A sixth component in `ui.json`, `View`, for a preview the other components cannot show:

```json
{ "type": "View", "id": "preview", "title": "Preview", "source": "renderPreview", "height": 480 }
```

- `source` is a query action that returns `{ html }` (at most 200 KiB). The shell frames `GET /api/plugins/:name/views/:id` with `sandbox=""`, as it frames a page preview. The kernel runs the action as the signed-in user, passes the HTML through the page sanitizer (no script, no style, no form, no image, no event handler; anything refused shows "This view could not be shown."), and answers with `content-security-policy: default-src 'none'; frame-ancestors 'self'; sandbox`. So a view runs no code and reaches no network.
- A view only shows. Editing goes through the declarative `Form`.

## 8. Not done in this change

- A store automation is stored, checked and shown; turning it on and running it without a plugin is not built. Plugin automations (docs/kernel.md section 23) run as before.
- Open tracking (still stored and shown, still inactive).
- A plugin view that edits (script in the frame): a script could leave the frame through WebRTC lookups, which CSP does not stop. A view only shows, on the plugin's own pages.
