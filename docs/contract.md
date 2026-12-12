# Plugin contract v0 (issue #2)

Every plugin uses this contract, whether a person or the AI wrote it and whether it is first-party or from the community. The contract is the product's main API (CLAUDE.md section 8), so it is versioned and every change to it is deliberate.

| File | What it is |
|------|------------|
| `contract/v0/manifest.schema.json` | JSON Schema for `manifest.json` |
| `contract/v0/ui.schema.json` | JSON Schema for `ui.json` (Form, DataTable, Kanban, StatCard, ApprovalCard) |
| `contract/v0/scopes.json` | The scope list: what each scope grants, whether it needs approval, and the consent text |
| `contract/v0/types.ts` | TypeScript declarations for the core stubs and the `worker.ts` shape. Plugins import it as `@opensignoff/contract/v0`, type-only. |
| `contract/v0/jsonschema.ts` | A small JSON Schema interpreter for the keyword subset the contract uses |
| `contract/v0/validate.ts` | `validateBundle(files)` and `validateUpgrade(installed, next)` |
| `plugins/salon-walkin/` | The reference bundle: acceptance demo 1, a real plugin the kernel installs (issue #5). The contract tests mutate it to build every invalid case. Until issue #5 it was a copy under `contract/v0/examples/salon-walkin/`; that copy was removed so there is one source. |
| `contract/v0/types-check.ts` | Compile-time checks: `tsc` fails if the types ever let a plugin call a stub its scopes do not grant |

Tests: `scripts/contract.test.ts` (validator, schemas, scope list, this document) and `scripts/contract-compile.test.ts` (salon-walkin's `worker.ts` compiles inside workerd). Each plugin's own tests are in section 13.

## 1. Versioning

- Both `manifest.json` and `ui.json` carry `"contractVersion": "<major>.<minor>"`. This release is `0.5`. The kernel accepts `0.1` to `0.5` bundles; an older bundle validates unchanged. salon-walkin is a `0.4` bundle from issue #167 (version 1.3.0 declares its follow-up as an automation; from issue #157 it records implied consent and declares its aftercare text as transactional); the contract tests build its older forms by removing those parts.
- The major version is the directory: `contract/v0`, later `contract/v1`. A breaking change (a removed or renamed field, scope or method, or a stricter rule that rejects a bundle that used to pass) starts a new major directory. The kernel keeps loading the old major until every installed plugin has moved.
- A minor version only adds things: new optional fields, new scopes, new components, new stub methods. A kernel that implements `0.N` accepts any `0.M` with `M <= N`, and rejects a newer minor with `manifest.contract-version` so that a plugin never relies on something the kernel does not have.
- `ui.json` must name the same `contractVersion` as `manifest.json`.
- The plugin's own `version` (semver) is separate. An upgrade must raise it.

**What 0.2 added** (issue #74, design in docs/public.md section 9; owner decision 2026-12-04: pages and forms ship alone as 0.2, and #12, #14 and #22 move to 0.3). Every addition is optional:

- A manifest field `public.forms`: forms the kernel renders on published pages (section 3).
- Three scopes: `pages.manage` and `pages.publish` (stub `PAGES`) and `forms.collect` (section 4).
- Types: `PagesManage`, `PagesPublish`, `PagesStub`, `PublishInput`, `PublishProblem`, `PublishRefused`, `PageCheck`, `PublishedPage`, `PublicForm`, `PublicFormField`.
- Validator codes `manifest.contract-feature`, `manifest.form-field-name`, `manifest.form-options`, `manifest.form-contact-field`, `manifest.form-length`, `manifest.form-event` and `manifest.form-path`, and `changedForms` and `removedForms` in `validateUpgrade` (section 9).
- **A bundle that uses a 0.2 feature must say 0.2** (manager decision on PR #88): a `0.1` manifest with `public` or any of the three new scopes fails with `manifest.contract-feature`, so a kernel that only knows 0.1 refuses it by version, not with a puzzling schema error.

**What 0.3 added** (milestone "contract 0.3", owner decisions 2026-12-11). Every addition is optional:

- Per-action roles (issue #22): an optional `roles` list on each manifest action (section 7), validator codes `manifest.action-roles` and `manifest.contract-feature` for `roles` in an older bundle, and `widenedRoles` in `validateUpgrade` (section 9).
- The consent text of `notify.contact` says an Owner or a Marketer approves each message (issue #165, docs/kernel.md section 9).
- A credential's header and scheme (issue #14): `header` and `scheme` on each `http.credentials` entry (section 3), validator code `manifest.credential-header` and `manifest.contract-feature` for either field in an older bundle, and a changed header or scheme listed in `changedCredentials` (section 9).
- Read scopes on emitted events (issue #12): an optional `readScopes` list on each `events.emits` entry; a subscriber without those scopes is refused at install and upgrade (`manifest.event-scope-missing`, a kernel check) and never receives the event, whatever its own `contractVersion` (section 4). Validator code `manifest.contract-feature` for `readScopes` in an older bundle. The consent text of `events.subscribe` says so.
- A manifest field `transactionalMessages` (issue #161): message classes the Owner approves at install (section 3).
- A field `messageClass` on `ContactMessage` (issue #161) naming one of them. A message without it is marketing (section 4, `notify.contact`).
- A scope `crm.consent.write` (issue #157; method `CRM.recordImpliedConsent`, types `ImpliedConsentInput`, `CrmConsentWrite`) to record implied consent (section 4).
- `consent.doubleOptIn` and `consent.confirmText` on a public form (issue #157, section 3), and `DEFAULT_CONFIRM_TEXT` in `validate.ts`.
- `changedMessageClasses` in `validateUpgrade` (issue #161): a new or changed class needs consent (section 9).
- A core event `crm.contact.deleted` (issue #163, needs `crm.contacts.read` like the other contact events): an Owner deleted a contact on the person's request. Payload `{ contactId, deletionId, dealIds }`. A plugin that keeps anything about contacts subscribes to it and deletes what it keeps for that contact and those deals; handling it without an error is the plugin's confirmation, and every plugin that could hold contact data and did not confirm is listed to the Owner and gets an attention line in its log (docs/kernel.md section 20). Subscribing to it needs `0.3` (`manifest.contract-feature`). The MCP `get_contract` rules say so.
- A bundle that uses any 0.3 addition must say `0.3` (`manifest.contract-feature`, as for 0.2).

**What 0.4 adds** (milestone "contract 0.4", owner decisions 2026-12-11). Every addition is optional:

- Messages written from a template (issue #159; owner decision on the issue: no template store in the kernel, the renderer and the footer stay, approved content travels in the ticket, plugin values are fixed when the ticket is created and never go into links). `NOTIFY.contact` also takes a `TemplateMessage`: `{ contactId, channel, template: { subject?, body }, values?, messageClass? }` instead of `subject` and `body` (types `MessageTemplate`, `TemplateMessage`). The plugin keeps its templates; the kernel renders the one it is given, once, when the ticket is created, and the ticket carries the rendered message, the template and every placeholder's value (section 4, `notify.contact`; docs/kernel.md section 21). No manifest field: a plugin whose manifest says an older version gets the call refused ("... is new in contract 0.4 ..."), and nothing is queued. A plain `body` is never read as a template, whatever the version.
- Contact fields (issue #168): a manifest field `contactFields` (section 3) and a scope `crm.fields.write` (methods `CRM.getContactFields` and `CRM.setContactFields`, types `CrmFieldsWrite`, `ContactFieldValue`; section 4). Validator code `manifest.contact-field`, and `changedFields` and `removedFields` in `validateUpgrade` (section 9). `contactFieldProblem` in `validate.ts` is the one value check.
- A manifest field `automations` (issue #167, section 3): a follow-up whose messages are approved once, as a whole, instead of one ticket each.
- A field `automation` on `ContactMessage` naming one of them, and the result type `AutomatedSend` (section 3, `automations`).
- Validator codes `manifest.automation-workflow`, `manifest.automation-trigger` and `manifest.automation-message`, and `changedAutomations` in `validateUpgrade` (section 9).
- A manifest field `provider` (issue #155, section 3): a description of an email or SMS provider that the kernel carries out, never plugin code. Validator code `manifest.provider`, `changedProvider` in `validateUpgrade` (section 9), and `http` without an http scope when a `provider` is declared. The types `ProviderDecl` and its parts are in `validate.ts`; no stub or scope is added, because the plugin never calls anything to send.
- Segments (issue #158): scopes `crm.segments.read` (methods `CRM.listSegments`, `CRM.countSegment`) and `crm.segments.write` (`CRM.saveSegment`, `CRM.deleteSegment`), types `SegmentClause`, `SegmentRule`, `Segment`, `SegmentCount`, `CrmSegmentsRead`, `CrmSegmentsWrite` (section 4; docs/kernel.md section 24). A segment is a saved declarative rule, never code; the kernel evaluates it.
- A bundle that uses any 0.4 addition must say `0.4` (`manifest.contract-feature`, as for 0.2 and 0.3).

**What 0.5 adds** (issue #229, docs/store.md). Every addition is optional:

- The store: a manifest field `store` (`kinds`, the plugin's own kinds of thing, and `fields`, details it adds to the built-in kinds template, segment, campaign, form, page and automation), scopes `store.read` (`STORE.list`, `STORE.get`) and `store.write` (`STORE.save`, `STORE.delete`), types `StoredThing`, `StoreRead`, `StoreWrite`. Validator code `manifest.store`, and `changedStore` in `validateUpgrade`, which needs consent again. See docs/store.md section 5.
- A sixth `ui.json` component, `View`: the plugin's own HTML in a sandboxed frame, with the shell's Save button (docs/store.md section 7).
- A bundle that uses any 0.5 addition must say `0.5`.

**What changes for installed plugins in 0.5:** bundles written for 0.1 to 0.4 validate and run unchanged, with one difference: `NOTIFY.contact` for an email now throws when it is called (no ticket) while the business name and address or the sender address are not set; before, it made a ticket that failed after approval. The same check covers a marketing text message (a STOP-capable provider and a business name), as before.

## 2. The bundle

```
<name>/
├── manifest.json              name, version, author, scopes, events, crons, actions, workflows
├── ui.json                    declarative UI layout
├── worker.ts                  the plugin's handlers; imports types only
└── migrations/
    ├── 0001_init.sql          ordered, append-only schema changes for the plugin's own SQLite
    └── 0002_<change>.sql
```

**This departs from CLAUDE.md section 3**, which has a four-file bundle with `schema.sql`. Here `schema.sql` is replaced by a `migrations/` folder. The owner needs to sign off on this change.

Why: the spike showed that a facet's data survives a code swap (docs/spike.md, point 3). A single `schema.sql` describes a fresh database, but an installed plugin already has tables and rows. Version 1.1 needs to say how to get from 1.0's tables to its own, and only an ordered list of changes can say that.

How migrations work:

- Files are named `migrations/NNNN_lowercase_name.sql`, numbered from `0001` with no gaps or repeats. A plugin with no tables has no migrations.
- The loader applies every migration that has not been applied yet, in order, all in one transaction per install or upgrade. If any of them fails, all of them roll back, the database is exactly as it was, and the new version is not installed. Only after they all succeed does the loader record each migration's name and SHA-256 in the supervisor Durable Object's own database, not in the facet. (Owner decision 2026-12-02, PR #13: all-or-nothing per install or upgrade.)
- **Where the record lives.** The design brief said to record applied migrations in the facet. We keep the record in the supervisor instead. The plugin has full SQL access to its facet through `ctx.sql`, so a record there could be edited or deleted by plugin code, and the loader would then re-run or skip migrations. The spike showed the facet cannot read or write the supervisor's tables (spike point 3). The `_os_` prefix stays reserved inside the facet for later kernel use.
- Migrations are append-only. `validateUpgrade` rejects an upgrade that edits or removes a migration that is already applied (`upgrade.migration-changed`, `upgrade.migration-removed`). Line endings are normalized first, so a CRLF checkout is not a change. To undo something, add a new migration.
- A migration may not use `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM` or transaction statements (`BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`), and may not name anything starting with `_os_`, `_cf_` or `sqlite_`. The check ignores comments and string literals, and reads quoted identifiers (`"x"`, `[x]`, `` `x` ``) by their letters, so a quote inside an identifier cannot hide a statement and quoting cannot hide a reserved name. This is a lint: the loader must not rely on it, and the Durable Object SQL API is expected to refuse `ATTACH` and transaction statements itself (not verified).

**Why there is no `schema.sql`.** We considered shipping `schema.sql` as the generated current state. We decided against it. A second file that must agree with the migrations is a file that can disagree with them, and the AI would edit the wrong one. The current schema can always be produced by applying the migrations to an empty database, or by reading `sqlite_master` from the live facet. The builder can show either one in the approval diff. A bundle that contains `schema.sql` fails with `bundle.schema-sql`.

**No npm dependencies in v0.1.** A bundle with a `package.json`, `package-lock.json` or `node_modules/` fails with `bundle.package-json`. `worker.ts` may import only types from `@opensignoff/contract/v0` (see section 6). Everything outside the plugin goes through core stubs.

Reason: `@cloudflare/worker-bundler` fetches npm packages from the registry at build time when a `package.json` lists them (docs/spike.md). That would be a build that reaches the network on behalf of code we have not reviewed. A one-off probe during this work showed the other case too: with no `package.json`, the bundler leaves a bare `import x from "lodash.chunk"` in the output unresolved rather than failing. Loading that output fails with `Module not found: file:///bundle/lodash.chunk` (a second one-off probe through the spike's `/spike/sandbox-http` route). So the validator rejects the import at build time with a clear message, and if it ever missed one, the loader would still refuse to start the plugin.

Bundle size limit: 1 MiB in total (`bundle.too-large`).

## 3. manifest.json

Full definition: `contract/v0/manifest.schema.json`. The reference example is `plugins/salon-walkin/manifest.json`.

| Field | Required | Meaning |
|-------|----------|---------|
| `contractVersion` | yes | `"0.1"` to `"0.5"` |
| `name` | yes | Plugin id: lowercase letters, digits and hyphens, 2 to 40 characters. Every event the plugin emits starts with `<name>.`. It cannot change in an upgrade. |
| `displayName` | yes | Name shown in the shell |
| `version` | yes | Semver without build metadata |
| `description` | yes | Up to 280 characters |
| `author` | yes | `{ "name", "url"? }` |
| `scopes` | yes | Scope names from section 4. Plain strings only. |
| `actions` | yes | Every operation the plugin offers (section 7), each with optional `roles` (0.3). It may be empty. |
| `http` | if an http scope | `allowedHosts` (bare hostnames, `*.` for subdomains, no IP addresses) and `credentials` (keys the owner connects at install, each tied to some of those hosts, with an optional `header` and `scheme` from 0.3; see "Network" in section 4) |
| `events` | no | `emits`: events the plugin announces, each with a description, an optional `payloadSchema` and optional `readScopes` (0.3, section 4). `subscribes`: event types delivered to its `events` handlers. |
| `crons` | no | `{ name, schedule, description }`. `schedule` is a five-field numeric cron expression in UTC. Crons need no scope. |
| `workflows` | no | Durable follow-up sequences: `steps` is a list of `{ "sleep": "24 hours" }` and `{ "call": "<command action>" }`. Started with `WORKFLOWS.start`. |
| `public` | no (0.2) | `forms`: forms the kernel renders on the business's public pages. Needs `forms.collect`. See below. |
| `transactionalMessages` | no (0.3) | Message classes the plugin may send to a contact without marketing consent: 1 to 16 of `{ name, title, description }` (`name` an identifier, `title` up to 80 characters, `description` up to 300). Needs `notify.contact`. See below. |
| `contactFields` | no (0.4) | Details the plugin keeps on contacts: 1 to 20 of `{ name, title, type, description?, options? }`. Needs `crm.fields.write`. See below. |
| `store` | no (0.5) | What the plugin keeps in the store: `kinds` and `fields` (docs/store.md section 5). Needs `store.write`. |
| `provider` | no (0.4) | Makes the plugin an email or SMS provider: a description of one HTTPS request per message that the kernel carries out. Needs `http` (no http scope). See below. |

`workflows` is new surface that neither the issue nor CLAUDE.md names. A plugin cannot define its own Cloudflare Workflow class, because Workflow bindings are fixed in the kernel's `wrangler.jsonc`. So the kernel runs one generic workflow that interprets these steps. Declaring the steps in the manifest makes them visible on the consent screen and in the approval diff. The step types are the minimum demo 1 needs (wait 24 hours, run an action, wait until day 18, run an action). Waiting for an approval is not a step: a step that calls a gated stub gets a ticket, and the kernel sends the message only after sign-off.

### `automations` (contract 0.4)

An automation is a declared follow-up that an Owner or a Marketer turns on with one approval (issue #167; owner 2026-12-11, Q6: "the approval should be for the automation not individual actions"). The declaration is the whole of what that approval covers:

```json
"automations": [{
  "name": "followUp",
  "title": "Aftercare and refill follow-up",
  "description": "After each walk-in visit: the aftercare text the next day, and a refill reminder 18 days after the visit.",
  "workflow": "aftercare",
  "trigger": { "action": "checkIn" },
  "messages": [
    { "action": "sendAftercare", "channel": "sms", "body": "Thanks for visiting! ...", "messageClass": "aftercare" },
    { "action": "sendRefillReminder", "channel": "sms", "body": "It has been a little over two weeks ..." }
  ]
}]
```

- `name` (identifier, unique), `title` (up to 80 characters), `description` (up to 300): shown on the approval card. At most 16 automations.
- `workflow`: one of the manifest's `workflows`. `trigger`: how a run of it starts, exactly one of `{ "action": <command> }` (the run was started by that action), `{ "event": <type> }` (by the handler of that subscribed event) or `{ "cron": <name> }` (by that scheduled job).
- `messages` (1 to 16): every message the automation may send, each with the `action` of a `call` step of that workflow that sends it, `channel` (`email` or `sms`), either `subject` (email only, up to 200) and `body` (up to 10,000) or a `template` `{ subject?, body }` (issue #159), and an optional `messageClass` from `transactionalMessages`. A plain message is covered only when its text is byte for byte the declared one; a template message only when it carries byte for byte the declared template and fills only the kernel's blanks. A declared template may use only the blanks the kernel fills, `contact.name`, `contact.firstName`, `business.name` and `business.address` (any other placeholder, `{{ values.… }}` or `{{ contact.fields.… }}` included, is refused, `manifest.automation-message`): text the plugin writes per person always gets its own ticket. The kernel renders those blanks when the message is prepared, with the same checks as for a ticket (one line, at most 500 characters, never part of a link). `matchMessage` in `worker/kernel/automation-rules.ts` is the one place that comparison lives.
- Needs `notify.contact` and `workflows.run`.

The plugin sends the message as before, from the declared step, with `automation: "<name>"` on the `ContactMessage`. When the automation is on and covers the message, `NOTIFY.contact` sends it at once and returns `{ status: "sent" | "not_sent", approvalId, automation, reason? }` (`AutomatedSend`; `approvalId` is the automation's approval). A covered message goes only to the contact the run is for: when the starting event names a contact (a form submission, a contact event: `contactId` in its payload), only that contact; otherwise one contact per run step and message. A run started before an update keeps its old steps and timing and is not covered by an approval of the new ones. A marketing message to a contact whose consent counts only because a workspace user recorded it through an MCP client is not covered either (issue #214, a working decision of 2026-12-12 that the owner has not reviewed; docs/kernel.md section 23). Otherwise it returns an ordinary pending ticket whose card says why the automation did not cover it. Consent, the suppression and do-not-contact lists and the daily sending limit are checked exactly as for a ticketed send (docs/kernel.md section 23). Declaring an automation changes nothing by itself: until someone turns it on, every message gets its own ticket.

### `contactFields` (contract 0.4)

A detail a business may want to pick contacts by or put in a message (a favourite nail shade, a membership level, the last visit) is a contact field (issue #168; owner 2026-12-11, design review: the kernel gets the smallest hook, storage, editors and UI stay in plugins). The plugin declares each one:

```json
"contactFields": [
  { "name": "nailShade", "title": "Nail shade", "type": "text", "description": "The shade chosen at the last visit." },
  { "name": "tier", "title": "Membership", "type": "choice", "options": ["silver", "gold"] }
]
```

| Field | Rule |
|-------|------|
| `name` | An identifier (`^[a-z][a-zA-Z0-9]{0,47}$`), unique in the list. The kernel keys the value `<plugin>.<name>`, so two plugins never share a field |
| `title` | 1 to 80 characters: the label on the contact and the consent screen |
| `description` | Optional, up to 300 characters, shown at install |
| `type` | `text` (1 to 500 characters), `number` (a finite number), `boolean`, `date` (a calendar day, `YYYY-MM-DD`) or `choice` (one of `options`) |
| `options` | A `choice` field's values, 1 to 50 distinct strings of 1 to 80 characters; only on a `choice` field (`manifest.contact-field`) |

- At most 20 fields per plugin. `contactFields` needs `crm.fields.write`, and `crm.fields.write` needs `contactFields` (`manifest.scope-missing`, `manifest.contact-field`).
- The plugin writes and reads only its own fields, through `CRM.setContactFields` and `CRM.getContactFields` (section 4). It cannot see other plugins' fields; `getContact` does not return fields.
- The kernel stores the values with the contact (docs/kernel.md section 22), shows them on the contact under the plugin's name (the shell's Contacts screen, `GET /api/contacts`, MCP `get_contact`), fills `{{ contact.fields.<name> }}` in the plugin's own message templates (section 4, `notify.contact` templates), and keeps them keyed `<plugin>.<name>` for segments (#158). Deleting a contact on request deletes its values; the plugin does not have to.
- **Install and upgrade.** The install consent screen lists every field with its title, type, options and description. An upgrade lists new and changed fields in `changedFields` (any change: title, description, type or options) and they need consent again. **An upgrade or a rollback deletes no values.** After a changed type or a removed choice option, the stored values that no longer fit are kept but not read or shown, and the update card says so; a field the upgrade removes is listed in `removedFields` (no consent: the sign-off every upgrade needs covers it) and its values are kept the same way. A rollback (MCP `rollback_plugin`) to the version that declared them brings them back; writing the field again replaces a stale value. They are deleted only with the plugin's data or with the contact. A first install, or a reinstall that does not restore kept data, starts with no values: any left under the name are deleted first, and if that fails the install fails.
- **Uninstall.** The values stay with the plugin's kept database (issue #166) and are not shown or used while it is uninstalled. They are deleted with that database (uninstall with "delete its data now", the Owner's delete, the end of the keep period, a reinstall that starts clean) and come back with a reinstall that restores it. A first install of a name starts with no values.

### `provider` (contract 0.4)

A provider plugin carries email or text messages to an outside service (issue #155; owner 2026-12-11, design review Q2: "providers start as declarative descriptions in the manifest that the kernel carries out; no AI-written provider code; code providers later, written or reviewed by a person"). It is a description, not code: the plugin's `worker.ts` is not called to send anything. The kernel builds one HTTPS request per message from the description and sends it through the gateway (section 4, "Network") under the plugin's own `http` hosts and credentials. This example is a fictional SMS service at `api.example.com` (the tests read this block):

```json
{
  "http": {
    "allowedHosts": ["api.example.com"],
    "credentials": [{ "name": "api-key", "description": "The Example SMS API key, from the Example SMS dashboard.", "hosts": ["api.example.com"], "header": "X-Api-Key" }]
  },
  "provider": {
    "channel": "sms",
    "request": {
      "url": "https://api.example.com/v1/messages",
      "method": "POST",
      "credential": "api-key",
      "format": "json",
      "fields": [
        { "name": "to", "from": "to" },
        { "name": "from", "from": "from" },
        { "name": "body", "from": "text" },
        { "name": "options.kind", "value": "sms" }
      ]
    },
    "response": { "messageId": "/message/id" },
    "errors": [
      { "status": 400, "reason": "invalid_recipient" },
      { "status": 402, "reason": "account" }
    ],
    "dailyLimit": 500,
    "events": {
      "signature": { "header": "X-Example-Signature", "prefix": "v1=", "encoding": "hex", "timestampHeader": "X-Example-Timestamp" },
      "list": "/events",
      "type": "/status",
      "address": "/to",
      "types": [
        { "value": "undeliverable", "event": "hard_bounce" },
        { "value": "opted_out", "event": "stop" }
      ]
    }
  }
}
```

For a message to `+15550100123` with the Owner's sender `+15550100100`, the kernel sends `POST https://api.example.com/v1/messages` with `x-api-key: <the connected key>`, `content-type: application/json` and the body `{"to":"+15550100123","from":"+15550100100","body":"<the approved text>","options":{"kind":"sms"}}`, and reads the message id from `{"message":{"id":"..."}}`.

| Field | Rule |
|-------|------|
| `channel` | `email` or `sms`: the one channel it carries |
| `request.url` | An `https` URL on the default port, no user info or fragment, whose host is on `http.allowedHosts` (`manifest.provider`). The gateway checks it again on every send |
| `request.method` | `POST` or `PUT` |
| `request.credential` | Optional: an `http.credentials` entry whose `hosts` cover the endpoint. Sent in its declared header and scheme (section 4); the plugin never sees it |
| `request.format` | `json` (a JSON object; a dotted name such as `options.kind` nests) or `form` (`application/x-www-form-urlencoded`) |
| `request.fields` | 1 to 24 fields, each `{ name, from }` or `{ name, value }`. `from` is one of the kernel's fields: `to` (the recipient's address, or the number in full international form), `text` (the message as sent: for SMS the approved body exactly, and for a marketing one the kernel's opt-out line `<business name>: Reply STOP to opt out.` on a line of its own (issue #199), as the card shows it; for email the approved body and the kernel's footer, as the card shows it), `from` (the Owner's sender: the email sender address in Settings, or the SMS sender picked with the provider), and for email only `subject` (the business fallback when the message has none), `fromName`, `replyTo` and `unsubscribeUrl` (the person's signed unsubscribe link, marketing only). A field whose kernel value is missing is left out. `value` is a fixed text of 1 to 200 characters. A name part may not be `constructor`, `prototype` or `__proto__`. Every provider sends `to` and `text`; an email provider also `subject` and `from`. Nothing else reaches the provider: no contact id, no name, no plugin value |
| `request.unsubscribe` | Optional, email only (issue #200): where the provider takes the one-click unsubscribe pair, as `{ in, listUnsubscribe, listUnsubscribePost }`. `in` is `headers` (HTTP request headers, named as the provider documents them) or `fields` (body fields; dotted names nest in `json`). You name the two targets; the kernel fills the values (`List-Unsubscribe` as `<the person's https unsubscribe link>` and `List-Unsubscribe-Post` as `List-Unsubscribe=One-Click`, from the same link as the footer) and sends them for marketing email only, and only when the link is https; otherwise neither is sent. No free-form headers: a header name is refused when a credential could not use it (`Authorization`, `Cookie`, `Host`, `Content-Type`, `X-Forwarded-*`, `Proxy-*`, `Sec-*`, `CF-*` and the rest of the refused list of section 4) or when it is the header that carries the key, and a field name may not repeat a body field. Needs contract 0.4 like `provider` itself |
| `response.messageId` | A JSON Pointer to the message id in a 2xx JSON answer. Only an id of 1 to 200 plain characters (letters, digits, `. _ : @ + = -`), or a whole number, counts; otherwise the send is a failure that may have gone out |
| `errors` | Optional, up to 20 `{ status, reason }` for 4xx answers. `reason` is one of the kernel's: `invalid_recipient`, `rejected`, `auth`, `rate_limited`, `account`, `unavailable`. Unlisted: 401 and 403 are `auth`, 429 `rate_limited`, any other 4xx `rejected`; every 5xx is `unavailable` ("may not have been sent"), whatever the list says |
| `dailyLimit` | Optional: the provider's own limit of messages a UTC day, lower than the Owner's. Messages over it wait for the next day like those over the Owner's limit (docs/kernel.md section 18) |
| `events` | Optional delivery callbacks, posted to `<public origin>/_os/p/<plugin name>`: `signature` (`header`, an optional `prefix`, `encoding` `hex` or `base64` of an HMAC-SHA-256 under the secret the Owner sets in Settings, and an optional `timestampHeader`: then the signed text is `<timestamp>.<body>` and the time must be within 5 minutes), `list` (a JSON Pointer to the events; left out, the body is one event), `type` and `address` (JSON Pointers inside one event) and `types` (which provider types are a `hard_bounce`, a `complaint`, email only, or a `stop`, SMS only). Other types are ignored |

- **No code, no fallback.** The plugin may have actions and a UI like any plugin, but sending is the kernel's. One provider carries a channel at a time; there is no automatic fallback to another (owner on #155: "No automatic fallback after a timeout").
- **Nothing is sent through it until an Owner picks it** for its channel in Settings (`POST /api/settings/channels`, docs/kernel.md section 25). Installing it changes nothing on its own.
- **Every check stays.** A message through a provider passes exactly what a message through the kernel's own email channel passes: consent, the suppression and do-not-contact lists, the transactional class, the business on the footer, the daily limits and its own `dailyLimit`, and the suppression check again at the channel.
- **The provider's answer is not shown.** Only its status and, on success, the id at `response.messageId` are read. Every failure is in the kernel's words (docs/kernel.md section 25).
- **Install and update.** The install card shows the endpoint, the key, each field and where its value comes from, the fixed values, the unsubscribe pair and where it goes, the daily limit, the error mapping and the callback types. An update that adds, changes or removes the description (`changedProvider`) needs consent again. `http` with no http scope is allowed only with a `provider`; the plugin still cannot call `HTTP` itself.
- **Limits of a description.** A body is a flat list of fields (nested only by dotted names in `json`), so a provider that wants arrays (several recipients in a list), its own headers beyond the credential and the unsubscribe pair, a signature scheme other than HMAC-SHA-256 over the body (for example one over the URL and sorted parameters), or an id outside a JSON answer cannot be described yet. Email headers other than the two of `request.unsubscribe` are not sent; `unsubscribeUrl` can still carry the link in the provider's own field. Those are for a code provider, written or reviewed by a person, later.

### `transactionalMessages` (contract 0.3)

Every message a plugin sends to a contact (`NOTIFY.contact`) is **marketing** unless it names, in `messageClass`, a class its installed manifest declares here (issue #161; owner 2026-12-11, Q3). A marketing message needs the contact's consent for its channel (section 4, `crm.consent.write`); a transactional one does not. The Owner approves the classes at install: the consent screen lists each one with its title and description, and an upgrade that adds or changes one lists it under `changedMessageClasses` and needs consent again. A plugin cannot make a message transactional at send time: `ContactMessage` has no purpose field, and a `messageClass` the installed manifest does not declare is refused. The kernel resolves the class against the manifest installed now, both when the ticket is made and when the approved message is sent, so an upgrade that drops a class turns its waiting messages back into marketing. Every message still waits for sign-off, and its card shows the class.

```json
"transactionalMessages": [
  { "name": "aftercare", "title": "Aftercare instructions", "description": "How to look after the nails just done, sent the day after a visit. No offers." }
]
```

### `public.forms` (contract 0.2)

A plugin declares its forms; it never writes form HTML. A published page places one with `<os-form ref="<id>">`, and the kernel renders the fields, the honeypot, the render token and the consent checkbox, checks every post against the declaration and writes the contact, the timeline entry, the consent record and the event itself. No plugin code runs on a public request. The full design is docs/public.md section 7.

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
    "event": "salon-walkin.signup_submitted",
    "thanksPath": "/holidays-thanks"
  }]
}
```

| Field | Required | Meaning |
|-------|----------|---------|
| `id` | yes | Lowercase letters, digits and hyphens, starting with a letter, at most 40 characters; unique in the manifest. Posts go to `/_os/f/<plugin>/<id>` (issue #78: the plugin name is in the path, so two plugins may both declare `contact`). |
| `title`, `submitLabel` | yes | 1 to 80 characters |
| `fields` | yes | 1 to 20 fields, below |
| `tags` | no | Up to 20 tags of 1 to 40 characters, added to the contact on every submission |
| `consent` | no | `{ "purpose": "marketing", "text" }` (text up to 500 characters): an unticked checkbox with exactly this text. It records consent to marketing **email**. Contract 0.3 adds `doubleOptIn` (default `true`: the consent stays pending until the person confirms it from a confirmation email; `false` counts a ticked box at once) and `confirmText` (up to 500 characters: the opening of that email, approved with the form; default `DEFAULT_CONFIRM_TEXT`). |
| `event` | no | Emitted by the kernel on each submission. Starts with `<name>.` and is listed in `events.emits`, so it needs `events.emit` like any emitted event. |
| `thanksPath` | no | Path of a published page to send the visitor to; the page path rules below |

Each field: `name` (lowercase letters, digits and `_`, starting with a letter, at most 40 characters, unique in the form, not starting with `utm_`; `_os_` cannot start a name either), `type` (`text`, `email`, `tel`, `textarea`, `select`, `checkbox`), `label` (1 to 200 characters), and optionally `required`, `maxLength` (1 to 5000; default 200; a field that fills a contact field accepts at most the contact list's own limit: 200 for `name`, 254 for `email`, 40 for `phone`, and a `phone` field without `maxLength` gets 40), `contactField` (`name` on a `text` field, `email` on an `email` field, `phone` on a `tel` field, each at most once per form; `textarea`, `select` and `checkbox` fields fill no contact field) and `options` (only on, and required on, `select`: 1 to 50 distinct strings of up to 80 characters). There is no `pattern` (section 9). A form needs a field mapped to `email` or `phone`, so every submission reaches one contact. The `maxLength` values of a form, with those defaults for fields without one, add up to at most 6000, so one submission's timeline entry fits its 16 KiB limit.

**Page paths** (`thanksPath` here, and the `path` a plugin publishes at): lowercase letters, digits, `-` and `/`; starting with `/`; at most 100 characters; no `//`; no trailing `/`; not `/` itself. `_` is not allowed, so nothing can sit under the kernel's `/_os/`. `pagePathProblem` in `validate.ts` is the one implementation.

**Pages are not files in the bundle.** Page HTML is runtime data: the plugin keeps drafts in its own SQLite and passes HTML to `PAGES.requestPublish`. A bundle that ships `.html` files is still refused with `bundle.unknown-file`.

## 4. Scopes

A plugin declares scopes. The kernel gives it exactly the stubs those scopes grant, as properties of `ctx.env` (spike point 2), and each stub implements only the methods of the granted scopes. The text in the "Consent text" column is what the install consent screen shows, exactly as written. A test checks it against `contract/v0/scopes.json`.

**Approval.** Any scope whose effect is to send, spend, publish or install has `requiresApproval: true` in `scopes.json`. Its methods do not do the thing. They return an `ApprovalTicket`. The kernel stores the exact request, shows the approver the real content (not a summary, risk 3), and performs the request only after sign-off. The flag belongs to the scope, not the plugin: `manifest.json` only lists scope names, and the schema rejects any attempt to attach settings to them. A test enforces that every send, spend, publish or install scope requires approval and that no scope implies a gated one.

Contract 0.2 adds the first publish scope, `pages.publish`. There are no spend or install scopes yet. Installing a plugin is a kernel action that always goes through the approval queue; it is never a plugin scope. Paying through an outside API counts as `http.write`, which is gated. When later modules add scopes such as spending on ads, they must set `requiresApproval: true`, and the test above fails if they do not.

| Scope | Stub (`ctx.env`) | Methods | Approval | Consent text |
|-------|------------------|---------|----------|--------------|
| `crm.contacts.read` | `CRM` | `getContact`, `findContacts` | no | See the names, emails, phone numbers and notes of the people in your contact list. |
| `crm.contacts.write` | `CRM` | `upsertContact` (and read) | no | Add new people to your contact list and change details of existing contacts. It cannot delete contacts. Includes reading contacts. |
| `crm.timeline.read` | `CRM` | `getHistory` | no | See the activity history of your contacts, such as visits, messages and notes recorded by any module. |
| `crm.timeline.write` | `CRM` | `appendHistory` | no | Add new entries to a contact's activity history. Entries are marked with this plugin's name and cannot be edited or removed by it later. |
| `crm.consent.write` (0.3) | `CRM` | `recordImpliedConsent` | no | Record that a contact bought from you or asked you something, which lets you send them marketing messages by email or text message for a limited time that you set in your settings (implied consent). Each record names this plugin. It cannot record that someone asked for your messages, and it cannot undo an unsubscribe. |
| `crm.fields.write` (0.4) | `CRM` | `getContactFields`, `setContactFields` | no | Keep the details listed below on any of your contacts, and read and change them. They are shown on each contact under this plugin's name, and you can use them to pick contacts and fill in messages. It cannot see or change other contact details or other plugins' details. |
| `crm.segments.read` (0.4) | `CRM` | `listSegments`, `countSegment` | no | See your saved segments (groups of contacts picked by a rule, such as "tagged salon, last visit over 30 days ago") and count how many contacts are in each. It sees only segments whose rules use details it may read and do not ask about consent; it cannot see who may get your marketing messages, and it cannot list the contacts in them. |
| `crm.segments.write` (0.4) | `CRM` | `saveSegment`, `deleteSegment` (and read) | no | Save segments of your contacts, each a rule that picks contacts, and change or delete the ones it saved. A segment holds only its rule, never a list of people. Its rules may use only this plugin's own details on contacts and what else it may read. Includes seeing your segments. |
| `crm.deals.read` | `CRM` | `getDeal`, `findDeals` | no | See your deals and orders, including their amounts, stages and the contacts they belong to. |
| `crm.deals.write` | `CRM` | `upsertDeal` (and read) | no | Create deals and orders and change their stage or amount. It cannot charge anyone or delete deals. Includes reading deals. |
| `events.emit` | `EVENTS` | `emit` | no | Announce the events listed in its manifest (for example "a walk-in checked in") so that your workflows and other plugins can react to them. |
| `events.subscribe` | none | (delivers events to the plugin's `events` handlers) | no | Be told when the events listed in its manifest happen, and receive the details that come with each event. An event that its plugin marks as carrying contact, timeline or deal details reaches it only if it may also read those. Other events from other plugins can include anything those plugins hold, such as contact names and phone numbers. |
| `workflows.run` | `WORKFLOWS` | `start`, `get`, `cancel` | no | Start, check and cancel the follow-up workflows listed in its manifest, such as waiting a day and then running one of its own actions. Each step that sends a message still waits for your approval, unless an Owner or a Marketer turned on an automation that covers exactly that message. |
| `approvals.request` | `APPROVALS` | `request`, `get`, `list` | no | Put items in your approval queue and see whether they were approved, rejected or sent back with changes. It cannot approve anything itself. |
| `notify.team` | `NOTIFY` | `team` | no | Send notifications to you and your staff inside opensignoff. It cannot contact your customers with this permission. |
| `notify.contact` | `NOTIFY` | `contact` | **yes** | Prepare emails or text messages to your contacts. Nothing is sent until an Owner or a Marketer approves it: either the message itself, or an automation that covers that exact text. In an approved automation, only the contact's name and the business's name and address are filled in for each person. |
| `http.read` | `HTTP` | `get` | no | Fetch information from the websites listed below, using keys you connect. It can include details in its requests to those websites, so only allow websites you trust. It cannot reach any other website. |
| `http.write` | `HTTP` | `send` | **yes** | Prepare changes on the websites listed below, such as posting, booking or paying, using keys you connect. Nothing is sent until you approve it in your approval queue. |
| `pages.manage` (0.2) | `PAGES` | `check`, `list`, `unpublish` | no | Check draft web pages, list the pages it has published on your website, and take its own pages down at once. It cannot publish anything with this permission. |
| `pages.publish` (0.2) | `PAGES` | `requestPublish` (and the `pages.manage` methods) | **yes** | Prepare web pages to be shown to the public on your website. Nothing is published until you approve it in your approval queue, where you see the page itself. Includes checking, listing and taking down its own pages. |
| `forms.collect` (0.2) | none | (the kernel serves the forms listed below) | no | Collect the details listed below from visitors through forms on your published pages. Each submission adds a new contact or fills in missing details of an existing one, without asking you first. Messages to those people still wait for your approval. |
| `store.read` (0.5) | `STORE` | `list`, `get` | no | Read the things in your store: message templates, campaigns, segments, forms, pages, automations and what other plugins keep there. It cannot send, publish or change any of them. |
| `store.write` (0.5) | `STORE` | `save`, `delete` (and read) | no | Make, change and delete its own things in your store, and keep the details listed below on templates, campaigns and the other things you make. It cannot change what you or other plugins made, except its own details on them. Saving sends and publishes nothing. |

For the two http scopes, the consent screen lists `http.allowedHosts` and the `credentials` descriptions under the text. For `forms.collect` it lists every declared form with its fields, the contact fields they fill, its consent text and its event.

Notes on specific scopes:

- `crm.contacts.write` and `crm.deals.write` imply their read scope (`implies` in `scopes.json`), so the consent screen shows one line, not two.
- Stub naming: the issue calls the stubs `core.crm.*`, `core.events.*`, `core.workflows.*`, `core.approvals.*`, `core.notify` and `core.http`. In code they are `ctx.env.CRM`, `ctx.env.EVENTS`, `ctx.env.WORKFLOWS`, `ctx.env.APPROVALS`, `ctx.env.NOTIFY` and `ctx.env.HTTP`, the same `env` bindings the spike used.
- `events.emit` only accepts event types listed in `events.emits`, and those must start with `<name>.` (`manifest.event-prefix`), so a plugin cannot pretend to be the core or another plugin.
- `events.subscribe` covers events from other plugins. **Limit:** an event from another plugin carries whatever that plugin chose to put in it, which can include contact data it read under its own CRM scopes. So a subscriber can receive contact details without holding `crm.contacts.read`. Since contract 0.3 an emitter closes this for its own events by declaring, on each entry of `events.emits`, the read scopes its payload needs: `"readScopes": ["crm.contacts.read"]` (one to three of `crm.contacts.read`, `crm.timeline.read` and `crm.deals.read`; issue #12). The kernel then (1) refuses to install or upgrade a plugin that subscribes to that event without holding those scopes (a write scope counts for its read scope), with `manifest.event-scope-missing` at the subscribed event; (2) never delivers the event to a subscriber that lacks them, which also covers a subscriber installed before its emitter declared them; and (3) lists, on the emitter's install and update cards, the installed subscribers that will not receive it ("Withheld event"). The rule follows the scopes a subscriber holds, not its `contractVersion`, so a 0.1 or 0.2 subscriber is held to it as well; its bundle still validates unchanged, and only a 0.3 emitter can declare the scopes, so no installed pair changes until an emitter opts in. The whole event is withheld: the kernel does not remove fields. A rollback (MCP `rollback_plugin`) is not refused for this, so a recovery is never blocked; its card lists the events it will not receive. **An emitter upgrade can undo the protection** (issue #177): one that drops an event's `readScopes`, or lists fewer of them, lets subscribers without those scopes receive the event again. It still needs the emitter's usual sign-off, and the update card lists each such event (`loosenedEvents` in the upgrade report, "Events it now shares more widely"). The scopes are also checked again at the moment the handler is called, so an upgrade between finding the subscribers and delivering to one cannot let an event through. **The event of a public form** (`public.forms[].event`) always needs `crm.contacts.read` on top of what its emitter declares, because it carries what the visitor typed and the contact it reached. An installed subscriber of such an event that lacks the scope stops receiving it; the first time an event of that type is delivered afterwards the Owners get one in-app notice naming the plugins affected (and each plugin's log gets an `event.withheld` line, which is the record that it was told, kept like other routine lines for 30 days), and a new install or upgrade that subscribes without the scope is refused (`manifest.event-scope-missing`). The same notice and log line cover any event whose read scopes hold back an installed subscriber. An event that declares no `readScopes` (every 0.1 and 0.2 emitter's, and a 0.3 emitter's that leaves it out) still carries whatever its emitter put in it, which the `events.subscribe` consent text says, and the consent screen lists every subscribed event type with the emitting plugin's description.
- Core events (`crm.contact.created`, `crm.contact.updated`, `crm.contact.deleted` (0.3), `crm.timeline.appended`, `crm.deal.created`, `crm.deal.updated`, listed in `scopes.json`) also need the read scope for the data they carry, so core events are not a way to read contacts without `crm.contacts.read` (`manifest.scope-missing`). Unknown event types under a core area fail with `manifest.event-unknown`. The consent screen lists every subscribed event type. A plugin cannot take a core area as its name (`manifest.name-reserved`), so its events cannot look like core events.
- `approvals.request` lets a plugin ask for sign-off on anything (demo 2: approval on designs). It does not need its own approval because it only adds to the queue. In 0.1 the approver must be a workspace user (`{ userId }`). Asking a contact outside the workspace would mean sending them plugin-written text with no sign-off, so it is left for a later minor version, behind an approval. For demo 2 this means the person who approves the designs needs a workspace login. Every plugin is told about decisions on the tickets it caused through its `approvalDecided` handler, and that needs no scope.
- `notify.team` is not gated. It only reaches the owner and staff inside opensignoff, and section 1 of CLAUDE.md is about what leaves the business (publishing, sending to customers, spending, installing). If the owner sees it differently, `notify.team` can be gated by flipping its flag in `scopes.json`.
- `http.read` is not gated, but requests can still carry data out (in a query string, for example). That is why its consent text says so and why the allowlist is required.
- `pages.publish` holds only `requestPublish`, because the per-scope tests read `scopes.json` and a gated scope's methods all return a ticket. It implies `pages.manage`, so the consent screen shows one line; a gated scope implying an ungated one keeps the rule that no scope implies a gated one. `check(input)` returns the problems, or the serialized page and a preview id, without a ticket. `requestPublish(input)` returns an `ApprovalTicket`, and the page goes live only after sign-off (docs/public.md section 6). A page outside the allowlist is refused, never stripped (docs/public.md section 5): `requestPublish` then returns `{ ok: false, problems }` (`PublishRefused`) and no ticket is made. Each `PublishProblem` is `{ code, message, where }`, the shape of the kernel sanitizer's problems (issue #75). This is the one gated method that can answer without a ticket; it never returns the result of publishing. (Manager decision on PR #88; docs/public.md section 9 said only "returns an `ApprovalTicket`".) `list()` and `unpublish(path)` see only the plugin's own pages; unpublishing is immediate, with no sign-off. `unpublish` takes a page down only in an action an Owner or a Marketer ran; for Staff, or with no person (an event handler, a workflow step), it returns `{ ok: false, problems }` (`PublishRefused`, code `role.not-allowed`, `where: "actor"`) and the page stays live, so its type is `Promise<void | PublishRefused>` and a plugin must check the answer (issue #109, owner 2026-12-09: "Yes (recommended)."). This narrows, for this one method, the 2026-12-02 rule that any workspace user may run any plugin action. The consent texts promise only what the kernel itself enforces.
- `crm.consent.write` (contract 0.3, issue #157) lets a plugin record **implied** consent only: `recordImpliedConsent({ contactId, channel, reason, at? })`, `reason` `purchase` or `enquiry`, `at` not in the future. The kernel sets the expiry from the Owner's settings (defaults: 730 days after a purchase, 183 after an enquiry), records the plugin as the source and returns `{ consentId, expiresAt }`. Express consent (a public form's box, or a workspace user recording what the person told them) and withdrawal are written by the kernel only, and a withdrawal outweighs every implied consent, whatever its date (docs/kernel.md section 17).
- `crm.fields.write` (contract 0.4, issue #168): `getContactFields(contactId)` returns the plugin's own values by field name (fields without a value are absent), or `null` for an unknown contact. `setContactFields(contactId, values)` sets each named field and clears one given `null`; fields not named keep their value. It is all or nothing: a name the installed manifest does not declare, or a value that does not fit its field (`contactFieldProblem`), refuses the whole call with an error and writes nothing, as does an unknown contact or an empty object. It returns the values after the write. A write that changes something moves the contact's `updatedAt` and raises `crm.contact.updated` with `fields`, the changed keys (`["salon-walkin.nailShade"]`), never the values. Text values are the plugin's own and come back as plain strings to it; the shell and MCP wrap them as plugin text.
- `crm.segments.read` and `crm.segments.write` (contract 0.4, issue #158). A rule is `{ all: [clause, ...] }`, 1 to 10 clauses that must all hold: `{ type: "tag", tag }`, `{ type: "has", address: "email" | "phone" }`, `{ type: "field", field: "<plugin>.<name>", op, value | values | days }` (ops by the field's type: text and choice `is`, `in`, `set`; number `is`, `lt`, `lte`, `gt`, `gte`, `set`; boolean `is`, `set`; date `is`, `before`, `after`, `olderThanDays`, `withinDays`, `set`), `{ type: "event", source, kind, when: "ever" | "withinDays" | "lastOlderThanDays", days? }`, each with an optional `not: true`, and, in a segment a person makes, at most one `{ type: "consent", channel }` (never negated; marketing purpose). A plugin's rule may use only its own fields, tag and address clauses only with `crm.contacts.read`, and event clauses only with `crm.timeline.read`, and never a consent clause: with its own field set to a value only one contact has, a count would tell the plugin that person's consent, suppression or do-not-contact state. `listSegments` shows only the segments whose rules it could use (so none with a consent clause), and `countSegment` refuses the others. `countSegment(idOrRule)` takes no options and returns `{ count, evaluatedAt }`, never who may get marketing and never contacts; the people who approve a send see that (docs/kernel.md section 24). `saveSegment({ id?, name, rule })` creates one, or changes one this plugin saved; `deleteSegment(id)` deletes only its own. A rule with problems, or one that matches too many contacts to count, refuses the call with an error. The segment's `name` is wrapped as text (`UntrustedText`). The plugin's segments are deleted with its data and on a clean reinstall. In `preview_plugin` a count is 0 and nothing is saved.
- `notify.contact` (contract 0.3, issue #161): a message is marketing unless `messageClass` names one of the manifest's `transactionalMessages`. A marketing message to a contact without valid consent for its channel is refused when the plugin calls `NOTIFY.contact` (the call throws; no ticket), and checked again when the approved message is sent.
- `notify.contact` templates (contract 0.4, issue #159). A `TemplateMessage` carries `template: { subject?, body }` and `values` (at most 20, keys a letter then letters, digits or `_`, at most 40). The language is logic-less: text with placeholders `{{ name }}` or `{{ name | default }}`; the names are `contact.name`, `contact.firstName` (the first word of the name), `business.name` and `business.address` (Settings, Business) and `values.<key>`; and `contact.fields.<key>` (contract 0.4, issue #168: the sending plugin's own contact field `<key>` on the contact, as text, a boolean as `yes` or `no`; a name its manifest does not declare in `contactFields` refuses the message, and a field without a value takes the default or refuses it). No sections, conditions, loops, partials, comments or raw (`{{{ }}}`) output, and one pass: a value is never read as a template. The default is template text, used when the value is missing or empty, and when it fails the rules below (issue #190); without a default a missing or unusable value refuses the message. **Escaped by default, for plain text:** messages are plain text (the email channel sends `text`, never `html`), so a value is inserted as its characters (HTML in it stays visible as text, on the card and in the message); it is one line of at most 500 characters with no control or hidden characters, so it cannot add a header line to the subject; and no value from the contact or the plugin may form or touch a link or an address (a URI scheme, `www.`, an email address or a domain name, checked on each run of text between spaces that holds part of a value), because mail clients and phones turn those into links. Links belong in the template text, with a space between them and any placeholder; the approver sees them there. Business values are the Owner's own and are not checked for links. The rendered text keeps a message's limits (body 1 to 10,000 characters, subject at most 200, no subject on SMS). Any refusal throws "The template was not used: <reason> Nothing was queued." and makes no ticket. The kernel adds the sender and the footer when it sends (docs/kernel.md section 11); a template cannot change or remove them.
- Sending limits (contract 0.3, issue #164; docs/kernel.md section 18). `NOTIFY.contact` and `HTTP.send` together may have at most the Owner's limit of send requests waiting for sign-off per plugin (default 50); over it the call throws ("Plugin <name> already has <n> send requests waiting for sign-off ... Nothing was queued.") and no ticket is made. An approved message over the Owner's daily limit (default 1,000 a day, UTC) is not lost: it waits for the next UTC day, so `APPROVALS.get` can show `approved` with no `result` for up to a day, and `approvalDecided` is called once it has gone (or failed). No type changed.
- `forms.collect` has no stub: the kernel serves the declared forms. A submission creates or fills in a contact with no sign-off (owner answer 5 in docs/public.md); anything sent to that person still waits for one.
- **Kernel status.** The kernel accepts the three scopes from contract 0.2 on. Issue #76 built the pages store, the `PAGES` stub and the publish ticket (docs/kernel.md section 14): `check` and `requestPublish` refuse a page with problems, including a form the plugin does not declare, a consent form before the business identity is set, a `thanksPath` that is not a live page, and, with code `page.origin`, any page while the deploy has no public address (`PUBLIC_ORIGIN`). Approved pages are served to visitors by the public router (issue #77); the kernel renders each placed form into the page and serves the public form endpoint (issue #78, docs/kernel.md section 16). The install and upgrade consent screens list the declared forms, `changedForms` and `removedForms` (issue #84); the kernel adds `affectedPages` to the upgrade payload (#76), which the shell shows from issue #93.
- There is no scope for the plugin's own database. Each plugin has its own facet SQLite (spike point 3), which is reached through `ctx.sql`.

### Network: `globalOutbound` and the gateway

Every plugin, with or without http scopes, is loaded with `globalOutbound: null` in v0.1, so `fetch()` and `connect()` throw (spike point 1). Outbound HTTP exists only as the `HTTP` stub. The stub is the kernel gateway: it checks the host against `http.allowedHosts`, adds the named credential from the vault (the plugin never sees the secret), runs `get` at once and turns `send` into an approval ticket.

**How a key is sent (contract 0.3, issue #14).** A credential is sent as `Authorization: Bearer <secret>` unless its manifest entry says otherwise (owner decision 2026-12-02, "Bearer now, configurable"). `header` names the request header (an HTTP token, at most 64 characters, any case) and `scheme` the word before the secret (an HTTP token of at most 32 characters, or `""` for the secret alone). Without `header` it is `Authorization`; without `scheme` it is `Bearer` in `Authorization` and nothing in any other header. So `{ "header": "X-Api-Key" }` sends `X-Api-Key: <secret>`, `{ "scheme": "Basic" }` sends `Authorization: Basic <secret>`, and `{ "scheme": "" }` sends the bare secret in `Authorization`. The kernel sends the secret exactly as the Owner connected it; for `Basic` the Owner connects the base64 of `user:password`. A credential may not use a header that frames, routes or is logged with the request (`manifest.credential-header`, compared without case): a list based on the Fetch standard's forbidden request headers, with its conditional method-override headers refused outright (`Accept-Charset`, `Accept-Encoding`, `Access-Control-Request-Headers`, `Access-Control-Request-Method`, `Connection`, `Content-Length`, `Cookie`, `Cookie2`, `Date`, `DNT`, `Expect`, `Host`, `Keep-Alive`, `Origin`, `Referer`, `Set-Cookie`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`, `Via`, `X-HTTP-Method`, `X-HTTP-Method-Override`, `X-Method-Override`, and any name starting `Proxy-` or `Sec-`), plus `User-Agent`, `Forwarded`, `X-Real-IP`, `True-Client-IP`, `Client-IP`, `X-Original-URL`, `X-Rewrite-URL`, `Accept`, `Range`, `If-Match`, `If-None-Match`, `If-Modified-Since`, the gateway's test header and any name starting `CF-`, `Content-` or `X-Forwarded-`. A secret holding a line break fails at send time with an error that never quotes the secret. The gateway checks the same list again before sending. Wherever the request is shown or stored before it is sent (the `http.write` ticket, the approval card, the install and update cards, `GET /api/plugins/:name/credentials`), the credential's header carries a placeholder such as `x-api-key: <credential NAME>` or `authorization: Bearer <credential NAME>`; the secret replaces it only when sending, and it replaces any value the plugin gave that header. A plugin still cannot set `Authorization`, `Proxy-Authorization`, `Cookie` or `Host` itself.

The design brief allowed a gateway as `globalOutbound` for plugins holding an http scope. We chose the stub alone. Plain `fetch()` cannot return an approval ticket or mark the response body as untrusted. Two outbound paths would also mean two places where the allowlist rules must agree. If plain `fetch()` turns out to be needed (for example for a library), a later minor version can set `globalOutbound` to a gateway that applies the same rules to `GET` and refuses everything else.

## 5. ui.json

Full definition: `contract/v0/ui.schema.json`. A plugin ships no HTML, CSS or client script. The shell renders these components with its own code:

| Component | Reads from | Writes to |
|-----------|-----------|-----------|
| `Form` | | `action`: a command action. Field `name`s must be properties of its `inputSchema`, and every required property needs a field. `select` fields need `options`. |
| `DataTable` | `source`: a query action returning `{ rows: [...] }`; `columns` name row fields | |
| `Kanban` | `source`: a query action; `groupBy` field; `lanes`; `card.title` / `card.subtitle` fields | `move`: a command action called with `{ id, to }` |
| `StatCard` | `source`: a query action returning one object; `field` | |
| `ApprovalCard` | The approvals this plugin caused, filtered by `status` | Approvers decide in the shell's approval view, which shows the full request |

Contract 0.4 (issue #154) adds two optional keys. A page may name a sidebar `group` (`marketing`, `workflows`, `sales`, `library` or `analytics`): the page is listed under that heading in the shell's sidebar, and a group nobody fills is not shown. A `StatCard` may set `home: true` to appear also on the Home screen, in a frame that says the plugin wrote it; one plugin may have at most 4. Both need `contractVersion` 0.4 in both files. Labels are shown as text, never HTML.

`ApprovalCard` needs a scope that creates approvals (`approvals.request`, `notify.contact`, `http.write` or `pages.publish`).

Risk 4 (rich editors that do not fit a declarative UI) is still open. v0 does not add a trusted tier.

## 6. worker.ts

```ts
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";

type Scopes = "crm.contacts.write" | "notify.contact";

export default {
  actions: {
    async checkIn(input: { name: string; phone: string }, ctx: PluginContext<Scopes>) {
      const { contact } = await ctx.env.CRM.upsertContact({ phone: input.phone, name: input.name });
      ctx.sql.exec("INSERT INTO visits (contact_id) VALUES (?)", contact.id);
      return { contactId: contact.id };
    },
  },
} satisfies Plugin<Scopes>;
```

- `worker.ts` default-exports a plain object. It may import only types, and only from `@opensignoff/contract/v0`, so the compiled module imports nothing (tested in workerd by `scripts/contract-compile.test.ts`).
- The kernel wraps the object in its own Durable Object class, runs that class as the plugin's facet, and calls the handlers. So the plugin does not import `cloudflare:workers` (`DurableObject`, `WorkerEntrypoint`).
- Handlers: `actions[name](input, ctx)` for each manifest action, `events[type](event, ctx)` for each subscribed event, `crons[name](ctx)` for each cron, and `approvalDecided(decision, ctx)`.
- `ctx.env` has the stubs, minted for this one call: keep using the `ctx.env` of the call that is running, and `await` every stub call before the handler returns. A stub kept from an earlier call (for example in a module variable) is refused once that call has ended (kernel rule since issue #23, docs/kernel.md section 12). A call may also use its stubs for at most **5 minutes** from its start: after that every stub call is refused, even though the call has not returned (issue #46). Keep calls short: split a large import into several action calls, and wait with a workflow `sleep` step rather than a timer. `ctx.sql` is the plugin's own SQLite, `ctx.origin` says where the call came from (`ui`, `mcp`, `workflow`, `cron`, `event`, `approval`), and `ctx.actor` is the signed-in user when there is one.
- `PluginEnv<Scopes>` gives the env type for a scope list. Writing `ctx.env.NOTIFY.team(...)` when only `notify.contact` is granted is a type error, and the kernel stub rejects it at run time as well.
- The npm scope `@opensignoff` is not registered (CLAUDE.md section 7). The name is only a path mapping in `tsconfig.json` and is erased at build time, so nothing is fetched.

The import rules are a lint on the source text (comments are ignored), not a parser. It catches what an honest author or the AI writes: bare and `node:` imports, `cloudflare:*`, relative and URL imports, side-effect imports, `export ... from`, value imports from the contract, any `import()` and `require()`. Enforcement does not depend on the lint. The loader gives the plugin no network and only its granted stubs, and the build gets no `package.json`.

## 7. Actions and MCP

Every operation a plugin offers is a manifest action with `name`, `kind`, `description` and `inputSchema`, plus optional `title` and `destructive`. That is enough for the kernel's MCP server to list each action as a tool (name, description, input JSON Schema, and a destructive hint). The AI can then call any plugin action, as CLAUDE.md section 1 requires.

- `kind: "query"` only reads. `kind: "command"` changes data or asks for something to happen. ui.json and workflows check that they use the right kind.
- `inputSchema` has root `"type": "object"` and `"additionalProperties": false`, and uses only the keyword subset in section 9. The kernel validates every input with the same interpreter before calling the handler, whatever the origin.
- Approval still applies. An AI calling a command that sends a message gets back the ticket the plugin got.
- **`roles` (contract 0.3, issue #22).** An action may list the workspace roles whose people may run it: `"roles": ["owner", "marketer"]`. The list has one to three of `owner`, `marketer` and `staff`, and must include `owner` (`manifest.action-roles`): an Owner may run every action. Without `roles` every role may run the action, which is the rule for every 0.1 and 0.2 bundle (owner decision 2026-12-02, "leave it"). The kernel checks it in `PluginSupervisor.callAction`, before input validation and before plugin code runs, for every run a person starts: the shell (`POST /api/plugins/:name/actions/:action`, `403 action.forbidden`) and MCP (`call_plugin_action`, `preview_call_action` and the sample query in `preview_plugin`, `action.forbidden`). Roles bind only the entry points people call. Workflow `call` steps, event handlers, crons and `approvalDecided` run with the plugin's own authority and are not checked: a plugin that starts a workflow from an action decides what that workflow may call, and the Owner sees the steps on the install card. The install and update cards list every action with `roles` under "Who may run its actions"; an update that lets more roles run an action (a role added, or the list removed) needs consent again. MCP `list_plugin_actions` returns `roles` (`null` for every role).

## 8. Untrusted text

Text that a person or an outside system wrote is data, never instructions (risk 2). In `types.ts`:

- Stubs return such text as `UntrustedText` (`{ kind: "untrusted_text", text, source }`) or `UntrustedData` (`{ kind: "untrusted_data", value, source }`), never as a bare `string`. `source` is one of `form`, `reply`, `approver_comment`, `import`, `http`, `event`, `plugin`. Examples: contact `name` and `notes`, history `summary` and `data`, deal `title`, approver `comment`, HTTP response `body`, event `payload`.
- The wrapper is an object, so it cannot be passed where a `string` is expected without reading `.text` deliberately. `types-check.ts` makes `tsc` prove this.
- Fields the kernel format-checks on write (email, phone, ids, timestamps, enums) stay plain strings.
- Action input is the exception: it arrives as plain JSON already validated against `inputSchema`. `ctx.origin` tells the handler whether a person (`ui`) or an AI client (`mcp`) typed it. It is data either way.
- When an action result goes back to the AI over MCP, the kernel keeps these wrappers and presents them as quoted data.

## 9. Validator

`validateBundle(files)` takes `{ "<path>": "<text>" }` and returns `{ ok, errors: [{ code, file, path, message }], manifest }`. `validateUpgrade(installed, next)` adds the upgrade rules and returns `addedScopes`, `removedScopes`, `addedHosts`, `addedCredentials`, `changedCredentials`, `addedSubscriptions`, `addedMigrations`, `changedForms`, `removedForms`, `changedMessageClasses` and `widenedRoles` (0.3), `changedFields`, `removedFields`, `changedAutomations` and `changedProvider` (0.4), `changedStore` (0.5) and `needsConsent`, which the update consent screen shows. `changedProvider` (issue #155) is true when the update adds, changes in any way (key order does not count) or removes the `provider` description; it is part of `needsConsent`, because it changes what leaves for the provider, and the update card shows the whole new description. `changedAutomations` (issue #167) lists the installed automations whose declaration the update changes in any way (trigger, workflow, its steps, a message, a message class it uses; key order does not count) or removes. It is not part of `needsConsent`: the install sign-off does not turn automations on, so the update needs no install consent for them, but approving the update ends each listed automation's approval, and it must be turned on again with a new one (docs/kernel.md section 23). Any new scope, host, credential, subscribed event, changed form, new or changed transactional message class or contact field (0.4) or action open to more roles, and a credential sent somewhere or in a way it was not before, needs the owner's consent again. `widenedRoles` (0.3) lists the installed actions that more roles may run after the update; a narrowed list needs no consent. A new action is listed only when the update removes an action that had `roles` and the new action is open to a role the removed one left out, so renaming a limited action cannot drop its limit without consent. `changedForms` lists the ids of public forms that are new or whose declaration changed in any way (a field, a contact mapping, the consent text, the event; key order does not count). `removedForms` lists the ids of installed forms the new version no longer declares; a removed form needs no consent. `affectedPages` (docs/public.md section 9: the live pages that place a removed form) is not a validator field: it needs the live pages, which the validator does not have. The kernel builds it from the two manifests and the pages store (issue #76) and adds it to the upgrade ticket's payload and to MCP `get_approval`; the upgrade card shows it from issue #93. Credentials are compared by name, host set and how they are sent: an existing credential that will now be sent to a host it was not sent to before, or in another header or with another scheme (0.3, compared after the defaults are applied, header names without case), is listed in `changedCredentials` and needs consent, even when that host was already allowed. Narrowing a credential to fewer hosts does not, and neither does writing out the defaults (`"header": "Authorization", "scheme": "Bearer"`) in an upgrade.

The validator has no dependencies and uses no Node or Workers APIs beyond `TextEncoder`, so the kernel can run it in workerd and the tests run it in Node.

**JSON Schema.** The `.json` schema files are the only definition of the two formats. They are interpreted by `contract/v0/jsonschema.ts`. It supports `$defs`, local `$ref`, `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `minProperties`, `maxProperties`, `items`, `minItems`, `maxItems`, `uniqueItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum` and `oneOf`. Annotations (`title`, `description`, `$comment`, and so on) are ignored. Any other keyword is an error rather than being skipped, and a test runs both schemas through that check. We wrote this instead of adding Ajv because Ajv compiles schemas with `new Function`, which workerd does not allow, and the kernel must run the same check as the tests. It also means plugin-written `inputSchema`s are limited to the same subset, so the kernel can always enforce them. Plugin-written schemas also may not use `$ref` or `$defs`, so they cannot point at a missing definition or loop.

**No `pattern` in plugin schemas.** The kernel runs an action's `inputSchema` on input the plugin can choose itself (through `WORKFLOWS.start` into a `call` step). A pattern such as `^(a+)+$` backtracks for seconds on a short string, so a plugin could make the kernel use up its CPU limit on one regular expression. Checking regular expressions for safe forms is hard to get right, so v0 drops `pattern` from plugin schemas entirely. Plugins use `enum`, `minLength` and `maxLength`, and the kernel format-checks fields such as email and phone itself. The patterns in the contract's own schemas are written and reviewed by us; they are anchored, and their repeated groups are separated by fixed characters such as `.`.

**Depth limit.** The interpreter does not walk schemas or values nested deeper than 64 levels. A deeper one is reported as `schema.depth` (or as a `manifest.plugin-schema` problem) instead of overflowing the stack. The depth check itself is iterative.

| Code | Rule |
|------|------|
| `bundle.missing-file` | `manifest.json`, `ui.json` and `worker.ts` are required |
| `bundle.unknown-file` | No other files besides `migrations/*.sql` |
| `bundle.package-json` | No `package.json`, lockfile or `node_modules/` |
| `bundle.schema-sql` | No `schema.sql` |
| `bundle.path` | Relative POSIX paths, no `..` |
| `bundle.too-large` | 1 MiB in total |
| `json.parse` | JSON files parse |
| `schema.<keyword>` | JSON Schema failures, for example `schema.required`, `schema.enum`, `schema.additionalProperties` |
| `schema.depth` | A JSON file nests deeper than 64 levels |
| `manifest.contract-version` | `contractVersion` is not newer than the kernel |
| `manifest.contract-feature` | `public` and the 0.2 scopes need `contractVersion` 0.2 or later; an action's `roles`, a credential's `header` or `scheme`, or an emitted event's `readScopes` needs 0.3; `contactFields`, `crm.fields.write`, `crm.segments.read` and `crm.segments.write` need 0.4; `store`, `store.read`, `store.write` and a `View` need 0.5 |
| `manifest.store` | A store declaration (0.5): a field is added only to a built-in kind and is never required; names are unique; a `choice` field has `options` and a `link` field has `to`, a built-in kind or one of the plugin's own |
| `manifest.contact-field` | A `choice` contact field has `options` and other types do not; `crm.fields.write` comes with `contactFields` (0.4) |
| `manifest.provider` | A provider description (0.4): the endpoint is `https` on the default port, on `http.allowedHosts`, and its `credential` is declared for that host; each field has exactly one of `from` and `value`, names are unique, no name part is `constructor`, `prototype` or `__proto__`, and (for `json`) none is the parent of another, no kernel field is sent twice, only the channel's kernel fields are used and the required ones are there (`to` and `text`; for email also `subject` and `from`); error statuses and callback types are unique, and a callback type is an event of the channel; the plugin is not named `generic` |
| `manifest.action-roles` | An action's `roles` includes `owner` (0.3) |
| `manifest.event-scope-missing` | A subscribed event's `readScopes`, declared by the installed emitter (or this bundle), are held (0.3). Checked by the kernel at install and upgrade, not by `validateBundle`, because it needs the installed plugins |
| `manifest.scope-missing` | `events.emits` needs `events.emit`, `events.subscribes` needs `events.subscribe`, `workflows` needs `workflows.run`, a core event needs its read scope, `public.forms` needs `forms.collect`, `contactFields` needs `crm.fields.write` |
| `manifest.event-unknown` | A subscribed event under a core area is a known core event |
| `manifest.name-reserved` | `name` is not a core area such as `crm` |
| `manifest.http-hosts-required` | An http scope needs `http.allowedHosts` |
| `manifest.http-without-scope` | `http` needs an http scope, unless the manifest has a `provider` (0.4) |
| `manifest.credential-host` | Credential hosts are in `allowedHosts` |
| `manifest.credential-header` | A credential's `header` is not one that frames, routes or logs the request (section 4, "Network"; 0.3) |
| `manifest.event-prefix` | Emitted events, and a form's `event`, start with `<name>.` |
| `manifest.duplicate-name` | Action, cron, workflow and event names are unique; form ids, field names within a form, and contact field names |
| `manifest.form-field-name` | A form field name does not start with `utm_` (0.2) |
| `manifest.form-options` | A `select` form field has `options`; other fields do not (0.2) |
| `manifest.form-contact-field` | Each `contactField` at most once per form and on its field type (`name` on `text`, `email` on `email`, `phone` on `tel`), and one field maps to `email` or `phone` (0.2) |
| `manifest.form-length` | A form's `maxLength` values, with the defaults for fields without one, add up to at most 6000, and a contact field's `maxLength` is within the contact list's limit (name 200, email 254, phone 40) (0.2) |
| `manifest.form-event` | A form's `event` is listed in `events.emits` (0.2) |
| `manifest.form-path` | `thanksPath` follows the page path rules (0.2) |
| `manifest.plugin-schema` | `inputSchema` and `payloadSchema` use the supported subset without `$ref`, `$defs` or `pattern`, at most 64 levels deep; `inputSchema` is a closed object |
| `manifest.cron-schedule` | Five numeric fields within range |
| `manifest.workflow-call` | A `call` step names a command action |
| `ui.contract-version` | Same as the manifest |
| `ui.duplicate-id` | Page and component ids are unique |
| `ui.action-unknown` | Referenced actions exist |
| `ui.action-kind` | Sources are queries; forms and Kanban moves are commands |
| `ui.form-field-unknown` | Form fields are `inputSchema` properties |
| `ui.form-field-missing` | Required input properties have fields |
| `ui.form-options` | `select` fields have options; other fields do not |
| `ui.approval-scope` | `ApprovalCard` needs a scope that creates approvals |
| `ui.home-cards` | At most 4 `StatCard`s with `home: true` per plugin (0.4) |
| `migrations.name` | `migrations/NNNN_name.sql` |
| `migrations.sequence` | `0001` upward with no gaps or repeats |
| `migrations.empty` | At least one statement |
| `migrations.reserved` | No `_os_`, `_cf_` or `sqlite_` names |
| `migrations.statement` | No `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM` or transaction control |
| `worker.import` | No imports except types from the contract |
| `worker.value-import` | Imports from the contract are type-only |
| `worker.dynamic-import` | No `import()` |
| `worker.require` | No `require()` |
| `worker.default-export` | `worker.ts` has a default export |
| `upgrade.migration-changed` | Applied migrations are unchanged |
| `upgrade.migration-removed` | Applied migrations are kept |
| `upgrade.name-changed` | `name` is fixed |
| `upgrade.version-not-greater` | `version` goes up |

## 10. Prior art: EmDash

Sources: [the plugin manifest](https://docs.emdashcms.com/plugins/creating-plugins/manifest/), [capabilities and security](https://docs.emdashcms.com/plugins/creating-plugins/capabilities/), and the [creating-plugins skill in the EmDash repo](https://github.com/emdash-cms/emdash/blob/main/skills/creating-plugins/SKILL.md). All were read on 2026-12-02.

What we reuse:

- **Capabilities declared as a flat list of `area:verb` strings**, with no per-capability settings in the manifest. EmDash uses `capabilities: ["content:read", ...]`; we use `scopes: ["crm.contacts.read", ...]`.
- **Implied capabilities.** EmDash's `content:write` implies `content:read`; our write scopes imply their read scope.
- **Gating by absence.** EmDash says the `ctx` objects for undeclared capabilities "are never created". Our env has no binding for an ungranted area, and each stub implements only the granted methods.
- **Network through a host allowlist.** EmDash pairs `network:request` with a required, non-empty `allowedHosts` of bare hostnames, where `*.` covers subdomains. A request to an undeclared host never leaves the sandbox, and direct network primitives are blocked. We use the same host format and the same rules, plus credential injection.
- **A consent dialog that lists the declared capabilities**, and an update that adds capabilities needing the operator to approve the difference. `validateUpgrade` returns `addedScopes` and `addedHosts` for that screen.
- **Slug rules** (lowercase, starts with a letter) and **semver** versions.
- **Declarative admin UI that the host renders** (EmDash Block Kit; our `ui.json` components).
- **MCP tools with input schemas** and a `destructive` hint for irreversible operations.
- **Crons need no capability.**

What differs, and why:

- **Approval is part of the scope.** The EmDash pages we read describe no human approval step tied to a capability (its `hooks.content-policy:register` lets a plugin approve or reject publication, which is the opposite direction). In opensignoff, sending, spending, publishing and installing return a ticket and wait for human sign-off (CLAUDE.md section 1).
- **Storage is SQL with migrations.** EmDash plugins declare `storage` collections with `indexes` and `uniqueIndexes` and get document storage. Our plugins get a whole SQLite database in a Durable Object Facet, so they need migrations. The EmDash pages we read do not describe storage migrations.
- **No trusted tier.** EmDash has sandboxed plugins and native (trusted, in-process) plugins, and custom admin UI is native-only (CLAUDE.md risk 4). v0 has only the sandboxed form, including for first-party modules. This remains an open owner decision.
- **No npm dependencies.** EmDash plugins are packages with a `package.json` and are built by its CLI. Ours are source files compiled inside the kernel Worker with no dependencies.
- **Unrestricted network does not exist.** EmDash has `network:request:unrestricted`. We do not: every host is listed and shown at install.
- **No publisher identity yet.** EmDash requires `publisher` (an Atmosphere DID or handle), `license` and security contacts for its registry. The marketplace comes after v0.1, so v0 asks only for `author`. These fields can be added in a minor version.
- **Actions are declared in the manifest.** EmDash routes and MCP tools are defined in code. We declare actions in `manifest.json` so that the MCP server, the UI checks and the consent screen can read them without running plugin code.
- **Events and workflows are part of the contract.** EmDash has hooks keyed by event name (for example `content:afterSave`), some of which need a registration capability. Our plugins emit and subscribe to named events through scopes and declare durable workflows. We did not find EmDash documentation on hook payload trust or on durable workflows.
- **Changing scopes.** EmDash says a broader trust contract needs a major plugin version. We only require a higher version and a fresh consent for what was added.

## 11. Departures from CLAUDE.md section 3

1. `schema.sql` is replaced by `migrations/NNNN_name.sql` (section 2). The bundle is no longer four files.
2. `manifest.json` gains `contractVersion`, `displayName`, `description`, `http` (hosts and credentials), `actions` (for MCP and the UI) and `workflows` (declarative steps), in addition to name, version, author, scopes, events and crons.
3. `ui.json` gains `contractVersion` and a `pages` structure.
4. `worker.ts` has a fixed shape: a default-exported object of handlers that imports types only. The kernel supplies the Durable Object class.
5. Plugins cannot use npm packages in v0.1.
6. The stubs that CLAUDE.md and the issue call `core.crm.*`, `core.notify` and so on are `ctx.env.CRM`, `ctx.env.NOTIFY` and so on in code (section 4).

## 12. Not verified

- The kernel side does not exist yet: the loader that wraps `worker.ts` in a facet class, applies migrations and records them in the supervisor, the per-scope stubs, the HTTP gateway, the approval queue and the MCP server. This contract defines what they must do. Only the compile step is tested here (in workerd, through the spike route).
- The validator has not been run inside workerd. It uses no Node APIs, and its JSON imports use import attributes, which wrangler's bundler is expected to handle. That still needs checking when the kernel imports it.
- Whether the kernel can pass a plain-object default export into a wrapper class through Worker Loader modules was not tried.
- The validator does not check that the keys of `actions`, `events` and `crons` in `worker.ts` match the manifest. That needs the compiled module, so the loader will check it when it loads the plugin.
- The two bundler and loader probes in section 2 were run once by hand. They are not part of `npm test`, because the bundler might try the npm registry and the tests must not need the internet.
- The import lint is text-based. Unusual syntax (for example a regex literal that contains `//`) could hide or invent an import. The sandbox, not the lint, is the security boundary.

## 13. Plugin tests

Every plugin carries its own tests (CLAUDE.md risk 1). This is a repository convention for hand-written plugins and for the ones the builder generates. It is not part of the contract schema, and nothing in `contract/v0` changed for it.

```
plugins/<name>/
├── manifest.json, ui.json, worker.ts, migrations/   the bundle (section 2)
└── tests/
    └── <name>.test.ts                               the plugin's own tests
```

- **`tests/` is not part of the bundle.** The bundle reader (`scripts/plugin-bundle.ts`, `readPluginBundle`) leaves `tests/` out and keeps every other file, so `validateBundle` still reports a stray file as `bundle.unknown-file`. A bundle sent to the kernel with a `tests/` file in it is refused the same way. Tests are not installed, shown on the consent screen or run by the kernel.
- **How they run.** `npm test` runs `plugins/*/tests/**/*.test.ts` (nested folders too) with `node --test`, after `scripts/**/*.test.ts`. They are plain Node test scripts like those in `scripts/`: no Vitest. They are type-checked first by `tsc -p tsconfig.plugin-tests.json` (Node types; `tsconfig.json` excludes them because it uses the Worker types), so a type error in a plugin test fails `npm test`. `scripts/plugin-tests.test.ts` fails when a directory under `plugins/` that has a `manifest.json` has no test file in its `tests/` folder (issue #25); `plugins/probe`, the spike's fixture, has no manifest and is not a plugin.
- **What they use.** `scripts/plugin-test-kit.ts`, `pluginTestKernel(name, { timeScale?, vars?, workerName?, registry? })`. `vars` adds test bindings such as `PUBLIC_ORIGIN`; `workerName` and `registry` run the kernel under its own name in a private dev registry so a stand-in business site can bind to its `PublicSite` entrypoint (`plugins/pages/tests` does this). It starts the real kernel in Wrangler's local runtime, signs in an Owner and a Staff user, and gives the test `install()` (install ticket, then the Owner's approval with the digest of the payload shown), `act(action, input, as?)` (the shell's action route, Staff by default), `tryAct`, `approvals(as?)`, `decide(id, decision)`, `contact(id)` (contact and timeline), `log()` (the plugin log), `sent()` (what the test outbound channel was given), `run(instanceId)` and `runId(workflow, key)` (a workflow run and its outcome), and `shellClient(as)` (the shell's own client for rendering pages against this kernel). `timeScale` sets the test-only `TEST_TIME_SCALE` (docs/kernel.md section 10), so a test can run a manifest's real sleeps in seconds.
- **What they check.** At least: the bundle validates; the workflow steps add up to the times the owner asked for; the plugin installs through the approval queue; each action does what its description says, seen through the kernel API (contacts, timeline, the plugin's own query actions); every gated call makes a ticket with the exact content and sends nothing; and input the `inputSchema` does not allow is refused. Exact message texts are written out in the test, not read from `worker.ts`, so a changed message fails the test until it is changed on purpose.
- **Example.** `plugins/salon-walkin/tests/salon-walkin.test.ts`; `plugins/pages/tests/pages.test.ts` for a plugin that publishes pages and declares forms. The timed end-to-end run of demo 1 (24 hours, then day 18) is `scripts/demo1.test.ts`.
