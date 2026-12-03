# Kernel core (issue #4)

Pillars 1 to 3 at minimum depth, behind the kernel API (`/api`) and the stubs of contract v0. Local only; nothing was deployed. Sections 1 to 8 are part 1 (identity, vault, business graph). Sections 9 to 13 are part 2 (approval queue waits, approvals API, notify, events, workflows, cron).

| File | What it is |
|------|------------|
| `worker/kernel/schema.ts` | The D1 schema as ordered, append-only migrations. The kernel applies them itself. |
| `worker/kernel/identity.ts` | Users, roles, passwords, sessions, invites |
| `worker/kernel/api.ts` | The `/api` routes, the route table with each route's access rule, the CSRF check |
| `worker/kernel/vault.ts` | Encrypted credentials |
| `worker/kernel/crm.ts` | Contacts, deals, timeline |
| `worker/kernel/registry.ts` | The list of installed plugins (a D1 read copy of the supervisors) |
| `worker/kernel/approvals.ts` | The approval queue, who may decide, the shell's view and its digest, performers |
| `worker/kernel/assets.ts` | Approval assets and the check of `APPROVALS.request` input |
| `worker/kernel/workflows.ts` | `TicketWorkflow`, `PluginWorkflow`, `EventWorkflow`, cron |
| `worker/kernel/events.ts` | Storing events and finding subscribers |
| `worker/kernel/notify.ts` | The outbound channel interface and contact messages |
| `worker/kernel/team.ts` | In-app notifications to workspace users |
| `worker/kernel/time.ts` | Durations and cron matching |

Tests: `scripts/kernel.test.ts` and `scripts/flow.test.ts` (Worker), `scripts/vault.unit.test.ts`, `scripts/gateway.unit.test.ts` and `scripts/time.unit.test.ts` (plain Node). `scripts/fake-d1.ts` is a node:sqlite stand-in for D1 used only by the unit test.

## 1. Storage

One D1 database, binding `DB`. No `database_id` is committed; Wrangler finds the database by its name, `opensignoff` (docs/deploy.md section 4).

The kernel applies its own schema (`schema.ts`) the first time an isolate uses the database, instead of `wrangler d1 migrations apply`. Reasons: the tests start the Worker with `persist: false`, so every run starts empty, and one source of schema should serve tests and production. Statements are `IF NOT EXISTS` where SQLite allows it, each migration runs in one D1 batch (one transaction), and the record in `_kernel_migrations` is `INSERT OR IGNORE`, so two isolates starting together do not conflict. `ALTER TABLE ... ADD COLUMN` has no `IF NOT EXISTS` (migration `0008`, issue #21): if two isolates race on it, the loser's batch fails and rolls back, and `migrate()` then finds the migration recorded and carries on; a failure with nothing recorded is still an error. Migrations are append only, so an existing database is upgraded by the next ones in place; `scripts/identity.unit.test.ts` upgrades a database made by `0001` to `0007`.

Plugin data stays in each plugin's own facet SQLite (docs/loader.md). D1 holds only kernel data: `users`, `sessions`, `vault`, `companies`, `contacts`, `deals`, `timeline`, `plugins`, and from part 2 `notifications`, `events`, `workflow_runs`, `assets`, from issue #27 `previews` (the per-user preview cap, docs/mcp.md section 4), and from issue #21 `login_attempts` (the login rate limit). Approval tickets stay in the `ApprovalQueue` Durable Object (docs/loader.md).

## 2. Identity

Roles: `owner`, `marketer`, `staff` (the same strings as `ctx.actor.role` in the contract).

**Login method: password with PBKDF2-SHA256.** It needs no outside service (magic links need an email sender), it uses only the Web Crypto API, and passkeys need a browser ceremony and a library the shell does not have. The first Owner signs up with `SETUP_TOKEN`, a Worker secret, and only while the workspace has no users; the check and the insert are one SQL statement. Without the secret, setup answers `503`. The Owner adds every other user; the kernel returns a one-time invite token (stored as a SHA-256 hash, valid 72 hours) that the user exchanges for a password. The token is looked up before the KDF runs, so a made-up token costs no PBKDF2 work. If an invite expires, the Owner reissues it (`POST /api/users/:id/invite`).

- PBKDF2 iterations: 100,000, salt 16 random bytes. The algorithm (`pw_algorithm`, today `pbkdf2-sha256`) and the iteration count are stored per user, so either can be changed later. **Rehash on sign-in (issue #21):** after a correct password, if the stored algorithm or count differs from the current one, the kernel hashes the password again with the current parameters and a fresh salt (only if the stored hash is still the one it checked). So raising `PBKDF2_ITERATIONS` upgrades each user at their next sign-in. Rows from before the column existed are marked `pbkdf2-sha256` by migration `0008`; an algorithm the kernel does not know is refused like a wrong password and logged. 100,000 is the most the deployed Workers runtime is known to accept for PBKDF2 (the local runtime accepted 600,000 in a probe). OWASP's current figure for PBKDF2-SHA256 is 600,000, so this is below it. A stronger KDF (scrypt or Argon2 in WebAssembly) would need a new dependency; not done here.
- Passwords: 12 to 256 characters. No other rule.
- A wrong password, an unknown email, an invited user who has not set a password and a disabled user all give the same `401 auth.failed`, and all run the KDF once with the current parameters (the unknown-email path uses a dummy hash). A wrong password on a hash with fewer iterations than today's runs a second, top-up hash for the difference, so it takes as long as an unknown email. One gap remains: a hash stored with more iterations than today's (if the count were ever lowered) is slower to check than the dummy, until that user signs in.
- Sessions: a random 256-bit token in the cookie `__Host-os_session` with `Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200` (12 hours). The database stores its SHA-256 only. Logout deletes the row. **Purge (issue #21):** the Worker's scheduled handler (every minute, the same Cron Trigger as plugin crons) deletes expired sessions and login attempts older than the rate-limit window (`purgeExpired`), at most 1000 rows of each table per run (a working assumption, `PURGE_BATCH`), so one run stays short and a backlog clears over the next runs. An expired session was already refused before this; the purge only keeps the table small.
- **Disable a user (issue #21):** `POST /api/users/:id/disable`, Owner only. In one conditional SQL statement the kernel sets `disabled_at` and `disabled_by` and clears any pending invite, but only if the user is not already disabled and, for an active Owner, another active Owner remains (an Owner who never set a password does not count). Then it deletes every session of the user and revokes every MCP token of theirs. Independently, `sessionUser`, `mcpTokenUser` and `checkLogin` refuse a disabled user, so a session or token made in a race with the disable does not work either (and `createSession` and `createMcpToken` refuse to insert for a disabled user). A disabled user's invite cannot be accepted or reissued, and no new MCP token can be made for them. Refusals: `409 user.self` (an Owner disabling themself), `409 user.last_owner`, `409 user.disabled` (already), `404 user.unknown`. The answer is `{ user, sessionsEnded, tokensRevoked }`. `User` gains `disabled: boolean`; `active` now means "has a password and is not disabled", so approver lists, team notifications and token creation skip disabled users. A role cannot be changed.
- **Enable a user (issue #36):** `POST /api/users/:id/enable`, Owner only, undoes a disable. One conditional statement clears `disabled_at` and `disabled_by`, only if the user is disabled. Nothing else comes back: sessions stay deleted, MCP tokens stay revoked (`createSession` and `createMcpToken` insert only for a user who is not disabled, in the same statement, so a sign-in or token create racing a disable is refused and leaves no row that Enable could revive) and a pending invite cleared at disable stays cleared. A user who had a password signs in again with it and new tokens are made for them. Working assumption: a user disabled before they accepted their invite has no password, so after Enable they are "invited" again and the Owner uses **New invite code** (`POST /api/users/:id/invite`, which works again because the user is no longer disabled); the old invite code does not revive. Working assumption: enabling a user who is not disabled is `409 user.not_disabled`, not a no-op, so a stale Team page tells the Owner. Also `404 user.unknown`. The answer is `{ user }`. An Owner cannot enable themself in practice, since a disabled Owner cannot sign in; another Owner does it.
- **Login rate limit (issue #21):** before the user lookup and the KDF, the kernel records the attempt under two keys, the submitted email (normalized) and the client IP from `cf-connecting-ip`, each stored as a SHA-256 in `login_attempts`. The insert is conditional on the key having fewer than its limit of rows in the last 15 minutes, in one statement, so parallel guesses cannot all slip past. Over the limit the answer is `429 auth.rate_limited` with `Retry-After` (seconds until the oldest counted attempt leaves the window), and no KDF runs. A successful sign-in deletes the email's rows and its own IP row, so only failures count. A refused attempt is not recorded under either key: the email key is checked first, so retries against an already blocked email never reach the IP row, and if the IP is the one over its limit the email row just written is removed. That row exists briefly before it is deleted (a few statements apart), so a parallel legitimate request for the same email that is already at its 5th attempt can be refused in that window; it gives an attacker no extra guesses, because the refusal returns before any hashing. Limits: **5 per email and 30 per IP in 15 minutes** (working assumptions, the owner has not chosen them). The email key is used whether or not the email has an account, so a `429` does not reveal which emails exist. On Cloudflare the edge sets `cf-connecting-ip` and a client cannot choose it; without the header (some local setups) only the email limit applies. Trade-off: anyone who knows an email can keep that person's sign-in blocked by failing 5 times every 15 minutes, which includes the only Owner; a session already signed in is not affected. A request that was already authenticated when a disable lands (for example an MCP tool call in flight) runs to completion; the next request is refused. Setup and accepting an invite are not rate limited: both need a long random token.

## 3. CSRF and access

**CSRF.** Every `/api` request that is not `GET` or `HEAD` must have `content-type: application/json` (`415 request.content_type`) and an `Origin` header equal to the origin it was sent to (`403 csrf.origin`). A cross-site form cannot send JSON and a cross-site script cannot set `Origin`. The cookie is also `SameSite=Strict`. Login and setup are checked the same way. The shell (PR #16) sends no CSRF token, so the kernel does not ask for one.

**Access.** Every route is declared with `route(method, path, access, handler)` in `api.ts`, so a route cannot exist without an access rule. `access` is `"public"` or a list of roles. `API_ROUTES` is the table; `GET /test/api-routes` serves it and Hono's own list of registered routes to the tests. They check the two lists match (a route added outside `route()` fails), call every non-public route without a session (`401 auth.required`), call every Owner-only route (pinned by name) as a marketer and as staff (`403 auth.forbidden`), and send POST, PUT, PATCH and DELETE to every path with a foreign Origin, no Origin and a form body. Any other path under `/api` is `404 route.unknown`.

| Route | Access | Notes |
|-------|--------|-------|
| `POST /api/setup` | public | `{ token, email, name, password }`; first Owner only |
| `POST /api/login` | public | `{ email, password }`; sets the session cookie |
| `POST /api/invites/accept` | public | `{ token, password }`; sets the session cookie |
| `POST /api/logout` | any role | |
| `GET /api/me` | any role | `{ user }` |
| `GET /api/users` | owner | |
| `POST /api/users` | owner | `{ email, name, role }`; returns `inviteToken` once |
| `POST /api/users/:id/invite` | owner | a new invite token for a user who never set a password (for example after the invite expired); the old token stops working |
| `POST /api/users/:id/disable` | owner | disables the user, ends their sessions, revokes their MCP tokens (section 2, issue #21) |
| `POST /api/users/:id/enable` | owner | undoes a disable; sessions and tokens stay ended (section 2, issue #36) |
| `GET /api/plugins` | any role | docs/shell.md section 4 |
| `GET /api/plugins/:name/ui` | any role | docs/shell.md section 4 |
| `POST /api/plugins/:name/actions/:action` | any role | docs/shell.md section 4; `ctx.origin` is `ui`, `ctx.actor` comes from the session only |
| `GET /api/plugins/:name/credentials` | owner | declared keys and whether each is connected; never the secret |
| `POST /api/plugins/:name/credentials/:credential` | owner | `{ secret }`; only names the manifest declares |
| `DELETE /api/plugins/:name/credentials/:credential` | owner | |
| `GET /api/contacts?text=&limit=` | any role | |
| `GET /api/contacts/:id` | any role | `{ contact, history, deals }` |

Errors use the shell's shape: `{ "error": { "code", "message", "issues"? } }`. Every `/api` answer has `cache-control: no-store`.

Part 2 adds:

| Route | Access | Notes |
|-------|--------|-------|
| `GET /api/approvals?state=&plugin=` | any role | Owners see every ticket; others only tickets naming them as approver. Newest first. |
| `POST /api/approvals/:id/decision` | any role | `{ decision, comment?, shownDigest? }`; section 9 |
| `GET /api/assets/:id` | any role | the file, with `x-content-type-options: nosniff` and `content-security-policy: default-src 'none'; sandbox` |
| `POST /api/assets` | owner, marketer | `{ contentType, data }` (base64, at most 1 MiB) |
| `GET /api/notifications?unread=1` | any role | the user's own |
| `GET /api/plugins/:name/log` | owner | what the kernel did about the plugin in plain English: cut event chains and every workflow step (section 10) |
| `POST /api/notifications/:id/read` | any role | the user's own only |

Issue #7 adds the MCP token routes (docs/mcp.md section 2). `GET /api/approvals` now gets its rows from `visibleApprovals` in `approvals.ts`, which the MCP `list_approvals` tool shares; the rule is unchanged.

Issue #27: a sign-off a workspace user asked for (MCP `request_approval`) records that user in the ticket's `requested_by` column, written by the kernel from the token's user. `GET /api/approvals` returns it as `requestedBy` (section 9), and the requester can never approve that ticket, even as an Owner: `POST /api/approvals/:id/decision` answers `403 approval.own_request`, and `ApprovalQueue.decide` refuses it too, for any other caller. The requester may still reject it, which withdraws the request. Tickets stored before this change kept the requester only inside the request. The queue copies it into the column on every start (`backfillRequesters`), so the queue's guard covers them too. A test checks that this call is in the constructor: it stores a legacy row, restarts the queue object (`ApprovalQueue.restartForTest`, reached only from the test routes) and expects the column filled, without calling `backfillRequesters` itself.

The same applies to a sign-off a plugin action asks for (`APPROVALS.request`). When a person runs the action, through the UI or MCP, the supervisor hands the action stubs that carry that user's id (`StubProps.actor`), and the ticket records them as requester. Whoever ran the action cannot approve the sign-off it created, even when it names them as approver. Workflows, events, crons and previews have no actor, so their tickets name no requester.

| Route | Access | Notes |
|-------|--------|-------|
| `GET /api/mcp/tokens` | owner | every token, without secrets |
| `POST /api/mcp/tokens` | owner | `{ userId, label }`; returns `token` once |
| `POST /api/mcp/tokens/:id/revoke` | owner | |

## 4. Vault

- AES-256-GCM. The key is the Worker secret `VAULT_KEY`, base64 of 32 random bytes. With no key or a key of another size, every vault call throws: nothing is stored, nothing is sent, and there is no plaintext fallback.
- A fresh 12-byte IV for every write. The GCM additional data is `opensignoff-vault-v<key_version>`, the plugin name and the credential name, so a row copied to another plugin or name does not decrypt. The version label is the row's own `key_version`, so rows written under an older label still decrypt when the label changes for a rotation.
- The Owner connects only credentials the installed manifest declares. The API never returns a secret.
- Only the HTTP gateway reads a secret (`gateway.ts`), after all its checks, and sends it as `Authorization: Bearer <secret>` (owner decision on PR #13). The supervisor's old `_os_credentials` table is gone.
- Rotating `VAULT_KEY` is not supported yet: the rows carry `key_version` and the additional data uses it, but there is no re-encryption step.

Generate a key with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` and set it with `wrangler secret put VAULT_KEY`. Neither secret has a value in the repo; `wrangler.jsonc` lists both under `secrets.required`, and `scripts/harness.ts` passes test values.

## 5. Business graph

`crm.ts` holds the rules; the CRM stub and the API call it.

- **Contacts.** Email is trimmed, lowercased and format-checked. Phone loses spaces, dots, dashes and brackets and must be 7 to 15 digits with an optional leading `+`. Email and phone are each unique. `upsertContact` matches by email first, then phone (contract `ContactInput`); given fields replace stored ones and tags are added. An email and a phone that belong to two different contacts are refused. Unknown fields are refused. When two writers create the same new contact at once, the loser's insert hits the unique index and the upsert runs once more, which updates the winner's row.
- **Timeline.** Append only: the kernel has no update or delete for it. `source` is the plugin name from the stub's props (set by the kernel), never from the input. `kind` is a short dotted label. `data` is a JSON object up to 16 KiB. `at` may be at most one day in the future, so a plugin cannot keep its entry on top of every history. `getHistory` is newest first, with `limit` and `before`.
- **Deals.** `amount` is a whole number of minor units, `currency` a three-letter code, `stage` a short label. Updating needs an existing deal id; the contact must exist.
- **Companies.** The table exists and contacts have `company_id`, but contract v0 has no company methods, so nothing writes it yet.
- Text that a plugin wrote comes back as `UntrustedText` with source `plugin`.
- `findContacts` text search escapes `%` and `_`.

## 6. FakeCore now

Every stub is backed by a real kernel module and works the same with or without `FAKE_CORE_ON`. When the harness turns FakeCore on, the stubs also log their calls there, and it is the sink of the test outbound channel (section 11). The log never changes a result.

## 7. Working assumptions

- One workspace per deployment. `users` has no workspace column.
- Any signed-in role may run any plugin action. Per-action roles would need a contract field.
- Any signed-in role may read contacts through `/api/contacts`.
- `POST /api/plugins/:name/actions/:action` returns a plugin's thrown error message as `500 action.failed`. That text was written by the plugin.

## 8. Not done or not verified

- Anything on deployed Cloudflare, including the PBKDF2 iteration limit and D1 without a committed `database_id`.
- Session and invite expiry are tested by moving the stored expiry into the past (`POST /test/identity/expire`), not by waiting 12 or 72 hours.
- That `acceptInvite` skips PBKDF2 for an unknown token is not tested (it is a cost difference, not a different answer).
- No role change, no password change or reset. The login rate limit is a fixed window per email and per IP, not an exponential backoff, and is not tuned against real traffic.
- The `0008` upgrade has run on node:sqlite (`scripts/identity.unit.test.ts`) and fresh on local D1, not on a deployed D1 database with data. That `cf-connecting-ip` is the client address and cannot be set by the client is Cloudflare's documented behaviour; it is tested locally by sending the header, not on Cloudflare.
- Approvals addressed to a user who is then disabled stay pending until an Owner decides them (an Owner may decide any approval) or they expire; nobody is told. The approval queue does not reassign them. A sign-off that a now-disabled user requested can still be approved by an Owner; the inbox card says "this user is now disabled" next to the requester so the Owner knows.
- `VAULT_KEY` rotation.
- The schema bootstrap with two isolates starting at the same moment (it is written to tolerate it; `scripts/identity.unit.test.ts` simulates the race on node:sqlite with a stale read, not real concurrency).
- Whether workerd hands the same `env.DB` object to every request. If not, the kernel re-checks `_kernel_migrations` (one small query) per request.

## 9. Approval queue (part 2)

Tickets stay in the `ApprovalQueue` Durable Object (docs/loader.md). New:

- **Expiry.** Every ticket has `expiresAt`: 30 days by default (contract `ApprovalRequest`), or `expiresIn` for `approvals.request` (`"7 days"`, the manifest's duration format, at most 365 days).
- **A Workflow per ticket** (`TicketWorkflow`, instance id = approval id). It notifies the approvers (kernel text only: "Sign-off requested by plugin <name>" and the scope, never the plugin's title; for an ad-hoc sign-off from `request_approval` it is "Sign-off requested by workspace user <email>", the same words as the inbox card heading, with hidden characters shown and "(this user is now disabled)" added if they are, issue #31; the requester's typed name is never used), then `waitForEvent("decided")` until `expiresAt`. A decision sends that event. On timeout it expires the ticket through a guarded `UPDATE` (pending and past its time). Then it calls the plugin's `approvalDecided` handler (origin `approval`) for tickets the plugin caused. It reads the outcome from the queue, never from the event.
- **Decisions.** `approved`, `rejected`, `changes_requested`. A ticket past `expiresAt` cannot be decided even before its Workflow expires it. Deciding is still one conditional `UPDATE`, so a ticket is decided once. A failure to signal the Workflow never undoes a decision.
- **Who decides.** Owners decide every ticket, except that nobody approves a sign-off they asked for themselves (issue #27, section 3). `approvals.request` may name an `approver`; it must be an active workspace user when the ticket is created (PR #11 review), and that user may then see and decide it too. Every other ticket (install, upgrade, `notify.contact`, `http.write`) is Owner only. A ticket a user may not decide is answered `404 approval.unknown`, so its existence is not revealed.
- **`shownDigest`** (docs/shell.md section 4, PR #16 review). The kernel builds the payload from the stored request and computes the digest with the shell's own `src/shell/digest.ts` (canonical JSON, SHA-256). Approve without a digest is `400 digest.required`; any decision whose digest differs is `409 approval.changed`. For an upgrade the payload includes the bundle installed now, so if another version is installed while the ticket waits, an approval of the old view is refused.
- **The shell's view** (`ShellApproval`): `scope` is `null` for install and upgrade; `plugin` is the registry entry (kernel-checked name, then the manifest's display name). The plugin-written title stays inside `payload` (PR #13 review). One extra field, `expiresAt`.
- **`APPROVALS.request` checks at creation** (PR #16 review): title 1 to 200 characters; 1 to 50 items; kinds `text`, `link`, `diff`, `asset` only, each with its required fields and no unknown fields; links http or https; an asset must exist in the kernel's asset store, and its item is stored with its same-origin `url` (`/api/assets/<id>`) and content type, resolved once.
- **`HTTP.send` headers** (docs/shell.md section 4): a header name must be an HTTP token and a value must have no control characters (line breaks, NUL, DEL, tabs). The gateway refuses them before a ticket exists (`gateway.ts prepareRequest`), so `HTTP.get` refuses them too.
- **Assets.** Owner decision (2026-12-02, "People upload, plugins refer"): a person (Owner or Marketer) uploads the file and the plugin refers to its id. Contract v0 has no plugin upload method and does not get one. Types: PNG, JPEG, GIF, WebP, AVIF, SVG, PDF, plain text; at most 1 MiB; stored in D1.

## 10. Plugin workflows

`WORKFLOWS.start(name, input, { key })` runs one of the manifest's `workflows` in a real Cloudflare Workflow (`PluginWorkflow`). The steps come from the manifest the stub was minted for, never from the call.

- `sleep` is `step.sleep`.
- `call` runs the command action with `origin: "workflow"` and the workflow input (validated against the action's `inputSchema`, like every call). It is not retried after a failure, because an action can have effects. A failing call ends the run with `{ outcome: "failed", step, error }`.
- **Runs never pause for an approval** (owner decision 2026-12-02, "Count from the visit"; docs/contract.md section 3 is unchanged: waiting for an approval is not a step). A call that sends gets its own gated ticket, and the run goes on to its next step. In salon-walkin the refill reminder is prepared 18 days after the visit whatever happened to the aftercare ticket; each message still waits for its own sign-off.
- **Before every step** the run checks that the installed plugin still holds `workflows.run` and still declares the workflow. An approved upgrade that removes either stops old runs with `{ outcome: "stopped", step, reason }`.
- When an event handler starts a run, the run carries the handler's causation chain, so what its call steps emit or write counts as part of that chain (section 12).
- `key`: the instance id is a hash of plugin, workflow and key, so a second start with the same key returns the same run, and two plugins' keys never collide.
- `get` and `cancel` see only the plugin's own runs. `get` returns exactly the contract's `WorkflowStatus`. A run that ended `failed` or `stopped` is reported as `errored`, not `complete`. "waiting" comes from the kernel's own `phase` record, because the local runtime reports a parked instance as "running" (issue #10, which stays open). The run's outcome is kept in `workflow_runs` for the kernel and the tests (`GET /test/workflow-runs/:plugin/:id`); plugins do not see it.
- The timeout error check accepts the deployed name `WorkflowTimeoutError` and the local shape (`Error` with message `WorkflowTimeoutError: Execution timed out after <n>ms`), as in the spike.
- **Run log** (CLAUDE.md risk 1, issue #5). Each run writes one plain-English line per thing it does to the plugin's log (`GET /api/plugins/:name/log`, Owner only): `Workflow aftercare started with 4 steps.`, `Workflow aftercare, step 1 of 4: waiting 24 hours.`, `Workflow aftercare, step 2 of 4: ran action sendAftercare.`, `Workflow aftercare finished.`, and lines for a failed call, a stopped run and a cancelled run. The text is the kernel's: workflow and action names are manifest identifiers the validator checked, and the duration is the manifest's own. A failed call's error text may come from the plugin, so it is kept in the line's `data.error`, not in the sentence, as the contract's `UntrustedText` wrapper (`{ kind: "untrusted_text", text, source: "plugin" }`) cut to 2,000 characters when it is written (`pluginText`; markup is kept as text, never removed or run). Clients show it as data (MCP wraps all log data again; the shell has no log screen yet). Each line is written in its own step, so a replay after a sleep does not repeat it, and a failure to write it never fails the run. `data.instanceId` ties the lines to their run. **Reading and retention (issue #25).** `GET /api/plugins/:name/log` returns `{ log, next }`: up to 200 lines, newest first, each with its `id`. `next` is a cursor (`<at>|<id>` of the last line); pass it as `?before=` for the next older page, and `next` is `null` on the last page. A cursor that does not parse is a 400. `?attention=1` returns only the lines that need attention, the stopped event chains (`event.cut`) and failed workflows (`workflow.failed`), so they are found however many routine lines came after them. The MCP tool `get_plugin_log` takes the same `before` and `attentionOnly`. The Worker's scheduled handler (every minute) prunes the log (`prunePluginLog`), at most 1000 lines per run like the session purge: routine lines after 30 days, attention lines after 365 days. Working assumptions: a visit writes about 6 routine lines, 30 days is enough to ask what happened to a run, and attention lines are rare and each explains a problem. Plugins cannot write to this log: contract v0 has no stub for it. A plugin's own readable notes go on the contact's timeline (`crm.timeline.write`), as salon-walkin's do.
- **Test time scale** (issue #5). `TEST_TIME_SCALE` divides every `sleep` of a plugin workflow (`time.ts testSleepMs`), never below one second, so `"24 hours"` and `"17 days"` run in 1 and 17 seconds at `86400` with their proportions kept. It is read only when `SPIKE_ROUTES` is `"1"`, is set only by the test harness (`scripts/plugin-test-kit.ts`), and is not in `wrangler.jsonc` (a test checks that). Approval expiry and other waits are not scaled. A plain Node test checks the scale is ignored without `SPIKE_ROUTES`.

## 11. Notify

- **`NOTIFY.team`**: an in-app notification for every active user holding one of `roles` (default Owners). Title 1 to 120 characters, body at most 2000. Only the contract's `TeamMessage` fields; a plugin cannot set a link.
- **`NOTIFY.contact`** (gated): when the ticket is created the kernel checks the contact exists and has an address for the channel, and stores the exact message plus the recipient (name, email, phone). The approver sees both. On approval the kernel sends to that stored address only if the contact still has it, through an `OutboundChannel` (`notify.ts`). Only when the channel reports success is the timeline entry `message.sent` ("Sent via <channel> to <address>, approved in <id>", source `core`) written.
- **No real SMS or email provider is connected in this version.** Outside the test harness there is no channel, so an approved contact message ends as `approved` with `result.value = { ok: false, error: "no sms channel is configured; nothing was sent" }`, and nothing is recorded as sent. The test channel (`test-sms`, `test-email`) exists only when FakeCore is on.

## 12. Events and cron

- **`EVENTS.emit`** checks the payload against the manifest's `payloadSchema` for that type when there is one, stores the event in D1 (payload: an object, at most 64 KiB as JSON) and starts one `EventWorkflow`, which delivers it to each installed plugin that subscribes to the type and holds `events.subscribe` (and, for a core event, its read scope). Delivery to one subscriber is retried twice, then given up; others still get it. At least once: a handler can see an event twice.
- **Core events**: the CRM emits `crm.contact.created`, `crm.contact.updated` (only when the write changed something; a write that changes nothing writes nothing), `crm.timeline.appended`, `crm.deal.created` and `crm.deal.updated` (only when the stage or the amount changed; `stageChanged` is true only for a stage change). Source `core`; the payload names the plugin that wrote (`by`). A failure to emit never fails the write.
- **Event loops** (PR #20 review). A handler can emit, or write to the CRM, and so trigger itself or another plugin without end. The kernel stops this:
  - **Causation chain.** Every event stores `root_id` (the first event of its chain), `depth` (handler hops from that event) and `chain` (the plugins whose handlers are on the path). A handler call gets stubs minted for that one call, carrying the event's chain plus the handler's plugin, so whatever it emits or writes is one hop further. A workflow started from a handler carries the chain into its call steps.
  - **No echo.** An event is never delivered to a plugin whose handler is already on its chain. A plugin re-emitting its own event, or writing the contact it was told about, is handled once. Two plugins pinging each other stop after each handled one event. An echo is the rule working as meant, not a fault, so it is only an `event.echo` line in the plugin's log (a routine line, pruned after 30 days and left out of `?attention=1`). It is not a cut and the Owners are not told (issue #23).
  - **Hop limit 5.** An event 5 or more hops from the start of its chain is not delivered. With no echo, a loop between n plugins already stops after n hops; the limit bounds chains through many plugins. Five covers a check-in event, a subscriber writing the contact, and a few more plugins reacting.
  - **Rate limits, two budgets per plugin** (issue #23). A plugin may cause at most 60 events a minute through its own `EVENTS.emit` calls and the core events of its CRM writes inside a chain (in a handler, or a workflow a handler started). That stops a runaway plugin within a minute. The core events of its CRM writes **outside any chain** (depth 0: an import action a person runs, a cron, a workflow no handler started) have their own budget of 1000 a minute, so a 200-contact import delivers all 200 `crm.contact.created` events. Those writes do not loop through `ctx.env`: a loop needs a handler, and a handler's writes are on a chain and count on the 60 (for the one way around this, see "Limit" below). Working assumptions (owner-unconfirmed): 60 and the hop limit of 5 from PR #20, and 1000 for writes, which bounds a plugin that writes far more than a small business imports while each event still costs one Workflow instance. Over the write budget the write is saved and only its event is cut. Tests lower the 60 with the test-only `TEST_EMIT_LIMIT`; it does not change the write budget.
  - **When a chain is cut** (hop limit or rate limit) the event is stored with status `cut`, an `event.cut` line goes to the plugin's log (`GET /api/plugins/:name/log`, Owner only), and the Owners get one notification per plugin per 10 minutes. `EVENTS.emit` throws for a cut event, so the plugin knows; a CRM write still succeeds and only its event is cut.
  - **Per-call stubs** (issue #23). The chain rides on the stubs, so the stubs must not outlive their call. PR #20's re-review found the bypass: a plugin kept `ctx.env` from an ordinary action call (no chain) in a module variable and emitted through it later, from inside a handler. Those events started fresh chains, so neither the no-echo rule nor the hop limit saw them, and only the rate limit stopped the loop (about 60 events, then it ended by itself). The fix:
    - Every call into the plugin (action, event handler, cron, `approvalDecided`, and each workflow `call` step, which is an action call) gets stubs minted for that call alone. Their props carry a random call id. The supervisor holds the ids of the calls running now (`#calls`, in memory) and drops an id when its call returns or throws.
    - Every stub method first runs `admit` (`stubs.ts`): the scope check, then `callRunning(callId)` on the plugin's supervisor. A stub whose call has ended is refused with "this stub belongs to a call of plugin X that has ended". Preview stubs pass the id to `previewCall`, which checks it the same way.
    - The Dynamic Worker itself is loaded with an empty `env`, so there is no long-lived stub left in the plugin's isolate. `import { env } from "cloudflare:workers"` (refused by the import lint anyway) now finds nothing.
    - A restarted supervisor has no running calls, so every older stub is refused (fails closed).
    - A refusal writes a routine `stub.refused` line on the plugin's log ("A call to EVENTS.emit was refused because it used a stub from a call that had already ended, so nothing was done ..."), at most one per plugin a minute, so the Owner can see why an emit or a write went missing (CLAUDE.md risk 1). It is not an attention line and nobody is notified. A refused preview stub writes no log line; the error goes back to the preview call.
    - The rule is in the AI builder's own instructions: the MCP `get_contract` rules and the `ctx.env` comment in `contract/v0/types.ts` (embedded in `contract-text.ts`) say that `ctx.env` is minted per call, every stub call must be awaited, and no stub may be kept for later.
    - Cost: one extra Durable Object call per stub call. A plugin must `await` its stub calls inside the call; a stub call left running after the handler returned may be refused (it races with the end of the call).
    - Workers RPC disposes stubs received as call parameters when the call returns, but a plugin can keep one with `dup()`, and in the local runtime a kept `ctx.env` stub went on working after its call (PR #20 re-review, and this issue's test before the fix). So the kernel does not rely on disposal: the call id check is the guard. On deployed Cloudflare the runtime may also refuse a kept stub across requests ("cross-request I/O"); that is an extra layer, not the guard. Tests: `scripts/event-guard.test.ts` (a stub kept from an action, a handler or a cron is refused in a later call).
  - **Limit.** The check is "is the call this stub was minted for still running", not "is the caller that call". A plugin whose action keeps running (for example it awaits a long timer) can hand that action's stubs, which carry no chain, to its own handlers while the action lasts. Events emitted that way still meet the limit of 60; core events of CRM writes made that way are depth 0 and so meet the write budget of 1000 a minute instead. The likely accidental loops, which go through `ctx.env`, stop after one hop. Closing this fully would need a time limit on calls or a per-isolate check, which is left for later.
- **Events trigger workflows**: a subscriber's handler starts one of its own workflows with `WORKFLOWS.start` (tested).
- **Cron**: `wrangler.jsonc` has one Cron Trigger, every minute. The `scheduled` handler runs every installed plugin cron whose five-field UTC schedule matches that minute (`time.ts`), with `origin: "cron"`.

## 13. Part 2 assumptions and limits

- Assets are uploaded by people, not plugins (owner decision, above).
- `notify.team` is not gated (contract section 4).
- Uninstalling is not built yet. Performers check the plugin and scope when they act, and runs check `workflows.run` and the workflow before every step.
- A `call` step is not retried after a failure. If the Workflows engine restarts inside a step, the step can run again, so "at most once" is not guaranteed by the platform.
- Not verified: multi-day waits (the tests use 2 and 3 second waits and sleeps, 1 hour sleeps that are cancelled, and salon-walkin's 24-hour and 17-day sleeps shortened by the test time scale), behaviour across a dev server restart, deployed Workflows (status names, timeout error shape), the per-minute cron on Cloudflare, and how the deployed runtime treats a stub kept past its call (the kernel's call id check refuses it either way; issue #23).
