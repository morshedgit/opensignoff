// Issue #50: an approved http.write that times out leaves a visible failed
// state. The decision stands (the ticket stays "approved"), but the ticket's
// result, the inbox payload and the plugin log all say that the send did not
// go through, in kernel words, and nothing retries it.
//
// Local runtime only. The gateway timeout is 30 s on a deployed Worker; this
// test kernel lowers it to 1 s with the test-only TEST_GATEWAY_TIMEOUT_MS.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

const SECRET = "sk_send_secret_never_shown";
const UPSTREAM_TEXT = "UPSTREAM-ERROR-BODY-SHOULD-NEVER-BE-SHOWN-RAW";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let target: Server;
let hits = 0;
const name = `sendfail-${process.pid % 1000}`;

before(async () => {
  target = createServer((req, res) => {
    hits++;
    if (req.url === "/slow") {
      // Never answers in time; a late body that would be upstream text.
      setTimeout(() => res.end(UPSTREAM_TEXT), 5000);
      return;
    }
    res.end("{}");
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  k = await startKernel({ vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "api.partner.test": origin }), TEST_GATEWAY_TIMEOUT_MS: "1000" } });
  A = api(k);
  owner = await A.setup();
  const res = await k.post("/test/plugins/install", {
    bundle: bundle({
      name,
      scopes: ["http.write"],
      http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Partner key.", hosts: ["api.partner.test"] }] },
    }),
  });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  assert.equal((await A.post(`/plugins/${name}/credentials/partner-key`, { secret: SECRET }, owner)).status, 200);
});

after(async () => {
  target?.closeAllConnections();
  await new Promise((r) => target?.close(r));
  await k?.stop();
});

async function send(path: string): Promise<string> {
  const res = await k.post(`/test/plugins/${name}/actions/call`, {
    input: { o: { binding: "HTTP", method: "send", args: [{ url: `https://api.partner.test${path}`, method: "POST", body: "{}", credential: "partner-key", purpose: "Tell the partner." }] } },
  });
  assert.equal(res.body.result.ok, true, JSON.stringify(res.body));
  return res.body.result.value.approvalId;
}

describe("an approved http.write that times out", () => {
  let id: string;
  let hitsAfter: number;

  test("the approval returns, says it failed in kernel words, and keeps the decision", async () => {
    id = await send("/slow");
    const t = Date.now();
    const r = await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
    assert.ok(Date.now() - t < 4000, `took ${Date.now() - t} ms`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    const v = r.body.approval.result.value;
    assert.equal(v.ok, false);
    assert.match(v.reason, /^api\.partner\.test did not answer within 1 seconds\. The request may still have reached it/);
    assert.equal(r.body.approval.result.kind, "untrusted_data");
    hitsAfter = hits;
  });

  test("the inbox shows the failure with the reason, and the ticket is not shown as plainly done", async () => {
    const list = (await A.get(`/approvals?plugin=${name}&state=all`, owner)).body.approvals as any[];
    const card = list.find((a) => a.approvalId === id);
    assert.ok(card, JSON.stringify(list));
    assert.equal(card.state, "approved");
    assert.match(card.failure.reason, /did not answer within 1 seconds/);
    assert.equal(card.failure.detail, undefined, "kernel text only: no upstream text for a timeout");
    const ok = list.find((a) => a.scope === "http.write" && a.approvalId !== id);
    assert.equal(ok, undefined);
  });

  test("the plugin log has an approval.failed attention line with the reason", async () => {
    const log = (await A.get(`/plugins/${name}/log?attention=1`, owner)).body.log as { kind: string; message: string; data: any }[];
    const line = log.find((l) => l.kind === "approval.failed");
    assert.ok(line, JSON.stringify(log));
    assert.match(line.message, new RegExp(`${id} was approved, but it did not go through: .*did not answer within 1 seconds`));
    assert.equal(line.data.approvalId, id);
    assert.equal(line.data.scope, "http.write");
  });

  test("no secret and no upstream text appears anywhere the owner or requester can look", async () => {
    await new Promise((r) => setTimeout(r, 5500)); // the late upstream body is now gone
    const seen = JSON.stringify([
      (await A.get(`/approvals?plugin=${name}&state=all`, owner)).body,
      (await A.get(`/plugins/${name}/log`, owner)).body,
      (await k.get(`/test/approvals/${id}`)).body,
    ]);
    assert.ok(!seen.includes(SECRET), "secret leaked");
    assert.ok(!/Bearer (?!<credential )/.test(seen), "an auth header with a real value leaked");
    assert.ok(!seen.includes(UPSTREAM_TEXT), "upstream text shown");
  });

  test("it is not retried and cannot be run again without a new sign-off", async () => {
    const again = await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(hits, hitsAfter, "the partner was contacted again");
    // A new ask is a new ticket.
    const fresh = await send("/fast");
    assert.notEqual(fresh, id);
    const ok = await k.post(`/test/approvals/${fresh}/approve`, { userId: "owner-1" });
    assert.equal(ok.body.approval.result.value.ok, true, JSON.stringify(ok.body));
    const card = ((await A.get(`/approvals?plugin=${name}&state=all`, owner)).body.approvals as any[]).find((a) => a.approvalId === fresh);
    assert.equal(card.failure, undefined, "a send that worked shows no failure");
  });
});

describe("the AI client sees the failure over MCP (issue #50)", () => {
  test("get_approval carries failure with the kernel reason, and the rules say to check result.value.ok", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "send-fail" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const tool = async (name: string, args: Record<string, unknown>) => {
        const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
        const text = r.content.map((c) => c.text).join("");
        assert.notEqual(r.isError, true, `${name}: ${text}`);
        return JSON.parse(text);
      };
      const id = await send("/slow");
      await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
      const a = (await tool("get_approval", { approvalId: id })).approval;
      assert.equal(a.state, "approved");
      assert.match(a.failure.reason, /did not answer within 1 seconds/);
      assert.equal(a.failure.detail, undefined);
      assert.ok(!JSON.stringify(a).includes(SECRET));
      assert.match(JSON.stringify(await tool("get_contract", {})), /check result.value.ok/);
    } finally {
      await client.close().catch(() => {});
    }
  });
});

describe("an approved send that fails for another reason", () => {
  test("the error text is capped, wrapped as detail and logged; the reason is kernel text", async () => {
    // The credential is disconnected, so the gateway throws "not connected yet".
    assert.equal((await A.call("DELETE", `/plugins/${name}/credentials/partner-key`, { session: owner })).status, 200);
    const id = await send("/fast");
    const r = await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
    assert.equal(r.body.approval.result.value.ok, false);
    const card = ((await A.get(`/approvals?plugin=${name}&state=all`, owner)).body.approvals as any[]).find((a) => a.approvalId === id);
    assert.equal(card.failure.reason, "The approved action did not complete.");
    assert.equal(card.failure.detail.kind, "untrusted_text");
    assert.match(card.failure.detail.text, /not connected yet/);
  });
});
