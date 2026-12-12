// Issue #229: the store (docs/store.md) through the real kernel in Wrangler's
// local runtime. The done-when flows: an AI client saves an HTML template,
// asks for a campaign using it, the card shows the rendered email, and once
// approved it is sent as HTML plus text; an AI client makes and changes a
// form, a page and an automation with no plugin, and the page's form takes
// a post; a plugin adds a field to templates and it shows in the app and
// over MCP.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { unstable_startWorker } from "wrangler";
import { httpClient, type KernelClient } from "../src/shell/client.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent } from "../src/shell/vdom.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, OPEN_INPUT, type Session } from "./kit.ts";

const ORIGIN = "https://example.com";
const NAME = `opensignoff-store-test-${process.pid}`;
const registry = mkdtempSync(join(tmpdir(), "opensignoff-registry-"));
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let staff: Session;
let mcp: Client;
let site: Awaited<ReturnType<typeof unstable_startWorker>>;
let siteUrl: URL;

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN }, name: NAME, registry });
  A = api(k);
  owner = await A.setup();
  staff = await A.addUser(owner, "staff", "staff@example.test");
  assert.equal((await A.post("/settings/business", { name: "Nail Studio", address: "1 Main St, Example City" }, owner)).status, 200);
  const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "store" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  mcp = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
  site = await unstable_startWorker({
    config: fileURLToPath(new URL("./fixtures/site-worker.jsonc", import.meta.url)),
    bindings: { SIGNOFF: { type: "service", service: NAME, entrypoint: "PublicSite" } },
    dev: { registry, server: { hostname: "127.0.0.1", port: 0 }, inspector: false, watch: false, persist: false, logLevel: "warn" },
  } as Parameters<typeof unstable_startWorker>[0]);
  await site.ready;
  siteUrl = await site.url;
});

after(async () => {
  await mcp?.close();
  await site?.dispose();
  await k?.stop();
  rmSync(registry, { recursive: true, force: true });
});

async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  assert.ok(!r.isError, `${name}: ${r.content[0]?.text}`);
  return JSON.parse(r.content[0].text);
}
async function toolError(name: string, args: Record<string, unknown>): Promise<string> {
  const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  assert.equal(r.isError, true, `${name} should have been refused`);
  return r.content[0].text;
}
const text = (v: unknown) => (v as { text: string }).text;
function shellClient(as: Session): KernelClient {
  return httpClient(new URL("/api", k.url).href, (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", as.cookie);
    if ((init?.method ?? "GET") !== "GET") headers.set("origin", k.url.origin);
    return fetch(input, { ...init, headers });
  });
}
const shell = (as: Session) => new Shell(shellClient(as), () => {}, { locale: "en-US", timeZone: "UTC" });

async function card(id: string) {
  const r = await A.get(`/approvals/${id}`, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function approve(id: string) {
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest((await card(id)).payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.approval.failure, undefined, JSON.stringify(r.body));
}

// One request through the stand-in site (scripts/forms.test.ts).
async function pub(path: string, o: { method?: string; headers?: Record<string, string>; body?: string; ip?: string } = {}) {
  const headers: Record<string, string> = { ...o.headers, "x-test-method": o.method ?? "GET" };
  if (o.ip !== undefined) headers["x-test-ip"] = o.ip;
  const res = await fetch(siteUrl.origin + path, { method: "POST", headers, body: o.body, redirect: "manual" });
  assert.equal(res.status, 200, `the stand-in site failed: ${await res.clone().text()}`);
  const e = (await res.json()) as { status: number; body: string };
  return { status: e.status, text: Buffer.from(e.body, "base64").toString("utf8") };
}

describe("an HTML template, a campaign that uses it, one sign-off, HTML plus text", () => {
  let templateId: string;
  let campaignId: string;
  let approvalId: string;

  test("the kinds are described as data", async () => {
    const kinds = (await tool("list_kinds", {})).kinds as { name: string; fields: { name: string }[] }[];
    for (const k of ["template", "segment", "campaign", "form", "page", "automation"]) assert.ok(kinds.some((x) => x.name === k), k);
    assert.deepEqual(kinds.find((x) => x.name === "template")!.fields.map((f) => f.name).sort(), ["html", "subject", "text"]);
    assert.equal((await A.get("/kinds", staff)).status, 200);
  });

  test("an AI client saves a template with HTML; a script or a blank in a link is refused", async () => {
    const bad = await toolError("save_thing", { kind: "template", name: "Bad", data: { subject: "Hi", text: "Hi", html: '<p><a href="https://example.com/{{ contact.name }}">x</a></p>' } });
    assert.match(bad, /blank|tag/i);
    const bad2 = await toolError("save_thing", { kind: "template", name: "Bad", data: { subject: "Hi", text: "Hi", html: "<script>alert(1)</script>" } });
    assert.match(bad2, /html/);
    const t = await tool("save_thing", {
      kind: "template",
      name: "Winter colours",
      data: { subject: "New shades at {{ business.name }}", text: "Hi {{ contact.firstName | there }}, our winter colours are in.", html: '<h1>Hi {{ contact.firstName | there }}</h1><p>Our <strong>winter colours</strong> are in. <a href="https://example.com/winter">See them</a></p>' },
    });
    templateId = t.thing.id;
    assert.equal(t.thing.kind, "template");
  });

  test("a campaign links a segment and the template; sending asks for one sign-off", async () => {
    const tag = `st${process.pid % 1000}`;
    assert.equal((await k.post("/test/contacts/seed", { prefix: tag, count: 2, tag })).status, 200);
    const seg = await tool("save_thing", { kind: "segment", name: `Tag ${tag}`, data: { rule: { all: [{ type: "tag", tag }] } } });
    const c = await tool("save_thing", { kind: "campaign", name: "Winter", data: { channel: "email", segment: seg.thing.id, template: templateId } });
    campaignId = c.thing.id;
    const read = await tool("get_thing", { kind: "campaign", id: campaignId });
    assert.ok(read.links.some((l: { id: string }) => l.id === templateId), JSON.stringify(read.links));
    const r = await tool("send_campaign", { campaignId });
    assert.equal(r.recipients, 2);
    approvalId = r.approvalId;
    assert.match(await toolError("send_campaign", { campaignId }), /already waiting/);
  });

  test("the card shows the rendered email, served in a sandboxed frame", async () => {
    const p = (await card(approvalId)).payload;
    assert.equal(p.kind, "campaign");
    assert.match(p.samples[0].message.html, /<h1>Hi Guest<\/h1>/);
    const r = await fetch(new URL(`/api/approvals/${approvalId}/email/0`, k.url), { headers: { cookie: owner.cookie } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-security-policy") ?? "", /sandbox/);
    const html = await r.text();
    assert.match(html, /<strong>winter colours<\/strong>/);
    assert.match(html, /1 Main St, Example City/);
    assert.match(html, /unsubscribe/);
    // In the app: the card frames the HTML version and still offers Approve.
    const page = await shell(owner).render(parseHash("#/approvals"));
    const frames = findAll(page, (e) => e.tag === "iframe").map((e) => e.attrs.src);
    assert.ok(frames.includes(`/api/approvals/${approvalId}/email/0`), JSON.stringify(frames));
    assert.ok(findAll(page, (e) => e.tag === "button" && textContent(e) === "Approve").length > 0, "Approve is offered");
  });

  test("approved, each recipient gets the HTML and the text, each with the footer", async () => {
    // The template changes while the ticket waits: what goes out is what was asked for.
    await tool("save_thing", { kind: "template", id: templateId, data: { subject: "Changed", text: "Summer is here.", html: "<p>Summer is here.</p>" } });
    await approve(approvalId);
    await k.post("/test/campaigns/run", {});
    const entries = (await k.get("/test/fake-core/log?plugin=core")).body.entries as { binding: string; args: any[] }[];
    const sent = entries.filter((e) => e.binding === "OUTBOUND" && e.args[0].approvalId === approvalId).map((e) => e.args[0]);
    assert.equal(sent.length, 2);
    for (const s of sent) {
      assert.match(s.message.body, /^Hi Guest, our winter colours are in\./);
      assert.match(s.html, /<h1>Hi Guest<\/h1>/);
      assert.equal(s.message.subject, "New shades at Nail Studio");
      assert.doesNotMatch(s.html, /Summer/);
    }
  });
});

// Issue #234: a designed email (inline styles, a logo from an uploaded
// image, a styled button link) saved over MCP, shown on the card as
// designed, sent with its styles and the image's absolute public URL; the
// image goes public on approval, not before.
describe("a designed HTML email: inline styles and an uploaded logo", () => {
  const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const upload = async (contentType: string, bytes: Buffer) => {
    const r = await A.post("/assets", { contentType, data: bytes.toString("base64") }, owner);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.assetId as string;
  };
  const save = (html: string) => ({ kind: "template", name: "Designed", data: { subject: "Winter at {{ business.name }}", text: "Hi {{ contact.firstName | there }}, book your winter colours.", html } });
  const designed = (logo: string) =>
    '<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#f4f1ee"><tbody>' +
    `<tr><td align="center" style="padding:24px;background-color:#7a1f3d"><img src="asset:${logo}" alt="Nail Studio" width="120"></td></tr>` +
    '<tr><td style="padding:24px;font-family:Arial,sans-serif;color:#222222"><p>Hi {{ contact.firstName | there }},</p>' +
    '<p><a href="https://example.com/book" style="display:inline-block;padding:12px 20px;background-color:#7a1f3d;color:#ffffff;border-radius:6px;text-decoration:none">Book now</a></p></td></tr>' +
    '<tr><td align="center" style="font-size:12px;color:#777777">Nail Studio, open every day</td></tr></tbody></table>';
  let logo: string;
  let approvalId: string;
  let segmentId: string;
  let signed: string;
  let other: string;

  test("refused on save: url() in a style, an outside image, a <style> block, an unknown or non-image asset, a javascript: link", async () => {
    logo = await upload("image/png", PNG);
    const text = await upload("text/plain", Buffer.from("hello"));
    const cases: [string, RegExp][] = [
      ['<p style="background:url(https://example.com/x.png)">x</p>', /url\(\)/],
      ['<p><img src="https://example.com/logo.png" alt=""></p>', /asset:<assetId>/],
      ["<style>p{color:red}</style><p>x</p>", /<style> is not allowed/],
      ['<p><img src="asset:00000000-0000-4000-8000-000000000000" alt=""></p>', /No uploaded file/],
      [`<p><img src="asset:${text}" alt=""></p>`, /text\/plain/],
      ['<p><a href="javascript:alert(1)">x</a></p>', /https:, mailto: or tel:/],
      ['<div style="margin-bottom:-999px">x</div>', /Negative/],
    ];
    for (const [html, re] of cases) assert.match(await toolError("save_thing", save(html)), re, html);
  });

  test("saved over MCP, asked for; the card's frame shows the styles and the logo, the logo is not public yet", async () => {
    const t = await tool("save_thing", save(designed(logo)));
    const stored = (await tool("get_thing", { kind: "template", id: t.thing.id })).thing.data.html;
    assert.match(text(stored) ?? stored, new RegExp(`src="asset:${logo}"`), "stored with the asset reference");
    const tag = `de${process.pid % 1000}`;
    assert.equal((await k.post("/test/contacts/seed", { prefix: tag, count: 1, tag })).status, 200);
    const seg = await tool("save_thing", { kind: "segment", name: `Tag ${tag}`, data: { rule: { all: [{ type: "tag", tag }] } } });
    segmentId = seg.thing.id;
    const c = await tool("save_thing", { kind: "campaign", name: "Designed", data: { channel: "email", segment: seg.thing.id, template: t.thing.id } });
    approvalId = (await tool("send_campaign", { campaignId: c.thing.id })).approvalId;
    const p = (await card(approvalId)).payload;
    assert.match(p.samples[0].message.html, new RegExp(`src="${ORIGIN}/_os/a/${logo}"`));

    const r = await fetch(new URL(`/api/approvals/${approvalId}/email/0`, k.url), { headers: { cookie: owner.cookie } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-security-policy"), `default-src 'none'; img-src ${k.url.origin}/api/approvals/${approvalId}/email-images/; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox`);
    const html = await r.text();
    assert.match(html, /style="display:inline-block;padding:12px 20px;background-color:#7a1f3d;color:#ffffff;border-radius:6px;text-decoration:none" rel="noopener noreferrer">Book now<\/a>/);
    assert.match(html, /bgcolor="#f4f1ee"/);
    assert.match(html, /<body><div style="overflow:hidden"><table /, "the template sits in a clipped box before the footer");
    const src = new RegExp(`<img src="(/api/approvals/${approvalId}/email-images/${logo}\\?t=[^"]+)"`).exec(html);
    assert.ok(src, html);
    signed = src[1];
    // The frame sends no cookie: the signed link alone serves the image.
    const img = await fetch(new URL(src[1], k.url));
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
    assert.equal((await fetch(new URL(`/api/approvals/${approvalId}/email-images/${logo}?t=1.abc`, k.url))).status, 403);
    assert.equal((await pub(`/_os/a/${logo}`)).status, 404, "not public before approval");
  });

  test("text a style hides is saved, and the card's view without styles shows it", async () => {
    const t = await tool("save_thing", { ...save(`<p style="margin-left:99999px">Far away</p><p style="font-size:0.0001px">Very small</p><p><font color="#7a1f3d">Red</font><img src="asset:${logo}" alt="Logo" width="120"></p>`), name: "Hiding" });
    const c = await tool("save_thing", { kind: "campaign", name: "Hiding", data: { channel: "email", segment: segmentId, template: t.thing.id } });
    const id = (await tool("send_campaign", { campaignId: c.thing.id })).approvalId as string;
    const p = (await card(id)).payload;
    assert.match(p.samples[0].message.bareHtml, /<p>Far away<\/p><p>Very small<\/p>/, "in the payload, so in the digest");
    const r = await fetch(new URL(`/api/approvals/${id}/email/0/bare`, k.url), { headers: { cookie: owner.cookie } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-security-policy"), `default-src 'none'; img-src ${k.url.origin}/api/approvals/${id}/email-images/; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox`);
    const html = await r.text();
    assert.match(html, /<p>Far away<\/p><p>Very small<\/p><p>Red<img src="\/api\/approvals\/[^"]+\/email-images\/[^"]+" alt="Logo"><\/p>/);
    assert.doesNotMatch(html, /\s(style|bgcolor|color|align|valign|border|cellpadding|cellspacing|width|height)=|<font/);
    const page = await shell(owner).render(parseHash("#/approvals"));
    const frames = findAll(page, (e) => e.tag === "iframe").map((e) => e.attrs.src);
    assert.ok(frames.includes(`/api/approvals/${id}/email/0/bare`), JSON.stringify(frames));
    assert.equal((await A.post(`/approvals/${id}/decision`, { decision: "reject" }, owner)).status, 200);
  });

  test("a signed image link is for one ticket; a rejected campaign's image never goes public", async () => {
    other = await upload("image/png", Buffer.concat([PNG, Buffer.from([1])]));
    const t = await tool("save_thing", { ...save(`<p><img src="asset:${logo}" alt="Logo"><img src="asset:${other}" alt="Other"></p>`), name: "Other" });
    const c = await tool("save_thing", { kind: "campaign", name: "Other", data: { channel: "email", segment: segmentId, template: t.thing.id } });
    const b = (await tool("send_campaign", { campaignId: c.thing.id })).approvalId as string;
    // Ticket A's link, for the same image, on ticket B and on a page preview path.
    const token = new URL(signed, k.url).searchParams.get("t")!;
    assert.equal((await fetch(new URL(`/api/approvals/${b}/email-images/${logo}?t=${token}`, k.url))).status, 403);
    assert.equal((await fetch(new URL(`/api/pages/preview/${approvalId}/a/${logo}?t=${token}`, k.url))).status, 403);
    const r = await A.post(`/approvals/${b}/decision`, { decision: "reject" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await k.post("/test/campaigns/run", {});
    assert.equal((await pub(`/_os/a/${other}`)).status, 404, "a rejected campaign's image stays private");
  });

  test("approved: the sent email carries the styles and the absolute image URL, and the image is public", async () => {
    await approve(approvalId);
    await k.post("/test/campaigns/run", {});
    const entries = (await k.get("/test/fake-core/log?plugin=core")).body.entries as { binding: string; args: any[] }[];
    const sent = entries.filter((e) => e.binding === "OUTBOUND" && e.args[0].approvalId === approvalId).map((e) => e.args[0]);
    assert.equal(sent.length, 1);
    assert.match(sent[0].html, new RegExp(`<img src="${ORIGIN}/_os/a/${logo}" alt="Nail Studio" width="120">`));
    assert.match(sent[0].html, /style="padding:24px;background-color:#7a1f3d"/);
    assert.match(sent[0].html, /<a href="https:\/\/example\.com\/book" style="display:inline-block;/);
    assert.match(sent[0].message.body, /^Hi Guest, book your winter colours\./);
    assert.equal((await pub(`/_os/a/${logo}`)).status, 200, "public once approved");
    assert.equal((await pub(`/_os/a/${other}`)).status, 404, "only the approved campaign's images");
  });
});

describe("a plugin's View", () => {
  const plugin = `viewer${process.pid % 1000}`;
  test("sanitized HTML with no script and no network; an unsafe view is not shown; roles", async () => {
    const b = bundle({ name: plugin, contractVersion: "0.5", scopes: [] });
    const m = JSON.parse(b["manifest.json"]);
    m.actions = [
      { name: "render", kind: "query", description: "The preview.", inputSchema: OPEN_INPUT },
      { name: "renderBad", kind: "query", description: "A preview with a script.", inputSchema: OPEN_INPUT },
    ];
    b["manifest.json"] = JSON.stringify(m);
    b["ui.json"] = JSON.stringify({ contractVersion: "0.5", pages: [{ id: "home", title: "Home", components: [{ type: "View", id: "preview", title: "Preview", source: "render" }, { type: "View", id: "bad", title: "Bad", source: "renderBad" }] }] });
    b["worker.ts"] = `export default { actions: { async render() { return { html: "<p>Hello <b>there</b></p>" }; }, async renderBad() { return { html: '<p>Hi</p><script>fetch("https://example.com/leak")</script>' }; } } };`;
    const res = await k.post("/test/plugins/install", { bundle: b });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await approve(res.body.ticket.approvalId);
    const get = (id: string, as?: Session) => fetch(new URL(`/api/plugins/${plugin}/views/${id}`, k.url), { headers: as ? { cookie: as.cookie } : {} });
    for (const as of [owner, staff]) {
      const r = await get("preview", as);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'self'; sandbox");
      assert.match(await r.text(), /<p>Hello <b>there<\/b><\/p>/);
    }
    const bad = await get("bad", owner);
    assert.equal(bad.status, 200);
    const badHtml = await bad.text();
    assert.doesNotMatch(badHtml, /script/);
    assert.match(badHtml, /could not be shown/);
    assert.equal((await get("nope", owner)).status, 404);
    assert.equal((await get("preview")).status, 401);
    // In the app: the frame is a preview frame, with no script allowed.
    const page = await shell(owner).render(parseHash(`#/plugins/${plugin}/home`));
    const frame = findAll(page, (e) => e.tag === "iframe")[0];
    assert.equal(frame?.attrs.src, `/api/plugins/${plugin}/views/preview`);
    assert.equal(frame?.attrs.sandbox, "");
  });
});

describe("forms, pages and automations with no plugin", () => {
  const formId = `join${process.pid % 1000}`;
  const path = `/join-${process.pid % 1000}`;
  let pageId: string;

  test("an AI client makes and changes a form, a page and an automation", async () => {
    const f = await tool("save_thing", {
      kind: "form",
      name: "Join",
      data: { formId, title: "Join us", fields: [{ name: "name", type: "text", label: "Your name", maxLength: 100, contactField: "name" }, { name: "email", type: "email", label: "Email", contactField: "email" }] },
    });
    const changed = await tool("save_thing", { kind: "form", id: f.thing.id, data: { submitLabel: "Join" }, revision: f.thing.revision });
    assert.equal(changed.thing.revision, f.thing.revision + 1);
    assert.match(await toolError("save_thing", { kind: "form", id: f.thing.id, data: { title: "Stale" }, revision: f.thing.revision }), /changed/);
    const p = await tool("save_thing", { kind: "page", name: "Join", data: { path, title: "Join", html: `<h1>Join</h1><os-form ref="${formId}"></os-form>` } });
    pageId = p.thing.id;
    await tool("save_thing", { kind: "page", id: pageId, data: { title: "Join the studio" } });
    const t = await tool("save_thing", { kind: "template", name: "Welcome", data: { text: "Welcome to {{ business.name }}." } });
    const a = await tool("save_thing", { kind: "automation", name: "Welcome", data: { trigger: { event: "form.submitted", form: formId }, steps: [{ sleep: "1 day" }, { send: t.thing.id, channel: "email" }] } });
    const a2 = await tool("save_thing", { kind: "automation", id: a.thing.id, data: { steps: [{ send: t.thing.id, channel: "email" }] } });
    assert.equal(JSON.stringify(a2.thing.data.steps).match(/"send"/g)?.length, 1);
    assert.ok(!JSON.stringify(a2.thing.data.steps).includes("sleep"));
    const listed = await tool("list_things", { kind: "form" });
    assert.ok(listed.things.some((x: { id: string }) => x.id === f.thing.id));
  });

  test("Staff reads the store but cannot change it", async () => {
    assert.equal((await A.get("/store/form", staff)).status, 200);
    const r = await A.post("/store/form", { name: "No", data: { formId: "no", fields: [] } }, staff);
    assert.equal(r.status, 403);
  });

  test("the page is published after sign-off, and its core form takes a post", async () => {
    const r = await tool("publish_page", { pageId });
    await approve(r.approvalId);
    const page = await pub(path);
    assert.equal(page.status, 200, page.text);
    assert.match(page.text, new RegExp(`action="${ORIGIN}/_os/f/core/${formId}"`));
    const token = /name="_os_t" value="([^"]+)"/.exec(page.text)?.[1];
    assert.ok(token);
    await new Promise((res) => setTimeout(res, 3100));
    const email = `join-${process.pid}@example.com`;
    const post = await pub(`/_os/f/core/${formId}`, { method: "POST", ip: "198.51.100.7", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _os_t: token, _os_hp: "", name: "Pat", email }).toString() });
    assert.equal(post.status, 200, post.text);
    const found = await A.get(`/contacts?text=${encodeURIComponent(email)}`, owner);
    assert.ok((found.body.contacts as { email: string }[]).some((c) => c.email === email));
  });
});

describe("a plugin adds a field to templates", () => {
  const plugin = `shades${process.pid % 1000}`;
  test("installed, its field shows in the app and over MCP, and only it may set it", async () => {
    const b = bundle({ name: plugin, contractVersion: "0.5", scopes: ["store.write"], actions: ["call"] });
    const m = JSON.parse(b["manifest.json"]);
    m.store = { fields: [{ kind: "template", name: "season", title: "Season", type: "choice", options: ["winter", "summer"] }] };
    b["manifest.json"] = JSON.stringify(m);
    b["worker.ts"] = `export default { actions: { async call(input: any, ctx: any) { try { return { ok: true, value: await ctx.env.STORE[input.o.method](...input.o.args) }; } catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; } } } };`;
    const res = await k.post("/test/plugins/install", { bundle: b });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await approve(res.body.ticket.approvalId);

    const kinds = (await A.get("/kinds", owner)).body.kinds as { name: string; fields: { name: string; plugin?: string }[] }[];
    assert.ok(kinds.find((x) => x.name === "template")!.fields.some((f) => f.name === "season" && f.plugin === plugin));
    const overMcp = (await tool("list_kinds", {})).kinds as typeof kinds;
    assert.ok(overMcp.find((x) => x.name === "template")!.fields.some((f) => f.name === "season" && f.plugin === plugin));

    const t = await tool("save_thing", { kind: "template", name: "Seasonal", data: { text: "Hello." } });
    const call = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { method: "save", args: ["template", { id: t.thing.id, data: { [`${plugin}.season`]: "winter" } }] } } });
    assert.equal(call.status, 200, JSON.stringify(call.body));
    assert.equal(call.body.result.ok, true, JSON.stringify(call.body.result));
    const read = await tool("get_thing", { kind: "template", id: t.thing.id });
    assert.equal(read.thing.data[`${plugin}.season`], "winter");
    // In the app: the editor shows the plugin's field, named as the plugin's.
    const editor = textContent(await shell(owner).render(parseHash(`#/store/template/${t.thing.id}`)));
    assert.match(editor, new RegExp(`Season \\(from ${plugin}\\)`));
    // Not the template's own text: that is the workspace's.
    const refused = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { method: "save", args: ["template", { id: t.thing.id, data: { text: "Changed." } }] } } });
    assert.equal(refused.body.result.ok, false);
    const renamed = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { method: "save", args: ["template", { id: t.thing.id, name: "Mine now" }] } } });
    assert.equal(renamed.body.result.ok, false, JSON.stringify(renamed.body.result));
    assert.equal(text((await tool("get_thing", { kind: "template", id: t.thing.id })).thing.data.text), "Hello.");

    // Not another plugin's kind, nor another plugin's field, even on create.
    const other = `notes${process.pid % 1000}`;
    const ob = bundle({ name: other, contractVersion: "0.5", scopes: ["store.write"] });
    const om = JSON.parse(ob["manifest.json"]);
    om.store = { kinds: [{ name: "note", title: "Note", plural: "Notes", fields: [{ name: "body", title: "Body", type: "text" }] }], fields: [{ kind: "template", name: "tone", title: "Tone", type: "text" }] };
    ob["manifest.json"] = JSON.stringify(om);
    const oi = await k.post("/test/plugins/install", { bundle: ob });
    assert.equal(oi.status, 202, JSON.stringify(oi.body));
    await approve(oi.body.ticket.approvalId);
    const saveAs = async (args: unknown[]) => (await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { method: "save", args } } })).body.result;
    const theirKind = await saveAs([`${other}.note`, { name: "Mine", data: { body: "x" } }]);
    assert.equal(theirKind.ok, false, JSON.stringify(theirKind));
    assert.match(theirKind.error, /another plugin's kind/);
    const theirField = await saveAs(["template", { name: "New", data: { text: "Hi.", [`${other}.tone`]: "warm" } }]);
    assert.equal(theirField.ok, false, JSON.stringify(theirField));
    assert.match(theirField.error, /another plugin's field/);
    const mine = await saveAs(["template", { name: "Mine", data: { text: "Hi.", [`${plugin}.season`]: "summer" } }]);
    assert.equal(mine.ok, true, JSON.stringify(mine));
  });
});
