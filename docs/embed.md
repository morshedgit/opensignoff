# Install opensignoff into an Astro site (issue #125)

A second way to install opensignoff: inside a business's own Astro site on Cloudflare, so the site and opensignoff become one Worker, one repo and one deploy.

```sh
npx github:morshedgit/opensignoff#v0.2.0 add   # in the site's repo, once; asks a few questions
git commit -am "Add opensignoff" && git push
```

This is a design. Building is split into issues (section 13); issue #125 put them after the v0.1 demos ("Not before the v0.1 demos"), and the owner accepted the demos on 2026-12-10 ("demos were acceptable"). Built so far: E3, the host dispatcher (`worker/embed.ts` and `worker/kernel/host-dispatch.ts`, issue #130), and E4, the `OS_` env mapping (`worker/kernel/env.ts`, `worker/embed-classes.ts`) and the schema guard (`worker/kernel/schema.ts`, issue #131), of which standalone mode uses only the schema guard; E5, the package build (`npm run release`, `scripts/release.ts`, issue #132); and E6 and E7, the CLI (`add`, `sync`, `check`) and the build checks of the Astro integration (`package/`, issues #133 and #134). Spikes E1 and E2 are recorded in docs/spike.md. The owner's questions are in section 12.

Example names used throughout: the business site is `example.com`, the admin app is `app.example.com`, the #124 instance name is `example`. No real domain or Worker name is ever committed to this repo.

## 1. Two install modes

| | Standalone (today) | Embedded (this design) |
|---|---|---|
| Workers | opensignoff Worker plus the site's Worker | One: the site's Worker |
| Repos | this repo (or a fork) plus the site's repo | The site's repo only; opensignoff is a built folder committed in it (`opensignoff/`) |
| Deploy | `npm run deploy` here, then the site's deploy | The site's normal build and deploy (for example a push that Workers Builds deploys) |
| Public pages | A public host of their own, `go.example.com`, on the opensignoff Worker; the main site is untouched (issue #374, docs/deploy.md section 8) | Same Worker: the entry dispatches in code, the public host being the site's own host |
| Admin app, `/api`, `/mcp` | `crm.example.com` (the app host) on the opensignoff Worker | `app.example.com` on the site's Worker |
| Who can use it | Any site that can hold a service binding | Astro sites on Workers with the Cloudflare adapter |

Standalone stays and stays the default (section 10). Embedded mode reverses the 2026-12-04 decision "Service Binding from the business site Worker" for the sites that choose it, which is why it is owner question Q1.

Why bother: it fits risk 6 (an agency drops opensignoff into each client's site), there is one thing to deploy instead of two that must agree, and it is the natural home for the git sync in the vision (plugins as folders in the site's repo, later).

## 2. Facts this design relies on (checked 2026-12-10)

These change quickly. Spikes E1 and E2 are done (2026-12-10, recorded in docs/spike.md with what they did not check); the facts below give their results where they tested one. Everything not marked as a spike or test result is read from the docs, not run.

1. **Astro custom Worker entry.** `@astrojs/cloudflare` (the docs page shows v14.4.11) removed the `workerEntryPoint` option and `createExports()` in v13. A custom entry is now Wrangler's own `main` (for example `"main": "./src/worker.ts"`), and that file calls `handle(request, env, ctx)` from `@astrojs/cloudflare/handler`. The docs show the entry exporting a Durable Object class next to `export default { fetch, queue }`. They do not show Workflow classes or `WorkerEntrypoint` classes; spike E1 (docs/spike.md, "Embedded mode spike E1") ran a SQLite Durable Object, a Workflow, a `WorkerEntrypoint` through `ctx.exports` and a Worker Loader call from such an entry with v14.4.11, under `astro dev`, `astro preview` and `wrangler deploy --dry-run`, also with the classes re-exported through `export *`. The adapter adds a `SESSION` KV and an `IMAGES` binding to the output config on its own. With `run_worker_first: true`, `handle()` does not serve the site's `public/` files or Vite's client scripts under `astro dev` (spike E2), so the entry in section 4.4 uses the adapter's `cf()` helper instead (fact 2). Source: https://docs.astro.build/en/guides/integrations-guide/cloudflare/ ("Changed: Custom entrypoint API").
2. **Astro builds with the Cloudflare Vite plugin.** Same page: `astro dev` and `astro preview` run in workerd through Cloudflare's Vite plugin. The adapter also documents an advanced routing helper (`cf()` from `@astrojs/cloudflare/fetch`, used with `FetchState`, `astro` and `finalize` from `astro/fetch`) that serves static assets through the `ASSETS` binding. Spike E2: from a Wrangler `main` entry with `run_worker_first: true`, `cf()` serves the site's pages, prerendered pages and files under `astro dev`, `astro preview` and the build; `handle()` does the same under preview but under dev answers Astro's `404` for `public/` files and `/@vite/client`. The reason, read from the adapter's source: in dev `handle()` takes Astro's fallback `404` route as a match and never asks `env.ASSETS`, where `cf()` checks the match first. `astro/fetch` and its `fetchFile` setting are documented in Astro 7 (since 7.0.0) and not marked experimental.
3. **Input and output config.** With the Vite plugin, the site's `wrangler.jsonc` is the input. `vite build` writes an output `wrangler.json` and a redirect file `.wrangler/deploy/config.json`, and `wrangler deploy` deploys the output. Cloudflare environments are applied at build time, not deploy time. Sources: https://developers.cloudflare.com/workers/vite-plugin/reference/migrating-from-wrangler-dev/ and https://developers.cloudflare.com/workers/wrangler/configuration/ ("Generated Wrangler configuration").
4. **Programmatic config is not a substitute for the file.** The Vite plugin's `config` option can add bindings in code, but Cloudflare says such config "will not be included when running `wrangler types` or resource based Wrangler CLI commands such as `wrangler kv` or `wrangler d1`". Source: https://developers.cloudflare.com/workers/vite-plugin/reference/programmatic-configuration/. So `add` writes the bindings into the site's `wrangler.jsonc`, where the owner can read them.
5. **Vite plugin v2 is in beta** and reads `cloudflare.config.ts`, not Wrangler files; Wrangler cannot deploy what it builds. Source: https://developers.cloudflare.com/workers/vite-plugin/v2-beta/. The installer in this design targets v1 (Wrangler files) and must say so (Q8). On 2026-12-10 npm's `latest` for `@cloudflare/vite-plugin` was 2.0.3, but `@astrojs/cloudflare` 14.4.11 still depends on `^1.72.0` (spike E1).
6. **Static assets answer before the Worker** unless `assets.run_worker_first` says otherwise. It is `true`, `false`, or a list of path patterns (at most 100). Patterns match paths only, never hosts. With `run_worker_first`, every matching request runs the Worker and is billed as a Worker request. Sources: https://developers.cloudflare.com/workers/static-assets/binding/ and https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/.
7. **Durable Object classes: `exports` or `migrations`, never both.** The new declarative `exports` field (July 2026) replaces the `migrations` array; a Worker uses one, and once deployed with `exports` it cannot go back. Workflow entries in `exports` may sit beside `migrations`. Spike E1: both forms build and run locally through the adapter; both at once fail `astro build` with "`migrations` and `exports` are mutually exclusive". Sources: https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/ and https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/.
8. **Installing from GitHub without the npm registry.** `npx github:<owner>/<repo>#<tag> <args>` downloads that tag's tree from GitHub, installs its `dependencies` (not its `devDependencies`) into npm's cache, and runs the `bin` named in its `package.json` with the arguments. npm builds a git install only when the package has a `prepare` script, which would also install the dev tools. Node does not strip TypeScript types from files under `node_modules`, so the `bin` must be JavaScript. `"private": true` blocks publishing only, not a git install. Source: npm docs for `npx` and `package.json` (git URLs as dependencies). E5's test (`scripts/release.test.ts`) confirmed the local part: from an empty npm cache and with `--offline`, `npx <built tree> --help` and `npx <packed tarball> --version` run the `bin` and install nothing else. A real `npx github:...#<tag>` was not run (no release tag is pushed yet).
9. **Worker size.** Since 2026-09-04 only the uncompressed bundle counts, 64 MiB on every plan; global scope must finish within 1 second. Source: https://developers.cloudflare.com/workers/platform/limits/. Today's standalone dry run uploads 15.5 MiB (docs/deploy.md section 7). Spike E2 (local only): the kernel bundle imported into a site entry uploads 15972.20 KiB (gzip 4222.24 KiB), about 290 KiB more than the kernel alone, 13.3 MiB of it the bundler's esbuild wasm; `wrangler check startup` profiled 144 to 150 ms of local startup (kernel alone 111 to 133 ms, the site alone 44 to 51 ms). The deployed startup time is not measured.

## 3. The package `opensignoff` and how it reaches a site

One package, built from this repo by a new `npm run release` (issue E5). It ships built JavaScript with type declarations, not our TypeScript source (Q6), so the site's build only bundles finished modules and needs no plugin of ours.

It is not published to the npm registry (owner, 2026-12-10). It travels through GitHub and then lives in the site's repo:

1. **A release is a git tag on a `release` branch** of this repo whose tree is the built package itself (the layout below), for example `v0.2.0`. `main` never holds built files. The package's `package.json` has no `dependencies` (the kernel's `hono`, MCP and bundler code is bundled into `worker/`) and no `prepare` script, so `npx` downloads it and runs it with nothing else to install or build.
2. **`npx github:morshedgit/opensignoff#v0.2.0 add`** runs `bin/opensignoff.js` from that tag in the site's folder (section 4).
3. **`add` copies the package into the site's repo** as `opensignoff/` and adds `"opensignoff": "file:./opensignoff"` to the site's `package.json`. The site imports `opensignoff/worker` and `opensignoff/astro` as from any package. Its push-to-deploy build needs nothing from GitHub or npm for opensignoff, a private fork works the same way (the download runs on the person's computer with their own GitHub login), and every upgrade is an ordinary diff in the site's repo that someone can review.

Publishing to the npm registry later would shorten the command to `npx opensignoff add` and change nothing else.

```
opensignoff/
├── package.json        # "exports" map below, "bin": { "opensignoff": "bin/opensignoff.js" }
├── bin/opensignoff.js  # the CLI: add, sync, check (plain JavaScript, no dependencies)
├── lib/                # the CLI's code and the build checks, shared with astro/
├── worker/
│   ├── index.js        # opensignoff(): the dispatcher (section 5) and the scheduled handler
│   ├── classes.js      # the kernel's Durable Object, Workflow and WorkerEntrypoint classes
│   ├── shared-<hash>.js  # kernel code both entries use, once
│   ├── esbuild.wasm    # the plugin compiler's wasm, imported on demand
│   └── *.d.ts
├── astro/index.js      # the Astro integration: copies the shell, runs the build checks (E7)
├── shell/              # the admin shell, prebuilt with base /_os/app/, plus contract-digest.txt
├── contract/v0/        # the plugin contract (schemas, scopes.json, types.ts, validate)
├── config/required.json  # every binding, class, workflow, cron and secret the kernel needs
├── LICENSE             # AGPL-3.0-only
└── THIRD-PARTY-LICENSES.txt  # the licences of the code bundled into worker/
```

`package.json` exports: `opensignoff/worker`, `opensignoff/worker/classes`, `opensignoff/astro` (with E7), `opensignoff/contract/*` (the contract's files as they are, so its digest can be recomputed from the package) and `opensignoff/config/required.json`.

How E5 builds it (`scripts/release.ts`): esbuild, already installed with Wrangler and Astro, bundles `worker/embed.ts` and `worker/embed-classes.ts` in one run with code splitting, so the kernel's modules exist once; `hono`, the MCP server and the plugin bundler are inside, and only `cloudflare:workers` stays an import. `worker/index.d.ts` is hand-written (`package/worker/index.d.ts`, checked against `worker/embed.ts` by `package/types-check.ts` in `tsc`); `worker/classes.d.ts` is generated from the bundle's exports. The shell is Astro's build of `src/` with `base: "/_os/app/"`, without `public/_headers` (the dispatcher sets those headers). `npm run release` writes the tree to `dist-package/` (gitignored); `npm run release -- --commit` then writes it as the next commit of the local `release` branch and tags it `v<version>` from `package.json`, with git plumbing only (HEAD, the index and the working tree are untouched) and never pushes. It needs a clean working tree and a version other than `0.0.0`. It stops before committing when a text file in the package contains a CR (`.gitattributes` keeps the `.svg` icons LF; the text files the build copies it normalises itself).

What is left out, at build time, not by a runtime switch:

- the `/spike` and `/test` routes, `FakeCore`, the spike's `PluginHost`, `ApprovalWorkflow`, `CoreApi` and `DenyAllGateway`. They exist for this repo's tests. Leaving them out of the bundle is stronger than today's `SPIKE_ROUTES` gate, because no var on the site's Worker can turn them on;
- the `Hooks` entrypoint (standalone only: an embedded site calls `callInbound` in-process).

`config/required.json` is the single list that `add`, `sync` and `check` read. It is generated from the same source as this repo's `wrangler.jsonc`, minus the spike and test-only entries (`PLUGIN_HOST`, `FAKE_CORE`, `APPROVAL` and their classes), so the two cannot drift (`scripts/release.test.ts` maps it back and compares). In-Worker names carry `OS_`; account-wide names are templates on the #124 instance: `{instance}-db`, `{instance}-approval-ticket` and `{ratelimit+N}` (the instance's rate-limit base plus N). It carries both Durable Object forms, `exports` and `migrations` (tag `opensignoff-1`), for `add` to pick the site's one, and the list of classes `worker/classes.js` exports.

## 4. What `add` does

Run in the site's repo: `npx github:morshedgit/opensignoff#<tag> add`. One command does the whole setup, in this order:

1. **Checks the folder** (section 4.1), including that git shows no uncommitted changes, so the result is one clear diff.
2. **Asks one thing: the admin subdomain** (issue #147, owner 2026-12-10: "on the user side, I just provide the subdomain"), such as `app` (`--subdomain app`; required, Q11: in a terminal it suggests `app`, and `--yes` without `--subdomain` is refused). It must be one DNS label (letters, digits and hyphens, no dots). The domain is read from the site (section 4.6): when the site names exactly one, that one; when it names several, `add` asks which (`--domain`); when it names none, `add` asks for it (`--domain example.com`) and never guesses. The admin address is `<subdomain>.<domain>`. The public origin is `https://<domain>` (the site's routed `www.` host when only that is routed); `--public-origin` overrides it and is refused when local. `--app-host` and `--instance` are refused with a plain message: the address and every account-wide name are one thing (section 4.3).
3. **Checks the Cloudflare account** for the names derived from the admin address (section 4.6), before anything is written.
4. **Shows every change and asks "Apply? (y/n)"**: the admin address, the public origin and the Cloudflare names once ("Cloudflare names (from app.example.com): app-example-com-db, app-example-com-approval-ticket, ..."), the `wrangler.jsonc` edits (4.3), the full `routes` list after the edit with the line "A deploy removes any custom domain not in this list." (4.6, issue #151), `src/worker.ts` (4.4), `astro.config.mjs` (4.2), the `opensignoff/` folder, the `package.json` line and `.gitignore` (4.5). Nothing is written before the yes.
5. **Creates the database** (`wrangler d1 create <instance>-db`) with the person's own Wrangler login, after a yes; `--no-create-db` skips it, and so does reusing an earlier install's database (section 4.6).
6. **Sets the two secrets** in the person's terminal (section 7), after a yes; `--no-secrets` skips it.
7. **Prints what is left:** `npm install`, commit, push, then open the admin address and create the first Owner with the setup token.

It never deploys: the site's own push does. It stops at the first failure with a plain message and leaves files it has not reached untouched.

### 4.1 Preconditions (refuse with a plain message)

As built (E6, `package/lib/cli.js`): `add` reads the site's installed `node_modules/@astrojs/cloudflare/package.json` and accepts 14.x only (the custom-entry API the spikes tested, 14.4.11); it also refuses a Pages config (`pages_build_output_dir`) with an explanation, a folder that is not a git repository, a site that already has `opensignoff/` or an `opensignoff` dependency (run `sync`), an existing `src/worker.ts`, a singular `route` key, and `assets.binding` other than `ASSETS` or `assets.run_worker_first` other than `true` (it never overwrites them). A clash is any of opensignoff's names (bindings, vars, secrets, classes, Workflow and database names of the instance, `opensignoff-N` tags, the admin hostname) found anywhere in the site's config as a key or a string. A `wrangler.toml` is refused with a request to convert it to `wrangler.jsonc`, not with lines to add. `astro.config.*` is edited only when it is plain enough (the last import ends on its line; exactly one `integrations:` list outside comments and none in them, or a single `defineConfig({`); otherwise `add` leaves it untouched and prints the two lines to add by hand. When a write fails half-way, `add` stops and names what it wrote and the `git checkout` and `git clean` command that undoes exactly those files.

- No `astro.config.*`, or no `@astrojs/cloudflare` adapter in it, or an adapter version below the one the spike pinned.
- No `wrangler.jsonc` or `wrangler.json`. A `wrangler.toml` is refused with the lines to add by hand (writing TOML safely is a later issue). A `cloudflare.config.ts` (Vite plugin v2) is refused (Q8).
- `main` already points at a custom entry. `add` does not edit the site's own entry code; it prints the complete entry of section 4.4 (the one it would write, `site()` and `export default { ... }` included; a test type-checks the printed text) to merge into the site's file, and stops. Once that file imports `opensignoff/worker` and has `export * from "opensignoff/worker/classes"`, `add` accepts it and keeps `main` as it is (issue #150). When the installed adapter is not 14.x, only the adapter refusal is shown: a custom `main` such as `./dist/_worker.js/index.js` is then most likely the older adapter's own build output, not site code.
- `compatibility_date` older than the kernel's minimum (today `2026-11-25`). `add` does not raise it, because a newer date can change the site's own behaviour; it says which date is needed.
- The site's config already has any binding name, Durable Object class name, Workflow name, secret name, var name or `migrations` tag that opensignoff needs (section 4.3). Nothing is renamed or overwritten, ever.
- A `routes` entry or Custom Domain for the admin hostname that is already in use.

Warnings (`add` goes ahead after a yes):

- Any `env` section that defines bindings: `add` writes only top-level config and names the environments that will lack opensignoff.
- The site's server code will share opensignoff's `env` (section 5.3, R1).

### 4.2 `astro.config.mjs`

One import and one entry in `integrations`:

```js
import opensignoff from "opensignoff/astro";
// ...
integrations: [opensignoff()],
```

The integration also injects one server route, `/_os/[...rest]` (`package/astro/reserved.js`, a plain `404`): with Astro's default `output: "static"` the adapter otherwise builds an assets-only Worker without the site's entry, so the kernel would never be bundled (smoke test, 2026-12-10). With the route, a static site keeps its prerendered pages and gets `main: entry.mjs`. The dispatcher answers `/_os/*` before the site is asked.

The integration has no options. Hosts and names live in `wrangler.jsonc` (section 4.3), the single place the Worker and the checks both read. Its jobs: copy the prebuilt shell into the client output under `/_os/app/` after the build, run the build checks (section 9) on the output config, and under `astro dev` and `astro preview` hand the local hosts to the Worker (section 4.5). The client output is the `dir` that Astro passes to `astro:build:done` (in a server build, `dist/client/`); files copied there are uploaded with the site's assets (spike E2). Under `astro dev` nothing is built, so the integration serves the shell from the package folder at `/_os/app/` through a Vite middleware. That middleware sits after the Cloudflare plugin's pre-middleware, so with `run_worker_first: true` a browser request still reaches the Worker first and the middleware answers only the dispatcher's `env.ASSETS.fetch` (E2: `/_os/app/` stayed `404` on the public host in dev).

### 4.3 `wrangler.jsonc` additions

Two namespaces, kept apart:

- **Account-wide names** (database, file bucket, Workflows, rate-limit namespace ids) come from one instance name, so two installs on one account never share a database. In embedded mode the instance is derived from the full admin hostname and from nothing else (issue #147, owner 2026-12-10: "the instance name and app name and subdomain all should be one thing!"): lower case, a trailing dot dropped, every character other than `a-z`, `0-9` and `-` becomes `-`, leading and trailing `-` trimmed, so `app.example.com` gives `app-example-com` (`instanceFromHost` in `package/lib/merge.js`). It satisfies #124's rule `^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$`: a name starting with a digit gets `h-` in front, and a name longer than 40 characters is cut and ends in `-` plus a 7-character FNV-1a hash (base 36) of the whole host, so two long hosts stay apart. Punycode hosts keep their `xn--`. Hosts that differ only in `.` against `-` (`a-b.example.com`, `a.b-example.com`) give the same name; on one account the check of section 4.6 catches that. The rate-limit ids come from the instance through #124's hash, as in standalone mode. One admin address serves one app: several opensignoff apps in one site are postponed (owner, 2026-12-10: "it is not possible to serve two apps on the same subdomain").
- **The recorded name wins after `add`.** `sync` never derives the name again: it reads the instance recorded in the site's config (the `OS_DB` `database_name`, `<instance>-db`), so changing `OS_APP_HOST` later cannot silently switch databases. When `OS_APP_HOST` no longer derives to the recorded name (the address changed, or the site was set up with 0.2.0, whose `add` took the name as a question), `sync` and the build check print a warning, not a failure: the data stays with the recorded name. The build check skips it under `astro dev` and `astro preview`.
- **In-Worker names** (bindings, vars, secrets) carry a fixed `OS_` prefix, because the site may already have a `DB` or a `SETUP_TOKEN`. The kernel code keeps reading `env.DB`; the package's classes and dispatcher map `OS_DB` to `DB` before kernel code sees `env` (section 13, E4). One function does it, `embeddedKernelEnv` in `worker/kernel/env.ts`, from one list, `KERNEL_ENV_NAMES` (a test keeps it equal to `wrangler.jsonc`'s bindings and secrets plus `PUBLIC_ORIGIN`). The dispatcher calls it for `fetch` and `scheduled` (`kernelEnv` in `worker/embed.ts`), and `worker/embed-classes.ts` (the package's `opensignoff/worker/classes`) exports each kernel class as a subclass of the same name whose constructor calls it, because the runtime hands Durable Objects, Workflows and the stubs the site's env directly. The mapped env holds only the `OS_` names, renamed: a site's own `DB`, `SETUP_TOKEN` or `PUBLIC_ORIGIN` is never read in place of a missing `OS_` name, and the test-only switches (`SPIKE_ROUTES`, `FAKE_CORE_ON`, `TEST_*`) are never mapped, whatever their prefix. The standalone Worker exports the base classes and never maps.
- **Class names** stay as they are (`PluginSupervisor`, `ApprovalQueue`, `TicketWorkflow`, `CrmStub` and so on). The supervisor finds the stub classes by name through `ctx.exports` (`worker/kernel/supervisor.ts`, `STUB_CLASSES`), so an aliased export would break it. A clash with a site class is refused in 4.1 and caught again by the build check.

What is added, for the admin address `app.example.com` (instance `app-example-com`):

```jsonc
{
  "main": "./src/worker.ts",                      // only when main was the adapter's default
  "assets": { "binding": "ASSETS", "run_worker_first": true },   // section 6
  "worker_loaders": [{ "binding": "OS_LOADER" }],
  "d1_databases": [{ "binding": "OS_DB", "database_name": "app-example-com-db" }],
  "r2_buckets": [
    { "binding": "OS_FILES", "bucket_name": "app-example-com-files" },             // the files (issue #262); R2 enabled on the account once
    { "binding": "OS_BACKUP_BUCKET", "bucket_name": "app-example-com-backups" }    // issue #351: only with --backup-bucket (below)
  ],
  "durable_objects": { "bindings": [
    { "name": "OS_PLUGINS", "class_name": "PluginSupervisor" },
    { "name": "OS_APPROVAL_QUEUE", "class_name": "ApprovalQueue" }
  ] },
  // Durable Object lifecycle: the form the site already uses (below).
  "workflows": [
    { "name": "app-example-com-approval-ticket", "binding": "OS_TICKETS", "class_name": "TicketWorkflow" },
    { "name": "app-example-com-plugin-workflow", "binding": "OS_PLUGIN_WORKFLOWS", "class_name": "PluginWorkflow" },
    { "name": "app-example-com-event-delivery", "binding": "OS_EVENT_DELIVERY", "class_name": "EventWorkflow" }
  ],
  "ratelimits": [
    { "name": "OS_FORM_CLIENT_GATE", "namespace_id": "<from the instance, #124 hash>", "simple": { "limit": 10, "period": 60 } },
    { "name": "OS_FORM_GATE", "namespace_id": "<from the instance, #124 hash>", "simple": { "limit": 60, "period": 60 } }
  ],
  "send_email": [{ "name": "OS_EMAIL" }],          // issue #156: only with --email (below)
  "triggers": { "crons": ["* * * * *"] },          // appended to the site's crons
  "vars": { "OS_APP_HOST": "app.example.com", "OS_PUBLIC_ORIGIN": "https://example.com" },
  "routes": [
    { "pattern": "example.com", "custom_domain": true },   // the site's own, only when its routes held no custom domain (section 4.6)
    { "pattern": "app.example.com", "custom_domain": true }  // appended
  ],
  "secrets": { "required": ["OS_VAULT_KEY", "OS_SETUP_TOKEN"] }          // appended, only if the site already has it (section 7)
}
```

The email binding (issue #156, the kernel's email channel through Cloudflare Email Service) is written only with `add --email` or `sync --email`. Cloudflare's Wrangler configuration page (Email bindings) says: "Before you can bind an email address to your Worker, you need to enable Email Routing and have at least one verified email address." A site's deploy must not depend on that unasked, so without the flag the plan prints `send_email: not added (needs Email Routing enabled and a verified address; rerun with --email)` and the config gets nothing.

The backup bucket (issue #351, the built-in backup destination, docs/kernel.md section 34) is written only with `add --backup-bucket` or `sync --backup-bucket`, like the email binding: backups are optional and can go to a destination plugin instead. With the flag the plan shows `+ r2_buckets: OS_BACKUP_BUCKET (<instance>-backups)` and the deploy creates the bucket in the site's account, as for the files bucket; without it the plan prints `r2_buckets: the backup bucket was not added (optional; rerun with --backup-bucket to keep backups in R2)`. An Owner then picks it in Settings, Backups and approves it once. Removing the entry restores the previous config; backups already in the bucket stay there.

Durable Object lifecycle, following the site:

- The site uses `exports`: add `"PluginSupervisor": { "type": "durable-object", "storage": "sqlite" }` and the same for `ApprovalQueue`.
- The site uses `migrations`: append one entry, `{ "tag": "opensignoff-1", "new_sqlite_classes": ["PluginSupervisor", "ApprovalQueue"] }`. Later kernel classes get `opensignoff-2` and so on, never a tag the site could use.
- Neither: use `exports`, the form Cloudflare now recommends. `add` says that this choice cannot be undone for the Worker.

The only replacement `add` makes is `main` when it names the adapter's own entry (`@astrojs/cloudflare/...`); everything else is inserted. New top-level keys go after the site's last key, entries into the site's existing lists and objects after their last entry (after any comment on that line, keeping a trailing comma and the file's line endings). The fixture tests (`scripts/embed-cli.test.ts`, `scripts/fixtures/embed-cli/`) compare each result byte for byte and check that the original text is kept in order.

Comments and formatting in the site's file are kept: `add` edits the JSONC text in place (insertions only) rather than parsing and printing it. A unit test runs `add` on fixture configs (empty, with `exports`, with `migrations`, with clashes, with comments) and compares the result byte for byte.

### 4.4 The Worker entry, `src/worker.ts`

Written only when `main` was the adapter's default:

```ts
import { cf, finalize } from "@astrojs/cloudflare/fetch";
import { FetchState, astro } from "astro/fetch";
import { opensignoff } from "opensignoff/worker";
// The local hosts under astro dev, null in every build (section 4.5).
import local from "virtual:opensignoff/local";
export * from "opensignoff/worker/classes";

// The site. cf() rather than handle(): with run_worker_first, handle()
// serves no public/ files and no Vite client under astro dev (spike E2).
async function site(request: Request, env: Env, ctx: ExecutionContext) {
  const state = new FetchState(request);
  return (await cf(state, env, ctx)) ?? finalize(state, await astro(state));
}

const os = opensignoff({ site, local });

export default {
  fetch: os.fetch,
  scheduled: os.scheduled,
} satisfies ExportedHandler<Env>;
```

`export *` means a later version that adds a class needs no change here, only `sync` (section 8). One trap: in JavaScript a local export with the same name silently wins over `export *`. Only the entry module itself can shadow that way, so the build check (section 9) reads the site's entry source (Wrangler `main`) and fails when it exports a kernel class name of its own (`export class`, `const`, `function` or an `export { ... as Name }`). As built (E7) this replaces the static brand first planned here: a brand would have to be read from the bundled Worker, which cannot be loaded in Node.

`os.scheduled` runs the kernel's work only when `controller.cron` is the kernel's own expression, `* * * * *`. A site cron (say, hourly) must not run the plugin crons a second time in that minute. A site that has its own `scheduled` passes it in: `opensignoff({ site, local, scheduled: mine })`, and both run.

### 4.5 Local config and `.gitignore`

The production hosts are not in an ignored file, because a push-to-deploy build never sees ignored files. They are committed vars in the site's `wrangler.jsonc` (Q3). This differs from today's `deploy.local.json`, which keeps the domain out of this public repo; the site's repo is the business's own and already holds its domain in `routes`.

The gitignored local config is for local development only:

- `opensignoff.local.json`: `{ "appHost": "app.localhost", "publicOrigin": "http://localhost:4321" }`. Read only by `astro dev` and `astro preview`, never by a production build. Browsers resolve `*.localhost` to the local machine, so both hosts work without editing a hosts file.
- `.dev.vars`: a locally generated `OS_VAULT_KEY` and `OS_SETUP_TOKEN` for local use only. `add` writes them to the file and prints neither. Run by an agent (`CLAUDECODE` set), it writes neither, so no setup token is made in an agent session.

Not `.dev.vars` for the hosts: it is the site's file. When a Worker declares `secrets.required`, Wrangler and the Vite plugin keep from `.dev.vars` only the keys listed there or already declared in `vars`, and drop the rest (https://developers.cloudflare.com/workers/configuration/secrets/, checked 2026-12-10; spike E2 read Wrangler's `getVarsForDev` and saw a site key dropped).

How the integration hands the local hosts to the Worker (spike E2; the Vite plugin's `config` option is not reachable, because `@astrojs/cloudflare` passes only `auxiliaryWorkers`, `configPath`, `inspectorPort`, `persistState` and `remoteBindings` through and sets `config` itself):

- `astro dev`: the integration adds a Vite plugin that resolves a virtual module (`virtual:opensignoff/local`) to the two hosts; in every build it resolves to `null`, so no local host can reach a bundle. The site's entry imports it and passes it as `opensignoff({ local })` (section 4.4); the package's own code never imports a virtual module, so the dispatcher still runs in plain Node tests. When `local` is not `null`, its two values replace `OS_APP_HOST` and `OS_PUBLIC_ORIGIN` and go through the same fail-closed checks (section 5.1). The spike imported the module in its entry, which was also its dispatcher. The `local` option is built (`worker/embed.ts`, `{ appHost, publicOrigin }`, with issue #131): the dispatcher's hosts come from it, and the kernel API, MCP server and public router see its origin as `PUBLIC_ORIGIN`. The kernel's Durable Objects and Workflows still see the committed `OS_PUBLIC_ORIGIN` under `astro dev`, because the runtime hands them the env directly; so under `astro dev` a page published through an approval names the committed origin. `astro preview` has no such gap (below).
- `astro preview` runs the built Worker, where the module is `null`. Preview reads `dist/server/.dev.vars`, which the Vite plugin writes at build time for preview only and `wrangler deploy` does not upload; at preview start the integration merges `OS_APP_HOST` and `OS_PUBLIC_ORIGIN` into it. They override the committed vars, also with `secrets.required` declared, because they are declared vars.
- Rejected: setting `process.env` with `CLOUDFLARE_INCLUDE_PROCESS_ENV=true`. It hands the dev Worker the whole process environment (E2: 100 keys, `PATH` among them) and is ignored when a `.dev.vars` exists.

`add` appends, only when absent, to `.gitignore`: `opensignoff.local.json`, `.dev.vars*`, `.wrangler/`.

`http:` is accepted for the public origin only when its host is `localhost` or `*.localhost`, in the dispatcher and in the kernel (`publicOrigin` in `worker/kernel/env.ts`), so public pages work under `astro dev` and `astro preview`. `add` refuses a local domain and a local `--public-origin` (they belong in `opensignoff.local.json`). The build check refuses `localhost` values in the output config of a production build.

### 4.6 The domain and the account check (issue #147)

Owner, 2026-12-10: "you have to make sure all resources on the account come from subdomain and domain name. it should resolve conflicts and on the user side, I just provide the subdomain."

**The domain** comes from the site (`siteDomains` in `package/lib/cli.js`): the hosts of its `routes` (and a singular `route`), custom domains included, with a leading `*.` and `www.` dropped; workers.dev, pages.dev and local hosts do not count. When the routes name none, a single string `site:` in `astro.config` (comments ignored) is read instead. One domain is used; several or none are asked in a terminal and refused otherwise, naming `--domain`.

**The account check** runs after every local refusal and before the preview, with the person's own Wrangler login: read-only `wrangler d1 list --json` and every page of `wrangler workflows list --json`, the same lookups as `scripts/predeploy-check.ts` (`readAccountResources`, #124), ported to `package/lib/account.js` because the package cannot import from `scripts/` (a test keeps the two parsers equal). Then:

- **Nothing found:** `add` goes on.
- **The derived database, or Workflows that belong to the site's own Worker:** an earlier install for this address exists, possibly a leftover. `add` says so and, in a terminal, asks "Reuse them?". Yes keeps them, data included, and skips `wrangler d1 create`; anything else (and always under `--yes` or without a terminal) stops with nothing written and prints the delete commands for exactly what was found (`npx wrangler d1 delete ...`, `npx wrangler workflows delete ...`), saying that deleting the database deletes its data. The default is always to stop: the case where it could default to reuse (the site's config already records the same names) is refused earlier as a name clash (section 4.1).
- **A derived Workflow under another Worker:** refused, no reuse offered (the deploy would take it over or fail), with the delete commands, or another subdomain.

**The site's own domains stay in `routes` (issue #151).** Why: `wrangler deploy` syncs a Worker's custom domains to the config (`replace_state`) whenever `routes` holds at least one `custom_domain` entry, and removes every custom domain not listed, one attached in the Cloudflare dashboard included. A site with no `routes` (its apex domain set in the dashboard) that got a list holding only the admin host lost its public domain on the next deploy; neither the build check nor `wrangler deploy --dry-run` showed it. Zone routes are synced the same way, but only when the config has one, so adding a custom domain leaves dashboard zone routes alone. So:

- **The site's `routes` already hold a custom domain:** the deploy already syncs to them; they are kept and only the admin host is appended.
- **Otherwise** (no `routes`, or zone routes only): the public origin's host goes in first as a custom domain, unless one of the site's routes already serves it (a zone route such as `example.com/*` is not doubled). When the account check ran and the login works, `add` also reads the custom domains the Worker (`name`) has now and keeps every one: Wrangler has no read-only command for them, so `add` takes the login's token (`wrangler auth token --json`, never printed) and asks the Cloudflare API (`GET /accounts/<id>/workers/domains?service=<name>`), read-only, on the config's `account_id`, `CLOUDFLARE_ACCOUNT_ID`, or the login's only account. When the public host it writes is not among them, or they could not be read, `add` prints a warning: the deploy points that host at this Worker, and in CI, without a terminal, Wrangler replaces any DNS record or other Worker serving it without asking (`override_existing_origin` and `override_existing_dns_record`), so a site served from somewhere else should take it out of `routes` first. When it cannot read them (run by an agent, `--no-create-db`, no login, several accounts and no `account_id`, an API error), it still writes the public host and says so, asking for any other domain the site serves (a `www.` host, a second domain) to be added before deploying.
- **A site with no `routes` and no `workers_dev` key** had its workers.dev address on by default; with `routes`, a deploy turns it off. `add` names `"workers_dev": true` to keep it and does not add it.

The plan lists the full `routes` after the edit, the domains the next deploy keeps, with "A deploy removes any custom domain not in this list." The build check of section 9 is the second guard.

`add` never adds a suffix to get around a clash: that would break the one name. Run by an agent (`CLAUDECODE`) or with `--no-create-db`, the lookup is skipped with a note; when a lookup fails (not logged in, no network) `add` prints a warning and goes on, and the deploy then connects to whatever holds those names. Rate-limit namespace ids cannot be listed, so they stay derived without a check: two instances share an id only when their #124 hashes land in the same block of 90,000, a small chance per pair, and a shared id only shares a form rate-limit counter, never data.

## 5. Request routing in the one Worker

### 5.1 The dispatcher

`opensignoff()` returns a `fetch` that looks at the request's hostname first, and only then at the path. The hosts come from the vars `OS_APP_HOST` and `OS_PUBLIC_ORIGIN` (under `astro dev`, from the entry's `local` option, section 4.5), never from the `Host` header alone. Anything that does not match is treated as the site, with no opensignoff route.

| Host | Path | Goes to |
|---|---|---|
| `OS_APP_HOST` | `/api/*` | The kernel API (today's `kernelApi`) |
| | `/mcp` | The MCP server |
| | `/` and `/_os/app/*` | The shell's files, through `env.ASSETS`, with the shell's security headers set in code. `GET` and `HEAD` only; any other method is `405`. A path with anything but letters, digits, `_`, `.`, `-` and `/` (a `%`-escape, for instance) is `404` and never reaches `ASSETS`. `/` fetches `/_os/app/`; the assets layer redirects `/_os/app/index.html` there (spike E2). |
| | anything else | `404`, plain text. Never a site page, never a public page. |
| public host (from `OS_PUBLIC_ORIGIN`) | `/_os/m/*` (public files), `/_os/s/*` (share links to approved files), `/_os/f/*`, `/_os/u/*` (the unsubscribe link), `/_os/c/*` (tracked email links), `/_os/o/*` (the open image in email), `/_os/p/*` (signed provider events) and `/_os/h/*` (calls from outside to a plugin, issue #341) | The public router (today's `servePublic`), with `Cookie` deleted first, and `Authorization` deleted except on `/_os/h/*`, where the inbound handler alone reads it |
| | other `/_os/*`, including `/_os/app/*`, in any spelling (`/_OS/`, `/%5Fos/`, `//_os/`, double-encoded `/%255Fos/`, or next to a bad escape such as `%ZZ`: each valid `%XX` is decoded on its own, until the path stops changing or six passes have run, and a path still holding a valid `%XX` after the sixth is reserved too: issues #139, #142) | `404`. Never handed to the site, whose assets layer could serve the shell's files. |
| | anything else | The site: the `site` handler of section 4.4 (the adapter's `cf()` helper, not `handle()`, spike E2). When its answer is `404` for a `GET` or `HEAD` and the path is a valid page path, the public router is asked; if it also answers `404`, or fails (`5xx` or an error), the site's own `404` goes back: a kernel error never replaces a site answer (R5). |
| `OS_APP_HOST` with a trailing dot (`app.example.com.`) | any | `404`, plain text: not the admin app's origin, and never the site (issue #139). |
| any other host (workers.dev, a preview URL, `www.example.com` until listed) | any | The site only. `/api` and `/mcp` never reach the kernel (they are the site's, usually its `404`); `/_os/*` in any spelling is `404` without calling the site. |

This is the same order docs/public.md section 3 chose for the snippet: the site's pages always win, a page cannot shadow `/login`, and `/_os/*` is reserved. The difference is that the forwarding is now kernel code, tested in this repo, not a snippet in the site's repo.

Config fails closed, checked on every request: with `OS_APP_HOST` unset or not a bare hostname (no scheme, port, path or trailing dot), or equal to the public host or an alias, no host serves the admin app; with `OS_PUBLIC_ORIGIN` unset, not `https:` (or `http:` on `localhost`), or with a path, there is no public host and no alias, and those hosts are "any other host". Kernel errors are caught per request: a plain `500` on the app host and on `/_os/*`, never a site route's answer.

The kernel's code is reached through four functions (API, MCP, public router, cron) that `worker/embed.ts` hands to `createDispatcher` in `worker/kernel/host-dispatch.ts`. That file imports no kernel module, so `scripts/embed.unit.test.ts` walks the table above in plain Node with stand-ins, and `scripts/embed.test.ts` runs the real kernel through it in workerd.

`www.example.com`: an optional var `OS_PUBLIC_ALIASES` (a comma-separated list of hosts) lets the public router also answer there. Page CSPs still name `OS_PUBLIC_ORIGIN`.

Shell on the app host: the shell is built with Astro `base: "/_os/app/"`, so its files cannot collide with the site's `/index.html` and `/_astro/*`. On the app host, `/` is answered with the shell's `index.html`. The shell's API calls stay at `/api` on the app host.

### 5.2 What replaces `PUBLIC_ORIGIN` and the service binding

- `PUBLIC_ORIGIN` becomes `OS_PUBLIC_ORIGIN`, set in the site's `wrangler.jsonc`. It plays the same role: the origin in every page CSP and every page URL, fail closed when unset or not `https:`. The kernel still never reads the public origin from `Host`.
- No service binding is needed: the site's own handler is a function call.
- Issue #374: the standalone Worker now runs through the same dispatcher and host map (`HOST_MAP`, docs/kernel.md section 36), with no site and its own public host; the old forward (`PublicSite` and its snippet) is gone. Two separate Hono apps are chosen by host before any path is read. The public app is today's `servePublic` unchanged, mounted at `/_os/m/*`, `/_os/f/*`, `/_os/u/*` and `/_os/p/*` only (the site's paths never enter it, so a site error stays the site's). The admin app is the kernel API, `/mcp` and the shell, built afresh: not today's default app, which also carries the test-gated `/test` and `/spike` routes and an error handler that answers with the error's text. A route-table test per host (like `PUBLIC_ROUTES` and `API_ROUTES` today) sends every method to every path on each of the three host kinds and checks the table above, including `/api/me` and `/mcp` as `404` on the public host when the site has no such path (they are the site's paths there and never reach the kernel, so a site that serves its own `/api` keeps it) and `/` as the shell only on the app host.

### 5.3 Why the admin app needs its own hostname

On the same origin as the site, any script the site runs could act as the signed-in Owner: an analytics tag, a chat widget, a compromised npm package in the site's build, a plugin of the site's CMS. It would call `/api` with the Owner's cookie and an `Origin` header that matches, so today's CSRF check would pass. It could approve tickets, install plugins and read contacts. A separate hostname is a separate origin, and that closes the hole. Precisely:

- `app.example.com` and `example.com` are **different origins but the same site**. `SameSite=Strict` therefore does not stop a request from `example.com` to `app.example.com`: the cookie is sent. What stops it is the kernel's existing check (`worker/kernel/api.ts`, `csrfProblem`): every `POST`, `PUT`, `PATCH` and `DELETE` must be `application/json` and carry an `Origin` equal to the origin it was sent to. A script on `example.com` sends `Origin: https://example.com` and is refused with `403`.
- Reads are safe because the kernel sends no CORS headers (no `access-control-*` header anywhere under `worker/`): a script on `example.com` cannot read an answer from `app.example.com`.
- The session cookie is `__Host-os_session`: host-only, `Secure`, `Path=/`, no `Domain`. A cookie set by `example.com` with `Domain=example.com` is sent to `app.example.com` too, but it cannot take the `__Host-` name, so the site cannot plant or overwrite the session. Unknown cookies are ignored.
- The admin host never serves site pages, so no site script ever runs on the admin origin. This depends on `run_worker_first: true` (section 6). Without it, `https://app.example.com/about/` would be the site's page, served by the assets layer before the dispatcher runs, with the site's scripts running on the admin origin. That would undo everything above.
- The shell's Content-Security-Policy (today `public/_headers`) is set by the dispatcher on every shell answer, because a `_headers` file in the combined output is the site's. That file does apply to `env.ASSETS.fetch` answers (spike E2, locally: the adapter's `/_astro/*` rule reached them), so a site rule whose pattern matches `/_os/app/*` (for example `/*`) adds its headers to the shell's answers. The dispatcher sets each shell header, replacing one of the same name; the build check (section 9) warns about site `_headers` rules that match a `/_os/app/` path.
- `/mcp` uses bearer tokens, not cookies. It is on the app host for one reason: one hostname for everything an Owner or an AI client reaches.

Which subdomain is the owner's choice; `add` requires one and suggests `app.` (Q11). Embedded mode needs a custom domain for both hosts: on workers.dev there is only one hostname, so the admin app would share the site's origin. The dispatcher refuses to serve admin on any host but `OS_APP_HOST`, so a workers.dev deploy serves the site and no admin.

What the hostname does not protect: the site's **server** code. The site's Astro endpoints, middleware and their npm dependencies run in the same Worker and receive the same `env`. They can read `OS_VAULT_KEY`, query `OS_DB` and call the kernel's Durable Objects. There is no boundary inside one Worker. Risk R1 in section 11, and Q5.

### 5.4 Calling a plugin's inbound action from the site's own code (issue #361)

The site's server code can send to a plugin that takes calls from outside (docs/kernel.md section 32), such as a Site hooks hook, without a key and without an HTTP round trip. A key cannot protect a call that can only come from code in the same deploy, and that code already holds the `env` (above). The package exports one function from `opensignoff/worker`:

```ts
// src/pages/api/contact.ts, an Astro endpoint in the site
import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { callInbound } from "opensignoff/worker";

export const POST: APIRoute = async ({ request }) => {
  const form = await request.formData();
  const r = await callInbound(env, "site-hooks", "/contact-form", {
    email: String(form.get("email") ?? ""),
    name: String(form.get("name") ?? ""),
    consent: form.get("consent") === "on",
  }, { request }); // the visitor's request: each visitor gets their own limit
  // r.status, r.body (for Site hooks: { ok, receiptId, contactId, consent, message? }), r.headers
  // Pass the status on, and Retry-After with a 429, so a visitor who sends
  // too often is told to wait.
  const retry = r.headers["retry-after"];
  return new Response(r.status === 200 ? "Thanks" : "Please try again", { status: r.status, headers: retry ? { "retry-after": retry } : {} });
};
```

- **Signature.** `callInbound(env, plugin, path, body?, { method?, idempotencyKey?, request? })`: `env` is the Worker's own env (with adapter 14, `import { env } from "cloudflare:workers"`; `Astro.locals.runtime` was removed in v13), `path` the rest of the address after `/_os/h/<plugin>` (it may carry `?query`), `body` any JSON value (sent as JSON; none for `GET`). It returns `{ status, body, headers }`, the same answer a key call to `https://example.com/_os/h/<plugin><path>` gets, receipt included. Types are in `opensignoff/worker` (`CallInboundOptions`, `CallInboundAnswer`).
- **Pass the visitor's request.** `request` is the request the site is answering. The kernel reads only its `cf-connecting-ip`: it limits each visitor to 10 calls a minute (as a call without a key) and hands the plugin `client`, an HMAC of the address, never the address. Without `request`, every visitor shares the plugin's limit, so one visitor sending in a loop can use it up for all, and the plugin gets `client: null`.
- **Checks.** Everything after the key still runs: limits of its own (10 a minute per visitor with `request`; 300 a minute and 20,000 a day per plugin; and the deploy's 20,000 a day for every call from outside together), the size and shape of the body, the idempotency key, the plugin's own validation, the 10-second limit, the answer's check and the plugin log (marked `via: same-deploy`). The plugin sees a key call labelled `same-deploy`.
- **Not reachable from outside.** The trust comes from the call being made in-process with the deploy's own bindings, never from a header. No header, `Origin`, `Host` or cookie on `/_os/h/` turns this path on: a request without a key or an allowed origin is still `401`.
- **Where it is not.** Standalone mode has no such call: the site is another Worker and calls over HTTP with a key. Code in a site that does not run in this Worker cannot import it.
- **A form the visitor's browser sends itself** (issue #368). When the page's form posts straight to `/_os/h/<plugin>/<path>` without a key, instead of to the site's own endpoint above, the call must carry a one-time token from the core and an empty honeypot (docs/kernel.md section 32). A page the site renders gets the token from the package, with no I/O:

  ```astro
  ---
  // src/pages/contact.astro
  import { env } from "cloudflare:workers";
  import { inboundFormToken } from "opensignoff/worker";
  const token = await inboundFormToken(env, "site-hooks", "/contact-form");
  ---
  <form method="post" action="/_os/h/site-hooks/contact-form">
    <input type="hidden" name="_os_t" value={token}>
    <input name="_os_hp" style="display:none" tabindex="-1" autocomplete="off">
    <input name="email" type="email" required>
    <button>Send</button>
  </form>
  ```

  `inboundFormToken(env, plugin, path)` returns the token for that plugin and path (as for `callInbound`; a query is ignored). It works once, from 3 seconds to 2 hours after it was made, so render the page per visit (not prerendered) and send it with `cache-control: no-store`. The plugin's calls without a key must be on, with the site's origin listed. A static page fetches a token instead from `GET https://example.com/_os/h/_token/<plugin>/<path>`, when the visitor first focuses the form rather than on every page load (docs/public.md section 8).

## 6. Static assets: `run_worker_first: true`

Assets are matched by path only, and both hosts share one asset directory. So:

- the site's pages would be served on the app host (section 5.3), and
- the shell's files would be served on the public host.

Path patterns cannot fix this; only the Worker can see the host. `add` therefore sets `"run_worker_first": true`, and the dispatcher serves assets itself after the host check: the shell's through `env.ASSETS`, the site's through the adapter's `cf()` helper (section 4.4). Spike E2 confirmed locally that on the app host the site's files and its prerendered pages, present in the asset directory, get the dispatcher's `404`.

Cost: every request, including every image and script of the site, now runs the Worker and counts as a billed Worker request. Workers Paid includes 10 million requests a month, then $0.30 per million (https://developers.cloudflare.com/workers/platform/pricing/, checked 2026-12-10); a small business site is far below that, but it is a real change for a busy site and the owner should agree to it (Q4). An earlier idea, a `run_worker_first` list of only opensignoff's paths, leaves the site's pages on the app host and is rejected for that reason.

## 7. Secrets

The site's Worker holds two more secrets, set once by the owner in their own terminal, exactly as in docs/deploy.md section 5 step 3 with the names changed:

```sh
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put OS_VAULT_KEY
T=$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('base64url'))"); echo "OS_SETUP_TOKEN: $T"; printf %s "$T" | npx wrangler secret put OS_SETUP_TOKEN; unset T
```

- `add` runs these two steps itself, in the person's terminal, after a yes (section 4, step 5): it generates both values, pipes each to `wrangler secret put` with the person's login, writes neither to any file, and shows the setup token once on screen, because the person needs it to create the first Owner. `wrangler secret put` works before the site's Worker exists: when the Worker is missing, Wrangler (4.173.1, read from its source in E2, not run) asks whether to create it, default yes, and uploads a placeholder Worker (`export default { fetch() {} }`, no bindings) under that name before setting the secret. Piped input, as above, is non-interactive, and Wrangler then takes yes without asking. So `add` says before this step that it creates an empty Worker with the site's name when there is none, which the first deploy replaces. What a placeholder does on the account (a workers.dev route, a later Workers Builds connection) is not checked.
- `add` skips the secrets step, and prints the commands instead, when it is not in an interactive terminal or when it sees it is run by an agent (Claude Code sets `CLAUDECODE` in the environment). This keeps the 2026-12-03 rule: the setup token is never generated or printed in an agent session. The printed commands are `node -e` one-liners that pipe each value to `wrangler secret put` themselves, so they work the same in bash, Git Bash, PowerShell and cmd.
- `secrets.required`: when the site already declares it, `add` appends both names, so Wrangler refuses a deploy until they are set. When the site does not, `add` does not add it. Declaring it changes the site: Wrangler would then load only the listed keys from `.dev.vars`, so the site's own local secrets would silently disappear in development. `add` says so and offers `--declare-secrets`, which lists the site's existing `.dev.vars` keys too. Without the declaration, a missing secret fails closed in the kernel (no setup without `OS_SETUP_TOKEN`, no vault without `OS_VAULT_KEY`), and `npx opensignoff check --deployed` reports it.
- Secrets belong to the Worker. Renaming the site's Worker later starts it with no secrets and empty Durable Objects, as in docs/deploy.md section 4 ("Worker name").
- The secrets are visible to the site's server code (section 5.3, R1).

## 8. Upgrades

```sh
npx github:morshedgit/opensignoff#v0.3.0 sync   # replaces opensignoff/ and adds any new config
npm install
git commit -am "Update opensignoff" && git push
```

- **The folder.** `sync` replaces the site's `opensignoff/` with the new release, after showing the change and a yes. It copies into a sibling folder first and swaps it in, so a failed copy leaves the old folder. Like `add`, it needs a clean git tree and an installed adapter 14.x. It refuses to run from the installed copy itself (`npx opensignoff sync` after `npm install` resolves to the site's own folder) and names the `npx github:morshedgit/opensignoff#v<version> sync` form instead.
- **Config.** `sync` re-runs the merge from `add` against the new `config/required.json`. It only adds: a new binding, class, Workflow or migration tag. It never removes or renames anything; a release that needs that says so and ships a separate, explicit command. The build check fails when the site's config lacks something the installed version needs, with the exact `sync` command for the installed version.
- **Kernel database.** Unchanged from today: the kernel applies its append-only migrations itself the first time an isolate touches the database (`worker/kernel/schema.ts`, `_kernel_migrations`). New: a kernel that finds a recorded migration name it does not know (the site was rolled back to an older opensignoff) refuses to serve `/api`, `/mcp` and the public routes with a plain `503` and a log line, rather than run old code on a newer schema. The site's own pages keep working. Built in E4: `migrate()` throws before writing anything when `_kernel_migrations` holds a name it does not know, and the kernel API, `serveMcp` and `servePublic` check that first (`schemaRefusal`), in both modes. The check runs once per isolate: an isolate already marked ready keeps serving while a gradual deploy rolls out (and while it does, an old isolate can still serve after a newer one has migrated). It covers the kernel's D1 only, not Durable Object storage (a plugin's facet database, the supervisor's own state), which has its own migrations. Durable Objects, Workflows and the cron reach the database through the same `migrate()`, so they fail rather than write.
- **Email (issue #156).** `add --email` or `sync --email` adds the Cloudflare Email Service binding `send_email: [{ "name": "OS_EMAIL" }]`, shown in the plan as `+ send_email: OS_EMAIL (Cloudflare Email Service)`. Without the flag the plan prints `send_email: not added (needs Email Routing enabled and a verified address; rerun with --email)`, because Cloudflare's Wrangler docs say: "Before you can bind an email address to your Worker, you need to enable Email Routing and have at least one verified email address." It is the kernel's email channel (docs/kernel.md section 11). The build check only warns when it is missing (no email channel; approved emails fail with a plain reason), naming `sync --email`. To send to contacts, the owner also onboards the sending domain (Email Service, Email Sending) and sets the sender address in the kernel's settings. Not verified on a real account; like any change to a live site, the deploy after `sync --email` goes through a PR, and removing the `send_email` entry restores the previous config.
- **Plugin databases.** Unchanged: each plugin's migrations run in its own facet, with sign-off.
- **Contract digest.** The package ships the shell and the kernel from one build, so they carry one digest. The build check confirms that the shell in the client output has the digest of the installed kernel (a stale copy cannot slip in), and the inbox check of docs/deploy.md section 1 still runs in the browser.
- **Coupling.** A broken site build blocks a kernel update, and a kernel release that breaks the site's build blocks the site. Mitigations: the version is whatever folder is committed, so nothing changes until someone runs `sync` and commits, and Cloudflare's Worker version rollback for the code. A rollback does not roll back D1, which is why the guard above exists.

## 9. Pre-deploy checks move into the package

Today's checks live in `scripts/predeploy-check.ts` and run on this repo's config. In embedded mode the integration runs them on the **output** `wrangler.json` at the end of `astro build`, so a bad config fails the site's build, and a push-to-deploy never uploads it. `npx opensignoff check` runs the same checks by hand.

Carried over:

- No test-only switch name (`SPIKE_ROUTES`, `FAKE_CORE_ON`, `TEST_*`, today's `TEST_ONLY` list) anywhere in the config, with or without the `OS_` prefix. (The code that reads them is still in the bundled kernel modules, but embedded mode never hands them to it: the kernel's env is built only from the `OS_` names in `KERNEL_ENV_NAMES`, `worker/kernel/env.ts`. The check stays as a second guard.)
- `keep_vars` not true: a var set in the dashboard would survive every deploy.
- When the site declares `secrets.required`: `OS_VAULT_KEY` and `OS_SETUP_TOKEN` in it.
- The shell present and built from the same contract digest as the kernel.

Changed or new:

- Every binding, class, Workflow, cron and migration in `config/required.json` present with the right names, and each kernel class in the built entry is the kernel's own (the brand from section 4.4).
- `OS_APP_HOST` a hostname with no scheme or path, with a matching `custom_domain` route; `OS_PUBLIC_ORIGIN` `https:` with no path; the two hosts different. `localhost` values refused outside local development.
- `routes` keep the public host (issue #152): when the output config's `routes` hold at least one `custom_domain` entry (that is when a deploy syncs the Worker's custom domains), the build fails unless they serve the host of `OS_PUBLIC_ORIGIN` (or, without one, of Astro's `site`), as a `custom_domain` entry with that exact host or a route whose host part matches it (`*` a wildcard). The message names the missing host and the entry to add, `{ "pattern": "example.com", "custom_domain": true }`. A config with no `routes`, or zone routes only, passes: the deploy then leaves the dashboard's custom domains alone (section 4.6). Skipped under `astro dev` and `astro preview`. A preview build would not catch the outage, because previews have no custom domains.
- `assets.run_worker_first` exactly `true`.
- A warning (not a failure) for each rule in the client output's `_headers` whose pattern matches a `/_os/app/` path: it adds headers to the shell's answers (section 5.3).
- No `.dev.vars` and no `localhost` host in the files the deploy uploads; the local hosts live only in `dist/server/.dev.vars` (section 4.5), which `wrangler deploy` does not upload.
- `compatibility_date` at least the kernel's minimum.

As built (E7, `package/lib/checks.js`): `opensignoff/astro` copies the shell into the client output in `astro:build:done`, then reads the output config through `.wrangler/deploy/config.json` and fails the build on any problem; `npx opensignoff check` runs the same on the last build. The installed kernel's digest and the test-only names come from `config/required.json` (`contract_digest`, `test_only_names`); the shell in the client output must carry that digest in `_os/app/contract-digest.txt`. `check --deployed` is not built.

Dropped for this mode: the refusal of any `routes` (embedded mode checks what they hold instead, above), of a `name` other than `opensignoff`, of `env` sections and of `workers_dev`. Those protect this public repo from a committed domain; the site's repo is the owner's own, and the dispatcher already refuses admin on any other host. The secret check against the deployed Worker (`wrangler secret list`) needs a login, so it runs only in `npx opensignoff check --deployed`, not in a CI build.

## 10. What stays the same in standalone mode

Nothing in standalone mode changes because of this design:

- This repo's `wrangler.jsonc`, `worker/index.ts`, `npm run deploy`, `deploy.local.json` (with #124's `instance`), and every check in docs/deploy.md section 3. (Issue #374 later moved standalone onto the same dispatcher, with an app host and a public host of its own.)
- Binding, secret and var names stay unprefixed (`DB`, `VAULT_KEY`, `PUBLIC_ORIGIN`). The `OS_` mapping lives only in the package's embedded entry, so the live deploy keeps its secrets and state.
- The kernel's modules are shared. New kernel code (the host dispatcher, the env mapping, the schema guard) is used by both modes where it makes sense: the schema guard helps standalone too.
- Standalone remains the mode for sites that are not Astro, not on Cloudflare, or whose owner wants the kernel's secrets out of reach of the site's code (R1).

## 11. Risks

Each with a recommendation.

- **R1. The site's server code shares the kernel's `env`.** Any server route or dependency of the site can read `OS_VAULT_KEY`, the contact database and the approval queue. Recommendation: say so plainly in `add`'s summary and in the setup guide; recommend embedded mode only for sites whose server code the owner trusts as much as opensignoff itself (a static Astro site with few server routes is the best fit); keep standalone for the rest. Encrypting the vault with a key the site cannot reach is not possible inside one Worker.
- **R2. Cloudflare and Astro move fast.** The adapter changed its entry API in v13, the Vite plugin v2 drops Wrangler files, Durable Object `exports` arrived in July. Recommendation: pin and test against one adapter major and Vite plugin v1; the build check refuses unknown majors with a plain message; one fixture site in CI catches a break before a release.
- **R3. Bundle size and startup.** The kernel adds several MiB (the bundler for plugins is the largest part) and its global scope must fit in the 1-second startup budget together with the site's. Recommendation: the spike measures the combined upload and startup; keep the plugin compiler lazily loaded.
- **R4. Config merging goes wrong.** A bad merge could break the site's own bindings. Recommendation: insert-only edits, refuse on any clash, show the diff, and byte-for-byte fixture tests.
- **R5. One Worker, one failure.** A kernel crash at load time takes the site down with it, and a site crash at load time takes the admin down. Recommendation: no top-level work in the kernel modules beyond declarations; the dispatcher catches kernel errors per request and never lets them reach site routes.
- **R6. Two modes to maintain.** Every kernel change must hold in both. Recommendation: one kernel, two thin entries; the per-host route-table test and a fixture site in CI (Q2).

## 12. Questions for the owner (answered 2026-12-10)

The owner accepted every recommendation below on 2026-12-10 ("Accept" on each of Q1 to Q12). Later the same day the owner made the admin address the one name (issue #147, sections 4, 4.3 and 4.6): `add` asks only for the subdomain, and every account-wide name derives from `<subdomain>.<domain>`; Q11 holds with `--subdomain` in place of the hostname. The same day the owner changed how the package travels: through GitHub, not the npm registry (section 3), with an interactive `add` that does the whole setup (section 4). Q7 is therefore not needed now. On 2026-12-10 `npm view opensignoff` returned 404 (not taken).

- **Q1. Add embedded mode as a second install mode?** It reverses "Service Binding from the business site Worker" (2026-12-04) for sites that choose it. Recommendation: yes, as a second mode; standalone stays the default and the documented path until embedded mode has passed its own post-deploy checks.
- **Q2. Vite in the site's build, and in our tests.** The Astro adapter builds with Cloudflare's Vite plugin. This repo stays free of Vite (2026-12-02, "No vite !"), and the package needs no Vite plugin of ours. But testing embedded mode for real means building a fixture Astro site with the adapter, which runs Vite. Recommendation: allow it only in a separate folder with its own `package.json` (`fixtures/embed-site/`), outside the root dependencies and outside `npm test`, run by its own command (`npm run test:embed`) before a package release.
- **Q3. Where the hosts live.** A push-to-deploy build cannot read an ignored file. Recommendation: commit `OS_APP_HOST` and `OS_PUBLIC_ORIGIN` in the site's `wrangler.jsonc`. The rule "never commit a domain" protects this public repo; the site's repo is the business's own and already holds its domain in `routes`. For a site repo that is public and whose owner wants the domain out of it, the alternative is build variables in Workers Builds; `add --hosts-from-env` can support that later.
- **Q4. `run_worker_first: true`.** Every asset request becomes a billed Worker request. Recommendation: accept it; there is no other way to keep site scripts off the admin origin in one Worker (section 6).
- **Q5. Who may use embedded mode (R1).** Recommendation: offer it for sites whose server code the owner controls and trusts; `add` prints the warning and asks for a yes; agencies with third-party site code use standalone.
- **Q6. What the package ships.** (How it travels changed on 2026-12-10, owner: "I like the idea `npx github:morshedgit/opensignoff add`": through GitHub release tags into a committed folder, section 3. Built JavaScript still holds.) Recommendation: built JavaScript and `.d.ts` files, not TypeScript source, so the site's bundler does not compile our code and the kernel the site runs is exactly the one we tested.
- **Q7. The npm name.** (Not needed since 2026-12-10: no registry publish. Kept for a later publish.) CLAUDE.md section 7 still lists the npm name as not confirmed registered. Recommendation: confirm or reserve `opensignoff` on npm before E5.
- **Q8. Vite plugin v2.** Recommendation: support only Wrangler config files (Vite plugin v1) for now; refuse `cloudflare.config.ts` with a plain message; a later issue adds v2 once it is stable.
- **Q9. `exports` or `migrations` for our classes.** Recommendation: follow the site's existing form; use `exports` for a site with neither, and tell the owner that it cannot be undone.
- **Q10. The in-Worker prefix.** Recommendation: a fixed `OS_` on every binding, var and secret in embedded mode, mapped back to today's names inside the package; standalone unchanged.
- **Q11. The admin subdomain.** Recommendation: required, no silent default; `add` suggests `app.`; workers.dev is not supported for embedded admin.
- **Q12. Plugins as folders in the site's repo** (git sync, section 3 of CLAUDE.md). Recommendation: out of scope here; embedded mode makes it easier later, and it gets its own design.

## 13. Build plan

After the v0.1 demos, and after #124 (instance names). Each issue is S or M, with its change and when it is done. Phase 0 decides whether the rest goes ahead as written; anything it disproves is fixed in this doc before phase 1 starts.

### Phase 0: prove it (spikes)

**E1. Spike: the kernel's kinds of export in an Astro custom entry (S).** Done 2026-12-10 (issue #128): docs/spike.md, "Embedded mode spike E1".
Change: a throwaway Astro site in its own folder with its own `package.json` (not in the root dependencies), `@astrojs/cloudflare` at the current major, Wrangler `main` set to a custom entry that calls `handle()` and also exports one Durable Object, one Workflow, one `WorkerEntrypoint` reached through `ctx.exports`, and makes one Worker Loader call. Nothing else.
Done when, recorded in docs/spike.md: `astro build` then `wrangler deploy --dry-run` lists the Durable Object, the Workflow and the Loader binding; under `astro dev` and `astro preview` the Workflow runs to completion, the Durable Object answers, the entrypoint answers through `ctx.exports`, and the Loader runs a small module; the site's own page still renders. If any of these fails, the doc records it with the alternative, and phase 1 waits.

**E2. Spike: assets, hosts and the shell (S).** Done 2026-12-10 (issue #129): docs/spike.md, "Embedded mode spike E2".
Change: on the E1 site, `run_worker_first: true`, a two-host dispatcher, a few prebuilt files copied into the client output under `/_os/app/` by a tiny integration, local hosts from `opensignoff.local.json`.
Done when, recorded in docs/spike.md: the output config keeps `run_worker_first` and the `ASSETS` binding; the site's static files are served when the Worker runs first (through the adapter's `cf()` helper; `handle()` loses them under `astro dev`); on the app host a site path is `404` and `/_os/app/` serves the copied files; on the public host `/_os/app/` is `404`; the local hosts reach the dev Worker; the upload size and startup time with the real kernel bundle are measured.

### Phase 1: the kernel side (this repo, no Astro)

**E3. Host dispatcher and per-host route tables (M).**
Change: `worker/embed.ts` with `opensignoff({ site, scheduled })`: the admin app and the public app chosen by host (section 5.1), cookie stripping on public paths, the shell's headers in code, the cron filter. Standalone `worker/index.ts` unchanged.
Done when: a route-table test drives the dispatcher with a stand-in site handler on the three host kinds and every method and path in section 5.1; the existing tests still pass.

**E4. `OS_` env mapping and the schema guard (S).**
Change: the package's classes and dispatcher map `OS_*` to today's names before kernel code sees `env`; the kernel refuses to serve when it finds a recorded migration it does not know.
Done when: a test runs the kernel with only `OS_` names; a test with an extra recorded migration gets `503` on `/api`, `/mcp` and the public routes, and nothing is written.

### Phase 2: the package and the CLI

**E5. The package build (M).** Built (issue #132): `npm run release`, `scripts/release.ts`, tested by `scripts/release.test.ts` (section 3).
Change: `npm run release` builds the package (section 3) and makes the `release` branch commit and tag locally (pushing it is a separate step): the kernel bundled to JavaScript without the test routes and spike classes, the shell built with base `/_os/app/`, the contract, `config/required.json`, type declarations.
Done when: a test unpacks the tarball and finds no `/spike`, `/test` or `FakeCore` code; `config/required.json` matches `wrangler.jsonc` apart from prefixes, instance names and the test-only entries; the shell's digest equals the kernel's; `npx <path to the built tree> --help` runs with no install step.

**E6. `npx opensignoff add` and `sync` (M).** Built (issue #133): `package/lib/cli.js`, tested by `scripts/embed-cli.test.ts`.
Change: the CLI of sections 4, 7 and 8, for `wrangler.jsonc` and `wrangler.json`: questions with flags, the preview and the yes, the folder copy and `file:` line, the database and secrets steps through a stand-in for Wrangler in tests.
Done when: fixture tests cover an empty config, one with `exports`, one with `migrations`, one with comments, one with and one without `secrets.required`, every refusal in section 4.1, `sync` adding one new class; the agent and non-terminal cases skip the secrets step; outputs are compared byte for byte; no existing line of a fixture changes.

**E7. Build checks in the Astro integration (S).** Built (issue #134): `package/astro/index.js` and `package/lib/checks.js`, tested by `scripts/embed-cli.test.ts`. Under a real `astro build` it is not yet run (E8).
Change: `opensignoff/astro` copies the shell and runs section 9 on the output `wrangler.json`; `npx opensignoff check` runs the same.
Done when: one unit test per refusal on fixture output configs; a stale shell digest and a shadowed kernel class each fail the check.

### Phase 3: end to end

**E8. Fixture site and end-to-end test (M).**
Change: `fixtures/embed-site/` and `npm run test:embed`: install the packed tarball, run `add`, build, run in `astro preview`, and drive setup, sign-in, a plugin install with sign-off, a page publish and a form post across both hosts.
Done when: the run passes locally and is a required step before a package release.

**E9. Setup guide and the owner's first embedded deploy (S).**
Change: a setup guide (add, secrets, custom domains, first Owner) and the post-deploy checks for embedded mode: the app host serves no site page, the public host serves no shell file and no `/api`, page headers as in docs/public.md section 8, the `__Host-` cookie on the app host only.
Done when: the owner has deployed one Astro site with opensignoff inside and the checks pass on Cloudflare.
