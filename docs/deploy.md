# Deploy (issue #17)

How opensignoff goes to Cloudflare, what stops a bad deploy, and the exact commands the owner types for the first one.

| Path | What it is |
|------|------------|
| `scripts/setup.ts` | `npm run setup`: install or update with one command (section 5) |
| `scripts/deploy.ts` | `npm run deploy`: tests, checks, `wrangler deploy` |
| `scripts/predeploy-check.ts` | `npm run predeploy:check`: the checks alone, no Cloudflare login needed |
| `scripts/gen-contract-digest.ts` | Writes `contract/digest.ts`, the digest of `contract/v0` |
| `contract/digest.ts` | Generated, committed. Imported by the shell and by the kernel. |
| `src/shell/contract-check.ts` | The shell's comparison of its digest with the kernel's |
| `scripts/probes/pbkdf2.ts`, `pbkdf2.jsonc` | A throwaway Worker for the PBKDF2 probe (section 6) |
| `scripts/probes/durable-schema.ts`, `durable-schema.jsonc` | A throwaway Worker for the Durable Object schema probe (section 6) |
| `scripts/deploy.test.ts` | Tests (part of `npm test`) |

## 1. The contract digest

The shell and the kernel each bundle their own copy of `contract/v0`: the shell reads consent text and `requiresApproval` from `scopes.json` and validates bundles with `validate.ts`. `dist/` is not in git, so a shell built before a contract change could be served by a newer kernel and show an approver the wrong consent text.

- `scripts/gen-contract-digest.ts` hashes every file in `contract/v0` (paths sorted, CRLF read as LF) with SHA-256 and writes the hex value to `contract/digest.ts`. `npm run build` regenerates it before building the shell, so the shell bundle carries the digest of the contract it was built from. The Worker imports the same file when Wrangler bundles it. It also regenerates `worker/kernel/contract-text.ts` (`scripts/gen-contract-text.ts`), the contract text `get_contract` serves.
- The kernel sends its digest in the `x-opensignoff-contract` header on every `/api` answer, refusals included (`worker/kernel/api.ts`).
- The shell sends its own digest in the same header on every request. The kernel refuses a POST or DELETE whose header names another digest (`409 contract.mismatch`); a request without the header (curl, an MCP client) is not affected.
- The inbox (`src/shell/approvals.ts`) compares the kernel's digest with its own after loading the queue. When they differ, or the kernel sent none, every card lists the reason under "Approve is not offered because:", a notice at the top says the same, only Request changes and Reject are offered, and an Approve submitted anyway is refused in the shell before it reaches the kernel.
- `scripts/deploy.test.ts` checks that `contract/digest.ts` is current, that a changed consent text or `requiresApproval` changes the digest, that `dist/` contains it, the three inbox cases (same, different, missing digest), and the kernel's header and 409.

## 2. What `npm run deploy` does

1. `npm test`, which builds the shell first. With `--skip-tests`: the build and both typechecks only.
2. Writes `wrangler.deploy.json` (gitignored, removed when the script ends) next to `wrangler.jsonc`: the same config, with `workers_dev` true only when `--workers-dev` was passed. When `deploy.local.json` exists (section 4), it also adds the two hosts as the Worker's custom domains and the `APP_HOST`, `PUBLIC_ORIGIN` and `SITE_ORIGINS` vars (section 8) and, for an instance other than `opensignoff`, every account-wide name derived from it (section 4, "Instance"). Wrangler deploys from this file, so if Wrangler writes a provisioned D1 id back into its config, it lands there and not in git.
3. The pre-deploy checks (section 3) on `wrangler.jsonc`, on `wrangler.deploy.json` and on `dist/`. The script prints the instance's names: Worker, database, Workflows, rate-limit ids.
4. For an instance other than `opensignoff`: read-only `wrangler d1 list --json` and `wrangler workflows list --json` (every page), refusing a clash (section 3). A failed lookup stops the deploy.
5. `wrangler secret list`: stops when `VAULT_KEY` or `SETUP_TOKEN` is not set on the Worker, or when a secret is named like a test-only switch. Then `wrangler kv namespace list` (issue #406): stops when the KV namespaces cannot be listed (the login or API token needs the "Workers KV Storage Edit" permission), and when `<worker name>-oauth-kv` already exists, names it by id in `wrangler.deploy.json` (section 2, "OAuth for MCP clients").
6. `wrangler deploy --config wrangler.deploy.json`. The script accepts only `--workers-dev`, `--dry-run`, `--skip-tests` and `--new-worker` and passes nothing else to Wrangler: no `--var`, no `--define`, no `--keep-vars`. Without `--keep-vars`, Wrangler removes any var that is not in the config, including one added in the dashboard.

`npm run deploy -- --dry-run` runs everything except the account lookups, the secret check and the upload and needs no login. It was run for this PR (section 7).

**No D1 migration step.** The kernel applies its own schema the first time an isolate uses the database (`worker/kernel/schema.ts`, docs/kernel.md section 1). There are no migration files for `wrangler d1 migrations apply`, and adding them would make a second source of the schema.

**Wrangler `build.command` is not used**, because `scripts/harness.ts` starts the Worker through Wrangler for every test file and would run it each time.

## 3. What the checks refuse

`npm run predeploy:check` (add `-- --workers-dev` to check that variant; add `--account` for the account lookups below, which need a Cloudflare login):

- `SPIKE_ROUTES`, `FAKE_CORE_ON`, `TEST_TIME_SCALE`, `TEST_HTTP_ORIGINS`, `TEST_EMIT_LIMIT`, `TEST_CALL_LIMIT_MS` or `TEST_GATEWAY_TIMEOUT_MS` anywhere in the parsed config: as a var, a define, in an `env` section, or inside any string. They turn on routes that run caller-supplied code, the fake core, scaled time, redirected HTTP, a lowered emit limit and a lowered call time limit and a lowered gateway timeout. The kernel ignores all but the first unless `SPIKE_ROUTES` is `"1"`, but none belongs in a deploy.
- `workers_dev` not `false` in `wrangler.jsonc`; in the deploy config, `workers_dev` not matching the `--workers-dev` flag; `preview_urls` not `false` in either.
- `secrets.required` without `VAULT_KEY` and `SETUP_TOKEN`; `assets.directory` not `./dist`; `assets` without `"binding": "ASSETS"` and `"run_worker_first": true` (files served before the Worker would reach the public host, issue #374).
- `keep_vars` other than false (a var set in the dashboard, a test switch for example, would survive every deploy, and `wrangler secret list` does not show vars); any `env` section; `CLOUDFLARE_ENV` set in the environment (Wrangler would deploy that env section even though the script passes no `--env`).
- In `wrangler.jsonc`: `routes`, `route`, `APP_HOST`, `PUBLIC_ORIGIN` or `SITE_ORIGINS` anywhere, any var at all (the allowlist `COMMITTED_VARS` is empty; a new var is added there in a reviewed change), a D1 `database_id`, or a `name`, D1 `database_name`, Workflow name or rate-limit `namespace_id` other than the default instance's (`opensignoff`, `opensignoff`, `approval-workflow`, `approval-ticket`, `plugin-workflow`, `event-delivery`, `7801`, `7802`, `7803`, `7804`; pinned as `DEFAULT_NAMES` in `scripts/predeploy-check.ts`).
- In `wrangler.jsonc`: `kv_namespaces` other than exactly `{ "binding": "OAUTH_KV" }` (an id would bind every instance to one namespace; issue #406).
- `deploy.local.json` (section 4) tracked by git or not ignored; unknown keys; the old `workerName` key (replaced by `instance`); a malformed `instance`; the old `publicOrigin` key (replaced by `publicDomain`, issue #374); an `appDomain` without a `publicDomain` or the reverse, or the two the same; a bad `appDomain` or `publicDomain`; either one a bare two-label domain (`example.com`), a `www.` host, or a host of the main site's origins (`siteOrigins`, given or detected), since the two hosts are never the main site; a `siteOrigins` entry that is not `https://` and a bare host; `--workers-dev` together with a custom `appDomain`, a `*.workers.dev` `appDomain` without it, or `--workers-dev` with no `appDomain`; an `instance` other than `opensignoff` without `--new-worker`, or `--new-worker` without one.
- With `--account`, and in every real deploy of an instance other than `opensignoff` (issue #124): a Workflow name of the instance that the account has under another Worker; the instance's database (`<instance>-db`) existing while no Workflow of the instance does, that is, before the instance was ever deployed. D1 does not say which Worker uses a database, so a database that is there before the first deploy may be another project's and is refused; a redeploy passes because the instance's own Workflows show the database is its own. Tests decide these refusals from injected data (`accountClashProblems`) and never call Cloudflare.
- `contract/digest.ts` out of date with `contract/v0`; `dist/` missing; `dist/` without the current digest (a stale shell).

At deploy time, also a Worker secret named like a test-only switch, and a missing required secret.

## 4. Decisions in this PR

**`workers_dev`.** `wrangler.jsonc` keeps `workers_dev` and `preview_urls` false. With no custom domain and no route, a Worker deployed that way has no URL at all, and Claude's connector needs a public HTTPS hostname. The npm scope and domain are not registered yet (CLAUDE.md section 7), so the first deploy needs workers.dev. It is an explicit flag: `npm run deploy -- --workers-dev`. The flag must be passed on every deploy: a deploy without it turns workers.dev off again. The `/spike` and `/test` routes stay unmounted either way, because `SPIKE_ROUTES` is never set (a post-deploy check in section 5 confirms the 404).

**`deploy.local.json`, never `wrangler.jsonc`.** The business domain must never be committed (CLAUDE.md section 7), so a route in `wrangler.jsonc` is refused. Settings for one install live in `deploy.local.json` in the repo root. It is gitignored and the pre-deploy check refuses it if git tracks it or does not ignore it. Every key is optional; without the file, or with `{}`, the deploy is exactly as before:

```json
{ "instance": "example-crm", "appDomain": "crm.example.com", "publicDomain": "go.example.com", "email": true }
```

`npm run setup` writes it on the first run (section 5); `email` (issue #398) adds the Cloudflare Email Service binding `EMAIL` to the deploy (section 5, step 10); `backupBucket` (issue #428, `true` or `false`, never asked: add it by hand) adds the built-in backup bucket `BACKUP_BUCKET` (section 5, step 2, "Backups").

**App host and public host (issue #374).** `appDomain` and `publicDomain` are two subdomains of the business's domain, and come together or not at all (section 8 says why there are two). With both, `npm run deploy` writes `routes` with exactly these two as `custom_domain` entries and the vars `APP_HOST`, `PUBLIC_ORIGIN` (`https://<publicDomain>`) and `SITE_ORIGINS` (the optional `siteOrigins`, or detected from `publicDomain`) into the temporary `wrangler.deploy.json`, and deploys without `--workers-dev`. The two must differ, and neither is the main site, which the deploy never touches. The old `publicOrigin` key (the main site, reached through a forward) is refused with a message. The app answers only on `APP_HOST` and fails closed without it, so a workers.dev deploy names its host: `{ "appDomain": "<instance>.<your-subdomain>.workers.dev" }` with `--workers-dev`, which writes `APP_HOST` only (no route, no public host). With no `publicDomain`, the Worker has no `PUBLIC_ORIGIN`: every page a plugin checks or asks to publish is then refused with `page.origin` ("The public address of this workspace is not configured yet ...") and no ticket is made (issue #76), and no public route answers.

**Instance (issue #124).** Several installs can share one Cloudflare account. `instance` (1 to 40 lower-case letters, digits and hyphens, starting with a letter and not ending with a hyphen; default `opensignoff`) names every account-wide resource of an install:

| Resource | Default instance `opensignoff` (today's names) | Any other instance, for example `example-signoff` |
|---|---|---|
| Worker | `opensignoff` | `example-signoff` |
| D1 database | `opensignoff` | `example-signoff-db` |
| R2 bucket (the workspace's files, issue #262) | `opensignoff-files` | `example-signoff-files` |
| R2 bucket for backups (only with `backupBucket`, issue #428) | `opensignoff-backups` | `example-signoff-backups` |
| KV namespace (OAuth sign-in for MCP clients, issue #406) | `opensignoff-oauth-kv` | `example-signoff-oauth-kv` |
| Workflows | `approval-workflow`, `approval-ticket`, `plugin-workflow`, `event-delivery` | `example-signoff-approval-workflow`, and so on |
| Rate-limit namespace ids | `7801` to `7804` | a block of ten picked by a hash of the name, in 100000 to 999999 |

The default is a special case, not the formula: it keeps exactly the names the live deploy was made with, so that deploy keeps its database, Durable Objects and secrets, and `wrangler.jsonc` must keep those names (section 3). The 40-character cap keeps the longest derived name, `<instance>-approval-workflow`, inside Cloudflare's 64-character limit for Workflow names. The subdomain is not derived: on workers.dev it follows the Worker name (`https://<instance>.<your-subdomain>.workers.dev`); on a custom domain it is `appDomain`, chosen freely (`app.` is a good default).

Secrets and Durable Object state belong to the Worker, so an instance other than `opensignoff` starts with no secrets and an empty approval queue, plugin supervisors and plugin databases. `instance` must not be the name of an existing Worker on the account that is not this install: `wrangler secret put --name <instance>` and the deploy would take that Worker over (`npm run setup` refuses a name the account's Workers list already has; by hand, check the Workers list in the dashboard first). That is right for a separate install and wrong for the live one, so the deploy stops unless `--new-worker` is passed, on every deploy of that instance; `--new-worker` with the default instance is refused too.

**Rate-limit ids.** A rate limit's `namespace_id` is a positive integer unique in the account; two bindings with the same id share counters, even across Workers (Cloudflare's Rate Limit binding docs). Cloudflare offers no way to list the ids in use, so neither a lookup nor a choice in the file could be checked. The ids are therefore derived: FNV-1a of the instance name picks one of 90,000 blocks of ten ids between 100000 and 999999 (`instanceRateLimitBase` in `scripts/predeploy-check.ts`), far from the default's `7801` to `7804`. The same name always gets the same ids, so a redeploy keeps its counters, and the file has nothing to get wrong. The risk left: two instance names on one account can hash to the same block, about 1 in 90,000 for a pair, and they would then share the approximate per-location form gate (the exact per-form and deploy-wide caps are D1 counters, per database, and stay separate). The deploy prints the ids; if two instances on one account ever show the same ones, rename one.

**Clash check.** For an instance other than `opensignoff`, the deploy (and `npm run predeploy:check -- --account`) lists the account's D1 databases and Workflows read-only and refuses a Workflow name of the instance that belongs to another Worker, or the instance's database existing before the instance was ever deployed (section 3). So a new instance does not pre-create its database: its first deploy creates `<instance>-db` (section 5, step 2).

**D1 id.** No `database_id` is committed, and none needs to be supplied. Wrangler 4.170.0 resolves a D1 binding with a `database_name` and no id itself: it reuses the database the deployed Worker is already bound to, otherwise connects to the database with that name (`opensignoff`, or `<instance>-db`), otherwise creates it (Wrangler's provisioning code, `D1Handler`). A D1 database id is not a secret: it is useless without an API token for the account, and committing it would be safe. It is still left out, because a committed id would point every fork of this public repo at the owner's database and fail their deploys. Recommendation: commit nothing, create the database by name (step 2 below). Creating it ahead is for the default instance only; another instance lets its first deploy create `<instance>-db`, because the clash check refuses a database that exists before the instance was ever deployed (section 4, "Clash check"). The pre-deploy check refuses a `database_id` in `wrangler.jsonc`: an id would pin every instance to one database, whatever its name.

**Secrets.** Wrangler refuses the first deploy of a Worker whose `secrets.required` are not set, and `wrangler secret put` for a Worker that does not exist yet creates an empty placeholder Worker of that name to hold them. So the secrets are set first (step 3), then the deploy replaces the placeholder.

## 5. First deploy: the owner's commands

**One command (issue #384).** From a fresh clone of a release tag (section 11):

```sh
npm ci
npm run setup
```

`npm run setup` (`scripts/setup.ts`):

1. Logs in to Cloudflare (`wrangler login`) when `wrangler whoami` says it is not; with several accounts it asks which, once.
2. First run only (issue #398), each with a default that Enter accepts:
   - **Hosts:** `crm.<domain>` for the app and `go.<domain>` for public pages, never the domain itself, `www` (the checks of section 3) or a host that already resolves (Wrangler replaces an existing DNS record without asking when its output is not a terminal); `n` takes two host names of your own. With no domain on the account the app is at `<name>.<your-subdomain>.workers.dev` (no public pages).
   - **Worker name** (`instance`, section 4): suggested from the app host (`crm.example.com` gives `example-crm`). A name the account already has is refused, so setup never takes over another Worker.
   - **Email:** "Send email through Cloudflare Email Service? [y/N]" (step 10).

   It writes `deploy.local.json` once. Keys already in it are not asked.
3. Sets `VAULT_KEY` and `SETUP_TOKEN` only when the Worker lacks them, piped into `wrangler secret put` (never in a command line or a file). For `VAULT_KEY` it asks "Moving from another install? Paste its vault key, or press Enter for a new one" without echoing what you paste. A new key is fine for a move: a backup carries its deploy's vault key sealed under the backup key, and a restore takes it over (docs/kernel.md section 34, issue #392), so the backup key is the only key a move needs. Backups are signed with a key derived from the backup key (issue #425), so a restore checks them with the key typed, whatever `VAULT_KEY` the new deploy has; backups made before signing was added are refused. Each value set is printed once, and setup waits for Enter so you save them before the deploy output; Ctrl+C there does not stop setup (to copy, select the text, which copies in Git Bash, or press Ctrl+Insert). A pasted vault key is not printed again. If setup is killed at a question and the terminal stops showing what you type, run `stty sane`. A secret that is already set is never replaced, and a secret list that fails for any reason other than "Worker not found" stops before anything is set.
4. Runs `npm run deploy` (section 2) with the shell build instead of the test suite: a release tag was tested before it was made. Wrangler creates the D1 database and the R2 bucket by name when they are missing; R2 must be enabled on the account once (setup says so when it is not).
5. Checks the hosts (the app's `/` is `200`, `/api/me` `401`, `/spike/compile` `404`; the public host's `/api/me` `404`), retrying for about three minutes while a new certificate is issued, and prints the address with the setup link (`/#/setup`, for the first Owner). Continue at step 6 below.

**Update:** back up first (Settings, Backups, Back up now; docs/kernel.md section 34), then `git fetch --tags && git checkout <newer tag> && npm ci && npm run setup`. `npm ci` installs exactly the dependencies the tag's lockfile names: a release can add or change one, and setup only builds and deploys. Setup asks nothing, keeps `deploy.local.json`, the secrets and the data, and deploys. It runs no tests (a release tag was tested in CI before it was made, `.github/workflows/test.yml`), so it warns when the checkout is not a release tag or a tracked file changed (issue #428); `main` between tags is not a release. An update migrates the database forward. An older tag does not run on a database a newer one has migrated (every request answers 503 until the newer version is deployed again), so the way back to an older tag is a restore of the backup made before the update into a fresh install of that tag. `npm run setup -- --dry-run` makes no Cloudflare call: it needs `deploy.local.json` and builds and bundles only.

The steps below are what setup runs, by hand.

Written for **Git Bash** on Windows (or a macOS or Linux terminal), from the repo root. Windows PowerShell 5.1 breaks the quoting and pipes used below (step 3) and the single-quoted JSON arguments in section 6. Steps 1, 2 and 4 can ask questions (login, the workers.dev subdomain). If a question does not appear in Git Bash's own window (mintty), Wrangler may have taken a default answer without asking; run that command again from Windows Terminal with a Git Bash tab.

These steps install the default instance, `opensignoff`. **For a second install on the same account** (issue #124): first create `deploy.local.json` with `{ "instance": "<instance>" }` (plus `appDomain` and `publicDomain` for your own domain, or `appDomain` set to `<instance>.<your-subdomain>.workers.dev` on workers.dev), skip step 2 (the first deploy creates `<instance>-db`; a database that is already there is refused), add `--name <instance>` to both `secret put` commands in step 3 (without it they would overwrite the live `opensignoff` Worker's `VAULT_KEY` and `SETUP_TOKEN`), in step 4 run `npm run predeploy:check -- --workers-dev --account` and `npm run deploy -- --workers-dev --new-worker` (`--new-worker` goes on every deploy of that instance; `predeploy:check` does not take it). The URL is then `https://<instance>.<your-subdomain>.workers.dev`.

No password, setup token or MCP token is ever typed into a command line, so none ends up in the shell history. The setup token is generated and piped straight into Wrangler (step 3); passwords, the setup token and MCP tokens are typed into and shown by the shell's own pages (steps 6 to 8, issue #29); the MCP token for Claude Code is read with `read -rs` (nothing echoed) and unset (step 9).

1. Install and log in. The login opens a browser; nothing is written to the repo.

   ```sh
   npm ci
   npx wrangler login
   npx wrangler whoami
   ```

2. Create the database.

   ```sh
   npx wrangler d1 create opensignoff --update-config=false
   ```

   `--update-config=false` stops Wrangler from offering to write the new database id into `wrangler.jsonc` (its default answer is yes), which would put the id in a tracked file. The deploy finds the database by name.

   Optional: `--location weur` (or `eeur`, `apac`, `oc`, `wnam`, `enam`) to place it near you. Skipping this step also works: the first deploy creates it.

   **Files (issue #262).** The workspace's files live in an R2 bucket, binding `FILES`, named `opensignoff-files` (`<instance>-files` for another instance). R2 must be enabled on the account once: in the dashboard, R2 Object Storage, then accept the terms (R2 has a free tier, but enabling it asks for a payment method). The bucket itself needs no command: like the database, Wrangler 4.170.0 connects to the bucket with that name and creates it when it is missing (its provisioning code, `R2Handler`). To create it ahead: `npx wrangler r2 bucket create opensignoff-files`. Without R2 enabled the deploy fails at provisioning. The bucket stays private: files reach the public only through the Worker (docs/kernel.md section 25).

   **OAuth for MCP clients (issue #406).** The OAuth authorization server keeps its state in a KV namespace, binding `OAUTH_KV` (docs/mcp.md section 2). No id is committed and no command is needed: Wrangler 4.170.0 creates the namespace on the first deploy, named `<worker name>-oauth-kv` (its provisioning code, `KVHandler` and `autoProvisionedResourceName`), and on later deploys inherits it from the deployed Worker's `OAUTH_KV` binding. KV needs nothing enabled on the account. Wrangler gets two cases wrong, so every real deploy (any instance) runs `wrangler kv namespace list` before it uploads:
   - When the login or API token lacks KV permission, Wrangler only warns and may deploy without the binding, which would leave OAuth broken unnoticed. A failed list stops the deploy and says the token needs "Workers KV Storage Edit".
   - When a first deploy failed after Wrangler created the namespace (R2 not enabled, for example), the retry cannot inherit it and creating the same name again is refused. A namespace of that name that already exists is therefore named by id in the generated `wrangler.deploy.json` (never in `wrangler.jsonc`), so the retry uses it.
   A Worker that still runs without the binding answers 503 on every OAuth route and logs that `OAUTH_KV` is missing.

   **Backups (issue #351, optional).** The built-in backup destination is a second R2 bucket, binding `BACKUP_BUCKET`, off by default. To use it, add `"backupBucket": true` to `deploy.local.json` (section 4) and deploy (or run `npm run setup` again). The deploy binds the bucket `opensignoff-backups` (`<instance>-backups` for another instance), and Wrangler creates it when it is missing, as it does the files bucket; `wrangler.jsonc` is never edited for it, and the pre-deploy check refuses a second bucket there (issue #428). It must be in the same Cloudflare account as the Worker: a binding cannot reach another account's bucket. For a copy away from this account, install a plugin that holds `backup.destination` instead. Either way an Owner then creates the backup key and approves the destination in Settings, Backups (docs/kernel.md section 34). Backups run from the existing minute cron (`triggers.crons`, `* * * * *`); there is no other trigger to set. A backup holds no passwords and no sign-in provider links: after a restore, everyone but the Owner who restored needs a new invite, whether password sign-in is on or off (the report lists them). Every part in the bucket is already encrypted, so the bucket needs no settings of its own; do not add an object lifecycle rule that deletes parts, as retention deletes whole backups itself.

3. Set the two secrets. Each value is generated locally and piped straight into Wrangler; neither touches the repo or a file.

   ```sh
   # VAULT_KEY: 32 random bytes, base64. Not shown anywhere.
   node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put VAULT_KEY

   # SETUP_TOKEN: needed in step 6, and kept for good: it is also the recovery key that resets an Owner's sign-in (section 10). It is printed once; copy it to your password manager and keep it safe.
   T=$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('base64url'))"); echo "SETUP_TOKEN: $T"; printf %s "$T" | npx wrangler secret put SETUP_TOKEN; unset T
   ```

   The first `secret put` says the Worker does not exist and creates a placeholder named `opensignoff` to hold the secret. That is expected. For another instance, every `secret put` here takes `--name <instance>` (the commands read the Worker name from `wrangler.jsonc` otherwise, which is the live `opensignoff`).

   Optional: to keep a copy of `VAULT_KEY` (it encrypts the stored plugin credentials; if it is lost, those credentials must be entered again), generate it into a variable the same way as `SETUP_TOKEN`, print it once and store it in your password manager.

4. Check and deploy. With your own domain, put the two hosts in `deploy.local.json` (sections 4 and 8) and run both commands without `--workers-dev`. On workers.dev, the app answers only on its own host (issue #374), so first write that host into `deploy.local.json` (find your subdomain in the dashboard under Workers, or let the first `wrangler deploy` ask for one): `{ "appDomain": "opensignoff.<your-subdomain>.workers.dev" }`.

   ```sh
   npm run predeploy:check -- --workers-dev
   npm run deploy -- --workers-dev
   ```

   The deploy runs the full test suite first (about three minutes). If the account has no workers.dev subdomain yet, Wrangler asks you to pick one. At the end Wrangler prints the URL, `https://opensignoff.<your-subdomain>.workers.dev`. Below it is `$B`:

   ```sh
   B=https://opensignoff.<your-subdomain>.workers.dev
   ```

5. Open the shell: open `$B/` in a browser. It shows the sign-in screen. (The manager's header and 404 checks for this deploy are in section 6.)

6. Create the first Owner. On the sign-in screen click **Set up the workspace** (or open `$B/#/setup`). Paste the `SETUP_TOKEN` from step 3, enter your name and email, choose a password of 12 or more characters, type it again and click **Create the Owner**. You are signed in as the Owner.

   This works only while the workspace has no users. A second try says the workspace already has an owner. The session cookie is `__Host-`, `Secure`, `SameSite=Strict`; **Sign out** is at the top right of every page.

7. Invite a second person. Demo 2 needs one: the named approver. Open **Team**, fill in **Invite someone** (name, email, role) and click **Create invite code**. The page shows the address to open (`$B/#/invite`) and a one-time invite code. Send both to the person privately, for example through a password manager, then click **Done, hide the code**. The code is not shown again. It works once and for 72 hours; if it is lost or expires, click **New invite code** on their row (the old code stops working).

   The person opens `$B/#/invite`, pastes the code, chooses a password and is signed in.

8. Create an MCP token for the user Claude should act as (yourself, the Owner, here). Open **AI apps**, then **Connect an app**, choose the user under **Acts as**, enter a name such as `Claude` and click **Create the token**. The token is shown once: copy it to your password manager, then click **Done, hide the token**. The page also shows the server URL, `$B/mcp`. To stop access later, open **Change or disconnect** on the app, then **Disconnect**, then **Disconnect now**.

9. Connect Claude (docs/mcp.md section 6).

   - Claude Code (the token is read without echo, so it is not in the history):

     ```sh
     read -rsp "MCP token: " OS_MCP; echo
     claude mcp add --transport http opensignoff $B/mcp --header "Authorization: Bearer $OS_MCP"; unset OS_MCP
     claude mcp list
     ```

   - Claude, as a custom connector (the token card in the shell shows the same steps and has a button to copy the token and one to copy the address): in Claude, open Customize, then Connectors, and add a custom connector; paste the server address, `$B/mcp`; for "Sign-in method" choose "API key"; for "Send as" choose "Authorization: Bearer"; paste the token alone, without the word Bearer. Where the dialog has "Request headers" instead, the header name is `Authorization` and the value is `Bearer ` followed by the token, sent exactly as typed. Both forms are taken from Claude's connector documentation, read 2026-12-11 and again on 2026-12-12; it says a Free plan allows one custom connector and does not say whether the phone apps can add one. Neither form has been tried against a deployed kernel yet (docs/mcp.md section 6).

   Then ask Claude to read the contract and build a plugin; approve the install in the shell's inbox (`$B/#/approvals`).

10. Email (issue #156, optional). `wrangler.jsonc` carries the Cloudflare Email Service binding `EMAIL` **commented out**, because Cloudflare's Wrangler configuration page (Email bindings) says: "Before you can bind an email address to your Worker, you need to enable Email Routing and have at least one verified email address." A deploy with the binding can fail on an account without them. To turn email on:
    1. In the Cloudflare dashboard, enable Email Routing and verify one destination address.
    2. Onboard the sending domain: **Compute** > **Email Service** > **Email Sending** > **Onboard Domain** (Cloudflare adds the SPF, DKIM, DMARC and bounce records; Workers Paid; the domain must use Cloudflare DNS). Until then Email Service sends only to the account's verified addresses.
    3. Answer `y` to setup's email question, or on an install that has `deploy.local.json` already, set `"email": true` there, and run `npm run setup`. The deploy adds the binding; `wrangler.jsonc` keeps it commented, so a newer tag checks out cleanly. If a deploy fails on the binding, set `"email": false` until step 1 is done.
    4. As the Owner, open **Settings**, **Business** in the shell and set both parts: the business name and address (every email carries them in its footer), and under **Email sender** the from address on that domain, with an optional from name and reply address (issue #214; the route is `POST $B/api/settings/email`). The same part says "Email channel: connected" once the binding is deployed (`GET $B/api/settings/email`: `connected: true`, `carrier: "cloudflare-email"`). Until both are set, a campaign email is refused when it is asked for (`campaign.no-business`, `campaign.no-sender`).

Later deploys: `npm run deploy -- --workers-dev` again (another instance: `npm run deploy -- --workers-dev --new-worker`). Secrets stay; the database is found again. To rotate a secret: `npx wrangler secret put <NAME>` on the deployed Worker (another instance: add `--name <instance>`, or the command changes the live `opensignoff` Worker's secret). Changing `VAULT_KEY` makes stored plugin credentials unreadable; enter them again after. It also breaks every unsubscribe link already sent (the page still says unsubscribed but nothing is withdrawn) and empties the suppression list in effect; do not change `VAULT_KEY` once marketing email has gone out. To move to another key, restore a backup into a deploy with the new key instead: the restore takes the old key over as an extra key, so the lists and the links keep working (docs/kernel.md section 34). If you change `VAULT_KEY` by hand anyway, backups stop until an Owner replaces the backup key (Settings, Backups): the key backups are signed with is kept in the vault, sealed under `VAULT_KEY`.

## 6. Post-deploy checks (manager, with the owner's login)

Run from the repo root in Git Bash after step 4. Record the results in the files named.

**The deploy itself.** `$B` is the URL from step 4.

```sh
curl -s -D - -o /dev/null $B/api/plugins | grep -i x-opensignoff-contract   # same value as contract/digest.ts
curl -s -o /dev/null -w "%{http_code}\n" -X POST $B/spike/compile          # 404: test routes are off
curl -s -o /dev/null -w "%{http_code}\n" $B/test/plugins                    # 404
```

**Plugin resource limits (issue #15).** `PLUGIN_LIMITS` (5000 ms CPU, 500 subrequests) is set on every plugin Worker but local workerd does not enforce it. The probe plugin is the real bundle in `scripts/probes/limits-probe/` (manifest, ui.json, one migration, `worker.ts`; scope `crm.contacts.read`; actions `quick`, `burn`, `spam`). Test routes are 404 on a deploy, so use the MCP tools (a Claude Code session connected as in step 9; the token stays out of the command line as in section 5):

1. Read the four files of `scripts/probes/limits-probe/` and pass them as the `bundle` of `request_install` (keys `manifest.json`, `ui.json`, `migrations/0001_init.sql`, `worker.ts`). Nothing is installed by that call.
2. The owner approves the ticket in the shell's approval inbox.
3. `call_plugin_action` `limits-probe` `quick` with `{}`: expect `{ok:true}`.
4. CPU. The loop is bounded by iteration count, not by the clock: on deployed Workers the clock does not advance during synchronous code, so a clock loop would only stop at the platform's own 30 s CPU limit and prove nothing about 5 s. Calibrate: call `burn` with `{"o":{"n":20000000}}` and time the call from the client (the plugin's own `ms` can read 0). Suppose it takes T seconds of mostly CPU; then scale `n` to about 2 x 5 / T x 20000000 (roughly 10 s of CPU) and call again. If the first call already fails, halve `n` until one completes, then scale. Expected: the scaled call fails with an error at roughly 5 s, well before 30 s. If it completes, the limit is not enforced; if it fails only near 30 s, the limit is not 5 s. Record the result in docs/loader.md.
5. Subrequests: call `spam` with `{"o":{"count":600}}`. Expected: an error rather than `{done:600}`. Try `{"o":{"count":100}}` first: it must complete.
6. `quick` still works afterwards.

Afterwards, uninstall the probe with its data deleted (Plugins, open the plugin, "Permissions, log and uninstall", "Uninstall...", tick "Delete its data", then approve the sign-off in the inbox; docs/loader.md, "Uninstall path", issue #166). It has only the read-only `crm.contacts.read` scope and no network, so until then it is harmless; note in the deploy log that `limits-probe` was a throwaway.

**Workflow timeout shape (issue #10).** The spike's `approval-workflow` is deployed with the kernel. On another instance every Workflow command below uses `<instance>-approval-workflow` instead. Its `isWaitTimeout` (and the kernel's, `worker/kernel/time.ts`) accepts the local shape; a deployed shape it does not match shows as `errored`, not a false pass.

```sh
npx wrangler workflows trigger approval-workflow '{"timeout":"10 seconds"}'
# wait 20 seconds
npx wrangler workflows instances describe approval-workflow latest
```

Expected: status `complete` with output `{ "outcome": "timed-out", "error": "..." }`. If the status is `errored`, the error's name and message shown there are the deployed shape: record both in docs/spike.md ("What the tests show", point 4), make `isWaitTimeout` in `worker/index.ts` and `worker/kernel/time.ts` accept them, and redeploy.

**Status while parked (issue #10).**

```sh
npx wrangler workflows trigger approval-workflow '{"timeout":"1 hour"}'
# wait 10 seconds
npx wrangler workflows instances describe approval-workflow latest   # record: "waiting" or "running"
npx wrangler workflows instances send-event approval-workflow latest --type sign-off --payload '{"decision":"approved"}'
npx wrangler workflows instances describe approval-workflow latest   # complete, output { "outcome": "decided", "decision": "approved" }
```

Record the parked status in docs/spike.md, same point (locally it is `running`).

**A 2-day approval wait.** Approval tickets wait with `waitForEvent` for days; locally only seconds were tested.

```sh
npx wrangler workflows trigger approval-workflow '{"timeout":"3 days"}'   # note the instance id it prints
# two days later:
npx wrangler workflows instances describe approval-workflow <id>          # still parked, no output
npx wrangler workflows instances send-event approval-workflow <id> --type sign-off --payload '{"decision":"approved"}'
npx wrangler workflows instances describe approval-workflow <id>          # complete, decided, approved
```

Optional, through the real kernel: leave one pending approval (for example a `request_approval` sign-off) for two days, then approve it in the inbox and check `GET /api/approvals?state=approved` shows it.

**PBKDF2 iteration limit.** Step 6 already shows that 100,000 iterations work (the Owner's password is hashed with them). To find the limit, deploy the probe Worker on its own, run it, and delete it:

```sh
npx wrangler deploy -c scripts/probes/pbkdf2.jsonc
P=https://opensignoff-pbkdf2-probe.<your-subdomain>.workers.dev
for n in 100000 100001 200000 600000; do curl -s "$P/?iterations=$n"; echo; done
npx wrangler delete -c scripts/probes/pbkdf2.jsonc
```

Each line is `{ "iterations", "ok": true, "ms" }` or `{ "iterations", "ok": false, "error" }`. Record them in docs/kernel.md section 2 (the line "100,000 is the most the deployed Workers runtime is known to accept"). The probe has no bindings, no secrets and hashes a fixed input; it is public only while it exists.

**Durable Object schema (issue #397).** The kernel's Durable Objects rebuild a table with `ALTER TABLE ... RENAME` inside `storage.transactionSync`, in the constructor (`worker/kernel/durable-schema.ts`). So far that ran only on the local runtime. The probe Worker imports that real code into a Durable Object of its own, runs a create migration and a rebuild migration on a fresh object, and reports the rows with their rowids. Deploy it on its own, run it, and delete it:

```sh
npx wrangler deploy -c scripts/probes/durable-schema.jsonc
curl "https://opensignoff-durable-schema-probe.<your-subdomain>.workers.dev/?name=p1"
npx wrangler delete -c scripts/probes/durable-schema.jsonc
```

Expected: `{"ok":true,"version":2,"rows":[{"rowid":5,"id":"a",...},{"rowid":9,"id":"b",...},{"rowid":12,"id":"c",...}]}`, each row with an `extra` of `null`. The rowids 5, 9 and 12 must survive the rebuild. A different `name` is a new object, so its constructor runs from scratch. A failure shows as `"ok": false` with an `error`. Record the result in the issue. The probe has no secrets and keeps only its own throwaway rows; it is public only while it exists. `delete` also removes the object's data.

**Stub call latency (issue #23).** Every stub call now makes one extra round trip to the plugin's supervisor Durable Object, to check that its call is still running. Run an action of an installed plugin a few times and time it (the shell's network tab, or `curl -w "%{time_total}"` on `POST /api/plugins/<name>/actions/<action>` with a session cookie and the `Origin` header). Record the time in docs/kernel.md section 12 ("Per-call stubs"). If an action that makes about 5 stub calls takes noticeably longer than a second, open an issue.

**Call time limit (issues #46, #48).** The limit is 5 minutes on a deployed Worker, and the supervisor measures it with `Date.now()`. Nothing in a deploy can lower it, so the check runs the real value once. Install a throwaway plugin shaped like `lingerBundle` in `scripts/call-limit.test.ts` (an action that calls `CRM.findContacts` once, then again every 10 seconds, and returns how long it ran when a call is refused, or after 7 minutes), run the action, and read the result. Expected: the first call works, the refusal message says "has run longer than the call time limit of 5 minutes", and the time to the refusal is about 5 minutes (4.5 to 5.5). Afterwards, uninstall it with its data deleted, as for `limits-probe` in section 6 (docs/loader.md, "Uninstall path"). Record the time in docs/kernel.md section 12. If the refusal never comes, or comes far from 5 minutes, the supervisor clock on Cloudflare differs from the local one: open an issue. The gateway fetch also has a fixed 30-second timeout (`GATEWAY_TIMEOUT_MS`); it needs no separate check.

## 7. Verified and not verified

Verified locally on 2026-12-02: `npm test` (including `scripts/deploy.test.ts`); `npm run predeploy:check` with and without `--workers-dev`; `npm run deploy -- --dry-run --skip-tests` (Wrangler bundled the Worker and the shell and listed every binding, D1 as `opensignoff` with no id; total upload 15.5 MiB, 4.0 MiB gzipped); the PBKDF2 probe in the local runtime. On 2026-12-10 (issue #124), with a temporary `deploy.local.json` of `{ "instance": "example-signoff" }` and a placeholder API token so nothing could reach an account: `npm run deploy -- --dry-run --skip-tests --new-worker --workers-dev`; Wrangler accepted the derived config and listed D1 as `example-signoff-db`.

Not verified, because nothing was deployed and no Cloudflare login was used:

- `npm run deploy` without `--dry-run`, including the `wrangler secret list` step and its output format.
- D1 resolution by name on a real account, and whether an interactive deploy writes an id into `wrangler.deploy.json`.
- The R2 bucket created by the first deploy (issue #262), and uploads, imports and public files served from R2 on Cloudflare; locally Wrangler simulates the bucket.
- The `OAUTH_KV` namespace created by the first deploy and found again by the next, the `wrangler kv namespace list` step and its output format, and the `OAUTH_GATE` rate limit on Cloudflare (issue #406); locally Wrangler simulates them.
- `wrangler secret put` creating the placeholder Worker.
- The instance clash lookups (`wrangler d1 list --json`, `wrangler workflows list --json`) against a real account, and their output format; tests cover the decision from injected data only. A second instance actually deployed next to the first.
- Every step from 5 on, the claude.ai connector, and the post-deploy checks in section 6.
- The shell's setup, sign-in, team, invite and token pages (steps 5 to 8, issue #29) in a real browser. `scripts/first-run.test.ts` runs that whole flow through the shell's renderer and HTTP client against the kernel in Wrangler's local runtime, without a browser.

## 8. Two hosts: the app host and the public host (issue #374)

A standalone opensignoff Worker serves two subdomains of the business's domain and leaves the main website alone. Everything below uses placeholders: `example.com` is the business's main site, `crm.example.com` the app host and `go.example.com` the public host.

| Host | Serves | Never serves |
|---|---|---|
| App host, `appDomain` (`crm.example.com`) | the shell (`/` and `/_os/app/*`), sign-in, the kernel API (`/api/*`) and MCP (`/mcp`) | any public route: pages, forms, hooks, files and email links answer `404` |
| Public host, `publicDomain` (`go.example.com`) | published pages, built-in form posts (`/_os/f/*`), calls to plugins and the bot-check token (`/_os/h/*`), files (`/_os/m/*`), share links (`/_os/s/*`), unsubscribe and one-click unsubscribe (`/_os/u/*`), tracked links (`/_os/c/*`), the open image (`/_os/o/*`), signed provider events (`/_os/p/*`) | the shell, the API and MCP (`404`); the sign-in cookie is dropped before any handler runs |
| Any other host | nothing (`404`) | |

**Why two hosts, not one.** The app host holds the sign-in cookie. Any script that ever runs on a public page (an uploaded SVG, a sanitizer bug, a pasted analytics snippet) would run on the app's origin, and could read the API and send approvals with the owner's cookie. On a separate host the browser keeps them apart: the cookie is `__Host-` (host-only, never sent to `go.example.com`), and every state-changing `/api` request must carry an `Origin` equal to the app's own, so a request from the public host, which is same-site but not same-origin, is refused with `403 csrf.origin` (`SameSite=Strict` alone would not stop it).

**The host map.** One table, `HOST_MAP` in `worker/kernel/host-dispatch.ts`, assigns each route family to the app host or the public host. The dispatcher registers exactly those routes on each host and nothing else; the two hosts are `APP_HOST` and `PUBLIC_ORIGIN`. The Worker runs first for every request (`assets.run_worker_first`), so the shell's files are served through `ASSETS` on the app host only. Every link the kernel and plugins make to a public route is made by `publicUrl()` (`worker/kernel/env.ts`; plugins: `ctx.publicUrl(path)`), so it always names the public host.

**Setting it up.**

1. Pick two subdomains of the business's domain, for example `crm.example.com` and `go.example.com`. The domain's zone must be in the same Cloudflare account.
2. Put them in `deploy.local.json` (section 4): `{ "appDomain": "crm.example.com", "publicDomain": "go.example.com" }`.
3. `npm run deploy`. It adds exactly these two as the Worker's custom domains (Cloudflare creates the DNS records and certificates) and writes `APP_HOST=crm.example.com`, `PUBLIC_ORIGIN=https://go.example.com` and `SITE_ORIGINS`. A deploy makes the Worker's custom domains exactly the listed ones, so the main site is never one of them and is never changed: no Worker, no route and no forward on `example.com`, and its static page views stay free.
4. `SITE_ORIGINS` lists the main site's origins, which may frame the public host's pages (a form embedded on `example.com`). The deploy detects them from the public host (`go.example.com` gives `https://example.com` and `https://www.example.com`) and prints them; set `"siteOrigins": ["https://shop.example.com"]` in `deploy.local.json` to name them yourself, or `[]` for none. Each is `https://` and a bare host (no port, path or wildcard).
5. Link to the public host from the main site: a page is at `https://go.example.com/<page path>`, a form's embed snippet (the Forms plugin) frames `https://go.example.com/forms/<slug>`, and a static page posts to Site hooks at `https://go.example.com/_os/h/site-hooks/<address>`.

Post-deploy checks for the two hosts: `https://crm.example.com/` serves the shell and `https://crm.example.com/<page path>` is `404`; `https://go.example.com/` and `https://go.example.com/api/me` are `404`, `https://go.example.com/_os/app/index.html` is `404`, and a published page at `https://go.example.com/<page path>` carries exactly the headers of docs/public.md section 8.

## 9. A site with its own Worker (issue #374)

A site that runs its own Worker in the same Cloudflare account calls a plugin's inbound action (Site hooks, for example) through a service binding to opensignoff's `Hooks` entrypoint, without a key. Only the caller declares the binding; opensignoff registers nothing. In the site's Wrangler config (the site's repo, not this one):

```jsonc
{
  "services": [
    { "binding": "HOOKS", "service": "<opensignoff Worker>", "entrypoint": "Hooks" }
  ]
}
```

`<opensignoff Worker>` is the name the workspace was deployed as: `opensignoff`, unless `deploy.local.json` names another `instance` (the deploy prints it as `instance <name>`). With several instances in one account, another name binds the site to another workspace, so check it. Site hooks shows the same snippet with this placeholder. In the site's code:

```ts
const r = await env.HOOKS.call("site-hooks", "/contact-form", { email: "person@example.com" }, { idempotencyKey: "post-1", request });
// request: the visitor's request the site is answering, so each visitor has their own limit.
// r is { status, body, headers }: the answer a call with a key gets, receipt included.
```

`Hooks.call(plugin, path, body?, { method?, idempotencyKey?, request? })` is a thin wrapper over `callInboundFromSiteWorker` (issues #361 and #374, docs/kernel.md section 32): the same admission, the same per-visitor limits and the same answers. It has no `fetch` and no other method. The plugin log marks these calls `via site-worker`, Trust comes from holding the binding, which only a Worker in the same account can declare.

A site on another account or another host calls the public host over HTTPS instead: with a key (`Authorization: Bearer <key>`) from a server, or without one from a visitor's browser when an Owner allowed that site under Calls from outside, with the bot-check token from `https://go.example.com/_os/h/_token/<plugin>/<path>`.

Verified locally: `scripts/hooks-entrypoint.test.ts` (a stand-in site Worker bound to a local opensignoff's `Hooks` through the dev registry: a keyless call gets exactly the answer of the same call made in-process, refusals are the same, an idempotency key replays, one visitor flooding is refused while another gets in, and the binding has no `fetch`). `scripts/public-site.test.ts` (over HTTP on the two hosts: the public host serves no shell, API or MCP and ignores the sign-in cookie; the app host serves no public route; another host serves nothing; a state-changing API request from the public origin is refused). Not verified: the custom domains, the binding and the checks above on Cloudflare.

## 10. Sign-in providers (issue #375)

Optional, after the first Owner exists. Sign-in providers are added in the app, not in config: Settings, Sign-in, then a preset (GitHub, Google, Microsoft) or another OpenID Connect or OAuth 2.0 provider. The client secret is pasted there once and kept encrypted in the vault (`VAULT_KEY` must be set); it never goes in `wrangler.jsonc`, a `.dev.vars` file or the repo. How it works: docs/kernel.md section 37.

Each provider's callback address is the app host's own, shown in the form and in the provider list: `https://app.example.com/api/signin/<short name>/callback`, with the short name you give the provider (for example `github` or `google`). Use the app host the team signs in on, and https.

**A GitHub OAuth app.**

1. On GitHub: Settings, Developer settings, OAuth Apps, New OAuth App (for an organisation: the organisation's Settings, Developer settings, OAuth Apps).
2. Application name: your workspace's name. Homepage URL: `https://app.example.com`.
3. Authorization callback URL: `https://app.example.com/api/signin/github/callback`.
4. Register, copy the Client ID, and generate a client secret.
5. In the app: Settings, Sign-in, GitHub. Keep the short name `github`, paste the Client ID and the secret, and add it.

GitHub is plain OAuth 2.0, so the preset reads the account's id from `https://api.github.com/user` and its confirmed emails from `https://api.github.com/user/emails` (scopes `read:user user:email`). The preset trusts GitHub's confirmed emails ("Trust this provider's confirmed emails" is on): someone who has already joined (with a password) and whose confirmed GitHub email is the email you added can sign in with GitHub without linking it first. A person you invite who has not joined yet opens their invite link and picks **Join with GitHub**; anyone can also link GitHub from their Profile.

**A Google client.**

1. In Google Cloud: pick or make a project, then Google Auth Platform (APIs and Services, OAuth consent screen): set it up with your app's name and, for a workspace of your own Google Workspace users, the Internal audience.
2. Clients (Credentials), Create client (Create credentials, OAuth client ID), type Web application.
3. Authorized redirect URIs: `https://app.example.com/api/signin/google/callback`.
4. Create, then copy the Client ID and the client secret.
5. In the app: Settings, Sign-in, Google. Keep the short name `google`, paste both, and add it.

Google is OpenID Connect (issuer `https://accounts.google.com`) and says whether an email is confirmed. The preset trusts it, so someone who has joined and whose Google email is the one you added can sign in with Google without linking it first; a person who has not joined yet picks **Join with Google** on their invite link.

**Microsoft** (Entra ID): App registrations, New registration, platform Web, redirect URI `https://app.example.com/api/signin/microsoft/callback`; make a client secret under Certificates and secrets. In the preset, replace `TENANT-ID` in the issuer with the Directory (tenant) ID. Microsoft does not say whether an email is confirmed, so the preset does not trust its emails: people pick **Join with Microsoft** on their invite link, or link Microsoft from their Profile once.

**After adding one.** Sign out and check the sign-in page shows its button. Turn off "Allow password sign-in" only after every Owner has linked a provider from their Profile; the app refuses it before that, and before turning it off it lists everyone else who has no linked provider: they are invited again (their sessions and MCP tokens end) and join with a provider through a new invite code from the Team page. Changing a provider's kind, an address or an account field ends every link to it and needs the client secret again. If an Owner loses their provider account: "Recover with the setup token" on the sign-in page, with `SETUP_TOKEN`, sets a new password (which turns password sign-in back on and removes that Owner's provider links) or links another account; either way that Owner's other sessions end, and the other Owners get a notification and an Activity line. If nobody expected a recovery, change `SETUP_TOKEN`.

## 11. Releases (issue #384)

A release is an annotated tag `vX.Y.Z` on a commit of `main`: the merge of the pull request that sets `version` in `package.json`. A clone of the tag is the whole install (section 5).

```sh
git tag -a v0.23.0 -m "opensignoff v0.23.0" <merge commit on main>
git push origin v0.23.0
```

Tags up to `v0.22.0` are package builds on the old `release` branch, not source: do not install from them.

**CI (issue #428).** `.github/workflows/test.yml` runs `npm ci` and `npm test` on Linux, with the Node version from `package.json` `engines`, on every push to `main`, every pull request and every tag `v*`. Tag only a commit whose run passed; the tag's own run is the record that the release was tested, since `npm run setup` runs no tests.
