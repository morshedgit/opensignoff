// Issue #342: plugins record consent with CRM.recordConsent and
// withdrawConsent (scope crm.consent.write), under the core's rules
// (worker/kernel/consent.ts, docs/kernel.md section 17).
//
// Done when:
// - both work under the scope, and fail without it;
// - they fail outside an action an Owner or a Marketer runs: a Staff
//   member's action, an action with no person, a workflow step (even one an
//   Owner's action started), an event handler and a cron;
// - a stop is never lifted; suppression and do-not-contact are not affected;
// - withdraw always takes effect;
// - the provenance (plugin, label, wording, time) is on the contact's page,
//   on its timeline and in the MCP get_contact;
// - a preview records consent only for its own contacts.
// The core keeps no double opt-in for any channel, so there is no
// confirmation to send and no "confirmation-sent" answer to test.
// - issue #341: a call from outside to the plugin's inbound action may
//   record consent; the same plugin's cron and event handler may not.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
let mcp: Client;

const WORDING = "Yes, email me offers and news.\nI can unsubscribe at any time.";
let counter = 0;
const uniqueName = () => `pc-${process.pid % 1000}-${++counter}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

// A plugin that tries both methods from an action (`call`, as the probe),
// from a workflow step, from an event handler and from a cron, and logs what
// each answered.
const WORKER = `
async function attempt(fn: () => unknown) {
  try { return { ok: true, value: await fn() }; }
  catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
}
async function tryBoth(ctx: any, contactId: string, where: string) {
  const r = await attempt(() => ctx.env.CRM.recordConsent({ contactId, channel: "email", purpose: "marketing", text: "Yes", source: where }));
  const w = await attempt(() => ctx.env.CRM.withdrawConsent({ contactId, channel: "email", purpose: "marketing", source: where }));
  ctx.sql.exec("INSERT INTO log (what) VALUES (?)", JSON.stringify({ where, origin: ctx.origin, r, w }));
}
export default {
  actions: {
    call(input: any, ctx: any) {
      const o = input.o;
      return attempt(() => ctx.env[o.binding][o.method](...(o.args ?? [])));
    },
    sql(input: any, ctx: any) { return attempt(() => ctx.sql.exec(input.s).toArray()); },
    step(input: any, ctx: any) { return tryBoth(ctx, input.s, "workflow"); },
    // Issue #341: the inbound action, run only by a call from outside.
    async hook(req: any, ctx: any) {
      const r = await attempt(() => ctx.env.CRM.recordConsent({ contactId: req.body.contactId, channel: "email", purpose: "marketing", text: "Yes, email me.", source: "site-hook" }));
      return { body: { origin: ctx.origin, r } };
    },
    start(input: any, ctx: any) { return attempt(() => ctx.env.WORKFLOWS.start("w", { s: input.s })); },
    target(input: any, ctx: any) { ctx.sql.exec("INSERT INTO targets (id) VALUES (?)", input.s); return { ok: true }; },
    // Run when a page is opened: a query, and a View's source.
    async peek(input: any, ctx: any) { await tryBoth(ctx, input.id, "query"); return []; },
    async look(_input: any, ctx: any) {
      for (const r of ctx.sql.exec("SELECT id FROM targets").toArray() as { id: string }[]) await tryBoth(ctx, r.id, "view");
      ctx.sql.exec("DELETE FROM targets");
      return { html: "<p>Seen</p>" };
    },
  },
  events: {
    async "crm.contact.created"(event: any, ctx: any) {
      const id = event.payload.value.contactId;
      const c = await ctx.env.CRM.getContact(id);
      if (c && typeof c.email === "string" && c.email.startsWith("evt.")) await tryBoth(ctx, id, "event");
    },
  },
  crons: {
    async tick(ctx: any) {
      for (const r of ctx.sql.exec("SELECT id FROM targets").toArray() as { id: string }[]) await tryBoth(ctx, r.id, "cron");
      ctx.sql.exec("DELETE FROM targets");
    },
  },
};
`;

function consentBundle(name: string, scopes = ["crm.consent.write", "workflows.run", "events.subscribe"]): Bundle {
  const b = bundle({
    name,
    scopes,
    actions: ["call", "sql", "step", "start", "target", "peek", "look", "hook"],
    worker: WORKER,
    migrations: ["CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL); CREATE TABLE targets (id TEXT NOT NULL);"],
    events: { subscribes: ["crm.contact.created"] },
  });
  const m = JSON.parse(b["manifest.json"]);
  m.workflows = [{ name: "w", description: "Try consent from a step.", steps: [{ call: "step" }] }];
  m.crons = [{ name: "tick", schedule: "* * * * *", description: "Every minute." }];
  // Issue #341: calls from outside reach `hook`.
  m.scopes = [...m.scopes, "inbound.receive"];
  m.inbound = { action: "hook" };
  m.actions = m.actions.map((a: { name: string }) => (a.name === "hook" ? { ...a, inputSchema: { type: "object", additionalProperties: false, properties: { method: {}, path: {}, query: {}, contentType: {}, body: {}, auth: {}, idempotencyKey: {}, client: {} } } } : a));
  // A page's queries and a View's source are queries (the validator says so).
  m.actions = m.actions.map((a: { name: string }) =>
    a.name === "peek" ? { ...a, kind: "query", inputSchema: { type: "object", additionalProperties: false, properties: { id: { type: "string", maxLength: 100 } } } } : a.name === "look" ? { ...a, kind: "query" } : a,
  );
  b["manifest.json"] = JSON.stringify(m, null, 2);
  b["ui.json"] = JSON.stringify({ contractVersion: "0.7", pages: [{ id: "main", title: "Main", components: [{ type: "View", id: "v", title: "Seen", source: "look" }] }] });
  return b;
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

// One stub call from the plugin's `call` action, run in the app by `as`
// (or by no person, through the test route).
type Result = { ok: boolean; value?: any; error?: string };
async function stub(plugin: string, as: Session | null, method: string, ...args: unknown[]): Promise<Result> {
  const input = { o: { binding: "CRM", method, args } };
  const res = as ? await A.post(`/plugins/${plugin}/actions/call`, { input }, as) : await k.post(`/test/plugins/${plugin}/actions/call`, { input });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as Result;
}
async function stubOk(plugin: string, as: Session | null, method: string, ...args: unknown[]) {
  const r = await stub(plugin, as, method, ...args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
const agree = (contactId: string, source = "signup-hook", text = WORDING) => ({ contactId, channel: "email", purpose: "marketing", text, source });
const stop = (contactId: string, source = "unsubscribe-hook") => ({ contactId, channel: "email", purpose: "marketing", source });
const consentOf = async (id: string) => (await A.get(`/contacts/${id}/consent`, owner)).body;
const historyOf = async (id: string) => (await A.get(`/contacts/${id}`, owner)).body.history as { kind: string; source: string; summary: { text: string }; data: { value: any } | null }[];
const logOf = async (plugin: string) => ((await A.post(`/plugins/${plugin}/actions/sql`, { input: { s: "SELECT what FROM log ORDER BY id" } }, owner)).body.result.value as { what: string }[]).map((r) => JSON.parse(r.what));

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.com");
  staff = await A.addUser(owner, "staff", "staff@example.com");
  const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "owner" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  mcp = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
});

after(async () => {
  await mcp?.close();
  await k?.stop();
});

describe("CRM.recordConsent and withdrawConsent", () => {
  const p = uniqueName();
  let n = 0;
  const newContact = async (email?: string) => (await stubOk(p, owner, "upsertContact", email ? { email } : { phone: `+1202555${String(1000 + ++n).slice(-4)}` })).contact.id as string;

  before(async () => {
    await install(consentBundle(p));
  });

  test("an Owner's action records consent with its provenance: the plugin, its label, the exact wording and the time", async () => {
    const id = await newContact(`agree.${p}@example.com`);
    const r = await stubOk(p, owner, "recordConsent", agree(id));
    assert.equal(r.state, "recorded");
    assert.equal(typeof r.consentId, "string");
    const c = await consentOf(id);
    assert.equal(c.consent.marketing.email.valid, true);
    assert.equal(c.consent.marketing.email.consentId, r.consentId);
    assert.equal(c.consent.marketing.email.source, p);
    assert.equal(c.consent.marketing.email.how, "recorded by a plugin");
    assert.equal(c.consent.marketing.email.label, "signup-hook");
    assert.equal(c.consent.marketing.email.text, WORDING, "the exact text, line break included");
    assert.equal(c.consent.marketing.email.recordedBy, null, "the plugin recorded it, not the person who ran the action");
    // The exact text is kept with its SHA-256, as for a form's box.
    const kept = (await k.get(`/test/forms/consents?contactId=${id}`)).body.consents as { id: string; text: string; text_sha256: string; method: string; plugin: string }[];
    assert.equal(kept.length, 1);
    assert.equal(kept[0].id, r.consentId);
    assert.equal(kept[0].text, WORDING);
    assert.equal(kept[0].method, "given through a plugin");
    assert.equal(kept[0].plugin, p);
    // The timeline names the plugin; its label and the text are data.
    const entry = (await historyOf(id)).find((h) => h.kind === "consent.express")!;
    assert.equal(entry.source, "core");
    assert.equal(entry.summary.text, `The plugin ${p} recorded that the contact agreed to marketing email`);
    assert.deepEqual(entry.data!.value, { consentId: r.consentId, channel: "email", plugin: p, source: "signup-hook", text: WORDING });
  });

  test("a Marketer's action may record it too; a Staff member's action and an action with no person may not", async () => {
    const id = await newContact(`roles.${p}@example.com`);
    for (const as of [staff, null]) {
      for (const [method, input] of [
        ["recordConsent", agree(id)],
        ["withdrawConsent", stop(id)],
      ] as const) {
        const r = await stub(p, as, method, input);
        assert.equal(r.ok, false, `${as?.user.role ?? "no person"} ${method}`);
        assert.match(r.error!, new RegExp(`CRM\\.${method} was refused: plugin ${p} may record consent only while it handles a command an Owner or a Marketer runs themselves`));
      }
    }
    assert.equal((await consentOf(id)).consent.marketing.email.status, "none", "nothing was recorded");
    assert.equal((await stubOk(p, marketer, "recordConsent", agree(id))).state, "recorded");
  });

  test("through an MCP client, an Owner's call_plugin_action may record it", async () => {
    const id = await newContact(`mcp.${p}@example.com`);
    const r = (await mcp.callTool({ name: "call_plugin_action", arguments: { plugin: p, action: "call", input: { o: { binding: "CRM", method: "recordConsent", args: [agree(id, "mcp-run")] } } } })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content.map((c) => c.text).join("");
    assert.notEqual(r.isError, true, text);
    assert.equal(JSON.parse(text).result.value.value.state, "recorded", text);
    assert.equal((await consentOf(id)).consent.marketing.email.label, "mcp-run");
  });

  test("a workflow step, even one an Owner's action started, an event handler and a cron may not", async () => {
    const wf = await newContact(`wf.${p}@example.com`);
    const started = await A.post(`/plugins/${p}/actions/start`, { input: { s: wf } }, owner);
    assert.equal(started.body.result.ok, true, JSON.stringify(started.body));
    // The event handler tries for a contact made in the app.
    const ev = (await A.post("/contacts", { name: "Evt Example", email: `evt.${p}@example.com` }, owner)).body.contact.id as string;
    // The cron tries for a contact the plugin noted.
    const cr = await newContact(`cron.${p}@example.com`);
    assert.equal((await A.post(`/plugins/${p}/actions/target`, { input: { s: cr } }, owner)).status, 200);
    await k.request("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}`);
    const tries = await until("a try from each", async () => {
      const log = await logOf(p);
      return ["workflow", "event", "cron"].every((w) => log.some((l: any) => l.where === w)) ? log : null;
    });
    for (const where of ["workflow", "event", "cron"]) {
      const t = tries.find((l: any) => l.where === where);
      assert.equal(t.origin, where);
      for (const [r, method] of [
        [t.r, "recordConsent"],
        [t.w, "withdrawConsent"],
      ]) {
        assert.equal(r.ok, false, `${where} ${method}: ${JSON.stringify(r)}`);
        assert.match(r.error, new RegExp(`CRM\\.${method} was refused: .* a workflow step, an event handler or a cron`));
      }
    }
    for (const id of [wf, ev, cr]) assert.equal((await consentOf(id)).consent.marketing.email.status, "none");
  });

  test("issue #341: a call from outside to the inbound action may record consent (its cron and event handler may not, above)", async () => {
    const id = await newContact(`inbound.${p}@example.com`);
    const key = await A.post(`/plugins/${p}/inbound/keys`, { label: "Website" }, owner);
    assert.equal(key.status, 201, JSON.stringify(key.body));
    const res = (await k.post("/test/public-loopback", { path: `/_os/h/${p}/signup`, method: "POST", headers: { authorization: `Bearer ${key.body.secret}`, "content-type": "application/json" }, body: JSON.stringify({ contactId: id }) })).body;
    const out = JSON.parse(Buffer.from(res.body, "base64").toString("utf8"));
    assert.equal(res.status, 200, JSON.stringify(out));
    assert.equal(out.origin, "inbound");
    assert.equal(out.r.ok, true, JSON.stringify(out));
    assert.equal(out.r.value.state, "recorded");
    const c = await consentOf(id);
    assert.equal(c.consent.marketing.email.valid, true);
    assert.equal(c.consent.marketing.email.label, "site-hook");
  });

  test("a query or a View that runs when an Owner opens a page may not", async () => {
    const q = await newContact(`query.${p}@example.com`);
    const opened = await A.post(`/plugins/${p}/queries`, { sources: ["peek"], input: { id: q } }, owner);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const v = await newContact(`view.${p}@example.com`);
    assert.equal((await A.post(`/plugins/${p}/actions/target`, { input: { s: v } }, owner)).status, 200);
    assert.equal((await A.get(`/plugins/${p}/views/v`, owner)).status, 200);
    const log = await logOf(p);
    for (const where of ["query", "view"]) {
      const t = log.find((l: any) => l.where === where);
      assert.ok(t, `a try from the ${where}`);
      assert.equal(t.r.ok, false, JSON.stringify(t));
      assert.equal(t.w.ok, false, JSON.stringify(t));
      assert.match(t.r.error, /CRM\.recordConsent was refused: .*never from a query, a View or a frame that runs when something is opened/);
    }
    for (const id of [q, v]) assert.equal((await consentOf(id)).consent.marketing.email.status, "none");
  });

  test("without crm.consent.write, neither method is granted; with it, adding contacts is", async () => {
    const plain = uniqueName();
    await install(consentBundle(plain, ["crm.contacts.write", "workflows.run", "events.subscribe"]));
    const id = await newContact(`plain.${p}@example.com`);
    for (const [method, input] of [
      ["recordConsent", agree(id)],
      ["withdrawConsent", stop(id)],
    ] as const) {
      const r = await stub(plain, owner, method, input);
      assert.equal(r.ok, false);
      assert.match(r.error!, new RegExp(`CRM\\.${method} is not granted to plugin ${plain}`));
    }
    assert.equal((await consentOf(id)).consent.marketing.email.status, "none");
  });

  test("a stop is never lifted; a withdrawal always takes effect, with its provenance", async () => {
    const id = await newContact(`stop.${p}@example.com`);
    assert.equal((await stubOk(p, owner, "recordConsent", agree(id))).state, "recorded");
    const w = await stubOk(p, owner, "withdrawConsent", stop(id));
    assert.equal(w.state, "withdrawn");
    const c = await consentOf(id);
    assert.equal(c.consent.marketing.email.status, "withdrawn");
    assert.deepEqual({ ...c.stops.email.withdrawal, at: "" }, { at: "", how: "recorded by a plugin", recordedBy: null, source: p, label: "unsubscribe-hook" });
    const entry = (await historyOf(id)).find((h) => h.kind === "consent.withdrawn")!;
    assert.equal(entry.summary.text, `The plugin ${p} recorded that the contact withdrew consent to marketing email`);
    assert.equal(entry.data!.value.source, "unsubscribe-hook");
    // Not by an Owner's action either.
    const again = await stubOk(p, owner, "recordConsent", agree(id, "signup-hook", "Yes, again."));
    assert.equal(again.state, "not-recorded");
    assert.equal(again.reason, "This contact asked to stop getting marketing email. A plugin cannot record that they agreed again: a person records it in the opensignoff app.");
    assert.equal((await consentOf(id)).consent.marketing.email.status, "withdrawn");
    assert.equal((await k.get(`/test/forms/consents?contactId=${id}`)).body.consents.length, 1, "no text was kept for the refused one");
    // A stop a person recorded is not lifted either; a second withdrawal still takes effect.
    const other = await newContact(`stop2.${p}@example.com`);
    assert.equal((await A.post(`/contacts/${other}/consent`, { channel: "email", basis: "withdrawn" }, staff)).status, 200);
    assert.equal((await stubOk(p, owner, "recordConsent", agree(other))).state, "not-recorded");
    assert.equal((await stubOk(p, owner, "withdrawConsent", stop(other))).state, "withdrawn");
    assert.equal((await consentOf(other)).consent.marketing.email.status, "withdrawn");
  });

  test("a withdrawal takes effect for a contact without an email address; consent is not recorded for one", async () => {
    const id = await newContact();
    const r = await stubOk(p, owner, "recordConsent", agree(id));
    assert.deepEqual(r, { state: "not-recorded", reason: "This contact has no email address, so consent to marketing email has nothing to be recorded for." });
    assert.equal((await stubOk(p, owner, "withdrawConsent", stop(id))).state, "withdrawn");
    assert.equal((await consentOf(id)).consent.marketing.email.status, "withdrawn");
  });

  test("an address on the suppression list or the do-not-contact list is not affected", async () => {
    const sup = `suppressed.${p}@example.com`;
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: sup, reason: "complaint" })).body.added, true);
    const sid = await newContact(sup);
    const r = await stubOk(p, owner, "recordConsent", agree(sid));
    assert.equal(r.state, "not-recorded");
    assert.match(r.reason, /^This contact's email address is on the suppression list\. This person marked an earlier email as spam/);
    assert.equal((await consentOf(sid)).consent.marketing.email.valid, false);
    assert.equal((await consentOf(sid)).stops.email.suppressions.length, 1, "the entry stays");

    const gone = `gone.${p}@example.com`;
    const first = await newContact(gone);
    assert.equal((await A.post(`/contacts/${first}/delete`, {}, owner)).status, 200);
    const back = await newContact(gone);
    const d = await stubOk(p, owner, "recordConsent", agree(back));
    assert.equal(d.state, "not-recorded");
    assert.match(d.reason, /do-not-contact list/);
    assert.equal((await consentOf(back)).consent.marketing.email.status, "do_not_contact");
  });

  test("consent is recorded for the contact's address now, and stops counting when it changes", async () => {
    const id = await newContact(`before.${p}@example.com`);
    assert.equal((await stubOk(p, owner, "recordConsent", agree(id))).state, "recorded");
    await stubOk(p, owner, "upsertContact", { id, email: `after.${p}@example.com` });
    assert.equal((await consentOf(id)).consent.marketing.email.status, "none");
  });

  test("input out of shape is refused, and nothing is written", async () => {
    const id = await newContact(`shape.${p}@example.com`);
    const cases: [string, unknown, RegExp][] = [
      ["recordConsent", { ...agree(id), channel: "sms" }, /channel must be email/],
      ["recordConsent", { ...agree(id), purpose: "news" }, /purpose must be marketing/],
      ["recordConsent", { ...agree(id), text: "" }, /text must be the exact statement/],
      ["recordConsent", { ...agree(id), text: "x".repeat(1001) }, /1 to 1,000 characters/],
      ["recordConsent", { ...agree(id), text: "Yes‮please" }, /no hidden characters/],
      ["recordConsent", { ...agree(id), source: "" }, /source must be 1 to 60 characters/],
      ["recordConsent", { ...agree(id), source: "two\nlines" }, /source must be/],
      ["recordConsent", { ...agree(id), source: "x".repeat(61) }, /source must be/],
      ["recordConsent", { ...agree(id), extra: 1 }, /unknown field extra/],
      ["recordConsent", { contactId: id, channel: "email", purpose: "marketing", source: "s" }, /text must be/],
      ["recordConsent", agree("no-such-contact"), /contact no-such-contact does not exist/],
      ["withdrawConsent", { ...stop(id), text: "x" }, /unknown field text/],
      ["withdrawConsent", stop("no-such-contact"), /does not exist/],
    ];
    for (const [method, input, why] of cases) {
      const r = await stub(p, owner, method, input);
      assert.equal(r.ok, false, JSON.stringify([method, input, r]));
      assert.match(r.error!, why);
    }
    assert.equal((await consentOf(id)).consent.marketing.email.status, "none");
    // A text of exactly 1,000 characters is accepted.
    assert.equal((await stubOk(p, owner, "recordConsent", agree(id, "s", "y".repeat(1000)))).state, "recorded");
  });

  test("MCP get_contact shows the provenance, with the label and the wording as untrusted text", async () => {
    const id = await newContact(`seen.${p}@example.com`);
    assert.equal((await stubOk(p, owner, "recordConsent", agree(id, "site-signup"))).state, "recorded");
    const r = (await mcp.callTool({ name: "get_contact", arguments: { contactId: id } })) as { isError?: boolean; content: { text: string }[] };
    const out = JSON.parse(r.content.map((c) => c.text).join(""));
    const email = out.consent.marketing.email;
    assert.equal(email.state, "agreed");
    assert.equal(email.by, p);
    assert.equal(email.how, "recorded by a plugin");
    assert.deepEqual(email.label, { kind: "untrusted_text", text: "site-signup", source: "plugin" });
    assert.deepEqual(email.wording, { kind: "untrusted_text", text: WORDING, source: "plugin" });
    assert.equal(typeof email.at, "string");

    await stubOk(p, owner, "withdrawConsent", stop(id, "site-unsubscribe"));
    const s = JSON.parse(((await mcp.callTool({ name: "get_contact", arguments: { contactId: id } })) as { content: { text: string }[] }).content.map((c) => c.text).join("")).consent.marketing.email;
    assert.equal(s.state, "asked_to_stop");
    assert.equal(s.by, p);
    assert.deepEqual(s.label, { kind: "untrusted_text", text: "site-unsubscribe", source: "plugin" });
  });
});

describe("a preview", () => {
  test("records consent only for its own contacts, and never lifts its own stop", async () => {
    const real = (await A.post("/contacts", { name: "Real Example", email: "real.preview@example.com" }, owner)).body.contact.id as string;
    const r = (await mcp.callTool({ name: "preview_plugin", arguments: { bundle: consentBundle("pc-draft") } })) as { isError?: boolean; content: { text: string }[] };
    assert.notEqual(r.isError, true, r.content.map((c) => c.text).join(""));
    const previewId = JSON.parse(r.content.map((c) => c.text).join("")).previewId as string;
    const call = async (method: string, args: unknown[], actor: Session | null = owner) => {
      const res = await k.post(`/test/previews/${previewId}/actions/call`, { input: { o: { binding: "CRM", method, args } }, ...(actor ? { actor: { userId: actor.user.id, role: actor.user.role } } : {}) });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.result as Result;
    };
    const onReal = await call("recordConsent", [agree(real)]);
    assert.equal(onReal.ok, false);
    assert.match(onReal.error!, /does not exist in this preview/);
    assert.equal((await consentOf(real)).consent.marketing.email.status, "none");

    const made = (await call("upsertContact", [{ email: "made.preview@example.com" }])).value.contact.id as string;
    assert.equal((await call("recordConsent", [agree(made)], staff)).ok, false, "the same callers as the real stub");
    assert.equal((await call("recordConsent", [agree(made)])).value.state, "recorded");
    assert.equal((await call("withdrawConsent", [stop(made)])).value.state, "withdrawn");
    assert.equal((await call("recordConsent", [agree(made)])).value.state, "not-recorded");
  });
});
