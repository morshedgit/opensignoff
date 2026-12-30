// The plugin catalog (issue #343, docs/catalog.md).
//
// 1. Every folder of catalog/ is a bundle the contract accepts, with a README
//    that says what it does, why it needs each permission and what it sends
//    or publishes, and nothing in it that names a real business or person
//    (the review rules of docs/catalog.md, checked generically).
// 2. The generated module: an empty catalog without the folder.
// 3. Which catalog version an installed plugin follows, from hashes alone.
// 4. On a real kernel: the list (app and MCP), an install from the catalog,
//    a same-name plugin installed outside the catalog ("your own version")
//    switched to the catalog's with its data kept, a workspace change on top
//    ("based on catalog X"), and the refusals (its own migrations, a version
//    not lower, a request already waiting).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { namedComponents, pageComponents, validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { installedState } from "../worker/kernel/catalog-state.ts";
import { ApprovalInbox } from "../src/shell/approvals.ts";
import { httpClient } from "../src/shell/client.ts";
import { findAll, textContent } from "../src/shell/vdom.ts";
import { CATALOG_DIR, catalogModule, readCatalog } from "./catalog.ts";
import { catalogBundle, catalogTestKernel, type CatalogTestKernel } from "./catalog-kit.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const catalog = readCatalog();
const NAMES = ["automations", "backup-google-drive", "backup-s3", "campaigns", "dark-look", "design-kit", "forms", "landing-pages", "latest-posts", "media-library", "segments", "site-hooks", "templates", "transactional-email"];

describe("the catalog folder", () => {
  test("holds the catalog's plugins, one folder each, named as their manifest", () => {
    assert.deepEqual(catalog.map((c) => c.name), NAMES);
    for (const c of catalog) assert.equal(JSON.parse(c.bundle["manifest.json"]).name, c.name);
  });

  test("every plugin validates against the contract, and README.md and tests/ are not part of its bundle", () => {
    for (const c of catalog) {
      const r = validateBundle(c.bundle);
      assert.deepEqual(r.errors, [], c.name);
      assert.ok(Object.keys(c.bundle).every((p) => p !== "README.md" && !p.startsWith("tests/")), c.name);
    }
  });

  // Issue #467 (and #455): the plugin's own screen (Plugins › Installed ›
  // its name) shows its pages, so a component a kind or an approval names
  // sits in ui.json's components list, never on a page, and a plugin with
  // nothing to configure ships no pages.
  test("no plugin's pages hold what its kinds show: those components are in the components list", () => {
    for (const c of catalog) {
      const ui = JSON.parse(c.bundle["ui.json"]);
      const named = namedComponents(JSON.parse(c.bundle["manifest.json"]).store?.kinds);
      const onPages = (ui.pages as { components: Record<string, unknown>[] }[]).flatMap(pageComponents).map((x) => x.id as string);
      assert.deepEqual(onPages.filter((id) => named.views.has(id) || named.statCards.has(id)), [], c.name);
      for (const page of ui.pages as { components: unknown[] }[]) assert.ok(page.components.length > 0, c.name);
    }
    const pageless = catalog.filter((c) => JSON.parse(c.bundle["ui.json"]).pages.length === 0).map((c) => c.name);
    assert.deepEqual(pageless, ["automations", "campaigns", "dark-look", "design-kit", "forms", "landing-pages", "segments", "site-hooks", "templates", "transactional-email"]);
  });

  test("every plugin has its own tests and a README with what it does, its permissions and what it sends or publishes", () => {
    for (const c of catalog) {
      assert.ok(existsSync(join(root, CATALOG_DIR, c.name, "tests", `${c.name}.test.ts`)), `${c.name} has tests/${c.name}.test.ts`);
      assert.match(c.readme, /^# \S/, c.name);
      assert.match(c.readme, /^## Permissions$/m, c.name);
      assert.match(c.readme, /^## What it sends or publishes$/m, c.name);
      for (const scope of JSON.parse(c.bundle["manifest.json"]).scopes as string[]) assert.ok(c.readme.includes(`\`${scope}\``), `${c.name}'s README explains ${scope}`);
    }
  });

  test("the catalog's author, and text that names no real business, person, address or workspace thing", () => {
    // Addresses only on example domains; no ids of a workspace's files,
    // things or contacts; web addresses only on hosts anyone may use
    // (public services such as Google's APIs and its developer consoles).
    // Issue #353: the public S3-compatible storage services' own addresses:
    // an account's host only as a wildcard (or the suffix written in text)
    // or as the one made-up placeholder, never a real account; Amazon S3's
    // and Filebase's shared regional endpoints.
    const HOSTS = /^(127\.0\.0\.1|localhost|example\.(com|org|net|test)|[a-z0-9.-]*\.example\.com|(images\.)?unsplash\.com|(images\.)?pexels\.com|fonts\.(googleapis|gstatic)\.com|(www|oauth2)\.googleapis\.com|(developers|console\.cloud)\.google\.com|www\.w3\.org|github\.com|(\*\.|0123456789abcdef0123456789abcdef\.)?(eu\.)?r2\.cloudflarestorage\.com|(\*\.|s3\.us-west-004\.)?backblazeb2\.com|s3(\.[a-z]{2}-[a-z]+-\d)?\.amazonaws\.com|s3\.filebase\.(io|com))$/;
    for (const c of catalog) {
      const manifest = JSON.parse(c.bundle["manifest.json"]);
      assert.deepEqual(manifest.author, { name: "opensignoff catalog", url: "https://github.com/morshedgit/opensignoff" }, c.name);
      for (const host of (manifest.http?.allowedHosts ?? []) as string[]) assert.match(host.toLowerCase(), HOSTS, `catalog/${c.name}/manifest.json: the allowed host ${host}`);
      // The bundle, its README and its own tests.
      const testsDir = join(root, CATALOG_DIR, c.name, "tests");
      const tests = existsSync(testsDir) ? Object.fromEntries(readdirSync(testsDir).map((f) => [`tests/${f}`, readFileSync(join(testsDir, f), "utf8")])) : {};
      for (const [path, text] of Object.entries({ ...c.bundle, "README.md": c.readme, ...tests })) {
        if (path === "icon.png") continue;
        const where = `catalog/${c.name}/${path}`;
        // Any domain-like word, with or without a scheme.
        for (const m of text.matchAll(/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|ca|org|net|io|co|app|dev)\b/gi)) assert.match(m[0].toLowerCase(), HOSTS, `${where}: the domain ${m[0]}`);
        assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, `${where}: an id of a workspace's thing`);
        assert.doesNotMatch(text, /\/_os\/m\/[A-Za-z0-9]/, `${where}: an address of a workspace's file`);
        for (const m of text.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)/g)) assert.match(m[1], /^example\.(com|org|net|test)$/, `${where}: the address ${m[0]}`);
        for (const m of text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) assert.match(m[1].toLowerCase(), HOSTS, `${where}: the host ${m[1]}`);
        assert.doesNotMatch(text, /\+?\b1?[ -.]?\(?\d{3}\)?[ -.]\d{3}[ -.]\d{4}\b/, `${where}: a phone number`);
      }
    }
  });

  test("text files have LF line endings, so the bundle (and its hash) is the same on every checkout", () => {
    for (const c of catalog) for (const [p, text] of Object.entries(c.bundle)) if (p !== "icon.png") assert.ok(!text.includes("\r"), `catalog/${c.name}/${p}`);
  });

  test("without a catalog folder the generated module is an empty list, so removing the folder breaks nothing", () => {
    const empty = mkdtempSync(join(tmpdir(), "catalog-none-"));
    try {
      assert.deepEqual(readCatalog(empty), []);
      assert.match(catalogModule(readCatalog(empty)), /export const CATALOG: [^=]+= \[\];/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
    // The kernel's code imports the generated module, never catalog/ itself.
    for (const f of readdirSync(join(root, "worker", "kernel"))) {
      if (f.endsWith(".ts")) assert.doesNotMatch(readFileSync(join(root, "worker", "kernel", f), "utf8"), /from ["'][./]*catalog\//, f);
    }
  });
});

describe("which catalog version an installed plugin follows", () => {
  const known = new Map([
    ["h1", "1.0.0"],
    ["h2", "1.1.0"],
  ]);
  test("the catalog's own bundle: installed from the catalog, nothing offered", () => {
    assert.deepEqual(installedState("h2", [], known, "1.1.0"), { state: "catalog", basedOn: "1.1.0", offer: null });
  });
  test("an earlier catalog bundle: an update is offered", () => {
    assert.deepEqual(installedState("h1", [], known, "1.1.0"), { state: "update", basedOn: "1.0.0", offer: "upgrade" });
  });
  test("a bundle the catalog never shipped: the workspace's own version, based on the newest catalog version it was installed at", () => {
    assert.deepEqual(installedState("x", ["y", "h1", "h2"], known, "1.1.0"), { state: "own", basedOn: "1.0.0", offer: "upgrade" });
    assert.deepEqual(installedState("x", ["y"], known, "1.1.0"), { state: "own", basedOn: null, offer: "upgrade" });
  });
});

// A catalog bundle as a workspace might have changed it.
function changed(name: string, version: string, extra: Bundle = {}): Bundle {
  const b = catalogBundle(name);
  const m = JSON.parse(b["manifest.json"]);
  m.version = version;
  m.description = `${m.description} Changed in this workspace.`;
  return { ...b, "manifest.json": JSON.stringify(m, null, 2), ...extra };
}

describe("the catalog on a kernel", () => {
  let t: CatalogTestKernel;
  before(async () => {
    t = await catalogTestKernel("segments");
  });
  after(async () => {
    await t?.stop();
  });

  const entry = async (name: string, as = t.owner) => {
    const r = await t.A.get("/catalog", as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.plugins.find((p: { name: string }) => p.name === name);
  };
  // A ticket's title, as its line in the approval list shows it.
  const titleOf = async (approvalId: string): Promise<string> => {
    const r = await t.A.get("/approvals?state=all&limit=200", t.owner);
    return r.body.approvals.find((a: { approvalId: string }) => a.approvalId === approvalId).title.text;
  };

  test("every role sees the list; only an Owner sees what may be asked for", async () => {
    const r = await t.A.get("/catalog", t.owner);
    assert.deepEqual(r.body.plugins.map((p: { name: string }) => p.name), NAMES);
    const forms = r.body.plugins.find((p: { name: string }) => p.name === "forms");
    assert.equal(forms.state, "available");
    assert.equal(forms.offer, "install");
    assert.ok(forms.scopes.some((s: { name: string; title: string }) => s.name === "gate.publish" && /Publish pages/.test(s.title)));
    assert.match(forms.icon, /^\/api\/catalog\/forms\/icon\?v=/);
    const icon = await t.k.request("GET", forms.icon.replace(/^\/api/, "/api"), { headers: { cookie: t.owner.cookie } });
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    const staff = await entry("forms", t.staff);
    assert.equal(staff.offer, null);
    const refused = await t.A.post("/catalog/forms/request", {}, t.staff);
    assert.equal(refused.status, 403);
    assert.equal((await t.A.post("/catalog/no-such-plugin/request", {}, t.owner)).status, 404);
  });

  test("MCP: list_catalog lists it with untrusted text wrapped; request_install with catalog makes the normal install ticket", async () => {
    const c = await t.mcp();
    const list = await t.tool(c, "list_catalog");
    assert.equal(list.isError, false, JSON.stringify(list.value));
    const tpl = list.value.plugins.find((p: { name: string }) => p.name === "templates");
    assert.equal(tpl.description.kind, "untrusted_text");
    assert.equal(tpl.offer, "install");
    assert.equal((await t.tool(c, "request_install", { catalog: "templates", bundle: catalogBundle("templates") })).value.error.code, "input.invalid");
    assert.equal((await t.tool(c, "request_install", { catalog: "no-such-plugin" })).value.error.code, "catalog.unknown");
    const r = await t.tool(c, "request_install", { catalog: "templates" });
    assert.equal(r.isError, false, JSON.stringify(r.value));
    assert.deepEqual(r.value.catalog, { plugin: "templates", mode: "install" });
    const card = (await t.approvals()).find((a) => a.approvalId === r.value.approvalId);
    assert.equal(card.payload.kind, "plugin_install");
    assert.match(await titleOf(r.value.approvalId), /^Install Email templates 4\.10\.0 from the catalog$/);
    assert.deepEqual(card.payload.catalog, { version: "4.10.0", replacesOwn: false, basedOn: null });
    // Nothing is installed until a yes; a second request waits for the first.
    assert.equal((await entry("templates")).state, "available");
    assert.equal((await entry("templates")).waiting, true);
    assert.equal((await entry("templates")).waitingId, r.value.approvalId);
    // Issue #447: a non-Owner sees that it waits, not the ticket's id.
    const asStaff = await entry("templates", t.staff);
    assert.equal(asStaff.waiting, true);
    assert.equal(asStaff.waitingId, null);
    assert.equal((await t.A.post("/catalog/templates/request", {}, t.owner)).status, 409);
    await t.decide(r.value.approvalId, "approve");
    const e = await entry("templates");
    assert.equal(e.state, "catalog");
    assert.equal(e.installedVersion, "4.10.0");
    // Staff over MCP: no offer, and request_install is an Owner's.
    const s = await t.mcp(t.staff);
    const sl = await t.tool(s, "list_catalog");
    assert.equal(sl.value.plugins[0].offer, undefined);
    assert.equal((await t.tool(s, "request_install", { catalog: "forms" })).value.error.code, "auth.forbidden");
  });

  // Issue #349: the catalog plugins declare what they use of each other.
  test("works with and used by: on the tab, over MCP, and on an install card that offers the missing catalog plugins", async () => {
    // templates is installed (the test above); nothing else is.
    const campaigns = await entry("campaigns");
    assert.deepEqual(
      campaigns.uses.map((u: { plugin: string; installed: boolean; required: boolean; catalog: boolean }) => [u.plugin, u.installed, u.required, u.catalog]),
      [["templates", true, true, true], ["segments", false, true, true], ["design-kit", false, true, true]],
    );
    const templates = await entry("templates");
    assert.deepEqual(
      templates.usedBy.map((u: { plugin: string; required: boolean; installed: boolean }) => [u.plugin, u.required, u.installed]),
      [["automations", true, false], ["campaigns", true, false], ["dark-look", false, false]],
    );
    const c = await t.mcp();
    const listed = (await t.tool(c, "list_catalog")).value.plugins.find((p: { name: string }) => p.name === "automations");
    assert.deepEqual(listed.uses.find((u: { plugin: string }) => u.plugin === "landing-pages"), { plugin: "landing-pages", displayName: null, installed: false, required: false, kinds: ["landing-pages.page"], events: [], inCatalog: true });
    // A campaigns install with segments missing is allowed; its card says so
    // and still offers Approve.
    const r = await t.A.post("/catalog/campaigns/request", {}, t.owner);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const card = async () => (await t.approvals()).find((a) => a.approvalId === r.body.ticket.approvalId);
    const before = (await card()).payload.worksWith;
    assert.deepEqual(before.find((u: { plugin: string }) => u.plugin === "segments"), { plugin: "segments", displayName: null, installed: false, version: null, required: true, kinds: ["segments.segment"], events: [], catalog: true, waiting: false });
    assert.equal(before.find((u: { plugin: string }) => u.plugin === "templates").installed, true);
    // The card in the inbox, as the Owner sees it: its offer button is the
    // catalog's own request, a ticket of its own.
    const id = r.body.ticket.approvalId as string;
    const client = httpClient(`${t.k.url.origin}/api`, (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", t.owner.cookie);
      headers.set("origin", t.k.url.origin);
      return fetch(input, { ...init, headers });
    });
    const inbox = new ApprovalInbox({ client, onChange() {} });
    await inbox.render();
    inbox.openLine(id);
    let view = await inbox.render();
    assert.ok(findAll(view, (e) => e.attrs.id === "works-with-missing").length, "a required plugin that is missing is said plainly");
    const offer = findAll(view, (e) => e.attrs.id === "catalog-offer-segments")[0];
    assert.ok(offer, "the card offers to request segments from the catalog");
    assert.equal(findAll(view, (e) => e.attrs.id === "catalog-offer-templates").length, 0, "nothing offered for an installed plugin");
    await inbox.requestFromCatalog(id, "segments");
    view = await inbox.render();
    assert.match(textContent(findAll(view, (e) => e.attrs.id === "catalog-offer-note-segments")[0]), /Requested segments from the catalog/);
    assert.equal(findAll(view, (e) => e.attrs.id === "catalog-offer-segments").length, 0, "offered once");
    assert.equal((await card()).payload.worksWith.find((u: { plugin: string }) => u.plugin === "segments").waiting, true);
    const seg = (await t.approvals()).find((a) => a.payload?.kind === "plugin_install" && a.plugin?.name === "segments" && a.state === "pending");
    assert.ok(seg, "segments waits for its own sign-off");
    // The card changed under the open view (waiting): it was loaded again,
    // so Approve on it still goes through.
    await inbox.decide(id, { decision: "approve", comment: "" });
    assert.equal((await card()).state, "approved");
    assert.equal((await entry("campaigns")).state, "catalog");
    assert.equal((await t.decide(seg.approvalId, "reject")).status, 200);
  });

  test("a same-name plugin installed outside the catalog is your own version; switching keeps its store data", async () => {
    await t.install(changed("segments", "4.2.0"));
    let e = await entry("segments");
    assert.equal(e.state, "own");
    assert.equal(e.basedOn, null);
    assert.equal(e.installedVersion, "4.2.0");
    assert.equal(e.offer, "upgrade");
    const saved = await t.A.post("/store/segments.segment", { name: "Kept", data: { description: "made before the switch" } }, t.owner);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const thingId = saved.body.thing?.id ?? saved.body.id;

    const r = await t.A.post("/catalog/segments/request", {}, t.owner);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.mode, "upgrade");
    const card = (await t.approvals()).find((a) => a.approvalId === r.body.ticket.approvalId);
    assert.equal(card.payload.kind, "plugin_upgrade");
    assert.match(await titleOf(r.body.ticket.approvalId), /^Switch segments 4\.2\.0 to the catalog version 4\.5\.0, replacing this workspace's own version$/);
    assert.deepEqual(card.payload.catalog, { version: "4.5.0", replacesOwn: true, basedOn: null });
    assert.ok(card.payload.installed["manifest.json"].includes("Changed in this workspace."), "the card diffs against the own version");
    assert.equal((await t.decide(r.body.ticket.approvalId, "approve")).status, 200);

    e = await entry("segments");
    assert.equal(e.state, "catalog");
    assert.equal(e.installedVersion, "4.5.0");
    const kept = await t.A.get(`/store/segments.segment/${thingId}`, t.owner);
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.match(JSON.stringify(kept.body), /made before the switch/);
  });

  test("changed in the workspace after that: your own version, based on catalog 4.5.0; a version not lower than the catalog's is refused with the reason", async () => {
    const up = await t.k.post("/test/plugins/segments/upgrade", { bundle: changed("segments", "4.5.1") });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    await t.decide(up.body.ticket.approvalId, "approve");
    const e = await entry("segments");
    assert.equal(e.state, "own");
    assert.equal(e.basedOn, "4.5.0");
    assert.equal(e.offer, null);
    assert.match(e.blocked, /The installed version 4\.5\.1 is not lower than the catalog's 4\.5\.0/);
    const r = await t.A.post("/catalog/segments/request", {}, t.owner);
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /not lower than the catalog's/);
  });

  test("a workspace version that added its own migrations cannot be switched: the reason says to merge through the AI", async () => {
    const own = changed("forms", "1.3.0", { "migrations/0003_extra.sql": "CREATE TABLE extra (id INTEGER PRIMARY KEY);\n" });
    await t.install(own);
    const e = await entry("forms");
    assert.equal(e.state, "own");
    assert.equal(e.offer, null);
    assert.match(e.blocked, /added database migrations the catalog's version does not have \(migrations\/0003_extra\.sql\).*Ask your AI client to apply the catalog's changes/);
    const c = await t.mcp();
    const r = await t.tool(c, "request_install", { catalog: "forms" });
    assert.equal(r.value.error.code, "plugin.conflict");
    assert.match(JSON.stringify(r.value), /added database migrations/);
  });
});
