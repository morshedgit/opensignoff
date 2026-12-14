// Issue #276: automations name their trigger, and form.sent reaches any
// plugin holding forms.read. End to end on a kernel, with real form posts:
// - plugin A publishes two pages; plugin B, holding forms.read and
//   crm.contacts.read, has an automation whose trigger is one of them;
// - the card shows the frozen trigger with the plugin that published it;
// - a post on the other page does not fire it; a post on its page does;
// - plugin A, with gate.publish alone, still receives the posts on its own
//   pages; plugin C, subscribed with gate.publish alone, never receives A's;
// - changing the trigger ends the approval, so it needs a new one;
// - the send gate: a page taken down after approval stops matching (a
//   workflow send after the takedown is refused, and a post there is the
//   router's 404), and the same path republished by another plugin does not
//   match; a live page in the same run still sends;
// - a plugin without forms.read may name only its own pages, and its "*"
//   is frozen with its own name.
// Each negative is checked after a later positive arrived, so it cannot
// pass only because delivery had not happened yet.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { approvalProblems } from "../src/shell/approvals.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, PROBE_ACTIONS, probeWorker, setBusiness, type Session } from "./kit.ts";

const ORIGIN = "https://example.com";
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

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

// A form.sent handler that keeps each post's path in the notes table, with
// what the automation did for it (B) or nothing (A and C).
const recorder = (body: string) =>
  probeWorker().replace("export default {\n  actions: {", `export default {\n  events: {\n    async "form.sent"(e: any, ctx: any) {\n      const p = e.payload.value;\n      ${body}\n    },\n  },\n  actions: {`);
const KEEP_PATH = `ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", String(p.path));`;
const AUTOMATE = `let out = "none";
      for (const t of (await ctx.env.STORE.list("auto-b.thanks")).things) {
        const s = await ctx.env.GATE.status(t.id);
        if (s?.state !== "active") continue;
        out = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" }).then((r: any) => r.status, (err: any) => "refused: " + err.message);
      }
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", String(p.path) + "|" + out);`;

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
async function until<T>(what: string, fn: () => Promise<T | null>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
async function pub(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const r = (await k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {}, body: o.body })).body;
  return { status: r.status as number, text: atob(r.body as string) };
}
const outbound = async (name: string) =>
  ((await k.get(`/test/fake-core/log?plugin=${name}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);

describe("an automation in one plugin answers a page another plugin published", () => {
  const tag = process.pid % 1000;
  const SALE = `/spring-sale-${tag}`;
  const OTHER = `/other-${tag}`;
  let item = "";
  let approvalId = "";

  before(async () => {
    // A publishes; C subscribes with gate.publish alone and publishes nothing.
    await install(bundle({ name: "pages-a", scopes: ["gate.publish", "events.subscribe"], events: { subscribes: ["form.sent"] }, worker: recorder(KEEP_PATH) }));
    await install(bundle({ name: "listener-c", scopes: ["gate.publish", "events.subscribe"], events: { subscribes: ["form.sent"] }, worker: recorder(KEEP_PATH) }));
    await install(bundle({ name: "auto-b", scopes: ["gate.send", "events.subscribe", "forms.read", "crm.contacts.read"], automation: true, events: { subscribes: ["form.sent"] }, worker: recorder(AUTOMATE) }));
    for (const path of [SALE, OTHER]) {
      const html = `<form method="post" action="/_os/f${path}"><input name="email" type="email"><button>Send</button></form>`;
      const t = await stubOk("pages-a", "GATE", "publish", [{ path, title: "Sale", html }]);
      await approve(t.approvalId);
    }
  });

  test("the card shows the trigger frozen with the plugin that published the page", async () => {
    item = (await stubOk("auto-b", "STORE", "save", ["auto-b.thanks", { name: "Sale thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger: SALE } }])).id;
    approvalId = (await stubOk("auto-b", "GATE", "ask", [{ item }])).approvalId;
    const c = await card(approvalId);
    assert.deepEqual(c.payload.on, { event: "form.sent", filter: [{ path: SALE, plugin: "pages-a" }] });
    assert.deepEqual(approvalProblems(c), [], "the shell offers Approve");
    assert.match((await k.get(`/test/approvals/${approvalId}`)).body.title, new RegExp(`an email to the person each time someone sends the form on ${SALE}, published by plugin pages-a`));
    await approve(approvalId);
  });

  test("a post on its page fires it; a post on another path does not; the publisher gets its own posts; a plugin without forms.read gets none", async () => {
    const tokens: Record<string, string> = {};
    for (const path of [SALE, OTHER]) {
      const page = await pub(path);
      assert.equal(page.status, 200);
      tokens[path] = /name="_os_t" value="([^"]+)"/.exec(page.text)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    }
    await sleep(3100);
    const post = (path: string, email: string) =>
      pub(`/_os/f${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ _os_t: tokens[path], email }).toString() });
    assert.ok([200, 303].includes((await post(OTHER, `other${tag}@example.com`)).status));
    assert.ok([200, 303].includes((await post(SALE, `sale${tag}@example.com`)).status));

    const b = await until("both posts at plugin B", async () => {
      const r = await notes("auto-b");
      return r.length >= 2 ? r : null;
    });
    assert.match(b.find((x) => x.startsWith(`${OTHER}|`))!, /\|refused: .*does not match the item's trigger/);
    assert.equal(b.find((x) => x.startsWith(`${SALE}|`)), `${SALE}|sent`);
    const mails = await outbound("auto-b");
    assert.deepEqual(mails.map((m) => m.to), [`sale${tag}@example.com`], "one email, to the visitor on the trigger's page");

    assert.deepEqual((await until("both posts at plugin A", async () => ((await notes("pages-a")).length >= 2 ? notes("pages-a") : null))).sort(), [OTHER, SALE].sort(), "the publisher receives its own posts without forms.read");
    await sleep(1000);
    assert.deepEqual(await notes("listener-c"), [], "without forms.read, another plugin's posts never arrive");
  });

  test("changing the trigger ends the approval; it needs a new one", async () => {
    const before = await stubOk("auto-b", "STORE", "get", ["auto-b.thanks", item]);
    await stubOk("auto-b", "STORE", "save", ["auto-b.thanks", { id: item, revision: before.revision, name: "Sale thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger: [SALE, OTHER] } }]);
    const s = await stubOk("auto-b", "GATE", "status", [item]);
    assert.equal(s.approvalId, approvalId);
    assert.equal(s.state, "changed");
    const again = (await stubOk("auto-b", "GATE", "ask", [{ item }])).approvalId;
    assert.deepEqual((await card(again)).payload.on.filter, [{ path: SALE, plugin: "pages-a" }, { path: OTHER, plugin: "pages-a" }]);
  });
});

// A form page's render token, and a post with it once the token is 3 s old.
async function tokenOf(path: string): Promise<string> {
  const page = await pub(path);
  assert.equal(page.status, 200, path);
  return /name="_os_t" value="([^"]+)"/.exec(page.text)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}
const postWith = (path: string, token: string, email: string) =>
  pub(`/_os/f${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ _os_t: token, email }).toString() });
const formHtml = (path: string) => `<form method="post" action="/_os/f${path}"><input name="email" type="email"><button>Send</button></form>`;
async function publishAs(plugin: string, path: string) {
  const t = await stubOk(plugin, "GATE", "publish", [{ path, title: "Page", html: formHtml(path) }]);
  await approve(t.approvalId);
}
async function automation(plugin: string, name: string, trigger: unknown): Promise<{ item: string; approvalId: string }> {
  const item = (await stubOk(plugin, "STORE", "save", [`${plugin}.thanks`, { name, data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger } }])).id;
  return { item, approvalId: (await stubOk(plugin, "GATE", "ask", [{ item }])).approvalId };
}

describe("the send gate checks the frozen trigger when the send is made", () => {
  const tag = process.pid % 1000;
  const DOWN = `/down-${tag}`;
  const RE = `/re-${tag}`;
  const LIVE = `/live-${tag}`;
  // Plugin W answers a post in a workflow that sends 3 seconds later, under
  // each active item, and notes what each send did.
  const W = "auto-w";
  const wBundle = () => {
    const worker = probeWorker()
      .replace("export default {\n  actions: {", `export default {
  events: {
    async "form.sent"(e: any, ctx: any) {
      const p = e.payload.value;
      await ctx.env.WORKFLOWS.start("later", { s: JSON.stringify({ contactId: p.contactId, path: p.path }) });
    },
  },
  actions: {
    async sendLater(input: any, ctx: any) {
      const p = JSON.parse(input.s);
      const out: string[] = [];
      for (const t of (await ctx.env.STORE.list("${W}.thanks")).things) {
        const s = await ctx.env.GATE.status(t.id);
        if (s?.state !== "active") continue;
        out.push(String(t.name?.text ?? t.name) + ":" + (await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" }).then((r: any) => r.status, (err: any) => "refused " + err.message)));
      }
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", p.path + "|" + out.sort().join(";"));
    },`);
    const b = bundle({ name: W, scopes: ["gate.send", "events.subscribe", "forms.read", "crm.contacts.read", "workflows.run"], automation: true, events: { subscribes: ["form.sent"] }, actions: [...PROBE_ACTIONS, "sendLater"], worker });
    const m = JSON.parse(b["manifest.json"]);
    m.workflows = [{ name: "later", description: "Sends 3 seconds after a post.", steps: [{ sleep: "3 seconds" }, { call: "sendLater" }] }];
    b["manifest.json"] = JSON.stringify(m);
    return b;
  };

  before(async () => {
    await install(wBundle());
    await install(bundle({ name: "pages-d", scopes: ["gate.publish"] }));
    for (const path of [DOWN, RE, LIVE]) await publishAs("pages-a", path);
    for (const [name, path] of [["down", DOWN], ["re", RE], ["live", LIVE]]) await approve((await automation(W, name, path)).approvalId);
  });

  test("a page taken down after the post: the workflow's later send is refused; a post there is a 404; a live page still sends", async () => {
    const tokens = { down: await tokenOf(DOWN), live: await tokenOf(LIVE) };
    await sleep(3100);
    assert.ok([200, 303].includes((await postWith(DOWN, tokens.down, `down${tag}@example.com`)).status));
    assert.ok([200, 303].includes((await postWith(LIVE, tokens.live, `live${tag}@example.com`)).status));
    // Taken down while the workflow sleeps.
    assert.equal(await stubOk("pages-a", "GATE", "unpublish", [DOWN]), true);
    const rows = await until("both workflow sends", async () => {
      const r = await notes(W);
      return r.length >= 2 ? r : null;
    });
    const down = rows.find((x) => x.startsWith(`${DOWN}|`))!;
    assert.match(down, /down:refused .*does not match the item's trigger.*or its page is no longer live/);
    assert.doesNotMatch(down, /:sent/);
    assert.match(rows.find((x) => x.startsWith(`${LIVE}|`))!, /live:sent/, "the control: a page still live sends");
    assert.equal((await postWith(DOWN, tokens.down, `down2${tag}@example.com`)).status, 404, "a post on the page taken down is not accepted");
    assert.deepEqual((await outbound(W)).map((m) => m.to), [`live${tag}@example.com`]);
  });

  test("the same path republished by another plugin does not match", async () => {
    assert.equal(await stubOk("pages-a", "GATE", "unpublish", [RE]), true);
    await publishAs("pages-d", RE);
    const token = await tokenOf(RE);
    await sleep(3100);
    assert.ok([200, 303].includes((await postWith(RE, token, `re${tag}@example.com`)).status));
    const row = await until("the workflow send for the republished page", async () => (await notes(W)).find((x) => x.startsWith(`${RE}|`)) ?? null);
    assert.match(row, /re:refused .*does not match the item's trigger/);
    assert.doesNotMatch(row, /:sent/);
    assert.equal((await outbound(W)).filter((m) => m.to === `re${tag}@example.com`).length, 0);
    // A down note was not added by the 404 post either.
    assert.equal((await notes(W)).filter((x) => x.startsWith(`${DOWN}|`)).length, 1);
  });
});

describe("a plugin without forms.read names only its own pages", () => {
  const tag = process.pid % 1000;
  const OWN = `/own-${tag}`;
  const FOREIGN = `/foreign-${tag}`;
  const O = "own-only";

  before(async () => {
    await install(bundle({ name: O, scopes: ["gate.send", "gate.publish", "events.subscribe"], automation: true, events: { subscribes: ["form.sent"] }, worker: recorder(AUTOMATE.replace("auto-b.thanks", `${O}.thanks`)) }));
    await publishAs(O, OWN);
    await publishAs("pages-a", FOREIGN);
  });

  test("another plugin's page is refused at the ask; its own page is frozen as asked", async () => {
    const item = (await stubOk(O, "STORE", "save", [`${O}.thanks`, { name: "Foreign", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger: [OWN, FOREIGN] } }])).id;
    const r = await stub(O, "GATE", "ask", [{ item }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, new RegExp(`the page at ${FOREIGN} is published by plugin pages-a, and plugin ${O} does not hold forms\\.read`));
  });

  test('"*" is frozen with its own name, the card says so, and a post on its own page sends', async () => {
    const t = await automation(O, "Any", "*");
    const c = await card(t.approvalId);
    assert.deepEqual(c.payload.on, { event: "form.sent", filter: "*", plugin: O });
    assert.deepEqual(approvalProblems(c), []);
    assert.match((await k.get(`/test/approvals/${t.approvalId}`)).body.title, new RegExp(`an email to the person each time someone sends any form on a page plugin ${O} publishes`));
    await approve(t.approvalId);
    const token = await tokenOf(OWN);
    await sleep(3100);
    assert.ok([200, 303].includes((await postWith(OWN, token, `own${tag}@example.com`)).status));
    const row = await until("the post at the plugin", async () => (await notes(O)).find((x) => x.startsWith(`${OWN}|`)) ?? null);
    assert.equal(row, `${OWN}|sent`);
  });
});
