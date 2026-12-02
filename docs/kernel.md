# Kernel core: identity, vault, business graph (issue #4, part 1)

Pillars 1 and 2 at minimum depth, behind the kernel API (`/api`) and the CRM stub of contract v0. Local only; nothing was deployed. Part 2 (events, workflows, cron, approval waits, notify) builds on this.

| File | What it is |
|------|------------|
| `worker/kernel/schema.ts` | The D1 schema as ordered, append-only migrations. The kernel applies them itself. |
| `worker/kernel/identity.ts` | Users, roles, passwords, sessions, invites |
| `worker/kernel/api.ts` | The `/api` routes, the route table with each route's access rule, the CSRF check |
| `worker/kernel/vault.ts` | Encrypted credentials |
| `worker/kernel/crm.ts` | Contacts, deals, timeline |
| `worker/kernel/registry.ts` | The list of installed plugins (a D1 read copy of the supervisors) |

Tests: `scripts/kernel.test.ts` (Worker), `scripts/vault.unit.test.ts` and `scripts/gateway.unit.test.ts` (plain Node). `scripts/fake-d1.ts` is a node:sqlite stand-in for D1 used only by the unit test.

## 1. Storage

One D1 database, binding `DB`. No `database_id` is committed; it is filled in when the database is created for a deploy.

The kernel applies its own schema (`schema.ts`) the first time an isolate uses the database, instead of `wrangler d1 migrations apply`. Reasons: the tests start the Worker with `persist: false`, so every run starts empty, and one source of schema should serve tests and production. Every statement is `IF NOT EXISTS`, each migration runs in one D1 batch (one transaction), and the record in `_kernel_migrations` is `INSERT OR IGNORE`, so two isolates starting together do not conflict.

Plugin data stays in each plugin's own facet SQLite (docs/loader.md). D1 holds only kernel data: `users`, `sessions`, `vault`, `companies`, `contacts`, `deals`, `timeline`, `plugins`.

## 2. Identity

Roles: `owner`, `marketer`, `staff` (the same strings as `ctx.actor.role` in the contract).

**Login method: password with PBKDF2-SHA256.** It needs no outside service (magic links need an email sender), it uses only the Web Crypto API, and passkeys need a browser ceremony and a library the shell does not have. The first Owner signs up with `SETUP_TOKEN`, a Worker secret, and only while the workspace has no users; the check and the insert are one SQL statement. Without the secret, setup answers `503`. The Owner adds every other user; the kernel returns a one-time invite token (stored as a SHA-256 hash, valid 72 hours) that the user exchanges for a password. The token is looked up before the KDF runs, so a made-up token costs no PBKDF2 work. If an invite expires, the Owner reissues it (`POST /api/users/:id/invite`).

- PBKDF2 iterations: 100,000, salt 16 random bytes, stored per user so the count can be raised later. 100,000 is the most the deployed Workers runtime is known to accept for PBKDF2 (the local runtime accepted 600,000 in a probe). OWASP's current figure for PBKDF2-SHA256 is 600,000, so this is below it. A stronger KDF (scrypt or Argon2 in WebAssembly) would need a new dependency; not done here.
- Passwords: 12 to 256 characters. No other rule.
- A wrong password and an unknown email give the same `401 auth.failed`, and both run the KDF once.
- Sessions: a random 256-bit token in the cookie `__Host-os_session` with `Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200` (12 hours). The database stores its SHA-256 only. Logout deletes the row.
- There is no rate limit on login yet and no way to disable a user or change a role. Both are listed under "Not done".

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
| `GET /api/plugins` | any role | docs/shell.md section 4 |
| `GET /api/plugins/:name/ui` | any role | docs/shell.md section 4 |
| `POST /api/plugins/:name/actions/:action` | any role | docs/shell.md section 4; `ctx.origin` is `ui`, `ctx.actor` comes from the session only |
| `GET /api/plugins/:name/credentials` | owner | declared keys and whether each is connected; never the secret |
| `POST /api/plugins/:name/credentials/:credential` | owner | `{ secret }`; only names the manifest declares |
| `DELETE /api/plugins/:name/credentials/:credential` | owner | |
| `GET /api/contacts?text=&limit=` | any role | |
| `GET /api/contacts/:id` | any role | `{ contact, history, deals }` |

Errors use the shell's shape: `{ "error": { "code", "message", "issues"? } }`. Every `/api` answer has `cache-control: no-store`.

The approval routes (`GET /api/approvals`, `POST /api/approvals/:id/decision`, `GET /api/assets/:id`) come in part 2.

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

The CRM is real: the CRM stub works the same with or without `FAKE_CORE_ON`. When the harness turns FakeCore on, the CRM stub also logs each call there, so tests can see what a plugin asked for; that log never changes the result. EVENTS, WORKFLOWS and NOTIFY are still FakeCore-only and refuse every call without it, until part 2.

## 7. Working assumptions

- One workspace per deployment. `users` has no workspace column.
- Any signed-in role may run any plugin action. Per-action roles would need a contract field.
- Any signed-in role may read contacts through `/api/contacts`.
- `POST /api/plugins/:name/actions/:action` returns a plugin's thrown error message as `500 action.failed`. That text was written by the plugin.

## 8. Not done or not verified

- Anything on deployed Cloudflare, including the PBKDF2 iteration limit and D1 without a committed `database_id`.
- Session and invite expiry are tested by moving the stored expiry into the past (`POST /test/identity/expire`), not by waiting 12 or 72 hours.
- That `acceptInvite` skips PBKDF2 for an unknown token is not tested (it is a cost difference, not a different answer).
- No login rate limit or lockout, no user disable or role change, no password change or reset.
- `VAULT_KEY` rotation.
- The schema bootstrap with two isolates starting at the same moment (it is written to tolerate it, not tested).
- Whether workerd hands the same `env.DB` object to every request. If not, the kernel re-checks `_kernel_migrations` (one small query) per request.
