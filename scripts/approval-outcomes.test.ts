// Issue #52: what happens around an approved action that fails, and who can
// follow a ticket.
//
// 1. A failed approved action sends an in-app notice (core.notify) to the
//    person who approved and to every Owner: kernel words only, at most one
//    per plugin every 10 minutes.
// 2. The person who ran a plugin action that asked for a send (GATE.ask, here
//    Staff) can
//    follow that ticket and its outcome, read only: the inbox's "Requested by
//    you" view and MCP list_approvals / get_approval. Staff cannot decide
//    it; an Owner or a Marketer who ran it may (issue #213).
// 3. The vault refuses a key with a control or hidden character, without
//    echoing it.
// 4. Marketers decide sends to contacts, their own included, and nothing
//    else an Owner decides (issues #165, #213).
// 5. Per-action roles (contract 0.3, issue #22) on the shell route and MCP.
//
// Local runtime only. An approved send here fails because the business in
// Settings changed after it was asked for (sends.ts BUSINESS_CHANGED).
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, BUSINESS, bundle, setBusiness, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let owner2: Session;
let staff: Session;
let staff2: Session;
let marketer: Session;
let marketer2: Session;
let target: Server;
const clients: Client[] = [];

const tag = process.pid % 1000;
const MAIL = `outcome-mail-${tag}`;
const SEND = `outcome-send-${tag}`;
const ROLES = `outcome-roles-${tag}`;
const CHANGED = "The business name or address in Settings changed after this was approved, and every email carries them at the bottom, so what was approved is no longer what would go out. Nothing was sent. Ask again.";
const titleFor = (plugin: string) => `An approved action of plugin ${plugin} did not go through`;

before(async () => {
  target = createServer((_req, res) => res.end("{}"));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  k = await startKernel({ fakeCore: false, vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "api.partner.test": origin }) } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  owner2 = await A.addUser(owner, "owner", "owner2@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
  staff2 = await A.addUser(owner, "staff", "staff2@example.test");
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  marketer2 = await A.addUser(owner, "marketer", "marketer2@example.test");
  await install(bundle({ name: ROLES, roles: { version: ["owner"], context: ["owner", "marketer"] } }));
  await install(bundle({ name: MAIL, scopes: ["crm.contacts.write", "gate.send"], mail: true }));
  await install(
    bundle({
      name: SEND,
      scopes: ["http.write"],
      http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Partner key.", hosts: ["api.partner.test"] }] },
    }),
  );
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  target?.closeAllConnections();
  await new Promise((r) => target?.close(r));
  await k?.stop();
});

async function install(b: ReturnType<typeof bundle>) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

// Runs the probe plugin's `call` action as a signed-in user, through the
// same route the shell uses, so the kernel records who ran it.
async function runAs(s: Session, plugin: string, binding: string, method: string, args: unknown[]) {
  const r = await A.post(`/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } }, s);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value;
}

let contactId: string;
async function queueSend(s: Session): Promise<string> {
  if (!contactId) {
    contactId = (await runAs(owner, MAIL, "CRM", "upsertContact", [{ email: "visitor@example.com", name: "Visitor" }])).contact.id;
  }
  return (await askMail((b, m, a) => runAs(s, MAIL, b, m, a), MAIL, { to: [contactId], purpose: "transactional", subject: "Your booking", html: "<p>Your booking is confirmed.</p>", text: "Your booking is confirmed." })).approvalId;
}

// A change to the business in Settings, so a send asked for before it fails
// when approved.
let changes = 0;
const changeBusiness = async () => assert.equal((await A.post("/settings/business", { ...BUSINESS, name: `${BUSINESS.name} ${++changes}` }, owner)).status, 200);

const list = async (s: Session, query: string) => (await A.get(`/approvals?${query}`, s)).body.approvals as any[];

// The list is summaries (issue #331), so the digest is of the full card.
const fullCard = async (s: Session, id: string) => (await A.get(`/approvals/${id}`, s)).body.approval;
async function approveInShell(s: Session, id: string, query = "state=pending") {
  assert.ok((await list(s, query)).some((a) => a.approvalId === id), `${id} is not in the list of ${s.user.email}`);
  return A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest((await fullCard(s, id)).payload) }, s);
}

const notices = async (s: Session, plugin: string) => ((await A.get("/notifications", s)).body.notifications as any[]).filter((n) => n.title === titleFor(plugin));

async function mcpAs(s: Session) {
  const t = await A.post("/mcp/tokens", { userId: s.user.id, label: `outcomes-${s.user.email}` }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
  clients.push(client);
  return async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content.map((c) => c.text).join("");
    return { isError: r.isError === true, body: r.isError ? text : JSON.parse(text) };
  };
}

describe("a Staff member follows the send their action queued, and everyone who should is told when it fails", () => {
  let id: string;

  test("the requester sees the pending ticket under view=requested, read only; the default (decide) view and other users do not", async () => {
    id = await queueSend(staff);
    assert.equal((await list(staff, "state=all")).some((a) => a.approvalId === id), false, "staff cannot decide it, so the decide view does not list it");
    const mine = (await list(staff, "view=requested&state=all")).find((a) => a.approvalId === id);
    assert.ok(mine, "the requester sees their own ticket");
    assert.equal(mine.state, "pending");
    assert.equal(mine.runBy.userId, staff.user.id);
    assert.equal(mine.runBy.you, true);
    assert.equal(mine.requestedBy, undefined, "runBy is not requestedBy: it does not block an Owner from approving");
    assert.equal((await list(staff2, "view=requested&state=all")).some((a) => a.approvalId === id), false, "another Staff member does not see it");
    const ownerCard = (await list(owner, "state=pending")).find((a) => a.approvalId === id);
    assert.equal(ownerCard.runBy.email, "staff@example.test");
    assert.equal(ownerCard.runBy.you, false);
  });

  test("the requester cannot decide it in any way", async () => {
    assert.ok((await list(staff, "view=requested&state=all")).some((a) => a.approvalId === id));
    const digest = await payloadDigest((await fullCard(staff, id)).payload);
    for (const decision of ["approve", "reject", "request_changes"]) {
      const r = await A.post(`/approvals/${id}/decision`, { decision, comment: "please", shownDigest: digest }, staff);
      assert.equal(r.status, 404, `${decision}: ${JSON.stringify(r.body)}`);
    }
    assert.equal((await list(owner, "state=pending")).find((a) => a.approvalId === id).state, "pending");
  });

  test("a second Owner approves; it fails with the kernel's reason and the requester sees the failure", async () => {
    await changeBusiness();
    const r = await approveInShell(owner2, id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    assert.equal(r.body.approval.failure.reason, CHANGED);
    const mine = (await list(staff, "view=requested&state=all")).find((a) => a.approvalId === id);
    assert.equal(mine.state, "approved");
    assert.equal(mine.failure.reason, CHANGED);
  });

  test("the approver, every Owner and the person who ran the action get one notice with the kernel reason and a link to the inbox; the requester's view is the inbox", async () => {
    for (const s of [owner, owner2]) {
      const n = await notices(s, MAIL);
      assert.equal(n.length, 1, `${s.user.email}: ${JSON.stringify(n)}`);
      assert.ok(n[0].body.includes(`Sign-off ${id} (gate.send) from plugin ${MAIL} was approved, but it did not go through: ${CHANGED}`), n[0].body);
      assert.equal(n[0].link, "#/approvals/all");
      assert.equal(n[0].source, "core");
    }
    assert.equal((await notices(staff, MAIL)).length, 1, "the person who ran the action is told too (a13)");
    assert.equal((await notices(staff2, MAIL)).length, 0, "nobody else is");
  });

  test("a second failure of the same plugin within 10 minutes is logged and shown, but sends no second notice", async () => {
    const again = await queueSend(staff);
    await changeBusiness();
    const r = await approveInShell(owner, again);
    assert.equal(r.body.approval.failure.reason, CHANGED);
    for (const s of [owner, owner2]) assert.equal((await notices(s, MAIL)).length, 1, `${s.user.email} was notified twice`);
    const log = (await A.get(`/plugins/${MAIL}/log?attention=1`, owner)).body.log as { kind: string; data: any }[];
    const failed = log.filter((l) => l.kind === "approval.failed").map((l) => l.data.approvalId);
    assert.ok(failed.includes(id) && failed.includes(again), JSON.stringify(log));
    assert.equal((await list(staff, "view=requested&state=all")).filter((a) => a.failure).length, 2);
  });

  test("over MCP the requester lists and reads their own tickets with the failure; another Staff member cannot", async () => {
    const tool = await mcpAs(staff);
    const listed = await tool("list_approvals", { state: "all" });
    assert.equal(listed.isError, false, JSON.stringify(listed.body));
    const a = listed.body.approvals.find((x: any) => x.approvalId === id);
    assert.ok(a, JSON.stringify(listed.body));
    assert.equal(a.youRanIt, true);
    assert.equal(a.youAskedForIt, undefined, "running an action is not asking for a sign-off");
    assert.deepEqual(a.runBy, { userId: staff.user.id });
    assert.equal(a.failure.reason, CHANGED);
    const got = await tool("get_approval", { approvalId: id });
    assert.equal(got.isError, false, JSON.stringify(got.body));
    assert.equal(got.body.approval.state, "approved");
    assert.equal(got.body.approval.failure.reason, CHANGED);

    const other = await mcpAs(staff2);
    assert.equal((await other("list_approvals", { state: "all" })).body.approvals.some((x: any) => x.approvalId === id), false);
    const hidden = await other("get_approval", { approvalId: id });
    assert.equal(hidden.isError, true);
    assert.match(hidden.body, /No such approval/);
  });

  test("an Owner can still approve a send their own action queued (runBy never blocks a decision)", async () => {
    const mine = await queueSend(owner);
    const card = (await list(owner, "state=pending")).find((a) => a.approvalId === mine);
    assert.equal(card.runBy.you, true);
    assert.equal(card.requestedBy, undefined);
    const r = await approveInShell(owner, mine);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    const viaMcp = (await (await mcpAs(owner))("get_approval", { approvalId: mine })).body.approval;
    assert.equal(viaMcp.youRanIt, true);
    assert.equal(viaMcp.youAskedForIt, undefined, "an Owner who ran it may decide it, so it is not youAskedForIt");
    assert.ok((await list(owner, "view=requested&state=all")).some((a) => a.approvalId === mine), "and follows it under Requested by you");
  });

  test("view must be decide or requested", async () => {
    assert.equal((await A.get("/approvals?view=everything", staff)).status, 400);
  });
});

describe("a failure notice never carries the error text", () => {
  test("a send that fails for a non-kernel reason notifies with the generic kernel reason only", async () => {
    // No key is connected, so the gateway throws "not connected yet": that is
    // the detail, quoted in the inbox, and never part of the notice.
    const id = (await runAs(staff, SEND, "HTTP", "send", [{ url: "https://api.partner.test/x", method: "POST", body: "{}", credential: "partner-key", purpose: "Tell the partner." }])).approvalId;
    const r = await approveInShell(owner, id);
    assert.equal(r.body.approval.failure.reason, "The approved action did not complete.");
    assert.match(r.body.approval.failure.detail.text, /not connected yet/);
    const n = await notices(owner, SEND);
    assert.equal(n.length, 1, JSON.stringify(n));
    assert.match(n[0].body, /did not go through: The approved action did not complete\./);
    assert.doesNotMatch(n[0].body, /not connected/);
    assert.ok((await list(staff, "view=requested&state=all")).some((a) => a.approvalId === id && a.failure), "the requester sees the failed http.write too");
  });
});

describe("the vault refuses a key with a control or hidden character (issue #52)", () => {
  const MARK = "sk_live_marker";
  const bad: [string, string][] = [
    ["LF", "\n"],
    ["CR", "\r"],
    ["NUL", "\u0000"],
    ["tab", "\t"],
    ["DEL", "\u007f"],
    ["C1 NEL", "\u0085"],
    ["line separator", " "],
    ["paragraph separator", " "],
    ["bidi override", "‮"],
    ["zero-width space", "​"],
    ["byte order mark", "﻿"],
  ];

  for (const [label, ch] of bad) {
    test(`${label}: refused with a plain message that does not echo the key`, async () => {
      const secret = `${MARK}${ch}tail`;
      const r = await A.post(`/plugins/${SEND}/credentials/partner-key`, { secret }, owner);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.error.code, "secret.invalid");
      assert.match(r.body.error.message, /line break, tab or other hidden character/);
      assert.ok(!JSON.stringify(r.body).includes(MARK), "the key was echoed");
    });
  }

  test("nothing was stored, and a clean key is still accepted", async () => {
    const creds = (await A.get(`/plugins/${SEND}/credentials`, owner)).body.credentials as any[];
    assert.equal(creds.find((c) => c.name === "partner-key").connected, false);
    assert.equal((await A.post(`/plugins/${SEND}/credentials/partner-key`, { secret: `${MARK}_clean-key.123` }, owner)).status, 200);
  });
});

describe("Marketers approve sends to contacts, their own included (issues #165, #213)", () => {
  test("a Marketer sees and approves a send a Staff member's action queued", async () => {
    const id = await queueSend(staff);
    const r = await approveInShell(marketer, id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    assert.deepEqual(r.body.approval.decidedBy, { userId: marketer.user.id });
  });

  test("a Marketer approves a send their own action queued (role decides, issue #213); they may reject one too", async () => {
    const id = await queueSend(marketer);
    const card = (await list(marketer, "state=pending")).find((a) => a.approvalId === id);
    assert.ok(card, "it is in their inbox");
    assert.equal(card.runBy.you, true);
    const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest((await fullCard(marketer, id)).payload) }, marketer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    assert.deepEqual(r.body.approval.decidedBy, { userId: marketer.user.id });
    const id2 = await queueSend(marketer);
    const no = await A.post(`/approvals/${id2}/decision`, { decision: "reject" }, marketer);
    assert.equal(no.status, 200, JSON.stringify(no.body));
    assert.equal(no.body.approval.state, "rejected");
  });

  test("another Marketer may approve it", async () => {
    const id = await queueSend(marketer);
    const r = await approveInShell(marketer2, id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
  });

  test("a call to a partner (it may spend) and an install stay Owner only", async () => {
    const send = (await runAs(owner, SEND, "HTTP", "send", [{ url: "https://api.partner.test/x", method: "POST", body: "{}", credential: "partner-key", purpose: "Tell the partner." }])).approvalId;
    const inst = (await k.post("/test/plugins/install", { bundle: bundle({ name: `outcome-later-${tag}` }) })).body.ticket.approvalId;
    const pending = await list(marketer, "state=pending");
    for (const id of [send, inst]) {
      assert.equal(pending.some((a) => a.approvalId === id), false, `${id} is listed for a Marketer`);
      const r = await A.post(`/approvals/${id}/decision`, { decision: "reject" }, marketer);
      assert.equal(r.status, 404, JSON.stringify(r.body));
    }
    assert.equal((await A.post(`/approvals/${send}/decision`, { decision: "reject" }, staff)).status, 404, "nor Staff");
  });
});

describe("per-action roles (contract 0.3, issue #22)", () => {
  const run = (s: Session, action: string) => A.post(`/plugins/${ROLES}/actions/${action}`, { input: {} }, s);

  test("an Owner-only action is refused for Staff and a Marketer and runs for an Owner", async () => {
    for (const s of [staff, marketer]) {
      const r = await run(s, "version");
      assert.equal(r.status, 403, `${s.user.role}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, "action.forbidden");
    }
    assert.equal((await run(owner, "version")).status, 200);
  });

  test("an action for Owners and Marketers runs for a Marketer, not for Staff; one without roles runs for everyone", async () => {
    assert.equal((await run(marketer, "context")).status, 200);
    assert.equal((await run(staff, "context")).status, 403);
    assert.equal((await run(staff, "envKeys")).status, 200);
  });

  test("over MCP the same rule holds, and list_plugin_actions shows the roles", async () => {
    const tool = await mcpAs(staff);
    const r = await tool("call_plugin_action", { plugin: ROLES, action: "version" });
    assert.equal(r.isError, true);
    assert.match(r.body, /action\.forbidden/);
    assert.equal((await tool("call_plugin_action", { plugin: ROLES, action: "envKeys" })).isError, false);
    const listed = await tool("list_plugin_actions", { plugin: ROLES });
    const byName = Object.fromEntries(listed.body.plugins[0].actions.map((a: any) => [a.name, a.roles]));
    assert.deepEqual([byName.version, byName.context, byName.envKeys], [["owner"], ["owner", "marketer"], null]);
  });
});
