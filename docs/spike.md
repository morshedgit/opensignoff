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
- `plugins/probe/worker.ts`: a TypeScript plugin that reports what it can and cannot do. The test reads it from disk and posts the source to the kernel, which compiles and loads it. This mirrors the real path (source arrives over MCP or git, not in the kernel bundle).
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
