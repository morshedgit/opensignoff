// The slim core (issues #239, #244), end to end over MCP on a bare kernel.
// The core holds contacts, approvals, a store whose kinds come only from
// plugins, and one gate. It does not know what a campaign or an automation
// is: a plugin declares a kind with `approval`, an item of it is approved
// once, and the plugin then sends under it, rendering each person's email
// itself ("Hi Ann"). The plugins are written here, as an AI client would.
//
// The scenario:
// 1. add contacts; list_kinds is empty;
// 2. install a template plugin and a campaign plugin (its campaign kind is
//    approvable, its audience a contact search);
// 3. a campaign is asked for over MCP, approved, edited (the approval ends
//    and sending is refused), asked for and approved again; the plugin sends
//    "Hi Ann" and "Hi Bob"; a contact without consent is skipped; a contact
//    outside the audience and a second send to Ann are refused;
// 4. an unsubscribe from that email stops the next campaign to Ann; the
//    daily limit queues an email, and withdrawing the approval over MCP
//    cancels it;
// 5. a page plugin publishes a page with a form; a post makes the contact
//    and the plugin receives form.sent with the visit kept raw;
// 6. a thank-you automation (on form.sent) is approved once; two more posts
//    each send a thank-you with no new approval; once withdrawn, a post
//    sends nothing.
//
// Approvals here go through the approve tool, on a token with the approve
// switch on: an MCP client that can show a form answers the elicitation as a
// person would. The last part checks the three answers (yes approves, no
// rejects), a client that cannot ask, a token without the switch, and the
// install card.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startKernel, type Started } from "./harness.ts";
import { api, setBusiness, type Session, withReview } from "./kit.ts";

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
  const r = (await client.callTool({ name, arguments: withReview(name, args) })) as { isError?: boolean; content: { type: string; text: string }[] };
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
function plugin(m: Record<string, unknown>, worker: string, o: { migrations?: string[]; ui?: unknown } = {}): Record<string, string> {
  const files: Record<string, string> = {
    "manifest.json": JSON.stringify({ contractVersion: "0.7", version: "1.0.0", author: { name: "morshedgit" }, ...m }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [], ...(o.ui ?? {}) }),
    "worker.ts": worker,
  };
  (o.migrations ?? []).forEach((sql, i) => (files[`migrations/000${i + 1}_init.sql`] = sql));
  return files;
}
const input = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: "object", additionalProperties: false, properties, ...(required.length ? { required } : {}) });
const EMAIL_FIELDS = [
  { name: "subject", title: "Subject", type: "text", required: true },
  { name: "html", title: "HTML", type: "html", required: true },
  { name: "text", title: "Plain text", type: "longtext", required: true },
];

const TEMPLATES = plugin(
  {
    name: "templates",
    displayName: "Templates",
    description: "Email templates: subject, HTML and plain text.",
    scopes: ["store.write"],
    store: { kinds: [{ name: "template", title: "Template", plural: "Templates", fields: EMAIL_FIELDS }] },
    actions: [{ name: "count", kind: "query", description: "How many templates there are.", inputSchema: input() }],
  },
  `export default { actions: { async count(_i: unknown, ctx: any) { return { n: (await ctx.env.STORE.list("templates.template")).things.length }; } } };`,
);

// A campaign is an approvable kind: its content and its audience (a
// contact search) are on the item. The plugin renders each person's email:
// {{first}} becomes their first name.
const CAMPAIGNS = plugin(
  {
    name: "campaigns",
    displayName: "Campaigns",
    description: "One email to a group of contacts, with one sign-off.",
    scopes: ["store.write", "crm.contacts.read", "gate.send"],
    store: {
      kinds: [
        {
          name: "campaign",
          title: "Campaign",
          plural: "Campaigns",
          fields: [...EMAIL_FIELDS, { name: "audience", title: "Audience", type: "json", required: true }],
          approval: { purpose: "marketing", card: { fields: ["subject", "text", "audience"], samples: "samples" }, audience: "audience" },
        },
      ],
    },
    actions: [
      { name: "ask", kind: "command", description: "Ask for a campaign's sign-off.", roles: ["owner", "marketer"], inputSchema: input({ id: { type: "string" } }, ["id"]) },
      { name: "send", kind: "command", description: "Send an approved campaign to everyone not sent it yet.", roles: ["owner", "marketer"], inputSchema: input({ id: { type: "string" } }, ["id"]) },
      { name: "sendTo", kind: "command", description: "Send an approved campaign to one contact.", roles: ["owner", "marketer"], inputSchema: input({ id: { type: "string" }, to: { type: "string" } }, ["id", "to"]) },
      { name: "samples", kind: "query", description: "The campaign as its first people get it.", inputSchema: input({ id: { type: "string" } }) },
    ],
  },
  `const first = (c: any) => String(c?.name?.text ?? "there").split(" ")[0];
  const render = (d: any, c: any) => ({ subject: d.subject, html: d.html.replaceAll("{{first}}", first(c)), text: d.text.replaceAll("{{first}}", first(c)) });
  async function one(ctx: any, id: string, to: string) {
    const c = await ctx.env.STORE.get("campaigns.campaign", id);
    const r = await ctx.env.GATE.send({ under: id, to, ...render(c.data, await ctx.env.CRM.getContact(to)) });
    return { to, status: r.status, reason: r.reason ?? null };
  }
  export default { actions: {
    ask(i: { id: string }, ctx: any) { return ctx.env.GATE.ask({ item: i.id }); },
    async send(i: { id: string }, ctx: any) {
      const s = await ctx.env.GATE.status(i.id);
      if (s?.state !== "active") return { error: "not approved: " + (s?.state ?? "never asked") };
      const out = [];
      for (const to of s.unsent) {
        try { out.push(await one(ctx, i.id, to)); } catch (err: any) { out.push({ to, error: String(err?.message ?? err) }); }
      }
      return { results: out };
    },
    async sendTo(i: { id: string; to: string }, ctx: any) {
      try { return await one(ctx, i.id, i.to); } catch (err: any) { return { error: String(err?.message ?? err) }; }
    },
    async samples(i: { id?: string }, ctx: any) {
      if (!i.id) return { html: "" };
      const c = await ctx.env.STORE.get("campaigns.campaign", i.id);
      const s = await ctx.env.GATE.status(i.id);
      let html = "";
      for (const to of (s?.unsent ?? []).slice(0, 2)) html += "<section>" + render(c.data, await ctx.env.CRM.getContact(to)).html + "</section>";
      return { html };
    },
  } };`,
  { ui: { pages: [{ id: "campaign-samples", title: "Samples", components: [{ type: "View", id: "samples", title: "Samples", source: "samples" }] }] } },
);

const PAGE_HTML = `<main class="hero"><h1>Join the list</h1><form method="post" action="/_os/f/join"><input name="email" type="email"><input name="name"><label><input type="checkbox" name="consent" value="yes"> Email me news</label><button>Join</button></form></main>`;
const THANKS_HTML = `<!DOCTYPE html><html><head><style>p { color: #0a7; font-family: Georgia, serif; }</style></head><body><p>Thanks for joining, {{name}}.</p></body></html>`;

// The thank-you automation is an approvable kind whose trigger is the form
// on /join. The form.sent handler sends it to the post's contact once it is
// approved. The plugin publishes the page itself, so it receives the posts
// with gate.publish alone (issue #276).
const SITE = plugin(
  {
    name: "site",
    displayName: "Site",
    description: "A sign-up page and a thank-you email.",
    scopes: ["gate.publish", "gate.send", "events.subscribe", "crm.fields.write", "store.write"],
    contactFields: [
      { name: "source", title: "First source", type: "text" },
      { name: "campaign", title: "Latest campaign", type: "text" },
    ],
    events: { subscribes: ["form.sent"] },
    store: { kinds: [{ name: "thanks", title: "Thank-you", plural: "Thank-yous", fields: [...EMAIL_FIELDS, { name: "trigger", title: "Trigger", type: "json", required: true }], approval: { purpose: "transactional", card: { fields: ["subject", "text"] }, on: { event: "form.sent", filter: "trigger" } } }] },
    actions: [
      { name: "publish", kind: "command", description: "Ask to publish the sign-up page.", roles: ["owner"], inputSchema: input() },
      { name: "thanks", kind: "command", description: "Make the thank-you automation and ask for its sign-off.", roles: ["owner"], inputSchema: input() },
      { name: "posts", kind: "query", description: "Posts received.", inputSchema: input() },
    ],
  },
  `export default {
    actions: {
      publish(_i: unknown, ctx: any) {
        return ctx.env.GATE.publish({ path: "/join", title: "Join", html: ${JSON.stringify(PAGE_HTML)}, css: ".hero { background: #fde; font-family: 'Inter', sans-serif; }", form: { consentText: "Email me news", tags: ["joined"], keep: [{ param: "utm_source", field: "source", keep: "first" }, { param: "utm_campaign", field: "campaign", keep: "latest" }] } });
      },
      async thanks(_i: unknown, ctx: any) {
        const t = await ctx.env.STORE.save("site.thanks", { name: "Thanks for joining", data: { subject: "Thanks for joining", html: ${JSON.stringify(THANKS_HTML)}, text: "Thanks for joining, {{name}}.", trigger: "/join" } });
        return { item: t.id, ...(await ctx.env.GATE.ask({ item: t.id })) };
      },
      posts(_i: unknown, ctx: any) {
        return { rows: ctx.sql.exec("SELECT contact_id, email, url, sent FROM posts ORDER BY id").toArray() };
      },
    },
    events: {
      async "form.sent"(event: any, ctx: any) {
        const p = event.payload.value;
        const name = String(p.answers.name ?? "friend");
        let sent = "none";
        for (const t of (await ctx.env.STORE.list("site.thanks")).things) {
          const s = await ctx.env.GATE.status(t.id);
          if (s?.state !== "active") continue;
          const r = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: t.data.subject, html: t.data.html.replaceAll("{{name}}", name), text: t.data.text.replaceAll("{{name}}", name) });
          // Once per post: a second send for the same post is refused.
          const again = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: "Again", html: "<p>Again</p>", text: "Again" }).then(() => "sent again", (e: Error) => e.message);
          sent = r.status + "|" + again;
        }
        ctx.sql.exec("INSERT INTO posts (contact_id, email, url, sent) VALUES (?, ?, ?, ?)", p.contactId, String(p.answers.email ?? ""), String(p.context?.url ?? ""), sent);
      },
    },
  };`,
  { migrations: ["CREATE TABLE posts (id INTEGER PRIMARY KEY, contact_id TEXT NOT NULL, email TEXT NOT NULL, url TEXT NOT NULL, sent TEXT NOT NULL);"] },
);

async function install(files: Record<string, string>) {
  const r = await ok(ai, "request_install", { bundle: files });
  await approve(r.approvalId);
}

// The action's answer comes back wrapped as untrusted data.
const act = async (pluginName: string, action: string, i: Record<string, unknown> = {}) => (await ok(ai, "call_plugin_action", { plugin: pluginName, action, input: i })).result.value;

const outbound = async (pluginName: string) =>
  ((await k.get(`/test/fake-core/log?plugin=${pluginName}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);

async function publicReq(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const r = (await k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {}, body: o.body })).body;
  return { status: r.status as number, body: atob(r.body as string), headers: Object.fromEntries(r.headers as [string, string][]) };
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
});

// A new token for each test: the steps of this file run back to back far
// faster than an AI client works, and one token may make only
// MCP_WRITE_LIMIT_PER_MINUTE calls a minute that change something (issue
// #223, scripts/mcp-write-limit.test.ts).
beforeEach(async () => {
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
  const ids: Record<string, string> = {};
  // The link to the sign-up page in the campaign email, as it went out.
  let emailLink = "";
  let annEmail: { html: string } | undefined;
  const STYLED = `<!DOCTYPE html><html><head><style>h1 { color: #c03; font-family: 'Playfair Display', serif; }</style><link rel="stylesheet" href="https://fonts.example.com/css?family=Playfair"></head><body><h1>Spring news</h1><p>Hi {{first}},</p><img src="https://cdn.example.com/hero.png" alt=""><a href="https://example.com/join?utm_source=news&amp;utm_campaign=spring">Join</a></body></html>`;
  const campaign = (name: string, audience: unknown, subject = "Spring news") =>
    ok(ai, "save_thing", { kind: "campaigns.campaign", name, data: { subject, html: STYLED, text: "Hi {{first}}, spring news.", audience } });

  test("contacts are added; the store has no kinds until a plugin declares one", async () => {
    const add = async (key: string, name: string, email: string, tags: string[], agreed: boolean) =>
      (ids[key] = (await ok(ai, "save_contact", { name, email, tags, ...(agreed ? { consent: { email: "agreed" } } : {}) })).contact.id);
    await add("ann", "Ann Lee", "ann@example.com", ["news"], true);
    await add("bob", "Bob Ray", "bob@example.com", ["news"], true);
    await add("dee", "Dee Fox", "dee@example.com", ["news"], false);
    await add("cy", "Cy Park", "cy@example.com", ["other"], true);
    assert.deepEqual((await ok(ai, "list_kinds")).kinds, []);
  });

  test("template and campaign plugins install with approval; the campaign kind shows its approval", async () => {
    for (const p of [TEMPLATES, CAMPAIGNS]) await install(p);
    const kinds = (await ok(ai, "list_kinds")).kinds;
    assert.deepEqual(kinds.map((x: { name: string }) => x.name).sort(), ["campaigns.campaign", "templates.template"]);
    assert.equal(kinds.find((x: { name: string }) => x.name === "campaigns.campaign").approval.purpose, "marketing");
  });

  test("a campaign approved once sends Hi Ann and Hi Bob; an edit after approval blocks sending until it is approved again", async () => {
    const c = (await campaign("Spring to readers", { tags: ["news"] })).thing;
    ids.campaign = c.id;
    const t1 = await ok(ai, "request_send_approval", { id: c.id });
    const card = (await ok(ai, "get_approval", { approvalId: t1.approvalId })).approval;
    assert.equal(card.request.value.kind, "item");
    assert.equal(card.request.value.recipients, 3, "Ann, Bob and Dee are in the audience; Cy is not");
    assert.match(card.samples, /\/api\/approvals\/[^/]+\/samples$/);
    assert.equal(card.request.value.purpose, "marketing");
    // The plugin's samples, in a sealed frame: each person's own email.
    const samples = await A.get(`/approvals/${t1.approvalId}/samples`, owner);
    assert.equal(samples.status, 200);
    const greetings = String(samples.body).match(/<p>Hi (Ann|Bob|Dee),<\/p>/g) ?? [];
    assert.equal(new Set(greetings).size, 2, "two people's own emails");
    assert.match(samples.headers.get("content-security-policy") ?? "", /sandbox/);

    // Before a yes, nothing goes.
    assert.match((await act("campaigns", "send", { id: c.id })).error, /not approved: pending/);
    await approve(t1.approvalId);

    // An edit ends the approval; sending is refused until it is approved again.
    const edited = await ok(ai, "save_thing", { kind: "campaigns.campaign", id: c.id, name: "Spring to readers", data: { subject: "Spring news, updated" } });
    assert.equal(edited.thing.id, c.id);
    assert.match((await act("campaigns", "sendTo", { id: c.id, to: ids.ann })).error, /changed after it was approved/);
    assert.equal((await ok(ai, "get_approval", { approvalId: t1.approvalId })).approval.standing.state, "changed");
    assert.equal((await outbound("campaigns")).length, 0, "nothing was sent");

    const t2 = await ok(ai, "request_send_approval", { id: c.id });
    await approve(t2.approvalId);
    const sent = await act("campaigns", "send", { id: c.id });
    const by = Object.fromEntries(sent.results.map((r: { to: string }) => [r.to, r]));
    assert.equal(by[ids.ann].status, "sent", JSON.stringify(sent));
    assert.equal(by[ids.bob].status, "sent");
    // Consent still applies to each person: Dee never agreed.
    assert.equal(by[ids.dee].status, "skipped");
    assert.match(by[ids.dee].reason, /has not consented to marketing email/);

    const out = await outbound("campaigns");
    const ann = out.find((m) => m.to === "ann@example.com");
    const bob = out.find((m) => m.to === "bob@example.com");
    assert.match(ann.html, /<p>Hi Ann,<\/p>/);
    assert.match(bob.html, /<p>Hi Bob,<\/p>/);
    assert.match(ann.message.body, /^Hi Ann, spring news\./);
    assert.equal(ann.purpose, "marketing");
    assert.match(ann.html, /<style>h1 \{ color: #c03; font-family: 'Playfair Display', serif; \}<\/style>/, "the styles go out as written");
    assert.match(ann.html, /Example Studio/, "the footer names the business");
    assert.match(ann.html, /unsubscribe/i, "marketing email has the unsubscribe link");
    assert.ok(!out.some((m) => m.to === "dee@example.com" || m.to === "cy@example.com"));
    // Link tracking is on by default (issue #309): the link goes out as the
    // kernel's click redirect, which leads to the link as sent. A link to
    // the business site carries one marker naming the send.
    const tracked = /href="https:\/\/example\.com(\/_os\/c\/[^"]+)"/.exec(ann.html)![1];
    const click = await publicReq(tracked);
    assert.equal(click.status, 302);
    emailLink = click.headers.location;
    assert.match(emailLink, /^https:\/\/example\.com\/join\?utm_source=news&utm_campaign=spring&os_s=[0-9a-f-]{36}$/);
    assert.match(ann.html, /https:\/\/cdn\.example\.com\/hero\.png"/, "a link elsewhere is left as written");
    annEmail = ann;
  });

  test("a contact outside the audience, and a second send to the same contact, are refused", async () => {
    assert.match((await act("campaigns", "sendTo", { id: ids.campaign, to: ids.cy })).error, /not one this item was approved for/);
    assert.match((await act("campaigns", "sendTo", { id: ids.campaign, to: ids.ann })).error, /already sent to this contact/);
    // Dee was skipped (no consent), which does not use up her once: a second
    // run tries her again and skips her again; Ann and Bob are not sent twice.
    const again = (await act("campaigns", "send", { id: ids.campaign })).results as { to: string; status: string }[];
    assert.deepEqual(again.map((r) => [r.to, r.status]), [[ids.dee, "skipped"]]);
    assert.equal((await outbound("campaigns")).filter((m) => m.to === "ann@example.com").length, 1);
  });

  test("an unsubscribe from the email stops the next campaign to that person", async () => {
    const link = /href="https:\/\/example\.com(\/_os\/u\/[^"]+)"/.exec(annEmail!.html)![1].replace(/&amp;/g, "&");
    assert.equal((await publicReq(link, { method: "POST", headers: { origin: "https://example.com" } })).status, 200);
    const c = (await campaign("Ann again", [ids.ann])).thing;
    const t = await ok(ai, "request_send_approval", { id: c.id });
    await approve(t.approvalId);
    const r = await act("campaigns", "sendTo", { id: c.id, to: ids.ann });
    assert.equal(r.status, "skipped");
    assert.match(r.reason, /withdrew consent to marketing email/);
  });

  test("the daily limit queues an email; withdrawing the approval over MCP cancels it, and nothing more is sent", async () => {
    const c = (await campaign("Bob later", [ids.bob])).thing;
    const t = await ok(ai, "request_send_approval", { id: c.id });
    await approve(t.approvalId);
    const sentToday = (await A.get("/settings/sending", owner)).body.sentToday as number;
    assert.equal((await A.post("/settings/sending", { dailyMessages: Math.max(1, sentToday) }, owner)).status, 200);
    const r = await act("campaigns", "sendTo", { id: c.id, to: ids.bob });
    assert.equal(r.status, "queued", JSON.stringify(r));

    const w = await ok(ai, "withdraw_approval", { approvalId: t.approvalId });
    assert.equal(w.ok, true);
    assert.equal((await ok(ai, "get_approval", { approvalId: t.approvalId })).approval.standing.state, "withdrawn");
    assert.equal((await call(ai, "withdraw_approval", { approvalId: t.approvalId })).isError, true, "only an active approval can be withdrawn");
    assert.equal((await A.post("/settings/sending", { dailyMessages: 1000 }, owner)).status, 200);
    await k.post(`/test/sends/${t.approvalId}/due`, {});
    await k.post("/test/sends/run", {});
    const rows = (await k.get(`/test/sends/${t.approvalId}`)).body.sends as { status: string }[];
    assert.deepEqual(rows.map((s) => s.status), ["cancelled"]);
    assert.equal((await outbound("campaigns")).filter((m) => m.approvalId === t.approvalId).length, 0);
    assert.match((await act("campaigns", "sendTo", { id: c.id, to: ids.bob })).error, /approval was withdrawn/);
  });

  test("a page plugin publishes a page with a form; posts make contacts; a thank-you automation approved once sends on each later post, until withdrawn", async () => {
    await install(SITE);
    const ticket = await act("site", "publish");
    assert.equal((await publicReq("/join")).status, 404, "not live before sign-off");
    await approve(ticket.approvalId);
    // The visitor follows the link in the email, from their mail app.
    const visit1 = await publicReq(emailLink.slice("https://example.com".length), { headers: { referer: "https://mail.example.net/" } });
    assert.equal(visit1.status, 200);
    assert.match(visit1.body, /\.hero \{ background: #fde;/, "the css is served as approved");
    assert.match(visit1.body, /name="_os_t" value="[^"]+"/, "the kernel adds its token to the form");
    await sleep(3100);
    // A browser sends the form's hidden inputs with what the visitor typed.
    const hidden = (body: string) => Object.fromEntries([...body.matchAll(/<input type="hidden" name="(_os_[a-z])" value="([^"]*)">/g)].map((m) => [m[1], m[2].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")]));
    const post = (email: string, name = "New Reader", page = visit1.body) =>
      publicReq("/_os/f/join", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.7" }, body: new URLSearchParams({ ...hidden(page), email, name, consent: "yes" }).toString() });
    const posts = async (n: number) =>
      until(`${n} posts at the plugin`, async () => {
        const r = (await act("site", "posts")).rows as { email: string; url: string; sent: string }[];
        return r.length >= n ? r : null;
      });
    assert.equal((await post("new1@example.com")).status, 200);
    const found = await until("the new contact", async () => (await ok(ai, "find_contacts", { email: "new1@example.com" })).contacts[0]);
    assert.ok(found.tags.value.includes("joined"));
    const rows = await posts(1);
    assert.deepEqual(rows.map((r) => [r.email, r.sent]), [["new1@example.com", "none"]], "no thank-you before the automation is approved");
    assert.equal(rows[0].url, emailLink, "form.sent carries the visit context");

    // The second visit, from an ad: the first source stays, the latest campaign changes.
    const visit2 = await publicReq("/join?utm_source=ads&utm_campaign=summer&gclid=abc123");
    await sleep(3100);
    assert.equal((await post("new1@example.com", "New Reader", visit2.body)).status, 200);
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
    await posts(2);

    // The thank-you automation, approved once.
    const auto = await act("site", "thanks");
    const card = (await ok(ai, "get_approval", { approvalId: auto.approvalId })).approval;
    assert.deepEqual(card.request.value.on, { event: "form.sent", filter: [{ path: "/join", plugin: "site" }] });
    assert.equal(card.request.value.purpose, "transactional");
    asked.length = 0;
    await approve(auto.approvalId);
    assert.match(asked[0], /when someone sends the form on \/join, published by plugin site, the plugin may email that person/, "the MCP approver sees the trigger");
    const before = (await ok(ai, "list_approvals", { state: "all" })).approvals.length;
    assert.equal((await post("new2@example.com", "Ann Two")).status, 200);
    assert.equal((await post("new3@example.com", "Bob Three")).status, 200);
    const thanks = await until("two thank-you emails", async () => {
      const s = (await outbound("site")).filter((m) => m.message.subject === "Thanks for joining");
      return s.length >= 2 ? s : null;
    });
    assert.deepEqual(thanks.map((m) => m.to).sort(), ["new2@example.com", "new3@example.com"]);
    assert.match(thanks.find((m) => m.to === "new2@example.com").html, /Thanks for joining, Ann Two\./);
    assert.match(thanks[0].html, /p \{ color: #0a7;/);
    assert.equal(thanks[0].purpose, "transactional");
    assert.equal((await ok(ai, "list_approvals", { state: "all" })).approvals.length, before, "no new approval");
    const sentRows = await posts(4);
    assert.match(sentRows.find((r) => r.email === "new2@example.com")!.sent, /^sent\|.*already sent for this form.sent event/);
    assert.equal((await outbound("site")).filter((m) => m.message.subject === "Again").length, 0);

    // Withdrawn: the next post sends nothing.
    await ok(ai, "withdraw_approval", { approvalId: auto.approvalId });
    assert.equal((await post("new4@example.com")).status, 200);
    const last = await posts(5);
    assert.equal(last.find((r) => r.email === "new4@example.com")?.sent, "none");
    assert.equal((await outbound("site")).filter((m) => m.to === "new4@example.com").length, 0);
  });

  test("a design kit in use never reaches the samples a person approves", async () => {
    const c = (await campaign("Kit check", { tags: ["news"] })).thing;
    const t = await ok(ai, "request_send_approval", { id: c.id });
    await install({ ...plugin({ name: "a-kit", displayName: "A kit", description: "Parts.", scopes: [], actions: [], kit: true }, "export default { actions: {} };"), "kit.css": ".kit-main p{display:none}" });
    assert.equal((await A.get("/appearance", owner)).body.kit?.plugin, "a-kit");
    const sample = await A.get(`/approvals/${t.approvalId}/samples`, owner);
    assert.equal(sample.status, 200);
    assert.doesNotMatch(String(sample.body), /kit-main/);
  });
});

describe("approve through elicitation", () => {
  async function pendingSend() {
    const contact = (await ok(ai, "find_contacts", { email: "bob@example.com" })).contacts[0].id;
    const c = await ok(ai, "save_thing", { kind: "campaigns.campaign", name: `C ${Math.random()}`, data: { subject: "Hello", html: "<p>Hello</p>", text: "Hello", audience: [contact] } });
    return (await ok(ai, "request_send_approval", { id: c.thing.id })).approvalId as string;
  }

  test("the person sees the card summary; yes approves", async () => {
    const id = await pendingSend();
    asked.length = 0;
    await approve(id);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /Subject:\nHello/);
    assert.match(asked[0], /An email to 1 contact\(s\), each once, with no further sign-off: Bob Ray <bob@example\.com>/);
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

  test("an install in the client's question carries the AI's review and what it leaves open", async () => {
    const b = plugin({ name: "with-concern", displayName: "With concern", description: "x", scopes: [], actions: [] }, "export default { actions: {} };");
    const v = await ok(ai, "validate_plugin", { bundle: b });
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    const bundleHash = v.bundleHash;
    const review = { bundleHash, reviewer: "a second agent", sawPictures: false, summary: "Mostly fine.", concerns: [{ principle: 8, concern: "It shows an id.", reason: "There is no name yet." }] };
    const r = await ok(ai, "request_install", { bundle: b, review });
    asked.length = 0;
    answer = "no";
    await ok(ai, "approve", { approvalId: r.approvalId });
    assert.match(asked[0], /The AI's review, which opensignoff has not checked: 1 left open\. By a second agent\.\nThe reviewer did not see the screens, only the files\.\n- Left open: It shows an id\. Why it stays: There is no name yet\.\nThe review says: Mostly fine\./);
  });
});
