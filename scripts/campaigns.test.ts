// Issue #160 (contract 0.4): bulk send, one sign-off for a message to a
// segment (docs/kernel.md section 26), through the real kernel in Wrangler's
// local runtime. Owner decisions 2026-12-11 (design review Q7, Q8, Q9).
//
// Done when: "A send to 500 test contacts makes one approval, sends to
// exactly the snapshot, skips anyone who withdrew consent after the
// snapshot, and can be stopped half way" and "Failures are counted per
// contact and one failure notice goes out."
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { httpClient, type KernelClient } from "../src/shell/client.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let marketer2: Session;
let staff: Session;

const FORMAT = { locale: "en-US", timeZone: "UTC" };

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  marketer2 = await A.addUser(owner, "marketer", "marketer-two@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
  assert.equal((await A.post("/settings/business", { name: "Nail Studio", address: "1 Main St, Example City" }, owner)).status, 200);
});

after(async () => {
  await k?.stop();
});

let counter = 0;
const unique = () => `cp${process.pid % 1000}x${++counter}`;

async function seed(count: number, o: { recordedBy?: string } = {}) {
  const tag = unique();
  const r = await k.post("/test/contacts/seed", { prefix: tag, count, tag, ...(o.recordedBy ? { recordedBy: o.recordedBy } : {}) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const seg = await A.post("/segments", { name: `Tag ${tag}`, rule: { all: [{ type: "tag", tag }] } }, owner);
  assert.equal(seg.status, 201, JSON.stringify(seg.body));
  return { tag, ids: r.body.ids as string[], segmentId: seg.body.segment.id as string };
}
const BODY = "Hi {{ contact.firstName | there }}, our winter colours are in at {{ business.name }}.";
async function create(segmentId: string, as: Session = marketer, extra: Record<string, unknown> = {}) {
  const r = await A.post("/campaigns", { name: "Winter colours", segmentId, channel: "email", subject: "New shades", body: BODY, ...extra }, as);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body as { campaignId: string; recipients: number; ticket: { approvalId: string } };
}
async function card(approvalId: string, as: Session = owner) {
  const r = await A.get(`/approvals/${approvalId}`, as);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function decide(approvalId: string, decision: "approve" | "reject", as: Session = owner) {
  const shown = await card(approvalId, as);
  return A.post(`/approvals/${approvalId}/decision`, { decision, shownDigest: await payloadDigest(shown.payload) }, as);
}
async function approve(approvalId: string, as: Session = owner) {
  const r = await decide(approvalId, "approve", as);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.approval.failure, undefined, JSON.stringify(r.body));
}
const run = async (perRun?: number) => (await k.post("/test/campaigns/run", perRun !== undefined ? { perRun } : {})).body as { handled: number };
const campaign = async (id: string, as: Session = owner) => {
  const r = await A.get(`/campaigns/${id}`, as);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.campaign;
};
async function recipients(id: string) {
  const out: any[] = [];
  let after: string | null = null;
  do {
    const r: { status: number; body: any } = await A.get(`/campaigns/${id}/recipients?limit=100${after ? `&after=${after}` : ""}`, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    out.push(...r.body.recipients);
    after = r.body.next;
  } while (after);
  return out;
}
// What the test outbound channel was given for one campaign.
async function sentFor(approvalId: string) {
  const entries = (await k.get("/test/fake-core/log?plugin=core")).body.entries as { binding: string; args: any[] }[];
  return entries.filter((e) => e.binding === "OUTBOUND" && e.args[0].approvalId === approvalId).map((e) => e.args[0] as { to: string; message: any });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
function shellClient(as: Session): KernelClient {
  return httpClient(new URL("/api", k.url).href, (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", as.cookie);
    if ((init?.method ?? "GET") !== "GET") headers.set("origin", k.url.origin);
    return fetch(input, { ...init, headers });
  });
}
const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};

describe("a campaign to 500 contacts: one sign-off, exactly the snapshot", () => {
  let s: Awaited<ReturnType<typeof seed>>;
  let c: Awaited<ReturnType<typeof create>>;
  let withdrawnBefore: string;
  let withdrawnAfter: string;
  let addedAfter: string[];

  test("making it freezes the list: one ticket, who is on it, who was left out and why", async () => {
    s = await seed(502);
    // One withdrew before the campaign was made: left out and counted.
    withdrawnBefore = s.ids[501];
    assert.equal((await k.post("/test/consent", { contactId: withdrawnBefore, channel: "email", basis: "withdrawn" })).status, 200);
    const before = (await A.get("/approvals?state=all", owner)).body.approvals.length;
    c = await create(s.segmentId);
    assert.equal(c.recipients, 501);
    // One more is on the list until it is removed below; 500 remain.
    const p = (await card(c.ticket.approvalId)).payload;
    assert.equal(p.kind, "campaign");
    assert.equal(p.audience.recipients, 501);
    assert.equal(p.audience.matched, 502);
    assert.equal(p.audience.excluded.noConsent.withdrawn, 1);
    assert.equal(p.samples.length, 3);
    assert.equal(p.samples[0].message.body, "Hi Guest, our winter colours are in at Nail Studio.");
    assert.equal(p.samples[0].message.subject, "New shades");
    assert.match(p.footer.text, /Nail Studio/);
    assert.deepEqual(p.openTracking, { on: false, active: false });
    assert.equal(p.limits.campaignRecipients, 2000);
    assert.equal(p.limits.refusal, null);
    assert.equal(p.limits.days, 1);
    assert.deepEqual(p.segment.description.length > 0, true);
    assert.equal((await A.get("/approvals?state=all", owner)).body.approvals.length, before + 1, "one ticket for the whole campaign");
    // The ticket holds no contact data: the frozen list is in D1.
    const raw = (await k.get(`/test/approvals/${c.ticket.approvalId}`)).body;
    for (const id of s.ids.slice(0, 5)) assert.ok(!JSON.stringify(raw).includes(id));
  });

  test("the card: the shell shows the message for a sample, the rule, the count and the exclusions", async () => {
    const shell = new Shell(shellClient(owner), () => {}, FORMAT);
    const node = byId(await shell.render(parseHash("#/approvals")), `approval-${c.ticket.approvalId}`);
    const text = textContent(node);
    assert.match(text, /Email campaign to 501 contacts/);
    assert.match(textContent(byId(node, "campaign-count")), /501 contacts, frozen/);
    assert.match(textContent(byId(node, "campaign-excluded")), /1 left out: withdrew consent/);
    assert.match(textContent(byId(node, "campaign-limits")), /At most 2,000 recipients per campaign/);
    assert.match(textContent(byId(node, "campaign-tracking")), /^Off\./);
    assert.match(textContent(byId(node, "campaign-samples")), /Hi Guest, our winter colours are in at Nail Studio\./);
    assert.ok(findAll(node, (e) => e.tag === "button" && textContent(e) === "Approve").length === 1, "Approve is offered");
  });

  test("a contact deleted on request leaves the frozen list, and an approval of the older card is refused", async () => {
    const old = await card(c.ticket.approvalId);
    const gone = s.ids[500];
    assert.equal((await A.post(`/contacts/${gone}/delete`, {}, owner)).status, 200);
    const now = (await card(c.ticket.approvalId)).payload;
    assert.equal(now.audience.recipients, 500);
    assert.equal(now.audience.removed, 1);
    assert.notEqual(now.recipientsDigest, old.payload.recipientsDigest);
    const stale = await A.post(`/approvals/${c.ticket.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(old.payload) }, owner);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "approval.changed");
    assert.ok(!(await recipients(c.campaignId)).some((r) => r.contactId === gone));
  });

  test("approved, it sends to exactly the frozen 500: one who withdrew after the snapshot is skipped, one added to the segment later gets nothing", async () => {
    withdrawnAfter = s.ids[7];
    assert.equal((await k.post("/test/consent", { contactId: withdrawnAfter, channel: "email", basis: "withdrawn" })).status, 200);
    // New contacts with the tag after the list was frozen.
    const more = await k.post("/test/contacts/seed", { prefix: `${s.tag}late`, count: 2, tag: s.tag });
    addedAfter = more.body.ids;
    await approve(c.ticket.approvalId, marketer2);
    assert.equal((await campaign(c.campaignId)).state, "sending");
    // Nothing is sent inside the decision; the cron sends.
    assert.equal((await sentFor(c.ticket.approvalId)).length, 0);
    let total = 0;
    for (let i = 0; i < 10; i++) {
      const r = await run(300);
      total += r.handled;
      if (r.handled === 0) break;
    }
    assert.equal(total, 500);
    const view = await campaign(c.campaignId);
    assert.equal(view.state, "done");
    assert.equal(view.counts.sent, 499);
    assert.equal(view.counts.skipped, 1);
    const sent = await sentFor(c.ticket.approvalId);
    assert.equal(sent.length, 499);
    const to = new Set(sent.map((x) => x.to));
    assert.equal(to.size, 499, "each contact at most once");
    assert.ok(!to.has(`${s.tag}-7@example.com`), "withdrew after the snapshot: skipped");
    assert.ok(!to.has(`${s.tag}-501@example.com`), "withdrew before: never on the list");
    for (const id of addedAfter) assert.ok(!sent.some((x) => x.message.contactId === id), "nobody added after the sign-off");
    assert.equal(sent[0].message.body, "Hi Guest, our winter colours are in at Nail Studio.");
    const skipped = (await recipients(c.campaignId)).find((r) => r.contactId === withdrawnAfter);
    assert.equal(skipped.status, "skipped");
    assert.match(skipped.reason, /consent/);
    // The timeline says which campaign.
    const history = (await A.get(`/contacts/${s.ids[0]}`, owner)).body.history as { kind: string; summary: { text: string } | string }[];
    assert.ok(history.some((h) => h.kind === "message.sent" && (typeof h.summary === "string" ? h.summary : h.summary.text).includes(`in campaign ${c.campaignId}`)));
    // A further run sends nothing more.
    assert.equal((await run()).handled, 0);
    assert.equal((await sentFor(c.ticket.approvalId)).length, 499);
  });
});

describe("stopping, failures, limits", () => {
  test("stopped half way: nobody after the stop gets it, and the rest are recorded as not sent", async () => {
    const s = await seed(20);
    const c = await create(s.segmentId);
    await approve(c.ticket.approvalId);
    assert.equal((await run(10)).handled, 10);
    assert.equal((await A.post(`/campaigns/${c.campaignId}/stop`, {}, staff)).status, 403);
    const stop = await A.post(`/campaigns/${c.campaignId}/stop`, {}, marketer);
    assert.equal(stop.status, 200, JSON.stringify(stop.body));
    assert.equal(stop.body.campaign.state, "stopped");
    assert.equal((await run()).handled, 0);
    const view = await campaign(c.campaignId);
    assert.equal(view.counts.sent, 10);
    assert.equal(view.counts.cancelled, 10);
    assert.equal((await sentFor(c.ticket.approvalId)).length, 10);
    assert.equal((await A.post(`/campaigns/${c.campaignId}/stop`, {}, marketer)).status, 409);
  });

  test("failures are counted per contact and one failure notice goes out", async () => {
    const s = await seed(6);
    const c = await create(s.segmentId);
    await approve(c.ticket.approvalId);
    const notices = async () => ((await A.get("/notifications", owner)).body.notifications as { title: string; body: string }[]).filter((x) => x.title === "A campaign did not reach everyone" && x.body.includes(c.campaignId));
    await k.post("/test/fake-core/channel-fails", { on: true });
    try {
      assert.equal((await run()).handled, 6);
    } finally {
      await k.post("/test/fake-core/channel-fails", { on: false });
    }
    const view = await campaign(c.campaignId);
    assert.equal(view.state, "done");
    assert.equal(view.counts.failed, 6);
    assert.equal((await notices()).length, 1);
    assert.match((await notices())[0].body, /0 sent, 6 failed/);
    await run();
    assert.equal((await notices()).length, 1, "once");
  });

  test("over the daily sending limit the campaign waits for the next day, and goes on from where it stopped", async () => {
    assert.equal((await A.post("/settings/sending", { dailyMessages: 1 }, owner)).status, 200);
    try {
      const s = await seed(3);
      const c = await create(s.segmentId);
      const p = (await card(c.ticket.approvalId)).payload;
      assert.equal(p.limits.days, 3);
      await approve(c.ticket.approvalId);
      // Earlier tests used today's places; free one by raising, then lowering.
      const sentToday = (await A.get("/settings/sending", owner)).body.sentToday as number;
      assert.equal((await A.post("/settings/sending", { dailyMessages: sentToday + 1 }, owner)).status, 200);
      assert.equal((await run()).handled, 2, "one sent, then one found the day full");
      const view = await campaign(c.campaignId);
      assert.equal(view.counts.sent, 1);
      assert.equal(view.counts.queued, 2);
      assert.ok(view.waitingUntil);
      assert.equal((await run()).handled, 0, "waits");
      assert.equal((await A.post("/settings/sending", { dailyMessages: 1000 }, owner)).status, 200);
      await k.post(`/test/campaigns/${c.campaignId}/due`, {});
      await run();
      const done = await campaign(c.campaignId);
      assert.equal(done.state, "done");
      assert.equal(done.counts.sent, 3);
      assert.equal((await sentFor(c.ticket.approvalId)).length, 3);
    } finally {
      await A.post("/settings/sending", { dailyMessages: 1000 }, owner);
    }
  });

  test("a recipient whose run stopped part-way is never sent again", async () => {
    const s = await seed(2);
    const c = await create(s.segmentId);
    await approve(c.ticket.approvalId);
    assert.equal((await k.post(`/test/campaigns/${c.campaignId}/stale`, { contactId: s.ids[0] })).body.changed, 1);
    await run();
    const rows = await recipients(c.campaignId);
    assert.equal(rows.find((r) => r.contactId === s.ids[0]).status, "unknown");
    assert.equal(rows.find((r) => r.contactId === s.ids[1]).status, "sent");
    assert.equal((await sentFor(c.ticket.approvalId)).length, 1);
  });

  test("a rejected campaign ends and its list goes", async () => {
    const s = await seed(2);
    const c = await create(s.segmentId);
    assert.equal((await decide(c.ticket.approvalId, "reject")).status, 200);
    await until("the campaign to end", async () => (await campaign(c.campaignId)).state === "rejected");
    assert.equal((await recipients(c.campaignId)).length, 0);
  });

  test("a Marketer who recorded a recipient's consent cannot approve the campaign; an Owner can", async () => {
    const s = await seed(2, { recordedBy: marketer2.user.id });
    const c = await create(s.segmentId);
    const r = await decide(c.ticket.approvalId, "approve", marketer2);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "approval.own_consent");
    await approve(c.ticket.approvalId, owner);
  });
});

describe("what a campaign may be", () => {
  let segmentId: string;
  before(async () => {
    segmentId = (await seed(3)).segmentId;
  });
  const tryCreate = (body: Record<string, unknown>, as: Session = marketer) => A.post("/campaigns", { name: "Test", segmentId, channel: "email", body: "Hello", ...body }, as);

  test("only the kernel's blanks, one-line subjects, email-only tracking; Staff cannot make one", async () => {
    for (const [body, status, why] of [
      [{ body: "Hi {{ values.offer }}" }, 400, /cannot be used in a campaign/],
      [{ body: "Hi {{ contact.fields.shade }}" }, 400, /cannot be used in a campaign/],
      [{ body: "Hi {{ contact.firstName" }, 400, /not used/],
      [{ channel: "sms", subject: "Hi" }, 400, /no subject/],
      [{ channel: "sms", openTracking: true }, 400, /email only/],
      [{ subject: "two\nlines" }, 400, /one line/],
      [{ extra: 1 }, 400, /Unknown field/],
      [{ segmentId: "nope" }, 404, /No such segment/],
    ] as const) {
      const r = await tryCreate(body as Record<string, unknown>);
      assert.equal(r.status, status, JSON.stringify(r.body));
      assert.match(r.body.error.message, why);
    }
    assert.equal((await tryCreate({}, staff)).status, 403);
  });

  test("more recipients than the Owner allows in one campaign: refused with the limit's words", async () => {
    assert.equal((await A.post("/settings/sending", { campaignRecipients: 2 }, owner)).status, 200);
    try {
      const r = await tryCreate({});
      assert.equal(r.status, 422);
      assert.equal(r.body.error.code, "campaign.too-many");
      assert.match(r.body.error.message, /3 recipients, more than the 2 an Owner allows/);
    } finally {
      await A.post("/settings/sending", { campaignRecipients: 2000 }, owner);
    }
  });

  test("open tracking is stored and shown on the card, off by default", async () => {
    const r = await tryCreate({ openTracking: true });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const p = (await card(r.body.ticket.approvalId)).payload;
    assert.deepEqual(p.openTracking, { on: true, active: false });
    const list = (await A.get("/campaigns", marketer)).body.campaigns as any[];
    assert.equal(list.find((x) => x.campaignId === r.body.campaignId).openTracking.on, true);
    assert.equal((await A.get("/campaigns", staff)).status, 403);
  });

  test("over MCP: an Owner approves a campaign their own token asked for (issue #213)", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "campaigns" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const r = (await client.callTool({ name: "request_campaign", arguments: { name: "Over MCP", segmentId, channel: "email", body: "Hello {{ contact.firstName }}" } })) as { isError?: boolean; content: { text: string }[] };
      assert.ok(!r.isError, r.content[0].text);
      const out = JSON.parse(r.content[0].text);
      assert.equal(out.recipients, 3);
      const seen = JSON.parse(((await client.callTool({ name: "get_approval", arguments: { approvalId: out.approvalId } })) as { content: { text: string }[] }).content[0].text);
      assert.equal(seen.approval.youAskedForIt, true);
      await approve(out.approvalId, owner);
      const listed = (await client.callTool({ name: "list_campaigns", arguments: {} })) as { content: { text: string }[] };
      assert.ok(listed.content[0].text.includes(out.campaignId));
    } finally {
      await client.close();
    }
  });

  test("the Marketer who made a campaign in the app approves it (issue #213); Staff cannot", async () => {
    const mine = await create(segmentId, marketer, { name: "Own campaign" });
    const shown = await payloadDigest((await card(mine.ticket.approvalId)).payload);
    assert.equal((await A.post(`/approvals/${mine.ticket.approvalId}/decision`, { decision: "approve", shownDigest: shown }, staff)).status, 404);
    await approve(mine.ticket.approvalId, marketer);
    assert.equal((await campaign(mine.campaignId)).state, "sending");
  });

  test("the Campaigns screen: make one, see it waiting, open its recipients", async () => {
    const shell = new Shell(shellClient(marketer), () => {}, FORMAT);
    const page = await shell.render(parseHash("#/campaigns"));
    assert.ok(byId(page, "campaign-form"));
    assert.equal(textContent(await new Shell(shellClient(staff), () => {}, FORMAT).render(parseHash("#/campaigns"))).includes("Only an Owner or a Marketer"), true);
    const r = await A.post("/campaigns", { name: "Screen test", segmentId, channel: "email", body: "Hello" }, marketer);
    const one = await shell.render(parseHash(`#/campaigns/${r.body.campaignId}`));
    assert.match(textContent(byId(one, "campaign-progress")), /Waiting for sign-off/);
    assert.equal(findAll(byId(one, "campaign-recipients"), (e) => e.tag === "tr").length, 4, "a header and three recipients");
  });
});
