// Issue #308: automation triggers beyond form.sent. End to end on a kernel:
// - the core raises crm.contact.created, crm.contact.tagged,
//   crm.contact.untagged and crm.contact.field_changed on the contact writes
//   of a plugin's stub, the app, MCP, a form post and a merge;
// - each of them, and a plugin's own event declared with a contact, fires a
//   test automation in another plugin, and the card names each trigger in
//   plain words; an event outside the filter does not;
// - a missing read scope is refused at install, at the ask, and at
//   delivery (an emitter upgraded to need a scope the automation lacks);
// - the tag writes made from its handler through a workflow do not fire it
//   again (no echo); its own action's tag does (issue #322: own events are
//   triggers too); the same event sent twice goes once (#194); the Owner's
//   per-person ceiling skips what goes over it and logs it (issue #322).
// Each negative is checked after a later positive arrived, so it cannot pass
// only because delivery had not happened yet.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { payloadDigest } from "../src/shell/digest.ts";
import { approvalProblems } from "../src/shell/approvals.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, PROBE_ACTIONS, probeWorker, usesEvents, setBusiness, type Session } from "./kit.ts";

const ORIGIN = "https://example.com";
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
const tag = process.pid % 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
});

after(async () => {
  await k?.stop();
});

async function install(b: Record<string, string>) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
async function stub(name: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${name}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(name: string, binding: string, method: string, args: unknown[] = []) {
  const r = await stub(name, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
const card = async (id: string) => (await A.get(`/approvals/${id}`, owner)).body.approval;
async function approve(id: string) {
  const c = await card(id);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function notes(name: string): Promise<string[]> {
  const r = await k.post(`/test/plugins/${name}/actions/sql`, { input: { s: "SELECT body FROM notes ORDER BY id" } });
  assert.equal(r.body.result?.ok, true, JSON.stringify(r.body));
  return (r.body.result.value as { body: string }[]).map((x) => x.body);
}
async function until<T>(what: string, fn: () => Promise<T | null | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
const outbound = async (name: string) =>
  ((await k.get(`/test/fake-core/log?plugin=${name}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => ({ to: e.args[0].to as string, subject: e.args[0].message?.subject as string }));

// The emitter: writes contacts, keeps a contact field, and declares an event
// about a contact.
const W = "writer-w";
const VISIT = `${W}.visit`;
const visitDecl = (readScopes: string[]) => ({
  type: VISIT,
  description: "A visit.",
  payloadSchema: { type: "object", properties: { contactId: { type: "string" }, kind: { type: "string" } }, required: ["contactId"] },
  readScopes,
  contact: "contactId",
});
const writer = (version = "1.0.0", readScopes = ["crm.contacts.read"]) =>
  bundle({ name: W, version, scopes: ["crm.contacts.write", "crm.fields.write", "events.emit"], contactFields: [{ name: "level", title: "Level", type: "text" }], events: { emits: [visitDecl(readScopes)] } });

// The automations: one kind per trigger event, each with the json field
// "trigger". Its handler sends under every active item of the event's kinds
// to the event's contact and notes "<event>|<item>|<result>". An item named
// "loop" then starts a workflow whose step takes the tag off and puts it back.
const AU = "auto-t";
const KINDS: Record<string, string> = { created: "crm.contact.created", tagged: "crm.contact.tagged", untagged: "crm.contact.untagged", field: "crm.contact.field_changed", visit: VISIT };
function automations(name: string, scopes: string[], kinds = KINDS): Record<string, string> {
  const types = [...new Set(Object.values(kinds))];
  const byType: Record<string, string[]> = {};
  for (const [kind, type] of Object.entries(kinds)) (byType[type] ??= []).push(`${name}.${kind}`);
  const worker = probeWorker()
    .replace(
      "export default {\n  actions: {",
      `const BY_TYPE: Record<string, string[]> = ${JSON.stringify(byType)};
async function on(e: any, ctx: any) {
  const p = e.payload.value;
  for (const kind of BY_TYPE[e.type] ?? []) {
    for (const t of (await ctx.env.STORE.list(kind)).things) {
      const s = await ctx.env.GATE.status(t.id);
      if (s?.state !== "active") continue;
      const out = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: t.name, html: "<p>Hi</p>", text: "Hi" }).then((r: any) => r.status, (err: any) => "refused: " + err.message);
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", e.type + "|" + t.name + "|" + out);
      // The same event's send again, as a second delivery of it would (#194).
      if (t.name === "twice") {
        const again = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: t.name, html: "<p>Hi</p>", text: "Hi" }).then((r: any) => r.status, (err: any) => "refused: " + err.message);
        ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", e.type + "|" + t.name + "|again|" + again);
      }
      if (t.name === "loop" && out === "sent") {
        const c = await ctx.env.CRM.getContact(p.contactId);
        await ctx.env.WORKFLOWS.start("again", { s: c.email });
      }
    }
  }
}
export default {
  events: { ${types.map((t) => `${JSON.stringify(t)}: on`).join(", ")} },
  actions: {
    async retag(input: In, ctx: Ctx) {
      await ctx.env.CRM.upsertContact({ email: input.s, removeTags: ["loop"] });
      await ctx.env.CRM.upsertContact({ email: input.s, tags: ["loop"] });
      return "ok";
    },`,
    );
  const b = bundle({ name, scopes: ["gate.send", "events.subscribe", "workflows.run", ...scopes], automation: true, events: { subscribes: types }, uses: usesEvents(name, types), actions: [...PROBE_ACTIONS, "retag"] });
  const m = JSON.parse(b["manifest.json"]);
  const base = m.store.kinds[0];
  m.store.kinds = Object.entries(kinds).map(([kind, event]) => ({ ...base, name: kind, title: kind, plural: `${kind}s`, approval: { ...base.approval, on: { event, filter: "trigger" } } }));
  m.workflows = [{ name: "again", description: "Takes the loop tag off and puts it back.", steps: [{ call: "retag" }] }];
  return { ...b, "manifest.json": JSON.stringify(m), "worker.ts": worker };
}

// An automation item of `kind` with this trigger filter, asked for.
async function ask(plugin: string, kind: string, name: string, trigger: unknown): Promise<{ item: string; approvalId: string }> {
  const item = (await stubOk(plugin, "STORE", "save", [`${plugin}.${kind}`, { name, data: { subject: name, html: "<p>Hi</p>", text: "Hi", trigger } }])).id;
  return { item, approvalId: (await stubOk(plugin, "GATE", "ask", [{ item }])).approvalId };
}

// A watcher: notes every contact event as "<type>|<tags or fields>|<by>|<contactId>".
const WATCH = "watch-v";
const CONTACT_EVENTS = ["crm.contact.created", "crm.contact.tagged", "crm.contact.untagged", "crm.contact.field_changed"];
const watcher = () =>
  bundle({
    name: WATCH,
    scopes: ["events.subscribe", "crm.contacts.read", "gate.publish"],
    events: { subscribes: CONTACT_EVENTS },
    worker: probeWorker().replace(
      "export default {\n  actions: {",
      `async function on(e: any, ctx: any) {
  const p = e.payload.value;
  ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", e.type + "|" + JSON.stringify(p.tags ?? p.fields ?? null) + "|" + p.by + "|" + p.contactId);
}
export default {
  events: { ${CONTACT_EVENTS.map((t) => `${JSON.stringify(t)}: on`).join(", ")} },
  actions: {`,
    ),
  });
const seen = async (contactId: string) => (await notes(WATCH)).filter((n) => n.endsWith(`|${contactId}`)).map((n) => n.split("|").slice(0, 3).join("|"));

describe("each catalogue event fires a test automation, and the card says so in plain words", () => {
  const items: Record<string, string> = {};

  before(async () => {
    await install(writer());
    await install(watcher());
    await install(automations(AU, ["crm.contacts.read", "crm.contacts.write"]));
    const triggers: [string, string, unknown, string][] = [
      ["created", "created", "*", "a contact is added"],
      ["tagged", "vip", "vip", 'the tag "vip" is added to a contact'],
      ["untagged", "unvip", ["vip"], 'the tag "vip" is removed from a contact'],
      ["field", "level", `${W}.level`, `the field "${W}.level" of a contact changes`],
      ["visit", "class", { kind: "class" }, `plugin ${W} reports ${VISIT} about a contact, where kind is "class"`],
    ];
    for (const [kind, name, trigger, words] of triggers) {
      const t = await ask(AU, kind, name, trigger);
      const c = await card(t.approvalId);
      assert.deepEqual(approvalProblems(c), [], `the shell offers Approve on ${name}`);
      assert.equal((await k.get(`/test/approvals/${t.approvalId}`)).body.title, `${kind} "${name}": an email to the person each time ${words}`);
      await approve(t.approvalId);
      items[name] = t.item;
    }
  });

  test("a contact added with a tag, a field set, the tag taken off, the plugin's event: each fires its item once", async () => {
    const email = `each${tag}@example.com`;
    const id = (await stubOk(W, "CRM", "upsertContact", [{ email, tags: ["vip"] }])).contact.id;
    await stubOk(W, "CRM", "setContactFields", [id, { level: "gold" }]);
    await stubOk(W, "CRM", "upsertContact", [{ email, removeTags: ["vip"] }]);
    await stubOk(W, "EVENTS", "emit", [VISIT, { contactId: id, kind: "other" }]);
    await stubOk(W, "EVENTS", "emit", [VISIT, { contactId: id, kind: "class" }]);
    const got = await until("every event at the automation", async () => {
      const n = await notes(AU);
      return n.some((x) => x.startsWith(`${VISIT}|class|sent`)) && n.filter((x) => x.startsWith(`${VISIT}|`)).length >= 2 ? n : null;
    });
    for (const [type, name] of [["crm.contact.created", "created"], ["crm.contact.tagged", "vip"], ["crm.contact.field_changed", "level"], ["crm.contact.untagged", "unvip"], [VISIT, "class"]]) {
      assert.deepEqual(got.filter((x) => x.startsWith(`${type}|${name}|`) && !x.includes("does not match")), [`${type}|${name}|sent`], `${name} sent once`);
    }
    assert.match(got.find((x) => x.startsWith(`${VISIT}|class|refused`))!, /does not match the item's trigger \(when plugin writer-w reports writer-w\.visit about a contact, where kind is "class"\)/, "the visit of another kind did not fire it");
    const mails = (await outbound(AU)).filter((m) => m.to === email).map((m) => m.subject).sort();
    assert.deepEqual(mails, ["class", "created", "level", "unvip", "vip"]);
    assert.deepEqual((await seen(id)).sort(), [`crm.contact.created|null|${W}`, `crm.contact.field_changed|["${W}.level"]|${W}`, `crm.contact.tagged|["vip"]|${W}`, `crm.contact.untagged|["vip"]|${W}`].sort());
  });

  test("a filter naming a field no contact has, or a value of the wrong type, is refused at the ask", async () => {
    const bad1 = await stub(AU, "GATE", "ask", [{ item: (await stubOk(AU, "STORE", "save", [`${AU}.field`, { name: "typo", data: { subject: "x", html: "<p>x</p>", text: "x", trigger: `${W}.levle` } }])).id }]);
    assert.match(bad1.error!, /no contact has the field "writer-w\.levle"/);
    const bad2 = await stub(AU, "GATE", "ask", [{ item: (await stubOk(AU, "STORE", "save", [`${AU}.created`, { name: "c2", data: { subject: "x", html: "<p>x</p>", text: "x", trigger: "vip" } }])).id }]);
    assert.match(bad2.error!, /crm\.contact\.created has no filter fields: its trigger's filter must be "\*"/);
  });
});

describe("the core raises the contact events on every contact write", () => {
  test("the app, MCP, a merge and a form post", async () => {
    // The app: add, then change the name.
    const added = await A.post("/contacts", { email: `app${tag}@example.com` }, owner);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const appId = added.body.contact.id as string;
    assert.equal((await A.post(`/contacts/${appId}`, { name: "Ann" }, owner)).status, 200);
    // MCP: tags added, then taken off.
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "tags" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      for (const args of [{ email: `app${tag}@example.com`, tags: ["news", "vip2"] }, { email: `app${tag}@example.com`, removeTags: ["vip2"] }]) {
        const r = (await client.callTool({ name: "save_contact", arguments: args })) as { isError?: boolean; content: { text: string }[] };
        assert.ok(!r.isError, r.content.map((c) => c.text).join(""));
      }
    } finally {
      await client.close().catch(() => {});
    }
    // A merge: the other contact's tag and name move to the kept one.
    const other = (await stubOk(W, "CRM", "upsertContact", [{ email: `other${tag}@example.com`, name: "Bo", tags: ["moved"] }])).contact.id;
    const keep = (await stubOk(W, "CRM", "upsertContact", [{ phone: `+1555000${String(tag).padStart(4, "0")}` }])).contact.id;
    assert.equal((await A.post(`/contacts/${keep}/merge`, { other }, owner)).status, 200);
    // A form post on a page with tags.
    const path = `/join-${tag}`;
    const html = `<form method="post" action="/_os/f${path}"><input name="email" type="email"><button>Send</button></form>`;
    await approve((await stubOk(WATCH, "GATE", "publish", [{ path, title: "Join", html, form: { tags: ["lead"] } }])).approvalId);
    const page = (await k.post("/test/public-loopback", { path, method: "GET", headers: {} })).body;
    const token = /name="_os_t" value="([^"]+)"/.exec(atob(page.body as string))![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    await sleep(3100);
    const post = (await k.post("/test/public-loopback", { path: `/_os/f${path}`, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ _os_t: token, email: `form${tag}@example.com` }).toString() })).body;
    assert.ok([200, 303].includes(post.status as number), JSON.stringify(post));
    const formId = (await A.get(`/contacts?text=form${tag}`, owner)).body.contacts?.[0]?.id as string;
    assert.ok(formId, "the form made the contact");

    await until("the form's events at the watcher", async () => (await seen(formId)).length >= 2);
    assert.deepEqual((await seen(appId)).sort(), ["crm.contact.created|null|core", 'crm.contact.field_changed|["name"]|core', 'crm.contact.tagged|["news","vip2"]|core', 'crm.contact.untagged|["vip2"]|core'].sort());
    const merged = await seen(keep);
    assert.ok(merged.includes('crm.contact.tagged|["moved"]|core'), merged.join("\n"));
    assert.ok(merged.some((m) => m.startsWith("crm.contact.field_changed|") && m.includes('"name"') && m.includes('"email"')), merged.join("\n"));
    assert.deepEqual((await seen(formId)).sort(), ["crm.contact.created|null|core", 'crm.contact.tagged|["lead"]|core'].sort());
  });
});

describe("the loop guard", () => {
  test("the automation's own tag writes, from a workflow its handler started, never fire it again", async () => {
    const t = await ask(AU, "tagged", "loop", "loop");
    await approve(t.approvalId);
    const email = `loop${tag}@example.com`;
    const id = (await stubOk(W, "CRM", "upsertContact", [{ email, tags: ["loop"] }])).contact.id;
    // The workflow took the tag off and put it back: the watcher saw both.
    await until("the retag at the watcher", async () => {
      const s = await seen(id);
      return s.includes(`crm.contact.untagged|["loop"]|${AU}`) && s.filter((x) => x === `crm.contact.tagged|["loop"]|${AU}`).length === 1;
    });
    // A later outside tag still fires it (and shows delivery has caught up).
    await stubOk(W, "CRM", "upsertContact", [{ email, removeTags: ["loop"] }]);
    await stubOk(W, "CRM", "upsertContact", [{ email, tags: ["loop"] }]);
    const n = await until("the second outside tag", async () => {
      const x = (await notes(AU)).filter((s) => s.startsWith("crm.contact.tagged|loop|"));
      return x.length >= 2 ? x : null;
    });
    await sleep(1500);
    assert.deepEqual((await notes(AU)).filter((s) => s.startsWith("crm.contact.tagged|loop|")), ["crm.contact.tagged|loop|sent", "crm.contact.tagged|loop|sent"], `only the two outside tags fired it: ${n.join(", ")}`);
    assert.equal((await outbound(AU)).filter((m) => m.to === email && m.subject === "loop").length, 2);
  });

  // Issue #322: a plugin's own events are triggers like any other; only a
  // real cycle (this item already on the event's cause chain for this
  // person) is refused.
  test("the plugin's own tag, from an action outside any handler, fires its own item", async () => {
    const t = await ask(AU, "tagged", "self", "self");
    await approve(t.approvalId);
    const email = `self${tag}@example.com`;
    await stubOk(AU, "CRM", "upsertContact", [{ email, tags: ["self"] }]);
    await stubOk(AU, "CRM", "upsertContact", [{ email, removeTags: ["self"] }]);
    await stubOk(W, "CRM", "upsertContact", [{ email, tags: ["self"] }]);
    const n = await until("both tags", async () => {
      const x = (await notes(AU)).filter((s) => s.startsWith("crm.contact.tagged|self|"));
      return x.length >= 2 ? x : null;
    });
    assert.deepEqual(n, ["crm.contact.tagged|self|sent", "crm.contact.tagged|self|sent"]);
    assert.equal((await outbound(AU)).filter((m) => m.to === email && m.subject === "self").length, 2);
  });

  test("a crm.contact.tagged event delivered twice sends once (#194)", async () => {
    const t = await ask(AU, "tagged", "twice", "twice");
    await approve(t.approvalId);
    const email = `twice${tag}@example.com`;
    await stubOk(W, "CRM", "upsertContact", [{ email, tags: ["twice"] }]);
    const n = await until("both sends", async () => {
      const x = (await notes(AU)).filter((s) => s.startsWith("crm.contact.tagged|twice|"));
      return x.length >= 2 ? x : null;
    });
    assert.equal(n[0], "crm.contact.tagged|twice|sent");
    assert.match(n[1], /^crm\.contact\.tagged\|twice\|again\|refused: .*this item was already sent for this crm\.contact\.tagged event/);
    assert.equal((await outbound(AU)).filter((m) => m.to === email && m.subject === "twice").length, 1);
  });

  // Issue #322: no per-item cap; the Owner's ceiling (emails to one person
  // in 24 hours, over everything) is the backstop, and it is logged.
  test("the Owner's per-person ceiling skips the emails over it, and the plugin's log says so", async () => {
    const t = await ask(AU, "tagged", "cap", "cap");
    await approve(t.approvalId);
    const email = `cap${tag}@example.com`;
    const CEILING = 2;
    // The contact first: the "created" item emails every new contact, and
    // that email counts toward the ceiling too.
    await stubOk(W, "CRM", "upsertContact", [{ email }]);
    await until("the created email", async () => (await outbound(AU)).some((m) => m.to === email && m.subject === "created"));
    assert.equal((await A.post("/settings/sending", { perPersonDaily: CEILING + 1 }, owner)).status, 200);
    try {
      for (let i = 0; i <= CEILING; i++) {
        await stubOk(W, "CRM", "upsertContact", [{ email, tags: ["cap"] }]);
        await stubOk(W, "CRM", "upsertContact", [{ email, removeTags: ["cap"] }]);
      }
      const n = await until("every tag at the automation", async () => {
        const x = (await notes(AU)).filter((s) => s.startsWith("crm.contact.tagged|cap|"));
        return x.length > CEILING ? x : null;
      });
      assert.deepEqual([...n].sort(), [...Array(CEILING).fill("crm.contact.tagged|cap|sent"), "crm.contact.tagged|cap|skipped"]);
      assert.equal((await outbound(AU)).filter((m) => m.to === email && m.subject === "cap").length, CEILING);
      const log = (await A.get(`/plugins/${AU}/log`, owner)).body.log as { kind: string; message: string; data: any }[];
      const held = log.filter((l) => l.kind === "send.ceiling" && l.data?.item === t.item);
      assert.equal(held.length, 1, JSON.stringify(log.slice(0, 5)));
      assert.match(held[0].message, new RegExp(`^An email of item ${t.item} to a contact was not sent\\. This person was already sent 3 emails in the last 24 hours, the most the Owner allows for one person \\(Settings, Sending limits\\)\\.$`));
    } finally {
      assert.equal((await A.post("/settings/sending", { perPersonDaily: 20 }, owner)).status, 200);
    }
  });
});

describe("a missing read scope", () => {
  test("is refused at install: a plugin event's subscriber without the emitter's read scope", async () => {
    const res = await k.post("/test/plugins/install", { bundle: automations("auto-x", [], { visit: VISIT }) });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.ok(JSON.stringify(res.body).includes("manifest.event-scope-missing"), JSON.stringify(res.body));
  });

  test("is refused at validation: a contact event without crm.contacts.read", async () => {
    const res = await k.post("/test/plugins/install", { bundle: automations("auto-y", [], { tagged: "crm.contact.tagged" }) });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.match(JSON.stringify(res.body), /crm\.contacts\.read/);
  });

  test("is checked again at delivery and at the ask: the emitter now needs a scope the automation lacks", async () => {
    const email = `scope${tag}@example.com`;
    const id = (await stubOk(W, "CRM", "upsertContact", [{ email }])).contact.id;
    const up = await k.post(`/test/plugins/${W}/upgrade`, { bundle: writer("1.1.0", ["crm.contacts.read", "crm.timeline.read"]) });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    const ok = await k.post(`/test/approvals/${up.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
    assert.equal((await k.get(`/test/plugins/${W}/state`)).body.installed?.version, "1.1.0");
    await stubOk(W, "EVENTS", "emit", [VISIT, { contactId: id, kind: "class" }]);
    // A later event the automation still receives shows delivery caught up.
    await stubOk(W, "CRM", "upsertContact", [{ email, tags: ["vip"] }]);
    await until("the later tag", async () => (await notes(AU)).some((s) => s === "crm.contact.tagged|vip|sent") && (await outbound(AU)).some((m) => m.to === email && m.subject === "vip"));
    await sleep(1000);
    assert.deepEqual((await outbound(AU)).filter((m) => m.to === email).map((m) => m.subject).sort(), ["created", "vip"], "no visit email after the emitter needs crm.timeline.read");
    const again = await stub(AU, "GATE", "ask", [{ item: (await stubOk(AU, "STORE", "save", [`${AU}.visit`, { name: "class2", data: { subject: "x", html: "<p>x</p>", text: "x", trigger: { kind: "class" } } }])).id }]);
    assert.match(again.error!, /does not hold crm\.timeline\.read, which writer-w\.visit needs/);
  });
});

describe("per-item trigger events (approval.on: { events, field })", () => {
  const MULTI = "multi-auto";
  const FLOW_MULTI = "multi-flow";
  const events = ["crm.contact.created", "crm.contact.tagged", "crm.contact.untagged"];

  function multiBundle(name: string, opts: { flow?: boolean; scopes?: string[]; events?: string[]; version?: string } = {}) {
    const evList = opts.events ?? events;
    const fields = [
      { name: "subject", title: "Subject", type: "text", required: !opts.flow },
      { name: "html", title: "HTML", type: "html", required: !opts.flow },
      { name: "text", title: "Plain text", type: "longtext", required: !opts.flow },
      { name: "trigger", title: "Trigger", type: "json", required: true },
      ...(opts.flow ? [{ name: "flow", title: "Flow", type: "json", required: true }] : []),
    ];
    const extraKinds = opts.flow
      ? [{ name: "tpl", title: "Template", plural: "Templates", fields: [{ name: "subject", title: "Subject", type: "text", required: true }, { name: "html", title: "HTML", type: "html", required: true }, { name: "text", title: "Plain text", type: "longtext", required: true }] }]
      : [];
    const kind = {
      name: "auto",
      title: "Automation",
      plural: "Automations",
      fields,
      approval: {
        purpose: "transactional",
        card: { fields: ["trigger"] },
        on: { events: evList, field: "trigger" },
        ...(opts.flow ? { flow: "flow" } : {}),
      },
    };
    const scopes = opts.scopes ?? ["store.write", "gate.send", "crm.contacts.read", ...(opts.flow ? [] : ["events.subscribe"])];
    const worker = opts.flow
      ? probeWorker()
      : probeWorker().replace(
          "export default {\n  actions: {",
          `async function on(event: any, ctx: any) {
  const p = event.payload.value;
  const { things } = await ctx.env.STORE.list("${name}.auto");
  for (const t of things) {
    const st = await ctx.env.GATE.status(t.id);
    if (st?.state !== "active" || st.on?.event !== event.type) continue;
    try {
      const r = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: String(t.data.subject), html: String(t.data.html), text: String(t.data.text) });
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", event.type + "|" + t.name + "|" + r.status);
    } catch (e: any) {
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", event.type + "|" + t.name + "|refused: " + (e?.message ?? String(e)));
    }
  }
}
export default {
  events: { ${evList.map((ev) => `${JSON.stringify(ev)}: on`).join(", ")} },
  actions: {`,
        );
    const b = bundle({
      name,
      ...(opts.version ? { version: opts.version } : {}),
      scopes,
      actions: PROBE_ACTIONS,
      ...(opts.flow ? {} : { events: { subscribes: evList } }),
      uses: usesEvents(name, evList),
      worker,
    });
    const m = JSON.parse(b["manifest.json"]);
    m.store = { kinds: [kind, ...extraKinds] };
    return { ...b, "manifest.json": JSON.stringify(m) };
  }

  test("one kind serves items with different trigger events, checks the list and freezes each at sign-off", async () => {
    await install(multiBundle(MULTI));
    const save = (name: string, trigger: unknown) =>
      stubOk(MULTI, "STORE", "save", [`${MULTI}.auto`, { name, data: { subject: name, html: `<p>${name}</p>`, text: name, trigger } }]);

    // Bad trigger shapes and unlisted events are refused at GATE.ask.
    const bads: [string, unknown, RegExp][] = [
      ["not-an-object", "*", /must be \{ "event":/],
      ["missing-filter", { event: "crm.contact.created" }, /filter is missing/],
      ["extra-key", { event: "crm.contact.tagged", filter: "vip", tags: ["vip"] }, /unexpected "tags"/],
      ["unlisted-event", { event: "crm.contact.field_changed", filter: "name" }, /is not one of the trigger events this kind declares/],
    ];
    for (const [label, trig, pattern] of bads) {
      const item = await save(`bad-${label}`, trig);
      const r = await stub(MULTI, "GATE", "ask", [{ item: item.id }]);
      assert.equal(r.ok, false, label);
      assert.match(r.error!, pattern, label);
    }

    // Two items of the SAME kind, with DIFFERENT trigger events.
    const onCreate = await save("on-create", { event: "crm.contact.created", filter: "*" });
    const onTag = await save("on-tag", { event: "crm.contact.tagged", filter: "launch" });
    const tCreate = await stubOk(MULTI, "GATE", "ask", [{ item: onCreate.id }]);
    const tTag = await stubOk(MULTI, "GATE", "ask", [{ item: onTag.id }]);

    const cCreate = await card(tCreate.approvalId);
    const cTag = await card(tTag.approvalId);
    assert.deepEqual(approvalProblems(cCreate), []);
    assert.deepEqual(approvalProblems(cTag), []);
    assert.deepEqual(cCreate.payload.on, { event: "crm.contact.created", filter: "*" });
    assert.deepEqual(cTag.payload.on, { event: "crm.contact.tagged", filter: { tags: ["launch"] } });

    await approve(tCreate.approvalId);
    await approve(tTag.approvalId);

    const email = `multi${tag}@example.com`;
    await stubOk(W, "CRM", "upsertContact", [{ email, tags: ["launch"] }]);
    await until("both items of the same kind fired", async () => {
      const n = await notes(MULTI);
      return n.includes("crm.contact.created|on-create|sent") && n.includes("crm.contact.tagged|on-tag|sent");
    });
    const sent = (await outbound(MULTI)).filter((m) => m.to === email).map((m) => m.subject).sort();
    assert.deepEqual(sent, ["on-create", "on-tag"]);
  });

  test("a flow kind with approval.on: { events, field } lists trigger events on its install card and starts runs per item event", async () => {
    const res = await k.post("/test/plugins/install", { bundle: multiBundle(FLOW_MULTI, { flow: true }) });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const installCard = await card(res.body.ticket.approvalId);
    assert.deepEqual(approvalProblems(installCard), []);
    // MCP approve elicitation summary lists the kind's trigger events.
    const tok = await A.post("/mcp/tokens", { userId: owner.user.id, label: "multi-approve", mayApprove: true }, owner);
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    const asked: string[] = [];
    const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: {} } } as never);
    client.setRequestHandler("elicitation/create", async (req: { params: { message: string } }) => {
      asked.push(req.params.message);
      return { action: "accept", content: { approve: true } };
    });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
    try {
      const r = await client.callTool({ name: "approve", arguments: { approvalId: res.body.ticket.approvalId } });
      assert.equal((r as { isError?: boolean }).isError, undefined, JSON.stringify(r));
    } finally {
      await client.close();
    }
    assert.equal(asked.length, 1);
    // Issue #324: each in plain words, with its key.
    assert.match(asked[0], /Trigger events \(it sends each time one happens\): a contact is added \(crm\.contact\.created\); a tag is added to a contact \(crm\.contact\.tagged\); a tag is removed from a contact \(crm\.contact\.untagged\)/);
    // Flow kind ticket consentItems list Trigger event: ... (not subscribed).
    const approvedInstall = (await k.get(`/test/approvals/${res.body.ticket.approvalId}`)).body;
    assert.equal(approvedInstall.result?.value?.ok, true, JSON.stringify(approvedInstall));
    const labels = (approvedInstall.request?.items ?? []).map((i: { label: string }) => i.label);
    assert.ok(labels.includes("Trigger event: a tag is added to a contact (crm.contact.tagged)"), JSON.stringify(labels));
    assert.ok(!labels.includes("Receives event: crm.contact.tagged"), JSON.stringify(labels));

    const tpl = await stubOk(FLOW_MULTI, "STORE", "save", [`${FLOW_MULTI}.tpl`, { name: "hi", data: { subject: "flow-tag", html: "<p>Hi {{first_name|there}}</p>", text: "Hi {{first_name|there}}" } }]);
    const item = await stubOk(FLOW_MULTI, "STORE", "save", [
      `${FLOW_MULTI}.auto`,
      {
        name: "tag-flow",
        data: {
          trigger: { event: "crm.contact.tagged", filter: "flow-vip" },
          flow: { steps: [{ id: "s1", send: { template: tpl.id }, next: "done" }, { id: "done", end: true }] },
        },
      },
    ]);
    const t = await stubOk(FLOW_MULTI, "GATE", "ask", [{ item: item.id }]);
    const c = await card(t.approvalId);
    assert.deepEqual(approvalProblems(c), []);
    assert.deepEqual(c.payload.on, { event: "crm.contact.tagged", filter: { tags: ["flow-vip"] } });
    await approve(t.approvalId);

    const email = `multiflow${tag}@example.com`;
    await stubOk(W, "CRM", "upsertContact", [{ email, name: "Sam", tags: ["flow-vip"] }]);
    await until("flow email sent", async () => (await outbound(FLOW_MULTI)).some((m) => m.to === email && m.subject === "flow-tag"));

    // An upgrade that removes crm.contact.tagged from on.events reports end: 1 and ends the approval.
    const up = await k.post(`/test/plugins/${FLOW_MULTI}/upgrade`, { bundle: multiBundle(FLOW_MULTI, { flow: true, events: ["crm.contact.created"], version: "1.1.0" }) });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    const upCard = await card(up.body.ticket.approvalId);
    assert.deepEqual(upCard.payload.sendApprovals, { stay: 0, end: 1 });
    const upOk = await k.post(`/test/approvals/${up.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(upOk.body.approval.result?.value?.ok, true, JSON.stringify(upOk.body));
    const st = await stubOk(FLOW_MULTI, "GATE", "status", [item.id]);
    assert.equal(st.state, "withdrawn");
  });

  test("form.sent own-page scoping, plugin events, and missing read scope at GATE.ask in { events, field }", async () => {
    const OWN = "multi-own";
    // Issue #324: listing a core event without its read scope is refused at
    // validation, a flow kind's included.
    const refused = await k.post("/test/plugins/install", { bundle: multiBundle(OWN, { flow: true, scopes: ["store.write", "gate.send", "gate.publish"], events: ["form.sent", "crm.contact.tagged", VISIT] }) });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(JSON.stringify(refused.body), /manifest\.scope-missing.*crm\.contacts\.read/);
    // Holds gate.publish (no forms.read, no crm.contacts.read): can freeze form.sent "*" for its own pages,
    // but cannot freeze crm.contact.tagged (not on its list) or writer-w.visit (another plugin's event,
    // whose read scopes only the ask can check) at GATE.ask.
    await install(multiBundle(OWN, { flow: true, scopes: ["store.write", "gate.send", "gate.publish"], events: ["form.sent", VISIT] }));
    const tpl = await stubOk(OWN, "STORE", "save", [`${OWN}.tpl`, { name: "hi", data: { subject: "own", html: "<p>Hi</p>", text: "Hi" } }]);
    const flow = { steps: [{ id: "s1", send: { template: tpl.id }, next: "done" }, { id: "done", end: true }] };

    const formItem = await stubOk(OWN, "STORE", "save", [`${OWN}.auto`, { name: "own-form", data: { trigger: { event: "form.sent", filter: "*" }, flow } }]);
    const tForm = await stubOk(OWN, "GATE", "ask", [{ item: formItem.id }]);
    assert.deepEqual((await card(tForm.approvalId)).payload.on, { event: "form.sent", filter: "*", plugin: OWN });

    const tagItem = await stubOk(OWN, "STORE", "save", [`${OWN}.auto`, { name: "no-scope-tag", data: { trigger: { event: "crm.contact.tagged", filter: "vip" }, flow } }]);
    const rTag = await stub(OWN, "GATE", "ask", [{ item: tagItem.id }]);
    assert.equal(rTag.ok, false);
    assert.match(rTag.error!, /is not one of the trigger events this kind declares/);

    const visitItem = await stubOk(OWN, "STORE", "save", [`${OWN}.auto`, { name: "no-scope-visit", data: { trigger: { event: VISIT, filter: { kind: "class" } }, flow } }]);
    const rVisit = await stub(OWN, "GATE", "ask", [{ item: visitItem.id }]);
    assert.equal(rVisit.ok, false);
    assert.match(rVisit.error!, /does not hold .*which writer-w\.visit needs/);
  });
});

// Issue #344: a kind whose items may name any event of the catalogue
// (approval.on: { events: "*", field }), GATE.triggers, and emailTyped on
// any plugin's event.
describe("any catalogue event (approval.on: { events: \"*\" }), GATE.triggers and emailTyped", () => {
  const EM = "typed-e";
  const SEEN = `${EM}.seen`;
  const ANY = "any-auto";
  const BLIND = "blind-auto";
  const emitter = bundle({
    name: EM,
    scopes: ["events.emit"],
    events: { emits: [{ type: SEEN, description: "A person was seen.", contact: "contactId", readScopes: ["crm.contacts.read"], payloadSchema: { type: "object", properties: { contactId: { type: "string" }, room: { type: "string" }, emailTyped: { type: "boolean" } }, required: ["contactId", "room"] } }] },
  });
  // Sends under each active item whose trigger is the event's type, and
  // notes "<item>|<result>" (or the refusal).
  function anyBundle(name: string, scopes: string[], subscribes: string[]) {
    const worker = probeWorker().replace(
      "export default {\n  actions: {",
      `async function on(event: any, ctx: any) {
  const p = event.payload.value;
  const { things } = await ctx.env.STORE.list("${name}.auto");
  for (const t of things) {
    const st = await ctx.env.GATE.status(t.id);
    if (st?.state !== "active" || st.on?.event !== event.type) continue;
    try {
      const r = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: String(t.data.subject), html: String(t.data.html), text: String(t.data.text) });
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", t.name + "|" + r.status);
    } catch (e: any) {
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", t.name + "|refused: " + (e?.message ?? String(e)));
    }
  }
}
export default {
  events: { ${subscribes.map((ev) => `${JSON.stringify(ev)}: on`).join(", ")} },
  actions: {`,
    );
    const b = bundle({ name, scopes, actions: PROBE_ACTIONS, ...(subscribes.length ? { events: { subscribes }, uses: usesEvents(name, subscribes) } : {}), worker });
    const m = JSON.parse(b["manifest.json"]);
    m.store = {
      kinds: [
        {
          name: "auto",
          title: "Automation",
          plural: "Automations",
          fields: [
            { name: "subject", title: "Subject", type: "text", required: true },
            { name: "html", title: "HTML", type: "html", required: true },
            { name: "text", title: "Plain text", type: "longtext", required: true },
            { name: "trigger", title: "Trigger", type: "json", required: true },
          ],
          approval: { purpose: "transactional", card: { fields: ["trigger"] }, on: { events: "*", field: "trigger" } },
        },
      ],
    };
    return { ...b, "manifest.json": JSON.stringify(m) };
  }
  const save = (plugin: string, name: string, trigger: unknown) => stubOk(plugin, "STORE", "save", [`${plugin}.auto`, { name, data: { subject: name, html: `<p>${name}</p>`, text: name, trigger } }]);

  test("the install card says any event of the catalogue in plain words", async () => {
    await install(emitter);
    const res = await k.post("/test/plugins/install", { bundle: anyBundle(ANY, ["store.write", "gate.send", "crm.contacts.read", "events.subscribe"], [SEEN]) });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.deepEqual(approvalProblems(await card(res.body.ticket.approvalId)), []);
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
    const labels = ((await k.get(`/test/approvals/${res.body.ticket.approvalId}`)).body.request?.items ?? []).map((i: { label: string }) => i.label);
    assert.ok(labels.some((l: string) => l.startsWith("Trigger event: any event of the trigger catalogue its permissions let it read")), JSON.stringify(labels));
  });

  test("GATE.triggers lists the catalogue in the kernel's words, only what the plugin may read", async () => {
    const list = (await stubOk(ANY, "GATE", "triggers")) as { event: string; label: string; fields: { name: string; type: string }[]; emitter: string }[];
    assert.deepEqual(
      list.find((e) => e.event === SEEN),
      { event: SEEN, label: `plugin ${EM} reports ${SEEN} about a contact`, fields: [{ name: "room", type: "string" }, { name: "emailTyped", type: "boolean" }], emitter: EM },
    );
    assert.deepEqual(list.find((e) => e.event === "crm.contact.created"), { event: "crm.contact.created", label: "a contact is added", fields: [], emitter: "core" });
    // A plugin without crm.contacts.read is told about none of the events that need it.
    await install(anyBundle(BLIND, ["store.write", "gate.send"], []));
    const blind = (await stubOk(BLIND, "GATE", "triggers")) as { event: string }[];
    assert.ok(!blind.some((e) => e.event === SEEN || e.event === "crm.contact.created"), JSON.stringify(blind));
    // And the ask still refuses it.
    const item = await save(BLIND, "blind", { event: SEEN, filter: "*" });
    const r = await stub(BLIND, "GATE", "ask", [{ item: item.id }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /does not hold crm\.contacts\.read/);
  });

  test("GATE.checkPlaceholders checks a plugin's own email against the catalogue it may use now (issue #463)", async () => {
    type Problem = { code: string; placeholder?: string };
    const codes = (ps: Problem[]) => ps.map((p) => `${p.code} ${p.placeholder ?? ""}`.trim());
    // The event carries no values; a name the plugin does not fill is unknown.
    const seen = ((await stubOk(ANY, "GATE", "checkPlaceholders", [{ subject: "Hi {{first_name}}", text: "{{event.room}} {{coupon}}", names: ["first_name"], event: SEEN }])) as { problems: Problem[] }).problems;
    assert.deepEqual(codes(seen), ["unknown {{coupon}}", "event.none {{event.room}}"]);
    // A plugin that may not read the event may not name it.
    const blind = ((await stubOk(BLIND, "GATE", "checkPlaceholders", [{ subject: "Hi", text: "{{event.room}}", event: SEEN }])) as { problems: Problem[] }).problems;
    assert.deepEqual(codes(blind), ["event.unknown {{event.room}}"]);
    assert.deepEqual(await stubOk(ANY, "GATE", "checkPlaceholders", [{ subject: "Hi {{first_name|there}}", html: '<p><a href="{{unsubscribe_url}}">stop</a></p>', names: ["first_name"], purpose: "marketing" }]), { problems: [], places: [] });
    const bad = await stub(ANY, "GATE", "checkPlaceholders", [{ subject: "Hi", to: "x@example.com" }]);
    assert.equal(bad.ok, false);
    assert.match(bad.error!, /unexpected "to"/);
  });

  test("an item names an event its plugin never listed; one outside the catalogue is refused at the ask", async () => {
    const none = await save(ANY, "nowhere", { event: "nobody-here.thing", filter: "*" });
    const r = await stub(ANY, "GATE", "ask", [{ item: none.id }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /is not an event of the trigger catalogue now/);
    const item = await save(ANY, "studio", { event: SEEN, filter: { room: "Studio" } });
    const ticket = await stubOk(ANY, "GATE", "ask", [{ item: item.id }]);
    const c = await card(ticket.approvalId);
    assert.deepEqual(approvalProblems(c), []);
    assert.deepEqual(c.payload.on, { event: SEEN, filter: { room: ["Studio"] } });
    await approve(ticket.approvalId);
  });

  test("an event with emailTyped: false emails no one (GATE.send is refused); without it the email goes", async () => {
    const typed = await stubOk(W, "CRM", "upsertContact", [{ email: `typed${tag}@example.com` }]);
    const untyped = await stubOk(W, "CRM", "upsertContact", [{ email: `untyped${tag}@example.com` }]);
    await stubOk(EM, "EVENTS", "emit", [SEEN, { contactId: untyped.contact.id, room: "Studio", emailTyped: false }]);
    await stubOk(EM, "EVENTS", "emit", [SEEN, { contactId: typed.contact.id, room: "Studio" }]);
    const n = await until("both events handled", async () => {
      const all = await notes(ANY);
      return all.filter((x) => x.startsWith("studio|")).length >= 2 ? all : null;
    });
    assert.ok(n.includes("studio|sent"), JSON.stringify(n));
    assert.ok(n.some((x) => /^studio\|refused: .*typed-e\.seen event says the person did not give an email address in it \(emailTyped is false\)/.test(x)), JSON.stringify(n));
    const to = (await outbound(ANY)).map((m) => m.to);
    assert.ok(to.includes(`typed${tag}@example.com`));
    assert.ok(!to.includes(`untyped${tag}@example.com`));
  });

  test("an event declaring emailTyped as anything but a boolean is refused at validation", () => {
    const b = bundle({ name: "bad-typed", scopes: ["events.emit"], events: { emits: [{ type: "bad-typed.x", description: "An event.", payloadSchema: { type: "object", properties: { emailTyped: { type: "string" } } } }] } });
    const errors = validateBundle(b).errors;
    assert.ok(errors.some((e) => e.code === "manifest.event-email-typed"), JSON.stringify(errors));
  });
});
