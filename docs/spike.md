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
