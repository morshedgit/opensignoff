// Issue #131 (docs/embed.md sections 4.3 and 8): the kernel embedded in a
// stand-in site Worker (scripts/fixtures/embed-worker.*) whose env has every
// kernel name only with the OS_ prefix, plus decoys under the plain names (the
// site's own DB, SETUP_TOKEN, VAULT_KEY, PUBLIC_ORIGIN and the test switches).
//
// - "only OS_ names": setup, sign-in, an API call, an MCP token, a plugin
//   install with sign-off and a plugin action all work, which needs the
//   dispatcher and the embedded classes (Durable Objects, Workflows, the stubs
//   a plugin holds) to map the names; the site's DB is never touched and its
//   SETUP_TOKEN is not the kernel's.
// - "schema guard": a database that records a migration this kernel does not
//   know gets a plain 503 on /api, /mcp and the public routes, nothing is
//   written, and the site's pages keep working.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { SCHEMA_AHEAD_TEXT } from "../worker/kernel/schema.ts";
import { NOT_FOUND_TEXT } from "../worker/kernel/host-dispatch.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { exampleBundle } from "./kit.ts";

const CONFIG = fileURLToPath(new URL("./fixtures/embed-worker.jsonc", import.meta.url));
const APP = "https://app.example.com";
const PUBLIC = "https://example.com";
const SITE = "https://site.example.net";
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
// The kernel's secrets only under OS_ names; the plain names are the site's.
const SECRETS = {
  OS_VAULT_KEY: TEST_SECRETS.VAULT_KEY,
  OS_SETUP_TOKEN: TEST_SECRETS.SETUP_TOKEN,
  VAULT_KEY: "the-site-own-key-not-base64",
  SETUP_TOKEN: null,
};

type Out = { status: number; text: string; json: any; headers: Headers };

function client(k: Started) {
  return async (url: string, o: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Out> => {
    const method = o.method ?? (o.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = { "x-test-url": url, ...o.headers };
    if (o.body !== undefined && typeof o.body !== "string") {
      headers["content-type"] ??= "application/json";
      headers.origin ??= new URL(url).origin;
    }
    const r = await k.request(method, "/", { body: o.body, headers });
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return { status: r.status, text, json: typeof r.body === "string" ? null : r.body, headers: r.headers };
  };
}

// One MCP tool call; the answer may come back as JSON or as one SSE event.
async function mcpCall(send: ReturnType<typeof client>, token: string, name: string, args: Record<string, unknown>) {
  const r = await send(`${APP}/mcp`, {
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  });
  assert.equal(r.status, 200, r.text);
  const data = r.text.trimStart().startsWith("{") ? r.text : (r.text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  const msg = JSON.parse(data);
  const text = (msg.result?.content ?? []).map((c: { text: string }) => c.text).join("");
  assert.ok(!msg.result?.isError, `${name}: ${text}`);
  return JSON.parse(text);
}

describe("the kernel with only OS_ names (embedded entry)", () => {
  let k: Started;
  let send: ReturnType<typeof client>;
  before(async () => {
    k = await startKernel({ config: CONFIG, secrets: SECRETS });
    send = client(k);
  });
  after(async () => {
    await k?.stop();
  });

  test("setup, sign-in, the API, an MCP token, a plugin install with sign-off and a plugin action work; the site's DB is untouched", async () => {
    // The site's SETUP_TOKEN is not the kernel's.
    const decoy = await send(`${APP}/api/setup`, { body: { token: "the-site-own-setup-token", email: "owner@example.test", name: "Owner", password: "owner-password-1" } });
    assert.equal(decoy.status, 403, decoy.text);

    const setup = await send(`${APP}/api/setup`, { body: { token: TEST_SECRETS.SETUP_TOKEN, email: "owner@example.test", name: "Owner", password: "owner-password-1" } });
    assert.equal(setup.status, 201, setup.text);
    const ownerId = setup.json.user.id;

    const login = await send(`${APP}/api/login`, { body: { email: "owner@example.test", password: "owner-password-1" } });
    assert.equal(login.status, 200, login.text);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    assert.match(cookie, /^__Host-os_session=/);

    const me = await send(`${APP}/api/me`, { headers: { cookie } });
    assert.equal(me.status, 200, me.text);
    assert.equal(me.json.user.id, ownerId);

    // MCP and a plugin install: the approval queue, the supervisor, the
    // loader and the ticket Workflow, all through the embedded classes.
    const tok = await send(`${APP}/api/mcp/tokens`, { body: { userId: ownerId, label: "embed" }, headers: { cookie } });
    assert.equal(tok.status, 201, tok.text);
    const token = tok.json.token;
    const req = await mcpCall(send, token, "request_install", { bundle: exampleBundle() });
    assert.equal(req.status, "pending_approval", JSON.stringify(req));
    const inbox = await send(`${APP}/api/approvals?state=all`, { headers: { cookie } });
    assert.ok(inbox.json.approvals.some((a: { approvalId: string }) => a.approvalId === req.approvalId));
    // The list is summaries (issue #331): the card shown is the full ticket.
    const item = (await send(`${APP}/api/approvals/${req.approvalId}`, { headers: { cookie } })).json.approval;
    assert.ok(item, inbox.text);
    const decided = await send(`${APP}/api/approvals/${req.approvalId}/decision`, { body: { decision: "approve", shownDigest: await payloadDigest(item.payload) }, headers: { cookie } });
    assert.equal(decided.status, 200, decided.text);

    // A plugin action: the CRM stub the plugin holds is the embedded class
    // reached through ctx.exports, and the check-in starts a plugin Workflow.
    const ck = await mcpCall(send, token, "call_plugin_action", { plugin: "event-checkin", action: "checkIn", input: { name: "Embedded Person", phone: "+15550001313", session: "demo", interest: "blue" } });
    const contact = await send(`${APP}/api/contacts/${ck.result.value.contactId}`, { headers: { cookie } });
    assert.equal(contact.status, 200, contact.text);

    // Everything the kernel wrote is in OS_DB; the site's DB has no table.
    const tables = await send(`${SITE}/tables`);
    assert.equal(tables.status, 200, tables.text);
    assert.deepEqual(tables.json.site, {});
    assert.equal(tables.json.kernel.users, 1);
    assert.equal(tables.json.kernel.contacts, 1);
    assert.equal(tables.json.kernel.plugins, 1);
  });

  test("the public host is the real public router; the site's test switches do not turn on test mode", async () => {
    const img = await send(`${PUBLIC}/_os/m/${UUID}/pic.png`);
    assert.equal(img.status, 404);
    assert.equal(img.text, NOT_FOUND_TEXT);
    // SPIKE_ROUTES and FAKE_CORE_ON are set in the site's env (startKernel
    // sets them), but only OS_ names are mapped: no route answers here.
    for (const path of ["/test/api-routes", "/spike/compile"]) assert.equal((await send(`${APP}${path}`)).status, 404, path);
    assert.equal((await send(`${PUBLIC}/about`)).text, "site page");
  });
});

describe("schema guard: a recorded migration this kernel does not know", () => {
  let k: Started;
  let send: ReturnType<typeof client>;
  before(async () => {
    k = await startKernel({ config: CONFIG, secrets: SECRETS });
    send = client(k);
    // Before the kernel first touches the database, as after a rollback.
    const seeded = await send(`${SITE}/record-future-migration`, { method: "POST", body: "" });
    assert.equal(seeded.status, 200, seeded.text);
  });
  after(async () => {
    await k?.stop();
  });

  test("/api, /mcp and the public routes answer a plain 503; nothing is written; the site keeps working", async () => {
    const before = (await send(`${SITE}/tables`)).json;
    assert.deepEqual(before.kernel, { _kernel_migrations: 1 });

    const refused: [string, Parameters<ReturnType<typeof client>>[1]][] = [
      [`${APP}/api/me`, {}],
      [`${APP}/api/setup`, { body: { token: TEST_SECRETS.SETUP_TOKEN, email: "owner@example.test", name: "Owner", password: "owner-password-1" } }],
      [`${APP}/api/login`, { body: { email: "owner@example.test", password: "owner-password-1" } }],
      [`${APP}/mcp`, { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }), headers: { authorization: "Bearer x", "content-type": "application/json", accept: "application/json, text/event-stream" } }],
      [`${PUBLIC}/_os/m/${UUID}/pic.png`, {}],
      [`${PUBLIC}/_os/f/event-checkin/checkin`, { body: "name=x", headers: { "content-type": "application/x-www-form-urlencoded" } }],
    ];
    for (const [url, o] of refused) {
      const r = await send(url, o);
      assert.equal(r.status, 503, `${url}: ${r.text}`);
      assert.equal(r.text, SCHEMA_AHEAD_TEXT, url);
      assert.match(r.headers.get("content-type") ?? "", /^text\/plain/, url);
    }

    // The site's pages: its own answers, and its own 404 (the public router
    // is asked for a page and refuses, so the site's 404 goes back).
    const page = await send(`${PUBLIC}/about`);
    assert.deepEqual([page.status, page.text], [200, "site page"]);
    const missing = await send(`${PUBLIC}/missing-page`);
    assert.deepEqual([missing.status, missing.text], [404, "site page"]);

    const after = (await send(`${SITE}/tables`)).json;
    assert.deepEqual(after, before, "nothing written");
  });
});
