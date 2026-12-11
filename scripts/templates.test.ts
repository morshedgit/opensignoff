// Issue #159 (contract 0.4): a message written from a template. The kernel
// renders it once, when the ticket is created; the preview renders it with
// the same renderer; the card shows the rendered message, the template and
// every value; and exactly the rendered text is what the channel gets. The
// renderer's own cases are in scripts/template.unit.test.ts, the footer in
// scripts/email-channel.unit.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
const clients: Client[] = [];
const P = `tpl-${process.pid % 1000}`;
const OLD = `tpl-old-${process.pid % 1000}`;
const SCOPES = ["notify.contact", "crm.contacts.write", "crm.timeline.read"];
const plugin04 = (): Bundle => bundle({ name: P, contractVersion: "0.4", scopes: SCOPES });

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  for (const b of [plugin04(), bundle({ name: OLD, contractVersion: "0.3", scopes: SCOPES })]) {
    const res = await k.post("/test/plugins/install", { bundle: b });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  }
  assert.equal((await A.post("/settings/business", { name: "Nail Studio", address: "1 Main St, Example City" }, owner)).status, 200);
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await k?.stop();
});

async function stub(plugin: string, binding: string, method: string, args: unknown[]) {
  const res = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, binding: string, method: string, args: unknown[]) {
  const r = await stub(plugin, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
async function newContact(email: string, name: string): Promise<string> {
  const id = (await stubOk(P, "CRM", "upsertContact", [{ email, name }])).contact.id as string;
  assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
  return id;
}
async function card(id: string) {
  const r = await A.get("/approvals?state=all", owner);
  return (r.body.approvals as any[]).find((a) => a.approvalId === id);
}
const tickets = async () => ((await A.get("/approvals?state=all", owner)).body.approvals as any[]).length;
const outbound = async (approvalId: string) => ((await k.get(`/test/fake-core/log?plugin=${P}`)).body.entries as any[]).filter((e) => e.binding === "OUTBOUND" && e.args?.[0]?.approvalId === approvalId);

const TEMPLATE = { subject: "{{ contact.firstName }}, your {{ values.service }}", body: "Hi {{ contact.firstName | there }},\nyour shade was {{ values.shade }}.\nBook again at https://example.com/book?utm_source=email" };
const VALUES = { service: "gel manicure", shade: "<b>Coral</b> & <i>gold</i>" };

describe("a template message", () => {
  test("renders once when queued: the card shows the message, the template and each value; exactly that text is sent", async () => {
    const contactId = await newContact("jane@example.com", "Jane Doe");
    const t = await stubOk(P, "NOTIFY", "contact", [{ contactId, channel: "email", template: TEMPLATE, values: VALUES }]);
    const a = await card(t.approvalId);
    assert.equal(a.payload.kind, "contact_message");
    const body = "Hi Jane,\nyour shade was <b>Coral</b> & <i>gold</i>.\nBook again at https://example.com/book?utm_source=email";
    assert.deepEqual(a.payload.message, { contactId, channel: "email", subject: "Jane, your gel manicure", body });
    assert.deepEqual(a.payload.template, {
      ...TEMPLATE,
      vars: [
        { tag: "contact.firstName", name: "contact.firstName", value: "Jane", source: "contact" },
        { tag: "values.service", name: "values.service", value: "gel manicure", source: "plugin" },
        { tag: "contact.firstName|there", name: "contact.firstName", value: "Jane", source: "contact" },
        { tag: "values.shade", name: "values.shade", value: VALUES.shade, source: "plugin" },
      ],
    });
    // The contact's name changes while the ticket waits: the approved text,
    // rendered with the old name, is what goes out. Nothing renders again.
    await stubOk(P, "CRM", "upsertContact", [{ email: "jane@example.com", name: "Janet Doe" }]);
    assert.deepEqual((await card(t.approvalId)).payload.message.body, body);
    const r = await A.post(`/approvals/${t.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(a.payload) }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const sent = await outbound(t.approvalId);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].args[0].message, a.payload.message, "the channel gets exactly the message on the card");
    assert.equal(sent[0].args[0].to, "jane@example.com");
  });

  test("the preview renders it with the same renderer and records the rendered message", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "templates" }, owner);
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
    const pv = await tool("preview_plugin", { bundle: plugin04() });
    const call = (binding: string, method: string, args: unknown[]) => tool("preview_call_action", { previewId: pv.previewId, action: "call", input: { o: { binding, method, args } } });
    const c = await call("CRM", "upsertContact", [{ email: "jane@example.com", name: "Jane Doe" }]);
    const contactId = c.result.value.value.contact.id;
    const sent = await call("NOTIFY", "contact", [{ contactId, channel: "email", template: TEMPLATE, values: VALUES }]);
    assert.equal(sent.result.value.ok, true, JSON.stringify(sent.result));
    const effect = sent.effects.value.find((e: any) => e.binding === "NOTIFY" && e.method === "contact");
    assert.equal(effect.args[0].rendered.subject, "Jane, your gel manicure");
    assert.equal(effect.args[0].rendered.body, "Hi Jane,\nyour shade was <b>Coral</b> & <i>gold</i>.\nBook again at https://example.com/book?utm_source=email", "the same text as the real card");
    // A refused template is refused in the preview with the kernel's words.
    const bad = await call("NOTIFY", "contact", [{ contactId, channel: "email", template: { body: "See {{ values.link }}" }, values: { link: "https://evil.example" } }]);
    assert.equal(bad.result.value.ok, false);
    assert.match(bad.result.value.error, /The template was not used: .*never goes into a link/);
  });

  test("refusals: a value that is a link, a placeholder in a link, a missing value; nothing is queued", async () => {
    const contactId = await newContact("max@example.com", "Max Example");
    const before = await tickets();
    for (const [message, re] of [
      [{ template: { body: "Shade {{ values.shade }}" }, values: { shade: "www.evil.example" } }, /never goes into a link/],
      [{ template: { body: "https://example.com/r?id={{ values.id }}" }, values: { id: "42" } }, /never goes into a link/],
      [{ template: { body: "Hi {{ values.nickname }}" }, values: {} }, /no value named nickname/],
      [{ template: { subject: "S", body: "{{{ values.x }}}" }, values: { x: "1" } }, /raw output/],
      [{ template: { body: "x" }, values: { x: "a\r\nBcc: someone@example.com" } }, /line break/],
      [{ body: "plain", template: { body: "x" } }, /either body and subject or a template/],
    ] as const) {
      const r = await stub(P, "NOTIFY", "contact", [{ contactId, channel: "email", ...message }]);
      assert.equal(r.ok, false, JSON.stringify(message));
      assert.match(r.error!, re, r.error);
      assert.match(r.error!, /Nothing was queued\.$/);
    }
    assert.equal(await tickets(), before, "no ticket");
  });

  test("a 0.3 plugin cannot send a template message; its plain messages are unchanged", async () => {
    const contactId = (await stubOk(OLD, "CRM", "upsertContact", [{ email: "old@example.com", name: "Old Example" }])).contact.id;
    assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    const r = await stub(OLD, "NOTIFY", "contact", [{ contactId, channel: "email", template: { body: "Hi {{ contact.name }}" } }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /new in contract 0\.4/);
    const plain = await stubOk(OLD, "NOTIFY", "contact", [{ contactId, channel: "email", body: "Hi {{ contact.name }}" }]);
    assert.equal((await card(plain.approvalId)).payload.message.body, "Hi {{ contact.name }}", "a plain body is never read as a template");
    assert.equal((await card(plain.approvalId)).payload.template, undefined);
  });

  test("deleting the contact on request removes the template and its values from a waiting ticket", async () => {
    const contactId = await newContact("lee@example.com", "Lee Sample");
    const t = await stubOk(P, "NOTIFY", "contact", [{ contactId, channel: "email", template: { body: "Hi {{ contact.name }}, {{ values.note }}" }, values: { note: "your gel is ready" } }]);
    assert.ok((await card(t.approvalId)).payload.template);
    const del = await A.post(`/contacts/${contactId}/delete`, {}, owner);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    const a = await card(t.approvalId);
    assert.equal(a.state, "withdrawn");
    assert.equal(a.payload.template, undefined);
    assert.doesNotMatch(JSON.stringify(a), /Lee Sample|your gel is ready/);
  });
});

describe("the footer on the card and a business rename (issue #190)", () => {
  const set = async (name: string, address: string) => assert.equal((await A.post("/settings/business", { name, address }, owner)).status, 200);
  after(async () => set("Nail Studio", "1 Main St, Example City"));

  test("the card holds the exact footer; a rename after approval refuses the send with a kernel reason", async () => {
    const contactId = await newContact("rena@example.com", "Rena Sample");
    const t = await stubOk(P, "NOTIFY", "contact", [{ contactId, channel: "email", template: { body: "Hello from {{ business.name }}" } }]);
    const a = await card(t.approvalId);
    assert.deepEqual(a.payload.footer.business, { name: "Nail Studio", address: "1 Main St, Example City" });
    assert.match(a.payload.footer.text, /^-- \nNail Studio\n1 Main St, Example City\n\nYou are getting this email because you agreed to hear from Nail Studio\. To stop, open \[a link made for this person when the email is sent\]$/);
    assert.equal(a.payload.footer.fallbackSubject, "A message from Nail Studio", "no subject was written");
    assert.equal(a.payload.message.body, "Hello from Nail Studio");
    await set("Renamed Studio", "2 Side St, Example City");
    const r = await k.post(`/test/approvals/${t.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(r.body.approval.result.value.ok, false, JSON.stringify(r.body));
    const failed = await card(t.approvalId);
    assert.match(failed.failure.reason, /business name or address in Settings, Business changed after this email was approved/);
    assert.equal((await outbound(t.approvalId)).length, 0, "nothing reached the channel");
  });

  test("the same business at send time sends as before", async () => {
    await set("Nail Studio", "1 Main St, Example City");
    const contactId = await newContact("same@example.com", "Same Sample");
    const t = await stubOk(P, "NOTIFY", "contact", [{ contactId, channel: "email", subject: "Hi", body: "Plain body" }]);
    const a = await card(t.approvalId);
    assert.equal(a.payload.footer.fallbackSubject, null);
    const r = await A.post(`/approvals/${t.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(a.payload) }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await outbound(t.approvalId)).length, 1);
  });
});
