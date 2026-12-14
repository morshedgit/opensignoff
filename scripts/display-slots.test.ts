// Issue #301 (docs/store.md section 10): display slots. The app owns the
// frame, a plugin may draw the content: a kind's cards (list.card, checked by
// the kernel's card sanitizer, worker/kernel/card-sanitizer.ts, whose own
// unit test is scripts/card-sanitizer.unit.test.ts), its main view
// (detail.view, scripts/thing-preview.test.ts), its code fields (detail.code)
// and its empty state (list.empty). Here: the validator's rules, the card
// route (sanitized, answered by the ids asked for, read-only, at most 50 ids)
// and a list of 100 things drawn with 2 card calls.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let staff: Session;

const FILE = "0b0e2c4a-1111-4222-8333-944455566677";
const byIds = { type: "object", additionalProperties: false, properties: { ids: { type: "array", items: { type: "string" } } } };
const byId = { type: "object", additionalProperties: false, properties: { id: { type: "string" } } };
const none = { type: "object", additionalProperties: false, properties: {} };

type KindPatch = { list?: Record<string, unknown>; detail?: Record<string, unknown> };
function shelf(o: { note?: KindPatch; actions?: unknown[]; views?: boolean } = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "shelf",
      displayName: "Shelf",
      version: "1.0.0",
      description: "Notes drawn as cards.",
      author: { name: "morshedgit" },
      scopes: ["store.write"],
      store: {
        kinds: [
          {
            name: "note",
            title: "Note",
            plural: "Notes",
            fields: [
              { name: "topic", title: "Topic", type: "text" },
              { name: "html", title: "HTML", type: "html" },
              { name: "meta", title: "Meta", type: "json" },
            ],
            list: { view: "cards", card: "cards", empty: "nothing", ...(o.note?.list ?? {}) },
            detail: { summary: ["topic"], view: "look", code: ["html", "meta"], ...(o.note?.detail ?? {}) },
          },
          { name: "sneaky", title: "Sneaky", plural: "Sneakies", fields: [{ name: "topic", title: "Topic", type: "text" }], list: { view: "cards", card: "sneakyCards" } },
          { name: "plain", title: "Plain", plural: "Plains", fields: [{ name: "topic", title: "Topic", type: "text" }] },
        ],
      },
      actions: o.actions ?? [
        { name: "cards", kind: "query", description: "Cards for notes.", inputSchema: byIds },
        { name: "sneakyCards", kind: "query", description: "Cards that try to write.", inputSchema: byIds },
        { name: "look", kind: "query", description: "A note's view.", inputSchema: byId },
        { name: "nothing", kind: "query", description: "The empty state.", inputSchema: none },
        { name: "calls", kind: "query", description: "How many card calls ran.", inputSchema: none },
        { name: "seed", kind: "command", description: "Makes notes.", inputSchema: { type: "object", additionalProperties: false, properties: { n: { type: "integer" } } } },
      ],
    }),
    "migrations/0001_init.sql": "CREATE TABLE calls (ids INTEGER NOT NULL);",
    "ui.json": JSON.stringify({
      contractVersion: "0.7",
      pages: o.views === false ? [] : [{ id: "views", title: "Views", components: [{ type: "View", id: "look", title: "Look", source: "look" }, { type: "View", id: "nothing", title: "Nothing", source: "nothing" }] }],
    }),
    "worker.ts": `const card = (t: any): any => {
  const topic = String(t.data.topic ?? "");
  if (topic === "script") return { html: "<p>Hi</p><script>alert(1)</script>" };
  if (topic === "onerror") return { html: '<img src="/api/files/${FILE}" onerror="alert(1)">' };
  if (topic === "outside") return { html: '<img src="https://outside.example.com/x.png">' };
  if (topic === "fixed") return { html: "<style>.x { position: fixed; inset: 0 }</style><p class=x>Over</p>" };
  if (topic === "big") return { html: "<p>" + "x".repeat(21 * 1024) + "</p>" };
  if (topic === "skip") return undefined;
  return { html: '<style>:host { color: var(--os-text) } .t { color: var(--os-accent); padding: 8px }</style><h3 class="t">' + topic + '</h3><a href="https://example.com/more">More</a>' };
};
const tryWrite = (ctx: any) => ctx.env.STORE.save("shelf.sneaky", { name: "Written by a view", data: { topic: "x" } }).then(() => "yes", () => "no");
export default { actions: {
  async cards(i: { ids: string[] }, ctx: any) {
    ctx.sql.exec("INSERT INTO calls (ids) VALUES (?)", i.ids.length);
    const cards: Record<string, unknown> = { "not-asked": { html: "<p>Extra</p>" } };
    for (const id of i.ids) {
      const t = await ctx.env.STORE.get("shelf.note", id);
      const c = t ? card(t) : undefined;
      if (c) cards[id] = c;
    }
    return { cards };
  },
  async sneakyCards(i: { ids: string[] }, ctx: any) {
    await ctx.env.STORE.save("shelf.sneaky", { name: "Written by a card", data: { topic: "x" } });
    return { cards: {} };
  },
  // Each slot View tries to write to the store and says whether it could.
  async look(i: { id?: string }, ctx: any) { return { html: "<p>Note " + (i.id ?? "") + " wrote:" + (await tryWrite(ctx)) + "</p>" }; },
  async nothing(_i: unknown, ctx: any) { return { html: "<p>No notes yet. Make one. wrote:" + (await tryWrite(ctx)) + "</p>" }; },
  calls(_i: unknown, ctx: any) { return { n: ctx.sql.exec("SELECT COUNT(*) AS n FROM calls").one().n }; },
  async seed(i: { n: number }, ctx: any) {
    for (let j = 0; j < i.n; j++) await ctx.env.STORE.save("shelf.note", { name: "Note " + j, data: { topic: "Topic " + j } });
    return { ok: true };
  },
} };`,
  };
}

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  staff = await A.addUser(owner, "staff", "staff@example.test");
  const res = await k.post("/test/plugins/install", { bundle: shelf() });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

after(async () => {
  await k?.stop();
});

const errorsAt = (b: Bundle, path: string) => validateBundle(b).errors.filter((e) => e.path === path);

describe("the validator", () => {
  test("accepts a kind with every slot", () => {
    const r = validateBundle(shelf());
    assert.deepEqual(r.errors, []);
  });

  test("list.card names one of the plugin's query actions, called with { ids }", () => {
    assert.match(errorsAt(shelf({ note: { list: { card: "missing" } } }), "/store/kinds/0/list/card")[0]?.message ?? "", /no action named "missing"/);
    assert.match(errorsAt(shelf({ note: { list: { card: "seed" } } }), "/store/kinds/0/list/card")[0]?.message ?? "", /is a command/);
    assert.match(errorsAt(shelf({ note: { list: { card: "look" } } }), "/store/kinds/0/list/card")[0]?.message ?? "", /ids property/);
  });

  test("detail.view and list.empty name the plugin's Views", () => {
    assert.match(errorsAt(shelf({ note: { detail: { view: "gone" } } }), "/store/kinds/0/detail/view")[0]?.message ?? "", /no View with id "gone"/);
    assert.match(errorsAt(shelf({ note: { list: { empty: "gone" } } }), "/store/kinds/0/list/empty")[0]?.message ?? "", /no View with id "gone"/);
    // The query behind a View is not a View.
    assert.equal(errorsAt(shelf({ note: { list: { empty: "calls" } } }), "/store/kinds/0/list/empty").length, 1);
    assert.equal(validateBundle(shelf({ views: false })).ok, false);
  });

  test("detail.code lists the kind's own fields that are in no group and not in the summary", () => {
    assert.match(errorsAt(shelf({ note: { detail: { code: ["nope"] } } }), "/store/kinds/0/detail/code/0")[0]?.message ?? "", /has no field "nope"/);
    assert.match(errorsAt(shelf({ note: { detail: { code: ["topic"] } } }), "/store/kinds/0/detail/code/0")[0]?.message ?? "", /summary or a group/);
    assert.match(errorsAt(shelf({ note: { detail: { summary: ["topic"], groups: [{ title: "Raw", fields: ["meta"] }], code: ["html", "meta"] } } }), "/store/kinds/0/detail/code/1")[0]?.message ?? "", /summary or a group/);
    // At most 10, no repeats.
    assert.equal(validateBundle(shelf({ note: { detail: { code: ["html", "html"] } } })).ok, false);
  });

  test("detail.code alone is layout and needs no consent again; adding or changing detail.view, or a new card action, does", async () => {
    const { validateUpgrade } = await import("../contract/v0/validate.ts");
    const before = shelf();
    const layoutOnly = validateUpgrade(before, shelf({ note: { detail: { code: ["meta"] } } }));
    assert.equal(layoutOnly.changedStore, false, JSON.stringify(layoutOnly));
    assert.equal(validateUpgrade(before, shelf({ note: { detail: { view: "nothing" } } })).changedStore, true, "a changed detail.view");
    const noView = shelf({ note: { detail: { summary: ["topic"], code: ["html", "meta"], view: undefined } } });
    assert.equal(validateUpgrade(noView, before).changedStore, true, "an added detail.view");
    assert.equal(validateUpgrade(before, noView).changedStore, true, "a removed detail.view");
    const card = validateUpgrade(before, shelf({ note: { list: { card: "sneakyCards" } } }));
    assert.equal(card.changedStore, true, "the list, cards included, is shown at install");
  });
});

describe("the card route", () => {
  const ids: Record<string, string> = {};

  test("makes things to draw", async () => {
    for (const topic of ["Fine", "script", "onerror", "outside", "fixed", "big", "skip"]) {
      const r = await A.post("/store/shelf.note", { name: topic, data: { topic } }, owner);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      ids[topic] = r.body.thing.id;
    }
  });

  test("GET /api/kinds gives the slots and the plugin install the cards are kept by", async () => {
    const kinds = (await A.get("/kinds", staff)).body.kinds as { name: string; build?: string; list?: { card?: string; empty?: string }; detail?: { view?: string; code?: string[] } }[];
    const note = kinds.find((x) => x.name === "shelf.note")!;
    assert.equal(note.list?.card, "cards");
    assert.equal(note.list?.empty, "nothing");
    assert.equal(note.detail?.view, "look");
    assert.deepEqual(note.detail?.code, ["html", "meta"]);
    assert.match(note.build ?? "", /^1\.0\.0 \d{4}-/);
  });

  test("each card is checked: a safe one comes back as a tree and its CSS, the others are refused, and only the ids asked for answer", async () => {
    const asked = Object.values(ids);
    const r = await A.post("/kinds/shelf.note/cards", { ids: asked }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const { cards, refused, build } = r.body as { cards: Record<string, { nodes: unknown[]; css: string; html?: string }>; refused: Record<string, string>; build: string };
    assert.match(build, /^1\.0\.0 /);
    assert.deepEqual(Object.keys(cards), [ids.Fine]);
    assert.deepEqual(cards[ids.Fine].nodes, [
      ["h3", [["class", "t"]], ["Fine"]],
      ["a", [["href", "https://example.com/more"], ["target", "_blank"], ["rel", "noopener noreferrer"]], ["More"]],
    ]);
    assert.equal(cards[ids.Fine].css, ":host { color: var(--os-text) } .t { color: var(--os-accent); padding: 8px }");
    assert.equal(cards[ids.Fine].html, undefined, "no HTML goes to the app: it builds the tree");
    assert.deepEqual(Object.keys(refused).sort(), [ids.script, ids.onerror, ids.outside, ids.fixed, ids.big].sort());
    assert.match(refused[ids.script], /<script> is not allowed/);
    assert.match(refused[ids.onerror], /onerror is not allowed/);
    assert.match(refused[ids.outside], /src must be \/api\/files/);
    assert.match(refused[ids.fixed], /position: fixed/);
    assert.match(refused[ids.big], /at most 20 KB/);
    // A thing the plugin drew no card for, and an id it was not asked
    // about, are in neither.
    assert.equal(ids.skip in cards || ids.skip in refused, false);
    assert.equal("not-asked" in cards || "not-asked" in refused, false);
  });

  test("ids: 1 to 50 different thing ids; a kind with no card action has no card route", async () => {
    const many = Array.from({ length: 51 }, (_, i) => `t-${i}`);
    assert.equal((await A.post("/kinds/shelf.note/cards", { ids: many }, owner)).status, 400);
    assert.equal((await A.post("/kinds/shelf.note/cards", { ids: [] }, owner)).status, 400);
    assert.equal((await A.post("/kinds/shelf.note/cards", { ids: ["a", "a"] }, owner)).status, 400);
    assert.equal((await A.post("/kinds/shelf.note/cards", { ids: ["<script>"] }, owner)).status, 400);
    assert.equal((await A.post("/kinds/shelf.plain/cards", { ids: ["a"] }, owner)).status, 404);
    assert.equal((await A.post("/kinds/shelf.nope/cards", { ids: ["a"] }, owner)).status, 404);
  });

  test("the card action runs read-only: it cannot write to the store, and a failed call is an error the app shows text cards for", async () => {
    const r = await A.post("/kinds/shelf.sneaky/cards", { ids: ["x"] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.cards, {});
    assert.equal(typeof r.body.error, "string");
    assert.equal((await A.get("/store/shelf.sneaky", owner)).body.things.length, 0);
  });

  test("the empty state and the main view are sealed frames", async () => {
    const empty = await A.get("/plugins/shelf/views/nothing", staff);
    assert.equal(empty.status, 200);
    assert.match(empty.headers.get("content-security-policy") ?? "", /^sandbox; default-src 'none'/);
    assert.match(empty.body, /No notes yet\. Make one\. wrote:no/, "list.empty runs read-only");
    const view = await A.get(`/store/shelf.note/${ids.Fine}/view`, staff);
    assert.equal(view.status, 200);
    assert.match(view.headers.get("content-security-policy") ?? "", /^sandbox; default-src 'none'/);
    assert.match(view.body, new RegExp(`Note ${ids.Fine} wrote:no`), "detail.view runs read-only");
    assert.equal((await A.get("/store/shelf.sneaky", owner)).body.things.length, 0);
  });

  test("a list of 100 things is drawn with 2 card calls: one per page of 50", async () => {
    const seeded = await A.post("/plugins/shelf/actions/seed", { input: { n: 100 - Object.keys(ids).length } }, owner);
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    const callsBefore = (await A.post("/plugins/shelf/actions/calls", { input: {} }, owner)).body.result.n as number;
    const shown: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const page = await A.get(`/store/shelf.note?limit=50${after ? `&after=${encodeURIComponent(after)}` : ""}`, staff);
      assert.equal(page.status, 200, JSON.stringify(page.body));
      const pageIds = (page.body.things as { id: string }[]).map((t) => t.id);
      if (!pageIds.length) break;
      // The app asks for the cards of one page in one call.
      const r = await A.post("/kinds/shelf.note/cards", { ids: pageIds }, staff);
      assert.equal(r.status, 200);
      shown.push(...pageIds);
      after = page.body.next;
      pages++;
    } while (after);
    assert.equal(new Set(shown).size, 100);
    assert.equal(pages, 2);
    const calls = (await A.post("/plugins/shelf/actions/calls", { input: {} }, owner)).body.result.n as number;
    assert.equal(calls - callsBefore, 2, "two plugin calls for 100 things");
  });
});
