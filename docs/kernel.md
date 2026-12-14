# Kernel

The kernel keeps a small set of things and nothing else:

- **contacts**: details, tags, the fields plugins declare, consent, stops, the suppression and do-not-contact lists, and one timeline per contact;
- **the team**: users, roles (Owner, Marketer, Staff), sign-in, MCP tokens, and the vault for plugins' keys;
- **one store** whose kinds of thing all come from plugins (docs/store.md);
- **plugins** in their sandbox, with events, workflows and crons (docs/loader.md);
- **approvals**: every ticket and who may decide it;
- **one gate** for what leaves the system, with three verbs: **send** (email to contacts, section 21), **publish** (a public page, docs/public.md) and **receive** (a visitor's form post, docs/public.md section 7).

Everything else (templates, lists, campaigns, page builders, automations) is a plugin that keeps its own data and asks the gate.

| File | What it is |
|------|------------|
| `worker/kernel/schema.ts` | The D1 schema as ordered, append-only migrations (`0043_schema`, then `0044_file_fields`, `0045_file_versions` and `0046_email_engagement`). The kernel applies them itself. |
| `worker/kernel/identity.ts` | Users, roles, passwords, sessions, invites |
| `worker/kernel/api.ts` | The `/api` routes, each with its access rule, and the CSRF check |
| `worker/kernel/vault.ts` | Encrypted credentials |
| `worker/kernel/crm.ts` | Contacts and the timeline |
| `worker/kernel/contact-save.ts` | Adding and correcting a contact from the app and MCP |
| `worker/kernel/contact-search.ts` | `CRM.searchContacts` and the MCP tool `search_contacts` (section 6) |
| `worker/kernel/contact-fields.ts` | Contact fields declared by plugins (section 22) |
| `worker/kernel/phone.ts` | Phone numbers in E.164 form |
| `worker/kernel/consent.ts` | Consent per purpose and channel (section 17) |
| `worker/kernel/suppression.ts`, `unsubscribe.ts` | The suppression list, provider events, the unsubscribe link (section 19) |
| `worker/kernel/deletion.ts`, `do-not-contact.ts` | Contact deletion on request and the do-not-contact list (section 20) |
| `worker/kernel/approvals.ts` | The approval queue, who may decide, the card's payload and digest, performers (section 9) |
| `worker/kernel/media.ts` | The workspace's files in R2: uploads, imports, the list, limits, serving (section 25) |
| `worker/kernel/file-fields.ts` | File fields declared by plugins: values, tags, filters and the search (section 27) |
| `worker/kernel/mounts.ts` | The actions plugins put on files and contacts (section 27) |
| `worker/kernel/assets.ts` | The check of `APPROVALS.request` input |
| `worker/kernel/sends.ts` | The gate's send verb: approvable items, their approval, sending under them, delivery (section 21) |
| `worker/kernel/send-limits.ts` | Sending limits and link tracking (section 18) |
| `worker/kernel/engagement.ts` | Email engagement: tracked links, the click redirect, provider-reported deliveries, bounces and opens (section 30) |
| `worker/kernel/email-channel.ts`, `outbound.ts` | The email channel, the footer, the test channel (section 11) |
| `worker/kernel/senders.ts` | Sender identities per channel (section 23) |
| `worker/kernel/pages.ts` | The gate's publish verb and the business identity (section 14) |
| `worker/kernel/forms.ts` | The gate's receive verb (section 16) |
| `worker/kernel/public-site.ts` | The public router (section 15) |
| `worker/kernel/kinds.ts`, `things.ts`, `store.ts` | The store (docs/store.md) |
| `worker/kernel/events.ts` | Events, subscribers, the plugin log |
| `worker/kernel/workflows.ts` | `TicketWorkflow`, `PluginWorkflow`, `EventWorkflow`, plugin crons |
| `worker/kernel/cron.ts` | The kernel's work every minute |
| `worker/kernel/team.ts` | In-app notifications to workspace users |
| `worker/kernel/uninstall.ts` | Uninstalling a plugin (section 13) |
| `worker/kernel/time.ts` | Durations and cron matching |
| `worker/kernel/activity.ts` | Activity: one status record per piece of background work (section 24) |

Tests: `scripts/slim-core.test.ts` runs the whole core over MCP (plugins for templates, segments, campaigns and a page with a form, written in the test as an AI client would write them). Others: `scripts/kernel.test.ts`, `scripts/flow.test.ts`, `scripts/approval-outcomes.test.ts`, `scripts/email-channel.test.ts`, `scripts/public-site.test.ts`, `scripts/unsubscribe.test.ts`, `scripts/engagement.test.ts`, `scripts/contact-deletion.test.ts`, `scripts/contact-fields.test.ts`, `scripts/senders.test.ts`, and the plain Node unit tests (`*.unit.test.ts`).

## 1. Storage

One D1 database, binding `DB`. No `database_id` is committed; Wrangler finds the database by its name (docs/deploy.md section 4).

The kernel applies its own schema (`schema.ts`) the first time an isolate uses the database. Each migration runs in one D1 batch (one transaction) and the record in `_kernel_migrations` is `INSERT OR IGNORE`, so two isolates starting together do not conflict: the second one's batch fails on a table already there, rolls back, and finds the migration recorded. Migrations are append only. The earlier steps, 0001 to 0042, were folded into one, `0043_schema` (issue #294): a new database gets exactly the schema in `scripts/fixtures/kernel-schema.json`; a database that recorded every earlier step up to `0042` (every release from 0.11.0) has that schema already, so the kernel records `0043_schema` there without running it, and the earlier names are not taken as unknown. Later steps (`0044_file_fields`, issue #295; `0045_file_versions`, issue #297) run there as on any database. A database that recorded some of them but not `0042` is from before 0.11.0: `/api`, `/mcp` and the public routes answer a plain `503` ("This database is from before 0.11.0. Update to 0.12.0 first, or start a new database.") and nothing is written. Once `0043_schema` is recorded, the Worker cannot be rolled back to a release before this one: that release does not know `0043_schema` and refuses the database as newer (below). A database that holds a migration this code does not know (the Worker was rolled back, D1 was not) makes `/api`, `/mcp` and the public router answer a plain `503` before any handler runs, so nothing is written.

Plugin data stays in each plugin's own facet SQLite (docs/loader.md). Approval tickets live in the `ApprovalQueue` Durable Object. D1 holds the kernel's tables: users, sessions, login attempts, MCP tokens, the vault, contacts, the timeline, tags, contact field values, consent records, the suppression and do-not-contact lists, contact deletions, the plugin registry, events, workflow runs, the plugin log, notifications, the files' details and which files are public (the bytes are in R2, section 25), the store (`things`, `thing_links`), item approvals, their frozen audiences and sends, published pages, form counters, previews, sender identities, and the Owner's settings (business identity, email sender, sending limits).

## 2. Identity

Roles: `owner`, `marketer`, `staff`, the same strings as `ctx.actor.role` in the contract.

- **Sign-in** is a password with PBKDF2-SHA256, 100,000 iterations and a 16-byte salt. The algorithm and the count are stored per user, and a sign-in with older parameters rehashes the password. Passwords are 12 to 256 characters. 100,000 is the most the deployed Workers runtime is known to accept.
- **The first Owner** signs up with `SETUP_TOKEN`, a Worker secret, only while the workspace has no users. The Owner adds every other user; the kernel returns a one-time invite token (stored as a SHA-256, valid 72 hours) that the user exchanges for a password. An Owner can reissue it.
- A wrong password, an unknown email, an invited user without a password and a disabled user all get the same `401 auth.failed` and cost the same KDF work.
- **Sessions:** a random 256-bit token in the cookie `__Host-os_session`, `HttpOnly; Secure; SameSite=Strict`, 12 hours. The database stores its SHA-256 only.
- **Disable and enable** (Owner only): disabling ends the user's sessions, revokes their MCP tokens and clears a pending invite; the last active Owner cannot be disabled. Enabling brings back neither sessions nor tokens.
- **Login rate limit:** 5 failed attempts per email and 30 per client IP in 15 minutes, then `429 auth.rate_limited` with `Retry-After`, before any KDF runs. A success clears its rows.
- The cron deletes expired sessions and old login attempts, at most 1,000 rows of each a run.
- A role cannot be changed, and there is no password reset.

## 3. CSRF and access

**CSRF.** Every `/api` request that is not `GET` or `HEAD` must have `content-type: application/json` (`415`) and an `Origin` equal to the origin it was sent to (`403 csrf.origin`). One exception to the content type: `POST /api/files` (an upload, section 25) carries the file itself as `application/octet-stream`; its Origin is checked the same way. The session cookie is `SameSite=Strict`. The shell sends no CSRF token.

**Access.** Every route is declared with `route(method, path, access, handler)` in `api.ts`: `"public"` or a list of roles. The tests walk the route table, call every non-public route without a session (`401`) and every Owner-only route as a Marketer and as Staff (`403`). Any other path under `/api` is `404 route.unknown`. Errors are `{ "error": { "code", "message", "issues"? } }`, and every answer has `cache-control: no-store`.

| Route | Access | Notes |
|-------|--------|-------|
| `POST /api/setup`, `/api/login`, `/api/invites/accept` | public | |
| `POST /api/logout`, `GET /api/me` | any role | |
| `GET`, `POST /api/users`; `POST /api/users/:id/invite`, `/disable`, `/enable` | owner | |
| `GET /api/mcp/tokens`, `POST /api/mcp/tokens`, `POST /api/mcp/tokens/:id/revoke`, `POST /api/mcp/tokens/:id/approve-switch` | owner | docs/mcp.md section 2 |
| `GET /api/plugins`, `GET /api/plugins/:name/ui` | any role | each plugin's icon address; for an Owner only, the Plugins grid's badges: `updateWaiting` (a pending `kernel.upgrade` ticket) and `failing` (a `workflow.failed` or `approval.failed` log line in the last 24 hours), and the manifest's scopes with the `ui.json` (issue #270) |
| `GET /api/plugins/:name/icon` | any role | the installed bundle's `icon.svg` or `icon.png` as an image (`nosniff`, `content-security-policy: default-src 'none'; sandbox`), 404 without one (issue #270) |
| `POST /api/plugins/:name/actions/:action` | any role | the action's manifest `roles` may refuse it (`403 action.forbidden`) |
| `POST /api/plugins/:name/queries` | any role | a page's query actions in one request, each checked as on the action route; a command is refused for its item (issue #266, docs/shell.md section 4) |
| `GET /api/plugins/:name/views/:id` | any role | a View component's HTML, in a sandboxed frame (docs/store.md section 7) |
| `GET /api/plugins/:name/log` | owner | the plugin log (section 10) |
| `GET`, `POST`, `DELETE /api/plugins/:name/credentials[/:credential]` | owner | only names the manifest declares; never returns a secret |
| `POST /api/plugins/:name/uninstall`; `GET /api/kept-data`; `POST /api/kept-data/:name/delete` | owner | section 13 |
| `GET /api/contacts?text=&limit=`; `GET /api/contacts/:id` | any role | the list; one contact with its timeline and its plugin fields |
| `POST /api/contacts`; `POST /api/contacts/:id` | any role | add a contact (never changes one); correct one's name, email or phone |
| `GET`, `POST /api/contacts/:id/consent` | any role | section 17 |
| `POST /api/contacts/:id/delete`; `GET /api/contact-deletions` | owner | section 20 |
| `POST /api/do-not-contact/check`, `/remove`; `GET /api/do-not-contact/removals` | owner | section 20 |
| `GET /api/suppressions`; `DELETE /api/suppressions/:id` | owner | section 19 |
| `GET /api/settings/provider-events`; `POST`, `DELETE /api/settings/provider-events/:name/secret` | owner | section 19 |
| `GET /api/approvals`; `GET /api/approvals/:id`; `POST /api/approvals/:id/decision` | any role | section 9 |
| `GET /api/approvals/:id/content`, `/content/bare` | any role, who may read the ticket | the page a publish ticket would serve, in a sandboxed frame (docs/shell.md section 3) |
| `GET /api/approvals/:id/samples` | any role, who may read the ticket | a send approval's samples View for its item, in a sandboxed frame (section 21) |
| `GET /api/approvals/:id/icon` | any role, who may read the ticket | the icon of the bundle an install or upgrade ticket would install, served as `GET /api/plugins/:name/icon` (issue #270) |
| `POST /api/approvals/:id/withdraw` | owner, marketer | withdraws an active send approval; `409 approval.not_active` otherwise (section 21) |
| `GET /api/files/:id`, `/api/files/:id/info`; `POST /api/files` | any role; owner, marketer | the workspace's files (section 25) |
| `GET /api/settings/files`; `POST /api/settings/files` | any role; owner | file limits and use (section 25) |
| `GET /api/pages`; `POST /api/pages/unpublish` | any role; owner, marketer | live pages; take one down |
| `GET /api/kinds`; `GET /api/store/:kind[/:id]` | any role | docs/store.md |
| `POST /api/store/:kind[/:id]`, `/api/store/:kind/:id/delete` | owner, marketer | docs/store.md |
| `GET /api/store/:kind/:id/view` | any role | a kind's `detail.view` for one thing, for a frame (docs/store.md section 8) |
| `POST /api/kinds/:kind/cards` | any role | a kind's cards for up to 50 things, checked by the card sanitizer (docs/store.md section 10) |
| `GET /api/experiences`, `GET /api/plugins/:name/experiences/:id/frame`, `POST .../call`, `POST .../failed` | any role | experience frames: the list, a frame's document, one call from a frame, a frame the app gave up on (section 28) |
| `GET /api/settings/business`, `/email`, `/sending` | any role | |
| `GET /api/senders` | any role | the sender identities the user may use; an Owner gets all, with whom each is limited to (section 23) |
| `POST /api/senders` | owner, marketer | asks to add a sender identity: a `kernel.sender` ticket an Owner decides (section 23) |
| `POST /api/settings/business`, `/email`, `/sending` | owner | |
| `GET /api/notifications`; `POST /api/notifications/:id/read` | any role | the user's own |
| `GET /api/activity?item=`; `GET /api/activity/:id`; `GET /api/activity/summary` | any role | section 24; a waiting approval only for who may read it |

## 4. Vault

- AES-256-GCM. The key is the Worker secret `VAULT_KEY`, base64 of 32 random bytes. Without it every vault call throws; there is no plaintext fallback.
- A fresh 12-byte IV per write. The additional data binds the key version, the plugin name and the credential name, so a row copied elsewhere does not decrypt.
- The Owner connects only credentials the installed manifest declares. The API never returns a secret. A key with a control or hidden character is refused before it is stored, with a message that never quotes it.
- Only the HTTP gateway (`gateway.ts`) reads a secret, after all its checks, and sends it in the header and scheme the manifest names (docs/contract.md section 4). The gateway fetch, body read included, stops after 30 seconds.
- The same key, through HKDF with one label each, signs form tokens, unsubscribe links and the MCP approve state, and keys the address fingerprints of the suppression and do-not-contact lists. Rotating `VAULT_KEY` is not supported yet.

Generate a key with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` and set it with `wrangler secret put VAULT_KEY`.

## 5. Contacts and the timeline

`crm.ts` holds the rules; the `CRM` stub, the API and MCP call it.

- **Contacts.** Email is trimmed, lowercased and format-checked. A phone number is kept in E.164 form (`+` and 7 to 15 digits) when it is written with `+` or `00`, else as typed; a lookup by phone finds it in either form. Email and phone are each unique. `upsertContact` matches by email first, then phone; given fields replace stored ones and tags are added. An email and a phone that belong to two different contacts are refused.
- **Tags** are kept in an index, so a search by tag is fast.
- **Timeline.** Append only, except the deletion of a contact on request (section 20). `source` is set by the kernel (the plugin's name, or `core`), never from input. `kind` is a short dotted label, `data` a JSON object up to 16 KiB, `at` at most one day in the future. Newest first.
- **Adding from the app** never changes an existing contact: an email or phone a contact already has answers that contact, untouched.- Text a plugin or a person wrote comes back wrapped as untrusted text.

## 6. Contact search

`contact-search.ts` is one search over contacts for plugins (`CRM.searchContacts`, scope `crm.contacts.read`) and AI clients (`search_contacts`). Every condition given must hold: every tag; contact field values (`is` a value, `in` a list, or neither for "set"); a timeline entry of a kind, optionally from one source, within the last N days, or its absence. A plugin may match only its own contact fields, and timeline entries only with `crm.timeline.read`; an AI client may match any. It returns ids and a count, never the people: up to 1,000 ids by default and 10,000 at most, and the count up to 100,000, with `more` when more matched than the ids hold. A plugin then reads each contact it needs, or passes the ids to `GATE.send`.

## 7. Working assumptions

- One workspace per deployment.
- Any signed-in role may read contacts, add one and correct its name, email and phone, in the app and over MCP.
- Any signed-in role may run a plugin action unless the action's `roles` leave the role out.
- A plugin's thrown error is answered as `500 action.failed` with the plugin's text, wrapped where it reaches an AI client.

## 8. Not verified

- Anything on deployed Cloudflare beyond the post-deploy checks in docs/deploy.md section 6.
- Real multi-day waits: tests use seconds, or the test time scale (section 10).
- A real email send through Cloudflare Email Service (section 11).
- The schema bootstrap with two isolates starting at the same moment (simulated on node:sqlite only).

## 9. Approval queue

Tickets live in the `ApprovalQueue` Durable Object, one per workspace. Deciding is one conditional `UPDATE`, so a ticket is decided once.

- **What makes a ticket:** a gated stub call (`gate.send`, `gate.publish`, `http.write`), `APPROVALS.request`, a workspace user's `request_approval` over MCP, and the kernel's own install, upgrade and uninstall requests.
- **Expiry.** 30 days by default, or `expiresIn` for `APPROVALS.request` (at most 365 days). A ticket past its time cannot be decided.
- **A Workflow per ticket** (`TicketWorkflow`). It notifies the people who may decide, in the kernel's own words, waits for the decision until the ticket expires, expires it if nobody answered, ends a send approval whose ticket was not approved, and then calls the plugin's `approvalDecided` handler.
- **States:** `pending`, `approved`, `rejected`, `changes_requested`, `expired`, and `withdrawn` (the kernel closed it because its plugin was uninstalled or its contact deleted; a plugin sees it as `expired`).
- **Who decides.** Owners decide every ticket. Marketers also decide `gate.send` tickets: an item to send (a one-time email, a campaign or an automation). Installs, upgrades, uninstalls, adding a sender identity, `gate.publish` and `http.write` stay Owner only (a call to a partner is the one path that can spend money, and the kernel cannot tell a spend from a send). `APPROVALS.request` and `request_approval` may name a workspace user as approver, who may then decide it too. Who asked for a ticket or ran the action that queued it never matters for deciding. A ticket a user may not read is `404 approval.unknown`.
- **Who reads.** Besides those who may decide, the user who asked for a sign-off (`requestedBy`) and the user who ran the plugin action that queued a gated request (`runBy`) see it and how it ended ("Requested by you" in the inbox, `list_approvals` over MCP).
- **The card and its digest.** The kernel builds the card's payload from the stored request and computes a digest of it with the shell's own `src/shell/digest.ts`. Approve without a digest is `400 digest.required`; a digest that differs from the payload now is `409 approval.changed`. So an approval always matches what was shown. Payload kinds: `email_item`, `page_publish`, `http_send`, `request`, `plugin_install`, `plugin_upgrade`, `plugin_uninstall`, `sender_add`.
- **Gate cards show the real content.** An email card carries the whole email as it goes out (the plugin's HTML with the kernel's footer, the personal unsubscribe link shown as a stand-in), the text version with its footer, the purpose, the business the footer names, and for a send the recipient count, how many were left out for having no email address, and the first five recipients. A page card carries the whole document as it will be served, its form settings and the page it replaces. The app shows these documents in sandboxed frames (docs/shell.md section 3).
- **An approved action that fails.** Approving records the decision first; then the kernel performs the stored request. If that fails, the ticket stays `approved` with `result.value = { ok: false, error, reason }`, the card says "Approved, but it failed" with the kernel's reason, the plugin log gets an `approval.failed` line, and the approver, the Owners, the person who ran the action and the requester get one in-app notice (at most once per plugin every 10 minutes). Nothing retries it; asking again makes a new ticket. A partner answering 4xx or 5xx is a failed `http.write`; the partner's status, headers and body stay in the result as quoted data.
- **Assets.** An `asset` item of `APPROVALS.request` names a file of the workspace's store by id (section 25); the card shows it.

## 10. Plugin workflows and the plugin log

`WORKFLOWS.start(name, input, { key })` runs one of the manifest's workflows in a Cloudflare Workflow (`PluginWorkflow`). The steps come from the manifest, never from the call.

- `sleep` is `step.sleep`. `call` runs a command action with `origin: "workflow"` and the workflow input, checked against the action's `inputSchema`. A call is not retried after a failure, and a failing call ends the run.
- A run never pauses for an approval: a call that sends gets its own ticket, and the run goes on.
- Before every step the run checks that the plugin still holds `workflows.run` and still declares the workflow; an upgrade that removes either stops old runs.
- `key` makes the instance id a hash of plugin, workflow and key, so a second start with the same key returns the same run. `get` and `cancel` see only the plugin's own runs.
- **Test time scale.** `TEST_TIME_SCALE` divides every `sleep` (never below one second). It is read only when `SPIKE_ROUTES` is `"1"` and is set only by the test harness.
- **The plugin log** (`GET /api/plugins/:name/log`, Owner only; MCP `get_plugin_log`): one plain-English line per thing the kernel did about the plugin: workflow steps, cut event chains, refused stubs, failed approvals, pages published and taken down. Text a plugin wrote stays in the line's data, wrapped. Up to 200 lines a page, newest first, with a cursor; `?attention=1` returns only the lines that need attention. The cron prunes routine lines after 30 days and attention lines after 365.

## 11. The email channel

`outbound.ts` picks the channel an approved email goes through: Cloudflare Email Service when the deploy has the `send_email` binding (`EMAIL` standalone, `OS_EMAIL` embedded), the test channel when the harness turns FakeCore on, and nothing otherwise ("No email channel is connected yet, so nothing was sent."). Every channel is wrapped in the suppression check, so no caller can send past the list.

- **The sender** of an email is the one its approval froze (section 23): the email default, an Owner setting (Settings, Business, "Email sender": a from address, an optional name and reply-to), or another sender identity the item names. `GET /api/settings/email` also says whether the binding is there and which channel would carry an email now. The from address must be on a domain onboarded for Email Sending; Cloudflare checks that when it sends.
- **The footer.** The kernel adds the business name and address (Settings, Business) after the approved text and HTML. A marketing email also gets "You are getting this email because you agreed to hear from <business>. To stop, open <link>", the personal signed unsubscribe link (section 19), and the one-click headers `List-Unsubscribe` and `List-Unsubscribe-Post`. Without a working link (`PUBLIC_ORIGIN` not an `https:` origin, or no `VAULT_KEY`) the line asks the reader to reply instead and no header is sent. In the HTML the footer goes before the last `</body>`.
- **The HTML** goes out exactly as approved: styles, images and fonts from any address. The kernel changes nothing in it except, for marketing email, links to the business site (below) and, with link tracking on, its links (section 30).
- **Links to the business site.** In marketing email, every link to `PUBLIC_ORIGIN` gets one query parameter, `os_s=<send id>`, so a form post from a visitor who followed it says which send brought them (docs/public.md section 9). Links to any other address are left as written.
- **Errors.** Email Service errors are mapped to the kernel's own words by their `code`; the service's message never becomes a reason. A send that may have gone out is recorded as `unknown`, never sent again.
- **The test channel** records the email as the kernel would send it (footer and link added) in FakeCore and says it was sent. Locally, `wrangler dev` simulates the binding and sends nothing.

## 12. Events and cron

- **`EVENTS.emit`** checks the payload against the manifest's `payloadSchema` when there is one, stores the event (an object, at most 64 KiB as JSON) and starts one `EventWorkflow`, which delivers it to each installed plugin that subscribes and holds `events.subscribe`, the core event's read scope, and the emitter's `readScopes`. The scopes are checked again at delivery; a subscriber held back gets an `event.withheld` log line and the Owners one notice. Delivery to one subscriber is retried twice. At least once: a handler can see an event twice.
- **Core events:** `crm.contact.created`, `crm.contact.updated` (only when something changed), `crm.timeline.appended`, `crm.contact.deleted` (section 20), `email.clicked`, `email.delivered`, `email.bounced` and `email.opened` (section 30: to the plugin that sent the email with `gate.send` alone, and to any subscriber holding `crm.contacts.read`), and `form.sent`, which goes to every subscriber holding `forms.read` and `crm.contacts.read`, and to the plugin that published the page with `gate.publish` alone (issue #276, docs/public.md section 7). A core event's `own` scope in `scopes.json` is that exception: it lets a plugin receive the events it caused itself, and a plugin holding it is not told it is withheld. A failure to emit never fails the write.
- **While a plugin handles a `form.sent`** that matches the frozen trigger of an approved item, it may send that item to the contact of the post (section 21).
- **Event loops.** Every event carries its causation chain. The kernel never delivers an event to a plugin whose handler is already on the chain (no echo), stops a chain at 5 handler hops, and lets a plugin cause at most 60 events a minute inside chains and 1,000 core events a minute from writes outside any chain. A cut event is stored as `cut`, logged, and the Owners are told at most once per plugin every 10 minutes.
- **Per-call stubs.** Every call into a plugin (action, handler, cron, `approvalDecided`, workflow step) gets stubs minted for that call alone. A stub whose call has ended, or that is used more than 5 minutes after its call started, is refused and logged. The Dynamic Worker is loaded with an empty `env`, so no long-lived stub exists in the plugin's isolate.
- **Cron.** One Cron Trigger, every minute (`cron.ts`). It runs the plugin crons whose five-field UTC schedule matches, sends the next recipients of approved sends (section 21), deletes expired sessions, old login attempts, old plugin log lines, ended form counter windows and old sending counters, and fails plugin activity that reported nothing for a day (section 24).

## 13. Uninstall

An Owner asks (the plugin's own page in the app or MCP `request_uninstall`); the ask becomes a `kernel.uninstall` ticket only an Owner can approve. Approving it stops the plugin's actions, handlers, crons and workflow runs, fails its running activity, withdraws its pending tickets, takes its public pages down, withdraws its send approvals and cancels its emails not yet sent, removes its keys and removes it from the registry. Its log stays. Its database, its contact field values and its store things are kept for 30 days (or deleted at once if the ticket says so); a later install of the same name chooses to restore them or start clean. docs/loader.md has the details.

## 14. Published pages

`pages.ts` is the gate's publish verb. `GATE.publish` builds the whole document once (the plugin's HTML, its CSS in a `<style>` element, the title), freezes it in a `gate.publish` ticket, and after an Owner's yes stores it in `published_pages` as the live page at that path. A path belongs to the plugin that published it until it is taken down. `GATE.unpublish` takes a plugin's own page down at once; an Owner or a Marketer can take any page down (app and MCP). docs/public.md has the rest.

`pages.ts` also holds the business identity: the name and address every email's footer shows (Settings, Business; Owner only). An email whose ticket named another business than the one in Settings when it is sent is not sent.

## 15. The public router

`public-site.ts` serves only the published pages, the public images, the form endpoint, the unsubscribe link, tracked email links (section 30) and provider events, from the `PublicSite` entrypoint. It never serves `/api`, `/mcp` or the shell. docs/public.md section 8.

## 16. The form endpoint

`forms.ts` is the gate's receive verb: `POST /_os/f<path>` on a published page. docs/public.md section 7.

## 17. Consent

One row in `contact_consents` per thing that happened: consent given or withdrawn, for one contact, purpose (`marketing`) and channel (`email`, the only channel).

- **Express consent** comes from a public form's consent box (with the exact statement shown, kept with its SHA-256; never for a contact who asked to stop, since anyone can post a form with someone else's address) or from a workspace user recording what the person told them: in the app (Owner or Marketer) or through an MCP client acting for them (`save_contact`).
- **Withdrawal** comes from the unsubscribe link, a complaint (section 19), or a workspace user (any role).
- **The rule** (`consentFor`): the latest express consent given after the latest withdrawal counts; a withdrawal outweighs everything before it. After a withdrawal only an Owner records consent again. A contact whose current email address is on the do-not-contact list has no valid consent there, whatever the rows say.
- Plugins cannot write consent. A `gate.send` marketing email checks it for each recipient just before sending; a transactional one does not.
- The contact's page shows the consent and lets a user record a stop or, by role, the person's agreement.

## 18. Sending limits

Four Owner settings (Settings, Sending limits), each change kept with who made it:

- **Recipients per item** (`sendRecipients`, default 2,000): the most contacts one item's audience may resolve to when approval is asked.
- **Messages per day** (`dailyMessages`, default 1,000): emails sent per UTC day over every plugin. An approved email over it is not lost: it is `queued` and the cron sends it the next UTC day, unless its approval ended in between. An email the channel refuses gives its place back.
- **Track link clicks** (`trackClicks`, on by default; kept in the change record as 1 or 0): links in marketing email go through the kernel's click redirect (section 30). A marketing item asked while it is on says "links are tracked" on its card; turning it off stops tracking at once, for approvals already given too.
- **Waiting send requests per plugin** (`pendingPerPlugin`, default 50): a new `GATE.ask` over it is refused with the kernel's reason, and the Owners get one notice per plugin per UTC day.

`gate.publish` has its own fixed cap of 10 waiting tickets per plugin.

## 19. Unsubscribe, suppression and provider events

- **The unsubscribe link** is `<PUBLIC_ORIGIN>/_os/u/<token>`, signed, naming one contact, and it never expires. `GET` shows a page with an Unsubscribe button and changes nothing (mail scanners open links). `POST` withdraws the contact's marketing consent once; it is also the one-click `List-Unsubscribe-Post` target. A forged or unknown token gets exactly the same pages, and neither page shows anything about the contact.
- **The suppression list.** An address on it never gets what its entry forbids, whatever consent says: a hard bounce stops every email, transactional included; a complaint stops marketing email. Entries hold the normalized address and an HMAC of it; lookups go by the HMAC. The outbound channel checks the list on every send. The Owner sees the list and removes entries; a removal is recorded.
- **Provider events.** `POST /_os/p/generic` on the public router takes signed JSON events (a bounce or a complaint for an address), verified with a secret the Owner creates in Settings (kept in the vault, shown once). Only an event's type, channel, address and `messageId` are read; nothing in it becomes text the kernel shows. A complaint also withdraws the matching contact's consent. Cloudflare Email Service keeps its own suppression list and sends the kernel no events. An event's `type` is `hard_bounce` or `complaint` (the list), or `delivered`, `soft_bounce` or `opened`; with a `messageId` (1 to 300 characters, the provider's message id the kernel stored when it sent the email) a delivery, a bounce (hard or soft) or an open of that email becomes an engagement event (section 30). An event the kernel does not act on is counted as ignored.

## 20. Contact deletion on request

An Owner deletes a contact when the person asks (the contact's page, `POST /api/contacts/:id/delete`). The kernel:

1. lists a one-way fingerprint of the contact's email address on the do-not-contact list, so an import, a plugin or a form cannot make the address marketable again;
2. in one D1 batch deletes the contact, its timeline, consent records, contact field values and tags, removes it from every item's frozen audience, and replaces its id, email and phone in other kernel tables (other timeline entries, events, the plugin log, notifications, workflow outcomes) with a neutral marker;
3. withdraws every pending ticket that holds the contact's data and removes that data from every ticket, decided or not;
4. records the deletion with no personal detail (who, when, counts) and, for each plugin that could hold the contact's data, whether it confirmed;
5. emits `crm.contact.deleted` (`{ contactId, deletionId }`). A plugin confirms by handling it without an error; one that does not subscribe, or whose handler fails, is listed as not confirmed and gets an attention line in its log.

The name is not swept from free text, because a short name would match unrelated text. Only an Owner lifts an address from the do-not-contact list (`POST /api/do-not-contact/remove`), and every removal is recorded.

## 21. The gate: approvable items and sending under them

`sends.ts` is the gate's send verb (issue #244). The kernel does not know what a campaign is. What goes out is an item of a kind a plugin declared with `approval` (docs/contract.md section 3, docs/store.md section 9): a one-time email, a campaign or an automation. Approving the item is enough for everything it sends; the plugin renders each person's email. The plugin writes each email; opensignoff checks who it goes to and each person's consent, not the wording. An approval has no expiry: it stays active until it ends (below).

**`GATE.ask({ item })`**, or MCP `request_send_approval`

- Checked when asked: the item is of one of the plugin's approvable kinds; the business name and address are set; the sender (section 23): the identity its kind's sender field names, which the item's creator may use, or the default, which must be set when the channel needs one; the audience resolves to 1 to the recipient limit of contacts (contacts without an email address are left out and counted), with the plugin's own search rights; the pending cap. Anything wrong throws and nothing is queued.
- Frozen in `item_approvals` and `item_audience`: the item's digest (its name and data), the purpose, the sender, the business the footer names, and each recipient's id and address at that moment. An item with a trigger has no audience; its trigger is frozen instead (issue #276): `item_approvals.on_trigger`, `{ event: "form.sent", filter }` with the filter `"*"` or each path the item's filter field names together with the plugin that has the page live at the ask (a path with no live page, or a filter of another shape, is refused). The card shows it ("when someone sends the form on /spring-sale, published by plugin pages") and the card's digest covers it; the filter field is in the item, so changing it ends the approval.
- The card (`email_item`): the kind's card fields, the samples View (`GET /api/approvals/:id/samples`), the recipient count with the first names, the search if the audience is one, ids skipped because their contact no longer exists, the purpose, the sender and its Reply-To, and whether its links are tracked (section 30: a marketing item asked while link tracking was on; `item_approvals.track_clicks`). The samples View runs read-only (`callAction` with `readOnly`: the read stubs and `GATE.status` only). An Owner or a Marketer decides. Upgrade and rollback cards say how many send approvals stay active under the new code and how many end.
- After a yes: the approval is `active`; an earlier active approval of the same item becomes `replaced`; the files the item uses (section 25) become public. A no, an expiry or a withdrawn ticket ends it (`rejected`, `expired`, `withdrawn`).

**`GATE.send({ under, to, subject, html, text, purpose?, from? })`**

- Refused (it throws), each with its own reason: the item has no active approval (still pending, `changed` by a save, withdrawn); its digest no longer matches (the approval becomes `changed`); `purpose` is not the item's; `from` is given and is not the frozen sender; the frozen sender is no longer an identity as approved, or the item's creator may no longer use it; `to` is not in the frozen audience; for an automation, the call is not handling a `form.sent` posted after the approval, whose contact is `to` (the kernel reads the post from the call's causation chain), that matches the frozen trigger (a path it names, published by the plugin it was frozen with, or any path for `"*"`, with that page still live from that plugin: a page taken down stops matching), and that the plugin may receive (its own page, or it holds `forms.read` and `crm.contacts.read`); the plugin no longer holds `gate.send`; this item already went to this contact or is waiting to (an automation: for this post); a channel is connected and the business is the one approved. Once per contact is a partial unique index on `sends` (`sends_once`) over `queued`, `sending`, `sent` and `unknown`, per item, across approvals: a `skipped`, `failed` or `cancelled` email frees the contact for a later send.
- Otherwise one row in `sends` and delivery at once. The result is `sent`, `skipped` with the kernel's reason, `queued` (over the daily limit), `failed`, `unknown` or `cancelled`.
- **Delivery** (`deliverSends`, also run by the cron every minute): one email at a time, each claimed right before it is sent, at most 50 a run and for at most 50 seconds. Just before sending: the approval is still active, the plugin still holds `gate.send` and is installed, the item is unchanged, the business in Settings is still the one approved and the frozen sender still holds, or the email is `cancelled`; then the contact still exists and still has that address, the address is not suppressed, a marketing email has valid consent and no stop (section 17; an address on the do-not-contact list has none), a channel is connected, the daily limit has room, or it is `skipped` or waits. An email whose run stopped part-way is marked `unknown` and never sent again. Each sent email adds a `message.sent` entry to the contact's timeline; marketing email gets the footer, the unsubscribe link and the List-Unsubscribe headers, and with link tracking on its links become click redirects (section 30). The HTML and text are cleared once an email is settled.
- The footer is added after the plugin's HTML. A plugin's HTML could hide it in the HTML part (styles can hide anything after them); the text part and the List-Unsubscribe header still carry the unsubscribe link, and the card fields and the samples View show what the plugin says it will send; the plugin writes each email.
- A transactional item with a trigger sends to any address a visitor types into the form, with no consent needed; it is limited by the form limits (section 16), not by consent. Keep it to a short thank-you.

**`GATE.status(item)`**: the latest approval's `state`, `purpose`, `on`, `recipients`, `unsent` (approved for and not yet sent) and `sent`, or null.

**Ending an approval.** Saving or deleting the item ends its pending and active approvals (`changed`). An Owner or a Marketer withdraws an active one (Withdraw in the approval list, `POST /api/approvals/:id/withdraw`, MCP `withdraw_approval`): it becomes `withdrawn` and its queued emails are cancelled at once. Uninstalling the plugin withdraws all of its approvals and cancels its queued emails. So does an upgrade or rollback for the approvals of a kind it no longer declares, or no longer declares with approval, and for all of them when it no longer holds `gate.send` (`endUndeclaredApprovals`); delivery checks the same again. `get_approval` and the approval list show where an approval stands and how many emails went out under it.

## 22. Contact fields declared by plugins

A plugin lists the details it keeps on contacts in `manifest.contactFields` (docs/contract.md section 3); the Owner sees them at install. The kernel stores the values in `contact_field_values`, shows them on the contact under the plugin's name, and searches them (section 6). The plugin reads and writes only its own fields, through `CRM.getContactFields` and `CRM.setContactFields`. A page's keep rules write into them too (docs/public.md section 9).

- A value is read only while its plugin is installed, declares the field with the same type, and the value still fits.
- An upgrade or rollback deletes nothing: values that no longer fit are kept and not read, so rolling back brings them back. Writing the field again replaces a stale value.
- A fresh install, or a reinstall that starts clean, first deletes every value left under the name.
- Uninstalling keeps the values with the plugin's kept database; they are deleted with it and come back with a restore.
- Deleting a contact on request deletes its values.

## 23. Sender identities

`senders.ts` (issue #258). An identity is a channel and an address the business sends as. Only email exists now; an SMS number, a WhatsApp business number or a push app would be other channels, each with its own default, and the tables leave room for them (`sender_identities.channel`).

- **The default.** Each channel has one. For email it is the Owner's sender setting (section 11), open to everyone. Changing it in Settings stops sends under approvals that froze the old one (they need a new approval), as a changed business does.
- **Adding one is an Owner approval**, because it is who the business appears to be. An Owner or a Marketer asks (Settings, Business, "Other senders", or `POST /api/senders` with `{ address, name?, replyTo?, users? }`); that makes a `kernel.sender` ticket, and only an Owner approves it. The card (`sender_add`) shows the address, name, reply-to, whom it is limited to, the domain and how it was checked. An identity is never edited; there is no removal yet.
- **Verified.** For email, verified means the domain is one the channel can send from. Cloudflare Email Service's `send_email` binding has no call that lists those domains (`allowed_sender_addresses` is wrangler configuration, not readable at run time); it only refuses a send (`E_SENDER_NOT_VERIFIED`, `E_SENDER_DOMAIN_NOT_AVAILABLE`, `E_SENDER_DOMAIN_NOT_CONFIGURED`). So the domain is stored as the Owner declared it (`checked: "declared"`), and the add card and every send card say so. An email from a domain the channel cannot use is refused with that reason, and nothing is sent.
- **Limited to named users.** An identity may name the users who may use it, for example `sara@` only on items Sara creates. Any Owner or Marketer may change any item, and a plugin its own kinds' items, so the check is on both the item's creator and its last editor (`things.created_by`, `updated_by`): both must be named and still active (not disabled). An item a plugin made or last saved has no person there and may use only identities open to everyone. It is checked at the ask, at the approval, at each send and at delivery.
- **On a send approval.** A kind that registers send approval may name the field that holds the sender (`approval.sender`, docs/store.md section 9). At the ask the kernel reads it, checks that the identity exists for the channel and that the item's creator and last editor may use it, and freezes it (`item_approvals.sender`); with no field or no value, the channel's default. The card shows it, with its Reply-To. Every `GATE.send` under the item goes from it; an optional `from` must be the same address, or the send is refused. Delivery checks again that the identity is still as approved. A plugin can never send from an address that is not an identity.
- **Consent and unsubscribe** stay per business and per channel, never per identity: email consent does not cover SMS.
- `GET /api/senders` lists the identities the user may use (an Owner: all of them); the app's item form offers them for the sender field. MCP `list_senders` does the same for an AI client.

## 24. Activity

`activity.ts` (issue #261). Work that goes on after a tap has one status record that the app (`GET /api/activity`, the Activity screen, a store row) and MCP (`list_activity`, `get_activity`) read the same way. Each record has a state (`queued`, `running`, `waiting` for an approval, the daily limit or the plugin's next step, `done`, `failed`), progress (`done` of `total`), a short message, the store item it belongs to, who started it, and when it started, changed and ended.

Only what plugins report is stored (table `activity`). The rest is read where it already lives, and activity writes nothing there:

| Id | What | Read from |
|----|------|-----------|
| `plugin:<handle>` | Longer plugin work reported through `ACTIVITY` (docs/contract.md section 5) | `activity` |
| `send:<approval id>` | The emails under an approved item that covers a list of people (one with a trigger has no end and is left out): "n of m sent", "the rest tomorrow" while emails wait for the daily limit, done once every person still in its audience is settled (a deleted contact leaves it) or the approval ended; people are counted, not send rows | `item_approvals`, `sends` (read only) |
| `workflow:<instance id>` | A plugin workflow run: running, waiting for its next step, done, or failed with the step (and, for Owners only, the error or stop reason: it is the plugin log's) | `workflow_runs` |
| `approval:<ticket id>` | A ticket waiting for a decision, for the users who may read it (section 9), with the item for a send ask | the approval queue |

- **Listed:** what runs and what finished in the last 7 days, newest first, at most 100; `?item=` (once per thing, at most 100) keeps those store things' records, looked up by item. Any role reads it.
- **The running count** (the menu's badge) counts what is not finished, approvals left out (they have their own badge). `GET /api/activity/summary` is D1 only: the count, how many move (queued or running; the app polls only while one does) and the user's unread notices about ended work.
- **Telling.** When a plugin record ends, the person who started it gets an in-app notice (source `activity`), shown at the top of every page until dismissed; a failure nobody started goes to the Owners. Uninstall tells them too. Sends and workflows add no notice of their own here: failed approved actions already notify (section 9).
- **Limits and tidying.** A record's `item` must be a thing of one of the reporting plugin's own kinds. At most 50 running records per plugin and 1,000 started per plugin per UTC day, both checked in the one statement that inserts the record, so parallel starts cannot pass them; titles up to 120 characters, messages up to 200. The cron fails a record that reported nothing for 24 hours and deletes finished ones after 30 days. Uninstall fails the plugin's running records. Deleting a contact sweeps its id and email from titles and messages (section 20).

## 25. Files

`media.ts` (issue #262). The workspace has one file store: the bytes in R2 (binding `FILES`, one object per file under `files/<id>`), the details in D1 (`files`, `public_files`, `media_settings`). A file is an image (PNG, JPEG, GIF, WebP, AVIF, SVG), a PDF or a plain text file.

- **Type.** The kernel finds the type in the bytes (the magic numbers of PNG, JPEG, GIF, WebP, AVIF and PDF); SVG and plain text must be valid UTF-8 with the matching extension or declared type, and an SVG must hold an `<svg` element. Anything else is `415 file.type`. The name is made safe (letters, digits, `.`, `_`, `-`, at most 100 characters) and its extension follows the type.
- **Upload.** `POST /api/files?name=<name>`, Owner or Marketer, with the file itself as the body (`content-type: application/octet-stream`, the only state-changing request that is not JSON; the Origin check still applies, section 3). Over MCP, `upload_file` takes base64 (docs/mcp.md). A plugin form's `file` field uploads the chosen file first and gives the action the new id (docs/contract.md).
- **Import.** `MEDIA.import({ url, name? })` with scope `media.import`: the kernel fetches the URL through the gateway's checks (https, a host in the plugin's `http.allowedHosts`, no redirect, the call timeout), needs a `200`, reads at most the size limit, checks the type and stores a copy with its source. No credential is sent. The copy belongs to the workspace, not the plugin.
- **Read.** `MEDIA.list({ text?, type?, after?, limit? })` and `MEDIA.get(id)` with scope `media.read`: details (id, name, type, size, source, who or which plugin added it, when, whether it is public), a preview URL (`/api/files/<id>`, signed-in users only) and its public path. No bytes. Every plugin with `media.read` sees every file.
- **In a View (issue #278).** A View's sealed frame has an opaque origin, so the session cookie is not sent. When the kernel serves a View it finds each `/api/files/<id>` in the View's html that names a stored raster image (at most 200) and adds `?exp=<unix seconds>&sig=<HMAC-SHA-256>`, valid for 10 minutes. The HMAC covers the id and the expiry, under a key derived from `VAULT_KEY` (HKDF label `opensignoff-file-url-v1`), so there is no new secret. Only the View of a plugin that holds `media.read` is signed; any other plugin's View keeps the plain URL. The plugin's code gets only the plain URL, but its CSS in the frame (`style-src *`, `img-src *`) can leak a signed URL from the page: for up to 10 minutes, raster images only, by a plugin that was signed off and can already read every file through `media.read`. `GET /api/files/<id>` with a good signature serves a raster image inline without a session (with `nosniff` and the sandbox CSP); with a good signature on any other type it falls back to the session check. A request with `exp` or `sig` that is malformed, altered, for another file or expired is `403 file.signature`, with or without a session; with neither and no session it is `401`. `/api/files/<id>/info` never takes a signature.
- **Public, only through a sign-off.** When a page publish or a send approval is asked for, the kernel finds the files its text uses (`/_os/m/<id>`, at most 100) and freezes the list on the ticket; the card shows each one (a thumbnail for a raster image, else the name, with type and size). The yes makes exactly those files public (`public_files`), and they stay public: an email is read long after it is sent. The public router serves `/_os/m/<id>/v<n>/<name>` (docs/public.md section 11) from R2 only for a public version under its own name (section 25, Versions). Raster images are shown inline; SVG, PDF and text are downloads (`content-disposition: attachment`), always with `nosniff` and `content-security-policy: default-src 'none'; sandbox`, so an SVG never runs as active content.
- **Versions (issue #297).** A file has numbered versions (`file_versions`: each version's name, type, size, R2 key, who saved it and from which plugin; `files.version` is the current one). The first keeps the key `files/<id>`; each later one is `files/<id>/<uuid>`. Only an editor (section 29) makes a new version. A save always writes a new version and makes it current: the version number comes from one `INSERT ... SELECT MAX(version) + 1`, and the `files` row moves only forward, in the same batch, so two saves at once cannot take one number. Its R2 object is written first, under its own new key, and removed if the batch fails. Then the old version is removed if nothing pins it and it was never public (below), so a save of a file nothing uses is, in effect, in place: one version is left. Usage and the quota count every kept version.
  - **Pins.** An ask pins each file it uses to its current version: a page's document has every `/_os/m/<id>...` address of the file set to `/_os/m/<id>/v<n>/<name>` before the card shows it, and a send approval records `(id, version)` in `approval_files`; every email sent under it has its addresses set to the pinned version, whatever version the plugin wrote. The yes makes exactly those versions public (`public_files` holds `(file_id, version)`). A version saved after an ask is caught at the yes like a deleted file.
  - **Public addresses name the version**: `/_os/m/<id>/v<n>/<name>`, served only for a public version under that version's name. There is no address without a version, so a page published before this change must be published again.
  - **"Use the new version."** `GET /api/files/<id>/info` adds `uses.versions` (each version, which is current and public, its preview `/api/files/<id>?v=<n>`) and `uses.older`: live pages, item approvals and waiting page tickets that pin an older version. `POST /api/files/<id>/use-latest` (Owner or Marketer) asks for a new sign-off of each: a `gate.publish` ticket for each live page (the live document, re-pinned, in the page's plugin's name) and a new ask of each active item. Nothing changes until each is approved.
  - **Removing old versions.** A version that was ever public (an approved page or email used it) is kept: an email is read long after it is sent, so its address keeps answering until the file itself is deleted under the rules above. A version that is not current and was never public goes in one guarded `DELETE` (with section 25's race-free pattern): only while it is not public, no published page's document names `/_os/m/<id>/v<n>/` and no pending or active item approval pins it; a page waiting for sign-off is checked just before, from the approval queue (the newest 500 pending tickets). The public mark goes with it, and the R2 object only when the row went. The cron runs the sweep every minute (200 versions at most), and a save sweeps its own file at once.
- **Memory.** A Worker has 128 MB. A file with a stated length whose type shows in its first bytes (PNG, JPEG, GIF, WebP, AVIF, PDF) streams to R2 through a `FixedLengthStream` and is never held whole. Any other file (SVG and text, whose whole text is checked, or a body with no length) is read into one buffer of its length, or of the size limit, with no second copy. `upload_file` refuses base64 longer than the limit allows before decoding it, and decodes into one buffer. So 25 MiB is the most a file can be.
- **Limits, as settings.** 25 MiB a file and 5 GiB for the workspace by default; an Owner changes them (`POST /api/settings/files`: `maxFileBytes` from 1 KiB to 25 MiB, `quotaBytes` from 1 KiB to 1 TiB and at least `maxFileBytes`). Over the size is `413 file.too_large`, over the quota `413 files.quota`. The quota check and the write are not one transaction, so two uploads at once can pass it together.
- **The Media screen and deleting a file (issue #288).** `GET /api/files?text=&type=&after=&limit=` (any role, like `/api/files/<id>`) lists the files as `MEDIA.list` does; `GET /api/files/<id>/info` adds `uses`, where the file is used (`media-use.ts`): live pages whose document holds `/_os/m/<id>`, and things whose data holds the id (an image field, or an address in an html field) with the state of their send approval, each list at most 20. The kernel keeps no list of uses; it reads them from where the id is written. `POST /api/files/<id>/delete` (Owner or Marketer, the upload's roles) is refused with `409 file.in_use` while anything holds the file: a live page, a page waiting for sign-off whose ticket froze it, an item whose send approval is pending or active and whose data holds the id, or an installed plugin's theme that names it as its logo. The refusal counts every use, not the 20 shown. The D1 part is one guarded `DELETE` (the row goes only while no page, approval or theme holds it), so a use that starts after the check still stops it; the public mark goes with the row, and the bytes in R2 only when the row went. Pending page tickets are in the approval queue's Durable Object, so they are checked just before that statement (the newest 500 pending tickets). If a file on a card is gone at the yes anyway (deleted in the moment between), the publish or the approval fails with a notice naming it, and nothing is published or made active. Once the page is taken down or the approval ends (rejected, withdrawn, replaced, the item changed), the file can be deleted, even if emails already sent show it: its public address then answers 404. The app's `#/media` (docs/shell.md section 3g) shows the grid, upload, details and delete after a confirm step.
- **In the app.** The shell shows files at the plain `/api/files/<id>`: the shell is the app's own page on the kernel's origin, so the session cookie goes with it and the app's CSP (`img-src 'self'`) allows it. Signed addresses are only for sealed frames (above).
- **Plugin fields and actions (issue #295).** Plugins keep their own details on files and put actions on them (section 27); `GET /api/files` also matches the text of those details and takes `f.<plugin>.<field>=<value>` filters, `GET /api/files/<id>/info` adds `fields`, and deleting a file deletes its values.
- **Not built:** renaming a file, resizing images in the kernel, going back to an older version (an editor can save it again), storage by plugin, an MCP tool to delete a file; a pending install or upgrade whose theme names a logo does not hold it (the installed theme does).
- **Not verified:** R2 on deployed Cloudflare (locally Wrangler simulates the bucket); memory use of a 25 MiB upload on a deployed Worker (an MCP upload holds its base64 text and the decoded bytes at once, about 60 MB); a real browser loading a signed image inside a View's sealed frame (the tests fetch the signed URL without a cookie, not through a frame).
## 26. Themes and layouts from plugins

`appearance.ts` (issue #259). A plugin may declare a `theme` (design values) and a `layout` (the order and icons of the menu's plugin areas, the Home cards, how kinds' lists are shown); docs/contract.md section 3 has both, and `contract/v0/theme.ts` the one table the validator, the kernel and the app share.

- **One of each is active.** Table `appearance` holds which installed plugin fills the `theme` slot and which the `layout` slot, who set it and when. The values stay in the plugin's manifest (the D1 registry) and are read each time, so an approved upgrade's values apply at once. A first install of a plugin that declares one makes it the active one (an Owner approved the install); the Owner switches, or goes back to the app's own, with `POST /api/appearance { slot, plugin | null }` (Settings, Appearance). Uninstall empties the plugin's slots. A slot whose plugin is gone or no longer declares one counts as empty.
- **`GET /api/theme.css`** (public, so the sign-in page follows too): the active theme's `--os-*` variables for light and dark, on `:root:root:root` so they outweigh the app's own `:root` and `:root[data-mode]` rules whatever loads first, with the derived tints the app's rules use and an `@import` of the Google Fonts the theme names. Dark applies when the person chose dark (`data-mode="dark"` on the page's root, set by the app from this browser's storage), when they chose to follow the device and it is dark (`data-mode="system"`), or, when they chose nothing, by the theme's `mode`: always for `dark`, never for `light`, with the device for `system` (the default). Each block of this sheet sets `color-scheme` too, so the browser's own controls follow (issue #277); View frames get the variables without it. With no theme it holds a comment only. The kernel writes it from the values again after checking the theme once more (`themeProblems`), so only values of their type reach CSS. The app links it from `index.html`. It is `cache-control: public, max-age=60` (the same for everyone); Settings, Appearance asks for it again at once.
- **View frames.** `viewFrame` (a plugin's View, a kind's `detail.view` or `list.empty`, an approval's samples) puts a `<style>` with the same variables, the active theme's or the app's own, in the frame's head. Only custom properties: a View that does not use them looks as before. A sealed frame cannot read the browser's storage, so the app adds the person's choice in Settings, Appearance to the frame's address (`?mode=light`, `dark` or `system`; any other value is ignored) and the kernel puts it on the frame's root as `data-mode`, so a View follows it as the app does (issue #280). Without it a frame follows the theme's `mode` and the device. A page asked to be published (`/approvals/:id/content`) gets none: it shows the page as it will be served.
- **`GET /api/theme/sample?t=<base64url JSON>`** (any role): the install card's picture of a theme, its palette and a piece of the app in light and dark, which the kernel writes into a sealed frame (the View's CSP). The theme is checked against the manifest schema and `themeProblems` first; anything else answers "This theme cannot be shown."
- **`GET /api/appearance`** (any role): the active theme (plugin, name, logo id, its `mode` when set) and layout (plugin, name, its declaration), and the installed plugins that declare one.
- **Lists.** `GET /api/kinds` gives each kind's list view in force: the active layout's choice, else the kind's own, else a table; a board for a kind without a status field stays a table.
- **Fonts and the CSP.** A theme's Google Fonts load from `fonts.googleapis.com` (styles) and `fonts.gstatic.com` (fonts), which the app's Content-Security-Policy allows for those two only (`public/_headers`, `host-dispatch.ts`). Nothing else from a plugin reaches the app's own pages: no CSS, no script. **Privacy:** a theme that names Google Fonts makes every visitor's browser, on every page of the app and the sign-in page included, ask Google for them, which tells Google the visitor's address and that they use this app. The install card says the fonts come from Google Fonts; an Owner who does not want that declines the theme. Only weight 400 is asked for.
- **Readable whatever the theme says.** A font that draws symbols or blanks (Wingdings, Webdings, Symbol, Flow, Redacted, Libre Barcode) is refused. The sign-off card, its decision and Settings, Appearance keep the kernel's own fonts (`--kernel-font`, `--kernel-mono` in `shell.css`, which no theme sets), with normal letter-spacing and figures, so a theme cannot make what an Owner approves unreadable. Each derived tint is made fainter until the text set on it reaches AA; a theme's `warning` is checked for AA like its text colours, and an ink button's label (the background colour) on its fill as hovered (the text colour moved 14% toward the background, `inkHover`), and the text colours on its `canvas` (issue #277). A menu area or section may not be named after one of the app's own sections, in any case, and the kernel's own icons (Home, Approvals, Plugins, Settings) are not offered to plugins.
- **The logo** must be an existing image file of the workspace (PNG, JPEG, GIF, WebP or AVIF) when the install or upgrade is asked for (`manifest.theme /theme/logo` otherwise); the card shows it.

## 27. File fields and actions on the app's screens

`file-fields.ts` and `mounts.ts` (issue #295; docs/contract.md section 3, `media` and `contacts`). User data appears only inside the app's own screens, through the mounts the contract declares; these are the mounts on Media and on People.

- **File fields.** A plugin with `media.fields` lists up to 20 details it keeps on files in `manifest.media.fields`: `text` (`max`, default 200, at most 5000), `longtext` (up to 2000), `number` (`min`, `max`), `boolean`, `date`, `choice` (`options`) and `tags` (1 to 20 different tags of 1 to 40 characters, one line, no comma, no spaces at either end; the app types them separated by commas). The values are in `file_field_values` (one row per file, plugin and field, with the type it was written as; a tags value is its JSON list), and each tag also in `file_field_tags`, indexed by plugin, field and tag, so a tag filter and the search read tags, never the JSON. Triggers on `file_field_tags` and `contact_tags` keep how many files or contacts hold each tag (`file_tag_counts`, `contact_tag_counts`, through cascades too), so the filters read the top 50 tags from an index instead of counting tag rows on each load. Both tables refer to `files` with `ON DELETE CASCADE`: a file's values go with the file, and only when the guarded delete removed the row.
- **Only its own.** `MEDIA.getFileFields(fileId)` and `MEDIA.setFileFields(fileId, values)` read and write the calling plugin's fields, and nothing else; a name it does not declare is refused, and another plugin's field of the same name is another row. A write is checked by type and is all or nothing (null clears). A value is read only while the plugin holds `media.fields` and declares the field with the same type. A plugin's `MEDIA.list({ text })` matches names only; the app's list also matches the text of every plugin's details.
- **In the app.** `GET /api/files/<id>/info` gives each plugin's fields with their values under the plugin's name; `POST /api/files/<id>/fields` `{ plugin, values }` saves one plugin's fields (Owner or Marketer, the upload's roles; Staff sees them). `GET /api/mounts/media` lists the filters (each `choice` field's options, and the tags in use, at most 50) and the file actions.
- **Actions on files and contacts.** `manifest.media.actions` and `manifest.contacts.actions` name up to 4 of the plugin's actions each. The app shows them on a file's details and in its menu in the grid, and on a contact's page and in its row in People, marked as the plugin's and only for the roles the action allows. They run through `POST /api/plugins/<p>/actions/<a>` as the person who pressed them, with `{ fileId }` or `{ contactId }` and the action's `input`. The kernel checks the input (as for any action with `input`) and, for every caller, that `fileId` names a file that exists and `contactId` a contact that exists (`400`, path `/fileId` or `/contactId`). A preview reads no real table: there a `fileId` or an `image` input must be a file the preview imported (`MEDIA.import`, recorded in the preview's own store without bytes), a `contactId` a contact the preview's store made, and a `link` input a thing id the preview gave (`preview-<uuid>`). A real id is refused in a preview. `GET /api/mounts/contacts` lists the contact actions and the filters: the contact tags in use (at most 50) and each plugin's `choice` contact field. `GET /api/contacts` takes `tag=` and `f.<plugin>.<field>=<value>` (choice fields only; at most 10).
- **Lifecycle.** As for contact fields (section 22): an upgrade keeps values that no longer fit, unread; a fresh install deletes values left under the name; an uninstall keeps them with the kept data, and they are deleted with it. A new or changed file field needs consent again; actions on screens alone do not.
- **Not built:** file fields over MCP; a plugin's own views and panels on these screens are experience frames (section 28); filters on number or date fields.

## 28. Experience frames

Issue #296, `worker/kernel/experience.ts` (docs/contract.md section 6b, docs/shell.md section 3h).

- `GET /api/experiences` (any role): each installed plugin's experiences, `{ plugin, displayName, id, title, mount, kind? }`.
- `GET /api/plugins/:name/experiences/:id/frame` (any role): the frame document, built without running plugin code: the kernel's bootstrap and the bundle's `experiences/<id>.js`, both inline and named by their SHA-256 in the CSP (`sandbox allow-scripts`, no network; contract section 6b), with `Permissions-Policy`, `nosniff`, `no-store` and `no-referrer`. Code that could end its `<script>` is not served (`409 experience.script-break`).
- `POST /api/plugins/:name/experiences/:id/call` (any role): `{ op, args }` or `{ action, input }`, at most 16 KiB. The plugin's supervisor checks, in order: the experience exists; a read is one of the seven allowed ops and the plugin's read scopes grant it, and the person's role may read it (every role reads contacts, files and the store, as in the app); an action is in the experience's `actions` and its `roles` hold the person; then the person's budget for that experience (120 calls a minute, in the supervisor's memory). A read runs through the plugin's own read stubs, minted for that call alone, so it gets exactly what `worker.ts` would; an action runs as `callAction` from `ui` with the person as actor. Each call is written to the plugin log (`experience.call`, `experience.refused`); calls over the budget are refused (`429 experience.rate`) without a line each. MEDIA results have a raster image's `previewUrl` signed (section 25).
- `POST /api/plugins/:name/experiences/:id/failed` (any role): `{ reason: timeout | crash | unresponsive | navigated, message? }`, a line `experience.failed` in the plugin log (the message, the plugin's own error text, kept to 500 characters).
- **Verified in Chromium** (headless Edge, in the security review of PR #302): a busy loop in the frame runs in a separate process, so the app keeps working and the missed ping drops the frame; a navigation of the frame is caught by the second load; CSP `webrtc 'block'` is not supported, so the bootstrap's removal of WebRTC is the control. Also seen there: a `<link rel=preconnect>`, a `location` change or a `<meta http-equiv=refresh>` to an address resolves its name and may open a TCP connection although the CSP blocks the request. The kernel sends `X-DNS-Prefetch-Control: off` and the bootstrap removes such elements and stops `location` changes where it can (docs/contract.md section 6b); a lookup the browser starts before the bootstrap's observer runs, or through a path it does not cover, remains, so a frame can leak small amounts of what it reads through name lookups. The reviewer saw these bypasses in Edge: a preconnect link added through `innerHTML`, `setAttributeNS` or `setAttributeNode` still opens a TCP connection before the observer removes it, and a `location` change still resolves the name before the app catches the second load.
- **Not verified:** Safari and Firefox (untested); whether the bootstrap's observer runs before every lookup; signed images loading in the opaque-origin frame in a real browser.

## 29. Editors and contact merge

Issue #297 (docs/contract.md section 6b, docs/shell.md section 3h). An editor is an experience frame (section 28) with the mount `file.editor` (needs `media.write`) or `contact.editor` (needs `crm.contacts.write`): same CSP, channel, budget and server checks. The app opens it on one file or contact and passes that id to the kernel itself; the frame never names what it writes. Each write and each refusal is a line in the plugin log (`experience.call` or `experience.refused`). Editors never publish or send, and a preview has none (experiences exist only for installed plugins, and `media.write` has no stub).

- `POST /api/plugins/:name/experiences/:id/files/:fileId`: a file editor's save, the bytes as the body (`application/octet-stream`; the Origin check applies, section 3). The supervisor checks the experience is a `file.editor` of the plugin, the plugin holds `media.write`, the person is an Owner or a Marketer, and the call budget. The bytes are checked like an upload (section 25: the type from the bytes, the size limit and the quota) and must be of the file's sort (a raster image stays a raster image, any other type stays the same). The save is a new version (section 25, Versions), then the old version is swept if nothing pins it.
- `POST /api/plugins/:name/experiences/:id/call` with `{ write: "CRM.updateContact", target, input }`: a contact editor's change of `name`, `email` or `phone`, saved as the signed-in person (any role, as in the app's own form), through the same path as the app's form (`contact-save.ts`: the format checks, the stop guard, `crm.contact.updated`), with a timeline entry "in the editor of plugin <name>".
- `POST /api/contacts/:id/merge` (Owner or Marketer): `{ other, plugin?, experience? }`. The app calls it after its own dialog, where the person sees both contacts and confirms; a plugin only asks, through `mergeContacts` on the channel, and cannot call the route. With `plugin`, the experience must be an installed `contact.editor` of a plugin holding `crm.contacts.write`, or `403 experience.write`. One D1 batch (`contact-merge.ts`) moves the other contact's timeline, past sends, its own contact field values where the kept contact has none, and its tags (at most 40); drops its places in approved audiences and cancels its queued emails (each was approved for its own address and consent); moves its withdrawals of consent with their dates, never consent, and when the kept contact had no email and takes the other's withdrawn one adds a withdrawal on the kept contact dated at the merge, so the stopped address is never reopened (an agreement the kept contact gave for its own address stands); fills the kept contact's empty name, email, phone and notes; and deletes the other. A timeline entry `contact.merged` records who confirmed, the asking plugin and what was merged, and `crm.contact.updated` is emitted.
- **Not built:** undoing a merge; merging from MCP; an editor for things.
- **The bytes for an editor.** The kernel sends no CORS header (docs/embed.md section 5.3), so a frame cannot read an image's pixels from a signed address. `opensignoff.readFile()` asks the app, which reads `GET /api/files/<id>` on its own origin with the session and passes the bytes over the channel, only to a `file.editor` and only for the file the tab is on.
- **Theme logos.** An installed theme's logo, or one in an install or upgrade waiting for sign-off, cannot get a new version (`409 file.in_use`): the app shows a logo at its current version, and the logo changes only with a new sign-off of the theme.
- **File addresses the kernel would not see.** A page ask, an item ask and a send under an approval are refused when a file address is written with HTML character references or as a relative path (`hiddenFileRefProblem` in `media.ts`), since such an address would load unpinned and off the card.
- **Not verified:** a real browser drawing the bytes from `readFile` on a canvas in the frame and saving them (the tests send the bytes to the route and the channel directly).

## 30. Email engagement

Issue #309, `worker/kernel/engagement.ts`. An automation that sends again when someone did not engage needs to know who engaged. Two signals: clicks, which the kernel records itself, and what a connected email provider reports.

**Tracked links.**

- **When.** A marketing email's links are tracked when its item was asked while the Owner's setting "Track link clicks" was on (section 18; on by default), and the setting is still on when the email goes. The card says "Links are tracked" (or why not), and its digest covers it. Turning the setting off stops tracking at once, for approvals already given too; turning it on does not change an approval asked while it was off. Transactional email is never tracked. Tracking also needs a working `PUBLIC_ORIGIN` and `VAULT_KEY`; without them links go as written.
- **What is rewritten.** Just before the email goes, after the `os_s` marker (section 11), each `<a href>` in the HTML that is an `http:` or `https:` address, and each such address in the text, becomes `<PUBLIC_ORIGIN>/_os/c/<token>`. The text part keeps a readable address: the short redirect. The same address has one redirect in both parts; at most 50 links an email are tracked, and the rest go as written. Never rewritten: the kernel's unsubscribe link and the `List-Unsubscribe` headers (the channel adds them after this), any other link to the kernel's `/_os/` paths, any link whose address mentions "unsubscribe", and `mailto:`, `tel:`, anchors, relative links and everything else. Character references in an `href` (`&amp;`) are read as a browser reads them.
- **The token** is `<send id>.<link index>.<last UTC day>.<signature>`, about 55 characters, signed with HMAC-SHA-256 (cut to 128 bits) under a key derived from `VAULT_KEY` with its own label (`opensignoff-click-v1`). It never holds the address: the targets are kept in `send_links` (send, index, the address as sent) before the email is handed to the channel. So the redirect goes only to a link that was sent, and cannot be used as an open redirect.
- **A click.** `GET /_os/c/<token>` on the public router: the raw path is checked, then the token's shape and signature and its last day (no I/O), then one D1 read of the link. A forged, edited or expired token, or one naming a link that was never sent (or deleted since), gets the router's plain `404`. Otherwise `302` to the link as sent, with `Referrer-Policy: no-referrer`, `Cache-Control: no-store` and no cookie. `HEAD` redirects and records nothing.
- **Recorded.** The link's click count and first and last click, written at most once every 10 seconds per link (more clicks still redirect, unwritten). The first click on a link of an email emits `email.clicked`; the first click on any link of the email also adds an `email.clicked` entry to the contact's timeline. So one email causes at most one event per link however often it is clicked, and the work an attacker with a real token can cause is one D1 read per request and one write per link every 10 seconds. Requests themselves are not counted or refused: a reader's link always works.
- **Mail scanners.** Some mail systems open every link of an incoming email to check it, which counts as a click. Nothing in a click is a reason to send more without the approval the item already has.
- **How long.** A tracked link works for 400 days after the email is sent; then it is `404` and the cron deletes its target and counts. Deleting a contact on request deletes the links of its emails at once (section 20).

**Provider events.** A signed provider event (section 19) of type `delivered`, `soft_bounce`, `hard_bounce` or `opened` that names a `messageId` becomes `email.delivered`, `email.bounced` (`bounce: "hard"` or `"soft"`) or `email.opened` for the email the kernel sent with that provider message id (`sends.provider_ref`) to that address; each once per email (`send_engagement`), so a provider retry or a replayed request emits nothing more. Without a `messageId`, or naming another address, it emits nothing (a hard bounce still puts the address on the suppression list). The kernel has no open pixel of its own. Cloudflare Email Service, the kernel's own channel, sends no events, so these come only from a provider connected through `/_os/p/generic`.

**"Opened" is unreliable.** Mail apps load images ahead of time, through a proxy, so an email nobody read can be reported opened; others never load images, so one that was read is not. Branch on "clicked"; treat "opened" as a hint. A flow's card (issue #307) states which signal each branch uses.

**The events** are core events caused by the plugin that sent the email: it receives them with `gate.send` alone (the `own` scope, as `form.sent` has `gate.publish`); any other subscriber needs `crm.contacts.read`. The payload is `{ contactId, item, step, sendId, approvalId }` (a click adds `link: { index, url }`, the url without its query or fragment, so a token the plugin put in one person's link does not reach other subscribers; a bounce adds `bounce`); `step` is null until flows have steps (issue #307). They count in the sending plugin's budget of 1,000 core events a minute (section 12); a burst over it (a scanner opening every link of a large campaign) is cut and the Owners are told, while the clicks themselves are still recorded. Issue #308 makes them triggers, issue #307 branch conditions.

- **Verified locally** (`scripts/engagement.test.ts`, `scripts/engagement.unit.test.ts`): the rewriting and what is left alone, the card, the redirect and its headers, forged, edited, expired and unknown tokens, one event per link, the setting off before and after an approval, transactional email, deletion and expiry, the provider mapping and its refusals, and delivery to the sending plugin alone.
- **Not verified:** a real email client following a redirect on a deployed business site; a real provider's events (none is connected).
