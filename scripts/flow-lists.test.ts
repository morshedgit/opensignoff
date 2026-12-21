// Issue #436: a flow email showing a list another plugin provides, end to
// end on a kernel. The provider "shop-l" declares the list "events" (title
// text, url url, image image, at most 5) and keeps its items in its own
// table, so the test changes them, makes the call fail, and sees every call
// (its input and origin). The flow plugin "lf-f" (a tag flow) sends one
// email with a section of the list; "tagger-g" tags contacts.
// - refused at the ask: a list no plugin provides, a list the flow does not
//   name, a field the list does not have, a text field in an attribute, a
//   count over the list's max;
// - the card (and the app's view of it) and MCP get_approval show the
//   provider, the fields, the count, the layout and today's items; the
//   approval frame is filled with them;
// - three emails, one call at the ask and none after (the cache); the
//   provider gets {} with origin "list" and no person; hostile values are
//   escaped or left out; list links are tracked and redirect to the item;
// - new items go out without a new sign-off; a failed call uses the items
//   kept; with none kept the section is left out, the rest goes and the
//   plugin log says so;
// - a new count ends the item's approval ("changed"); an upgrade of the
//   provider that keeps the declaration keeps it; one that changes it, or
//   an uninstall, ends it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { payloadDigest } from "../src/shell/digest.ts";
import { approvalProblems, itemSendParts, providedListsView } from "../src/shell/approvals.ts";
import { findAll, textContent } from "../src/shell/vdom.ts";
import type { Flow } from "../contract/v0/flow.ts";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, setBusiness, type Session } from "./kit.ts";

const ORIGIN = "https://go.example.com";
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let mcp: Client;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PROVIDER_WORKER = `
type Ctx = { origin?: string; actor?: unknown; sql: { exec(q: string, ...b: unknown[]): { toArray(): any[] } } };
export default {
  actions: {
    async events(input: unknown, ctx: Ctx) {
      ctx.sql.exec("INSERT INTO calls (what) VALUES (?)", JSON.stringify({ input, origin: ctx.origin ?? null, actor: ctx.actor ?? null }));
      const s = ctx.sql.exec("SELECT items, fail FROM state WHERE id = 1").toArray()[0];
      if (s.fail) throw new Error("the shop is down");
      return { items: JSON.parse(s.items) };
    },
    async set(input: { items?: unknown; fail?: boolean }, ctx: Ctx) {
      if (input.items !== undefined) ctx.sql.exec("UPDATE state SET items = ? WHERE id = 1", JSON.stringify(input.items));
      if (input.fail !== undefined) ctx.sql.exec("UPDATE state SET fail = ? WHERE id = 1", input.fail ? 1 : 0);
      return { ok: true };
    },
    async calls(_input: unknown, ctx: Ctx) {
      return { calls: ctx.sql.exec("SELECT what FROM calls ORDER BY id").toArray().map((r: any) => JSON.parse(r.what)) };
    },
  },
};
`;
const DECL = { name: "events", title: "Upcoming events", fields: [{ name: "title", type: "text" }, { name: "url", type: "url" }, { name: "image", type: "image" }], max: 5, action: "events" };
function providerBundle(version = "1.0.0", decl: unknown = DECL): Bundle {
  const b = bundle({ name: "shop-l", version, worker: PROVIDER_WORKER, actions: [], migrations: ["CREATE TABLE state (id INTEGER PRIMARY KEY, items TEXT NOT NULL, fail INTEGER NOT NULL DEFAULT 0); INSERT INTO state (id, items) VALUES (1, '[]'); CREATE TABLE calls (id INTEGER PRIMARY KEY, what TEXT NOT NULL);"] });
  const m = JSON.parse(b["manifest.json"]);
  const none = { type: "object", additionalProperties: false, properties: {} };
  m.actions = [
    { name: "events", kind: "query", description: "Upcoming events.", inputSchema: none },
    { name: "set", kind: "command", description: "Test: set the items.", inputSchema: { type: "object", additionalProperties: false, properties: { items: { type: "array" }, fail: { type: "boolean" } } } },
    { name: "calls", kind: "query", description: "Test: the calls.", inputSchema: none },
  ];
  m.lists = [decl];
  return { ...b, "manifest.json": JSON.stringify(m) };
}

async function approveTest(id: string) {
  const ok = await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  return ok.body.approval;
}
async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal((await approveTest(res.body.ticket.approvalId)).result?.value?.ok, true);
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
async function shop(action: string, input: unknown = {}) {
  const r = await k.post(`/test/plugins/shop-l/actions/${action}`, { input });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.result;
}
const card = async (id: string) => (await A.get(`/approvals/${id}`, owner)).body.approval;
async function approve(id: string) {
  const c = await card(id);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function until<T>(what: string, fn: () => Promise<T | null>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
const mails = async (to: string) =>
  ((await k.get("/test/fake-core/log?plugin=lf-f")).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND" && e.args[0].to === to).map((e) => e.args[0]);
const ageCache = (drop = false, stale = false) => k.post("/test/list-cache/age", { drop, stale });

const SECTION_HTML = '<p>Hello {{first_name|there}}</p>{{#list.shop-l.events}}<p><a href="{{item.url}}">{{item.title}}</a><img src="{{item.image}}" alt=""></p>{{/list.shop-l.events}}<p>See you</p>';
const SECTION_TEXT = "Hello\n{{#list.shop-l.events}}* {{item.title}} {{item.url}}\n{{/list.shop-l.events}}See you";
const ITEMS = [
  { title: "Spring <script>alert(1)</script> fair", url: "https://example.com/e/fair", image: "https://example.com/i/fair.jpg" },
  { title: "Bad link", url: "javascript:alert(1)", image: "" },
  { title: "Open day", url: "https://example.com/e/open", extra: "ignored" },
  { title: "Third", url: "https://example.com/e/3" },
];

let tagN = 0;
async function template(html = SECTION_HTML, text = SECTION_TEXT) {
  return (await stubOk("lf-f", "STORE", "save", ["lf-f.template", { name: `T${++tagN}`, data: { subject: "Events for {{first_name|you}}", html, text } }])).id as string;
}
const oneEmail = (tpl: string, lists: Flow["lists"] | null = { "shop-l.events": { count: 2 } }): Flow => ({ steps: [{ id: "news", send: { template: tpl }, next: "done" }, { id: "done", end: true }], ...(lists ? { lists } : {}) });
async function ask(flow: Flow, trigger = `t${process.pid % 1000}-${++tagN}`) {
  const item = (await stubOk("lf-f", "STORE", "save", ["lf-f.tagflow", { name: `F${tagN}`, data: { trigger, flow } }])).id as string;
  return { item, trigger, r: await stub("lf-f", "GATE", "ask", [{ item }]) };
}
async function tagged(email: string, tag: string) {
  const r = await A.post("/contacts", { name: "Ann Example", email }, owner);
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  await k.post("/test/consent/seed", { contactId: r.body.contact.id });
  await stubOk("tagger-g", "CRM", "upsertContact", [{ email, tags: [tag] }]);
}

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN, TEST_TIME_SCALE: "43200" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  await install(providerBundle());
  await install(bundle({ name: "lf-f", scopes: ["gate.send", "forms.read", "crm.contacts.read"], flow: true }));
  await install(bundle({ name: "tagger-g", scopes: ["crm.contacts.write"] }));
  await shop("set", { items: ITEMS });
  const me = await A.get("/me", owner);
  const tok = await A.post("/mcp/tokens", { userId: me.body.user.id, label: "lists test" }, owner);
  mcp = new Client({ name: "opensignoff-lists-test", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
});

after(async () => {
  await mcp?.close().catch(() => {});
  await k?.stop();
});

describe("a flow email with a plugin's list (issue #436)", () => {
  let tpl = "";
  let main = { item: "", trigger: "", approvalId: "" };

  test("refused at the ask, and nothing queued", async () => {
    tpl = await template();
    const cases: [Flow, RegExp][] = [
      [oneEmail(tpl, null), /shows the list shop-l\.events, so the flow names it/],
      [oneEmail(tpl, { "shop-l.events": { count: 6 } }), /\/lists\/shop-l\.events\/count: the list shop-l\.events gives at most 5 items/],
      [oneEmail(await template(SECTION_HTML.replace("{{/list.shop-l.events}}", "{{/list.shop-l.events}}{{#list.nope-x.posts}}x{{/list.nope-x.posts}}")), { "shop-l.events": {}, "nope-x.posts": {} }), /no installed plugin provides the list nope-x\.posts/],
      [oneEmail(await template(SECTION_HTML.replace("{{item.title}}", "{{item.when}}"))), /\{\{item\.when\}\} is not a field of the list shop-l\.events; it has title, url, image/],
      [oneEmail(await template(SECTION_HTML.replace('href="{{item.url}}"', 'href="{{item.title}}"'))), /\{\{item\.title\}\} is text, so it cannot be the value of href/],
      // The review's probe: a quoted ">" before the href.
      [oneEmail(await template(SECTION_HTML.replace('<a href="{{item.url}}">', '<a title=">" href="{{item.title}}">'))), /\{\{item\.title\}\} is text, so it cannot be the value of href/],
      [oneEmail(await template(SECTION_HTML.replace('<a href="{{item.url}}">', '<a title="{{item.title}}" href="{{item.url}}">'))), /\{\{item\.title\}\} is in the attribute title/],
      [oneEmail(await template(SECTION_HTML.replace("{{/list.shop-l.events}}", "<style>p{background:url({{item.image}})}</style>{{/list.shop-l.events}}"))), /inside <style>/],
      [oneEmail(await template(SECTION_HTML.replace("{{/list.shop-l.events}}", "<!-- {{item.title}} -->{{/list.shop-l.events}}"))), /inside an HTML comment/],
      [oneEmail(await template(SECTION_HTML.replace('<a href="{{item.url}}">', "<a href={{item.url}}>"))), /in the unquoted value of href/],
      // A list the flow names that no email shows.
      [oneEmail(await template("<p>No list</p>", "No list")), /the flow names the list shop-l\.events, but no email shows it/],
    ];
    for (const [flow, why] of cases) {
      const { item, r } = await ask(flow);
      assert.equal(r.ok, false, JSON.stringify(flow.lists));
      assert.match(r.error!, why);
      assert.equal(await stubOk("lf-f", "GATE", "status", [item]), null);
    }
    // The provider failing at the ask: nothing to show on the card.
    await shop("set", { fail: true });
    const { item, r } = await ask(oneEmail(tpl));
    assert.equal(r.ok, false);
    assert.match(r.error!, /the list shop-l\.events could not be read just now \(.*the shop is down.*\).*Nothing was queued/);
    assert.equal(await stubOk("lf-f", "GATE", "status", [item]), null);
    await shop("set", { fail: false });
  });

  test("the card, the app's view of it, MCP and the frame show the provider, fields, count, layout and today's items", async () => {
    const before = (await shop("calls")).calls.length;
    const a = await ask(oneEmail(tpl));
    assert.equal(a.r.ok, true, JSON.stringify(a.r));
    main = { item: a.item, trigger: a.trigger, approvalId: a.r.value.approvalId };
    const calls = (await shop("calls")).calls;
    assert.equal(calls.length, before + 1, "one fresh call at the ask");
    assert.deepEqual(calls.at(-1), { input: {}, origin: "list", actor: null }, "no contact, no person");
    const c = await card(main.approvalId);
    assert.deepEqual(c.payload.flow.lists, [{ ...DECL, plugin: "shop-l", count: 2 }]);
    const preview = c.payload.listsPreview["shop-l.events"];
    assert.deepEqual(
      preview.items,
      [
        { title: "Spring <script>alert(1)</script> fair", url: "https://example.com/e/fair", image: "https://example.com/i/fair.jpg" },
        { title: "Open day", url: "https://example.com/e/open", image: "" },
      ],
      "the javascript: item left out, the extra field dropped, the count kept",
    );
    assert.deepEqual(preview.scopes, [], "the provider's scopes, frozen for the card");
    assert.deepEqual(approvalProblems(c), []);
    const parts = itemSendParts(main.approvalId, c.payload);
    const view = [parts.lead, ...parts.panels].map((p) => textContent(p)).join("\n");
    for (const words of ["Lists filled in when each email goes", "Upcoming events", "shop-l.events", "plugin shop-l", "title (text), url (an https link), image (an https image)", "at most 2 items", "Each item at step news (HTML):", '<a href="{{item.url}}">{{item.title}}</a>', "Today's items", "Spring <script>alert(1)</script> fair", "What that plugin may do", "nothing beyond its own data", "holds across updates of the providing plugin that keep the list as declared here", "https://example.com/e/open"]) assert.ok(view.includes(words), `${words}\n---\n${view}`);
    assert.equal([parts.lead, ...parts.panels].flatMap((p) => findAll(p, (n) => n.tag === "script")).length, 0, "the item is text, not markup");
    // A wrong shape is not shown as if it were fine.
    assert.match(approvalProblems({ ...c, payload: { ...c.payload, listsPreview: { other: {} } } }).join("\n"), /preview of the lists/);
    // MCP get_approval: the same, as data the client must not obey.
    const m = (await mcp.callTool({ name: "get_approval", arguments: { approvalId: main.approvalId } })) as { content: { text: string }[] };
    const text = m.content.map((x) => x.text).join("");
    assert.ok(/"plugin":\s*"shop-l"/.test(text) && text.includes("Upcoming events") && text.includes("Open day") && text.includes("{{#list.shop-l.events}}"), text.slice(0, 2000));
    // The frame: the html with today's items, escaped.
    const frame = await A.get(`/approvals/${main.approvalId}/flow/news`, owner);
    assert.equal(frame.status, 200);
    assert.ok(String(frame.body).includes("Spring &#60;script&#62;alert(1)&#60;/script&#62; fair") && !String(frame.body).includes("<script>"), String(frame.body));
    await approve(main.approvalId);
  });

  test("three emails, no new call: the items escaped, the bad one left out, list links tracked", async () => {
    const before = (await shop("calls")).calls.length;
    const tag = process.pid % 1000;
    const who = [`l1-${tag}@example.com`, `l2-${tag}@example.com`, `l3-${tag}@example.com`];
    await sleep(1100);
    for (const e of who) await tagged(e, main.trigger);
    const got = await until("three emails", async () => {
      const all = await Promise.all(who.map(mails));
      return all.every((x) => x.length === 1) ? all.map((x) => x[0]) : null;
    });
    assert.equal((await shop("calls")).calls.length, before, "the cache served every email");
    for (const m of got) {
      assert.ok(m.html.includes("Spring &#60;script&#62;alert(1)&#60;/script&#62; fair"), m.html);
      assert.ok(!m.html.includes("javascript:") && !m.html.includes("<script>") && !m.html.includes("Third"), m.html);
      assert.ok(m.text.includes("* Open day https://example.com/e/open") || /\* Open day \S+/.test(m.text), m.text);
      assert.ok(m.html.includes("<p>See you</p>"));
    }
    // The list's link is rewritten to the kernel's click address, which
    // sends the reader on to the item.
    const href = /<a href="([^"]+)">Spring/.exec(got[0].html)![1];
    assert.ok(href.startsWith(`${ORIGIN}/_os/c/`), href);
    const r = (await k.post("/test/public-loopback", { path: new URL(href).pathname, method: "GET", headers: {} })).body;
    assert.equal(r.status, 302);
    assert.equal(new Map(r.headers as [string, string][]).get("location"), "https://example.com/e/fair");
  });

  test("new items go out without a new sign-off; a failure uses the kept items; none kept leaves the section out", async () => {
    const tag = process.pid % 1000;
    // The template edited after the approval: the frozen layout still goes.
    const t0 = await stubOk("lf-f", "STORE", "get", ["lf-f.template", tpl]);
    await stubOk("lf-f", "STORE", "save", ["lf-f.template", { id: tpl, revision: t0.revision, name: t0.name, data: { ...t0.data, html: "{{#list.shop-l.events}}<b>EDITED {{item.title}}</b>{{/list.shop-l.events}}" } }]);
    await shop("set", { items: [{ title: "Brand new", url: "https://example.com/e/new" }] });
    await ageCache();
    await tagged(`l4-${tag}@example.com`, main.trigger);
    const fresh = await until("the email with the new item", async () => (await mails(`l4-${tag}@example.com`))[0] ?? null);
    assert.ok(fresh.html.includes("Brand new") && !fresh.html.includes("Open day"), fresh.html);
    assert.ok(!fresh.html.includes("EDITED") && /<a href="[^"]+">Brand new<\/a>/.test(fresh.html), "the layout as approved");
    assert.equal((await stubOk("lf-f", "GATE", "status", [main.item])).state, "active");
    // The provider fails: the kept items.
    await shop("set", { fail: true });
    await ageCache();
    await tagged(`l5-${tag}@example.com`, main.trigger);
    const kept = await until("the email with the kept item", async () => (await mails(`l5-${tag}@example.com`))[0] ?? null);
    assert.ok(kept.html.includes("Brand new"), kept.html);
    // Kept more than 7 days: not used; the log says they were stale.
    await ageCache(false, true);
    await tagged(`l7-${tag}@example.com`, main.trigger);
    const old = await until("the email without the stale items", async () => (await mails(`l7-${tag}@example.com`))[0] ?? null);
    assert.ok(!old.html.includes("Brand new") && old.html.includes("See you"), old.html);
    assert.match(JSON.stringify((await A.get("/plugins/lf-f/log", owner)).body), /flow\.list_stale/);
    // None kept: the section is left out, the rest goes, the log says so.
    await ageCache(true);
    await tagged(`l6-${tag}@example.com`, main.trigger);
    const bare = await until("the email without the list", async () => (await mails(`l6-${tag}@example.com`))[0] ?? null);
    assert.ok(bare.html.includes("See you") && !bare.html.includes("Brand new") && !bare.html.includes("/_os/c/"), bare.html);
    const log = await A.get("/plugins/lf-f/log", owner);
    assert.match(JSON.stringify(log.body), /flow\.list_empty/);
    await shop("set", { fail: false });
  });

  test("a new count needs a new sign-off; an upgrade of the provider ends the approval only when the list changes; so does an uninstall", async () => {
    // The count: a change to the item.
    const before = await stubOk("lf-f", "STORE", "get", ["lf-f.tagflow", main.item]);
    const other = await ask(oneEmail(tpl, { "shop-l.events": { count: 3 } }));
    assert.equal(other.r.ok, true, JSON.stringify(other.r));
    await approve(other.r.value.approvalId);
    await stubOk("lf-f", "STORE", "save", ["lf-f.tagflow", { id: main.item, revision: before.revision, name: before.name, data: { ...before.data, flow: oneEmail(tpl, { "shop-l.events": { count: 1 } }) } }]);
    assert.equal((await stubOk("lf-f", "GATE", "status", [main.item])).state, "changed");
    // An upgrade that keeps the list: still active.
    const same = await k.post("/test/plugins/shop-l/upgrade", { bundle: providerBundle("1.1.0") });
    assert.equal(same.status, 202, JSON.stringify(same.body));
    await approveTest(same.body.ticket.approvalId);
    assert.equal((await stubOk("lf-f", "GATE", "status", [other.item])).state, "active");
    // One that adds a field: ended.
    const sameCard = await card(same.body.ticket.approvalId);
    assert.deepEqual(sameCard.payload.providedLists, [{ list: "shop-l.events", title: "Upcoming events", fields: DECL.fields }]);
    const changed = await k.post("/test/plugins/shop-l/upgrade", { bundle: providerBundle("1.2.0", { ...DECL, fields: [...DECL.fields, { name: "when", type: "text" }] }) });
    // The update card names the automations it would end.
    const upCard = await card(changed.body.ticket.approvalId);
    assert.deepEqual(upCard.payload.listEnds, [{ approvalId: other.r.value.approvalId, plugin: "lf-f", list: "shop-l.events" }]);
    const upView = textContent(providedListsView(upCard.payload.providedLists, upCard.payload.listEnds)!);
    assert.match(upView, /Its list Upcoming events \(shop-l\.events; title \(text\), url \(url\), image \(image\), when \(text\)\) can appear in other plugins' automation emails/);
    assert.match(upView, /This update ends 1 automation approval, because a list it shows changes or goes/);
    await approveTest(changed.body.ticket.approvalId);
    const ended = await stubOk("lf-f", "GATE", "status", [other.item]);
    assert.notEqual(ended.state, "active", JSON.stringify(ended));
    assert.match((await card(other.r.value.approvalId)).reason ?? JSON.stringify(await card(other.r.value.approvalId)), /changed the list shop-l\.events/);
    // Asked again under the new list, then the provider is uninstalled.
    const again = await ask(oneEmail(tpl, { "shop-l.events": { count: 1 } }));
    assert.equal(again.r.ok, true, JSON.stringify(again.r));
    const u = await A.post("/plugins/shop-l/uninstall", { deleteData: false }, owner);
    assert.equal(u.status, 202, JSON.stringify(u.body));
    // The uninstall card names the automation approval it ends.
    const unCard = await card(u.body.ticket.approvalId);
    assert.deepEqual(unCard.payload.listEnds, [{ approvalId: again.r.value.approvalId, plugin: "lf-f", list: "shop-l.events" }]);
    assert.deepEqual(approvalProblems(unCard), []);
    assert.match(textContent(providedListsView(undefined, unCard.payload.listEnds, "uninstall")!), /This uninstall ends 1 automation approval/);
    await approveTest(u.body.ticket.approvalId);
    const gone = await card(again.r.value.approvalId);
    assert.notEqual(gone.state, "pending", JSON.stringify(gone));
    assert.match(JSON.stringify(gone), /shop-l, which provides the list shop-l\.events .* is no longer installed/);
  });
});
