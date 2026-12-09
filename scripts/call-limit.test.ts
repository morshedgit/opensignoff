// Issue #46: a plugin call has a time limit. Once a call (here an action) has
// run longer than the limit, its stubs are refused even though the call has
// not returned, so a call that never settles cannot keep working stubs.
//
// Local runtime only (wrangler's workerd). The limit is 5 minutes on a
// deployed Worker; this test kernel lowers it to 4 seconds with the test-only
// TEST_CALL_LIMIT_MS, which is honoured only when the test routes are on. A
// kernel of its own, so no other test runs under the short limit.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

const LIMIT_MS = 4000;
// How long the plugin keeps trying before it gives up: far past the limit,
// so a slow machine still sees the refusal.
const TRY_FOR_MS = 30_000;
// How often the prune test starts a fresh call (each one prunes).
const POLL_MS = 1000;

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
const clients: Client[] = [];

before(async () => {
  k = await startKernel({ vars: { TEST_CALL_LIMIT_MS: String(LIMIT_MS) } });
  A = api(k);
  owner = await A.setup();
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await k?.stop();
});

let counter = 0;
const uniqueName = (prefix: string) => `${prefix}-${process.pid % 1000}-${++counter}`;

// `linger` uses its own ctx.env once at once, then again every 250 ms until a
// stub call is refused or TRY_FOR_MS has passed, and reports both results.
function lingerBundle(name: string): Bundle {
  return bundle({
    name,
    scopes: ["crm.contacts.read"],
    actions: ["linger", "call", "lingerUntilEnded"],
    migrations: ["CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);"],
    worker: `
async function tryStub(env: any, o: any) {
  try { return { ok: true, value: await env[o.binding][o.method](...(o.args ?? [])) }; }
  catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
export default {
  actions: {
    async linger(input: any, ctx: any) {
      const o = input.o;
      const start = Date.now();
      const first = await tryStub(ctx.env, o);
      let last = first;
      let tries = 0;
      while (last.ok && Date.now() - start < o.tryForMs) {
        await pause(250);
        tries++;
        last = await tryStub(ctx.env, o);
      }
      return { first, last, tries, ms: Date.now() - start };
    },
    call(input: any, ctx: any) { return tryStub(ctx.env, input.o); },
    // Keeps trying every 250 ms until the refusal stops being "overtime"
    // (the id was dropped, so it reads "ended") or tryForMs has passed.
    async lingerUntilEnded(input: any, ctx: any) {
      const o = input.o;
      const start = Date.now();
      let last = await tryStub(ctx.env, o);
      while ((last.ok || /call time limit/.test(last.error)) && Date.now() - start < o.tryForMs) {
        await pause(250);
        last = await tryStub(ctx.env, o);
      }
      return { last, ms: Date.now() - start };
    },
  },
};
`,
  });
}

const find = { binding: "CRM", method: "findContacts", args: [{ email: "nobody@example.test" }] };
const overtime = /belongs to a call of plugin .* that has run longer than the call time limit/;

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

async function act(plugin: string, action: string, input: unknown = {}) {
  const res = await k.post(`/test/plugins/${plugin}/actions/${action}`, { input });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result;
}

describe("a call past the time limit: its stubs are refused while it is still running", () => {
  const p = uniqueName("linger");

  before(async () => {
    await install(lingerBundle(p));
  });

  test("the call's own ctx.env works at first, is refused after the limit, and a fresh call works again", async () => {
    const r = await act(p, "linger", { o: { ...find, tryForMs: TRY_FOR_MS } });
    assert.equal(r.first.ok, true, `at the start: ${JSON.stringify(r)}`);
    assert.equal(r.last.ok, false, `still working after ${r.ms} ms: ${JSON.stringify(r)}`);
    assert.match(r.last.error, overtime);
    assert.ok(r.ms >= LIMIT_MS - 500, `refused after ${r.ms} ms, before the ${LIMIT_MS} ms limit`);
    const fresh = await act(p, "call", { o: find });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
  });

  test("the refusal writes a routine stub.refused line with the reason, and no notification", async () => {
    const log = (await A.get(`/plugins/${p}/log`, owner)).body.log as { kind: string; message: string; data: any }[];
    const lines = log.filter((l) => l.kind === "stub.refused");
    assert.ok(lines.length >= 1, JSON.stringify(log));
    assert.match(lines[0].message, /its call had run longer than the call time limit/);
    assert.deepEqual(lines[0].data, { binding: "CRM", method: "findContacts", reason: "overtime" });
    const attention = (await A.get(`/plugins/${p}/log?attention=1`, owner)).body.log as { kind: string }[];
    assert.ok(!attention.some((l) => l.kind === "stub.refused"), "routine, not attention");
  });
});

describe("a call far past its deadline is forgotten, and its stubs are still refused", () => {
  const p = uniqueName("prune");

  before(async () => {
    await install(lingerBundle(p));
  });

  test("a later call prunes it, so its id reads as ended instead of overtime", async () => {
    // No fixed sleeps to line up: the slow call retries until its refusal
    // stops saying "overtime", while this test starts fresh calls (each one
    // prunes) once a second until the slow call settles. Under load the
    // pruning only happens later, so the upper bound is generous. Without
    // the prune the entry stays "overtime" and the slow call gives up at
    // tryForMs with the overtime message.
    let settled = false;
    const slow = k
      .post(`/test/plugins/${p}/actions/lingerUntilEnded`, { input: { o: { ...find, tryForMs: TRY_FOR_MS } } })
      .finally(() => {
        settled = true;
      });
    try {
      while (!settled) {
        await act(p, "call", { o: find });
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    } catch (err) {
      // Let the slow call finish (it gives up by TRY_FOR_MS), so it does not
      // outlive this test or end as an unhandled rejection.
      await slow.catch(() => {});
      throw err;
    }
    const res = await slow;
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const r = res.body.result;
    // The id is forgotten only after the grace window (two limits), so a
    // prune inside the window would show here as a refusal before 2 limits.
    assert.ok(r.ms >= 2 * LIMIT_MS - 500, `refused as ended after ${r.ms} ms, inside the grace window of ${2 * LIMIT_MS} ms`);
    assert.ok(r.ms < 3 * LIMIT_MS + POLL_MS, `refused as ended only after ${r.ms} ms; a call after ${2 * LIMIT_MS} ms should have pruned it`);
    assert.equal(r.last.ok, false, `its stub still worked: ${JSON.stringify(r)}`);
    assert.match(r.last.error, /that has ended/);
    assert.doesNotMatch(r.last.error, /call time limit/);
  });
});

describe("a preview call past the time limit", () => {
  test("its preview stubs are refused too", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "call-limit" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    clients.push(client);
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      const text = r.content.map((c) => c.text).join("");
      assert.notEqual(r.isError, true, `${name}: ${text}`);
      return JSON.parse(text);
    };
    const pv = await tool("preview_plugin", { bundle: lingerBundle(uniqueName("preview-linger")) });
    const r = await tool("preview_call_action", { previewId: pv.previewId, action: "linger", input: { o: { ...find, tryForMs: TRY_FOR_MS } } });
    const v = r.result.value;
    assert.equal(v.first.ok, true, JSON.stringify(v));
    assert.equal(v.last.ok, false, JSON.stringify(v));
    assert.match(v.last.error, overtime);
  });
});
