// Issue #367: internal notifications. An item of a kind with purpose
// "internal" names who on the team is told (fixed addresses and roles) and
// its email (subject and text); an Owner approves it, and the kernel emails
// that team on each matching event of the trigger catalogue. End to end on
// a kernel:
// - the validator: such a kind needs a trigger, a team field and the
//   subject and text fields, takes no audience, and needs no subscription;
// - the ask refuses an address that is not one, an unknown placeholder and
//   a subject with a line break; only an Owner decides the ticket (a
//   Marketer cannot), and the app finds the card in a known shape;
// - a matching event emails exactly the frozen addresses and the active
//   role holders, as plain text with no unsubscribe line, also when the
//   event says emailTyped: false; never the contact, and never an address
//   the event carries; event text cannot add a line or a header to the
//   subject;
// - GATE.send under the item is refused; an event delivered again tells no
//   one twice; a change to the team ends the approval and the next event
//   tells no one; the item's daily limit holds and is logged.
// Each negative is checked after a later positive arrived, so it cannot pass
// only because delivery had not happened yet.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { approvalProblems, headline, internalItemParts } from "../src/shell/approvals.ts";
import { textContent } from "../src/shell/vdom.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { eventMayCarryVisitorText, INTERNAL_EMAILS_PER_ITEM_DAILY, INTERNAL_PER_ITEM_DAILY, internalCardText, renderInternal, teamOf, templateProblem, usesEventFields, VISITOR_LINE } from "../contract/v0/internal.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, PROBE_ACTIONS, setBusiness, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const P = "tell-t";
const HOOK = `${P}.hook`;

function notifier(o: { team?: string; on?: unknown; audience?: boolean; subscribe?: boolean; textField?: string } = {}): Record<string, string> {
  const b = bundle({ name: P, scopes: ["gate.send", "crm.contacts.write", "events.emit", "store.write"], actions: PROBE_ACTIONS });
  const m = JSON.parse(b["manifest.json"]);
  m.events = {
    emits: [
      {
        type: HOOK,
        description: "A website hook call.",
        payloadSchema: { type: "object", required: ["contactId", "emailTyped"], properties: { contactId: { type: "string" }, emailTyped: { type: "boolean" }, note: { type: "string" }, email: { type: "string" }, answers: { type: "object" } } },
        readScopes: ["crm.contacts.read"],
        contact: "contactId",
      },
    ],
    ...(o.subscribe ? { subscribes: [HOOK] } : {}),
  };
  m.store = {
    kinds: [
      {
        name: "notice",
        title: "Team notice",
        plural: "Team notices",
        fields: [
          { name: "trigger", title: "When", type: "json" },
          { name: "team", title: "Who", type: "json" },
          { name: "subject", title: "Subject", type: "text" },
          { name: o.textField ?? "text", title: "Text", type: "longtext" },
        ],
        approval: { purpose: "internal", card: { fields: ["trigger", "team"] }, on: o.on ?? { events: "*", field: "trigger" }, ...(o.team !== undefined ? { team: o.team } : { team: "team" }), ...(o.audience ? { audience: "trigger" } : {}) },
      },
    ],
  };
  b["manifest.json"] = JSON.stringify(m, null, 2);
  return b;
}

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com" } });
  A = api(k);
  owner = await A.setup("owner@example.com");
  marketer = await A.addUser(owner, "marketer", "marketer@example.com");
  await A.addUser(owner, "staff", "staff@example.com");
  await setBusiness(A, owner);
  const res = await k.post("/test/plugins/install", { bundle: notifier() });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
});

after(async () => {
  await k?.stop();
});

async function stub(binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${P}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(binding: string, method: string, args: unknown[] = []) {
  const r = await stub(binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
const card = async (id: string, who = owner) => (await A.get(`/approvals/${id}`, who)).body.approval;
async function decide(id: string, who: Session) {
  const c = await card(id, who);
  return A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, who);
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
type Out = { to: string; purpose: string; subject: string; text: string; html?: string };
const outbound = async (): Promise<Out[]> =>
  ((await k.get(`/test/fake-core/log?plugin=${P}`)).body.entries as { binding: string; args: any[] }[])
    .filter((e) => e.binding === "OUTBOUND")
    .map((e) => ({ to: e.args[0].to, purpose: e.args[0].purpose, subject: e.args[0].message?.subject, text: e.args[0].text, html: e.args[0].html }));
const log = async (kind: string) => ((await A.get(`/plugins/${P}/log`, owner)).body.log as { kind: string; message: string; data: any }[]).filter((l) => l.kind === kind);
const teamSends = async (approvalId: string) => (await k.get(`/test/internal/team-sends?approval=${approvalId}`)).body.rows as { address: string; status: string; event_id: string }[];

async function saveNotice(id: string | null, data: Record<string, unknown>) {
  return stubOk("STORE", "save", [`${P}.notice`, { ...(id ? { id } : {}), name: "Tell sales", data }]);
}
const TEAM = { addresses: ["sales@example.com", "Desk@Example.com"], roles: ["owner", "marketer"] };
const EMAIL = { subject: "New lead: {{event.note|no note}} ({{contact.name}})", text: "Who: {{contact.name}} <{{contact.email}}>\nMessage: {{event.answers.message}}\nTyped email: {{event.emailTyped}}" };

describe("the contract (issue #367)", () => {
  test("an internal kind needs a trigger, a team field and the subject and text fields; no audience; no subscription", () => {
    assert.deepEqual(validateBundle(notifier()).errors, []);
    const paths = (b: Record<string, string>) => validateBundle(b).errors.map((e) => `${e.path} ${e.message}`).join("\n");
    assert.match(paths(notifier({ team: "subject" })), /team must name one of notice's json fields/);
    assert.match(paths(notifier({ textField: "body" })), /a text field named subject and a longtext field named text/);
    assert.match(paths(notifier({ audience: true })), /takes no audience/);
    // A fixed event needs no subscription either: the kernel sends.
    assert.deepEqual(validateBundle(notifier({ on: { event: HOOK, filter: "trigger" } })).errors.filter((e) => /subscribe/.test(e.message)), []);
  });
});

describe("the rules, without a kernel (issue #367)", () => {
  test("a team is plain addresses and known roles, lowercased and without repeats", () => {
    assert.deepEqual(teamOf({ addresses: ["A@Example.com", "a@example.com"], roles: ["staff", "staff"] }), { addresses: ["a@example.com"], roles: ["staff"] });
    for (const bad of [{ addresses: ["a@example.com\r\nBcc: b@example.com"] }, { addresses: ["a@example.com, b@example.com"] }, { roles: ["admin"] }, { addresses: "a@example.com" }, null])
      assert.equal(typeof teamOf(bad), "string", JSON.stringify(bad));
  });
  test("a template takes only known placeholders, and a subject of one line", () => {
    assert.equal(templateProblem("New {{event.note}}", "From {{contact.email|someone}}"), null);
    assert.match(templateProblem("New", "{{env.SECRET}}")!, /placeholder/);
    assert.match(templateProblem("New\nBcc: x@example.com", "x")!, /one line/);
  });
  test("event values are text: no line or hidden character reaches the subject, and nothing is HTML", () => {
    const r = renderInternal({ subject: "{{event.a}}", text: "{{event.a}} {{event.b.c|none}} {{contact.name}}" }, { a: "x\r\nTo: y@example.com\u200b<b>z</b>" }, null);
    assert.equal(r.subject, "x To: y@example.com<b>z</b>");
    assert.match(r.text, /^x\nTo: y@example\.com<b>z<\/b> none $/);
    assert.match(internalCardText(), /needs no consent and carries no unsubscribe link/);
    // A contact's name is text too.
    const c = renderInternal({ subject: "From {{contact.name}}", text: "x" }, {}, { name: "Ann\r\nBcc: x@example.com", email: null, phone: null });
    assert.equal(c.subject, "From Ann Bcc: x@example.com");
  });
  test("event text a visitor may have typed is marked with a fixed last line", () => {
    assert.equal(usesEventFields({ subject: "New", text: "{{contact.name}}" }), false);
    assert.equal(usesEventFields({ subject: "New {{event.note|x}}", text: "y" }), true);
    assert.equal(eventMayCarryVisitorText("form.sent"), true);
    assert.equal(eventMayCarryVisitorText("site-hooks.received"), true);
    assert.equal(eventMayCarryVisitorText("crm.contact.tagged"), false);
    assert.equal(eventMayCarryVisitorText("email.clicked"), false);
    const long = renderInternal({ subject: "s", text: "{{event.a}}".repeat(20) }, { a: "z".repeat(1000) }, null, true);
    assert.ok(long.text.endsWith(`\n\n${VISITOR_LINE}`));
    assert.ok(!renderInternal({ subject: "s", text: "t" }, {}, null).text.includes(VISITOR_LINE));
  });
});

describe("internal notifications (issue #367)", () => {
  let item: string;
  let approvalId: string;
  let contactId: string;
  let second: string;
  let secondItem: string;

  test("the ask refuses a bad address, an unknown placeholder and a subject with a line break", async () => {
    const base = { trigger: { event: HOOK, filter: "*" }, team: TEAM, ...EMAIL };
    for (const [data, why] of [
      [{ ...base, team: { addresses: ["not an address"] } }, /not a plain email address/],
      [{ ...base, team: { addresses: [], roles: [] } }, /at least one address or role/],
      [{ ...base, team: { addresses: ["a@example.com"], cc: ["b@example.com"] } }, /unexpected "cc"/],
      [{ ...base, text: "Hi {{event.note}} {{secret}}" }, /placeholder opensignoff does not know/],
      [{ ...base, subject: "Two\nlines" }, /one line/],
    ] as const) {
      // A text field already refuses a line break when it is saved.
      const saved = await stub("STORE", "save", [`${P}.notice`, { name: "Tell sales", data }]);
      const r = saved.ok ? await stub("GATE", "ask", [{ item: saved.value.id }]) : saved;
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.match(r.error!, why);
    }
  });

  test("only an Owner decides the ticket; the card is in a shape the app knows", async () => {
    const t = await saveNotice(null, { trigger: { event: HOOK, filter: "*" }, team: TEAM, ...EMAIL });
    item = t.id;
    const ticket = await stubOk("GATE", "ask", [{ item }]);
    approvalId = ticket.approvalId;
    const c = await card(approvalId);
    assert.equal(c.scope, "gate.internal");
    assert.equal(c.payload.kind, "internal_item");
    assert.deepEqual(c.payload.team, { addresses: ["sales@example.com", "desk@example.com"], roles: ["owner", "marketer"] });
    assert.deepEqual(c.payload.members.map((m: { email: string }) => m.email).sort(), ["marketer@example.com", "owner@example.com"]);
    assert.deepEqual(c.payload.template, EMAIL);
    assert.equal(c.payload.perDay, INTERNAL_PER_ITEM_DAILY);
    assert.deepEqual(approvalProblems(c), []);
    // The card as the app draws it: the kernel's sentence, every address, each
    // role with who holds it, the email as written and the trigger in words.
    const lead = textContent(internalItemParts(approvalId, c.payload).lead);
    assert.ok(lead.includes(internalCardText()), lead);
    for (const s of ["sales@example.com", "desk@example.com", "Every active marketer, now marketer (marketer@example.com)", EMAIL.subject, EMAIL.text, `${INTERNAL_PER_ITEM_DAILY} notices a day`]) assert.ok(lead.includes(s), `${s} in ${lead}`);
    assert.match(lead, /emails your team each time .*tell-t\.hook/);
    assert.match(JSON.stringify(headline(c)), /an email to your team \(2 addresses, every owner, every marketer\)/);
    // A Marketer decides gate.send tickets, not this one.
    const m = await A.post(`/approvals/${approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, marketer);
    assert.ok(m.status === 403 || m.status === 404, JSON.stringify(m.body));
    const r = await decide(approvalId, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    { const st = await stubOk("GATE", "status", [item]); assert.equal(st.state, "active", JSON.stringify([st, (await card(approvalId)).withdrawnReason])); }
  });

  test("a matching event emails exactly the team, as plain text, never the contact or an address in the event", async () => {
    const c = await stubOk("CRM", "upsertContact", [{ email: "visitor@example.com", name: "Vic Example" }]);
    contactId = c.contact.id;
    await stubOk("EVENTS", "emit", [HOOK, { contactId, emailTyped: false, note: "call me\r\nBcc: attacker@example.com‮", email: "attacker@example.com", answers: { message: "Hello\nthere" } }]);
    const sent = await until("the team's emails", async () => {
      const o = await outbound();
      return o.length >= 4 ? o : null;
    });
    await sleep(500);
    const all = await outbound();
    assert.deepEqual(all.map((o) => o.to).sort(), ["desk@example.com", "marketer@example.com", "owner@example.com", "sales@example.com"]);
    for (const o of sent) {
      assert.equal(o.purpose, "internal");
      assert.equal(o.html, undefined);
      assert.equal(o.subject, "New lead: call me Bcc: attacker@example.com (Vic Example)");
      assert.doesNotMatch(o.subject, /[\r\n‮]/);
      assert.match(o.text, /^Who: Vic Example <visitor@example\.com>\nMessage: Hello\nthere\nTyped email: false\n/);
      assert.doesNotMatch(o.text, /unsubscribe|To stop/i);
      // The note and the message came from the event: a visitor may have typed them.
      assert.ok(o.text.includes(`\n\n${VISITOR_LINE}\n\n-- \n`), o.text);
    }
    assert.equal((await teamSends(approvalId)).filter((r) => r.status === "sent").length, 4);
    assert.equal((await stubOk("GATE", "status", [item])).sent, 4);
  });

  test("the plugin cannot send under it, and an event delivered again tells no one twice", async () => {
    const r = await stub("GATE", "send", [{ under: item, to: contactId, subject: "x", html: "<p>x</p>", text: "x" }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /tells your team/);
    const line = (await log("internal.sent"))[0];
    assert.ok(line, "an internal.sent line");
    const again = await k.post("/test/internal/redeliver", { eventId: line.data.eventId });
    assert.equal(again.body.sent, 0);
    assert.equal((await outbound()).length, 4);
  });

  test("the daily limit holds, and is logged once", async () => {
    await k.post("/test/internal/seed-today", { approvalId, itemId: item, plugin: P, n: INTERNAL_PER_ITEM_DAILY - 3 });
    for (const note of ["one", "two"]) await stubOk("EVENTS", "emit", [HOOK, { contactId, emailTyped: true, note }]);
    await until("the next two notices", async () => ((await outbound()).length >= 12 ? true : null));
    await stubOk("EVENTS", "emit", [HOOK, { contactId, emailTyped: true, note: "three" }]);
    await stubOk("EVENTS", "emit", [HOOK, { contactId, emailTyped: true, note: "four" }]);
    await until("the limit line", async () => ((await log("internal.limit")).length ? true : null));
    await sleep(1500);
    assert.equal((await log("internal.limit")).length, 1);
    const subjects = (await outbound()).map((o) => o.subject);
    assert.equal(subjects.filter((s) => /^New lead: (three|four)/.test(s)).length, 0);
    assert.equal(subjects.length, 12);
  });

  test("a change to the team ends the approval, and the next event tells no one", async () => {
    await saveNotice(item, { trigger: { event: HOOK, filter: "*" }, team: { addresses: ["elsewhere@example.com"] }, ...EMAIL });
    const s = await stubOk("GATE", "status", [item]);
    assert.equal(s.state, "changed");
    const before = (await outbound()).length;
    // A second item on the same event is the later positive. An Owner approves
    // it through MCP, whose summary says who is told and the email.
    const other = await saveNotice(null, { trigger: { event: HOOK, filter: "*" }, team: { addresses: ["second@example.com"], roles: ["marketer", "staff"] }, subject: "Second", text: "Second {{event.note}}" });
    const t = await stubOk("GATE", "ask", [{ item: other.id }]);
    second = t.approvalId;
    secondItem = other.id;
    const tok = await A.post("/mcp/tokens", { userId: owner.user.id, label: "internal-approve", mayApprove: true }, owner);
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    const asked: string[] = [];
    const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: {} } } as never);
    client.setRequestHandler("elicitation/create", async (req: { params: { message: string } }) => {
      asked.push(req.params.message);
      return { action: "accept", content: { approve: true } };
    });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
    try {
      const r = await client.callTool({ name: "approve", arguments: { approvalId: second } });
      assert.equal((r as { isError?: boolean }).isError, undefined, JSON.stringify(r));
    } finally {
      await client.close();
    }
    assert.equal(asked.length, 1);
    for (const s of ["opensignoff emails your team", internalCardText(), "- second@example.com", "- every active marketer (now: marketer <marketer@example.com>)", "- every active staff (now: staff <staff@example.com>)", "Subject: Second", "Second {{event.note}}"]) assert.ok(asked[0].includes(s), `${s} in ${asked[0]}`);
    assert.equal((await stubOk("GATE", "status", [other.id])).state, "active");
    // Roles are read when the email goes: a Marketer disabled since is not
    // told, a Staff member added since is.
    assert.equal((await A.post(`/users/${marketer.user.id}/disable`, {}, owner)).status, 200);
    await A.addUser(owner, "staff", "staff2@example.com");
    await stubOk("EVENTS", "emit", [HOOK, { contactId, emailTyped: true, note: "after" }]);
    await until("the second item's emails", async () => ((await outbound()).filter((o) => o.subject === "Second").length >= 3 ? true : null));
    await sleep(500);
    const after = (await outbound()).slice(before);
    assert.deepEqual(after.map((o) => o.to).sort(), ["second@example.com", "staff2@example.com", "staff@example.com"]);
    assert.ok(!(await outbound()).some((o) => o.to === "elsewhere@example.com"));
  });

  // Last: the workspace's daily message limit, which other tests share.
  test("past the workspace's daily message limit, team emails are skipped, not queued", async () => {
    const before = (await outbound()).length;
    const sentToday = (await A.get("/settings/sending", owner)).body.sentToday as number;
    assert.equal((await A.post("/settings/sending", { dailyMessages: sentToday }, owner)).status, 200);
    try {
      await stubOk("EVENTS", "emit", [HOOK, { contactId, emailTyped: true, note: "over" }]);
      const rows = await until("the skipped claims", async () => {
        const r = (await teamSends(second)).filter((x) => x.status === "skipped");
        return r.length >= 3 ? r : null;
      });
      assert.equal(rows.length, 3);
      await sleep(500);
      assert.equal((await outbound()).length, before);
      assert.equal((await teamSends(second)).filter((x) => x.status === "sending").length, 0);
    } finally {
      await A.post("/settings/sending", { dailyMessages: 1000 }, owner);
    }
  });

  test("an item sends at most its daily number of emails, all its notices together", async () => {
    // 6 claims so far today; one event's 192 more leaves room for 2, and the
    // next event has 3 people to tell.
    assert.equal((await teamSends(second)).length, 6);
    await k.post("/test/internal/seed-today", { approvalId: second, itemId: secondItem, plugin: P, n: INTERNAL_EMAILS_PER_ITEM_DAILY - 8, event: "flood" });
    const before = (await outbound()).length;
    await stubOk("EVENTS", "emit", [HOOK, { contactId, emailTyped: true, note: "past the emails" }]);
    await until("the limit line of the second item", async () => ((await log("internal.limit")).some((l) => l.data.approvalId === second) ? true : null));
    await sleep(500);
    assert.equal((await teamSends(second)).length, INTERNAL_EMAILS_PER_ITEM_DAILY - 2);
    assert.equal((await outbound()).length, before);
  });
});
