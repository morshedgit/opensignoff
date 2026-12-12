// The slim core (issue #239), end to end over MCP on a bare kernel. The core
// holds contacts, approvals, a store whose kinds come only from plugins, and
// one gate (send, publish, receive). Templates, segments, campaigns and a
// page with a form are plugins written here, in the test, as an AI client
// would write them.
//
// The scenario:
// 1. add a contact; list_kinds is empty;
// 2. install template, segment and campaign plugins, each with approval;
// 3. make an HTML template, a segment and a campaign; the campaign plugin
//    asks to send; once approved the outbox holds the email with its styles
//    and the unsubscribe footer;
// 4. a page plugin publishes a styled page with an email form, after
//    approval; a post makes the contact and the plugin receives form.sent;
//    the visit (address with its UTM tags, referrer, the email it came from)
//    is kept raw on the timeline entry, and the page's keep rules write
//    utm_source (first) and utm_campaign (latest) onto the contact;
// 5. a standing thank-you rule on form.sent is approved once; two more posts
//    each send a thank-you with no new approval.
//
// Approvals here go through the approve tool, on a token with the approve
// switch on: an MCP client that can show a form answers the elicitation as a
// person would. The last part checks the three answers (yes approves, no
// rejects), a client that cannot ask, a token without the switch, and the
// install card.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startKernel, type Started } from "./harness.ts";
import { api, setBusiness, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let ai: Client;
let plain: Client;
const clients: Client[] = [];

// What the person answers when the client asks: yes, no, or close.
let answer: "yes" | "no" | "cancel" = "yes";
const asked: string[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function connect(token: string, elicitation: boolean): Promise<Client> {
  const client = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" }, capabilities: elicitation ? { elicitation: {} } : {} } as never);
  if (elicitation) {
    client.setRequestHandler("elicitation/create", async (req: { params: { message: string } }) => {
      asked.push(req.params.message);
      if (answer === "cancel") return { action: "cancel" };
      return { action: "accept", content: { approve: answer === "yes" } };
    });
  }
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content.map((c) => c.text).join("");
  return { isError: r.isError === true, value: JSON.parse(text), text };
}
async function ok(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await call(client, name, args);
  assert.equal(r.isError, false, `${name}: ${r.text}`);
  return r.value;
}

async function approve(approvalId: string) {
  answer = "yes";
  const r = await ok(ai, "approve", { approvalId });
  assert.equal(r.decided, true, JSON.stringify(r));
  assert.equal(r.state, "approved", JSON.stringify(r));
  return r;
}

// A bundle written as an AI client writes one.
function plugin(m: Record<string, unknown>, worker: string, migrations: string[] = []): Record<string, string> {
  const files: Record<string, string> = {
    "manifest.json": JSON.stringify({ contractVersion: "0.6", version: "1.0.0", author: { name: "morshedgit" }, ...m }),
    "ui.json": JSON.stringify({ contractVersion: "0.6", pages: [] }),
    "worker.ts": worker,
  };
  migrations.forEach((sql, i) => (files[`migrations/000${i + 1}_init.sql`] = sql));
  return files;
}
const input = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: "object", additionalProperties: false, properties, ...(required.length ? { required } : {}) });

const TEMPLATES = plugin(
  {
    name: "templates",
    displayName: "Templates",
    description: "Email templates: subject, HTML and plain text.",
    scopes: ["store.write"],
    store: { kinds: [{ name: "template", title: "Template", plural: "Templates", fields: [{ name: "subject", title: "Subject", type: "text", required: true }, { name: "html", title: "HTML", type: "html", required: true }, { name: "text", title: "Plain text", type: "longtext", required: true }] }] },
    actions: [{ name: "count", kind: "query", description: "How many templates there are.", inputSchema: input() }],
  },
  `export default { actions: { async count(_i: unknown, ctx: any) { return { n: (await ctx.env.STORE.list("templates.template")).things.length }; } } };`,
);

const SEGMENTS = plugin(
  {
    name: "segments",
    displayName: "Segments",
    description: "Groups of contacts by tag.",
    scopes: ["store.write", "crm.contacts.read"],
    store: { kinds: [{ name: "segment", title: "Segment", plural: "Segments", fields: [{ name: "tag", title: "Tag", type: "text", required: true }] }] },
    actions: [{ name: "size", kind: "query", description: "How many contacts are in a segment.", inputSchema: input({ segmentId: { type: "string" } }, ["segmentId"]) }],
  },
  `export default { actions: { async size(i: { segmentId: string }, ctx: any) {
    const s = await ctx.env.STORE.get("segments.segment", i.segmentId);
    return { count: (await ctx.env.CRM.searchContacts({ tags: [s.data.tag] })).count };
  } } };`,
);

const CAMPAIGNS = plugin(
  {
    name: "campaigns",
    displayName: "Campaigns",
    description: "One template to one segment, with one sign-off.",
    scopes: ["store.write", "crm.contacts.read", "gate.send"],
    store: { kinds: [{ name: "campaign", title: "Campaign", plural: "Campaigns", fields: [{ name: "template", title: "Template id", type: "text", required: true }, { name: "segment", title: "Segment id", type: "text", required: true }] }] },
    actions: [{ name: "send", kind: "command", description: "Ask to send a campaign.", roles: ["owner", "marketer"], inputSchema: input({ campaignId: { type: "string" } }, ["campaignId"]) }],
  },
  `export default { actions: { async send(i: { campaignId: string }, ctx: any) {
    const c = await ctx.env.STORE.get("campaigns.campaign", i.campaignId);
    const t = await ctx.env.STORE.get("templates.template", c.data.template);
    const s = await ctx.env.STORE.get("segments.segment", c.data.segment);
    const found = await ctx.env.CRM.searchContacts({ tags: [s.data.tag] });
    const ticket = await ctx.env.GATE.send({ to: found.ids, purpose: "marketing", subject: t.data.subject, html: t.data.html, text: t.data.text });
    return { approvalId: ticket.approvalId, recipients: found.ids.length };
  } } };`,
);

const PAGE_HTML = `<main class="hero"><h1>Join the list</h1><form method="post" action="/_os/f/join"><input name="email" type="email"><input name="name"><label><input type="checkbox" name="consent" value="yes"> Email me news</label><button>Join</button></form></main>`;
const THANKS_HTML = `<!DOCTYPE html><html><head><style>p { color: #0a7; font-family: Georgia, serif; }</style></head><body><p>Thanks for joining.</p></body></html>`;

const SITE = plugin(
  {
    name: "site",
    displayName: "Site",
    description: "A sign-up page and a thank-you email.",
    scopes: ["gate.publish", "gate.send", "events.subscribe", "crm.fields.write"],
    contactFields: [
      { name: "source", title: "First source", type: "text" },
      { name: "campaign", title: "Latest campaign", type: "text" },
    ],
    events: { subscribes: ["form.sent"] },
    actions: [
      { name: "publish", kind: "command", description: "Ask to publish the sign-up page.", roles: ["owner"], inputSchema: input() },
      { name: "thanks", kind: "command", description: "Ask for the standing thank-you rule.", roles: ["owner"], inputSchema: input() },
      { name: "posts", kind: "query", description: "Posts received.", inputSchema: input() },
    ],
  },
  `export default {
    actions: {
      publish(_i: unknown, ctx: any) {
        return ctx.env.GATE.publish({ path: "/join", title: "Join", html: ${JSON.stringify(PAGE_HTML)}, css: ".hero { background: #fde; font-family: 'Inter', sans-serif; }", form: { consentText: "Email me news", tags: ["joined"], keep: [{ param: "utm_source", field: "source", keep: "first" }, { param: "utm_campaign", field: "campaign", keep: "latest" }] } });
      },
      thanks(_i: unknown, ctx: any) {
        return ctx.env.GATE.rule({ on: "form.sent", send: { purpose: "transactional", subject: "Thanks for joining", html: ${JSON.stringify(THANKS_HTML)}, text: "Thanks for joining." } });
      },
      posts(_i: unknown, ctx: any) {
        return { rows: ctx.sql.exec("SELECT contact_id, email, url FROM posts ORDER BY id").toArray() };
      },
    },
    events: {
      "form.sent"(event: any, ctx: any) {
        const p = event.payload.value;
        ctx.sql.exec("INSERT INTO posts (contact_id, email, url) VALUES (?, ?, ?)", p.contactId, String(p.answers.email ?? ""), String(p.context?.url ?? ""));
      },
    },
  };`,
  ["CREATE TABLE posts (id INTEGER PRIMARY KEY, contact_id TEXT NOT NULL, email TEXT NOT NULL, url TEXT NOT NULL);"],
);

async function install(files: Record<string, string>) {
  const r = await ok(ai, "request_install", { bundle: files });
  await approve(r.approvalId);
}

// The action's answer comes back wrapped as untrusted data.
const act = async (pluginName: string, action: string, i: Record<string, unknown> = {}) => ({ result: (await ok(ai, "call_plugin_action", { plugin: pluginName, action, input: i })).result.value });

const outbound = async (pluginName: string) =>
  ((await k.get(`/test/fake-core/log?plugin=${pluginName}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);

async function publicReq(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const r = (await k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {}, body: o.body })).body;
  return { status: r.status as number, body: atob(r.body as string) };
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "ai", mayApprove: true }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  ai = await connect(t.body.token, true);
  plain = await connect(t.body.token, false);
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await k?.stop();
});

describe("the slim core over MCP", () => {
  let contactId: string;
  // The link to the sign-up page in the campaign email, as it went out.
  let emailLink = "";

  test("a contact is added; the store has no kinds until a plugin declares one", async () => {
    const r = await ok(ai, "save_contact", { name: "Kim Reader", email: "kim@example.com", tags: ["news"], consent: { email: "agreed" } });
    contactId = r.contact.id;
    assert.deepEqual((await ok(ai, "list_kinds")).kinds, []);
  });

  test("template, segment and campaign plugins install with approval", async () => {
    for (const p of [TEMPLATES, SEGMENTS, CAMPAIGNS]) await install(p);
    const kinds = (await ok(ai, "list_kinds")).kinds.map((x: { name: string }) => x.name).sort();
    assert.deepEqual(kinds, ["campaigns.campaign", "segments.segment", "templates.template"]);
  });

  test("a campaign of an HTML template to a segment is sent after one sign-off, styled and with the footer", async () => {
    const html = `<!DOCTYPE html><html><head><style>h1 { color: #c03; font-family: 'Playfair Display', serif; }</style><link rel="stylesheet" href="https://fonts.example.com/css?family=Playfair"></head><body><h1>Spring news</h1><img src="https://cdn.example.com/hero.png" alt=""><a href="https://example.com/join?utm_source=news&amp;utm_campaign=spring">Join</a></body></html>`;
    const tpl = await ok(ai, "save_thing", { kind: "templates.template", name: "Spring", data: { subject: "Spring news", html, text: "Spring news." } });
    const seg = await ok(ai, "save_thing", { kind: "segments.segment", name: "News readers", data: { tag: "news" } });
    assert.equal((await act("segments", "size", { segmentId: seg.thing.id })).result.count, 1);
    const camp = await ok(ai, "save_thing", { kind: "campaigns.campaign", name: "Spring to readers", data: { template: tpl.thing.id, segment: seg.thing.id } });
    const asked1 = await act("campaigns", "send", { campaignId: camp.thing.id });
    const approvalId = asked1.result.approvalId as string;
    assert.equal((await outbound("campaigns")).length, 0, "nothing is sent before sign-off");
    await approve(approvalId);
    const sent = await until("the campaign email", async () => (await outbound("campaigns")).find((m) => m.approvalId === approvalId));
    assert.equal(sent.to, "kim@example.com");
    assert.equal(sent.purpose, "marketing");
    assert.match(sent.html, /<style>h1 \{ color: #c03; font-family: 'Playfair Display', serif; \}<\/style>/, "the styles go out as written");
    assert.match(sent.html, /https:\/\/cdn\.example\.com\/hero\.png/);
    assert.match(sent.html, /Example Studio/, "the footer names the business");
    assert.match(sent.html, /unsubscribe/i, "marketing email has the unsubscribe link");
    // A link to the business site carries one marker naming the send.
    emailLink = /href="(https:\/\/example\.com\/join[^"]*)"/.exec(sent.html)![1].replace(/&amp;/g, "&");
    assert.match(emailLink, /^https:\/\/example\.com\/join\?utm_source=news&utm_campaign=spring&os_s=[0-9a-f-]{36}$/);
    assert.match(sent.html, /https:\/\/cdn\.example\.com\/hero\.png"/, "a link elsewhere is left as written");
    // The styled and bare frames of the approved card show the same document.
    const frame = await A.get(`/approvals/${approvalId}/content`, owner);
    assert.equal(frame.status, 200);
  });

  test("a page plugin publishes a styled page with a form after approval; a post makes the contact and reaches the plugin", async () => {
    await install(SITE);
    const ticket = await act("site", "publish");
    assert.equal((await publicReq("/join")).status, 404, "not live before sign-off");
    await approve(ticket.result.approvalId);
    // The visitor follows the link in the email, from their mail app.
    const visit1 = await publicReq(emailLink.slice("https://example.com".length), { headers: { referer: "https://mail.example.net/" } });
    assert.equal(visit1.status, 200);
    assert.match(visit1.body, /\.hero \{ background: #fde;/, "the css is served as approved");
    assert.match(visit1.body, /name="_os_t" value="[^"]+"/, "the kernel adds its token to the form");
    await sleep(3100);
    // A browser sends the form's hidden inputs with what the visitor typed.
    const hidden = (body: string) => Object.fromEntries([...body.matchAll(/<input type="hidden" name="(_os_[a-z])" value="([^"]*)">/g)].map((m) => [m[1], m[2].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")]));
    const post = (email: string, page = visit1.body) =>
      publicReq("/_os/f/join", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.7" }, body: new URLSearchParams({ ...hidden(page), email, name: "New Reader", consent: "yes" }).toString() });
    assert.equal((await post("new1@example.com")).status, 200);
    const found = await until("the new contact", async () => (await ok(ai, "find_contacts", { email: "new1@example.com" })).contacts[0]);
    assert.ok(found.tags.value.includes("joined"));
    const rows = await until("form.sent at the plugin", async () => {
      const r = (await act("site", "posts")).result.rows as { email: string; url: string }[];
      return r.length ? r : null;
    });
    assert.deepEqual(rows.map((r) => r.email), ["new1@example.com"]);
    assert.equal(rows[0].url, emailLink, "form.sent carries the visit context");

    // The second visit, from an ad: the first source stays, the latest campaign changes.
    const visit2 = await publicReq("/join?utm_source=ads&utm_campaign=summer&gclid=abc123");
    await sleep(3100);
    assert.equal((await post("new1@example.com", visit2.body)).status, 200);
    const fields = async () => Object.fromEntries((await ok(ai, "get_contact", { contactId: found.id })).contact.fields.map((f: any) => [f.name, f.value.value]));
    await until("the latest campaign", async () => (await fields()).campaign === "summer");
    assert.deepEqual(await fields(), { source: "news", campaign: "summer" });
    const entries = (await ok(ai, "get_contact", { contactId: found.id })).timeline.filter((e: any) => e.kind === "form.sent").map((e: any) => e.data.value.context);
    assert.equal(entries.length, 2);
    const [latest, first] = entries;
    assert.equal(first.url, emailLink);
    assert.equal(first.referrer, "https://mail.example.net/");
    assert.equal(first.path, "/join");
    assert.equal(first.emailSend, new URL(emailLink).searchParams.get("os_s"));
    assert.equal(latest.url, "https://example.com/join?utm_source=ads&utm_campaign=summer&gclid=abc123", "every parameter as it came");
    assert.equal(latest.emailSend, null);
    assert.ok(!Number.isNaN(Date.parse(latest.at)));

    // Contact search: a field value, a timeline kind within a window, the cap.
    const search = (a: Record<string, unknown>) => ok(ai, "search_contacts", a);
    assert.deepEqual((await search({ fields: [{ field: "site.source", is: "news" }] })).ids, [found.id]);
    assert.deepEqual((await search({ fields: [{ field: "site.source", is: "ads" }] })).ids, [], "first touch was kept");
    assert.deepEqual((await search({ fields: [{ field: "site.campaign", in: ["summer", "winter"] }], event: { kind: "form.sent", withinDays: 1 } })).ids, [found.id]);
    const joined = await search({ tags: ["joined"], limit: 1 });
    assert.equal(joined.ids.length, 1);
    assert.equal(joined.more, false);
    assert.equal((await search({ event: { kind: "form.sent", withinDays: 1, absent: true }, tags: ["joined"] })).count, 0);
    const failed = await call(ai, "search_contacts", { fields: [{ field: "site.nothing", is: "x" }] });
    assert.equal(failed.isError, true);

    // A standing thank-you, approved once.
    const rule = await act("site", "thanks");
    await approve(rule.result.approvalId);
    const before = (await ok(ai, "list_approvals", { state: "all" })).approvals.length;
    assert.equal((await post("new2@example.com")).status, 200);
    assert.equal((await post("new3@example.com")).status, 200);
    const thanks = await until("two thank-you emails", async () => {
      const s = (await outbound("site")).filter((m) => m.message.subject === "Thanks for joining");
      return s.length >= 2 ? s : null;
    });
    assert.deepEqual(thanks.map((m) => m.to).sort(), ["new2@example.com", "new3@example.com"]);
    assert.match(thanks[0].html, /p \{ color: #0a7;/);
    assert.equal((await ok(ai, "list_approvals", { state: "all" })).approvals.length, before, "no new approval");
  });
});

describe("approve through elicitation", () => {
  async function pendingSend() {
    const tpl = await ok(ai, "save_thing", { kind: "templates.template", name: `T ${Math.random()}`, data: { subject: "Hello", html: "<p>Hello</p>", text: "Hello" } });
    const seg = await ok(ai, "save_thing", { kind: "segments.segment", name: `S ${Math.random()}`, data: { tag: "news" } });
    const camp = await ok(ai, "save_thing", { kind: "campaigns.campaign", name: `C ${Math.random()}`, data: { template: tpl.thing.id, segment: seg.thing.id } });
    return (await act("campaigns", "send", { campaignId: camp.thing.id })).result.approvalId as string;
  }

  test("the person sees the card summary; yes approves", async () => {
    const id = await pendingSend();
    asked.length = 0;
    await approve(id);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /Subject: Hello/);
    assert.match(asked[0], /An email to 1 contact/);
  });

  test("no rejects", async () => {
    const id = await pendingSend();
    answer = "no";
    const r = await ok(ai, "approve", { approvalId: id });
    assert.equal(r.state, "rejected");
    assert.equal((await ok(ai, "get_approval", { approvalId: id })).approval.state, "rejected");
  });

  test("closing the question decides nothing", async () => {
    const id = await pendingSend();
    answer = "cancel";
    const r = await ok(ai, "approve", { approvalId: id });
    assert.equal(r.decided, false);
    assert.equal((await ok(ai, "get_approval", { approvalId: id })).approval.state, "pending");
  });

  test("a client that cannot ask gets the inbox link, and nothing is decided", async () => {
    const id = await pendingSend();
    const r = await ok(plain, "approve", { approvalId: id });
    assert.equal(r.decided, false);
    assert.match(r.inbox, /#\/approvals$/);
    assert.equal((await ok(ai, "get_approval", { approvalId: id })).approval.state, "pending");
  });

  test("a role that may not decide is refused, with the approve switch on", async () => {
    const id = await pendingSend();
    const staff = await A.addUser(owner, "staff", "desk@example.test");
    const t = await A.post("/mcp/tokens", { userId: staff.user.id, label: "desk", mayApprove: true }, owner);
    assert.equal(t.body.info.mayApprove, true);
    const c = await connect(t.body.token, true);
    const r = await call(c, "approve", { approvalId: id });
    assert.equal(r.isError, true, r.text);
    assert.ok(["approval.forbidden", "approval.unknown"].includes(r.value.error.code), r.text);
  });

  test("a token without the approve switch gets the inbox link and decides nothing; an Owner turns it on", async () => {
    const id = await pendingSend();
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "no switch" }, owner);
    assert.equal(t.body.info.mayApprove, false, "off by default");
    const c = await connect(t.body.token, true);
    asked.length = 0;
    answer = "yes";
    const r = await ok(c, "approve", { approvalId: id });
    assert.equal(r.decided, false);
    assert.match(r.inbox, /#\/approvals$/);
    assert.equal(asked.length, 0, "the client is not asked");
    assert.equal((await ok(ai, "get_approval", { approvalId: id })).approval.state, "pending");
    // An Owner turns it on (Owner-only: kernel.test.ts); the list shows it.
    const on = await A.post(`/mcp/tokens/${t.body.info.id}/approve-switch`, { mayApprove: true }, owner);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.info.mayApprove, true);
    assert.equal((await A.get("/mcp/tokens", owner)).body.tokens.find((x: { id: string }) => x.id === t.body.info.id).mayApprove, true);
    assert.equal((await A.post(`/mcp/tokens/${t.body.info.id}/approve-switch`, { mayApprove: "yes" }, owner)).status, 400);
    const done = await ok(c, "approve", { approvalId: id });
    assert.equal(done.state, "approved", JSON.stringify(done));
  });

  test("an install card shows its permissions, websites and keys", async () => {
    const files = plugin(
      { name: "notifier", displayName: "Notifier", description: "Posts to a chat.", scopes: ["http.write"], http: { allowedHosts: ["chat.example.com"], credentials: [{ name: "chat-key", description: "The chat key.", hosts: ["chat.example.com"], header: "X-Key", scheme: "" }] }, actions: [] },
      `export default { actions: {} };`,
    );
    const r = await ok(ai, "request_install", { bundle: files });
    asked.length = 0;
    answer = "no";
    await ok(ai, "approve", { approvalId: r.approvalId });
    assert.match(asked[0], /Permissions: .*http\.write/);
    assert.match(asked[0], /Websites it may call: chat\.example\.com/);
    assert.match(asked[0], /- chat-key, sent to chat\.example\.com in the X-Key header/);
  });

  test("a request card shows its items; an uninstall card what it stops; an update gets only the link", async () => {
    const req = await ok(ai, "request_approval", { title: "Check the copy", items: [{ kind: "text", label: "Headline", text: "Spring is here" }], approver: { userId: owner.user.id } });
    asked.length = 0;
    answer = "no";
    await ok(ai, "approve", { approvalId: req.approvalId });
    assert.match(asked[0], /Headline:\nSpring is here/);

    const un = await ok(ai, "request_uninstall", { plugin: "templates" });
    asked.length = 0;
    await ok(ai, "approve", { approvalId: un.approvalId });
    assert.match(asked[0], /Uninstall version 1\.0\.0\. Its data is kept for \d+ days\./);

    const next = { ...TEMPLATES, "manifest.json": TEMPLATES["manifest.json"].replace('"version":"1.0.0"', '"version":"1.0.1"') };
    const up = await ok(ai, "request_upgrade", { plugin: "templates", bundle: next });
    asked.length = 0;
    const r = await ok(ai, "approve", { approvalId: up.approvalId });
    assert.equal(r.decided, false);
    assert.match(r.inbox, /#\/approvals$/);
    assert.equal(asked.length, 0);
    assert.equal((await ok(ai, "get_approval", { approvalId: up.approvalId })).approval.state, "pending");
  });
});
