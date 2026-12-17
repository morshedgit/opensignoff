// Issue #349: plugin dependencies. A plugin lists the other plugins it works
// with in its manifest's `uses`. This starts the real kernel and checks:
// - an install that refers to another plugin's kind or event without `uses`
//   is refused; with it, an install whose required plugin is missing is
//   allowed, and its card says so and still offers Approve;
// - the plugin page's "Works with" and "Used by", and MCP get_plugin;
// - the update card names what the plugins that use it lose;
// - the uninstall card lists them, a required one first;
// - the MCP approve summaries, and Approve withheld on a malformed list.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { approvalProblems, payloadView, relationsLine } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { textContent } from "../src/shell/vdom.ts";
import { usedByLines, worksWithLines } from "../worker/kernel/uses-lines.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, probeWorker, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

const LIB = "dep-library";
const USER = "dep-user";

const FOLDER = { name: "folder", title: "Folder", plural: "Folders", fields: [{ name: "label", title: "Label", type: "text" }, { name: "color", title: "Color", type: "text" }] };

// The plugin others use: a kind and an event of its own.
function library(version = "1.0.0", change?: (m: any) => void): Bundle {
  const b = bundle({ name: LIB, version, scopes: ["store.write", "events.emit"], events: { emits: [{ type: `${LIB}.saved`, description: "A folder was saved." }] } });
  const m = JSON.parse(b["manifest.json"]);
  m.store = { kinds: [structuredClone(FOLDER)] };
  change?.(m);
  b["manifest.json"] = JSON.stringify(m, null, 2);
  return b;
}

// The plugin that uses it: a subscription to its event and a link to its
// kind.
function user(uses: boolean): Bundle {
  const b = bundle({
    name: USER,
    scopes: ["store.write", "events.subscribe"],
    events: { subscribes: [`${LIB}.saved`] },
    worker: probeWorker().replace("export default {\n  actions: {", `export default {\n  events: { "${LIB}.saved"() {} },\n  actions: {`),
  });
  const m = JSON.parse(b["manifest.json"]);
  m.store = { kinds: [{ name: "note", title: "Note", plural: "Notes", fields: [{ name: "folder", title: "Folder", type: "link", to: `${LIB}.folder` }] }] };
  if (uses) m.uses = [{ plugin: LIB, kinds: [`${LIB}.folder`], events: [`${LIB}.saved`], required: true }];
  b["manifest.json"] = JSON.stringify(m, null, 2);
  return b;
}

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
});

after(async () => {
  await k?.stop();
});

async function card(id: string) {
  const r = await A.get(`/approvals/${id}`, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function decide(id: string, decision: "approve" | "reject") {
  const c = await card(id);
  const r = await A.post(`/approvals/${id}/decision`, { decision, shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function install(b: Bundle) {
  const r = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body.ticket.approvalId as string;
}

describe("plugin dependencies (issue #349)", () => {
  test("a reference to another plugin's kind or event needs uses", async () => {
    const r = await k.post("/test/plugins/install", { bundle: user(false) });
    assert.equal(r.status, 422, JSON.stringify(r.body));
    const codes = (r.body.errors ?? r.body.error?.details ?? []).map((e: { code?: string }) => e.code);
    assert.ok(JSON.stringify(r.body).includes("manifest.uses"), JSON.stringify(r.body));
    assert.ok(codes.length === 0 || codes.every((c: string) => c === "manifest.uses"), JSON.stringify(r.body));
  });

  test("installing a plugin whose required plugin is missing is allowed; the card says so plainly", async () => {
    const id = await install(user(true));
    const c = await card(id);
    assert.deepEqual(c.payload.worksWith, [{ plugin: LIB, displayName: null, installed: false, version: null, required: true, kinds: [`${LIB}.folder`], events: [`${LIB}.saved`], catalog: false, waiting: false }]);
    assert.deepEqual(approvalProblems(c), [], "Approve is still offered");
    const html = textContent(payloadView(c.payload, "plugin", id));
    assert.match(html, /Required and not installed: dep-library/);
    assert.match(html, /You can still approve this first/);
    assert.match(html, /Works with/);
    // The MCP approve tool's summary says the same.
    assert.match(worksWithLines(c.payload.worksWith).join("\n"), /dep-library: not installed, required\. It cannot do its job until that plugin is installed too/);
    // A malformed list withholds Approve.
    for (const worksWith of [[{ ...c.payload.worksWith[0], plugin: "Not A Name" }], [{ ...c.payload.worksWith[0], required: "yes" }], "dep-library"]) {
      assert.notDeepEqual(approvalProblems({ ...c, payload: { ...c.payload, worksWith } }), [], JSON.stringify(worksWith));
    }
    assert.equal((await decide(id, "approve")).state, "approved");
  });

  test("then the plugin it uses: the user's page and MCP show both directions", async () => {
    const id = await install(library());
    assert.deepEqual((await card(id)).payload.worksWith, []);
    assert.equal((await decide(id, "approve")).state, "approved");
    const lib = await A.get(`/plugins/${LIB}/ui`, owner);
    assert.deepEqual(lib.body.usedBy, [{ plugin: USER, displayName: `Test ${USER}`, required: true, kinds: [`${LIB}.folder`], events: [`${LIB}.saved`] }]);
    assert.deepEqual(lib.body.worksWith, []);
    const usr = await A.get(`/plugins/${USER}/ui`, owner);
    assert.equal(usr.body.worksWith[0].installed, true);
    assert.equal(usr.body.worksWith[0].version, "1.0.0");
    assert.deepEqual(usr.body.usedBy, []);
    // The plugin page's line, both ways.
    assert.equal(textContent(relationsLine("plugin-relations", usr.body.worksWith, usr.body.usedBy)!), `Works with: Test ${LIB} (${LIB}) (installed, required).`);
    assert.equal(textContent(relationsLine("plugin-relations", lib.body.worksWith, lib.body.usedBy)!), `Used by: Test ${USER} (${USER}) (requires it).`);
    assert.equal(relationsLine("plugin-relations", [], []), null);

    const me = await A.get("/me", owner);
    const tok = await A.post("/mcp/tokens", { userId: me.body.user.id, label: "uses test" }, owner);
    const client = new Client({ name: "opensignoff-uses-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
    try {
      const got = (await client.callTool({ name: "get_plugin", arguments: { plugin: LIB } })) as { content: { text: string }[] };
      const v = JSON.parse(got.content.map((x) => x.text).join(""));
      assert.deepEqual(v.uses, []);
      assert.equal(v.usedBy[0].plugin, USER);
      assert.equal(v.usedBy[0].required, true);
      assert.equal(v.usedBy[0].displayName.kind, "untrusted_text");
      const got2 = (await client.callTool({ name: "get_plugin", arguments: { plugin: USER } })) as { content: { text: string }[] };
      const v2 = JSON.parse(got2.content.map((x) => x.text).join(""));
      assert.deepEqual(v2.uses.map((u: { plugin: string; installed: boolean; required: boolean; inCatalog: boolean }) => [u.plugin, u.installed, u.required, u.inCatalog]), [[LIB, true, true, false]]);
    } finally {
      await client.close();
    }
  });

  test("an update that removes a field, a kind's field renamed or an event another plugin uses names that plugin and what it loses", async () => {
    const next = library("1.1.0", (m) => {
      m.store.kinds[0].fields = m.store.kinds[0].fields.filter((f: { name: string }) => f.name !== "color");
      m.events.emits = [];
      m.scopes = m.scopes.filter((s: string) => s !== "events.emit");
      delete m.events;
    });
    const r = await k.post(`/test/plugins/${LIB}/upgrade`, { bundle: next });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const c = await card(r.body.ticket.approvalId);
    assert.deepEqual(c.payload.usesLosses, [{ plugin: USER, displayName: `Test ${USER}`, required: true, kinds: [], fields: [{ kind: `${LIB}.folder`, field: "color" }], events: [`${LIB}.saved`] }]);
    assert.deepEqual(approvalProblems(c), []);
    const html = textContent(payloadView(c.payload, "plugin", c.approvalId));
    assert.match(html, /removes what other installed plugins use/);
    assert.match(html, /the field color of dep-library.folder \(removed or renamed\)/);
    assert.notDeepEqual(approvalProblems({ ...c, payload: { ...c.payload, usesLosses: [{ ...c.payload.usesLosses[0], fields: [{ kind: 1 }] }] } }), []);
    await decide(r.body.ticket.approvalId, "reject");
  });

  test("the uninstall card lists the installed plugins that use it, a required one first", async () => {
    const r = await A.post(`/plugins/${LIB}/uninstall`, {}, owner);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const id = r.body.ticket?.approvalId ?? r.body.approvalId;
    const c = await card(id);
    assert.deepEqual(c.payload.usedBy, [{ plugin: USER, displayName: `Test ${USER}`, required: true, kinds: [`${LIB}.folder`], events: [`${LIB}.saved`] }]);
    assert.deepEqual(approvalProblems(c), []);
    const html = textContent(payloadView(c.payload, "plugin", id));
    assert.ok(html.indexOf("Required by dep-user") >= 0 && html.indexOf("Required by dep-user") < html.indexOf("If you approve"), html);
    assert.match(html, /keep the frozen copies of what was already approved[^.]*\. Those that receive its events stop receiving them\./);
    // A plugin that only subscribes to its events: no word of kinds or items.
    const onlyEvents = usedByLines([{ plugin: "listener", required: false, kinds: [], events: [`${LIB}.saved`] }]).join("\n");
    assert.match(onlyEvents, /Those that receive its events stop receiving them\./);
    assert.doesNotMatch(onlyEvents, /frozen|items/);
    assert.match(usedByLines(c.payload.usedBy).join("\n"), /Required by dep-user: that plugin cannot do its job without it/);
    assert.notDeepEqual(approvalProblems({ ...c, payload: { ...c.payload, usedBy: [{ plugin: USER }] } }), []);
    await decide(id, "reject");
  });
});
