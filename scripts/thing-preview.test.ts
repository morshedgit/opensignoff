// Issues #242 and #248 (docs/store.md section 8): a kind's main View
// (detail.view since issue #301, which replaced the kind's preview with no
// alias), served for one thing in a sandboxed frame under the View's CSP;
// the core renders no html field and keeps no drafts; get_thing gives a
// link to the screen.
// Issue #245 (docs/store.md section 1): a kind's menu section and list, as
// the validator checks them and GET /api/kinds gives them, and a row action
// that runs the plugin's action with the thing's id.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { database } from "../worker/kernel/schema.ts";
import { fakeD1 } from "./fake-d1.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

// Issue #428 (F-09): a View loads images and fonts only from the app's own
// file route and data:, and styles only inline or as data:.
const CSP = () => `sandbox; default-src 'none'; img-src ${k.url.origin}/api/files/ data:; style-src 'unsafe-inline' data:; font-src ${k.url.origin}/api/files/ data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`;
const SAVED = `<!DOCTYPE html><html><head><style>p { color: #0a7; }</style></head><body><p>Hello <img src="https://example.com/logo.png"></p></body></html>`;

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
let mcp: Client;

const input = { type: "object", additionalProperties: false, properties: { id: { type: "string" } } };
function letters(o: { view?: string; views?: boolean; preview?: string } = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "letters",
      displayName: "Letters",
      version: "1.0.0",
      description: "Letters with an HTML body.",
      author: { name: "morshedgit" },
      scopes: ["store.write"],
      store: {
        kinds: [
          { name: "letter", title: "Letter", plural: "Letters", ...(o.view ? { detail: { view: o.view } } : {}), ...(o.preview ? { preview: o.preview } : {}), fields: [{ name: "body", title: "Body", type: "html", required: true }] },
          { name: "tag", title: "Tag", plural: "Tags", detail: { summary: ["label"] }, fields: [{ name: "label", title: "Label", type: "text", required: true }] },
          { name: "draft", title: "Draft", plural: "Drafts", fields: [{ name: "body", title: "Body", type: "html", required: true }] },
        ],
      },
      actions: [{ name: "sample", kind: "query", description: "A letter with sample values.", inputSchema: input }],
    }),
    // The View sits in a Section (issue #260): the kernel finds it there.
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: o.views === false ? [] : [{ id: "look", title: "Look", components: [{ type: "Section", id: "more", title: "More", components: [{ type: "View", id: "sample", title: "Sample", source: "sample" }] }] }] }),
    "worker.ts": `export default { actions: { async sample(i: { id?: string }, ctx: any) {
      if (!i.id) return { html: "<p>No letter</p>" };
      const t = await ctx.env.STORE.get("letters.letter", i.id);
      return { html: "<section>Sample for " + i.id + ": " + t.data.body.replace("Hello", "Hello Ann") + "</section>" };
    } } };`,
  };
}

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
  const res = await k.post("/test/plugins/install", { bundle: letters({ view: "sample" }) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "ai" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  mcp = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } } as never);
  await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
});

after(async () => {
  await mcp?.close().catch(() => {});
  await k?.stop();
});

async function getThing(kind: string, id: string) {
  const r = (await mcp.callTool({ name: "get_thing", arguments: { kind, id } })) as { isError?: boolean; content: { text: string }[] };
  assert.notEqual(r.isError, true, r.content[0]?.text);
  return JSON.parse(r.content.map((c) => c.text).join(""));
}

const frame = (r: { status: number; headers: Headers }) => {
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-security-policy"), CSP());
  assert.equal(r.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
};

describe("a thing's main view on its screen", () => {
  let letterId: string;
  let tagId: string;

  test("a kind's detail.view must name a View of the same plugin, and preview is gone with no alias (issue #301)", () => {
    assert.equal(validateBundle(letters({ view: "sample" })).ok, true);
    const r = validateBundle(letters({ view: "missing" }));
    assert.ok(r.errors.some((e) => e.file === "manifest.json" && e.path === "/store/kinds/0/detail/view" && /no View with id "missing"/.test(e.message)), JSON.stringify(r.errors));
    assert.equal(validateBundle(letters({ view: "sample", views: false })).ok, false);
    // The old name is not a field of a kind any more.
    const old = validateBundle(letters({ preview: "sample" }));
    assert.equal(old.ok, false);
    assert.ok(old.errors.some((e) => e.code === "schema.additionalProperties" && e.path === "/store/kinds/0/preview"), JSON.stringify(old.errors));
  });

  test("GET /api/kinds carries detail.view", async () => {
    const kinds = (await A.get("/kinds", staff)).body.kinds as { name: string; preview?: string; detail?: { view?: string } }[];
    assert.equal(kinds.find((x) => x.name === "letters.letter")?.detail?.view, "sample");
    assert.equal(kinds.find((x) => x.name === "letters.letter")?.preview, undefined);
    assert.equal(kinds.find((x) => x.name === "letters.tag")?.detail?.view, undefined);
    // Issue #260: and a kind's detail layout.
    assert.deepEqual((kinds.find((x) => x.name === "letters.tag") as { detail?: unknown })?.detail, { summary: ["label"] });
  });

  test("the core serves no html field and keeps no drafts: those routes are gone (issue #248)", async () => {
    const made = await A.post("/store/letters.letter", { name: "Spring", data: { body: SAVED } }, owner);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    letterId = made.body.thing.id;
    tagId = (await A.post("/store/letters.tag", { name: "News", data: { label: "news" } }, owner)).body.thing.id;
    // Signed in, with JSON, as the roles that used them: 404, not 401 or 415.
    for (const who of [owner, marketer]) {
      assert.equal((await A.get(`/store/letters.letter/${letterId}/html/body`, who)).status, 404);
      assert.equal((await A.post("/drafts/letters.letter/body", { html: "<p>Draft</p>" }, who)).status, 404);
      assert.equal((await A.get("/drafts/letters.letter/body", who)).status, 404);
    }
  });

  test("the thing_drafts table is gone from the kernel's schema (issue #248)", async () => {
    const db = fakeD1();
    await database({ DB: db } as never);
    const tables = (db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    assert.ok(tables.includes("things"), tables.join());
    assert.ok(!tables.includes("thing_drafts"), tables.join());
  });

  test("the kind's detail.view runs for this thing, sealed", async () => {
    const r = await A.get(`/store/letters.letter/${letterId}/view`, staff);
    frame(r);
    assert.match(r.body, new RegExp(`<section>Sample for ${letterId}: `));
    assert.match(r.body, /Hello Ann/);
    // The same View on its plugin page gets {}.
    assert.match((await A.get("/plugins/letters/views/sample", staff)).body, /No letter/);
    assert.equal((await A.get(`/store/letters.tag/${tagId}/view`, owner)).status, 404);
    assert.equal((await A.get(`/store/letters.letter/no-such-id/view`, owner)).status, 404);
  });

  // Issue #428 (F-09): the plugin can read contacts and write any image
  // address into its View; the frame's CSP keeps every load on this Worker,
  // so no address carries data to a host no card names.
  test("a View's frame loads nothing from another host: no wildcard and no outside host in its CSP", async () => {
    for (const path of [`/store/letters.letter/${letterId}/view`, "/plugins/letters/views/sample"]) {
      const r = await A.get(path, staff);
      frame(r);
      const csp = r.headers.get("content-security-policy")!;
      assert.ok(!csp.includes("*"), csp);
      assert.ok(!csp.includes("example.com"), csp);
      for (const d of csp.split(";").map((x) => x.trim()).filter((x) => /^(img|font|style)-src /.test(x))) {
        for (const src of d.split(/\s+/).slice(1)) assert.ok(src === "data:" || src === "'unsafe-inline'" || src === `${k.url.origin}/api/files/`, `${d}: ${src}`);
      }
    }
    // The HTML still holds the outside image as the plugin wrote it; the
    // browser does not load it.
    assert.match((await A.get(`/store/letters.letter/${letterId}/view`, staff)).body, /https:\/\/example\.com\/logo\.png/);
  });

  test("get_thing links to the thing's screen when its kind has a detail.view", async () => {
    const r = await getThing("letters.letter", letterId);
    assert.equal(r.view, `${k.url.origin}/#/store/letters.letter/${letterId}`);
    assert.equal(r.preview, undefined);
    assert.equal((await getThing("letters.tag", tagId)).view, undefined);
    // An html field alone gives no link: the core renders no html (issue #248).
    const draft = await A.post("/store/letters.draft", { name: "Plain", data: { body: "<p>Hi</p>" } }, owner);
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    assert.equal((await getThing("letters.draft", draft.body.thing.id)).view, undefined);
  });
});

// A mailing plugin as an AI client writes one: campaigns in the Marketing
// section with a list of columns, a status and a Send button.
const byId = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } };
function mailing(o: { kind?: Record<string, unknown>; page?: Record<string, unknown> } = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "mailing",
      displayName: "Mailing",
      version: "1.0.0",
      description: "Campaigns in the Marketing section.",
      author: { name: "morshedgit" },
      scopes: ["store.write"],
      store: {
        kinds: [
          {
            name: "campaign",
            title: "Campaign",
            plural: "Campaigns",
            menu: { section: "Marketing", order: 1 },
            list: { columns: ["subject"], status: "status", actions: ["sendCampaign"] },
            fields: [
              { name: "subject", title: "Subject", type: "text", required: true },
              { name: "status", title: "Status", type: "choice", options: ["draft", "waiting", "sent"] },
            ],
            ...o.kind,
          },
          { name: "draft", title: "Draft", plural: "Drafts", fields: [{ name: "text", title: "Text", type: "longtext" }] },
        ],
      },
      actions: [{ name: "sendCampaign", kind: "command", title: "Send", description: "Marks the campaign as waiting and says which one.", roles: ["owner", "marketer"], inputSchema: byId }],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: o.page ? [{ id: "report", title: "Report", components: [{ type: "Form", id: "send", action: "sendCampaign", fields: [{ name: "id", label: "Campaign id", input: "text", required: true }] }], ...o.page }] : [] }),
    "worker.ts": `export default { actions: { async sendCampaign(i: { id: string }, ctx: any) {
      const t = await ctx.env.STORE.get("mailing.campaign", i.id);
      await ctx.env.STORE.save("mailing.campaign", { id: i.id, data: { status: "waiting" } });
      return { asked: i.id, by: ctx.actor?.role ?? null, subject: t.data.subject };
    } } };`,
  };
}

describe("menu sections and lists (issue #245)", () => {
  const codes = (b: Bundle) => validateBundle(b).errors.map((e) => `${e.code} ${e.path}`);

  test("the validator accepts a menu and a list that name the kind's fields and the plugin's actions", () => {
    assert.deepEqual(codes(mailing()), []);
  });

  test("the validator refuses an unknown column, status or action", () => {
    assert.deepEqual(codes(mailing({ kind: { list: { columns: ["subject", "body"] } } })), ["manifest.store /store/kinds/0/list/columns/1"]);
    assert.deepEqual(codes(mailing({ kind: { list: { status: "state" } } })), ["manifest.store /store/kinds/0/list/status"]);
    assert.deepEqual(codes(mailing({ kind: { list: { actions: ["sendCampaign", "publishIt"] } } })), ["manifest.store /store/kinds/0/list/actions/1"]);
  });

  test("the validator refuses a bad label: hidden characters (the shell's set), spaces at an end, too long, or empty", () => {
    const label = (section: string) => codes(mailing({ kind: { menu: { section } } }));
    assert.deepEqual(label("Market​ing"), ["manifest.menu /store/kinds/0/menu/section"]);
    assert.deepEqual(label("Market‮ing"), ["manifest.menu /store/kinds/0/menu/section"]);
    assert.deepEqual(label("Marketing\n"), ["manifest.menu /store/kinds/0/menu/section"]);
    assert.deepEqual(label(" Marketing"), ["manifest.menu /store/kinds/0/menu/section"]);
    // A variation selector the shell shows as a marker (U+E0100) is refused too.
    assert.deepEqual(label(`Marketing${String.fromCodePoint(0xe0100)}`), ["manifest.menu /store/kinds/0/menu/section"]);
    assert.deepEqual(label(`Market${String.fromCodePoint(0xfe0f)}ing`), ["manifest.menu /store/kinds/0/menu/section"]);
    // The app's own section names are refused in any case (issue #259
    // review): a plugin area called "Approvals" could pass for the kernel's.
    for (const n of ["settings", "Home", "Approvals", "activity", "Plugins"]) assert.deepEqual(label(n), ["manifest.menu /store/kinds/0/menu/section"], n);
    assert.deepEqual(label("Settings and tools"), []);
    assert.deepEqual(label("x".repeat(41)), ["schema.maxLength /store/kinds/0/menu/section"]);
    assert.deepEqual(label(""), ["schema.minLength /store/kinds/0/menu/section"]);
    assert.deepEqual(label("x".repeat(40)), []);
    // Contacts and Media take plugins' entries; a page may have a menu too.
    for (const n of ["Contacts", "Media"]) assert.deepEqual(label(n), [], n);
    assert.deepEqual(codes(mailing({ page: { menu: { section: "Marketing", order: 2 } } })), []);
  });

  test("GET /api/kinds gives each kind's menu and list, with each action's title and roles; a kind without them has neither", async () => {
    const res = await k.post("/test/plugins/install", { bundle: mailing() });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal((await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id })).status, 200);
    const kinds = (await A.get("/kinds", staff)).body.kinds as { name: string; menu?: unknown; list?: unknown }[];
    const campaign = kinds.find((x) => x.name === "mailing.campaign")!;
    assert.deepEqual(campaign.menu, { section: "Marketing", order: 1 });
    assert.deepEqual(campaign.list, { columns: ["subject"], status: "status", actions: [{ name: "sendCampaign", title: "Send", roles: ["owner", "marketer"] }] });
    const draft = kinds.find((x) => x.name === "mailing.draft")!;
    assert.equal(draft.menu, undefined);
    assert.equal(draft.list, undefined);
  });

  test("a row action runs the plugin's action with the thing's id, as the person who pressed it", async () => {
    const made = await A.post("/store/mailing.campaign", { name: "Spring", data: { subject: "Hello spring", status: "draft" } }, marketer);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = made.body.thing.id as string;
    // The app's call: the plugin action route with { input: { id } }.
    const r = await A.post("/plugins/mailing/actions/sendCampaign", { input: { id } }, marketer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.asked, id);
    assert.equal(r.body.result.by, "marketer");
    assert.equal((await A.get(`/store/mailing.campaign/${id}`, staff)).body.thing.data.status, "waiting");
    // A role the action leaves out is refused.
    assert.equal((await A.post("/plugins/mailing/actions/sendCampaign", { input: { id } }, staff)).status, 403);
  });
});
