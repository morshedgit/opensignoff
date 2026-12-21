// Issue #289 (docs/store.md section 1): a kind's stats above its list, a
// thing's related records and actions on its screen, and actions that ask
// for input in a dialog, checked by their field types in the kernel before
// the plugin is called.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle, validateUpgrade, type Bundle } from "../contract/v0/validate.ts";
import { KernelApiError, type KernelClient, type KindInfo, type QueryOutcome, type ThingInfo } from "../src/shell/client.ts";
import { installDialog, trapTab, type DialogHost } from "../src/shell/dialog.ts";
import { StoreView } from "../src/shell/store-view.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

// A deals plugin as an AI client writes one: open deals counted above the
// list, the people on a deal under it, and a Move action that asks for the
// stage and the amount.
const byId = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } };
type Opts = { kind?: Record<string, unknown>; detail?: Record<string, unknown>; move?: Record<string, unknown>; stats?: unknown };
function deals(o: Opts = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "deals",
      displayName: "Deals",
      version: "1.0.0",
      description: "Deals with the people on them.",
      author: { name: "morshedgit" },
      scopes: ["store.write"],
      store: {
        kinds: [
          {
            name: "deal",
            title: "Deal",
            plural: "Deals",
            stats: o.stats ?? ["open"],
            list: { columns: ["stage"], actions: ["move"] },
            detail: { related: [{ title: "People", source: "people", columns: [{ field: "name", label: "Name" }, { field: "role", label: "Role" }], empty: "No people on this deal yet." }], actions: ["move", "relate"], ...o.detail },
            fields: [
              { name: "stage", title: "Stage", type: "choice", options: ["new", "won", "lost"] },
              { name: "amount", title: "Amount", type: "number" },
              { name: "people", title: "People", type: "json" },
            ],
            ...o.kind,
          },
        ],
      },
      actions: [
        {
          name: "move",
          kind: "command",
          title: "Move",
          description: "Moves a deal to a stage.",
          roles: ["owner", "marketer"],
          inputSchema: { type: "object", additionalProperties: false, required: ["id", "stage"], properties: { id: { type: "string" }, stage: { type: "string" }, amount: { type: "number" } } },
          input: [
            { name: "stage", title: "Stage", type: "choice", options: ["new", "won", "lost"], required: true },
            { name: "amount", title: "Amount", type: "number", min: 0 },
          ],
          ...o.move,
        },
        {
          name: "relate",
          kind: "command",
          title: "Relate",
          description: "Says which deal this one follows.",
          inputSchema: { type: "object", additionalProperties: false, required: ["id", "other"], properties: { id: { type: "string" }, other: { type: "string" } } },
          input: [{ name: "other", title: "Other deal", type: "link", to: "deal", required: true }],
        },
        { name: "people", kind: "query", description: "The people on a deal.", inputSchema: byId },
        { name: "openCount", kind: "query", description: "How many deals are open.", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
      ],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "about", title: "About", components: [{ type: "StatCard", id: "open", label: "Open deals", source: "openCount", field: "count", format: "number" }] }] }),
    "worker.ts": `export default { actions: {
      async move(i: { id: string; stage: string; amount?: number }, ctx: any) {
        await ctx.env.STORE.save("deals.deal", { id: i.id, data: { stage: i.stage, ...(i.amount === undefined ? {} : { amount: i.amount }) } });
        return "Moved to " + i.stage + ".";
      },
      async relate(i: { id: string; other: string }) { return "Follows " + i.other + "."; },
      async people(i: { id: string }, ctx: any) {
        const t = await ctx.env.STORE.get("deals.deal", i.id);
        const ids = t && Array.isArray(t.data.people) ? t.data.people : [];
        return { rows: ids.map((c: string, n: number) => ({ name: "Person " + n, role: "buyer", contactId: c })) };
      },
      async openCount(_i: unknown, ctx: any) {
        const r = await ctx.env.STORE.list("deals.deal", {});
        return { count: r.things.filter((t: any) => t.data.stage !== "won" && t.data.stage !== "lost").length };
      },
    } };`,
  };
}

const codes = (b: Bundle) => validateBundle(b).errors.map((e) => `${e.code} ${e.path}`);

describe("the validator (issue #289)", () => {
  test("accepts stats, related records, detail actions and action inputs that name what the plugin has", () => {
    assert.deepEqual(codes(deals()), []);
  });

  test("stats name StatCards of the plugin's ui.json", () => {
    assert.deepEqual(codes(deals({ stats: ["missing"] })), ["manifest.store /store/kinds/0/stats/0"]);
    assert.ok(codes(deals({ stats: ["a", "b", "c", "d", "e"] })).some((c) => c.startsWith("schema.")), "at most 4");
  });

  test("related records come from a query action that takes an id; detail actions are the plugin's own", () => {
    const related = (source: string) => ({ related: [{ title: "X", source, columns: [{ field: "a", label: "A" }] }] });
    assert.deepEqual(codes(deals({ detail: related("nope") })), ["manifest.store /store/kinds/0/detail/related/0/source"]);
    assert.deepEqual(codes(deals({ detail: related("move") })), ["manifest.store /store/kinds/0/detail/related/0/source"], "a command");
    assert.deepEqual(codes(deals({ detail: related("openCount") })), ["manifest.store /store/kinds/0/detail/related/0/source"], "no id property");
    assert.deepEqual(codes(deals({ detail: { actions: ["nope"] } })), ["manifest.store /store/kinds/0/detail/actions/0"]);
  });

  test("an action's inputs are properties of its inputSchema, never id, typed as a kind's fields", () => {
    const input = (fields: unknown[]) => ({ input: fields });
    assert.deepEqual(codes(deals({ move: input([{ name: "id", title: "Id", type: "text" }]) })), ["manifest.action-input /actions/0/input/0/name"]);
    assert.deepEqual(codes(deals({ move: input([{ name: "colour", title: "Colour", type: "text" }]) })), ["manifest.action-input /actions/0/input/0/name"]);
    assert.deepEqual(codes(deals({ move: input([{ name: "stage", title: "Stage", type: "choice", options: ["a"] }]) })), ["manifest.action-input /actions/0/input/0/required"], "the schema requires stage");
    assert.deepEqual(codes(deals({ move: input([{ name: "stage", title: "Stage", type: "choice", required: true }]) })), ["manifest.action-input /actions/0/input/0"]);
    assert.deepEqual(codes(deals({ move: input([{ name: "stage", title: "Stage", type: "text", required: true, options: ["a"] }]) })), ["manifest.action-input /actions/0/input/0"]);
    // A link input's to follows the rule of a kind's link field.
    const relate = (to: string) => {
      const b = deals();
      const m = JSON.parse(b["manifest.json"]);
      m.actions[1].input[0].to = to;
      return { ...b, "manifest.json": JSON.stringify(m) };
    };
    assert.deepEqual(codes(relate("deal")), []);
    assert.deepEqual(codes(relate("crm.contact")), []);
    assert.deepEqual(codes(relate("nope")), ["manifest.action-input /actions/1/input/0/to"]);
    assert.deepEqual(codes(relate("Bad.Kind")), ["manifest.action-input /actions/1/input/0/to"]);
    // Input types are their own list: image is one (issue #288), a made-up type is not.
    assert.deepEqual(codes(deals({ move: input([{ name: "stage", title: "Stage", type: "image", required: true }]) })), []);
    assert.ok(codes(deals({ move: input([{ name: "stage", title: "Stage", type: "photo", required: true }]) })).some((c) => c.startsWith("schema.")));
  });

  test("a change to stats or to a detail's related records and actions alone needs no consent", () => {
    const next = deals({ stats: [], detail: { related: [{ title: "Others", source: "people", columns: [{ field: "name", label: "Who" }] }], actions: ["relate"] } });
    // stats: [] is refused by the schema, so drop the key instead.
    const m = JSON.parse(next["manifest.json"]);
    delete m.store.kinds[0].stats;
    const r = validateUpgrade(deals(), { ...next, "manifest.json": JSON.stringify({ ...m, version: "1.0.1" }) });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.changedStore, false);
  });
});

// ---------------------------------------------------------------- the kernel

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let staff: Session;
let dealId: string;
let contactId: string;

describe("the kernel (issue #289)", () => {
  before(async () => {
    k = await startKernel();
    A = api(k);
    owner = await A.setup("owner@example.com");
    staff = await A.addUser(owner, "staff", "staff@example.com");
    const res = await k.post("/test/plugins/install", { bundle: deals() });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const c = await A.post("/contacts", { name: "Ann", email: "ann@example.com" }, owner);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    contactId = c.body.contact.id;
    const d = await A.post("/store/deals.deal", { name: "Shop fit-out", data: { stage: "new", people: [contactId, "no-such-contact"] } }, owner);
    assert.equal(d.status, 201, JSON.stringify(d.body));
    dealId = d.body.thing.id;
  });

  after(async () => {
    await k?.stop();
  });

  test("GET /api/kinds gives the stats, the related records, and each action's input", async () => {
    const kind = ((await A.get("/kinds", staff)).body.kinds as KindInfo[]).find((x) => x.name === "deals.deal")!;
    assert.deepEqual(kind.stats, ["open"]);
    assert.equal(kind.detail?.related?.[0].source, "people");
    assert.deepEqual(kind.detail?.actions?.map((a) => a.name), ["move", "relate"]);
    assert.deepEqual(kind.list?.actions[0].input?.map((f) => `${f.name}:${f.type}`), ["stage:choice", "amount:number"]);
    // A link input names its kind in full.
    assert.equal(kind.detail?.actions?.[1].input?.[0].to, "deals.deal");
  });

  test("a value that fails its field type is refused before the plugin is called", async () => {
    const run = (input: unknown) => A.post("/plugins/deals/actions/move", { input }, owner);
    const bad = await run({ id: dealId, stage: "maybe" });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.equal(bad.body.error.code, "input.invalid");
    assert.ok(bad.body.error.issues.some((i: { path: string; message: string }) => i.path === "/stage" && /one of new, won, lost/.test(i.message)), JSON.stringify(bad.body));
    const negative = await run({ id: dealId, stage: "won", amount: -5 });
    assert.equal(negative.status, 400, JSON.stringify(negative.body));
    assert.ok(negative.body.error.issues.some((i: { path: string }) => i.path === "/amount"));
    const empty = await run({ id: dealId, stage: "" });
    assert.equal(empty.status, 400, "a required input may not be empty");
    // The plugin never ran: the deal is as it was.
    assert.equal((await A.get(`/store/deals.deal/${dealId}`, owner)).body.thing.data.stage, "new");
    const good = await run({ id: dealId, stage: "won", amount: 1200 });
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal(good.body.result, "Moved to won.");
    const after = (await A.get(`/store/deals.deal/${dealId}`, owner)).body.thing.data;
    assert.equal(after.stage, "won");
    assert.equal(after.amount, 1200);
    // An empty optional input is left out before the plugin (and the
    // inputSchema, where amount is a number) sees it, from any caller.
    for (const amount of ["", null]) {
      const blank = await run({ id: dealId, stage: "lost", amount });
      assert.equal(blank.status, 200, JSON.stringify(blank.body));
      assert.equal((await A.get(`/store/deals.deal/${dealId}`, owner)).body.thing.data.amount, 1200, "the plugin got no amount");
    }
    await run({ id: dealId, stage: "new" });
  });

  test("in a preview a link input takes only an id the preview made, and reads no real thing", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "ai" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const mcp = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } } as never);
    await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const tool = async (name: string, args: Record<string, unknown>) => {
        const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
        return { isError: r.isError === true, value: JSON.parse(r.content.map((c) => c.text).join("")) };
      };
      const pv = await tool("preview_plugin", { bundle: deals() });
      assert.equal(pv.isError, false, JSON.stringify(pv.value));
      const made = `preview-${crypto.randomUUID()}`;
      const ok = await tool("preview_call_action", { previewId: pv.value.previewId, action: "relate", input: { id: made, other: made } });
      assert.equal(ok.isError, false, JSON.stringify(ok.value));
      const result = ok.value.result;
      assert.equal(result.value ?? result.data, `Follows ${made}.`);
      // A real deal's id is not one in a preview.
      const real = await tool("preview_call_action", { previewId: pv.value.previewId, action: "relate", input: { id: made, other: dealId } });
      assert.equal(real.isError, true);
      assert.equal(real.value.error.code, "input.invalid");
      assert.match(JSON.stringify(real.value.error), /made in this preview/);
    } finally {
      await mcp.close().catch(() => {});
    }
  });

  test("a link input must name a thing of its kind that exists", async () => {
    const run = (other: string) => A.post("/plugins/deals/actions/relate", { input: { id: dealId, other } }, staff);
    const gone = await run("no-such-deal");
    assert.equal(gone.status, 400, JSON.stringify(gone.body));
    assert.ok(gone.body.error.issues.some((i: { path: string }) => i.path === "/other"));
    const fine = await run(dealId);
    assert.equal(fine.status, 200, JSON.stringify(fine.body));
    assert.equal(fine.body.result, `Follows ${dealId}.`);
  });

  test("related queries run with { id } through the batched route, and only real contacts are confirmed", async () => {
    const r = await A.post("/plugins/deals/queries", { sources: ["people"], input: { id: dealId } }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.results.people.result.rows.map((x: { contactId: string }) => x.contactId), [contactId, "no-such-contact"]);
    assert.deepEqual(r.body.contacts, [contactId]);
    // The rows are the plugin's as it wrote them: nothing about the contact is added.
    assert.deepEqual(Object.keys(r.body.results.people.result.rows[0]).sort(), ["contactId", "name", "role"]);
    // Only { id } may be sent.
    assert.equal((await A.post("/plugins/deals/queries", { sources: ["people"], input: { id: dealId, more: 1 } }, staff)).status, 400);
    assert.equal((await A.post("/plugins/deals/queries", { sources: ["people"], input: "x" }, staff)).status, 400);
    // A page's queries are as before: {} and no contacts.
    const page = await A.post("/plugins/deals/queries", { sources: ["openCount"] }, staff);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.results.openCount.result.count, 1);
    assert.equal(page.body.contacts, undefined);
  });
});

// ---------------------------------------------------------------- the app

const kind: KindInfo = {
  name: "deals.deal",
  title: "Deal",
  plural: "Deals",
  owner: "deals",
  stats: ["open", "value"],
  list: { columns: ["stage"], actions: [{ name: "move", title: "Move", roles: ["owner", "marketer"], input: [{ name: "stage", title: "Stage", type: "choice", options: ["new", "won", "lost"], required: true }, { name: "amount", title: "Amount", type: "number" }, { name: "note", title: "Note", type: "text" }] }] },
  detail: {
    related: [{ title: "People", source: "people", columns: [{ field: "name", label: "Name" }, { field: "role", label: "Role" }], empty: "No people on this deal yet." }, { title: "Notes", source: "notes", columns: [{ field: "text", label: "Text" }], empty: "No notes." }],
    actions: [{ name: "archive", title: "Archive" }, { name: "move", title: "Move", roles: ["owner", "marketer"], input: [{ name: "stage", title: "Stage", type: "choice", options: ["new", "won", "lost"], required: true }] }],
  },
  fields: [{ name: "stage", title: "Stage", type: "choice", options: ["new", "won", "lost"] }],
};
const thing: ThingInfo = { id: "d1", kind: "deals.deal", owner: "deals", name: "Shop fit-out", data: { stage: "new" }, revision: 1, updatedAt: "2026-12-13T10:00:00Z", updatedBy: null };
const me = (role: "owner" | "marketer" | "staff") => ({ id: "u1", email: "x@example.com", name: "X", role, createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false });

// `listed` (issue #467): the StatCards are in ui.json's components list, and
// the plugin has no pages.
function fakeClient(o: { run?: (action: string, input: Record<string, unknown>) => Promise<unknown>; people?: number; listed?: boolean } = {}) {
  const STATS = [{ type: "StatCard", id: "open", label: "Open deals", source: "openCount", field: "count", format: "number" }, { type: "StatCard", id: "value", label: "Open value", source: "openValue", field: "total", format: "currency" }];
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const related: { sources: readonly string[]; id: string }[] = [];
  const queries: (readonly string[])[] = [];
  const client = {
    listKinds: async () => [kind],
    listThings: async () => ({ things: [thing], next: null }),
    listActivity: async () => ({ activity: [], running: 0 }),
    getThing: async () => ({ thing, links: [], linkedFrom: [] }),
    listSenders: async () => [],
    getPluginUi: async () => ({
      name: "deals",
      displayName: "Deals",
      version: "1.0.0",
      ui: o.listed ? { contractVersion: "0.7", pages: [], components: STATS } : { contractVersion: "0.7", pages: [{ id: "about", title: "About", components: STATS }] },
    }),
    runQueries: async (_p: string, sources: readonly string[]) => {
      queries.push(sources);
      const out: Record<string, QueryOutcome> = {};
      for (const s of sources) out[s] = s === "openCount" ? { ok: true, result: { count: 3, note: "Counts the first 400 deals;\nthere are more." } } : { ok: false, error: new KernelApiError(500, "action.failed", "The action failed: boom") };
      return out;
    },
    runRelated: async (_p: string, sources: readonly string[], id: string) => {
      related.push({ sources, id });
      const rows = Array.from({ length: o.people ?? 2 }, (_, i) => ({ name: `Person ${i}`, role: "buyer", contactId: i === 0 ? "c-real" : `c-fake-${i}` }));
      return { outcomes: { people: { ok: true, result: { rows } }, notes: { ok: true, result: { rows: [] } } } as Record<string, QueryOutcome>, contacts: ["c-real"] };
    },
    runAction: async (_p: string, action: string, input: Record<string, unknown>) => {
      calls.push({ action, input });
      return o.run ? o.run(action, input) : "Done it.";
    },
  };
  return { client: client as unknown as KernelClient, calls, related, queries };
}
const byIdIn = (n: VNode, id: string): VElement => {
  const found = findAll(n, (e) => e.attrs.id === id)[0];
  assert.ok(found, `#${id} is shown`);
  return found;
};
function recordingHost() {
  const shown: VNode[] = [];
  let closed = 0;
  let onClose: (() => void) | null = null;
  const host: DialogHost = {
    show: (node, o) => {
      shown.push(node);
      onClose = o.onClose;
    },
    close: () => void closed++,
  };
  return { host, shown, closed: () => closed, escape: () => onClose?.() };
}

describe("the store screens (issue #289)", () => {
  test("a kind shows its stats above its list, each card on its own", async () => {
    const f = fakeClient();
    const view = new StoreView({ client: f.client, onChange: () => {}, navigate: () => {} });
    const page = await view.list(me("staff"), "deals.deal");
    const stats = byIdIn(page, "kind-stats");
    assert.equal(textContent(byIdIn(stats, "kind-stat-open")), "Open deals3Counts the first 400 deals;<U+000A>there are more.", "the result's note under the figure, a line break shown as a mark (issue #433)");
    // The other card failed and says so; the first still shows.
    assert.match(textContent(byIdIn(stats, "kind-stat-value")), /Open value.*Could not load this figure.*boom/);
    // Both queries in one request.
    assert.deepEqual(f.queries, [["openCount", "openValue"]]);
    // Above the list.
    const section = page as VElement;
    const ids = section.children.flatMap((c) => (c.kind === "el" && c.attrs.id ? [c.attrs.id] : []));
    // The list is in its own part (issue #331), under the stats.
    assert.ok(ids.indexOf("kind-stats") < ids.indexOf("store-body"), ids.join());
    assert.ok(byIdIn(byIdIn(page, "store-body"), "store-list"));
  });

  test("stats from ui.json's components list show as a page's do (issue #467)", async () => {
    const f = fakeClient({ listed: true });
    const view = new StoreView({ client: f.client, onChange: () => {}, navigate: () => {} });
    const page = await view.list(me("staff"), "deals.deal");
    const stats = byIdIn(page, "kind-stats");
    assert.match(textContent(byIdIn(stats, "kind-stat-open")), /^Open deals3/);
    assert.match(textContent(byIdIn(stats, "kind-stat-value")), /Open value.*Could not load this figure/);
    assert.deepEqual(f.queries, [["openCount", "openValue"]]);
  });

  test("with fill, the stats show busy first and fill in once loaded", async () => {
    const f = fakeClient();
    const filled: VNode[] = [];
    const view = new StoreView({ client: f.client, onChange: () => {}, navigate: () => {}, fill: (n) => void filled.push(n) });
    const page = await view.list(me("staff"), "deals.deal");
    assert.equal(byIdIn(page, "kind-stats").attrs["aria-busy"], "true");
    await new Promise((r) => setImmediate(r));
    // The stats and the list (issue #331) each fill their own part.
    const stats = filled.filter((n) => n.kind === "el" && n.attrs.id === "kind-stats");
    assert.equal(stats.length, 1);
    assert.equal(textContent(byIdIn(stats[0], "kind-stat-open")), "Open deals3Counts the first 400 deals;<U+000A>there are more.");
  });

  test("a detail screen shows related rows from the plugin's action, linking only real contacts", async () => {
    const f = fakeClient({ people: 12 });
    let changes = 0;
    const view = new StoreView({ client: f.client, onChange: () => void changes++, navigate: () => {} });
    const page = await view.edit(me("owner"), "deals.deal", "d1");
    assert.deepEqual(f.related, [{ sources: ["people", "notes"], id: "d1" }]);
    const people = byIdIn(page, "related-0");
    assert.equal(textContent(findAll(people, (e) => e.tag === "h2")[0]), "People");
    const links = findAll(people, (e) => e.tag === "a");
    assert.deepEqual(links.map((a) => a.attrs.href), ["#/contacts/c-real"], "a made-up id gets no link");
    // Ten rows a page, with a pager.
    assert.equal(findAll(people, (e) => e.tag === "tr").length, 11);
    assert.match(textContent(people), /Page 1 of 2/);
    await byIdIn(people, "related-next-0").on.click!();
    assert.equal(changes, 1);
    const next = byIdIn(await view.edit(me("owner"), "deals.deal", "d1"), "related-0");
    assert.match(textContent(next), /Page 2 of 2/);
    // An empty table shows the kind's text.
    assert.equal(textContent(byIdIn(page, "related-1")), "NotesNo notes.");
    // Under the form, before nothing else of the plugin's.
    const ids = (page as VElement).children.flatMap((c) => (c.kind === "el" && c.attrs.id ? [c.attrs.id] : []));
    assert.deepEqual(ids.slice(0, 2), ["store-form", "related"]);
  });

  test("a detail screen's actions follow the roles; one without input runs at once with { id }", async () => {
    const f = fakeClient();
    const view = new StoreView({ client: f.client, onChange: () => {}, navigate: () => {} });
    const staffPage = await view.edit(me("staff"), "deals.deal", "d1");
    assert.deepEqual(findAll(byIdIn(staffPage, "detail-actions"), (e) => e.tag === "button").map((b) => b.attrs.id), ["detail-act-archive"]);
    const page = await view.edit(me("owner"), "deals.deal", "d1");
    await byIdIn(page, "detail-act-archive").on.click!();
    assert.deepEqual(f.calls, [{ action: "archive", input: { id: "d1" } }]);
    assert.equal(textContent(byIdIn(await view.edit(me("owner"), "deals.deal", "d1"), "detail-result")), "Done it.");
  });

  test("an action with input opens a dialog, checks its fields, and sends { id, ...input }", async () => {
    const f = fakeClient();
    const d = recordingHost();
    const replaced: VNode[] = [];
    const view = new StoreView({ client: f.client, onChange: () => {}, navigate: () => {}, dialog: d.host, replace: (n) => void replaced.push(n) });
    const page = await view.list(me("marketer"), "deals.deal");
    const button = byIdIn(page, "act-move-d1");
    assert.equal(button.attrs["aria-haspopup"], "dialog");
    assert.equal(textContent(button), "Move…");
    await button.on.click!();
    assert.equal(d.shown.length, 1);
    const dialog = findAll(d.shown[0], (e) => e.attrs.role === "dialog")[0];
    assert.equal(dialog.attrs["aria-modal"], "true");
    assert.equal(dialog.attrs["aria-label"], "Move");
    assert.deepEqual(findAll(dialog, (e) => e.tag === "select").map((s) => s.attrs.name), ["f:stage"]);
    // A missing required value and a bad number: shown, nothing sent.
    await view.submitDialog({ "f:stage": "", "f:amount": "lots", "f:note": "" });
    assert.equal(f.calls.length, 0);
    assert.equal(d.shown.length, 2);
    assert.match(textContent(byIdIn(d.shown[1], "dialog-problems")), /Stage: required.*Amount: not a number/);
    // What was typed stays.
    assert.equal(findAll(d.shown[1], (e) => e.attrs.name === "f:amount")[0].attrs.value, "lots");
    // Good values: empty optional fields are left out.
    await view.submitDialog({ "f:stage": "won", "f:amount": "1200", "f:note": "" });
    assert.deepEqual(f.calls, [{ action: "move", input: { id: "d1", stage: "won", amount: 1200 } }]);
    assert.equal(d.closed(), 1);
    assert.equal(view.dialogNode(), null);
    // The row shows what came back, in its own cell, with the button that
    // focus goes back to.
    const cell = replaced.at(-1)!;
    assert.equal((cell as VElement).attrs.id, "actions-d1");
    assert.equal(textContent(byIdIn(cell, "result-d1")), "Done it.");
    byIdIn(cell, "act-move-d1");
  });

  test("the kernel's refusal of an input keeps the dialog open with its problems; Escape forgets it", async () => {
    const f = fakeClient({ run: async () => Promise.reject(new KernelApiError(400, "input.invalid", "input does not match the action's input fields", [{ path: "/stage", message: "stage must be one of new, won, lost" }])) });
    const d = recordingHost();
    const view = new StoreView({ client: f.client, onChange: () => {}, navigate: () => {}, dialog: d.host });
    const page = await view.edit(me("owner"), "deals.deal", "d1");
    await byIdIn(page, "detail-act-move").on.click!();
    await view.submitDialog({ "f:stage": "won" });
    assert.equal(f.calls.length, 1);
    assert.equal(d.closed(), 0);
    assert.match(textContent(byIdIn(d.shown.at(-1)!, "dialog-problems")), /\/stage: stage must be one of new, won, lost/);
    d.escape();
    assert.equal(view.dialogNode(), null);
    // A choice not among the options never reaches the kernel.
    await byIdIn(page, "detail-act-move").on.click!();
    await view.submitDialog({ "f:stage": "maybe" });
    assert.equal(f.calls.length, 1);
    assert.match(textContent(byIdIn(d.shown.at(-1)!, "dialog-problems")), /Stage: choose one of the listed options/);
    // Cancel closes it.
    await byIdIn(view.dialogNode()!, "dialog-cancel").on.click!();
    assert.equal(view.dialogNode(), null);
    assert.equal(d.closed(), 1);
  });
});

// ---------------------------------------------------------------- the dialog in a page

describe("the dialog (issue #289)", () => {
  test("Tab wraps inside it, both ways, and enters it from outside", () => {
    assert.equal(trapTab(3, 2, false), 0);
    assert.equal(trapTab(3, 0, true), 2);
    assert.equal(trapTab(3, 1, false), null);
    assert.equal(trapTab(3, -1, false), 0);
    assert.equal(trapTab(3, -1, true), 2);
    assert.equal(trapTab(0, -1, false), null);
  });

  test("it makes the page inert, traps focus, closes on Escape and gives focus back by id", async () => {
    const doc = new Doc();
    const app = doc.make("div", "app");
    doc.body.append(app);
    const palette = doc.make("div", "palette-host");
    doc.body.append(palette);
    const opener = doc.make("button", "act-move-d1");
    app.append(opener);
    opener.focus();
    const host = installDialog(doc as unknown as Document, { addEventListener: () => {} } as unknown as Window);
    const view = new StoreView({ client: fakeClient().client, onChange: () => {}, navigate: () => {}, dialog: host });
    view.openDialog(kind, kind.list!.actions[0], "d1", "row");
    assert.equal(app.inert, true);
    const dialog = doc.byId("dialog-host")!.all().find((e) => e.attrs.get("role") === "dialog")!;
    assert.equal(dialog.attrs.get("aria-modal"), "true");
    // Focus is on the first field.
    assert.equal((doc.activeElement as El).attrs.get("name"), "f:stage");
    // Tab from the last control goes to the first; Shift+Tab back.
    const tabbable = doc.byId("dialog-host")!.all().filter((e) => ["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(e.tag) && e.attrs.get("tabindex") !== "-1");
    assert.deepEqual(tabbable.map((e) => e.attrs.get("id") ?? e.attrs.get("name")), ["f:stage", "f:amount", "f:note", "dialog-cancel", "dialog-run"]);
    tabbable.at(-1)!.focus();
    assert.equal(doc.key("Tab"), true);
    assert.equal(doc.activeElement, tabbable[0]);
    assert.equal(doc.key("Tab", true), true);
    assert.equal(doc.activeElement, tabbable.at(-1));
    assert.equal(doc.key("Tab"), true);
    assert.equal(doc.key("Tab"), false, "in the middle the browser moves on");
    // The palette may not open over it: its host is inert and its shortcut
    // stops here.
    assert.equal(palette.inert, true);
    assert.deepEqual(doc.press("k", { ctrlKey: true }), { taken: true, stopped: true });
    assert.deepEqual(doc.press("k", { metaKey: true }), { taken: true, stopped: true });
    // After a failed submit, focus is on the first field with a problem.
    await view.submitDialog({ "f:stage": "won", "f:amount": "lots", "f:note": "" });
    assert.equal((doc.activeElement as El).attrs.get("name"), "f:amount");
    assert.equal((doc.activeElement as El).attrs.get("aria-invalid"), "true");
    // The page's row was drawn again meanwhile: focus finds the new button.
    const again = doc.make("button", "act-move-d1");
    app.children.splice(0, 1, again);
    assert.equal(doc.key("Escape"), true);
    assert.equal(view.dialogNode(), null, "the view forgets it");
    assert.equal(app.inert, false);
    assert.equal(palette.inert, false);
    assert.deepEqual(doc.press("k", { ctrlKey: true }), { taken: false, stopped: false }, "closed, the palette's shortcut works again");
    assert.equal(doc.byId("dialog-host")!.children.length, 0);
    assert.equal(doc.activeElement, again);
  });
});

// Just enough of a document for installDialog and mount: elements with ids,
// focus, querySelectorAll by tag, and keydown listeners.
class El {
  readonly tag: string;
  readonly attrs = new Map<string, string>();
  children: (El | { data: string })[] = [];
  parent: El | null = null;
  inert = false;
  disabled = false;
  id = "";
  readonly doc: Doc;
  constructor(tag: string, doc: Doc) {
    this.tag = tag.toUpperCase();
    this.doc = doc;
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
    if (n === "id") this.id = v;
    if (n === "disabled") this.disabled = true;
  }
  getAttribute(n: string) {
    return this.attrs.get(n) ?? null;
  }
  addEventListener() {}
  append(c: El) {
    c.parent = this;
    this.children.push(c);
  }
  appendChild(c: El | { data: string }) {
    if (c instanceof El) c.parent = this;
    this.children.push(c);
    return c;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  removeChild(c: unknown) {
    this.children = this.children.filter((x) => x !== c);
  }
  focus() {
    this.doc.activeElement = this;
  }
  all(): El[] {
    return this.children.flatMap((c) => (c instanceof El ? [c, ...c.all()] : []));
  }
  querySelectorAll(selector: string): El[] {
    if (selector === '[aria-invalid="true"]') return this.all().filter((e) => e.attrs.get("aria-invalid") === "true");
    const tags = selector.split(",").map((s) => s.trim().replace(/\[.*$/, "").toUpperCase());
    return this.all().filter((e) => tags.includes(e.tag) || (selector.includes("[tabindex]") && e.attrs.has("tabindex")));
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}
class Doc {
  activeElement: El | null = null;
  readonly body: El;
  readonly #keys: ((e: unknown) => void)[] = [];
  constructor() {
    this.body = new El("body", this);
  }
  make(tag: string, id: string) {
    const e = new El(tag, this);
    e.setAttribute("id", id);
    return e;
  }
  createElement(tag: string) {
    return new El(tag, this);
  }
  createTextNode(data: string) {
    return { data };
  }
  getElementById(id: string) {
    return this.byId(id);
  }
  byId(id: string): El | null {
    return [this.body, ...this.body.all()].find((e) => e.id === id) ?? null;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    if (type === "keydown") this.#keys.push(fn);
  }
  // Presses a key; true when the dialog took it (preventDefault).
  key(key: string, shiftKey = false): boolean {
    return this.press(key, { shiftKey }).taken;
  }
  press(key: string, mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }): { taken: boolean; stopped: boolean } {
    let taken = false;
    let stopped = false;
    for (const fn of this.#keys) {
      if (stopped) break;
      fn({ key, shiftKey: false, ctrlKey: false, metaKey: false, ...mods, preventDefault: () => void (taken = true), stopImmediatePropagation: () => void (stopped = true) });
    }
    return { taken, stopped };
  }
}
