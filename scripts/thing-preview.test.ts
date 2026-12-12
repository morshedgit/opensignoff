// Issue #242 (docs/store.md section 8): a thing's html fields and its kind's
// preview View, each served for a sandboxed frame under the View's CSP; a
// person's draft is theirs alone; get_thing gives a link to the screen.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

const CSP = "sandbox; default-src 'none'; img-src * data:; style-src * data: 'unsafe-inline'; font-src * data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
const SAVED = `<!DOCTYPE html><html><head><style>p { color: #0a7; }</style></head><body><p>Hello <img src="https://example.com/logo.png"></p></body></html>`;

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
let mcp: Client;

const input = { type: "object", additionalProperties: false, properties: { id: { type: "string" } } };
function letters(o: { preview?: string; views?: boolean } = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.6",
      name: "letters",
      displayName: "Letters",
      version: "1.0.0",
      description: "Letters with an HTML body.",
      author: { name: "morshedgit" },
      scopes: ["store.write"],
      store: {
        kinds: [
          { name: "letter", title: "Letter", plural: "Letters", ...(o.preview ? { preview: o.preview } : {}), fields: [{ name: "body", title: "Body", type: "html", required: true }] },
          { name: "tag", title: "Tag", plural: "Tags", fields: [{ name: "label", title: "Label", type: "text", required: true }] },
        ],
      },
      actions: [{ name: "sample", kind: "query", description: "A letter with sample values.", inputSchema: input }],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.6", pages: o.views === false ? [] : [{ id: "look", title: "Look", components: [{ type: "View", id: "sample", title: "Sample", source: "sample" }] }] }),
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
  const res = await k.post("/test/plugins/install", { bundle: letters({ preview: "sample" }) });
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
  assert.equal(r.headers.get("content-security-policy"), CSP);
  assert.equal(r.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
};

describe("previews beside a thing's editor", () => {
  let letterId: string;
  let tagId: string;

  test("a kind's preview must name a View of the same plugin", () => {
    assert.equal(validateBundle(letters({ preview: "sample" })).ok, true);
    const r = validateBundle(letters({ preview: "missing" }));
    assert.ok(r.errors.some((e) => e.file === "manifest.json" && e.path === "/store/kinds/0/preview" && /no View with id "missing"/.test(e.message)), JSON.stringify(r.errors));
    assert.equal(validateBundle(letters({ preview: "sample", views: false })).ok, false);
  });

  test("GET /api/kinds carries the preview", async () => {
    const kinds = (await A.get("/kinds", staff)).body.kinds as { name: string; preview?: string }[];
    assert.equal(kinds.find((x) => x.name === "letters.letter")?.preview, "sample");
    assert.equal(kinds.find((x) => x.name === "letters.tag")?.preview, undefined);
  });

  test("an html field as saved is served as written, sealed, to any role; other fields are not", async () => {
    const made = await A.post("/store/letters.letter", { name: "Spring", data: { body: SAVED } }, owner);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    letterId = made.body.thing.id;
    tagId = (await A.post("/store/letters.tag", { name: "News", data: { label: "news" } }, owner)).body.thing.id;
    for (const who of [owner, staff]) {
      const r = await A.get(`/store/letters.letter/${letterId}/html/body`, who);
      frame(r);
      assert.equal(r.body, SAVED);
    }
    assert.equal((await A.get(`/store/letters.tag/${tagId}/html/label`, owner)).status, 404);
    assert.equal((await A.get(`/store/letters.letter/${letterId}/html/nothing`, owner)).status, 404);
    assert.equal((await A.get(`/store/letters.letter/no-such-id/html/body`, owner)).status, 404);
  });

  test("a draft is what the person typed, sealed, and only theirs", async () => {
    const typed = `<p style="font-family: 'Inter'">Draft</p>`;
    assert.equal((await A.post("/drafts/letters.letter/body", { html: typed }, marketer)).status, 200);
    const r = await A.get("/drafts/letters.letter/body", marketer);
    frame(r);
    assert.equal(r.body, typed);
    // Another person has no draft of their own; staff may not keep one.
    assert.equal((await A.get("/drafts/letters.letter/body", owner)).status, 404);
    assert.equal((await A.post("/drafts/letters.letter/body", { html: "x" }, staff)).status, 403);
    // A changed draft replaces the last one.
    await A.post("/drafts/letters.letter/body", { html: "<p>Second</p>" }, marketer);
    assert.equal((await A.get("/drafts/letters.letter/body", marketer)).body, "<p>Second</p>");
    // Only html fields, and only text.
    assert.equal((await A.post("/drafts/letters.tag/label", { html: "x" }, marketer)).status, 404);
    assert.equal((await A.post("/drafts/letters.letter/body", { html: 5 }, marketer)).status, 422);
  });

  test("the kind's preview View runs for this thing, sealed", async () => {
    const r = await A.get(`/store/letters.letter/${letterId}/view`, staff);
    frame(r);
    assert.match(r.body, new RegExp(`<section>Sample for ${letterId}: `));
    assert.match(r.body, /Hello Ann/);
    // The same View on its plugin page gets {}.
    assert.match((await A.get("/plugins/letters/views/sample", staff)).body, /No letter/);
    assert.equal((await A.get(`/store/letters.tag/${tagId}/view`, owner)).status, 404);
    assert.equal((await A.get(`/store/letters.letter/no-such-id/view`, owner)).status, 404);
  });

  test("get_thing links to the thing's screen when it has an html field or a preview", async () => {
    const r = await getThing("letters.letter", letterId);
    assert.equal(r.preview, `${k.url.origin}/#/store/letters.letter/${letterId}`);
    assert.equal((await getThing("letters.tag", tagId)).preview, undefined);
  });
});
