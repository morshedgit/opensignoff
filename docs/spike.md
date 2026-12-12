# Spike: Dynamic Workers, Facets and Workflows on our stack (issue #1)

Date: 2026-12-02. Local only; nothing was deployed.

## Result

All five points run in Wrangler's local runtime and are covered by `npm test` (24 tests, all passing, about 9 seconds, also from a clean `npm ci`).

| # | Point | Local result |
|---|-------|--------------|
| 1 | Worker Loader loads a plugin with `globalOutbound: null`; `fetch()` throws | Works. `connect()` also throws. |
| 2 | Plugin gets exactly one RPC stub (`ctx.exports.CoreApi({ props })`) | Works. `env` keys are `["CORE"]`; undefined methods and ungranted bindings fail. |
| 3 | Supervisor DO runs the plugin DO class as a Facet with its own SQLite | Works locally. The facet cannot see supervisor tables. |
| 4 | Workflow pauses on `step.waitForEvent`, resumes on `instance.sendEvent`, timeout handled | Works locally, including a 2 second timeout. |
| 5 | TypeScript plugin source compiled before loading | Works with `@cloudflare/worker-bundler` running inside the kernel Worker. |

Tool versions: wrangler 4.170.0 (workerd 1.20261129.1), Node 26.13.1, `@cloudflare/worker-bundler` 0.2.6, `@cloudflare/workers-types` 5.20261201.1, TypeScript 7.0.2, Hono 4.13.23. Compatibility date `2026-11-25`.

## Layout

- `wrangler.jsonc`: `worker_loaders` (`LOADER`), SQLite DO `PluginHost` (`PLUGIN_HOST`), Workflow `ApprovalWorkflow` (`APPROVAL`). `workers_dev` and `preview_urls` are `false`, so a deploy publishes no public URL.
- `worker/index.ts`: the kernel Worker (Hono). Exports `CoreApi` (the stub given to plugins), `DenyAllGateway` (network control), `PluginHost` (facet supervisor), `ApprovalWorkflow`. Routes under `/spike/*` exist only for the tests. They compile and run caller-supplied code, so a middleware returns 404 for them unless the var `SPIKE_ROUTES` is `"1"`. That var is not in `wrangler.jsonc`; only the test harness sets it. A test starts a second Worker without it and checks every `/spike` route is 404.
- `scripts/fixtures/spike-probe/worker.ts`: a TypeScript plugin that reports what it can and cannot do. The test reads it from disk and posts the source to the kernel, which compiles and loads it. This mirrors the real path (source arrives over MCP or git, not in the kernel bundle).
- `scripts/harness.ts`: starts the Worker with `unstable_startWorker` from wrangler on a random port, `persist: false`. By default it passes the binding `SPIKE_ROUTES: { type: "plain_text", value: "1" }`; `startKernel({ spikeRoutes: false })` leaves it out.
- `scripts/spike.test.ts`: `node --test` suite. `npm test` runs `tsc -p .` then the suite.

## API signatures used

Worker Loader (docs: https://developers.cloudflare.com/dynamic-workers/api-reference/, https://developers.cloudflare.com/dynamic-workers/getting-started/, https://developers.cloudflare.com/dynamic-workers/usage/egress-control/)

```ts
// wrangler.jsonc
"worker_loaders": [{ "binding": "LOADER" }]

interface WorkerLoader {
  get(name: string | null, getCode: () => WorkerLoaderWorkerCode | Promise<WorkerLoaderWorkerCode>): WorkerStub;
  load(code: WorkerLoaderWorkerCode): WorkerStub;
}
interface WorkerLoaderWorkerCode {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  limits?: { cpuMs?: number; subRequests?: number };
  mainModule: string;
  modules: Record<string, string | WebAssembly.Module | WorkerLoaderModule>;
  env?: any;
  globalOutbound?: Fetcher | null;   // null: fetch() and connect() throw
  tails?: Fetcher[];
}
interface WorkerStub {
  getEntrypoint(name?: string, options?: { props?: any; limits?: ... }): Fetcher;
  getDurableObjectClass(name?: string, options?: { props?: any; limits?: ... }): DurableObjectClass;
}
```

Custom bindings (docs: https://developers.cloudflare.com/dynamic-workers/usage/bindings/, https://developers.cloudflare.com/workers/runtime-apis/context/)

```ts
export class CoreApi extends WorkerEntrypoint<Env, { plugin: string }> { ... this.ctx.props.plugin ... }
// in a fetch handler
env: { CORE: ctx.exports.CoreApi({ props: { plugin } }) }
// inside a Durable Object (verified): this.ctx.exports works the same way
env: { CORE: this.ctx.exports.CoreApi({ props: { plugin } }) }
```

Durable Object Facets (docs: https://developers.cloudflare.com/dynamic-workers/usage/durable-object-facets/)

```ts
this.ctx.facets.get(name: string, cb: () => FacetStartupOptions | Promise<FacetStartupOptions>): Fetcher
this.ctx.facets.abort(name: string, reason: any): void
this.ctx.facets.delete(name: string): void
this.ctx.facets.clone(src: string, dst: string): void   // in workers-types, not used here
interface FacetStartupOptions { class: DurableObjectClass; id?: DurableObjectId | string }
// class comes from: env.LOADER.get(id, cb).getDurableObjectClass("App")
```

Workflows (docs: https://developers.cloudflare.com/workflows/build/events-and-parameters/, https://developers.cloudflare.com/workflows/build/workers-api/)

```ts
await step.waitForEvent<T>(name: string, { type: string, timeout?: WorkflowTimeoutDuration | number })
// type: letters, digits, "-" and "_" only. Timeout throws; we catch it.
const instance = await env.APPROVAL.create({ params });
await (await env.APPROVAL.get(id)).sendEvent({ type: "sign-off", payload });
await instance.status();
```

Runtime compile (docs: https://developers.cloudflare.com/dynamic-workers/getting-started/#using-typescript-and-npm-dependencies, package README)

```ts
import { createWorker } from "@cloudflare/worker-bundler";
const { mainModule, modules, warnings } = await createWorker({ files: { "worker.ts": source }, entryPoint: "worker.ts" });
// mainModule was "bundle.js"; modules had one entry; cloudflare:* imports stay external.
```

Local runner (wrangler 4.170.0 type definitions)

```ts
import { unstable_startWorker } from "wrangler";
const worker = await unstable_startWorker({ config, dev: { server: { hostname, port: 0 }, inspector: false, watch: false, persist: false, logLevel: "warn" } });
await worker.ready; const url = await worker.url; await worker.dispose();
```

## What the tests show

1. Network. With `globalOutbound: null`, plugin `fetch()` and `connect()` both throw `Error: This worker is not permitted to access the internet via global functions like fetch(). It must use capabilities (such as bindings in 'env') to talk to the outside world.` As a control, the same plugin with `globalOutbound: ctx.exports.DenyAllGateway({ props: {} })` gets the gateway's 451 response, so routing is decided by the loader config. No test needs the internet.
2. One stub. `Object.keys(env)` inside the plugin is `["CORE"]`. `CORE.whoami()` returns the `props` the kernel set; the plugin never sees `props`. Calling an undefined method fails with `TypeError: The RPC receiver does not implement the method "deleteEverything".` A binding that was never granted (`env.DB`) is `undefined`. The other ambient channels were checked too: `this.ctx.exports` and `import { exports } from "cloudflare:workers"` list only the plugin's own exports (`App`, `Probe`, `default`), `import { env } from "cloudflare:workers"` lists only `CORE`, and no kernel binding names appear on `globalThis`. Kernel classes (`CoreApi`, `PluginHost`, `ApprovalWorkflow`) and `LOADER` are not reachable.
3. Facets. `PluginHost` stores the plugin source and a fake vault key in its own SQLite tables, then runs `App` as facet `app`. The facet's `sqlite_master` lists only `visits`; `SELECT * FROM supervisor_secrets` from the facet fails with `no such table`. The supervisor's tables do not include `visits`. A counter persists across calls, a second supervisor instance has its own facet database, and `facets.delete()` empties it. Reinstalling changed source (new hash) calls `facets.abort()`; the next call runs the new code (`version()` goes from `probe-v1` to `probe-v2`) and the counter continues from where it was, so facet data survives a code swap. The facet is also network-blocked and can still call `CORE`.
4. Workflows. Only the `waitForEvent` call is wrapped in try/catch, and the catch handles only the timeout error; anything else is rethrown and fails the instance. Locally the timeout arrives as an error with `name` `"Error"` and `message` `"WorkflowTimeoutError: Execution timed out after 2000ms"`, so the check accepts `name === "WorkflowTimeoutError"` or that exact message shape. (While writing this, a broken regex made the check miss the timeout, and the instance went to `errored`, which shows the rethrow path works.) A parked instance reports `running` locally, not `waiting`, so the local status cannot tell "parked in waitForEvent" from "still executing"; the test accepts either and checks the instance has no output after 1.5 seconds. An instance with a 1 hour timeout stays parked until `sendEvent({ type: "sign-off", payload: { decision: "approved" } })`, then completes with `{ outcome: "decided", decision: "approved" }`. An instance with a 2 second timeout completes with `{ outcome: "timed-out", error: "WorkflowTimeoutError: Execution timed out after 2000ms" }`, and the test checks at least 2 seconds passed.
5. Compile. `createWorker` turns `worker.ts` (with an `enum`, interfaces and generics) into one JS module with no TS syntax, and it runs. Handing the raw `.ts` to the loader fails with `Uncaught SyntaxError: Unexpected strict mode reserved word`. A source with a syntax error is reported by `/spike/compile` as a 422. Sent to the load route, the compile step throws before `LOADER` is called, so the route returns 500 and the plugin method never runs.

## Findings that affect the plugin contract

- `@cloudflare/worker-bundler` runs only inside workerd (it imports an `esbuild-wasm` module that only the Workers loader resolves). It does not run in plain Node. So plugin compilation happens in the kernel Worker (or a build Worker), not in a Node CLI. It prints an "experimental, API may change" warning on every `createWorker` call. Pinned to 0.2.6.
- `createWorker` will fetch npm packages from the registry if the plugin source has a `package.json` with dependencies. This spike only used dependency-free plugins. The contract should decide whether plugins may declare npm dependencies; if yes, the build step makes network calls the plugin itself cannot.
- `ctx.exports.X(...)` must be called with an options object. `ctx.exports.DenyAllGateway()` with no argument throws `parameter 1 is not of type 'Options'`; `({ props: {} })` works.
- `ctx.exports` works inside a Durable Object as `this.ctx.exports`, so the supervisor can mint the `CORE` stub for its facet.
- A facet's code is chosen when `facets.get()` first runs its callback. To ship new plugin code, call `facets.abort(name, reason)` and use a new `LOADER.get` id (we key it by the source hash). Tested: storage survives `abort` and the new code sees the old data; `delete` wipes it. This fits versioning and rollback: data lives with the facet, code is swappable. It also means a new plugin version must cope with the old version's tables (schema migrations are a contract question).
- The facet's `env` is the `env` given to `LOADER.get` for that worker, so the same "only the stubs the manifest grants" rule applies to the facet.
- `WorkerLoaderWorkerCode` also has `limits: { cpuMs, subRequests }` and `getEntrypoint(name, { props, limits })`. Not tested here, but useful for per-plugin resource caps.
- Facets need a SQLite-backed supervisor class (`new_sqlite_classes`).
- Locally, the supervisor database also contains a `__miniflare_do_name` table. That is a Miniflare artifact; the facet does not see it.
- Locally a Workflow parked in `waitForEvent` reports `running`, not `waiting`.
- Local Workflow `status()` includes an extra `__LOCAL_DEV_STEP_OUTPUTS` field. Do not depend on it.

## Not verified

- Anything on deployed Cloudflare. Docs say Miniflare "is not a hardened sandbox", so the isolation tests prove the API contract, not the production security boundary.
- Production billing and limits (Dynamic Workers per day, ten Dynamic Workers in flight per DO).
- Long Workflow waits (days); only 1 hour (interrupted) and 2 seconds were run. Workflow behavior across a dev server restart (tests run with `persist: false`).
- `limits`, `tails`, and `facets.clone` were not exercised.
- Plugins with npm dependencies through `createWorker`.
- npm 11 blocks install scripts by default. `package.json` has `allowScripts` for `workerd` (its postinstall sets up the runtime binary). The `esbuild` postinstall is not approved and was not needed.
- Test scripts under `scripts/` are run by Node's type stripping and are not type-checked by `tsc` (we did not add `@types/node`).

## Embedded mode spike E1 (2026-12-10)

Issue #128, design `docs/embed.md` (sections 2, 4.3, 4.4, 13). Question: can an Astro site on Cloudflare, whose Wrangler `main` is a custom entry calling `handle()` from `@astrojs/cloudflare/handler`, also export the kinds of thing the kernel exports: a SQLite Durable Object, a Workflow, a `WorkerEntrypoint` reached through `ctx.exports`, and a Worker Loader call? Local only; nothing was deployed and no Wrangler login was used.

### Result

Yes, under `astro dev`, `astro preview` and `wrangler deploy --dry-run`, with the classes declared in the entry file and with them re-exported from another module through `export *` (the shape of section 4.4). Both Durable Object forms (`exports` and `migrations`) work; both at once are refused at build time. Nothing in `docs/embed.md` is disproved.

| # | Done-when item | Result |
|---|---|---|
| 1 | `astro build` then `wrangler deploy --dry-run` lists the Durable Object, the Workflow and the Loader binding | Pass. Total Upload 488.43 KiB / gzip 135.02 KiB |
| 2a | `astro dev`: Workflow completes, Durable Object answers, entrypoint answers through `ctx.exports`, Loader runs a module, site page renders | Pass |
| 2b | `astro preview`: the same | Pass |
| 3 | Durable Object form | `exports` used for the final site; `migrations` also passes items 1 and 2; both together fail the build |

### Versions

- `astro` 7.5.0, `@astrojs/cloudflare` 14.4.11 (the current major; this is the version `add` should require, `docs/embed.md` section 4.1), `vite` 8.4.2.
- `astro build`, `astro dev` and `astro preview` run through the adapter's dependency `@cloudflare/vite-plugin` 1.72.1 (the adapter asks for `^1.72.0`), which carries its own wrangler 4.171.0, miniflare 5.20261201.0-beta and workerd 1.20261201.1.
- `wrangler deploy --dry-run` ran on the site's own `wrangler` 4.173.1 (miniflare 5.20261208.1, workerd 1.20261208.1).
- Node 26.13.1, npm 11.20.0, Windows 11. Compatibility date `2026-11-25` (the kernel's).
- npm 11 `allowScripts` had to approve both workerd postinstalls (`1.20261201.1` and `1.20261208.1`), since the two toolchains above pin different workerd builds. The `esbuild` postinstall was not approved and was not needed.

### The site

A folder outside this repo with its own `package.json` (not committed anywhere; E2 builds on it). `astro.config.mjs` is `output: "server"`, `adapter: cloudflare()`, nothing else. One page, `src/pages/index.astro`, server-rendered.

`wrangler.jsonc` (the `exports` form):

```jsonc
{
  "name": "opensignoff-spike-embed",
  "main": "./src/worker.ts",
  "compatibility_date": "2026-11-25",
  "workers_dev": false,
  "preview_urls": false,
  "assets": { "directory": "./dist", "binding": "ASSETS" },
  "worker_loaders": [{ "binding": "LOADER" }],
  "durable_objects": { "bindings": [{ "name": "COUNTER", "class_name": "Counter" }] },
  "exports": { "Counter": { "type": "durable-object", "storage": "sqlite" } },
  "workflows": [{ "name": "spike-flow", "binding": "FLOW", "class_name": "SpikeFlow" }]
}
```

The `migrations` form replaces the `exports` line with `"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Counter"] }]`.

`src/classes.ts` holds `Counter extends DurableObject` (writes and counts rows in its SQLite storage; a second method calls `this.ctx.exports.Greeter({ props })` from inside the Durable Object), `SpikeFlow extends WorkflowEntrypoint` (two `step.do` steps, `n * 2` then `+ 1`) and `Greeter extends WorkerEntrypoint` (returns `hello ${this.ctx.props.who}`). `src/worker.ts`:

```ts
import { handle } from "@astrojs/cloudflare/handler";
export * from "./classes";
// ...
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_spike/")) return spike(url.pathname, env, ctx);
    return handle(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
```

The spike routes: `/_spike/do` calls `Counter.hit()` and `greetFromInside()` over RPC; `/_spike/entrypoint` calls `ctx.exports.Greeter({ props: { who: "fetch-handler" } }).greet()`; `/_spike/workflow` runs `env.FLOW.create({ params: { n: 20 } })` and polls `instance.status()` every 200 ms until `complete` or `errored` (20 s cap); `/_spike/loader` runs `env.LOADER.load({ compatibilityDate, mainModule: "plugin.js", modules: { "plugin.js": source }, env: { NOTE: "only-this" }, globalOutbound: null }).getEntrypoint().fetch(...)`, where the module returns `2 + 3`, its `env` keys, and whether `fetch("https://example.com/")` threw.

The first runs had the three classes in `src/worker.ts` itself; the last runs moved them to `src/classes.ts` behind `export *`. Both layouts gave the same results. The built `dist/server/entry.mjs` ends with `export { Counter, Greeter, SpikeFlow, worker_entry_default as default }`.

### 1. Build and dry run

Ran `npx astro build`, then `npx wrangler deploy --dry-run` in the site folder.

- The build writes `dist/server/wrangler.json` (`main: "entry.mjs"`, `assets.directory: "../client"`) and the redirect file `.wrangler/deploy/config.json`, which points at it and also names `dist/server/.prerender/wrangler.json`. This matches `docs/embed.md` section 2 fact 3. `wrangler deploy` read the output config through the redirect.
- The dry run lists:

  ```
  Binding                      Resource
  env.COUNTER (Counter)        Durable Object
  env.FLOW (SpikeFlow)         Workflow
  env.SESSION                  KV Namespace
  env.IMAGES                   Images
  env.ASSETS                   Assets
  env.LOADER                   Worker Loader
  ```

  `Greeter` is not in the list because a `WorkerEntrypoint` reached through `ctx.exports` is an export, not a binding; that is expected.
- Size: 9 modules, 198.17 KiB; Total Upload 488.43 KiB / gzip 135.02 KiB. The same for the `migrations` form; 488.44 KiB with the classes in their own module.

### 2. `astro dev` and `astro preview`

`npx astro dev --port 4391`, then `npx astro build && npx astro preview --port 4392`, each driven by a small script that requests `/` and the spike routes with `curl`. The same output under both, for both Durable Object forms and both layouts (only the count and the ids change):

```
/                    200, "Astro site page", "rendered on the server at <time>"
/_spike/do           {"hit":{"count":1,"storage":"sqlite"},"inside":"hello durable-object"}
/_spike/do           {"hit":{"count":2,"storage":"sqlite"},"inside":"hello durable-object"}
/_spike/entrypoint   {"greet":"hello fetch-handler"}
/_spike/workflow     {"id":"<uuid>","status":"complete","output":{"result":41},"error":null,"ms":237}
/_spike/loader       {"loader":{"from":"loaded-module","sum":5,"envKeys":["NOTE"],"net":"blocked"}}
/_spike/nope         404 "no such spike route"
```

- `astro dev` runs the custom `main` entry (the `/_spike` routes exist only there), not only Astro's own dev handler, so the kernel's code would run under `astro dev` too.
- The Workflow finished in 230 to 280 ms locally under both.
- The loaded module saw only the `env` it was given and its `fetch()` threw with `globalOutbound: null`, as in the issue #1 spike.
- `ctx.exports` works from the fetch handler and from inside the Durable Object (`this.ctx.exports`), the two places the kernel uses it (`worker/kernel/supervisor.ts`).
- `astro dev` and `astro preview` share one local state folder (`.wrangler/state`): the Durable Object count carried on from dev into preview, and also across a switch between the `migrations` and `exports` forms. That says nothing about a deployed Worker.

### 3. `exports` or `migrations`

- `exports` (`{ "type": "durable-object", "storage": "sqlite" }`): items 1 and 2 pass. The output `wrangler.json` carries the `exports` entry and an empty `"migrations": []`.
- `migrations` (`new_sqlite_classes`): items 1 and 2 pass. The output carries the `migrations` entry and an empty `"exports": {}`. Wrangler's check counts only `durable-object` entries in `exports`, so the empty object does not trip the rule below.
- Both at once: `astro build` fails (exit 1) while the Vite plugin reads the config (wrangler's `readConfig`), with: "`migrations` and `exports` are mutually exclusive. Choose one or the other to declare your Durable Object lifecycle, but not both." The dry run was not reached. So a site with both cannot build, and `add` must never produce both (section 4.3 already says it follows the site's one form).
- Read from wrangler's validator, not run: a Workflow entry in `exports` is `{ "type": "workflow", "name": "<workflow name>" }` (optional `limits`, `concurrency`, `schedules`, `default_retention`, `jurisdiction`), and only `durable-object` entries conflict with `migrations`. The spike declared its Workflow in `workflows`, as the kernel does.

### Findings for `docs/embed.md`

- **The adapter adds bindings the site did not write.** With no options, `@astrojs/cloudflare` adds a `SESSION` KV binding (Astro sessions) and an `IMAGES` binding (Cloudflare Images) to the output config, and the output always carries both an `exports` and a `migrations` key, one of them empty. The section 4.1 clash check reads the input `wrangler.jsonc`; the section 9 build check, which reads the output `wrangler.json`, must expect these. Neither name clashes with the `OS_` prefix.
- **`@cloudflare/vite-plugin` 2.0.3 is now npm's `latest`**, but the adapter still depends on `^1.72.0`, and v1 reads Wrangler files. Section 2 fact 5 still holds for sites built through the adapter; the docs page for v2 still sits under `v2-beta`.
- **Section 4.4 holds:** `export *` from a separate module keeps the class names, and `ctx.exports` finds the entrypoint by them.

### Not checked

- Anything on deployed Cloudflare, including that a deploy with `exports` cannot go back to `migrations`, and the real billing of Dynamic Workers from a site Worker.
- A Workflow declared in `exports` (only read from the validator, above).
- Type-checking the entry (`tsc` or `astro check` was not run; Astro's build does not type-check).
- macOS and Linux.
- Everything that is E2's: `run_worker_first`, two hosts, the copied shell, local hosts, the real kernel bundle's size and startup time.

## Embedded mode spike E2 (2026-12-10)

Issue #129, design `docs/embed.md` (sections 2, 4.2, 4.5, 5, 6, 7, 13). Question: on E1's site, with `assets.run_worker_first: true`, can one Worker entry keep the site's pages and files on the public host, serve a prebuilt shell under `/_os/app/` on the admin host only, get its local hosts from a gitignored file under `astro dev` and `astro preview`, and carry the real kernel bundle? Local only; nothing was deployed, no Wrangler login, no `wrangler secret`.

### Result

Yes, with two changes to the design: the site must be served through the adapter's `cf()` helper, not `handle()`, or `astro dev` loses the site's `public/` files and Vite's client scripts; and the local hosts reach the dev Worker through the integration's own Vite plugin (dev) and the build's `dist/server/.dev.vars` (preview), because the adapter does not pass the Vite plugin's `config` option through. Both are fixed in `docs/embed.md`.

| # | Done-when item | Result |
|---|---|---|
| 1 | Output config keeps `run_worker_first` and `ASSETS` | Pass. `dist/server/wrangler.json` has `"assets": { "directory": "../client", "binding": "ASSETS", "run_worker_first": true }`; the dry run lists `env.ASSETS` |
| 2 | Site's static files served when the Worker runs first | `cf()`: pass under dev, preview and the build. `handle()`: pass under preview, fails under `astro dev` (`public/` files and `/@vite/client` are `404`) |
| 3 | App host: site path `404`, `/_os/app/` serves the copied files; public host: `/_os/app/` `404` | Pass under preview and dev (dev serves the shell from the package folder, see below) |
| 4 | Local hosts reach the dev Worker | Pass: `app.localhost` and `localhost` by real name resolution under dev and preview. Hand-off: a virtual module under dev, `dist/server/.dev.vars` under preview |
| 5 | Upload size and startup with the real kernel bundle | Site plus kernel: Total Upload 15972.20 KiB / gzip 4222.24 KiB; local startup profile 144 to 150 ms active (kernel alone 111 to 133 ms, site alone 44 to 51 ms). Local measurement only |
| 6 | `wrangler secret put` before the Worker exists | Read from Wrangler 4.173.1's source, not run: it creates a placeholder Worker with that name and then sets the secret; with piped stdin it does so without asking |

### Versions

As E1: `astro` 7.5.0, `@astrojs/cloudflare` 14.4.11, its `@cloudflare/vite-plugin` 1.72.1 (with wrangler 4.171.0 inside), the site's own `wrangler` 4.173.1, Node 26.13.1, Windows 11. The kernel bundle came from this repo at the E1 branch head (wrangler 4.170.0).

### The site

E1's folder copied to a new folder (outside this repo, not committed), with:

- `wrangler.jsonc`: E1's config plus `"assets": { "directory": "./dist", "binding": "ASSETS", "run_worker_first": true }` and the committed production hosts `"vars": { "OS_APP_HOST": "app.example.com", "OS_PUBLIC_ORIGIN": "https://example.com" }` (section 4.3).
- Site files to serve: `public/hello.txt`, a prerendered page `src/pages/about.astro` (`export const prerender = true`, with an inline site script, the section 5.3 danger case) and, through `build.inlineStylesheets: "never"`, a hashed `/_astro/about.<hash>.css`.
- `os-shell/`: stand-ins for the package's prebuilt shell, copied from this repo's built `dist/` (`index.html`, one CSS and one JS file under `_astro/`). They are built with base `/`, so their own links do not resolve under `/_os/app/`; only the serving was tested.
- `opensignoff-integration.mjs`, the stand-in integration, listed in `integrations`:
  - `astro:build:done` copies `os-shell/` to `new URL("./_os/app/", dir)`. In a server build `dir` is the client output (`dist/client/`), so the shell lands in `dist/client/_os/app/` and is uploaded with the site's assets.
  - Under `astro dev` it adds a Vite middleware that serves `os-shell/` at `/_os/app/` (nothing is built in dev).
  - Local hosts: see item 4.
- `src/worker.ts`, a reduced section 5.1 dispatcher. The role comes from `new URL(request.url).hostname` (no port) compared with the hostname of `OS_APP_HOST` and of `OS_PUBLIC_ORIGIN`:
  - app host: `/` answers with `env.ASSETS.fetch("/_os/app/")`, `/_os/app/*` with `env.ASSETS.fetch(request)`, both with the shell's CSP and headers set in code; `/api/*` goes to the kernel bundle's `fetch`; anything else `404`. The site handler is never called.
  - public host: `/_os/a/*` and `/_os/f/*` answer a stand-in, any other `/_os/*` is `404` before the site handler runs (the site handler's own asset fallback would otherwise serve `/_os/app/*` from the shared asset directory); `/api` and `/mcp` are `404`; the rest is the site.
  - any other host: the site only.
  - `/_spike/whoami` (spike only) echoes the URL, the `Host` header and the role.

`matrix.sh` requests `/`, `/about/`, `/hello.txt`, the `/_astro/*.css`, `/_os/app/`, `/_os/app/index.html`, a shell CSS file, a missing shell file, `/_os/a/x`, `/api/me`, `/mcp` and `/nope` on `app.localhost`, `localhost` and `other.localhost`, by real name resolution (no `Host` override, no `--resolve`): curl resolves `*.localhost` to the loopback address.

### 1. Output config

`npx astro build` then `npx wrangler deploy --dry-run`. The output `dist/server/wrangler.json` keeps `"run_worker_first": true` and `"binding": "ASSETS"` next to `"directory": "../client"`, and the production `vars`. The dry run lists `env.ASSETS`, `env.OS_APP_HOST ("app.example.com")` and `env.OS_PUBLIC_ORIGIN ("https://example.com")` beside E1's bindings, and read the asset directory that holds `_os/app/`. Without the kernel: Total Upload 498.21 KiB / gzip 138.49 KiB.

### 2. The site's static files with the Worker first

Two ways to serve the site from the entry, both tried:

- `handle(request, env, ctx)` from `@astrojs/cloudflare/handler` (the design's shape). Under `astro preview` it serves `/`, the prerendered `/about/`, `/hello.txt` and the `/_astro/*.css` (it looks the path up in the build manifest, then falls back to `env.ASSETS`). Under `astro dev` it does not: `/hello.txt`, `/@vite/client` and `/@id/astro/runtime/client/dev-toolbar/entrypoint.js` are all Astro's `404` page. Why, read from the adapter's and the Vite plugin's source: with `run_worker_first: true` the Cloudflare Vite plugin sends every dev request to the Worker first (its `cloudflarePreMiddleware`), and in dev `handle()` takes Astro's fallback `404` route from `devMatch()` as a match, so it never tries `env.ASSETS`; `cf()` first checks that the route's pattern matches the path. A dev site would run with no client scripts, no HMR and no `public/` files.
- `cf(state, env, ctx)` with `FetchState`, `astro` and `finalize` (from `@astrojs/cloudflare/fetch` and `astro/fetch`): `const state = new FetchState(request); const asset = await cf(state, env, ctx); if (asset) return asset; return finalize(state, await astro(state));`. `cf()` checks that the matched route really matches the path before skipping the asset fallback. Under dev it serves `/hello.txt` and `/@vite/client` (`env.ASSETS` in dev runs Vite's middleware), under preview everything `handle()` serves. Imported statically at the top of the Wrangler `main` entry and through a dynamic `import()`: both build and run the same.

The `/_astro/*.css` is `404` under dev on every host, as expected: dev serves styles from other URLs.

`_headers` applies to `env.ASSETS.fetch` answers: the adapter's `_headers` (`/_astro/*` `Cache-Control: public, max-age=31536000, immutable`) is on the CSS answer through both paths. So the site's `_headers` rules also apply to the shell's files when their pattern matches `/_os/app/*` (for example `/*`). The dispatcher sets the shell's headers with `set`, which replaces a header of the same name; a header the shell does not set would come through.

### 3. The two hosts

Under `astro preview` (final build, `cf()`):

```
host app.localhost
/                         200 text/html   the shell's index.html, with the shell's CSP and X-Frame-Options DENY
/about/  /hello.txt  /_astro/about.<hash>.css  /nope  /mcp  /_os/a/x    404 "Not found"
/_os/app/                 200 text/html   the shell's index.html
/_os/app/index.html       307 -> /_os/app/
/_os/app/_astro/index.<hash>.css   200 text/css
/_os/app/missing.js       404
/api/me                   401 {"error":{"code":"auth.required","message":"Sign in first."}}   (the real kernel)
host localhost (public)
/  /about/  /hello.txt  /_astro/about.<hash>.css   200 (the site)
/_os/app/  /_os/app/index.html  /_os/app/_astro/...css  /_os/app/missing.js   404 "Not found"
/_os/a/x                  200 public router stand-in
/api/me  /mcp             404
/nope                     404 (the site's 404 page)
host other.localhost
as localhost, except /_os/a/x 404
```

Under `astro dev` the same, except: `/_os/app/index.html` is `200` (the integration's middleware, not the assets layer), `/_astro/*.css` is `404` on every host (above), and `/@vite/client` is `200` on `localhost` and `404` on `app.localhost` (the shell is prebuilt and needs no Vite client).

- `run_worker_first: true` holds locally: on the app host `/hello.txt` and the prerendered `/about/` exist in the asset directory and still get the dispatcher's `404`, so no site page or site script reaches the admin origin.
- `/_os/app/index.html` redirects to `/_os/app/` (the assets layer's default HTML handling), so `/` on the app host must fetch `/_os/app/`, not `/_os/app/index.html`.
- Dev shell: the integration's middleware is registered after the Cloudflare plugin's pre-middleware, so a browser request to `/_os/app/*` goes to the Worker first; the middleware only answers the Worker's own `env.ASSETS.fetch`. `/_os/app/` on `localhost` and `other.localhost` stayed `404` in dev.
- E1's routes (`/_spike/do`, `entrypoint`, `workflow`, `loader`) still pass on the public host under dev and preview, with the kernel bundle imported.

### 4. Local hosts

`opensignoff.local.json` (gitignored) holds `{ "appHost": "app.localhost", "publicOrigin": "http://localhost:4393" }`. The dispatcher compares hostnames only, so the port does not matter. `app.localhost`, `localhost` and `other.localhost` all reached the dev Worker under `astro dev` (port 4393) and `astro preview` (port 4394) with no hosts file and no `allowedHosts` setting; `127.0.0.1` did not connect under preview (it listens on `localhost`).

How the integration hands the hosts to the Worker, three candidates tried:

- **Vite plugin `config` option through the adapter (design section 4.5's example): not available.** `@astrojs/cloudflare` 14.4.11's `Options` picks only `auxiliaryWorkers`, `configPath`, `inspectorPort`, `persistState` and `remoteBindings` from the Vite plugin's config, and the adapter sets `config` itself (spread after the user's options).
- **`process.env` with `CLOUDFLARE_INCLUDE_PROCESS_ENV=true`, set in `astro:config:setup`: works, rejected.** Wrangler's `getVarsForDev` then adds the whole process environment to the dev Worker's `env` (100 keys, `PATH` among them, against 8 without it), and it is skipped entirely when a `.dev.vars` exists, which section 4.5 creates for the secrets.
- **Chosen: a virtual module for dev and `dist/server/.dev.vars` for preview.**
  - Under `astro dev` the integration adds a Vite plugin that resolves `virtual:opensignoff/local` to the two hosts; in any build it resolves to `null`, so no local host reaches a bundle (the built `entry.mjs` reads only `env.OS_APP_HOST` and `env.OS_PUBLIC_ORIGIN`, and holds neither `app.localhost` nor the module id). The dispatcher uses the module's hosts when it is not `null`, else the vars.
  - `astro preview` runs the built Worker, where the module is `null`. Preview reads `dist/server/.dev.vars`, which the Cloudflare Vite plugin writes at build time for preview only (from the site's `.dev.vars`) and which `wrangler deploy` does not upload. In `astro:config:setup` with `command === "preview"` the integration merges `OS_APP_HOST` and `OS_PUBLIC_ORIGIN` into that file. Preview then saw the local hosts (`role: "app"` on `app.localhost`). A dry run with that merged file in place still listed `env.OS_APP_HOST ("app.example.com")` and `env.OS_PUBLIC_ORIGIN ("https://example.com")` and uploaded no `.dev.vars`.
  - With `"secrets": { "required": ["OS_VAULT_KEY"] }` declared and a site `.dev.vars` holding `OS_VAULT_KEY` and `SITE_OWN`, the build's `dist/server/.dev.vars` held only `OS_VAULT_KEY` (`SITE_OWN` dropped, as section 4.5 says), and the merged `OS_APP_HOST` and `OS_PUBLIC_ORIGIN` still overrode the committed vars in preview. Wrangler's `getVarsForDev` (4.171.0 and 4.173.1) keeps a `.dev.vars` key when it is listed in `secrets.required` or already declared in `vars`, and drops the rest.

### 5. The real kernel bundle

`node scripts/build-shell.ts` then `npx wrangler deploy --dry-run --outdir <spike folder>/kernel-out` in this repo's worktree: `index.js` (2.0 MiB), the bundler's `esbuild.wasm` (13.3 MiB, loaded by a dynamic `import()`) and a source map. Kernel alone: Total Upload 15679.73 KiB / gzip 4104.50 KiB. The spike entry then added `export * from "../kernel-out/index.js"` and `import kernel from "../kernel-out/index.js"`, sending `/api/*` on the app host to `kernel.fetch`.

- `astro build` bundled it with no error; the Vite plugin emitted the wasm as `_astro/<hash>-esbuild.<hash>.wasm` (a `compiled-wasm` module in the dry run). The built entry ends with `export { ApprovalQueue, ..., Counter, ..., PluginSupervisor, ..., SpikeFlow, TicketWorkflow, WorkflowsStub, worker_entry_default as default }`: the kernel's classes and the site's side by side.
- Dry run, site plus kernel: 16 modules, 14103.96 KiB; **Total Upload 15972.20 KiB / gzip 4222.24 KiB**, about a quarter of the 64 MiB limit (section 2 fact 9). With `cf()` imported statically instead of through `import()`: 15970.58 KiB / gzip 4220.74 KiB. The site adds about 290 KiB to the kernel.
- Startup: `npx wrangler check startup` (Wrangler 4.173.1) bundles the Worker, starts it in the local workerd and writes a CPU profile of the startup phase. Three runs each, "Active" time: site plus kernel 144.0, 147.4, 149.9 ms; kernel alone (run in this repo) 110.9, 116.3, 133.3 ms; site alone (kernel import removed) 48.3, 43.8, 50.7 ms. Wrangler says the local profile is not the deployed startup time. The limit is 1 second of global scope.
- Under dev and preview the combined Worker answered `/api/me` on the app host with the kernel's `401 auth.required` (no D1 or other kernel binding was configured; the route needs none to refuse).

### 6. `wrangler secret put` before the Worker exists

Read from `wrangler-dist/cli.js` in Wrangler 4.173.1, not run. `secret put` sends the secret; when the API answers "not found" (`isWorkerNotFoundError`, which `secret put` calls: error code 10007 or 10090), it calls `createDraftWorker`, which asks "There doesn't seem to be a Worker called "<name>". Do you want to create a new Worker with that name and add secrets to it?" (default yes), uploads a placeholder Worker (`export default { fetch() {} }`, no compatibility date, no bindings, no assets) under that name, and sends the secret again. In a non-interactive context (stdin or stdout not a TTY, or CI) `confirm` takes the fallback, also yes. Section 7's commands pipe the value into `wrangler secret put`, so stdin is not a TTY: they would create the placeholder Worker without asking. The Worker name comes from the config Wrangler finds (the site's `wrangler.jsonc`, or the build's redirected output config, which carries the same name).

So `add` can set the secrets before the first deploy, and the first deploy replaces the placeholder's code. What this does on a deployed account (whether the placeholder gets a workers.dev route, how a later Workers Builds connection treats it) was not checked.

### Findings for `docs/embed.md`

- Serve the site through `cf()` (section 4.4 entry, section 2 fact 2), not `handle()`, because of `astro dev` (item 2).
- The local hosts reach the dev Worker by a virtual module and `dist/server/.dev.vars`, not the Vite plugin's `config` option (section 4.5); `.dev.vars` drops only keys that are neither required secrets nor declared vars.
- `/` on the app host fetches `/_os/app/`; the site's `_headers` rules also reach the shell's answers (sections 5.1, 5.3).
- In dev the shell comes from the package folder through a Vite middleware that only `env.ASSETS` reaches (sections 4.2, 6).
- `wrangler secret put` creates a placeholder Worker when there is none (section 7).
- Size and local startup numbers (section 2 fact 9).

### Not checked

- Anything deployed: `run_worker_first` on Cloudflare's edge, the real startup time, the placeholder Worker from `secret put`, workers.dev and custom domains.
- The shell built with base `/_os/app/` (the stand-ins are built with base `/`).
- The kernel's routes beyond `/api/me` refusing, with D1, Durable Object and Workflow bindings configured in the site (phase 1 and 3 work).
- A site that has its own `_headers` rule for `/*`; only the adapter's `/_astro/*` rule was seen applying.
- `astro dev` on a host other than `*.localhost`, macOS and Linux, type-checking the entry.
- `cf()` against `handle()` beyond one server-rendered page, one prerendered page and a few files: middleware, sessions, actions, image transforms, error pages. `astro/fetch` and `fetchFile` are documented in Astro 7 (since 7.0.0) and not marked experimental; that was read from Astro 7.5.0's types, nothing more.
- The esbuild wasm in the kernel bundle at runtime: it was bundled and uploaded in the dry run, but nothing under dev or preview loaded it (the kernel imports it on demand).
- A browser: only curl requested the `*.localhost` hosts.
- The dispatcher's `local` option as `docs/embed.md` section 4.4 now describes it: the spike imported the virtual module in its own entry, which was also its dispatcher.
