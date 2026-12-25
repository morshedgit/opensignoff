// The catalog plugin transactional-email (docs/catalog.md, issue #407): the
// bundle validates, previews in the sandbox and installs from the catalog.
// Then, as the issue's "done when": a triggered email written with a
// per-contact field and approved once sends each tagged contact their own
// email; a contact without marketing consent still gets it; a hard-bounced
// address does not; the per-person limit applies. Also: once per person
// however often the trigger fires, a contact without the detail is held, an
// email to a list, and the refusals. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { fixedStyles } from "../../../contract/v0/theme.ts";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";
import { bundle } from "../../../scripts/kit.ts";

let t: CatalogTestKernel;
const ids: Record<string, string> = {};
const n = process.pid % 1000;
const ORIGIN = "https://example.com";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TAG = `booked-${n}`;
const LINK = (who: string) => `https://example.com/booking/${who}-${n}`;

async function save(kind: string, name: string, data: Record<string, unknown>): Promise<string> {
  const r = await t.A.post(`/store/${kind}`, { name, data }, t.owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.thing?.id ?? r.body.id;
  assert.equal(typeof id, "string", JSON.stringify(r.body));
  return id;
}
function refused(r: { status: number; body: any }, words: RegExp) {
  assert.equal(r.status, 500, JSON.stringify(r.body));
  assert.equal(r.body.error.code, "action.failed");
  assert.match(r.body.error.message, words);
}
// The emails the test channel was given for one address, as the kernel sent
// them: message (subject), text and html with the footer, and purpose.
async function mailTo(email: string): Promise<any[]> {
  return (await t.sent()).filter((m) => m.to === email);
}
async function people(item: string): Promise<{ email: string; result: string; why: string }[]> {
  return (await t.act("messagePeople", { id: item })).rows;
}
async function rowFor(item: string, email: string, result: string) {
  return t.until(`${email} ${result} on ${item}`, async () => (await people(item)).find((r) => r.email === email && r.result === result));
}
// A contact with no marketing consent, its personal link set through the
// plugin's contact action, then (optionally) tagged.
async function person(key: string, o: { link?: boolean; tag?: boolean } = {}) {
  const email = `${key}${n}@example.com`;
  ids[key] = await t.saveContact({ name: `${key[0].toUpperCase()}${key.slice(1)} Example`, email });
  if (o.link !== false) await t.act("setDetails", { contactId: ids[key], link: LINK(key), code: `C-${key}` }, t.owner);
  if (o.tag) await t.saveContact({ email, tags: [TAG] });
  return email;
}
async function approveItem(action: string, item: string) {
  const r = await t.act(action, { id: item }, t.owner);
  assert.equal(typeof r.approvalId, "string", JSON.stringify(r));
  const d = await t.decide(r.approvalId, "approve");
  assert.equal(d.status, 200, JSON.stringify(d.body));
  return r.approvalId as string;
}

before(async () => {
  t = await catalogTestKernel("transactional-email", { vars: { PUBLIC_ORIGIN: ORIGIN } });
  await t.installFromCatalog();
});

after(async () => {
  await t?.stop();
});

describe("transactional-email: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("holds no fixed colour or font, so the install card shows no theme warning", () => {
    assert.deepEqual(fixedStyles(t.bundle["worker.ts"]), { colors: 0, fonts: 0 });
  });
  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "transactional-email");
    // Issue #467: nothing to configure, so no pages; what the kinds show is
    // in the components list, shown only under the kinds' menu entries.
    assert.deepEqual(p.ui, []);
    assert.deepEqual(p.components?.map((x) => x.id), ["stat-sent", "stat-held", "samples", "approval-samples"]);
  });

  // Issue #419, from #416: the preview's emit checks `data` as a real emit
  // does. The plugin itself emits nothing, so a made-up emitter is previewed.
  test("a preview's emit checks the values an event carries, and records the good one", async () => {
    const name = `emitter${n}`;
    const type = `${name}.visit`;
    const b = bundle({
      name,
      scopes: ["events.emit"],
      events: { emits: [{ type, description: "A visit.", payloadSchema: { type: "object", properties: { contactId: { type: "string" } }, required: ["contactId"] }, readScopes: ["crm.contacts.read"], contact: "contactId", data: { link: "url", code: "text", amount: "number" } }] },
    });
    assert.deepEqual(validateBundle(b).errors, []);
    const c = await t.mcp();
    const pv = await t.tool(c, "preview_plugin", { bundle: b });
    assert.equal(pv.isError, false, JSON.stringify(pv.value));
    const emit = async (payload: Record<string, unknown>) =>
      (await t.tool(c, "preview_call_action", { previewId: pv.value.previewId, action: "call", input: { o: { binding: "EVENTS", method: "emit", args: [type, payload] } } })).value.result.value as { ok: boolean; error?: string };
    const good = await emit({ contactId: "c1", data: { link: "https://example.com/a", code: "A-1", amount: 3 } });
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.equal((await emit({ contactId: "c1" })).ok, true, "a payload without data");
    for (const data of [{ link: "javascript:alert(1)" }, { link: "ftp://example.com/a" }, { code: 5 }, { amount: "3" }, { other: "x" }]) {
      const bad = await emit({ contactId: "c1", data });
      assert.equal(bad.ok, false, JSON.stringify(data));
      assert.ok(bad.error, JSON.stringify(data));
    }
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    assert.equal(r.body.plugins.find((x: { name: string }) => x.name === "transactional-email").state, "catalog");
  });

  // Issue #455: the sent and held counts show above both kinds' lists.
  test("its sent and held counts are both kinds' stats, under their menu entries", async () => {
    const kinds = (await t.A.get("/kinds", t.owner)).body.kinds as { name: string; stats?: string[] }[];
    for (const name of ["transactional-email.message", "transactional-email.listMessage"]) assert.deepEqual(kinds.find((x) => x.name === name)?.stats, ["stat-sent", "stat-held"], name);
    const s = await t.act<{ sent: number; held: number }>("stats", {});
    assert.equal(typeof s.sent, "number");
    assert.equal(typeof s.held, "number");
  });
});

describe("transactional-email: refusals", () => {
  test("a personal link that is not a web address is refused, and Staff may not set details", async () => {
    const c = await t.saveContact({ email: `refuse${n}@example.com` });
    refused(await t.tryAct("setDetails", { contactId: c, link: "javascript:alert(1)" }, t.owner), /must be a web address starting with https:\/\//);
    assert.equal((await t.tryAct("setDetails", { contactId: c, link: LINK("refuse") })).status, 403);
  });

  test("a message with a merge field nobody has is refused at the ask", async () => {
    const item = await save("transactional-email.message", "Typo", { trigger: { event: "crm.contact.tagged", filter: TAG }, subject: "Hi", text: "Your coupon: {{coupon}}" });
    refused(await t.tryAct("askMessage", { id: item }, t.owner), /\{\{coupon\}\} is not a merge field/);
  });
});

describe("transactional-email: a triggered email, each person their own link", () => {
  before(async () => {
    await person("ann");
    ids.item = await save("transactional-email.message", "Booking link", {
      trigger: { event: "crm.contact.tagged", filter: TAG },
      subject: "Your booking, {{first_name|there}}",
      text: "Hi {{first_name|there}},\n\nHere is your booking: {{link}}\nYour code is {{code}}.",
    });
    ids.approval = await approveItem("askMessage", ids.item);
  });

  test("the card says transactional, and its samples show a real person's own link", async () => {
    const card = (await t.A.get(`/approvals/${ids.approval}`, t.owner)).body.approval;
    assert.equal(card.payload.purpose, "transactional");
    const res = await fetch(new URL(`/api/approvals/${ids.approval}/samples`, t.k.url), { headers: { cookie: t.owner.cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Transactional email/);
    assert.match(html, /without checking marketing consent, so it must not carry promotions/);
    assert.ok(html.includes(LINK("ann")), "Ann's own link in the samples");
    // No design kit reaches an approval, so it brings its own styles.
    assert.match(html, /<style>[^<]*\.kit-note\.bad\{background/);
    assert.doesNotMatch(html, /kit-status|#plain/);
  });

  test("tagging a contact with no marketing consent sends them their own email", async () => {
    const ann = `ann${n}@example.com`;
    await t.saveContact({ email: ann, tags: [TAG] });
    const bob = await person("bob", { tag: true });
    const [a] = await t.until("Ann's email", async () => { const m = await mailTo(ann); return m.length ? m : null; });
    const [b] = await t.until("Bob's email", async () => { const m = await mailTo(bob); return m.length ? m : null; });
    assert.equal(a.message.subject, "Your booking, Ann");
    assert.equal(a.purpose, "transactional");
    assert.ok(a.text.includes(LINK("ann")) && a.text.includes("C-ann"), a.text);
    assert.ok(!a.text.includes(LINK("bob")), "Ann does not get Bob's link");
    assert.ok(b.text.includes(LINK("bob")), b.text);
    assert.ok(a.html.includes(`href="${LINK("ann")}"`), "the link is a link in the HTML made from the text");
    await rowFor(ids.item, ann, "Sent");
  });

  // Issue #416, the owner's decision: once per triggering event, not once per person.
  test("a person gets it each time the trigger fires, and the same event delivered twice sends one", async () => {
    const ann = `ann${n}@example.com`;
    const c = await t.mcp();
    const off = await t.tool(c, "save_contact", { email: ann, removeTags: [TAG] });
    assert.equal(off.isError, false, JSON.stringify(off.value));
    await t.saveContact({ email: ann, tags: [TAG] });
    await t.until("Ann's second email", async () => (await mailTo(ann)).length === 2);
    const again = await t.k.post("/test/events/redeliver", { type: "crm.contact.tagged", contactId: ids.ann, plugin: "transactional-email" });
    assert.equal(again.body.delivered, true, JSON.stringify(again.body));
    // A later positive, so the negative cannot pass only because delivery lagged.
    const carl = await person("carl", { tag: true });
    await t.until("Carl's email", async () => (await mailTo(carl)).length === 1);
    assert.equal((await mailTo(ann)).length, 2, "the event delivered again sends nothing more");
    assert.equal((await people(ids.item)).find((r) => r.email === ann)?.result, "Sent", "the row keeps the last send");
  });

  // Issue #419: two deliveries of one event run side by side; a later
  // "sending" must not cover the "sent" the other wrote (display only).
  test("the same event delivered several times at once leaves the row on its outcome, never on sending", async () => {
    const dee = await person("dee", { tag: true });
    await t.until("Dee's email", async () => (await mailTo(dee)).length === 1);
    await rowFor(ids.item, dee, "Sent");
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => t.k.post("/test/events/redeliver", { type: "crm.contact.tagged", contactId: ids.dee, plugin: "transactional-email" })));
    for (const r of all) assert.equal(r.body.delivered, true, JSON.stringify(r.body));
    const eli = await person("eli", { tag: true });
    await t.until("Eli's email", async () => (await mailTo(eli)).length === 1);
    assert.equal((await mailTo(dee)).length, 1, "nothing more is sent");
    assert.deepEqual((await people(ids.item)).filter((r) => r.email === dee).map((r) => r.result), ["Sent"]);
  });

  test("an event the item's filter does not take leaves no row, even for a contact missing the link", async () => {
    const other = `other${n}@example.com`;
    await t.saveContact({ email: other, tags: [`other-${n}`] });
    const jo = await person("jo", { tag: true });
    await t.until("Jo's email", async () => (await mailTo(jo)).length === 1);
    assert.equal((await people(ids.item)).filter((r) => r.email === other).length, 0);
  });

  test("a contact without the personal link is held, not sent a blank", async () => {
    const erin = await person("erin", { link: false, tag: true });
    const row = await rowFor(ids.item, erin, "Held");
    assert.match(row.why, /needs \{\{link\}\}, \{\{code\}\}, which this person does not have/);
    const fred = await person("fred", { tag: true });
    await t.until("Fred's email", async () => (await mailTo(fred)).length === 1);
    assert.deepEqual(await mailTo(erin), []);
  });

  test("a hard-bounced address does not get it", async () => {
    const dana = `dana${n}@example.com`;
    assert.equal((await t.k.post("/test/suppressions/add", { channel: "email", address: dana, reason: "hard_bounce" })).status, 200);
    await person("dana", { tag: true });
    const row = await rowFor(ids.item, dana, "Skipped");
    assert.match(row.why, /bounced permanently/, "the kernel's reason is kept");
    const gail = await person("gail", { tag: true });
    await t.until("Gail's email", async () => (await mailTo(gail)).length === 1);
    assert.deepEqual(await mailTo(dana), []);
  });
});

describe("transactional-email: an email to a list", () => {
  test("Send now mails each approved person their own email, once", async () => {
    const hana = await person("hana");
    const item = await save("transactional-email.listMessage", "Your code", { audience: [ids.hana], subject: "Your code", text: "Your code is {{code}}. Details: {{details|none yet}}." });
    refused(await t.tryAct("sendList", { id: item }, t.owner), /not approved yet/);
    const approvalId = await approveItem("askList", item);
    const r = await t.act("sendList", { id: item }, t.owner);
    assert.match(r.message, /^1 sent\./);
    const [m] = await t.until("Hana's email", async () => { const x = await mailTo(hana); return x.length ? x : null; });
    assert.ok(m.text.includes("Your code is C-hana. Details: none yet."), m.text);
    assert.equal(m.purpose, "transactional");
    assert.match((await t.act("sendList", { id: item }, t.owner)).message, /Everyone it was approved for has it/);
    const res = await fetch(new URL(`/api/approvals/${approvalId}/samples`, t.k.url), { headers: { cookie: t.owner.cookie } });
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes("Your code is C-hana."), "the list's samples show Hana's own code");
  });
});

describe("transactional-email: an email to a list the kernel queued, then ended", () => {
  // Review of #411: for a list, the kernel's unsent list decides, not the plugin's row.
  test("a send queued at the daily limit that the kernel later fails goes out on the next Send now", async () => {
    const lee = await person("lee");
    const item = await save("transactional-email.listMessage", "Your code again", { audience: [ids.lee], subject: "Your code", text: "Your code is {{code}}." });
    const approvalId = await approveItem("askList", item);
    assert.equal((await t.A.post("/settings/sending", { dailyMessages: 1 }, t.owner)).status, 200);
    try {
      assert.match((await t.act("sendList", { id: item }, t.owner)).message, /1 waiting for tomorrow's daily limit/);
      await rowFor(item, lee, "Waiting");
      // Due now, with room, but the channel fails: the kernel ends it as failed.
      assert.equal((await t.A.post("/settings/sending", { dailyMessages: 1000 }, t.owner)).status, 200);
      await t.k.post("/test/fake-core/channel-fails", { on: true });
      await t.k.post(`/test/sends/${approvalId}/due`, {});
      await t.k.post("/test/sends/run", {});
      const kernel = (await t.k.get(`/test/sends/${approvalId}`)).body.sends as { status: string }[];
      assert.deepEqual(kernel.map((x) => x.status), ["failed"]);
    } finally {
      await t.k.post("/test/fake-core/channel-fails", { on: false });
      assert.equal((await t.A.post("/settings/sending", { dailyMessages: 1000 }, t.owner)).status, 200);
    }
    assert.deepEqual(await mailTo(lee), []);
    assert.match((await t.act("sendList", { id: item }, t.owner)).message, /^1 sent\./);
    const [m] = await t.until("Lee's email", async () => { const x = await mailTo(lee); return x.length ? x : null; });
    assert.ok(m.text.includes("Your code is C-lee."), m.text);
    await rowFor(item, lee, "Sent");
  });
});

// Issue #412: a triggered send the kernel queued at the daily limit and
// later cancelled is read back (GATE.sendStatus) as not delivered, and a
// later trigger sends it. Before 1.6 the row stayed "Waiting" for ever.
describe("transactional-email: a triggered email the kernel queued, then cancelled", () => {
  test("People shows it cancelled with the kernel's reason, the held count takes it, and a later trigger sends it", async () => {
    const QTAG = `queued-${n}`;
    const kit = await person("kit");
    const item = await save("transactional-email.message", "Queued link", { trigger: { event: "crm.contact.tagged", filter: QTAG }, subject: "Your link", text: "Your link: {{link}}" });
    const approvalId = await approveItem("askMessage", item);
    // One email goes first, so today's count is at least one whichever tests ran before.
    const kip = await person("kip", { link: true });
    await t.saveContact({ email: kip, tags: [QTAG] });
    await t.until("Kip's email", async () => (await mailTo(kip)).length === 1);
    const sentToday = (await t.A.get("/settings/sending", t.owner)).body.sentToday as number;
    assert.equal((await t.A.post("/settings/sending", { dailyMessages: sentToday }, t.owner)).status, 200);
    try {
      await t.saveContact({ email: kit, tags: [QTAG] });
      await rowFor(item, kit, "Waiting");
    } finally {
      assert.equal((await t.A.post("/settings/sending", { dailyMessages: 1000 }, t.owner)).status, 200);
    }
    const heldBefore = (await t.act<{ sent: number; held: number }>("stats", {})).held;
    // Withdrawing the approval cancels the queued email in the kernel.
    assert.equal((await t.A.post(`/approvals/${approvalId}/withdraw`, {}, t.owner)).status, 200);
    assert.deepEqual(((await t.k.get(`/test/sends/${approvalId}`)).body.sends as { status: string; contact_id: string }[]).filter((x) => x.contact_id === ids.kit).map((x) => x.status), ["cancelled"]);
    const row = (await people(item)).find((r) => r.email === kit);
    assert.equal(row?.result, "Cancelled", "the plugin reads how its queued send ended");
    assert.ok(row!.why.length > 0, "with the kernel's reason");
    assert.equal((await t.act<{ sent: number; held: number }>("stats", {})).held, heldBefore + 1, "counted as not sent");
    assert.deepEqual(await mailTo(kit), []);
    // Approved again, the next time the trigger fires for Kit the email goes.
    await approveItem("askMessage", item);
    const c = await t.mcp();
    const off = await t.tool(c, "save_contact", { email: kit, removeTags: [QTAG] });
    assert.equal(off.isError, false, JSON.stringify(off.value));
    await t.saveContact({ email: kit, tags: [QTAG] });
    const [m] = await t.until("Kit's email", async () => { const x = await mailTo(kit); return x.length ? x : null; });
    assert.ok(m.text.includes(LINK("kit")), m.text);
    await rowFor(item, kit, "Sent");
  });
});

describe("transactional-email: a form sent on a page", () => {
  test("a post on the trigger's page sends the person their email; a post on another page does not", async () => {
    const PAGE = `/sign-up-${n}`;
    const OTHER = `/other-${n}`;
    // Another plugin publishes the pages, as a pages plugin would.
    const inst = await t.k.post("/test/plugins/install", { bundle: bundle({ name: "pages-p", scopes: ["gate.publish"] }) });
    assert.equal(inst.status, 202, JSON.stringify(inst.body));
    assert.equal((await t.decide(inst.body.ticket.approvalId, "approve")).status, 200);
    for (const path of [PAGE, OTHER]) {
      const html = `<form method="post" action="/_os/f${path}"><input name="email" type="email"><input name="topic"><button>Send</button></form>`;
      const r = await t.k.post("/test/plugins/pages-p/actions/call", { input: { o: { binding: "GATE", method: "publish", args: [{ path, title: "Sign up", html }] } } });
      assert.equal(r.body.result?.ok, true, JSON.stringify(r.body));
      assert.equal((await t.decide(r.body.result.value.approvalId, "approve")).status, 200);
    }
    const item = await save("transactional-email.message", "Thanks for signing up", { trigger: { event: "form.sent", filter: PAGE }, subject: "We got your form", text: "Thanks {{first_name|there}}, we got your form about {{event.topic}}." });
    await approveItem("askMessage", item);
    const pub = async (path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
      const r = (await t.k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {}, body: o.body })).body;
      return { status: r.status as number, text: atob(r.body as string) };
    };
    const tokens: Record<string, string> = {};
    for (const path of [PAGE, OTHER]) {
      const page = await pub(path);
      assert.equal(page.status, 200);
      tokens[path] = /name="_os_t" value="([^"]+)"/.exec(page.text)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    }
    await sleep(3100);
    const post = (path: string, email: string) =>
      pub(`/_os/f${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ _os_t: tokens[path], email, topic: "https://example.net/not-a-link" }).toString() });
    const other = `form-other${n}@example.com`;
    const signer = `form-sign${n}@example.com`;
    assert.ok([200, 303].includes((await post(OTHER, other)).status));
    assert.ok([200, 303].includes((await post(PAGE, signer)).status));
    const [m] = await t.until("the signer's email", async () => { const x = await mailTo(signer); return x.length ? x : null; });
    assert.equal(m.message.subject, "We got your form");
    assert.equal(m.purpose, "transactional");
    // Issue #416: the answer is the event's value, as text: in the email, never a link.
    assert.ok(m.text.includes("we got your form about https://example.net/not-a-link."), m.text);
    assert.ok(m.html.includes("https://example.net/not-a-link") && !m.html.includes('href="https://example.net'), m.html);
    assert.deepEqual(await mailTo(other), []);
    assert.equal((await people(item)).filter((r) => r.email === other).length, 0);
  });
});

describe("transactional-email: the per-person daily limit", () => {
  test("applies to transactional email: over it, the email is skipped and logged", async () => {
    // A second triggered email on the same tag: one tag sends both, so one person gets two.
    const second = await save("transactional-email.message", "Booking code", { trigger: { event: "crm.contact.tagged", filter: TAG }, subject: "Your code", text: "Your code is {{code}}." });
    await approveItem("askMessage", second);
    assert.equal((await t.A.post("/settings/sending", { perPersonDaily: 1 }, t.owner)).status, 200);
    try {
      const ivy = await person("ivy", { tag: true });
      const skipped = await t.until("one of Ivy's two emails skipped", async () => {
        const rows = [...(await people(ids.item)), ...(await people(second))].filter((r) => r.email === ivy);
        return rows.length === 2 && rows.some((r) => r.result === "Sent") ? rows.find((r) => r.result === "Skipped") : null;
      });
      assert.match(skipped.why, /already sent 1 email/i);
      assert.equal((await mailTo(ivy)).length, 1);
      assert.ok((await t.log()).some((l) => l.kind === "send.ceiling"), "the plugin's log says so");
    } finally {
      assert.equal((await t.A.post("/settings/sending", { perPersonDaily: 20 }, t.owner)).status, 200);
    }
  });
});

// Issue #416: a website hook passes a link on with its event, and the
// triggered email sends that person their own link.
describe("transactional-email: values from the event, through a website hook", () => {
  const HOOK = `Link ready ${n}`;
  let key = "";
  let item = "";
  const hookCall = async (body: Record<string, unknown>) => {
    const r = (await t.k.post("/test/public-loopback", { path: "/_os/h/site-hooks/link-ready", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "cf-connecting-ip": "198.51.100.7" }, body: JSON.stringify(body) })).body;
    const text = Buffer.from(r.body, "base64").toString("utf8");
    return { status: r.status as number, json: JSON.parse(text) };
  };
  const contactsWith = async (email: string) => ((await t.A.get(`/contacts?text=${encodeURIComponent(email)}`, t.owner)).body.contacts as { email: string }[]).filter((c) => c.email === email);

  before(async () => {
    const r = await t.A.post("/catalog/site-hooks/request", {}, t.owner);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal((await t.decide(r.body.ticket.approvalId, "approve")).status, 200);
    const k = await t.A.post("/plugins/site-hooks/inbound/keys", { label: "Website" }, t.owner);
    assert.equal(k.status, 201, JSON.stringify(k.body));
    key = k.body.secret;
    const h = await t.A.post("/store/site-hooks.hook", { name: HOOK, data: { status: "Live", slug: "link-ready", access: "With a key, from your site's server", linkField: "download_url", codeField: "order", detailsField: "when" } }, t.owner);
    assert.equal(h.status, 201, JSON.stringify(h.body));
    item = await save("transactional-email.message", "Your download", {
      trigger: { event: "site-hooks.received", filter: { hook: HOOK } },
      subject: "Your download, {{first_name|there}}",
      text: "Hi {{first_name|there}},\n\nYour download: {{event.link}}\nCode: {{event.code|no code}}",
      html: '<p>Hi {{first_name|there}}, <a href="{{event.link}}">your download</a>. Code: {{event.code|none}}</p>',
    });
  });

  test("a name the event does not carry, or text as a link's address, is refused at the ask", async () => {
    const typo = await save("transactional-email.message", "Typo", { trigger: { event: "site-hooks.received", filter: { hook: HOOK } }, subject: "Hi", text: "Your coupon: {{event.coupon}}" });
    refused(await t.tryAct("askMessage", { id: typo }, t.owner), /\{\{event\.coupon\}\} is not a value the event site-hooks\.received carries\. It carries \{\{event\.link\}\} \(a web address\)/);
    const textLink = await save("transactional-email.message", "Text link", { trigger: { event: "site-hooks.received", filter: { hook: HOOK } }, subject: "Hi", text: "Code {{event.code}}", html: '<a href="{{event.code}}">open</a>' });
    refused(await t.tryAct("askMessage", { id: textLink }, t.owner), /\{\{event\.code\}\} is text, so it cannot be a link's or an image's address/);
    // Review of #418: text may not choose a link's host, nor sit elsewhere in a tag.
    const hostOf = await save("transactional-email.message", "Text host", { trigger: { event: "site-hooks.received", filter: { hook: HOOK } }, subject: "Hi", text: "Code {{event.code}}", html: '<a href="https://{{event.code}}/x">open</a>' });
    refused(await t.tryAct("askMessage", { id: hostOf }, t.owner), /\{\{event\.code\}\} is text, so it cannot be a link's or an image's address, or choose its host/);
    for (const html of ['<a href=https://example.com/?q={{event.code}}>open</a>', '<p style="background:url({{event.link}})">x</p>', '<img srcset="{{event.link}} 2x">', '<meta http-equiv="refresh" content="0;url={{event.link}}">', "<style>p{background:url({{event.link}})}</style>"]) {
      const inTag = await save("transactional-email.message", "In a tag", { trigger: { event: "site-hooks.received", filter: { hook: HOOK } }, subject: "Hi", text: "Hello", html });
      refused(await t.tryAct("askMessage", { id: inTag }, t.owner), /is inside an HTML tag other than a quoted href or src/);
    }
    const tagged = await save("transactional-email.message", "Tag value", { trigger: { event: "crm.contact.tagged", filter: TAG }, subject: "Hi", text: "{{event.link}}" });
    refused(await t.tryAct("askMessage", { id: tagged }, t.owner), /the event crm\.contact\.tagged carries no values/);
    const list = await save("transactional-email.listMessage", "List value", { audience: [ids.ann], subject: "Hi", text: "{{event.link}}" });
    refused(await t.tryAct("askList", { id: list }, t.owner), /\{\{event\.link\}\} is not a merge field/);
  });

  test("negative: the one checker's refusals reach the ask (issue #463)", async () => {
    const trigger = { event: "site-hooks.received", filter: { hook: HOOK } };
    const ask = async (name: string, e: Record<string, string>, words: RegExp) => {
      const id = await save("transactional-email.message", name, { trigger, subject: "Hi", text: "Hello", ...e });
      refused(await t.tryAct("askMessage", { id }, t.owner), words);
    };
    await ask("Url in subject", { subject: "Open {{event.link}}" }, /\{\{event\.link\}\} is a web address, so it cannot go in the subject/);
    await ask("Url as text", { html: "<p>Open {{event.link}}</p>" }, /\{\{event\.link\}\} is a web address; in the html it may stand only as the whole quoted href/);
    await ask("Svg", { html: '<svg><a href="{{event.link}}">x</a></svg>' }, /svg/i);
    await ask("Unclosed", { html: '<p>{{event.code}}</p><a href="https://example.com/x" title="x' }, /tag|close/i);
    await ask("Visitor subject", { subject: "Code {{event.code}}" }, /\{\{event\.code\}\} cannot go in the subject: whoever caused the site-hooks\.received event/);
    for (const href of ["https://\\/{{event.code}}", "https://&sol;/{{event.code}}", "https://&Tab;/{{event.code}}", "javascript://x/{{event.code}}"]) {
      await ask(`Prefix ${href}`, { html: `<a href="${href}">open</a>` }, /\{\{event\.code\}\} is text, so it cannot be a link's or an image's address/);
    }
  });

  test("the card lists the event values the message uses", async () => {
    const approvalId = await approveItem("askMessage", item);
    const res = await fetch(new URL(`/api/approvals/${approvalId}/samples`, t.k.url), { headers: { cookie: t.owner.cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Uses values from the event that sends it: \{\{event\.link\}\}/);
  });

  test("a site calls the hook with an email and a link: that person gets their own link", async () => {
    const pat = `pat${n}@example.com`;
    const link = `https://example.com/files/pat-${n}?sig=a1&b=2`;
    const r = await hookCall({ email: pat, name: "Pat Example", download_url: link });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const [m] = await t.until("Pat's email", async () => { const x = await mailTo(pat); return x.length ? x : null; });
    assert.equal(m.message.subject, "Your download, Pat");
    assert.ok(m.text.includes(`Your download: ${link}`), m.text);
    assert.ok(m.text.includes("Code: no code"), m.text);
    assert.ok(m.html.includes(`href="${link.replace(/&/g, "&amp;")}"`), m.html);
    await rowFor(item, pat, "Sent");
  });

  test("negative: a link that is not a web address is refused, and nobody is saved", async () => {
    const quinn = `quinn${n}@example.com`;
    const r = await hookCall({ email: quinn, download_url: "javascript:alert(1)" });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.equal(r.json.error, "invalid_link");
    assert.deepEqual(await contactsWith(quinn), []);
  });

  test("negative: a call without the link holds the email for that person, and a later call with it sends it", async () => {
    const rae = `rae${n}@example.com`;
    assert.equal((await hookCall({ email: rae })).status, 200);
    const row = await rowFor(item, rae, "Held");
    assert.match(row.why, /needs \{\{event\.link\}\}, which the event did not carry/);
    assert.deepEqual(await mailTo(rae), []);
    const link = `https://example.com/files/rae-${n}`;
    assert.equal((await hookCall({ email: rae, download_url: link })).status, 200);
    const [m] = await t.until("Rae's email", async () => { const x = await mailTo(rae); return x.length ? x : null; });
    assert.ok(m.text.includes(link), m.text);
  });

  test("a second call with a new link sends that person a second email; the same call delivered twice sends one", async () => {
    const vic = `vic${n}@example.com`;
    const first = `https://example.com/files/vic-1-${n}`;
    const second = `https://example.com/files/vic-2-${n}`;
    const r = await hookCall({ email: vic, download_url: first });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    await t.until("Vic's first email", async () => (await mailTo(vic)).length === 1);
    assert.equal((await hookCall({ email: vic, download_url: second })).status, 200);
    const mails = await t.until("Vic's second email", async () => { const x = await mailTo(vic); return x.length === 2 ? x : null; });
    assert.ok(mails.some((m) => m.text.includes(first)) && mails.some((m) => m.text.includes(second)), JSON.stringify(mails.map((m) => m.text)));
    const again = await t.k.post("/test/events/redeliver", { type: "site-hooks.received", contactId: r.json.contactId, plugin: "transactional-email" });
    assert.equal(again.body.delivered, true, JSON.stringify(again.body));
    // A later positive, so the negative cannot pass only because delivery lagged.
    const wes = `wes${n}@example.com`;
    assert.equal((await hookCall({ email: wes, download_url: `https://example.com/files/wes-${n}` })).status, 200);
    await t.until("Wes's email", async () => (await mailTo(wes)).length === 1);
    assert.equal((await mailTo(vic)).length, 2, "the call delivered again sends nothing more");
  });

  // The owner's path: the site's own Worker calls the hook through the Hooks binding.
  test("through the Hooks binding, the person gets their own link; a text value after a link never joins its address", async () => {
    const pages = await save("transactional-email.message", "Your pages", {
      trigger: { event: "site-hooks.received", filter: { hook: HOOK } },
      subject: "Your pages",
      text: "Your page: https://{{event.code}} and https://example.com/p/{{event.code}}",
    });
    await approveItem("askMessage", pages);
    const sam = `sam${n}@example.com`;
    const link = `https://example.com/orders/${n}`;
    const r = await t.k.post("/test/inbound/site-worker", { plugin: "site-hooks", path: "/link-ready", body: { email: sam, name: "Sam Example", download_url: link, order: "example.net/login x" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 200, JSON.stringify(r.body));
    const mails = await t.until("Sam's two emails", async () => { const x = await mailTo(sam); return x.length === 2 ? x : null; });
    const own = mails.find((m) => m.message.subject === "Your download, Sam");
    assert.ok(own && own.text.includes(`Your download: ${link}`), JSON.stringify(mails.map((m) => m.text)));
    assert.ok(own.html.includes(`href="${link}"`), own.html);
    const p = mails.find((m) => m.message.subject === "Your pages");
    assert.ok(p.text.includes("Your page: https://example.net/login x and https://example.com/p/example.net/login x"), p.text);
    assert.ok(!p.html.includes('href="https://example.net'), p.html);
    assert.ok(p.html.includes('href="https://example.com/p/"') && !p.html.includes("href=\"https://example.com/p/example"), p.html);
  });

  test("negative: a subject too long with the event's values is held for that person; the event's other emails still go", async () => {
    const long = await save("transactional-email.message", "Long subject", { trigger: { event: "site-hooks.received", filter: { hook: HOOK } }, subject: "About {{event.details}}", text: "Details: {{event.details}}" });
    await approveItem("askMessage", long);
    const una = `una${n}@example.com`;
    const r = await hookCall({ email: una, download_url: `https://example.com/files/una-${n}`, order: "U-1", when: "x".repeat(300) });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const row = await rowFor(long, una, "Held");
    assert.match(row.why, /the subject is longer than 200 characters/);
    await t.until("Una's download email", async () => (await mailTo(una)).some((m) => m.message.subject === "Your download, there"));
  });
  test("last, as it fires on every later call of the hook: the event values are filled by the kernel's reading of the html, not the plugin's (issue #463)", async () => {
    const tricky = await save("transactional-email.message", "Tricky title", {
      trigger: { event: "site-hooks.received", filter: { hook: HOOK } },
      subject: "Your tricky page",
      text: "Page {{event.code|none}}",
      html: '<p><a title=">" href="https://example.com/p/{{event.code|none}}">page</a></p>',
    });
    await approveItem("askMessage", tricky);
    const kim = `lee${n}@example.com`;
    const r = await t.k.post("/test/inbound/site-worker", { plugin: "site-hooks", path: "/link-ready", body: { email: kim, name: "Lee Example", download_url: `https://example.com/d/${n}`, order: "a b/c" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const m = await t.until("Lee's tricky email", async () => (await mailTo(kim)).find((x) => x.message.subject === "Your tricky page") ?? null);
    assert.ok(m.html.includes('href="https://example.com/p/a%20b%2Fc"'), m.html);
  });
});

// Last: this item fires on every later personal-link change, so it would
// add emails to the people of the tests above.
describe("transactional-email: a personal link set triggers its email", () => {
  test("Set personal details fires crm.contact.field_changed, and the person gets their new link", async () => {
    const item = await save("transactional-email.message", "Your link is ready", { trigger: { event: "crm.contact.field_changed", filter: "transactional-email.link" }, subject: "Your link is ready", text: "Open it here: {{link}}" });
    await approveItem("askMessage", item);
    const kim = await person("kim");
    const [m] = await t.until("Kim's email", async () => { const x = await mailTo(kim); return x.length ? x : null; });
    assert.ok(m.text.includes(`Open it here: ${LINK("kim")}`), m.text);
  });
});
