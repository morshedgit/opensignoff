# Deploy (issue #17)

How opensignoff goes to Cloudflare, what stops a bad deploy, and the exact commands the owner types for the first one.

| Path | What it is |
|------|------------|
| `scripts/deploy.ts` | `npm run deploy`: tests, checks, `wrangler deploy` |
| `scripts/predeploy-check.ts` | `npm run predeploy:check`: the checks alone, no Cloudflare login needed |
| `scripts/gen-contract-digest.ts` | Writes `contract/digest.ts`, the digest of `contract/v0` |
| `contract/digest.ts` | Generated, committed. Imported by the shell and by the kernel. |
| `src/shell/contract-check.ts` | The shell's comparison of its digest with the kernel's |
| `scripts/probes/pbkdf2.ts`, `pbkdf2.jsonc` | A throwaway Worker for the PBKDF2 probe (section 6) |
| `scripts/deploy.test.ts` | Tests (part of `npm test`) |

## 1. The contract digest

The shell and the kernel each bundle their own copy of `contract/v0`: the shell reads consent text and `requiresApproval` from `scopes.json` and validates bundles with `validate.ts`. `dist/` is not in git, so a shell built before a contract change could be served by a newer kernel and show an approver the wrong consent text.

- `scripts/gen-contract-digest.ts` hashes every file in `contract/v0` (paths sorted, CRLF read as LF) with SHA-256 and writes the hex value to `contract/digest.ts`. `npm run build` regenerates it before building the shell, so the shell bundle carries the digest of the contract it was built from. The Worker imports the same file when Wrangler bundles it.
- The kernel sends its digest in the `x-opensignoff-contract` header on every `/api` answer, refusals included (`worker/kernel/api.ts`).
- The shell sends its own digest in the same header on every request. The kernel refuses a POST or DELETE whose header names another digest (`409 contract.mismatch`); a request without the header (curl, an MCP client) is not affected.
- The inbox (`src/shell/approvals.ts`) compares the kernel's digest with its own after loading the queue. When they differ, or the kernel sent none, every card lists the reason under "Approve is not offered because:", a notice at the top says the same, only Request changes and Reject are offered, and an Approve submitted anyway is refused in the shell before it reaches the kernel.
- `scripts/deploy.test.ts` checks that `contract/digest.ts` is current, that a changed consent text or `requiresApproval` changes the digest, that `dist/` contains it, the three inbox cases (same, different, missing digest), and the kernel's header and 409.

## 2. What `npm run deploy` does

1. `npm test`, which builds the shell first. With `--skip-tests`: the build and both typechecks only.
2. Writes `wrangler.deploy.json` (gitignored, removed when the script ends) next to `wrangler.jsonc`: the same config, with `workers_dev` true only when `--workers-dev` was passed. Wrangler deploys from this file, so if Wrangler writes a provisioned D1 id back into its config, it lands there and not in git.
3. The pre-deploy checks (section 3) on `wrangler.jsonc`, on `wrangler.deploy.json` and on `dist/`.
4. `wrangler secret list`: stops when `VAULT_KEY` or `SETUP_TOKEN` is not set on the Worker, or when a secret is named like a test-only switch.
5. `wrangler deploy --config wrangler.deploy.json`. The script accepts only `--workers-dev`, `--dry-run` and `--skip-tests` and passes nothing else to Wrangler: no `--var`, no `--define`, no `--keep-vars`. Without `--keep-vars`, Wrangler removes any var that is not in the config, including one added in the dashboard.

`npm run deploy -- --dry-run` runs everything except the secret check and the upload and needs no login. It was run for this PR (section 7).

**No D1 migration step.** The kernel applies its own schema the first time an isolate uses the database (`worker/kernel/schema.ts`, docs/kernel.md section 1). There are no migration files for `wrangler d1 migrations apply`, and adding them would make a second source of the schema.

**Wrangler `build.command` is not used**, because `scripts/harness.ts` starts the Worker through Wrangler for every test file and would run it each time.

## 3. What the checks refuse

`npm run predeploy:check` (add `-- --workers-dev` to check that variant):

- `SPIKE_ROUTES`, `FAKE_CORE_ON`, `TEST_TIME_SCALE`, `TEST_HTTP_ORIGINS` or `TEST_EMIT_LIMIT` anywhere in the parsed config: as a var, a define, in an `env` section, or inside any string. They turn on routes that run caller-supplied code, the fake core, scaled time and redirected HTTP. The kernel ignores all but the first unless `SPIKE_ROUTES` is `"1"`, but none belongs in a deploy.
- `workers_dev` not `false` in `wrangler.jsonc`; in the deploy config, `workers_dev` not matching the `--workers-dev` flag; `preview_urls` not `false` in either.
- `secrets.required` without `VAULT_KEY` and `SETUP_TOKEN`; `assets.directory` not `./dist`.
- `keep_vars` other than false (a var set in the dashboard, a test switch for example, would survive every deploy, and `wrangler secret list` does not show vars); any `env` section; `CLOUDFLARE_ENV` set in the environment (Wrangler would deploy that env section even though the script passes no `--env`).
- `contract/digest.ts` out of date with `contract/v0`; `dist/` missing; `dist/` without the current digest (a stale shell).

At deploy time, also a Worker secret named like a test-only switch, and a missing required secret.

## 4. Decisions in this PR

**`workers_dev`.** `wrangler.jsonc` keeps `workers_dev` and `preview_urls` false. With no custom domain and no route, a Worker deployed that way has no URL at all, and Claude's connector needs a public HTTPS hostname. The npm scope and domain are not registered yet (CLAUDE.md section 7), so the first deploy needs workers.dev. It is an explicit flag: `npm run deploy -- --workers-dev`. The flag must be passed on every deploy: a deploy without it turns workers.dev off again. The `/spike` and `/test` routes stay unmounted either way, because `SPIKE_ROUTES` is never set (a post-deploy check in section 5 confirms the 404). Once a domain is on Cloudflare, add `"routes": [{ "pattern": "<host>", "custom_domain": true }]` to `wrangler.jsonc` and deploy without the flag.

**D1 id.** No `database_id` is committed, and none needs to be supplied. Wrangler 4.170.0 resolves a D1 binding with a `database_name` and no id itself: it reuses the database the deployed Worker is already bound to, otherwise connects to the database with that name (`opensignoff`), otherwise creates it (Wrangler's provisioning code, `D1Handler`). A D1 database id is not a secret: it is useless without an API token for the account, and committing it would be safe. It is still left out, because a committed id would point every fork of this public repo at the owner's database and fail their deploys. Recommendation: commit nothing, create the database by name (step 2 below).

**Secrets.** Wrangler refuses the first deploy of a Worker whose `secrets.required` are not set, and `wrangler secret put` for a Worker that does not exist yet creates an empty placeholder Worker of that name to hold them. So the secrets are set first (step 3), then the deploy replaces the placeholder.

## 5. First deploy: the owner's commands

Written for **Git Bash** on Windows (or a macOS or Linux terminal), from the repo root. Windows PowerShell 5.1 breaks the single-quoted JSON arguments used below. Steps 1, 2 and 4 can ask questions (login, the workers.dev subdomain). If a question does not appear in Git Bash's own window (mintty), Wrangler may have taken a default answer without asking; run that command again from Windows Terminal with a Git Bash tab.

No password, setup token or MCP token is ever typed into a command line, so none ends up in the shell history: each is read with `read -rs` (nothing echoed) into a variable, sent on standard input, and unset.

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

3. Set the two secrets. Each value is generated locally and piped straight into Wrangler; neither touches the repo or a file.

   ```sh
   # VAULT_KEY: 32 random bytes, base64. Not shown anywhere.
   node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put VAULT_KEY

   # SETUP_TOKEN: you need it once, in step 6. It is printed once; copy it to your password manager.
   T=$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('base64url'))"); echo "SETUP_TOKEN: $T"; printf %s "$T" | npx wrangler secret put SETUP_TOKEN; unset T
   ```

   The first `secret put` says the Worker does not exist and creates a placeholder named `opensignoff` to hold the secret. That is expected.

   Optional: to keep a copy of `VAULT_KEY` (it encrypts the stored plugin credentials; if it is lost, those credentials must be entered again), generate it into a variable the same way as `SETUP_TOKEN`, print it once and store it in your password manager.

4. Check and deploy.

   ```sh
   npm run predeploy:check -- --workers-dev
   npm run deploy -- --workers-dev
   ```

   The deploy runs the full test suite first (about three minutes). If the account has no workers.dev subdomain yet, Wrangler asks you to pick one. At the end Wrangler prints the URL, `https://opensignoff.<your-subdomain>.workers.dev`. Below it is `$B`:

   ```sh
   B=https://opensignoff.<your-subdomain>.workers.dev
   ```

5. Open the shell and check the deploy.

   ```sh
   curl -s -D - -o /dev/null $B/api/plugins | grep -i x-opensignoff-contract   # same value as contract/digest.ts
   curl -s -o /dev/null -w "%{http_code}\n" -X POST $B/spike/compile          # 404: test routes are off
   curl -s -o /dev/null -w "%{http_code}\n" $B/test/plugins                    # 404
   ```

   Then open `$B/` in a browser: the shell loads.

6. Create the first Owner with the setup token. This works only while the workspace has no users. Use a password of 12 or more characters. The session cookie goes to a temporary file outside the repo (`$J`), removed at the end of step 7.

   ```sh
   J=$(mktemp)
   read -rp "Owner email: " OS_EMAIL
   read -rsp "SETUP_TOKEN: " OS_TOKEN; echo
   read -rsp "New Owner password (12+ characters): " OS_PASSWORD; echo
   T="$OS_TOKEN" E="$OS_EMAIL" P="$OS_PASSWORD" node -e 'const v = process.env; process.stdout.write(JSON.stringify({ token: v.T, email: v.E, name: "Owner", password: v.P }))'      | curl -s -c "$J" -H 'content-type: application/json' -H "origin: $B" --data-binary @- $B/api/setup; echo
   unset OS_TOKEN OS_PASSWORD
   ```

   The answer holds `user.id`.

   **The shell has no sign-in screen yet.** To sign in the browser, open `$B/`, open the developer console (F12) and paste the snippet below. It contains no secret: it adds a small email and password form to the top of the page, and you type into that form, not into the console.

   ```js
   { const f = document.createElement("form"), e = document.createElement("input"), p = document.createElement("input"), b = document.createElement("button");
     e.type = "email"; e.placeholder = "Email"; p.type = "password"; p.placeholder = "Password"; b.textContent = "Sign in";
     f.append(e, p, b); document.body.prepend(f);
     f.addEventListener("submit", async (ev) => { ev.preventDefault();
       const r = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: e.value, password: p.value }) });
       p.value = ""; if (r.ok) location.reload(); else alert(`Sign-in failed (${r.status})`); }); }
   ```

   The page reloads signed in. The session cookie is `__Host-`, `Secure`, `SameSite=Strict`.

7. Create an MCP token for the user Claude should act as (the Owner here), with the session from step 6. The token is printed once: copy it to your password manager. Then remove the cookie file.

   ```sh
   read -rp "User id (user.id from step 6): " OS_USER
   U="$OS_USER" node -e 'process.stdout.write(JSON.stringify({ userId: process.env.U, label: "Claude" }))'      | curl -s -b "$J" -H 'content-type: application/json' -H "origin: $B" --data-binary @- $B/api/mcp/tokens; echo
   rm -f "$J"; unset J OS_USER OS_EMAIL
   ```

8. Connect Claude (docs/mcp.md section 6).

   - Claude Code (the token is read without echo, so it is not in the history):

     ```sh
     read -rsp "MCP token: " OS_MCP; echo
     claude mcp add --transport http opensignoff $B/mcp --header "Authorization: Bearer $OS_MCP"; unset OS_MCP
     claude mcp list
     ```

   - claude.ai or the desktop app: add a custom connector with the URL `$B/mcp`, choose a fixed credential sent as a request header, and set `Authorization` to `Bearer <token>`. Not verified.

   Then ask Claude to read the contract and build a plugin; approve the install in the shell's inbox (`$B/#/approvals`).

Later deploys: `npm run deploy -- --workers-dev` again. Secrets stay; the database is found again. To rotate a secret: `npx wrangler secret put <NAME>` on the deployed Worker. Changing `VAULT_KEY` makes stored plugin credentials unreadable; enter them again after.

## 6. Post-deploy checks (manager, with the owner's login)

Run from the repo root in Git Bash after step 4. Record the results in the files named.

**Workflow timeout shape (issue #10).** The spike's `approval-workflow` is deployed with the kernel. Its `isWaitTimeout` (and the kernel's, `worker/kernel/time.ts`) accepts the local shape; a deployed shape it does not match shows as `errored`, not a false pass.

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

Optional, through the real kernel: leave one pending approval (for example a salon-walkin aftercare text) for two days, then approve it in the inbox and check `GET /api/approvals?state=approved` shows it.

**PBKDF2 iteration limit.** Step 6 already shows that 100,000 iterations work (the Owner's password is hashed with them). To find the limit, deploy the probe Worker on its own, run it, and delete it:

```sh
npx wrangler deploy -c scripts/probes/pbkdf2.jsonc
P=https://opensignoff-pbkdf2-probe.<your-subdomain>.workers.dev
for n in 100000 100001 200000 600000; do curl -s "$P/?iterations=$n"; echo; done
npx wrangler delete -c scripts/probes/pbkdf2.jsonc
```

Each line is `{ "iterations", "ok": true, "ms" }` or `{ "iterations", "ok": false, "error" }`. Record them in docs/kernel.md section 2 (the line "100,000 is the most the deployed Workers runtime is known to accept"). The probe has no bindings, no secrets and hashes a fixed input; it is public only while it exists.

## 7. Verified and not verified

Verified locally on 2026-12-02: `npm test` (including `scripts/deploy.test.ts`); `npm run predeploy:check` with and without `--workers-dev`; `npm run deploy -- --dry-run --skip-tests` (Wrangler bundled the Worker and the shell and listed every binding, D1 as `opensignoff` with no id; total upload 15.5 MiB, 4.0 MiB gzipped); the PBKDF2 probe in the local runtime.

Not verified, because nothing was deployed and no Cloudflare login was used:

- `npm run deploy` without `--dry-run`, including the `wrangler secret list` step and its output format.
- D1 resolution by name on a real account, and whether an interactive deploy writes an id into `wrangler.deploy.json`.
- `wrangler secret put` creating the placeholder Worker.
- Every step from 5 on, the claude.ai connector, and the post-deploy checks in section 6.
