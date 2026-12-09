// The pages plugin's own tests (docs/contract.md section 13; docs/public.md
// section 9a, issue #80). One real kernel in Wrangler's local runtime, run
// under its own Worker name in a private dev registry, and a stand-in
// business site that wears the real forwarding snippet and binds to the
// kernel's PublicSite entrypoint (scripts/fixtures/site-snippet-worker.ts,
// as in scripts/site-snippet.test.ts). Visitors reach published pages and
// forms only through that site.
//
// The end-to-end test is the issue's "done when": over MCP an AI client
// drafts a page, checks it and asks to publish; the Owner approves in the
// inbox; the page serves through the site; a form submission reaches the
// contact and the timeline. Sample data is fake and uses example.test.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { unstable_startWorker } from "wrangler";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { pluginTestKernel, type PluginTestKernel } from "../../../scripts/plugin-test-kit.ts";

const ORIGIN = "https://example.com";
const WORKER = `opensignoff-pages-plugin-test-${process.pid}`;
// Written out here, not read from manifest.json, so a changed form or
// consent text fails this test until it is changed on purpose.
const CONSENT = "Send me the newsletter by email.";
const IDENTITY = "Example Salon, 1 Main St, Example City. You can unsubscribe at any time.";

const registry = mkdtempSync(join(tmpdir(), "opensignoff-registry-"));
let t: PluginTestKernel;
let site: Awaited<ReturnType<typeof unstable_startWorker>>;
let siteUrl: string;
let ai: Client;

before(async () => {
  t = await pluginTestKernel("pages", { vars: { PUBLIC_ORIGIN: ORIGIN }, workerName: WORKER, registry });
  // A page with a consent form is refused until the business identity is set.
  assert.equal((await t.A.post("/settings/business", { name: "Example Salon", address: "1 Main St, Example City" }, t.owner)).status, 200);
  await t.install();
  site = await unstable_startWorker({
    config: fileURLToPath(new URL("../../../scripts/fixtures/site-snippet-worker.jsonc", import.meta.url)),
    bindings: { SIGNOFF: { type: "service", service: WORKER, entrypoint: "PublicSite" }, MODE: { type: "plain_text", value: "" } },
    dev: { registry, server: { hostname: "127.0.0.1", port: 0 }, inspector: false, watch: false, persist: false, logLevel: "warn" },
  } as unknown as Parameters<typeof unstable_startWorker>[0]);
  await site.ready;
  siteUrl = (await site.url).origin;
  // The Owner's own AI client, connected with an MCP token.
  const tok = await t.A.post("/mcp/tokens", { userId: t.owner.user.id, label: "pages-plugin-test" }, t.owner);
  assert.equal(tok.status, 201, JSON.stringify(tok.body));
  ai = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await ai.connect(new StreamableHTTPClientTransport(new URL("/mcp", t.k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
});

after(async () => {
  await ai?.close();
  await site?.dispose();
  await t?.stop();
  rmSync(registry, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// A tool call over MCP. call_plugin_action wraps the plugin's result as
// untrusted data; `value` is that result.
async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const r = (await ai.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content.map((c) => c.text).join("");
  assert.notEqual(r.isError, true, `${name}: ${text}`);
  return JSON.parse(text);
}
async function viaMcp(action: string, input: Record<string, unknown>): Promise<any> {
  const out = await tool("call_plugin_action", { plugin: "pages", action, input });
  assert.equal(out.result.kind, "untrusted_data");
  assert.equal(out.result.source, "plugin");
  return out.result.value;
}

// A visitor's request through the business site.
const visit = (path: string, init: RequestInit = {}) => fetch(siteUrl + path, { redirect: "manual", ...init });

const tokenIn = (html: string) => /name="_os_t" value="([^"]+)"/.exec(html)?.[1];

// Loads the page as a visitor, waits past the kernel's 3-second minimum, and
// posts the form on it.
async function submit(path: string, formId: string, fields: Record<string, string>): Promise<Response> {
  const page = await visit(path);
  assert.equal(page.status, 200);
  const token = tokenIn(await page.text());
  assert.ok(token, "the served page carries a render token");
  await new Promise((r) => setTimeout(r, 3100));
  return visit(`/_os/f/pages/${formId}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _os_t: token, _os_hp: "", ...fields }).toString(),
  });
}

async function contactByEmail(email: string) {
  const r = await t.A.get(`/contacts?text=${encodeURIComponent(email)}`, t.owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (r.body.contacts as { id: string; email: string | null }[]).find((c) => c.email === email);
}

const manifest = () => {
  const r = validateBundle(t.bundle);
  assert.ok(r.ok && r.manifest);
  return r.manifest;
};

let n = 0;
const freshPath = (stem: string) => `/${stem}-${process.pid % 1000}-${++n}`;

// ---------------------------------------------------------------------------
// The bundle
// ---------------------------------------------------------------------------

describe("pages: the bundle", () => {
  test("is a valid contract 0.2 bundle, and tests/ is not part of it", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
    assert.equal(manifest().contractVersion, "0.2");
    assert.ok(Object.keys(t.bundle).every((f) => !f.startsWith("tests/")));
    assert.ok(Object.keys(t.bundle).every((f) => !f.endsWith(".html")), "pages are runtime data, not bundle files");
  });

  test("asks only for the scopes it uses: publishing waits for sign-off; no CRM scope, so the kernel alone writes contacts from forms", () => {
    assert.deepEqual([...manifest().scopes].sort(), ["events.emit", "forms.collect", "pages.publish"]);
    assert.deepEqual(
      manifest().actions.map((a) => [a.name, a.kind]),
      [
        ["saveDraft", "command"],
        ["listDrafts", "query"],
        ["getDraft", "query"],
        ["checkDraft", "command"],
        ["requestPublish", "command"],
        ["unpublish", "command"],
      ],
    );
    assert.equal((manifest().actions.find((a) => a.name === "unpublish") as { destructive?: boolean } | undefined)?.destructive, true);
  });

  test("declares a contact form and a newsletter form with marketing consent, each with its event and no thank-you path", () => {
    const forms = manifest().public?.forms ?? [];
    assert.deepEqual(forms, [
      {
        id: "contact",
        title: "Contact us",
        submitLabel: "Send",
        fields: [
          { name: "name", type: "text", label: "Your name", required: true, maxLength: 100, contactField: "name" },
          { name: "email", type: "email", label: "Email", contactField: "email" },
          { name: "phone", type: "tel", label: "Phone", contactField: "phone" },
          { name: "message", type: "textarea", label: "Message", required: true, maxLength: 2000 },
        ],
        tags: ["website-contact"],
        event: "pages.contact_submitted",
      },
      {
        id: "newsletter",
        title: "Newsletter",
        submitLabel: "Sign up",
        fields: [{ name: "email", type: "email", label: "Email", required: true, contactField: "email" }],
        tags: ["newsletter"],
        consent: { purpose: "marketing", text: CONSENT },
        event: "pages.newsletter_signup",
      },
    ]);
    assert.deepEqual(manifest().events?.emits?.map((e) => e.type), ["pages.contact_submitted", "pages.newsletter_signup"]);
  });
});

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

describe("pages: drafts", () => {
  test("is listed with its pages for Staff", async () => {
    const ui = await t.A.get("/plugins/pages/ui", t.staff);
    assert.equal(ui.status, 200, JSON.stringify(ui.body));
    assert.deepEqual(ui.body.ui.pages.map((p: any) => p.id), ["drafts", "edit"]);
    // Only saveDraft has a form: the shell's Form reports "Saved." for any
    // answer that is not an error, so a refused publish or take-down would
    // look done. Those run over MCP, and pages come down from the Pages view.
    const forms = ui.body.ui.pages.flatMap((p: any) => p.components.filter((c: any) => c.type === "Form").map((c: any) => c.action));
    assert.deepEqual(forms, ["saveDraft"]);
  });

  test("saveDraft keeps every version; saving the same content again makes none; getDraft reads any version; listDrafts shows the newest", async () => {
    const path = freshPath("offers");
    const v1 = await t.act("saveDraft", { path, title: "Offers", html: "<h1>Offers</h1>" });
    assert.deepEqual(v1, { path, version: 1, forms: [], unchanged: false });
    assert.deepEqual(await t.act("saveDraft", { path, title: "Offers", html: "<h1>Offers</h1>" }), { path, version: 1, forms: [], unchanged: true });
    const v2 = await t.act("saveDraft", { path, title: "Offers", description: "This week", html: `<h1>Offers</h1><os-form ref="contact"></os-form>`, css: "h1 { color: teal; }" });
    assert.deepEqual(v2, { path, version: 2, forms: ["contact"], unchanged: false });

    const now = await t.act("getDraft", { path });
    assert.equal(now.ok, true);
    assert.deepEqual(now.draft, { path, title: "Offers", description: "This week", html: `<h1>Offers</h1><os-form ref="contact"></os-form>`, css: "h1 { color: teal; }", version: 2, forms: ["contact"], savedAt: now.draft.savedAt, savedBy: t.staff.user.id });
    assert.deepEqual(now.versions.map((v: any) => v.version), [2, 1]);
    assert.equal(now.live, null);
    assert.deepEqual(now.publishRequests, []);
    const old = await t.act("getDraft", { path, version: 1 });
    assert.equal(old.draft.html, "<h1>Offers</h1>");
    assert.equal(old.draft.css, undefined);

    const row = (await t.act("listDrafts", {})).rows.find((r: any) => r.path === path);
    assert.deepEqual({ ...row, updatedAt: typeof row.updatedAt }, { path, title: "Offers", version: 2, forms: "contact", status: "draft", updatedAt: "string" });
  });

  test("a draft that does not exist is a problem, not a crash", async () => {
    const path = freshPath("nothing");
    for (const action of ["getDraft", "checkDraft", "requestPublish"]) {
      assert.deepEqual(await t.act(action, { path }), { ok: false, problems: [{ code: "draft.unknown", message: `There is no draft at ${path}. Save one with saveDraft first.`, where: "path" }] }, action);
    }
    await t.act("saveDraft", { path, title: "X", html: "<p>x</p>" });
    assert.equal((await t.act("checkDraft", { path, version: 7 })).problems[0].code, "draft.version-unknown");
  });

  test("checkDraft passes the kernel's problems through, refused not stripped, and queues nothing", async () => {
    const path = freshPath("bad");
    await t.act("saveDraft", { path, title: "Bad", html: `<p>Hi</p><script>alert(1)</script><a href="javascript:alert(1)">x</a>` });
    const before = (await t.approvals()).length;
    const r = await t.act("checkDraft", { path });
    assert.equal(r.ok, false);
    assert.equal(r.version, 1);
    assert.ok(r.problems.length >= 2, JSON.stringify(r.problems));
    assert.ok(r.problems.every((p: any) => typeof p.code === "string" && typeof p.message === "string" && typeof p.where === "string"));
    const p = await t.act("requestPublish", { path });
    assert.equal(p.ok, false);
    assert.deepEqual(p.problems, r.problems, "the same problems, and no ticket");
    assert.equal((await t.approvals()).length, before);
    assert.deepEqual((await t.act("getDraft", { path })).publishRequests, []);
  });

  test("checkDraft on a good draft gives the serialized document and a signed-in preview the person who ran it can open", async () => {
    const path = freshPath("good");
    await t.act("saveDraft", { path, title: "Good", html: `<h1>Good &amp; fine</h1><os-form ref="contact"></os-form>`, css: "h1 { color: teal; }" }, t.owner);
    const r = await t.act("checkDraft", { path }, t.owner);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.html, /^<!doctype html>/i);
    assert.ok(r.html.includes("<h1>Good &amp; fine</h1>"));
    assert.ok(r.html.includes(`action="${ORIGIN}/_os/f/pages/contact"`), "the kernel rendered the declared form");
    assert.equal(r.previewPath, `/api/pages/preview/p/${r.previewId}`);
    const preview = await t.A.get(`/pages/preview/p/${r.previewId}`, t.owner);
    assert.equal(preview.status, 200);
    assert.ok(String(preview.body).includes("<h1>Good &amp; fine</h1>"));
  });

  test("negative: input the manifest does not allow is refused before the plugin runs", async () => {
    for (const [action, input, path] of [
      ["saveDraft", { path: "/x", title: "X" }, ""],
      ["saveDraft", { path: "/x", title: "X", html: "<p>x</p>", script: "y" }, "/script"],
      ["saveDraft", { path: "/x", title: "", html: "<p>x</p>" }, "/title"],
      ["requestPublish", { path: "/x", version: 0 }, "/version"],
      ["unpublish", {}, ""],
    ] as const) {
      const r = await t.tryAct(action, input);
      assert.equal(r.status, 400, `${action} ${JSON.stringify(input)}`);
      assert.equal(r.body.error.code, "input.invalid");
      assert.ok(r.body.error.issues.some((i: any) => i.path === path), JSON.stringify(r.body.error.issues));
    }
  });
});

// ---------------------------------------------------------------------------
// End to end: MCP, the Owner's sign-off, the site, a form submission
// ---------------------------------------------------------------------------

describe("pages: end to end", () => {
  const contactPath = freshPath("contact");
  const newsPath = freshPath("news");
  let contactApproval = "";

  test("over MCP the AI drafts a page, checks it and asks to publish; nothing is public before the Owner approves", async () => {
    const saved = await viaMcp("saveDraft", {
      path: contactPath,
      title: "Contact the salon",
      description: "Ask us anything.",
      html: `<main><h1>Get in touch</h1><p>We answer within a day.</p><os-form ref="contact"></os-form></main>`,
      css: "main { max-width: 40rem; margin: 0 auto; }",
    });
    assert.deepEqual(saved, { path: contactPath, version: 1, forms: ["contact"], unchanged: false });
    const checked = await viaMcp("checkDraft", { path: contactPath });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    const asked = await viaMcp("requestPublish", { path: contactPath });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    assert.equal(asked.status, "pending_approval");
    assert.equal(asked.version, 1);
    contactApproval = asked.approvalId;

    // The ticket is in the Owner's inbox with the exact page, and the site
    // does not serve it yet.
    const card = (await t.A.get(`/approvals/${contactApproval}`, t.owner)).body.approval;
    assert.equal(card.state, "pending");
    assert.equal(card.scope, "pages.publish");
    assert.equal(card.payload.kind, "page_publish");
    assert.equal(card.payload.url, `${ORIGIN}${contactPath}`);
    assert.equal(card.payload.document, checked.html, "the card holds the document the check showed");
    assert.equal(card.payload.live, null, "a new page");
    assert.deepEqual(card.payload.forms.map((f: any) => f.id), ["contact"]);
    const early = await visit(contactPath);
    assert.equal(early.status, 404);
    assert.equal(await early.text(), "site 404");
    assert.deepEqual((await viaMcp("getDraft", { path: contactPath })).publishRequests.map((r: any) => [r.approvalId, r.version]), [[contactApproval, 1]]);
  });

  test("the Owner approves in the inbox, and the page serves through the business site", async () => {
    const r = await t.decide(contactApproval, "approve");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    const res = await visit(contactPath);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes("<h1>Get in touch</h1>"));
    assert.ok(html.includes(`action="${ORIGIN}/_os/f/pages/contact"`));
    assert.match(res.headers.get("content-security-policy") ?? "", /sandbox allow-forms/);
    assert.equal(res.headers.get("set-cookie"), null);
    const listed = await tool("list_public_pages", { plugin: "pages" });
    assert.ok(listed.pages.some((p: any) => p.path === contactPath && p.url === `${ORIGIN}${contactPath}`));
    assert.equal((await viaMcp("listDrafts", {})).rows.find((x: any) => x.path === contactPath).status, "live");
  });

  test("a contact form submission creates the contact with the form's tag and a timeline entry; a later one never adds a phone to it", async () => {
    const email = `visitor-${process.pid}@example.test`;
    const res = await submit(contactPath, "contact", { name: "Sample Visitor", email, phone: "", message: "Do you do gel refills on Sundays?" });
    assert.equal(res.status, 200, await res.clone().text());
    const c = await contactByEmail(email);
    assert.ok(c, "the submission reached the contact list");
    const { contact, history } = await t.contact(c.id);
    assert.equal(contact.name.text, "Sample Visitor");
    assert.equal(contact.phone, null);
    assert.deepEqual(contact.tags, ["website-contact"]);
    const entry = history.find((h) => h.kind === "form.submitted");
    assert.ok(entry, JSON.stringify(history));
    assert.equal(entry.source, "pages");
    assert.equal(entry.data.kind, "untrusted_data");
    assert.equal(entry.data.value.formId, "contact");
    assert.equal(entry.data.value.pagePath, contactPath);
    assert.equal(entry.data.value.values.message, "Do you do gel refills on Sundays?");

    // Owner answer a19: a matched contact's email and phone are never filled
    // from a public form; the new phone goes to the timeline entry only.
    const again = await submit(contactPath, "contact", { name: "Someone Else", email, phone: "+15550100777", message: "Second message" });
    assert.equal(again.status, 200);
    const after = await t.contact(c.id);
    assert.equal(after.contact.phone, null);
    assert.equal(after.contact.name.text, "Sample Visitor");
    const second = after.history.find((h) => h.kind === "form.submitted" && h.data.value.values.message === "Second message");
    assert.ok(second.data.value.differences.some((d: string) => d.startsWith("submitted phone ")), JSON.stringify(second.data.value.differences));
  });

  test("a newsletter page with consent: published after sign-off, and a ticked box stores the exact text shown", async () => {
    await viaMcp("saveDraft", { path: newsPath, title: "Newsletter", html: `<h1>Monthly news</h1><os-form ref="newsletter"></os-form>` });
    const asked = await viaMcp("requestPublish", { path: newsPath });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    const card = (await t.A.get(`/approvals/${asked.approvalId}`, t.owner)).body.approval;
    assert.deepEqual(card.payload.businessIdentity, { name: "Example Salon", address: "1 Main St, Example City" });
    assert.ok(card.payload.document.includes(CONSENT));
    assert.equal((await t.decide(asked.approvalId, "approve")).status, 200);

    const email = `reader-${process.pid}@example.test`;
    const res = await submit(newsPath, "newsletter", { email, _os_consent: "yes" });
    assert.equal(res.status, 200, await res.clone().text());
    const c = await contactByEmail(email);
    assert.ok(c);
    assert.deepEqual((await t.contact(c.id)).contact.tags, ["newsletter"]);
    const consents = (await t.k.get(`/test/forms/consents?contactId=${c.id}`)).body.consents;
    assert.equal(consents.length, 1);
    assert.equal(consents[0].text, `${CONSENT}\n${IDENTITY}`);
    assert.equal(consents[0].plugin, "pages");
    assert.equal(consents[0].form_id, "newsletter");

    // Unticked: the contact is still created, with no consent record.
    const other = `quiet-${process.pid}@example.test`;
    assert.equal((await submit(newsPath, "newsletter", { email: other })).status, 200);
    const q = await contactByEmail(other);
    assert.ok(q);
    assert.deepEqual((await t.k.get(`/test/forms/consents?contactId=${q.id}`)).body.consents, []);
  });

  test("an edit to the live page is a new sign-off with the live page on the card; the live page stays until it is approved; an earlier version can be asked for again", async () => {
    await viaMcp("saveDraft", { path: contactPath, title: "Contact the salon", html: `<main><h1>Write to us</h1><os-form ref="contact"></os-form></main>` });
    const edit = await viaMcp("requestPublish", { path: contactPath });
    assert.equal(edit.ok, true, JSON.stringify(edit));
    assert.equal(edit.version, 2);
    const card = (await t.A.get(`/approvals/${edit.approvalId}`, t.owner)).body.approval;
    assert.ok(card.payload.live.fragment.includes("Get in touch"), "the card compares against what is live");
    assert.ok((await (await visit(contactPath)).text()).includes("Get in touch"), "still the approved page");
    assert.equal((await t.decide(edit.approvalId, "reject")).status, 200);

    const back = await viaMcp("requestPublish", { path: contactPath, version: 1 });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.version, 1);
    assert.equal((await t.decide(back.approvalId, "reject")).status, 200);
  });

  test("Staff cannot take a page down through the plugin; the Owner can, at once, and the draft is kept", async () => {
    const refused = await t.act("unpublish", { path: contactPath });
    assert.deepEqual(refused, { ok: false, problems: [{ code: "role.not-allowed", message: "Only an Owner or a Marketer can take a page down.", where: "actor" }] });
    assert.equal((await visit(contactPath)).status, 200);

    assert.deepEqual(await viaMcp("unpublish", { path: contactPath }), { ok: true, path: contactPath });
    const gone = await visit(contactPath);
    assert.equal(gone.status, 404);
    assert.equal(await gone.text(), "site 404");
    assert.equal((await viaMcp("listDrafts", {})).rows.find((x: any) => x.path === contactPath).status, "draft");
    assert.equal((await viaMcp("getDraft", { path: contactPath })).draft.version, 2);
    assert.deepEqual(await viaMcp("unpublish", { path: contactPath }), { ok: false, problems: [{ code: "page.not-live", message: `This plugin has no live page at ${contactPath}.`, where: "path" }] });
  });

  test("roll back: approving an earlier version in the inbox (with the digest of the card shown) serves that version through the site again", async () => {
    const path = freshPath("rollback");
    await viaMcp("saveDraft", { path, title: "Hours", html: "<h1>Open Monday to Friday</h1>" });
    const v1 = await viaMcp("requestPublish", { path });
    assert.equal(v1.ok, true, JSON.stringify(v1));
    assert.equal((await t.decide(v1.approvalId, "approve")).status, 200);
    await viaMcp("saveDraft", { path, title: "Hours", html: "<h1>Open every day</h1>" });
    const v2 = await viaMcp("requestPublish", { path });
    assert.equal(v2.version, 2);
    assert.equal((await t.decide(v2.approvalId, "approve")).status, 200);
    assert.ok((await (await visit(path)).text()).includes("Open every day"));

    const back = await viaMcp("requestPublish", { path, version: 1 });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.version, 1);
    const card = (await t.A.get(`/approvals/${back.approvalId}`, t.owner)).body.approval;
    assert.ok(card.payload.live.fragment.includes("Open every day"), "the card compares against version 2, live now");
    assert.ok(card.payload.document.includes("Open Monday to Friday"));
    const r = await t.decide(back.approvalId, "approve");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");

    const res = await visit(path);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes("<h1>Open Monday to Friday</h1>"), "version 1 is served again");
    assert.ok(!html.includes("Open every day"));
    const listed = await viaMcp("getDraft", { path });
    assert.equal(listed.draft.version, 2, "the drafts are unchanged: version 2 is still the newest draft");
    assert.equal(listed.live.title, "Hours");

    // A Marketer may take it down through the plugin (the allowlist).
    const marketer = await t.A.addUser(t.owner, "marketer", `marketer-${process.pid}@example.test`);
    assert.deepEqual(await t.act("unpublish", { path }, marketer), { ok: true, path });
    assert.equal((await visit(path)).status, 404);
  });
});

// ---------------------------------------------------------------------------
// unpublish: who may take a page down (an allowlist, issue #111)
// ---------------------------------------------------------------------------

describe("pages: unpublish allowlist", () => {
  // The handler itself, loaded the way Node runs it (its imports are type
  // only). Imported by URL so the plugin-tests tsconfig does not type-check
  // the bundle, which resolves the contract through the bundler's alias.
  let pagesPlugin: any;
  before(async () => {
    pagesPlugin = (await import(new URL("../worker.ts", import.meta.url).href)).default;
  });
  const refused = { ok: false, problems: [{ code: "role.not-allowed", message: "Only an Owner or a Marketer can take a page down.", where: "actor" }] };
  // A context with no live page; the guard runs before it is read.
  function ctx(actor?: { userId: string; role: string }) {
    const calls: string[] = [];
    return {
      calls,
      ctx: {
        ...(actor ? { actor } : {}),
        sql: { exec: () => ({ toArray: () => [] }) },
        env: { PAGES: { list: async () => (calls.push("list"), []), unpublish: async () => void calls.push("unpublish") } },
      } as any,
    };
  }

  test("a call with no actor, Staff or an unknown role is refused before the kernel is asked", async () => {
    for (const actor of [undefined, { userId: "u", role: "staff" }, { userId: "u", role: "" }, { userId: "u", role: "Owner" }]) {
      const c = ctx(actor);
      assert.deepEqual(await pagesPlugin.actions.unpublish({ path: "/x" }, c.ctx), refused, JSON.stringify(actor));
      assert.deepEqual(c.calls, [], JSON.stringify(actor));
    }
  });

  test("an Owner or a Marketer passes the guard (here: no page is live)", async () => {
    for (const role of ["owner", "marketer"]) {
      const c = ctx({ userId: "u", role });
      const r = (await pagesPlugin.actions.unpublish({ path: "/x" }, c.ctx)) as any;
      assert.equal(r.problems[0].code, "page.not-live", role);
      assert.ok(!c.calls.includes("unpublish"));
    }
  });

  test("a refusal from the kernel's own check (issue #109) is passed on, not reported as done", async () => {
    const kernelRefusal = { ok: false, problems: [{ code: "role.not-allowed", message: "Only an Owner or a Marketer can take a page down. This action was not run by one.", where: "actor" }] };
    const c = {
      actor: { userId: "u", role: "marketer" },
      sql: { exec: () => ({ toArray: () => [] }) },
      env: { PAGES: { list: async () => [{ path: "/x", title: "X", publishedAt: "2026-12-09T00:00:00.000Z" }], unpublish: async () => kernelRefusal } },
    } as any;
    assert.deepEqual(await pagesPlugin.actions.unpublish({ path: "/x" }, c), kernelRefusal);
  });
});
