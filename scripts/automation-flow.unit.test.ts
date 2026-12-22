// Issue #307: automation flows, without a runtime. The checks and the count
// of the most emails (contract/v0/flow.ts), and one person's run
// (worker/kernel/flow-walk.ts) on a fake clock: the waits move the clock,
// the durable steps are kept by name as a Workflow keeps them, and a replay
// of the same run sends nothing again.
//
// The example flow from the issue: sign-up, email X; after 2 days, if they
// did not engage, send again; day 4, again; day 5, the offer.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { conditionLeaves, conditionWords, FLOW_CONDITION_LEAVES_MAX, flowLimits, flowProblems, renderFlowEmail, stepWords, type Flow, type FlowCondition } from "../contract/v0/flow.ts";
import { conditionHolds, walkFlow, type ConditionReads, type FlowIO } from "../worker/kernel/flow-walk.ts";
import { EXAMPLE, FROZEN, mail } from "./fixtures/example-flow.ts";

const DAY = 86_400_000;

// A fake world: a clock, the events recorded for the person, and what was
// sent. `kept` is the Workflow's memory of finished steps, by name.
function world(o: { clicks?: number[]; stopAt?: number } = {}) {
  let t = Date.parse("2026-12-14T09:00:00.000Z");
  const t0 = t;
  const sent: { pass: string; subject: string; day: number }[] = [];
  const kept = new Map<string, unknown>();
  const at = (day: number) => new Date(t0 + day * DAY).toISOString();
  const clicks = (o.clicks ?? []).map(at);
  const io: FlowIO = {
    async once(name, fn) {
      if (kept.has(name)) return kept.get(name) as never;
      const v = await fn();
      kept.set(name, v);
      return v;
    },
    async sleep(name, ms) {
      if (kept.has(name)) return;
      t += ms;
      kept.set(name, true);
    },
    now: () => new Date(t).toISOString(),
    async stopReason() {
      return o.stopAt !== undefined && t >= t0 + o.stopAt * DAY ? "the person unsubscribed or withdrew consent" : null;
    },
    async send(s, pass) {
      sent.push({ pass, subject: s.send.subject, day: (t - t0) / DAY });
    },
    async holds(c: FlowCondition, since) {
      return "event" in c && clicks.some((x) => x >= since && x <= new Date(t).toISOString());
    },
  };
  return { io, sent, kept };
}

describe("the example flow (issue #307)", () => {
  test("it is valid, and the most one person can get is 4 emails over 5 days", () => {
    assert.deepEqual(flowProblems(EXAMPLE), []);
    assert.deepEqual(flowLimits(EXAMPLE), { maxEmails: 4, maxSteps: 13, maxDays: 5 });
    // As frozen at the ask, with each template's copy in its step.
    assert.deepEqual(flowProblems(FROZEN, { frozen: true }), []);
    assert.deepEqual(flowLimits(FROZEN), flowLimits(EXAMPLE));
  });

  test("a person who does not engage gets 4 emails, on days 0, 2, 4 and 5, as many as the card says", async () => {
    const w = world();
    const out = await walkFlow(FROZEN, w.io);
    assert.deepEqual(out, { outcome: "done", sent: 4 });
    assert.deepEqual(w.sent.map((s) => [s.pass, s.day]), [["welcome#1", 0], ["again#1", 2], ["again#2", 4], ["offer#1", 5]]);
    assert.equal(w.sent.length, flowLimits(EXAMPLE)!.maxEmails);
  });

  test("a person who clicks on day 1 gets the first email only, and the run ends", async () => {
    const w = world({ clicks: [1] });
    assert.deepEqual(await walkFlow(FROZEN, w.io), { outcome: "done", sent: 1 });
    assert.deepEqual(w.sent.map((s) => s.pass), ["welcome#1"]);
  });

  test("a person who clicks on day 3 gets 2 emails", async () => {
    const w = world({ clicks: [3] });
    assert.deepEqual(await walkFlow(FROZEN, w.io), { outcome: "done", sent: 2 });
  });

  test("a replay of the same run (a Workflow waking after a restart) sends nothing again", async () => {
    const w = world();
    await walkFlow(FROZEN, w.io);
    const before = w.sent.length;
    assert.deepEqual(await walkFlow(FROZEN, w.io), { outcome: "done", sent: 4 });
    assert.equal(w.sent.length, before);
  });

  test("an unsubscribe on day 3 stops the run before its next step, with the reason", async () => {
    const w = world({ stopAt: 3 });
    const out = await walkFlow(FROZEN, w.io);
    assert.deepEqual(out, { outcome: "exited", step: "engaged", reason: "the person unsubscribed or withdrew consent", sent: 2 });
    assert.deepEqual(w.sent.map((s) => s.day), [0, 2]);
  });
});

describe("the flow checks", () => {
  const codes = (v: unknown) => flowProblems(v).map((p) => `${p.path}: ${p.message}`);

  test("negative: a loop without max is refused", () => {
    const f = structuredClone(EXAMPLE) as any;
    delete f.steps[4].max;
    assert.match(codes(f).join("\n"), /\/steps\/4\/max: every loop needs max/);
  });

  test("negative: a loop max over the limit, or not a whole number", () => {
    for (const max of [0, 11, 1.5, "2"]) {
      const f = structuredClone(EXAMPLE) as any;
      f.steps[4].max = max;
      assert.match(codes(f).join("\n"), /\/steps\/4\/max: max is a whole number from 1 to 10/, String(max));
    }
  });

  test("negative: only a loop goes back; a next, then or else to an earlier step is refused", () => {
    const f = structuredClone(EXAMPLE) as any;
    f.steps[3].next = "welcome";
    assert.match(codes(f).join("\n"), /\/steps\/3\/next: next must name a later step; only a loop goes back/);
    const g = structuredClone(EXAMPLE) as any;
    g.steps[4].loop = "offer";
    assert.match(codes(g).join("\n"), /a loop goes back to an earlier step/);
  });

  test("negative: an unreachable step is refused", () => {
    const f = structuredClone(EXAMPLE) as any;
    f.steps.splice(8, 0, { id: "orphan", send: { template: "t-never" }, next: "done" });
    assert.deepEqual(codes(f), ["/steps/8: step orphan can never be reached from the first step"]);
  });

  test("negative: more than 50 steps is refused", () => {
    const steps = [...Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, wait: "1 day", next: `s${i + 1}` })), { id: "s50", end: true }];
    assert.match(codes({ steps }).join("\n"), /at most 50 steps; this one has 51/);
  });

  test("negative: conditions are only an event since a step, a tag, or a contact field", () => {
    for (const c of [{ code: "return true" }, { event: "email.clicked", tag: "x" }, { field: "x.y", is: 1, in: [1] }, { event: "Email Clicked" }, { event: "email.clicked", since: "offer" }, { tag: "" }, { field: "not-a-field" }, "email.clicked"]) {
      const f = structuredClone(EXAMPLE) as any;
      f.steps[2].if = c;
      assert.ok(flowProblems(f).some((p) => p.path.startsWith("/steps/2/if")), JSON.stringify(c));
    }
    const f = structuredClone(EXAMPLE) as any;
    f.steps[2].if = { field: "other.level", is: "gold" };
    const own = { plugin: "auto", fields: ["level"] };
    assert.match(flowProblems(f, { own }).map((p) => p.message).join("\n"), /plugin auto's own contact fields/);
    f.steps[2].if = { field: "auto.level", in: ["gold", "silver"] };
    assert.deepEqual(flowProblems(f, { own }), []);
    f.steps[2].if = { tag: "vip" };
    assert.deepEqual(flowProblems(f), []);
  });

  test("negative: a send step names a template only; an email written inline is refused", () => {
    const f = structuredClone(EXAMPLE) as any;
    f.steps[0].send = mail("inline");
    const all = codes(f).join("\n");
    assert.match(all, /\/steps\/0\/send\/subject: send has only template/);
    assert.match(all, /\/steps\/0\/send\/template: template is the id of one of the plugin's own items/);
    // A frozen flow without its copy is not in a known shape for the card.
    assert.ok(flowProblems(EXAMPLE, { frozen: true }).some((p) => p.path === "/steps/0/send/subject"));
  });

  test("negative: unknown placeholders, a flow with no email, unknown keys and a bad wait", () => {
    const f = structuredClone(FROZEN) as any;
    // Issue #463: {{contact.email}} is {{email}} (one grammar); an unknown
    // name still is not.
    f.steps[0].send.text = "Hi {{contact.email}}";
    assert.deepEqual(flowProblems(f, { frozen: true }), []);
    f.steps[0].send.text = "Hi {{contact.age}}";
    assert.match(flowProblems(f, { frozen: true }).map((p) => `${p.path}: ${p.message}`).join("\n"), /placeholders may be \{\{name\}\}, \{\{first_name\}\}/);
    assert.match(codes({ steps: [{ id: "a", wait: "1 day", next: "b" }, { id: "b", end: true }] }).join("\n"), /sends at least one email/);
    const g = structuredClone(EXAMPLE) as any;
    g.steps[1].wait = "forever";
    g.steps[0].script = "x";
    const all = codes(g).join("\n");
    assert.match(all, /\/steps\/1\/wait: wait is a duration/);
    assert.match(all, /\/steps\/0\/script/);
  });

  test("the count follows the loops: two loops of max 2 around one email", () => {
    const f: Flow = {
      steps: [
        { id: "a", send: { template: "a" }, next: "w" },
        { id: "w", wait: "1 day", next: "b" },
        { id: "b", send: { template: "b" }, next: "inner" },
        { id: "inner", loop: "w", max: 2, next: "outer" },
        { id: "outer", loop: "a", max: 2, next: "end" },
        { id: "end", end: true },
      ],
    };
    assert.deepEqual(flowProblems(f), []);
    // a, (b x3), a, b, a, b: counts never reset within a run.
    assert.equal(flowLimits(f)!.maxEmails, 8);
  });

  test("the plain words and the placeholders", () => {
    assert.equal(stepWords(EXAMPLE.steps[2]), "If the person clicked a link in an email (an email of this flow) since step welcome last ran [event email.clicked], go to step done; otherwise go to step again.");
    assert.equal(stepWords(EXAMPLE.steps[0]), "Send the email below (as template t-welcome read when this was asked for), then go to step two-days.");
    assert.equal(conditionWords({ event: "crm.contact.tagged" }), "the person was given a tag since this run started [event crm.contact.tagged]");
    assert.equal(stepWords(EXAMPLE.steps[4]), "Go back to step two-days, at most 1 time in one person's run; after that, go to step one-day.");
    const r = renderFlowEmail(mail("x"), { name: "Ada <b>Lovelace</b>" });
    assert.equal(r.text, "Hi Ada, x");
    assert.equal(renderFlowEmail(mail("x"), { name: "<i>Ada</i> L" }).html, "<p>Hi &#60;i&#62;Ada&#60;/i&#62;, x</p>");
    assert.equal(renderFlowEmail(mail("x"), { name: null }).text, "Hi there, x");
  });

  // Issue #428 (F-03): a contact's name may be what a visitor typed on a
  // public form. A link in it never rides in the email; a subject takes only
  // a value that looks like a name.
  test("a name holding a web address or a host name is left out; the subject takes only name-like values", () => {
    const e = { subject: "Thanks, {{first_name|friend}} ({{field.shop.note|}})", html: "<p>Hi {{name|there}}</p>", text: "Hi {{name|there}}" };
    for (const name of ["https://evil.example/login", "www.evil.example", "visit evil.example now", "Ann evil.example"]) {
      const r = renderFlowEmail(e, { name });
      assert.equal(r.subject, "Thanks, friend ()", name);
      assert.equal(r.text, "Hi there", name);
      assert.equal(r.html, "<p>Hi there</p>", name);
    }
    for (const name of ["Ann O'Brien", "Zoë Ågren-Lund", "J.R.R. Tolkien", "Анна Петрова", "李 小龙", "J.Smith", "A.Khan", "Mohd.Ali", "Mary St.Clair", "Dr.Ann Lee"]) {
      const r = renderFlowEmail(e, { name, fields: { "shop.note": "VIP" } });
      assert.equal(r.subject, `Thanks, ${name.split(" ")[0]} (VIP)`, name);
      assert.equal(r.text, `Hi ${name}`, name);
    }
    // A field in a subject only when it looks like a name; in the text as it is.
    const odd = renderFlowEmail({ subject: "Re: {{field.shop.note|your order}}", html: "", text: "{{field.shop.note}}" }, { name: null, fields: { "shop.note": "see evil.example/x" } });
    assert.equal(odd.subject, "Re: your order");
    assert.equal(odd.text, "see evil.example/x");
    assert.equal(renderFlowEmail({ subject: "{{name}}", html: "", text: "" }, { name: "Ann <b>Lee</b>" }).subject, "", "not name-like: no fallback, nothing");
  });

  test("tag steps, compound conditions, core fields, range ops, reentry and extended placeholders", async () => {
    const f: Flow = {
      reentry: "once",
      steps: [
        { id: "a", send: { template: "t1" }, next: "t" },
        { id: "t", tag: { add: ["welcomed"], remove: ["new"] }, next: "b" },
        {
          id: "b",
          if: {
            all: [
              { not: { tag: "churned" } },
              { any: [{ field: "email" }, { field: "shop.score", gte: 50 }] },
            ],
          },
          then: "done",
          else: "done",
        },
        { id: "done", end: true },
      ],
    };
    assert.deepEqual(flowProblems(f, { fields: new Set(["shop.score"]) }), []);
    assert.match(stepWords(f.steps[1]), /Update the contact \(add tag "welcomed" and remove tag "new"\)/);
    assert.match(conditionWords((f.steps[2] as { if: FlowCondition }).if), /not \(the contact has the tag "churned"\).*at least 50/);
    const rendered = renderFlowEmail(
      { subject: "Hi {{first_name|friend}}", html: "<p>{{email}} / {{phone|none}} / {{field.shop.plan|free}}</p>", text: "{{field.shop.plan|free}}" },
      { name: "Ada Lovelace", email: "ada@example.com", phone: null, fields: { "shop.plan": "pro" } },
    );
    assert.equal(rendered.subject, "Hi Ada");
    assert.equal(rendered.html, "<p>ada@example.com / none / pro</p>");
    assert.equal(rendered.text, "pro");
  });
});

// Issue #325: a condition is bounded at what a person can read on the card,
// and one evaluation reads the contact and each plugin's fields once.
describe("condition size and cost", () => {
  const withIf = (c: FlowCondition): Flow => ({
    steps: [
      { id: "a", send: { template: "t1" }, next: "b" },
      { id: "b", if: c, then: "done", else: "done" },
      { id: "done", end: true },
    ],
  });
  const tags = (n: number, from = 0): FlowCondition[] => Array.from({ length: n }, (_, i) => ({ tag: `t${from + i}` }));

  test("an if holds at most 50 simple conditions, however they are nested", () => {
    assert.equal(FLOW_CONDITION_LEAVES_MAX, 50);
    const fifty: FlowCondition = { all: [{ any: tags(10) }, { any: tags(10, 10) }, { any: tags(10, 20) }, { not: { any: tags(10, 30) } }, { any: tags(10, 40) }] };
    assert.equal(conditionLeaves(fifty), 50);
    assert.deepEqual(flowProblems(withIf(fifty)), []);
    const more: FlowCondition = { all: [fifty, { tag: "one-more" }] };
    assert.equal(conditionLeaves(more), 51);
    assert.deepEqual(flowProblems(withIf(more)), [{ path: "/steps/1/if", message: "this condition checks 51 things; at most 50, so a person can read it on the card" }]);
    // Three levels of ten: 1,000 leaves (four would be 10,000).
    const deep: FlowCondition = { all: Array.from({ length: 10 }, () => ({ any: Array.from({ length: 10 }, () => ({ all: tags(10) })) })) };
    assert.equal(conditionLeaves(deep), 1000);
    assert.equal(flowProblems(withIf(deep))[0].path, "/steps/1/if");
  });

  test("one evaluation reads the contact once, each plugin's fields once, and each event once", async () => {
    const calls = { contact: 0, fields: [] as string[], events: 0 };
    const reads: ConditionReads = {
      async contact() {
        calls.contact++;
        return { name: "Ada", email: "ada@example.com", phone: null, notes: null, tags: ["vip"] };
      },
      async fields(plugin) {
        calls.fields.push(plugin);
        return plugin === "shop" ? { score: 70, plan: "pro" } : plugin === "crm-x" ? { ok: true } : null;
      },
      async eventSince() {
        calls.events++;
        return false;
      },
    };
    // 50 leaves: tags, a core detail, two plugins' fields and one event.
    const leaves: FlowCondition[] = [
      ...Array.from({ length: 20 }, () => ({ tag: "vip" })),
      ...Array.from({ length: 10 }, () => ({ field: "email" })),
      ...Array.from({ length: 10 }, () => ({ field: "shop.score", gte: 50 })),
      ...Array.from({ length: 5 }, () => ({ field: "crm-x.ok", is: true })),
      ...Array.from({ length: 5 }, () => ({ event: "email.clicked" })),
    ];
    const c: FlowCondition = { all: [{ all: leaves.slice(0, 10) }, { all: leaves.slice(10, 20) }, { all: leaves.slice(20, 30) }, { all: leaves.slice(30, 40) }, { all: leaves.slice(40, 45) }, { not: { any: leaves.slice(45) } }] };
    assert.equal(conditionLeaves(c), 50);
    assert.equal(await conditionHolds(c, reads, "2026-12-14T09:00:00.000Z"), true);
    assert.deepEqual(calls, { contact: 1, fields: ["shop", "crm-x"], events: 1 });
    // Leaf by leaf, the same answers as before.
    assert.equal(await conditionHolds({ field: "phone" }, reads, ""), false, "an empty detail is not set");
    assert.equal(await conditionHolds({ field: "shop.plan", in: ["pro", "max"] }, reads, ""), true);
    assert.equal(await conditionHolds({ field: "shop.score", gt: 70 }, reads, ""), false);
    assert.equal(await conditionHolds({ field: "other.x" }, reads, ""), false, "fields the plugin may not read are never set");
    const gone: ConditionReads = { ...reads, contact: async () => null };
    assert.equal(await conditionHolds({ not: { tag: "vip" } }, gone, ""), true, "a deleted contact has no tags");
  });
});
