// Issue #15: every plugin Dynamic Worker runs with `limits` (cpuMs,
// subRequests; see PLUGIN_LIMITS in worker/kernel/plugin-limits.ts). These tests
// drive a plugin past each limit under wrangler's local workerd and check the
// call is stopped and the failure reaches the caller.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import type { Bundle } from "../contract/v0/validate.ts";
import { PLUGIN_LIMITS } from "../worker/kernel/plugin-limits.ts";
import { startKernel, type Started } from "./harness.ts";


let k: Started;
before(async () => {
  k = await startKernel();
});
after(async () => {
  await k?.stop();
});

const name = "limits-probe";

// The probe bundle is a real directory so the post-deploy check installs the
// same files (docs/deploy.md section 6).
function readProbe(): Bundle {
  const root = new URL("./probes/limits-probe/", import.meta.url);
  const files: Bundle = {};
  const walk = (rel: string) => {
    for (const e of readdirSync(new URL(rel || ".", root)).sort()) {
      if (statSync(new URL(rel + e, root)).isDirectory()) walk(`${rel}${e}/`);
      else files[rel + e] = readFileSync(new URL(rel + e, root), "utf8");
    }
  };
  walk("");
  return files;
}

async function install() {
  const res = await k.post("/test/plugins/install", { bundle: readProbe() });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

const run = (action: string, input: unknown) => k.post(`/test/plugins/${name}/actions/${action}`, { input });

describe("plugin resource limits", () => {
  before(install);

  test("the limits are conservative and finite", () => {
    assert.ok(PLUGIN_LIMITS.cpuMs > 0 && PLUGIN_LIMITS.cpuMs <= 30_000);
    assert.ok(PLUGIN_LIMITS.subRequests > 0 && PLUGIN_LIMITS.subRequests <= 10_000);
  });

  test("a normal call is unaffected", async () => {
    const r = await run("quick", {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.result, { ok: true });
  });

  // Finding (issue #15, wrangler's local workerd): `limits` on the Worker
  // Loader is accepted but NOT enforced here. With cpuMs 200 a 600 ms busy
  // loop completed, and with subRequests 20 a plugin made 120 stub calls. So
  // these two tests probe: if the runtime stops the call they assert the
  // failure is visible to the caller; if it does not they skip with that
  // reason instead of faking a pass. Enforcement is a post-deploy check
  // (docs/deploy.md section 6).
  test("a plugin that burns CPU past cpuMs is stopped", async (t) => {
    // Calibrate with a small bounded loop, then ask for about 3x the limit.
    const small = 20_000_000;
    const t0 = Date.now();
    const c = await run("burn", { o: { n: small } });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const perIter = Math.max(Date.now() - t0, 1) / small;
    const n = Math.ceil((PLUGIN_LIMITS.cpuMs * 3) / perIter);
    const r = await run("burn", { o: { n } });
    if (r.status === 200) return t.skip(`local workerd does not enforce cpuMs (${n} iterations completed): ${JSON.stringify(r.body)}`);
    assert.notEqual(r.status, 400, JSON.stringify(r.body));
    assert.ok(r.body.error, JSON.stringify(r.body));
  });

  test("the wiring: PLUGIN_LIMITS is passed to the Worker Loader code and to getDurableObjectClass", () => {
    // Local workerd does not enforce the limits, so nothing else fails if the
    // wiring is removed.
    const src = readFileSync(new URL("../worker/kernel/supervisor.ts", import.meta.url), "utf8");
    assert.match(src, /globalOutbound: null,\s*limits: \{ \.\.\.PLUGIN_LIMITS \}/, "loader code must carry limits");
    assert.match(src, /getDurableObjectClass\(FACET_CLASS,\s*\{\s*limits:\s*\{\s*\.\.\.PLUGIN_LIMITS\s*\}\s*\}\)/);
  });

  test("a plugin that makes more stub calls than subRequests is stopped", async (t) => {
    const r = await run("spam", { o: { count: PLUGIN_LIMITS.subRequests + 100 } });
    if (r.status === 200) return t.skip(`local workerd does not enforce subRequests: ${JSON.stringify(r.body)}`);
    assert.notEqual(r.status, 400, JSON.stringify(r.body));
    assert.ok(r.body.error, JSON.stringify(r.body));
  });

  test("the plugin works again afterwards", async () => {
    const r = await run("quick", {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });
});
