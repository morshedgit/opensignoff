// Issue #15: every plugin Dynamic Worker runs with `limits` (cpuMs,
// subRequests; see PLUGIN_LIMITS in worker/kernel/plugin-limits.ts). These tests
// drive a plugin past each limit under wrangler's local workerd and check the
// call is stopped and the failure reaches the caller.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { PLUGIN_LIMITS } from "../worker/kernel/plugin-limits.ts";
import { startKernel, type Started } from "./harness.ts";
import { bundle } from "./kit.ts";

let k: Started;
before(async () => {
  k = await startKernel();
});
after(async () => {
  await k?.stop();
});

const name = `limits-${process.pid % 1000}`;

async function install() {
  const res = await k.post("/test/plugins/install", {
    bundle: bundle({
      name,
      scopes: ["crm.contacts.read"],
      actions: ["quick", "burn", "spam"],
      migrations: ["CREATE TABLE t (id INTEGER PRIMARY KEY);"],
      worker: `
export default {
  actions: {
    quick() { return { ok: true }; },
    // Busy loop: CPU time, not wall time. Far past cpuMs.
    burn(input: any) {
      const end = Date.now() + input.o.ms;
      let n = 0;
      while (Date.now() < end) n++;
      return { n };
    },
    // Many stub calls: each one is a subrequest.
    async spam(input: any, ctx: any) {
      let done = 0;
      for (let i = 0; i < input.o.count; i++) {
        await ctx.env.CRM.findContacts({ email: "nobody@example.test" });
        done++;
      }
      return { done };
    },
  },
};
`,
    }),
  });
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
    const r = await run("burn", { o: { ms: PLUGIN_LIMITS.cpuMs + 1500 } });
    if (r.status === 200) return t.skip(`local workerd does not enforce cpuMs: ${JSON.stringify(r.body)}`);
    assert.notEqual(r.status, 400, JSON.stringify(r.body));
    assert.ok(r.body.error, JSON.stringify(r.body));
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
