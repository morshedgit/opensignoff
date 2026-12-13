# Plugin loader, enforcement and approval gate (issue #3)

The kernel side of contract v0 (`docs/contract.md`): it takes a bundle, validates it, holds it for sign-off, compiles it, runs it as a sandboxed facet with only the stubs its scopes grant, and gates every send through the approval queue. Tests: `scripts/loader.test.ts`. Local only; nothing was deployed.

| File | What it is |
|------|------------|
| `worker/kernel/supervisor.ts` | `PluginSupervisor`: one SQLite Durable Object per plugin, addressed by plugin name. Install, upgrade, migrations, action dispatch, stub minting, connected credentials. |
| `worker/kernel/wrapper.ts` | The kernel-written module that wraps the plugin's plain-object default export in a Durable Object class (`PluginFacet`). |
| `worker/kernel/stubs.ts` | The core stubs (`CrmStub`, `EventsStub`, `WorkflowsStub`, `ApprovalsStub`, `GateStub`, `HttpStub`, `StoreStub`). |
| `worker/kernel/gateway.ts` | The HTTP gateway behind the `HTTP` stub. |
| `worker/kernel/approvals.ts` | `ApprovalQueue` (the minimal queue) and `decideApproval` (decide once, then perform). |
| `worker/kernel/fake-core.ts` | **Fake, tests only.** Records CRM, events and workflow calls. |
| `worker/kernel/install.ts` | `requestInstall` and `requestUpgrade`: validate, then create the ticket. |
| `worker/kernel/test-routes.ts` | Test-only HTTP routes under `/test`, thin callers of the functions above. |
| `worker/kernel/compile.ts` | `createWorker` from `@cloudflare/worker-bundler`, shared with the spike routes. Run at a request, at an install and nowhere else (issue #266). |

## Install path

1. **Validate.** `requestInstall` (called by `POST /test/plugins/install`) runs `validateBundle` from `contract/v0/validate.ts` inside the kernel Worker. Wrangler's bundler handles the validator's `.ts` imports and its JSON imports with `with { type: "json" }`; a bundle with `schema.sql` comes back `422` with `bundle.schema-sql` (test: "the contract validator runs inside the kernel Worker").
2. **Ticket.** First the code is compiled (issue #195): `requestInstall` and `requestUpgrade` run `compilePlugin` on `worker.ts`, the same compile a preview and an approval use (no Dynamic Worker is loaded, so nothing is billed). Code that does not compile is refused with 422 and no ticket: the kernel sentence "worker.ts does not compile, so no sign-off was requested" and a `worker.compile-failed` error whose message is the compiler's own text, which MCP shows as untrusted text. Step 4 compiles again at approval, as the second check. Then a valid bundle becomes a `kernel.install` ticket. `request.bundle` holds every file in full, and `request.items` holds what contract section 4 says the consent screen shows: the consent text of every effective scope, the allowed hosts, each credential with its description and hosts, and every subscribed event type with its emitter's description (the core event list, or the installed emitting plugin's manifest). The approver UI (issue #4) shows the files from `request.bundle`; they are not copied into the items, so a ticket holds one copy of the bundle (the Durable Object row limit is 2 MB; a bundle is at most 1 MiB). Nothing is compiled, loaded or migrated yet, and the supervisor is not written to.
3. **Approve.** `decideApproval` moves the ticket from `pending` to `approved` once and calls `PluginSupervisor.install(bundle, { mode: "install", consent: true })`. Rejecting it does nothing else.
4. **Compile and load.** The supervisor compiles `worker.ts` with `createWorker`, once, and keeps the modules in its `_os_code` table with the version (issue #266): every code swap (install, upgrade, preview, rollback, a reinstall over kept data) goes through `#install`, which compiles. A module the loader could not take back from JSON (anything but a string, `{ js }`, `{ cjs }`, `{ text }` or `{ json }`) refuses the install. It loads the code through `LOADER.get("plugin:<name>:<bundle hash>", ...)`, whose callback only returns the stored modules, so no call ever runs the compiler; a version installed before compiled code was stored with it is compiled once, at its first start, and stored, so every later start loads the stored code (that call shows `compile` in its server timing). The loader config is:
   - `modules`: the compiled module plus `_os_host.js` (the wrapper), with `mainModule: "_os_host.js"`;
   - `env`: empty. Since issue #23 the stubs are not in the Worker's own env: every call (action, event handler, cron, `approvalDecided`) gets its own set, only the stubs from `bindingsFor(manifest.scopes)`, each minted with `this.ctx.exports.<StubClass>({ props })` inside the supervisor Durable Object and passed with the call as `ctx.env`. A stub is refused once its call has ended, or once the call has run past the 5-minute call time limit (docs/kernel.md section 12, "Per-call stubs" and "Call time limit");
   - `globalOutbound: null`.
5. **Check the handlers.** The wrapper also exports a `Describe` entrypoint. The supervisor calls it and refuses the install unless `worker.ts` default-exports an object whose `actions`, `events` and `crons` keys match the manifest exactly (contract section 12 left this to the loader).
6. **Migrate.** The facet `app` is aborted and restarted on the new class. All pending migrations (files not yet recorded in the supervisor's `_os_migrations`) run in the facet in one `transactionSync`. Only after that succeeds does the supervisor record the install row and each migration's name and SHA-256 (CRLF normalized) in its own database. On failure the facet is aborted again, the data is as it was, and nothing is recorded.

**The wrapper works.** A plain-object default export can be imported by a kernel-written module in the same Worker Loader `modules` map and wrapped in a `DurableObject` subclass that runs as a facet. The example plugin (`contract/v0/example`) and the larger sample in `scripts/fixtures/event-checkin` install and run this way.

The wrapper runs inside the plugin's isolate, so it is not a guard. Every check that matters is in the kernel: the stubs minted for each call, the method and running-call check in each stub, input validation and action dispatch in the supervisor, and the gateway.

**Calling an action.** `PluginSupervisor.callAction(action, input, { origin, actor })` refuses names that are not manifest actions (`404`), validates `input` against the action's `inputSchema` with the contract's interpreter (`400`), and only then calls the facet. The wrapper's own methods (`osMigrate`, `osTables`, `osAction`) are not reachable as actions.

**Uninstall** is a separate path (issue #166), below.

## Uninstall path (issue #166)

Code: `worker/kernel/uninstall.ts`, `PluginSupervisor.uninstall`, `ApprovalQueue.withdrawPending`, `workflows.ts stopRunsOf`. Tests: `scripts/uninstall.test.ts`.

1. **Ask.** An Owner asks: `POST /api/plugins/:name/uninstall` with `{ deleteData?: boolean }` (the shell, on the plugin's own page) or the MCP tool `request_uninstall` (Owner only; it only creates the ticket, like every MCP request tool). `requestUninstall` refuses a plugin that is not installed (404) and a second uninstall while one waits (409), and creates a `kernel.uninstall` ticket holding the installed bundle hash (`fromHash`), the version, the display name and `deleteData`. No `requestedBy` is set, as on install and upgrade tickets, so the Owner who asked may approve it. Like every `kernel.*` ticket, only an Owner can decide it, and plugins cannot see it.
2. **Card.** The shell payload is `{ kind: "plugin_uninstall", fromVersion, deleteData, keepDays }` and, while the ticket waits, the live facts read when it is shown: the installed version (`sameVersion` false withdraws Approve), the live page paths, the number of the plugin's other pending tickets and of its unfinished workflow runs, and the names of its connected keys. They change the digest when they change, so an approval of an old view is refused.
3. **Approve.** The performer (`performUninstall`) runs these steps in order. The first is the only one that can fail the ticket; a later step that throws is listed under `warnings` in the result and does not undo the uninstall.
   1. `PluginSupervisor.uninstall({ fromHash, deleteData, keepUntil })`, inside `blockConcurrencyWhile`: refused if the installed hash is not `fromHash` (another version was installed since) or on a preview supervisor. It clears the running calls (`#calls`), so every stub of a call still in flight is refused from now on ("ended"), aborts the facet, and deletes the `_os_install` row. From then on `callAction`, `deliverEvent`, `runCron` and `approvalDecided` find no install, the workflow step check (`stillAllowed`) and the performers (`stillGranted`) refuse, and `installed()` is null everywhere (shell, MCP, `/api/plugins/:name/*`).
   2. The D1 registry row goes (`unregister`), so no cron runs it, no event is delivered to it, no form on a page of it is accepted (the form route reads the manifest from the registry) and nothing lists it.
   3. Every pending ticket of the plugin (its sends, sign-offs and page publishes, and kernel upgrade tickets for it) moves to `withdrawn` in one guarded `UPDATE` with a kernel-written reason ("The plugin X was uninstalled (sign-off Y), so this request was withdrawn and nothing was performed."), and each ticket's Workflow is signalled so it stops waiting. A withdrawn ticket can never be decided (`decide` needs `pending`).
   4. Its live public pages are taken down (`unpublishPage`, logged as taken down by the approving Owner).
   5. Its unfinished workflow runs are **terminated**, not left to fail: each instance gets `terminate()`, its run row is marked done (`{ outcome: "stopped", reason }`) and a `workflow.stopped` line goes to the log. A sleeping run would otherwise wake after a reinstall of the same name and call the new install with old input. If a terminate fails, the run still stops at its next step: the step check refuses when the plugin is not installed and also when the kernel already marked the run done ("the kernel already ended this run"). A step in flight cannot undo that: `setPhase` writes running or sleeping only over a run that is not done.
   6. Its connected keys are deleted from the vault. They are not kept with the data: a reinstall asks the Owner for them again, so a key never outlives the plugin it was given to.
   7. The kept-data list (D1 `kept_plugin_data`, a read copy of the supervisor) is updated, and a `plugin.uninstalled` line goes to the plugin log, which stays (it is pruned by age as before).
4. **The database.** With `deleteData`, the supervisor deletes the facet (the plugin's SQLite) and all its own tables at once. Otherwise it keeps the facet, `_os_migrations` and `_os_versions`, records `_os_uninstalled` (version, hash, uninstall time, `delete_after`) and sets an alarm for `delete_after`: **30 days** (`KEEP_DATA_DAYS` in `registry.ts`, a working assumption, the same as an unanswered sign-off). The alarm checks again that nothing is installed and the time has passed before it deletes. An Owner can delete kept data sooner on the Plugins screen (`POST /api/kept-data/:name/delete`, Owner only, a confirm step, no sign-off: it publishes, sends, spends and installs nothing). `GET /api/kept-data` lists it.
5. **Reinstall.** `requestInstall` of a name whose database is kept refuses unless the request says `keptData: "restore"` or `"clean"` (`request_install` over MCP has the same field). Restore is refused when any migration applied to the kept database is missing from the bundle or differs (SHA-256, CRLF normalized), checked at the request and again at approval. The install card shows the choice and the kept version and date, read live, so a restore whose data was deleted meanwhile cannot be approved; it also names the uninstalled plugin (its display name and author, from its kept bundle) and says whether the new `worker.ts` is the same code (`sameCode`), and warns when different code would take the data over. On approval, restore keeps the facet, deletes `_os_versions` (the reinstall starts a new version history, so rollback can never reach the uninstalled plugin's code) and runs only the bundle's new migrations; clean first loads and shape-checks the new code, then deletes the facet, `_os_migrations` and `_os_versions` and runs every migration on an empty database. Either way `_os_uninstalled`, its alarm and the list entry go. The plugin's contact field values in D1 (contract 0.4, docs/kernel.md section 22) follow the database: kept, unread, while it is kept; deleted with it (`deleteData`, the Owner's delete, the alarm, a clean reinstall); back with a restore. Because step 3 is best effort, any ticket the earlier install left pending (other than install requests) is withdrawn again when the install is requested and again when it is approved, so an old send never runs under the new install.

The withdrawn state is kernel-internal: contract `ApprovalState` is unchanged, and `toStatus` shows a plugin a withdrawn ticket as `expired` (nobody decided it and nothing was performed), for example after a restore.

## Upgrade path

1. `requestUpgrade` (called by `POST /test/plugins/<name>/upgrade`) runs `validateUpgrade(installed, next)`. Errors (for example `upgrade.migration-changed`) come back `422` with no ticket.
2. A valid upgrade becomes a `kernel.upgrade` ticket with the report (`addedScopes`, `addedHosts`, `addedCredentials`, `changedCredentials`, `addedSubscriptions`, `addedMigrations`, `needsConsent`), the hash of the installed bundle it was made against, and the new bundle. The approver UI can build the real diff from it and the installed bundle. The old code keeps running.
3. Approving it calls `install(bundle, { mode: "upgrade", consent: true, fromHash })`. The supervisor re-runs `validateUpgrade` against what is installed now, refuses if another version was installed since (`fromHash`), and **refuses to swap code when `needsConsent` is true and `consent` is false**. Then it compiles, checks handlers, aborts the facet, runs only the new migrations, and records the new version.

The loader id is a hash of the whole bundle, so a manifest-only change (for example a dropped scope with the same `worker.ts`) still loads a new Worker, and each call mints its stubs from the installed manifest (test: "dropping a scope removes its stub even when worker.ts is unchanged").

## Speed of a call (issue #266)

**What a call costs.** A call from the app reaches the kernel Worker, then the plugin's supervisor Durable Object. The supervisor reads the head of its install row (the hash only, which is what makes an uninstall or an upgrade take effect at once) and keeps the parsed manifest, the stub props that come from it and the bindings for full and read-only calls in memory per hash, so a warm call parses nothing. It mints the call's stubs (every binding the scopes grant: the contract declares no bindings per action, so minting fewer would be a contract change), then calls the facet. The first call after the facet stopped starts it: `LOADER.get` returns an isolate it still has for that id, or starts one from the stored code. The [Worker Loader docs](https://developers.cloudflare.com/dynamic-workers/api-reference/) say the loader caches isolates by id, that a later call with the same id may start a new isolate, and that the code callback may run more than once.

**Server timing.** Every action call, whatever started it (the app, MCP, a workflow step, a View), logs one JSON line from the supervisor: `{"event":"plugin.call", plugin, action, origin, supervisor, read, stubs, facet, handler, cold}`, in milliseconds, with no input, result or user. `POST /api/plugins/:name/actions/:action` also answers with a `Server-Timing` header that adds the kernel's own parts:

| Part | What it measures |
|------|------------------|
| `kernel` | The route, from its start to the answer (sign-in check and body parsing come before it) |
| `rpc` | `kernel` minus `supervisor`: reaching the supervisor Durable Object and back |
| `supervisor` | The whole call inside the supervisor |
| `read` | Reading the install row's head and, on a new version, parsing its manifest |
| `stubs` | Minting the call's stubs |
| `facet` | The facet call: starting the sandbox when cold, then the handler |
| `handler` | The handler's own time, read inside the sandbox by the wrapper (plugin code shares that isolate, so it is a measurement, not a guard) |
| `compile` | Present only when this call compiled: the first start of a version installed before its code was stored |
| `cold` | Present when this call started the facet |

On deployed Workers `Date.now()` advances only across I/O, so the parts with no I/O (`read`, `stubs`, and a `handler` that calls no stub) read 0 there; `facet` minus `handler` is the start of the sandbox. `POST /api/plugins/:name/queries` (a page's queries in one request, docs/shell.md section 4) answers `kernel`, `rpc`, `supervisor` and the longest `facet`; each query logs its own line. Event handlers, crons and `approvalDecided` are not timed. The same per-version cache holds the parsed `ui.json` and the facts the app shows with it (`page()`), so `GET /api/plugins/:name/ui` and a View frame no longer send and parse the whole bundle. The loader id also carries the wrapper's version (`WRAPPER_VERSION` in `wrapper.ts`), so a changed wrapper never meets an isolate holding the old one for the same bundle.

**Measured locally** (wrangler's workerd, `event-checkin`'s `visitStats`, kernel time): before, a cold call took 64 to 79 ms, of which 51 to 67 ms was the compile; after compiling at install, 10 to 16 ms; a warm call 2 to 4 ms either way. On Cloudflare a cold isolate also pays for starting esbuild-wasm, which local runs hide.

**Keeping plugins warm.** There is no warm-up cron. To decide whether one is needed, read the `plugin.call` lines on the deployed Worker (`wrangler tail`, or Workers Logs) over a normal day: if calls after a quiet spell show `cold` and their `facet` minus `handler` is a large share of what a person waits for (say over 200 ms), a cron that calls a cheap query of each installed plugin every few minutes would keep their isolates loaded. It would cost one supervisor and one facet call per plugin per run (Durable Object requests and Dynamic Worker requests and CPU, docs/deploy.md), and the loader still gives no guarantee: a warm id may start a new isolate anyway. If the cold calls are rare or cheap, leave it out.

## Enforcement

| Rule | Where | Test (negative case) |
|------|-------|----------------------|
| The test host map (`TEST_HTTP_ORIGINS`) is ignored unless `SPIKE_ROUTES` is `"1"` | `gateway.ts` `testOrigin` | "the test host map is ignored unless SPIKE_ROUTES is on" |
| Only granted bindings in `env` | `supervisor.ts` `#stubs` | "an ungranted stub is absent from env" |
| A stub allows only the methods of granted scopes | `stubs.ts` `admit()` (which runs `allow()`) at the top of every method | "a granted stub rejects methods outside the granted scopes", "HTTP.send is rejected for a plugin holding only http.read" |
| A stub works only while the call it was minted for runs | `stubs.ts` `admit()`, `supervisor.ts` `#calls` / `callState`, `previewCall` | `scripts/event-guard.test.ts`: "kept from an action ...", "kept from an event handler ...", "kept from a cron ..."; `scripts/call-limit.test.ts` (the 5-minute call time limit, issue #46) |
| No network from plugin code | `globalOutbound: null` | "fetch() from plugin code throws and reaches nothing" (the target is a real local server, so a working `fetch` would be recorded there) |
| `HTTP` reaches only allowlisted hosts | `gateway.ts` `prepareRequest` | "a host outside the allowlist is refused and receives nothing", "a wildcard entry covers subdomains only" |
| Credentials go only to their own hosts and are added by the kernel | `gateway.ts` | "a credential is only sent to its own hosts", "the plugin cannot set its own Authorization header" |
| Redirects are not followed | `redirect: "manual"` | "redirects are not followed to another host" |
| https on the default port, no user info | `gateway.ts` | "only https on the default port" |
| Every `requiresApproval` scope returns a ticket and performs nothing until approved | `stubs.ts` (`GATE.ask`, `GATE.publish`, `HTTP.send`, `APPROVALS.request`), `approvals.ts` | the per-scope test, driven by `scopes.json` |
| A decision happens once; rejected performs nothing | `ApprovalQueue.decide`, `decideApproval` | "a decided ticket cannot be decided again" and the per-scope test |
| Install and upgrade wait for approval | `install.ts` `requestInstall`, `requestUpgrade` | "install creates a pending ticket and does nothing until approved", "rejecting the install leaves nothing installed" |
| An upgrade that needs consent is refused without it | `PluginSupervisor.install` | "an upgrade that needs consent is refused without it" |
| An `http.write` ticket stores exactly the request that is sent | `HttpStub.send`, `gatewayFetch(..., expected)` | "the http.write ticket stores exactly the request that is sent", "http.send with a non-string header value is refused" |
| A queued gated request does nothing once the plugin no longer holds its scope | `approvals.ts` `stillGranted` | "a queued send does nothing once an upgrade removed its scope" |
| An upgrade approved against an older installed version is refused | `PluginSupervisor.install` (`fromHash`) | "an upgrade requested against an older version is refused once another upgrade was installed" |
| FakeCore works only in the test harness | `fake-core.ts` `fakeCore()` | "without FAKE_CORE_ON, the stubs use the real modules, and an approved email is not sent (no channel configured)" |
| `EVENTS.emit` only for types in `events.emits` | `EventsStub.emit` | "EVENTS.emit refuses an event type the manifest does not list" |
| `APPROVALS.get` and `list` see only tickets the plugin's own calls created | `ApprovalsStub` | "approvals.request queues an item ..." |

Every guard in this table was broken on purpose once, and the named test failed. The PR lists each mutation and the result.

## Resource limits (issue #15)

Every plugin Dynamic Worker is created with `limits: { cpuMs: 5000, subRequests: 500 }` (`PLUGIN_LIMITS` in `worker/kernel/plugin-limits.ts`), also passed to `getDurableObjectClass`. Per the Dynamic Workers "Custom resource limits" docs, the limits apply per invocation, `cpuMs` is CPU milliseconds (not wall time), `subRequests` counts outbound calls, and a Worker that reaches either throws an exception at once; where limits are given twice the lower applies. Plugins have no network, so every subrequest is a kernel stub call.

These are working assumptions: a handler is small glue, so 5 s of CPU is generous next to the 5 minute wall limit on stub use (`CALL_LIMIT_MS`, which mostly waits), and 500 stub calls covers a large import loop. Per-plugin overrides would come with a later minor version of the contract.

Local workerd does not enforce them: with `cpuMs: 200` a 600 ms busy loop completed, and with `subRequests: 20` a plugin made 120 stub calls. `scripts/plugin-limits.test.ts` therefore probes and skips those two checks with that reason; if a future workerd enforces, they start asserting that the call fails. Enforcement on Cloudflare is a post-deploy check (`docs/deploy.md` section 6).

## HTTP gateway

- The host check runs on the URL the plugin sent. The hostname is lowercased and a trailing dot is removed. `*.x.test` matches `a.x.test` and `a.b.x.test`, not `x.test` or `evilx.test`.
- Every request is first prepared by `prepareRequest`: checked, then normalized the way it will be sent. The URL is the WHATWG parser's output (tabs and newlines removed, `..` resolved, fragment dropped), headers are lower-cased with the dropped ones removed, and a header value that is not a string is refused. A credential appears as a placeholder in its header, `authorization: Bearer <credential NAME>` by default or for example `x-api-key: <credential NAME>` (contract 0.3, issue #14; docs/contract.md section 4, "Network"); the secret replaces it only when sending, and the placeholder replaces any value the plugin gave that header.
- `HTTP.get` is sent immediately. `HTTP.send` stores the prepared request (plus `purpose`) as an `http.write` ticket, and the title is built from the normalized URL; a request that could never be sent does not reach the queue. On approval the performer checks that the plugin still holds `http.write`, prepares the stored request again against the plugin's current manifest, refuses if the result differs from what was stored, and sends exactly that.
- The plugin's `Authorization`, `Proxy-Authorization`, `Cookie` and `Host` headers are dropped. A named credential is read from the vault (`worker/kernel/vault.ts`, encrypted in D1 since issue #4; the plugin cannot read it) and sent in the credential's header with its scheme, `Authorization: Bearer <secret>` unless the manifest names another (issue #14). Before sending, the gateway checks the header against the same refused list as the validator. `Set-Cookie` is removed from the response. The body comes back as `UntrustedText` with source `http`.
- **Test seam.** The tests cannot use the internet, and the manifest host pattern rejects `localhost` and IP addresses. So the gateway reads `TEST_HTTP_ORIGINS`, a JSON map from hostname to a local origin, but only when `SPIKE_ROUTES` is `"1"`, and only after every check above. The tests map the hosts a plugin must not reach (`evil.test`, `cdn.partner.test`, `evilcdn.partner.test`) to the same local server, so a missing check produces a request the server records, not a DNS error.

## Approval queue interface (for issue #4)

Storage: one SQLite Durable Object, `ApprovalQueue`, named `workspace`. Why a Durable Object and not D1: a Durable Object runs one request at a time against its own database, so moving a ticket from `pending` to a decision is one conditional `UPDATE` and cannot happen twice. It needs no separate migration tooling, and Workflows (issue #4) can call it like any other Durable Object. If the queue later needs cross-workspace queries, D1 can hold a read copy.

```ts
// worker/kernel/approvals.ts
class ApprovalQueue {
  create(input: { plugin: string; scope: string; title: string; request: unknown }): ApprovalTicket; // { status: "pending_approval", approvalId }
  get(id: string): Approval | null;
  list(filter?: { plugin?: string; state?: ApprovalState; limit?: number; pluginCreated?: boolean }): Approval[];
  decide(id: string, decision: "approved" | "rejected", by: { userId: string }, comment?: string): { changed: boolean; approval: Approval | null };
  setResult(id: string, result: { kind: "untrusted_data"; value: unknown; source: "http" | "plugin" }): Approval | null;
}

// Decide once, then perform. 404 unknown id, 409 already decided.
decideApproval(env, id, "approved" | "rejected", { userId }, comment?): Promise<{ status: 200 | 404 | 409; approval }>;

type Approval = {
  approvalId: string; plugin: string;
  scope: string;           // "gate.send", "gate.publish", "http.write", "approvals.request", "kernel.install", "kernel.upgrade"
  title: string;
  request: unknown;        // the exact request: what is performed, and what the approver sees
  state: ApprovalState;    // contract types.ts; only "pending", "approved", "rejected" are used so far
  createdAt: string; decidedAt?: string; decidedBy?: { userId: string };
  comment?: UntrustedText; // source "approver_comment"
  result?: UntrustedData;  // set after an approved ticket was performed; value.ok says whether it worked
};
```

What happens on approval is a table in `approvals.ts` (`PERFORMERS`), keyed by `scope`. For a scope with no entry, the ticket is approved, nothing runs, and the result says so. `scripts/loader.test.ts` checks that the gated-scope tests cover exactly the scopes with `requiresApproval` in `scopes.json`, so a new gated scope fails the tests until it has a performer and a test.

Issue #4 extended this queue: Workflow waits, expiry, `changes_requested`, approvers, notifications, `approvalDecided`, and the shell's view with its digest. See docs/kernel.md section 9. Still open from this list: a separate state for "approved, but performing it failed" (today `approved` with `result.value.ok === false`).

## Test-only parts

- Routes under `/test` (`test-routes.ts`) have no authentication. `index.ts` serves them only when `SPIKE_ROUTES` is `"1"`, the same gate as `/spike`. A test starts a second kernel without it and checks every `/test` route is `404`. `workers_dev` and `preview_urls` stay `false`.
- `POST /test/plugins/<name>/swap` calls the supervisor directly, skipping the queue, to test the supervisor's own consent guard.
- `FakeCore` is a call log for tests. Since issue #4 every stub is backed by a real kernel module (docs/kernel.md); with FakeCore on, the stubs also log their calls there, and it is the sink of the test outbound channel (binding `OUTBOUND`), so an approved email is recorded there and nothing is sent. It works only when both `SPIKE_ROUTES` and `FAKE_CORE_ON` are `"1"` (set by the harness, never in `wrangler.jsonc`).
- `TEST_HTTP_ORIGINS` (above).

## Rules

- Every code change waits for sign-off: install is `kernel.install`, and every upgrade is `kernel.upgrade`, even one that needs no new consent. Consent is an extra requirement checked by the supervisor.
- Credentials are sent as `Authorization: Bearer <secret>` by default. A credential may name another header and scheme.
- All pending migrations of one install or upgrade run in one transaction (all or nothing). `docs/contract.md` section 2 says so. The record is still per migration.
- The kernel's install and upgrade tickets stay hidden from `APPROVALS.get` and `list`.

## Working assumptions
- One supervisor per plugin name in one workspace. Multi-workspace naming comes with identity (pillar 1).
- The owner connects a credential with `POST /test/plugins/<name>/credentials`. The real vault (pillar 1) will replace the supervisor table.

## Not verified

- Anything on deployed Cloudflare. Miniflare is not a hardened sandbox, so these tests prove the API contract, not the production isolation boundary.
- That the Durable Object SQL API refuses `ATTACH` or transaction statements in a migration (the validator rejects them; the loader does not rely on it but did not test the runtime either).
- `events` and `crons` handlers are checked against the manifest, but nothing delivers events or runs crons yet.
- That the limits below are enforced. They are set, but local workerd does not enforce them (see Resource limits).
- Two upgrades of one plugin approved at the same moment. `blockConcurrencyWhile` serializes them and `fromHash` makes the second one fail (tested one after the other, not concurrently).
- Large bundles near the 1 MiB limit stored in a ticket row.
- Server timing on deployed Cloudflare (issue #266): the split, how often a call is `cold` after a quiet spell, and what starting a sandbox from stored code costs there. Locally the loader keeps an isolate per id for the whole run, so a cold call was made with a test-only salt on the loader id (`POST /test/plugins/<name>/cool`).
- Stored compiled code near the limits: a bundle of about 1 MiB in `_os_install` plus its compiled output in `_os_code` (separate rows, each under the 2 MB row limit).
