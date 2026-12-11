// Issue #168 (contract 0.4): contact fields declared by plugins
// (docs/contract.md section 3 `contactFields`, docs/kernel.md section 22).
// Done when: a plugin field can be set, filtered (#158) and merged into a
// template (#159); here through the kernel helpers those issues will use.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
});

after(async () => {
  await k?.stop();
});

let counter = 0;
const uniqueName = () => `cf-${process.pid % 1000}-${++counter}`;

type Field = { name: string; title: string; type: string; description?: string; options?: string[] };
const FIELDS: Field[] = [
  { name: "nailShade", title: "Nail shade", type: "text", description: "The shade chosen at the last visit." },
  { name: "visits", title: "Visits", type: "number" },
  { name: "member", title: "Member", type: "boolean" },
  { name: "lastVisit", title: "Last visit", type: "date" },
  { name: "tier", title: "Membership", type: "choice", options: ["silver", "gold"] },
];

function fieldsBundle(name: string, o: { version?: string; fields?: Field[]; scopes?: string[] } = {}): Bundle {
  return bundle({ name, version: o.version, contractVersion: "0.4", scopes: o.scopes ?? ["crm.contacts.write", "crm.fields.write"], contactFields: o.fields ?? FIELDS });
}

async function approveOk(id: string) {
  const res = await k.post(`/test/approvals/${id}/approve`, { userId: owner.user.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.approval.result?.value?.ok, true, JSON.stringify(res.body));
  return res.body.approval;
}
async function install(b: Bundle, keptData?: string) {
  const res = await k.post("/test/plugins/install", { bundle: b, ...(keptData ? { keptData } : {}) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return approveOk(res.body.ticket.approvalId);
}
async function upgrade(name: string, b: Bundle) {
  const res = await k.post(`/test/plugins/${name}/upgrade`, { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await approveOk(res.body.ticket.approvalId);
  return res.body.report;
}
async function uninstall(name: string, deleteData = false) {
  const res = await A.post(`/plugins/${name}/uninstall`, { deleteData }, owner);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return approveOk(res.body.ticket.approvalId);
}
async function stub(plugin: string, method: string, ...args: unknown[]) {
  const r = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding: "CRM", method, args } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, method: string, ...args: unknown[]) {
  const r = await stub(plugin, method, ...args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
const rows = async (plugin: string) => (await k.get(`/test/contact-fields/rows?plugin=${plugin}`)).body.rows as { contact_id: string; field: string; type: string }[];
const values = async (contactId: string) => (await k.get(`/test/contact-fields/values/${contactId}`)).body.values as Record<string, unknown>;
const where = async (key: string, value: unknown) => (await k.post("/test/contact-fields/where", { key, value })).body.ids as string[];
async function newContact(plugin: string, email: string, tags?: string[]): Promise<string> {
  return (await stubOk(plugin, "upsertContact", { email, ...(tags ? { tags } : {}) })).contact.id;
}

describe("a plugin sets and reads its own contact fields", () => {
  const p = uniqueName();
  const other = uniqueName();
  let id = "";

  before(async () => {
    await install(fieldsBundle(p));
    await install(fieldsBundle(other, { fields: [{ name: "nailShade", title: "Other shade", type: "text" }] }));
    id = await newContact(p, `fields.${p}@example.com`);
  });

  test("every type is stored and read back; null clears; names not given keep their value", async () => {
    const set = await stubOk(p, "setContactFields", id, { nailShade: "coral", visits: 3, member: true, lastVisit: "2026-12-11", tier: "gold" });
    assert.deepEqual(set, { lastVisit: "2026-12-11", member: true, nailShade: "coral", tier: "gold", visits: 3 });
    assert.deepEqual(await stubOk(p, "getContactFields", id), set);
    assert.deepEqual(await stubOk(p, "setContactFields", id, { visits: 4, member: null }), { lastVisit: "2026-12-11", nailShade: "coral", tier: "gold", visits: 4 });
    assert.equal(await stubOk(p, "getContactFields", "no-such-contact"), null);
  });

  test("a plugin sees only its own fields under its own name", async () => {
    await stubOk(other, "setContactFields", id, { nailShade: "teal" });
    assert.deepEqual(await stubOk(other, "getContactFields", id), { nailShade: "teal" });
    assert.equal((await stubOk(p, "getContactFields", id)).nailShade, "coral");
    const v = await values(id);
    assert.equal(v[`${p}.nailShade`], "coral");
    assert.equal(v[`${other}.nailShade`], "teal");
  });

  test("an undeclared field, a value of the wrong type, an unknown contact or nothing is refused, and nothing is written", async () => {
    const cases: [unknown, unknown, RegExp][] = [
      [id, { colour: "red" }, /not one of the contact fields/],
      [id, { visits: "many" }, /number field/],
      [id, { visits: 1, member: "yes" }, /boolean field/],
      [id, { lastVisit: "2026-02-30" }, /date field/],
      [id, { tier: "platinum" }, /choice field/],
      [id, { nailShade: "" }, /text field/],
      [id, { nailShade: "x".repeat(501) }, /text field/],
      [id, {}, /names no field/],
      [id, ["coral"], /must be an object/],
      ["no-such-contact", { visits: 1 }, /does not exist/],
    ];
    for (const [cid, vals, why] of cases) {
      const r = await stub(p, "setContactFields", cid, vals);
      assert.equal(r.ok, false, JSON.stringify([vals, r]));
      assert.match(r.error!, why);
    }
    // All or nothing: the valid visits: 1 next to a bad member was not written.
    assert.equal((await stubOk(p, "getContactFields", id)).visits, 4);
  });

  test("the methods need crm.fields.write", async () => {
    const plain = uniqueName();
    await install(bundle({ name: plain, contractVersion: "0.4", scopes: ["crm.contacts.write"] }));
    const r = await stub(plain, "setContactFields", id, { nailShade: "red" });
    assert.equal(r.ok, false);
  });

  test("a change raises crm.contact.updated naming the fields, never the values", async () => {
    const watcher = uniqueName();
    const worker = (await import("./kit.ts")).probeWorker("v1").replace("  actions: {", `  events: {\n    "crm.contact.updated"(event: any, ctx: any) { ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", JSON.stringify(event.payload.value)); },\n  },\n  actions: {`);
    await install(bundle({ name: watcher, scopes: ["crm.contacts.read", "events.subscribe"], events: { subscribes: ["crm.contact.updated"] }, worker }));
    await stubOk(p, "setContactFields", id, { nailShade: "plum" });
    const end = Date.now() + 20_000;
    let seen: any[] = [];
    while (Date.now() < end) {
      const r = await k.post(`/test/plugins/${watcher}/actions/sql`, { input: { s: "SELECT body FROM notes" } });
      // Only this write's event: an earlier write's may still arrive.
      seen = (r.body.result.value ?? []).map((x: { body: string }) => JSON.parse(x.body)).filter((x: any) => Array.isArray(x.fields) && x.fields.length === 1 && x.fields[0] === `${p}.nailShade`);
      if (seen.length) break;
      await new Promise((res) => setTimeout(res, 200));
    }
    assert.deepEqual(seen[0], { contactId: id, by: p, fields: [`${p}.nailShade`] }, "the payload names the field, not its value");
    // The same value again changes nothing and raises nothing.
    await stubOk(p, "setContactFields", id, { nailShade: "plum" });
  });

  test("segments and templates: find by value through the index; values by <plugin>.<field>", async () => {
    const id2 = await newContact(p, `fields2.${p}@example.com`);
    await stubOk(p, "setContactFields", id2, { tier: "gold", visits: 4, member: false });
    assert.deepEqual((await where(`${p}.tier`, "gold")).sort(), [id, id2].sort());
    assert.deepEqual((await where(`${p}.visits`, 4)).sort(), [id, id2].sort());
    assert.deepEqual(await where(`${p}.member`, false), [id2]);
    assert.deepEqual(await where(`${p}.tier`, "platinum"), [], "a value the field cannot hold matches nothing");
    assert.deepEqual(await where(`${p}.colour`, "red"), [], "an undeclared field matches nothing");
    assert.equal((await values(id2))[`${p}.tier`], "gold");
  });

  test("the Contacts API and MCP get_contact show the values, wrapped as plugin text", async () => {
    const one = await A.get(`/contacts/${id}`, owner);
    assert.equal(one.status, 200);
    const mine = one.body.contact.fields.filter((f: { plugin: string }) => f.plugin === p);
    assert.deepEqual(
      mine.map((f: any) => [f.name, f.type, f.title.kind, f.title.text, f.value.kind, f.value.value, f.displayName.text]),
      [
        ["nailShade", "text", "untrusted_text", "Nail shade", "untrusted_data", "plum", `Test ${p}`],
        ["visits", "number", "untrusted_text", "Visits", "untrusted_data", 4, `Test ${p}`],
        ["lastVisit", "date", "untrusted_text", "Last visit", "untrusted_data", "2026-12-11", `Test ${p}`],
        ["tier", "choice", "untrusted_text", "Membership", "untrusted_data", "gold", `Test ${p}`],
      ],
    );
    const list = await A.get(`/contacts?text=${encodeURIComponent(`fields.${p}`)}`, owner);
    assert.equal(list.body.contacts[0].fields.length, one.body.contact.fields.length);

    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "fields" }, owner);
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const r = (await client.callTool({ name: "get_contact", arguments: { contactId: id } })) as { content: { text: string }[] };
      const v = JSON.parse(r.content.map((c) => c.text).join(""));
      const f = v.contact.fields.find((x: any) => x.plugin === p && x.name === "nailShade");
      assert.deepEqual([f.title.kind, f.value.kind, f.value.value], ["untrusted_text", "untrusted_data", "plum"]);
    } finally {
      await client.close();
    }
  });
});

describe("a template fills {{ contact.fields.<name> }} from the plugin's own fields (#159)", () => {
  test("rendered when the ticket is created; undeclared names and other plugins' fields are refused", async () => {
    const p = uniqueName();
    const other = uniqueName();
    await install(fieldsBundle(p, { scopes: ["crm.contacts.write", "crm.fields.write", "notify.contact"] }));
    await install(fieldsBundle(other, { fields: [{ name: "secret", title: "Secret", type: "text" }] }));
    assert.equal((await A.post("/settings/business", { name: "Nail Studio", address: "1 Main St, Example City" }, owner)).status, 200);
    const id = await newContact(p, `tpl.${p}@example.com`);
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    await stubOk(p, "setContactFields", id, { nailShade: "coral", member: true });
    await stubOk(other, "setContactFields", id, { secret: "hidden" });
    const send = async (body: string) => {
      const r = await k.post(`/test/plugins/${p}/actions/call`, { input: { o: { binding: "NOTIFY", method: "contact", args: [{ contactId: id, channel: "email", template: { body } }] } } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.result as { ok: boolean; value?: any; error?: string };
    };
    const ok = await send("Your shade: {{ contact.fields.nailShade }}. Member: {{ contact.fields.member }}. Tier: {{ contact.fields.tier | none yet }}.");
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const card = ((await A.get("/approvals?state=all", owner)).body.approvals as any[]).find((a) => a.approvalId === ok.value.approvalId);
    assert.equal(card.payload.message.body, "Your shade: coral. Member: yes. Tier: none yet.");
    assert.deepEqual(card.payload.template.vars.map((v: any) => [v.name, v.value, v.source]), [
      ["contact.fields.nailShade", "coral", "contact"],
      ["contact.fields.member", "yes", "contact"],
      ["contact.fields.tier", "none yet", "default"],
    ]);
    for (const [body, re] of [
      ["{{ contact.fields.secret }}", /not one of this plugin's contact fields/],
      ["{{ contact.fields.visits }}", /no value for visits/],
    ] as const) {
      const r = await send(body);
      assert.equal(r.ok, false);
      assert.match(r.error!, re);
    }
  });
});

describe("a preview keeps field values in its own store with the same checks", () => {
  test("preview_plugin: set, read and refuse, and nothing real is written", async () => {
    const p = uniqueName();
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "preview" }, owner);
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      const text = r.content.map((c) => c.text).join("");
      assert.notEqual(r.isError, true, text);
      return JSON.parse(text);
    };
    try {
      const pv = await tool("preview_plugin", { bundle: fieldsBundle(p, { scopes: ["crm.contacts.write", "crm.fields.write", "notify.contact"] }) });
      const call = async (method: string, ...args: unknown[]) =>
        (await tool("preview_call_action", { previewId: pv.previewId, action: "call", input: { o: { binding: "CRM", method, args } } })).result.value as { ok: boolean; value?: any; error?: string };
      const c = await call("upsertContact", { email: `preview.${p}@example.com` });
      assert.equal(c.ok, true, JSON.stringify(c));
      const id = c.value.contact.id;
      assert.deepEqual((await call("setContactFields", id, { tier: "gold", visits: 2 })).value, { tier: "gold", visits: 2 });
      assert.deepEqual((await call("getContactFields", id)).value, { tier: "gold", visits: 2 });
      const bad = await call("setContactFields", id, { tier: "platinum" });
      assert.equal(bad.ok, false);
      assert.match(bad.error!, /choice field/);
      assert.match((await call("setContactFields", id, { colour: "red" })).error!, /not one of the contact fields/);
      const t = await tool("preview_call_action", { previewId: pv.previewId, action: "call", input: { o: { binding: "NOTIFY", method: "contact", args: [{ contactId: id, channel: "email", template: { body: "Tier {{ contact.fields.tier }}, shade {{ contact.fields.nailShade | none }}" } }] } } });
      assert.match(JSON.stringify(t), /Tier gold, shade none/);
      assert.equal((await rows(p)).length, 0, "nothing real is written");
    } finally {
      await client.close();
    }
  });
});

describe("an upgrade and a rollback delete nothing; values that no longer fit are kept unread", () => {
  test("a changed type, a removed option and a removed field hide the values; a rollback brings them back", async () => {
    const p = uniqueName();
    await install(fieldsBundle(p));
    const id = await newContact(p, `up.${p}@example.com`);
    const id2 = await newContact(p, `up2.${p}@example.com`);
    await stubOk(p, "setContactFields", id, { nailShade: "coral", visits: 3, tier: "gold", lastVisit: "2026-12-01" });
    await stubOk(p, "setContactFields", id2, { tier: "silver", visits: 1 });
    const next = FIELDS.filter((f) => f.name !== "lastVisit").map((f) =>
      f.name === "visits" ? { ...f, type: "text" } : f.name === "tier" ? { ...f, options: ["silver", "bronze"] } : f.name === "nailShade" ? { ...f, title: "Shade" } : f,
    );
    const report = await upgrade(p, fieldsBundle(p, { version: "1.1.0", fields: next }));
    assert.deepEqual(report.changedFields.sort(), ["nailShade", "tier", "visits"]);
    assert.deepEqual(report.removedFields, ["lastVisit"]);
    assert.equal(report.needsConsent, true);
    assert.deepEqual(await stubOk(p, "getContactFields", id), { nailShade: "coral" });
    assert.deepEqual(await stubOk(p, "getContactFields", id2), { tier: "silver" });
    assert.deepEqual(await where(`${p}.tier`, "gold"), [], "a stale option is not found");
    assert.equal((await rows(p)).length, 6, "every row is kept, only unread");
    // Writing a field again replaces its stale value.
    await stubOk(p, "setContactFields", id2, { visits: "once" });
    assert.deepEqual(await stubOk(p, "getContactFields", id2), { tier: "silver", visits: "once" });

    // Roll back to 1.0.0 (MCP rollback_plugin, approved like any upgrade).
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "rollback" }, owner);
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const r = (await client.callTool({ name: "rollback_plugin", arguments: { plugin: p, version: "1.0.0" } })) as { isError?: boolean; content: { text: string }[] };
      assert.notEqual(r.isError, true, r.content[0]?.text);
      await approveOk(JSON.parse(r.content.map((c) => c.text).join("")).approvalId);
    } finally {
      await client.close();
    }
    assert.deepEqual(await stubOk(p, "getContactFields", id), { nailShade: "coral", visits: 3, tier: "gold", lastVisit: "2026-12-01" }, "the rollback brings them back");
    assert.deepEqual(await stubOk(p, "getContactFields", id2), { tier: "silver" }, "the value written as text does not fit the number field");
    assert.deepEqual(await where(`${p}.tier`, "gold"), [id]);

    // Forward again: hidden again, still not deleted.
    await upgrade(p, fieldsBundle(p, { version: "1.2.0", fields: next }));
    assert.deepEqual(await stubOk(p, "getContactFields", id), { nailShade: "coral" });
    assert.equal((await rows(p)).length, 6);
  });

  test("a fresh install fails when the values an earlier plugin of the name left cannot be deleted", async () => {
    const p = uniqueName();
    await install(fieldsBundle(p));
    const id = await newContact(p, `left.${p}@example.com`);
    await stubOk(p, "setContactFields", id, { nailShade: "coral" });
    // The delete with its data fails: the values are left behind, unread.
    assert.equal((await k.post("/test/contact-fields/block-delete", { plugin: p, block: true })).status, 200);
    try {
      await uninstall(p, true);
      assert.equal((await rows(p)).length, 1, "left behind");
      const res = await k.post("/test/plugins/install", { bundle: fieldsBundle(p) });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
      const result = ok.body.approval.result?.value;
      assert.equal(result?.ok, false, JSON.stringify(ok.body));
      assert.match(JSON.stringify(result), /could not delete the contact field values or segments an earlier/);
      assert.equal((await k.get(`/test/plugins/${p}/state`)).body.installed, null, "nothing was installed");
    } finally {
      await k.post("/test/contact-fields/block-delete", { plugin: p, block: false });
    }
    await install(fieldsBundle(p));
    assert.equal((await rows(p)).length, 0);
    assert.deepEqual(await stubOk(p, "getContactFields", id), {});
  });
});

describe("an uninstall keeps the values with the plugin's data", () => {
  test("uninstall keeps the values unseen; a restore brings them back, a clean reinstall deletes them", async () => {
    const p = uniqueName();
    await install(fieldsBundle(p));
    const id = await newContact(p, `un.${p}@example.com`);
    await stubOk(p, "setContactFields", id, { nailShade: "coral" });
    await uninstall(p);
    assert.equal((await rows(p)).length, 1, "kept with the database");
    assert.equal((await values(id))[`${p}.nailShade`], undefined, "not shown while uninstalled");
    assert.ok(!(await A.get(`/contacts/${id}`, owner)).body.contact.fields.some((f: { plugin: string }) => f.plugin === p));
    assert.deepEqual(await where(`${p}.nailShade`, "coral"), []);

    await install(fieldsBundle(p), "restore");
    assert.deepEqual(await stubOk(p, "getContactFields", id), { nailShade: "coral" });

    await uninstall(p);
    await install(fieldsBundle(p), "clean");
    assert.deepEqual(await stubOk(p, "getContactFields", id), {});
    assert.equal((await rows(p)).length, 0);
  });

  test("uninstall with its data, and kept data at the end of its time, delete the values", async () => {
    const p = uniqueName();
    await install(fieldsBundle(p));
    const id = await newContact(p, `gone.${p}@example.com`);
    await stubOk(p, "setContactFields", id, { visits: 1 });
    await uninstall(p, true);
    assert.equal((await rows(p)).length, 0);

    const q = uniqueName();
    await install(fieldsBundle(q));
    await stubOk(q, "setContactFields", id, { visits: 2 });
    await uninstall(q);
    assert.equal((await rows(q)).length, 1);
    await k.post(`/test/plugins/${q}/kept-data/expire`, {});
    assert.equal((await rows(q)).length, 0);
  });
});

describe("contact deletion and the tag index", () => {
  test("deleting a contact on request deletes its field values and tag rows", async () => {
    const p = uniqueName();
    await install(fieldsBundle(p));
    const id = await newContact(p, `erase.${p}@example.com`, ["vip"]);
    await stubOk(p, "setContactFields", id, { nailShade: "coral" });
    const tag = (await k.get(`/test/contact-tags?tag=vip`)).body.ids as string[];
    assert.ok(tag.includes(id));
    const r = await A.post(`/contacts/${id}/delete`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.deletion.plugins.some((x: { plugin: string }) => x.plugin === p), "a plugin with crm.fields.write is expected to confirm");
    assert.equal((await rows(p)).length, 0);
    assert.ok(!((await k.get(`/test/contact-tags?tag=vip`)).body.ids as string[]).includes(id));
    const scan = await k.post("/test/scan", { needles: [`erase.${p}@example.com`] });
    assert.deepEqual(scan.body.hits, []);
  });

  test("contact_tags follows every tag write: a plugin's upsert and a merge", async () => {
    const p = uniqueName();
    await install(fieldsBundle(p));
    const tag = `t-${p}`;
    const id = await newContact(p, `tags.${p}@example.com`, [tag]);
    await stubOk(p, "upsertContact", { email: `tags.${p}@example.com`, tags: [`${tag}-2`] });
    assert.deepEqual((await k.get(`/test/contact-tags?tag=${tag}`)).body.ids, [id]);
    assert.deepEqual((await k.get(`/test/contact-tags?tag=${tag}-2`)).body.ids, [id]);
  });
});
