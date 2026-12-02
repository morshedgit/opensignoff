// Issue #1 spike. Starts the kernel Worker in Wrangler's local runtime and
// asserts over HTTP. Run with `npm test`.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { pluginSource, startKernel, type Started } from "./harness.ts";

let k: Started;
const source = pluginSource("probe");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOT_PERMITTED = /not permitted to access the internet/;

before(async () => {
  k = await startKernel();
});

after(async () => {
  await k?.stop();
});

async function sandbox(method: string, args: unknown[] = [], outbound: "none" | "gateway" = "none") {
  const res = await k.post(`/spike/sandbox/${method}`, { source, plugin: "probe", args, outbound });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result;
}

describe("5. TypeScript plugin source is compiled before loading", () => {
  test("worker.ts compiles to a single JS module with the TS syntax removed", async () => {
    const res = await k.post("/spike/compile", { source });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.deepEqual(res.body.moduleNames, [res.body.mainModule]);
    assert.doesNotMatch(res.body.code, /\benum Marker\b/);
    assert.doesNotMatch(res.body.code, /interface PluginEnv/);
    assert.match(res.body.code, /from "cloudflare:workers"/, "cloudflare:* imports stay external");
  });

  test("the compiled plugin runs and reports the TS-only marker", async () => {
    assert.equal(await sandbox("marker"), "compiled-from-typescript");
    const http = await k.post("/spike/sandbox-http", { source, plugin: "probe" });
    assert.equal(http.status, 200);
    assert.deepEqual(http.body, { marker: "compiled-from-typescript", envKeys: ["CORE"] });
  });

  test("negative: raw TypeScript handed to the loader without compiling fails", async () => {
    const res = await k.post("/spike/sandbox-http", { source, plugin: "probe", compile: false });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.match(res.body.loadError, /SyntaxError/);
  });

  test("negative: a TypeScript syntax error is reported, not loaded", async () => {
    const res = await k.post("/spike/compile", { source: "export default { fetch( { return new Response('x') } " });
    assert.equal(res.status, 422);
    assert.equal(res.body.ok, false);
    assert.ok(res.body.error.length > 0);
  });
});

describe("1. Worker Loader with globalOutbound: null blocks the network", () => {
  test("fetch() from the plugin throws", async () => {
    const r = await sandbox("tryFetch", ["https://example.com/"]);
    assert.equal(r.ok, false);
    assert.match(r.error, NOT_PERMITTED);
  });

  test("connect() from the plugin throws", async () => {
    const r = await sandbox("tryConnect");
    assert.equal(r.ok, false);
    assert.match(r.error, NOT_PERMITTED);
  });

  test("control: with a gateway as globalOutbound, fetch() reaches the gateway instead", async () => {
    const r = await sandbox("tryFetch", ["https://example.com/"], "gateway");
    assert.deepEqual(r, { ok: true, value: 451 });
  });
});

describe("2. The plugin gets exactly one RPC stub and nothing else", () => {
  test("env holds only CORE", async () => {
    assert.deepEqual(await sandbox("envKeys"), ["CORE"]);
  });

  test("the plugin can call CORE, and the kernel sees the props it set", async () => {
    const r = await sandbox("callCore");
    assert.deepEqual(r, { ok: true, value: { whoami: { plugin: "probe" }, echo: "core heard probe: hello" } });
  });

  test("negative: a method CORE does not define is rejected", async () => {
    const r = await sandbox("callUndeclared");
    assert.equal(r.ok, false);
    assert.match(r.error, /does not implement the method "deleteEverything"/);
  });

  test("negative: a binding that was not granted is absent", async () => {
    const r = await sandbox("readUnboundEnv");
    assert.deepEqual(r, { ok: false, error: "Error: DB is not bound" });
  });

  test("negative: ambient channels expose only the plugin's own exports and CORE", async () => {
    const r = await sandbox("ambient");
    assert.deepEqual(r, {
      ctxExports: ["App", "Probe", "default"],
      importedEnv: ["CORE"],
      importedExports: ["App", "Probe", "default"],
      globalNames: [],
    });
  });
});

describe("3. Supervisor Durable Object runs the plugin as a Facet with its own SQLite", () => {
  const host = "facet-test";
  const call = async (method: string, args: unknown[] = []) => {
    const res = await k.post(`/spike/facet/${host}/call/${method}`, { args });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.result;
  };

  test("install stores the source in the supervisor database", async () => {
    const res = await k.post(`/spike/facet/${host}/install`, { source, plugin: "probe" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.hash, /^[0-9a-f]{64}$/);
  });

  test("facet state persists across calls in its own database", async () => {
    assert.equal(await call("bump"), 1);
    assert.equal(await call("bump"), 2);
  });

  test("facet sees only its own tables", async () => {
    assert.deepEqual(await call("tables"), ["visits"]);
  });

  test("negative: facet cannot read the supervisor database", async () => {
    const r = await call("readSupervisorTable");
    assert.equal(r.ok, false);
    assert.match(r.error, /no such table: supervisor_secrets/);
  });

  test("supervisor database does not contain the facet's tables", async () => {
    const res = await k.get(`/spike/facet/${host}/supervisor-tables`);
    const tables: string[] = res.body.result;
    assert.ok(tables.includes("supervisor_secrets"));
    assert.ok(tables.includes("plugin_code"));
    assert.ok(!tables.includes("visits"));
  });

  test("facet is sandboxed too: no network, CORE stub works", async () => {
    const f = await call("tryFetch", ["https://example.com/"]);
    assert.equal(f.ok, false);
    assert.match(f.error, NOT_PERMITTED);
    assert.deepEqual(await call("callCore"), { ok: true, value: { plugin: "probe" } });
  });

  test("a second supervisor instance has a separate facet database", async () => {
    await k.post(`/spike/facet/other-host/install`, { source, plugin: "probe" });
    const res = await k.post(`/spike/facet/other-host/call/bump`, {});
    assert.equal(res.body.result, 1);
  });

  test("abort plus new code: the facet runs the new version and keeps its data", async () => {
    assert.equal(await call("version"), "probe-v1");
    assert.equal(await call("bump"), 3);
    const v2 = source.replace('"probe-v1"', '"probe-v2"');
    assert.notEqual(v2, source);
    const res = await k.post(`/spike/facet/${host}/install`, { source: v2, plugin: "probe" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(await call("version"), "probe-v2");
    assert.equal(await call("bump"), 4);
  });

  test("facets.delete() wipes the facet database", async () => {
    await k.post(`/spike/facet/${host}/delete`, {});
    assert.equal(await call("bump"), 1);
  });
});

describe("4. Workflow pauses on waitForEvent and resumes on sendEvent", () => {
  async function waitFor(id: string, done: (s: any) => boolean, ms = 20_000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const s = (await k.get(`/spike/workflow/${id}`)).body;
      if (done(s)) return s;
      if (Date.now() > deadline) throw new Error(`timed out waiting on workflow ${id}: ${JSON.stringify(s)}`);
      await sleep(250);
    }
  }

  test("waits, then resumes with the sign-off payload", async () => {
    const { id } = (await k.post("/spike/workflow", { timeout: "1 hour" })).body;
    const waiting = await waitFor(id, (s) => s.status === "waiting" || s.status === "running");
    // Give it time to reach waitForEvent; it must not finish on its own.
    await sleep(1000);
    const still = (await k.get(`/spike/workflow/${id}`)).body;
    assert.notEqual(still.status, "complete", JSON.stringify({ waiting, still }));

    const sent = await k.post(`/spike/workflow/${id}/sign-off`, { decision: "approved" });
    assert.equal(sent.status, 200);
    const done = await waitFor(id, (s) => s.status === "complete" || s.status === "errored");
    assert.equal(done.status, "complete", JSON.stringify(done));
    assert.deepEqual(done.output, { outcome: "decided", decision: "approved" });
  });

  test("negative: no sign-off before the timeout takes the timeout path", async () => {
    const { id } = (await k.post("/spike/workflow", { timeout: "2 seconds" })).body;
    const done = await waitFor(id, (s) => s.status === "complete" || s.status === "errored");
    assert.equal(done.status, "complete", JSON.stringify(done));
    assert.equal(done.output.outcome, "timed-out");
    assert.match(done.output.error, /timed out/i);
  });
});
