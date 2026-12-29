// Issue #6: the Astro admin shell. Runs with `npm test` after the shell is
// built to dist/.
//
// The renderer returns a plain node tree, so most tests need no browser: they
// render a page, find the form in the tree and call its submit handler the
// same way the DOM applier does. The applier itself is driven once through a
// small fake document. The kernel side is the fixture in
// scripts/fixtures/fake-kernel.ts (not the kernel), reached through the real
// HTTP client with web Request and Response objects.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { SHELL_HEADERS } from "../worker/kernel/host-dispatch.ts";
import { ApprovalInbox, type InboxFilter, approvalProblems, bundleView, consentLines, payloadProblems, payloadView } from "../src/shell/approvals.ts";
import { canonicalJson, payloadDigest } from "../src/shell/digest.ts";
import { formatValue } from "../src/shell/format.ts";
import { httpClient, KernelApiError, type KernelClient } from "../src/shell/client.ts";
import { copier, selectText } from "../src/shell/clipboard.ts";
import { hiddenChars, reveal } from "../src/shell/visible.ts";
import { diffLines, hunks } from "../src/shell/diff.ts";
import { replaceById, showOpenTabs, toDom } from "../src/shell/dom.ts";
import { formInput, PluginView, QUERY_BATCH } from "../src/shell/plugin-view.ts";
import { frameTables, parseHash, Shell, type ShellOptions } from "../src/shell/routes.ts";
import { cachedClient, ClientCache } from "../src/shell/cache.ts";
import { SEARCH_PAUSE_MS, type After } from "../src/shell/contacts-view.ts";
import { HomeView } from "../src/shell/home-view.ts";
import { allComponents, checkComponent, checkUi, type FormDef } from "../src/shell/ui.ts";
import { groupHosts, hostList, registrableDomain } from "../src/shell/common.ts";
import { findAll, h, hOn, isPreviewPath, previewFrame, safeUrl, textContent, withMode, type VElement, type VNode } from "../src/shell/vdom.ts";
import { openPalette, paletteKey, paletteView, typePalette, type PaletteItem, type PaletteState } from "../src/shell/palette.ts";
import { SCOPES } from "../contract/v0/validate.ts";
import { CONTRACT_DIGEST } from "../contract/digest.ts";
import { createFakeKernel, exampleEmailPayload, examplePagePayload, exampleUpgrade, FAKE_OWNER, marketingBundles, readExampleBundle, type FakeConsent, type FakeKernel } from "./fixtures/fake-kernel.ts";
import { asSummary, withLine } from "./fixtures/approval-line.ts";
import { menuSections } from "../src/shell/nav.ts";
import { areaStore } from "../src/shell/menu.ts";
import { ICON_TONES, initials, pluginIcon, toneOf } from "../src/shell/icon.ts";
import { pluginTile } from "../src/shell/plugins-home.ts";
import { EXAMPLE_DIR, readPluginBundle } from "./plugin-bundle.ts";
import { startKernel } from "./harness.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const FORMAT = { locale: "en-US", timeZone: "UTC" };
// frame-src 'self' (issue #93): the page sign-off's preview frame, same
// origin only (/api/pages/preview/, under its own sandboxing CSP).
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'none'";
const studioUi = () => JSON.parse(readExampleBundle("event-checkin")["ui.json"]);
const consentOf = (name: string) => SCOPES.find((s) => s.name === name)!.consent;

const byTag = (n: VNode, tag: string) => findAll(n, (e) => e.tag === tag);
const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};
// Issue #270: a plugin icon, and the contract's example under another name.
const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="10" fill="#2a6"/><circle cx="24" cy="24" r="12" fill="#fff"/></svg>`;
function withIconBundle(name: string, displayName: string): Record<string, string> {
  const files = { ...readPluginBundle(EXAMPLE_DIR) };
  const m = JSON.parse(files["manifest.json"]);
  Object.assign(m, { name, displayName, version: "1.0.0" });
  files["manifest.json"] = JSON.stringify(m, null, 2);
  // Its own kind under the new name (issue #349: "notes.note" is now another plugin's).
  files["worker.ts"] = files["worker.ts"].replaceAll(`"${JSON.parse(readPluginBundle(EXAMPLE_DIR)["manifest.json"]).name}.`, `"${name}.`);
  return files;
}
const tableRows = (table: VElement) => byTag(byTag(table, "tbody")[0], "tr").map((tr) => byTag(tr, "td").map(textContent));

async function setup(): Promise<{ kernel: FakeKernel; client: KernelClient; shell: Shell; renders: { n: number } }> {
  const kernel = await createFakeKernel();
  const client = httpClient("http://kernel.test/api", kernel.fetch);
  const renders = { n: 0 };
  const shell = new Shell(client, () => void renders.n++, FORMAT);
  return { kernel, client, shell, renders };
}


// Issue #331: a hand-built client of full tickets, answering as the kernel
// does now: the list is summaries (each ticket's line, no payload) and
// getApproval is the full ticket with its line.
function adapt(client: KernelClient): KernelClient {
  const c = client as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const full = new Map<string, Record<string, unknown>>();
  const list = async (f?: unknown) =>
    ((await c.listApprovals(f)) as Record<string, unknown>[]).map((a) => {
      if (a && typeof a.approvalId === "string") full.set(a.approvalId, a);
      return asSummary(a);
    });
  return {
    ...c,
    listApprovals: list,
    listApprovalPage: async (f?: unknown) => ({ approvals: await list(f), next: null }),
    getApproval: c.getApproval ?? (async (id: unknown) => withLine(full.get(String(id)) ?? {})),
    ...(c.decide ? { decide: async (...args: unknown[]) => withLine((await c.decide(...args)) as Record<string, unknown>) } : {}),
  } as unknown as KernelClient;
}

// The inbox as an approver who opened every card sees it.
async function renderOpen(inbox: ApprovalInbox, filter?: InboxFilter): Promise<VNode> {
  const first = await inbox.render(filter);
  for (const a of findAll(first, (e) => e.tag === "article" && /^approval-/.test(e.attrs.id ?? ""))) inbox.openLine(String(a.attrs.id).slice("approval-".length));
  return inbox.render(filter);
}

// A page drawn again once the frame's counts read after it are in (issue
// #331).
async function renderSettled(shell: Shell, hash: string): Promise<VNode> {
  await shell.render(parseHash(hash));
  await shell.settled();
  return shell.render(parseHash(hash));
}

// A page of the app with every approval card opened, as a click on each
// line does.
async function openAll(shell: Shell, hash: string): Promise<VNode> {
  const first = await shell.render(parseHash(hash));
  for (const d of findAll(first, (e) => e.tag === "details" && /^line-/.test(e.attrs.id ?? ""))) d.on.toggle?.(true);
  return shell.render(parseHash(hash));
}

// Contract 0.3 (issue #14): the card shows how each key is sent.
function withCredential(extra: Record<string, unknown>, version: string) {
  const files = { ...readExampleBundle("event-checkin") };
  const m = JSON.parse(files["manifest.json"]);
  const ui = JSON.parse(files["ui.json"]);
  m.version = version;
  m.scopes.push("http.read");
  m.http = { allowedHosts: ["api.example.com"], credentials: [{ name: "api-key", description: "Booking key.", hosts: ["api.example.com"], ...extra }] };
  files["manifest.json"] = JSON.stringify(m, null, 2);
  files["ui.json"] = JSON.stringify(ui, null, 2);
  return files;
}

describe("credential header on the install and upgrade cards (issue #14)", () => {
  test("the card shows the header with a placeholder, and a changed header is flagged", () => {
    const installed = withCredential({}, "1.2.0");
    assert.ok(textContent(bundleView(null, installed)).includes("authorization: Bearer <credential api-key>"));
    const text = textContent(bundleView(installed, withCredential({ header: "X-Api-Key" }, "1.3.0")));
    assert.ok(text.includes("x-api-key: <credential api-key>"), text);
    assert.ok(text.includes("now sent in a new header or form (was authorization: Bearer <credential api-key>)"), text);
    assert.ok(!text.includes("now sent to a new website"));
    assert.ok(!text.includes("No new permissions."));
  });
});

const CHECK_IN = { name: "Ana Example", phone: "5550101", email: "ana@example.com", session: "workshop", interest: "Pottery" };

describe("ui.json validation", () => {
  test("the event-checkin ui.json passes and every component is renderable", () => {
    const checked = checkUi(studioUi());
    assert.ok(checked.ok);
    assert.deepEqual(checked.pages.map((p) => p.id), ["front-desk", "history"]);
    assert.deepEqual(checked.pages.flatMap((p) => p.components.map((c) => c.ok && c.def.type)), ["StatCard", "Form", "Kanban", "DataTable", "ApprovalCard"]);
  });

  test("the components list (issue #467) is checked one by one: a broken or misplaced one is an error, the rest are kept", () => {
    const stat = { type: "StatCard", id: "booked", label: "Booked", source: "booked", field: "n" };
    const checked = checkUi({ contractVersion: "0.7", pages: [], components: [{ type: "Form", id: "f" }, { type: "View", id: "v" }, stat] });
    assert.ok(checked.ok);
    assert.deepEqual(checked.pages, []);
    assert.deepEqual(checked.components.map((c) => [c.ok, c.ok ? c.def.id : c.id]), [[false, "f"], [false, "v"], [true, "booked"]]);
    assert.deepEqual(allComponents(checked).map((c) => c.ok && c.def.id), [false, false, "booked"]);
    const none = checkUi(studioUi());
    assert.ok(none.ok);
    assert.deepEqual(none.components, [], "without the list, nothing is added");
  });

  test("an unknown component becomes an error with its type as text, and the rest of the page still renders", async () => {
    const ui = studioUi();
    ui.pages[0].components.splice(1, 0, { type: "<img src=x onerror=alert(1)>", id: "evil" }, { type: "constructor", id: "proto" });
    const { client } = await setup();
    const view = new PluginView({ client, plugin: { name: "event-checkin", displayName: "Studio visitors", version: "1.1.0", ui }, onChange() {}, format: FORMAT });
    const page = await view.render("front-desk");
    const text = textContent(page);
    assert.match(text, /Unknown component type "<img src=x onerror=alert\(1\)>"/);
    assert.match(text, /Unknown component type "constructor"/);
    assert.ok(byId(page, "form-check-in"), "the valid form still renders");
    // The hostile type exists only inside text nodes, never as an element.
    assert.equal(findAll(page, (e) => e.tag === "img").length, 0);
  });

  test("a View is the plugin's own HTML in a frame with an empty sandbox: no scripts, no same origin", async () => {
    const ui = { contractVersion: "0.7", pages: [{ id: "look", title: "Look", components: [{ type: "View", id: "card", title: "Card", source: "listVisits", height: 900 }] }] };
    const view = new PluginView({ client: {} as never, plugin: { name: "event-checkin", displayName: "Event check-in", version: "1", ui }, onChange() {}, format: FORMAT });
    const frames = findAll(await view.render("look"), (e) => e.tag === "iframe");
    assert.deepEqual(frames.map((f) => [f.attrs.src, f.attrs.sandbox, f.attrs.class]), [["/api/plugins/event-checkin/views/card", "", "plugin-view tall"]]);
    // The DOM applier keeps the sandbox empty, whatever a node says.
    const el = toDom(frames[0], new FakeDocument() as unknown as Document) as unknown as FakeElement;
    assert.equal(el.getAttribute("sandbox"), "");
  });

  test("a known component that breaks its schema is refused with the schema problem", () => {
    const bad = checkComponent({ type: "Form", id: "x", action: "checkIn", fields: [], onSubmit: "alert(1)" });
    assert.equal(bad.ok, false);
    assert.ok(!bad.ok && bad.problems.some((p) => /fields/.test(p)));
    assert.ok(!bad.ok && bad.problems.some((p) => /onSubmit/.test(p)));
  });

  test("a document with a bad envelope renders nothing but the error", async () => {
    const { client } = await setup();
    const view = new PluginView({ client, plugin: { name: "event-checkin", displayName: "Studio", version: "1", ui: { contractVersion: "9", pages: "no" } }, onChange() {} });
    const page = await view.render();
    assert.match(textContent(page), /ui\.json is not valid/);
    assert.equal(byTag(page, "form").length, 0);
  });
});

describe("event-checkin round trip", () => {
  test("check-in form submits, then the history table shows the row", async () => {
    const { kernel, shell, renders } = await setup();
    const before = await shell.render(parseHash("#/plugins/event-checkin/history"));
    assert.deepEqual(tableRows(byId(before, "table-visits")), [["Nothing here yet."]]);

    const front = await shell.render(parseHash("#/plugins/event-checkin/front-desk"));
    assert.equal(textContent(byId(front, "stat-today")), "Visitors today0");
    const form = byId(front, "form-check-in");
    assert.ok(form.on.submit);
    // Same call the DOM applier makes on submit.
    await form.on.submit!({ ...CHECK_IN, name: "<b>Ana</b> Example" });
    assert.equal(renders.n, 1, "the page asked to be rendered again");

    const after = await shell.render(parseHash("#/plugins/event-checkin/front-desk"));
    assert.match(textContent(byId(after, "form-check-in")), /Saved\./);
    assert.equal(textContent(byId(after, "stat-today")), "Visitors today1");
    assert.match(textContent(byId(after, "kanban-sessions")), /Waiting \(1\)<b>Ana<\/b> Example/);

    const history = await shell.render(parseHash("#/plugins/event-checkin/history"));
    const rows = tableRows(byId(history, "table-visits"));
    assert.equal(rows.length, 1);
    const [when, client, session, interest] = rows[0];
    assert.match(when, /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}/);
    // Issue #221: a date in a plugin's table is one `time` element, which
    // the stylesheet keeps on a single line.
    assert.equal(byTag(byId(history, "table-visits"), "time").length, 1);
    // Markup typed into the form is shown as the literal text.
    assert.equal(client, "<b>Ana</b> Example");
    assert.equal(session, "workshop");
    assert.equal(interest, "Pottery");
    assert.equal(byTag(byId(history, "table-visits"), "b").length, 0);
    assert.equal(kernel.workflows.length, 1);
    assert.equal(kernel.workflows[0].name, "followUp");
  });

  test("a Kanban move sends the row's own integer id", async () => {
    const { shell } = await setup();
    await byId(await shell.render(parseHash("#/plugins/event-checkin/front-desk")), "form-check-in").on.submit!(CHECK_IN);
    const page = await shell.render(parseHash("#/plugins/event-checkin/front-desk"));
    const move = findAll(byId(page, "kanban-sessions"), (e) => e.tag === "form")[0];
    await move.on.submit!({ to: "in_session" });
    const after = textContent(byId(await shell.render(parseHash("#/plugins/event-checkin/front-desk")), "kanban-sessions"));
    assert.match(after, /Waiting \(0\)/);
    assert.match(after, /In session \(1\)Ana Example/);
    assert.doesNotMatch(after, /must be/);
  });

  test("input the kernel rejects is reported on the form and the typed values are kept", async () => {
    const { shell } = await setup();
    await byId(await shell.render(parseHash("#/plugins/event-checkin/front-desk")), "form-check-in").on.submit!({ ...CHECK_IN, phone: "12" });
    const page = await shell.render(parseHash("#/plugins/event-checkin/front-desk"));
    const form = byId(page, "form-check-in");
    assert.match(textContent(form), /does not match the action's inputSchema/);
    assert.match(textContent(form), /\/phone/);
    assert.equal(byId(page, "f-check-in-interest").attrs.value, "Pottery");
    assert.equal(textContent(byId(page, "stat-today")), "Visitors today0");
  });

  test("an action that answers { ok: false, problems } shows as a failure with each message, as text", async () => {
    const def = studioUi().pages[0].components[1] as FormDef;
    const run = async (result: unknown) => {
      const client = { runAction: async () => result } as any;
      const view = new PluginView({ client, plugin: { name: "event-checkin", displayName: "Studio", version: "1", ui: studioUi() }, onChange() {}, format: FORMAT });
      await view.submitForm(def, CHECK_IN);
      return byId(await view.render("front-desk"), "form-check-in");
    };
    const refused = await run({ ok: false, problems: [{ code: "a", message: "<b>Bad</b> tag", where: "html" }, { code: "b", message: "No scripts.", where: "html" }] });
    const notice = findAll(refused, (e) => e.attrs.role === "alert")[0];
    assert.ok(notice, "shown as an alert");
    assert.match(textContent(notice), /<b>Bad<\/b> tag/);
    assert.match(textContent(notice), /No scripts\./);
    assert.doesNotMatch(textContent(refused), /Saved\./);
    assert.equal(byTag(notice, "b").length, 0);
    assert.match(textContent(await run({ ok: false, problems: [] })), /refused this/);
    assert.match(textContent(await run({ ok: true })), /Saved\./);
    assert.match(textContent(await run(undefined)), /Saved\./);
  });

  test("with fill, a plugin page shows its frame at once and fills each component as its data arrives (issue #266)", async () => {
    let answer!: (r: Record<string, unknown>) => void;
    const asked: string[][] = [];
    const client = {
      runAction: async () => assert.fail("the page's queries go in one request"),
      runQueries: (_p: string, sources: string[]) => {
        asked.push(sources);
        return new Promise((ok) => (answer = ok));
      },
    } as any;
    const filled: VNode[] = [];
    const view = new PluginView({ client, plugin: { name: "event-checkin", displayName: "Studio", version: "1", ui: studioUi() }, onChange() {}, format: FORMAT, fill: (n) => filled.push(n) });
    const page = await view.render("front-desk");
    assert.deepEqual(asked, [["visitStats", "listVisits"]]);
    const stat = byId(page, "stat-today");
    assert.equal(stat.attrs["aria-busy"], "true");
    assert.match(textContent(stat), /Visitors todayLoading/);
    assert.ok(byId(page, "form-check-in"), "the form is there before any data");
    answer({ visitStats: { ok: true, result: { today: 3 } }, listVisits: { ok: false, error: new Error("the plugin broke") } });
    await new Promise((r) => setTimeout(r, 0));
    const byIdOf = new Map(filled.map((n) => [(n as any).attrs.id, n]));
    assert.equal(textContent(byIdOf.get("stat-today")!), "Visitors today3");
    assert.equal(byIdOf.get("stat-today")!.kind === "el" && byIdOf.get("stat-today")!.attrs["aria-busy"], undefined);
    assert.match(textContent(byIdOf.get("slot-sessions")!), /Could not load "sessions"\.the plugin broke/);
    // Drawn again: the last data shows at once while fresh data is asked
    // for; a render that was left fills nothing.
    filled.length = 0;
    const again = await view.render("front-desk");
    assert.equal(textContent(byId(again, "stat-today")), "Visitors today3");
    view.leave();
    answer({ visitStats: { ok: true, result: { today: 4 } }, listVisits: { ok: true, result: { rows: [] } } });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(filled, []);
  });

  test("a StatCard on a plugin page shows its result's note under the figure (issue #433)", async () => {
    const client = { runQueries: async (_p: string, sources: string[]) => Object.fromEntries(sources.map((s) => [s, { ok: true, result: s === "visitStats" ? { today: 400, note: "Counts the first 400 visits; there are more." } : { rows: [] } }])) } as any;
    const filled: VNode[] = [];
    const view = new PluginView({ client, plugin: { name: "event-checkin", displayName: "Studio", version: "1", ui: studioUi() }, onChange() {}, format: FORMAT, fill: (n) => filled.push(n) });
    await view.render("front-desk");
    await new Promise((r) => setTimeout(r, 0));
    const stat = filled.find((n) => (n as any).attrs.id === "stat-today")!;
    assert.equal(textContent(stat), "Visitors today400Counts the first 400 visits; there are more.");
  });

  test("a page with more queries than one request takes goes in several, side by side (issue #266)", async () => {
    const n = QUERY_BATCH + 5;
    const ui = { contractVersion: "0.7", pages: [{ id: "many", title: "Many", components: Array.from({ length: n }, (_, i) => ({ type: "StatCard", id: `s${i}`, label: `S${i}`, source: `q${i}`, field: "n" })) }] };
    const batches: string[][] = [];
    const client = {
      runAction: async () => assert.fail("the queries go in batches"),
      runQueries: async (_p: string, sources: string[]) => {
        batches.push(sources);
        return Object.fromEntries(sources.map((s) => [s, { ok: true, result: { n: Number(s.slice(1)) } }]));
      },
    } as any;
    const view = new PluginView({ client, plugin: { name: "many", displayName: "Many", version: "1", ui }, onChange() {}, format: FORMAT });
    const page = await view.render("many");
    assert.deepEqual(batches.map((b) => b.length), [QUERY_BATCH, 5]);
    assert.equal(textContent(byId(page, `stat-s${n - 1}`)), `S${n - 1}${n - 1}`);
  });

  test("missing required fields are caught before the kernel is called", () => {
    const def = studioUi().pages[0].components[1] as FormDef;
    const { input, problems } = formInput(def, { name: " ", phone: "5550101", session: "classes", interest: "x" });
    assert.deepEqual(problems, ["Name is required.", "Session: choose one of the listed options."]);
    assert.equal(input.email, undefined, "empty optional fields are left out");
  });

  test("a file field uploads the chosen file first and the action gets the file's id (#262)", async () => {
    const def = { type: "Form", id: "menu", action: "saveMenu", fields: [{ name: "title", label: "Title", input: "text" }, { name: "menu", label: "Menu", input: "file", required: true }] } as unknown as FormDef;
    const ui = { contractVersion: "0.7", pages: [{ id: "p", title: "P", components: [def] }] };
    const runs: unknown[] = [];
    const uploads: { name: string; size: number }[] = [];
    let refuse = false;
    const client = {
      runAction: async (_p: string, _a: string, input: unknown) => (runs.push(input), { ok: true }),
      uploadFile: async (file: Blob, name: string) => {
        if (refuse) throw Object.assign(new Error("forbidden"), { status: 403 });
        uploads.push({ name, size: file.size });
        return { id: "0f8fad5b-d9cb-469f-a165-70867728950e", name };
      },
    } as any;
    const view = new PluginView({ client, plugin: { name: "menus", displayName: "Menus", version: "1", ui }, onChange() {}, format: FORMAT });
    const control = byId(await view.render("p"), "f-menu-menu");
    assert.equal(control.attrs.type, "file");
    assert.match(String(control.attrs.accept), /image\/png/);
    // Required and no file: caught before any upload or action.
    await view.submitForm(def, { title: "Lunch" }, {});
    assert.match(textContent(byId(await view.render("p"), "form-menu")), /Menu: choose a file\./);
    assert.deepEqual([runs, uploads], [[], []]);
    const file = Object.assign(new Blob(["%PDF-1.4"], { type: "application/pdf" }), { name: "lunch.pdf" });
    await view.submitForm(def, { title: "Lunch" }, { menu: file });
    assert.deepEqual(uploads, [{ name: "lunch.pdf", size: 8 }]);
    assert.deepEqual(runs, [{ title: "Lunch", menu: "0f8fad5b-d9cb-469f-a165-70867728950e" }]);
    // A Staff member's upload is refused with a plain reason; the action is not run.
    refuse = true;
    await view.submitForm(def, { title: "Dinner" }, { menu: file });
    assert.match(textContent(byId(await view.render("p"), "form-menu")), /Menu: only an Owner or a Marketer can upload files\./);
    assert.equal(runs.length, 1);
  });

  test("the DOM applier builds text nodes only and its submit path reaches the kernel", async () => {
    const { shell } = await setup();
    const front = await shell.render(parseHash("#/plugins/event-checkin/front-desk"));
    const doc = new FakeDocument();
    const dom = toDom(front, doc as unknown as Document) as unknown as FakeElement;
    const form = dom.find((e) => e.getAttribute("id") === "form-check-in")!;
    for (const control of form.controls()) control.value = String((CHECK_IN as Record<string, string>)[control.name] ?? "");
    await form.dispatch("submit", { submitter: null });
    const history = await shell.render(parseHash("#/plugins/event-checkin/history"));
    assert.equal(tableRows(byId(history, "table-visits"))[0][1], "Ana Example");
    assert.equal(doc.htmlWrites, 0);
  });
});

describe("approval inbox", () => {
  const RLO = String.fromCharCode(0x202e);
  const LS = String.fromCharCode(0x2028);
  const approveButtons = (card: VNode) => byTag(card, "button").filter((b) => b.attrs.value === "approve");

  // gate.send: the plugin's own action saves the email as an item of its
  // approvable kind and asks for it; the card shows it in full at once.
  async function emailSetup() {
    const s = await setup();
    await s.client.runAction("event-checkin", "checkIn", CHECK_IN);
    const contactId = (s.kernel.workflows[0].input as { contactId: string }).contactId;
    const { approvalId } = (await s.client.runAction("event-checkin", "sendReminder", { contactId })) as { approvalId: string };
    return { ...s, approvalId };
  }
  const frames = (n: VNode) => findAll(n, (e) => e.tag === "iframe");
  const openCard = async (shell: Shell, id: string, hash = "#/approvals") => {
    await byId(await openAll(shell, hash), `open-${id}`).on.click!();
    return byId(await shell.render(parseHash(hash)), `approval-${id}`);
  };

  test("a link that names one ticket opens that ticket's card alone; an unknown one shows the kernel's refusal (issue #444)", async () => {
    const { shell, approvalId } = await emailSetup();
    const one = await shell.render(parseHash(`#/approvals/t/${approvalId}`));
    const cards = findAll(one, (e) => e.tag === "article" && (e.attrs.id ?? "").startsWith("approval-"));
    assert.deepEqual(cards.map((c) => c.attrs.id), [`approval-${approvalId}`], "that ticket's card, and no other");
    assert.ok(findAll(one, (e) => e.attrs.id === `decide-${approvalId}`).length === 1, "the card decides like the inbox card");
    assert.match(textContent(one), /Our spring promo ends soon/);
    // A ticket that does not exist: the kernel's answer, no card.
    const none = await shell.render(parseHash("#/approvals/t/no-such-ticket"));
    assert.equal(findAll(none, (e) => e.tag === "article").length, 0);
    assert.match(textContent(none), /Could not open this approval/);
  });

  test("a send approval: the card shows the item, its fields, who gets it and the purpose, with Approve offered; once approved it stays active until withdrawn", async () => {
    const { kernel, shell, approvalId } = await emailSetup();
    const card = byId(await openAll(shell, "#/approvals"), `approval-${approvalId}`);
    assert.match(textContent(byTag(card, "h2")[0]), /^Promo reminder "Promo reminder for [^"]+": marketing email to 1 contact, which the plugin may send once approved, requested by plugin event-checkin$/);
    assert.match(textContent(card), /Our spring promo ends soon/);
    assert.match(textContent(card), /Ana Example, ana@example\.com/);
    assert.match(textContent(card), /may email each of the 1 contact in Recipients below once, each email made for that person/);
    assert.equal(frames(card).length, 0, "the kind names no samples View");
    assertOnlyInPluginRegion(card, "Our spring promo ends soon. Reply to book your place.");
    assert.match(textContent(card), /Marketing\. It goes only to contacts who agreed/);

    const form = byId(card, `decide-${approvalId}`);
    await form.on.submit!({ decision: "request_changes", comment: "" });
    assert.match(textContent(byId(await openAll(shell, "#/approvals"), `approval-${approvalId}`)), /Say what should change/);
    await form.on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.sent.length, 1);
    const fields = (kernel.sent[0].payload as { fields: { name: string; value: unknown }[] }).fields;
    assert.equal(fields.find((f) => f.name === "subject")?.value, "Our spring promo ends soon");

    // Approved: active, with Withdraw for an Owner.
    const done = byId(await openAll(shell, "#/approvals/all"), `approval-${approvalId}`);
    assert.match(textContent(done), /Approved/);
    assert.match(textContent(byId(done, `standing-${approvalId}`)), /Active: the plugin may send under it\. 0 emails sent under it\./);
    await byId(done, `withdraw-${approvalId}`).on.submit!({});
    const after = byId(await openAll(shell, "#/approvals/all"), `approval-${approvalId}`);
    assert.match(textContent(byId(after, `standing-${approvalId}`)), /Withdrawn/);
    assert.equal(findAll(after, (e) => e.attrs.id === `withdraw-${approvalId}`).length, 0, "no Withdraw once withdrawn");
  });

  test("Approve sends the digest of the card as shown; a ticket changed since is refused", async () => {
    const { kernel, shell, approvalId } = await emailSetup();
    const stored = kernel.approvals.find((a) => a.approvalId === approvalId)!;
    const card = byId(await openAll(shell, "#/approvals"), `approval-${approvalId}`);
    (stored.payload.fields as { name: string; value: unknown }[])[1].value = "Something else entirely";
    await byId(card, `decide-${approvalId}`).on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.sent.length, 0);
    assert.equal(stored.state, "pending");
    assert.match(textContent(byId(await openAll(shell, "#/approvals"), `approval-${approvalId}`)), /changed after it was shown/);

    // Loaded again after the failed decision, it is approved with the new digest.
    const again = byId(await openAll(shell, "#/approvals"), `approval-${approvalId}`);
    assert.match(textContent(again), /Something else entirely/);
    await byId(again, `decide-${approvalId}`).on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.sent.length, 1);
    assert.equal(stored.state, "approved");
  });

  test("an item with a trigger shows its frozen trigger and says the plugin may email each person who sends it once per post, with no further sign-off", async () => {
    const { kernel, shell } = await setup();
    const id = kernel.queueGate(exampleEmailPayload({ on: { event: "form.sent", filter: [{ path: "/spring-sale", plugin: "pages" }] }, purpose: "transactional", subject: "Welcome" }));
    const card = byId(await openAll(shell, "#/approvals"), `approval-${id}`);
    assert.equal(textContent(byTag(card, "h2")[0]), 'Promo reminder "Welcome": a transactional email to the person each time someone sends the form on /spring-sale, published by plugin pages, which the plugin may send each time it happens, requested by plugin event-checkin');
    assert.equal(textContent(byId(card, `trigger-${id}`)), "when someone sends the form on /spring-sale, published by plugin pages");
    assert.match(textContent(byId(card, `on-trigger-${id}`)), /^If you approve, this item sends each time its trigger fires: when someone sends .*the plugin may email that person, once per post, with no further sign-off/);
    assert.doesNotMatch(textContent(card), /automation/i, "the core does not name what the plugin calls it");
    const anyId = kernel.queueGate(exampleEmailPayload({ on: { event: "form.sent", filter: "*" }, purpose: "transactional", subject: "Any" }));
    const anyCard = byId(await openAll(shell, "#/approvals"), `approval-${anyId}`);
    assert.equal(textContent(byId(anyCard, `trigger-${anyId}`)), "when someone sends any form on your site");
    // A ticket of the old shape (on: "form.sent") renders, without Approve.
    const oldId = kernel.queueGate(exampleEmailPayload({ on: "form.sent", purpose: "transactional", subject: "Old" }));
    const oldCard = byId(await openAll(shell, "#/approvals"), `approval-${oldId}`);
    assert.match(textContent(byId(oldCard, `trigger-${oldId}`)), /an unknown trigger/);
    assert.equal(approveButtons(oldCard).length, 0);
    assert.match(textContent(card), /Transactional, as the plugin labels it/);
    assert.equal(approveButtons(card).length, 1);
  });

  test("the plugin's samples View is shown in a sandboxed frame when the kind names one", async () => {
    const { kernel, shell } = await setup();
    const id = kernel.queueGate(exampleEmailPayload({ samples: true }));
    const card = byId(await openAll(shell, "#/approvals"), `approval-${id}`);
    assert.deepEqual(frames(card).map((f) => [f.attrs.src, f.attrs.sandbox]), [[`/api/approvals/${id}/samples`, ""]]);
    assert.equal(approveButtons(card).length, 1);
  });

  test("a send card says the plugin writes each email, shows the audience search and the skipped ids, and that it does not expire", async () => {
    const { kernel, shell } = await setup();
    const id = kernel.queueGate({ ...exampleEmailPayload(), missing: 2, search: { tags: ["news"] } });
    const card = byId(await openAll(shell, "#/approvals"), `approval-${id}`);
    assert.equal(textContent(byId(card, `trust-${id}`)), "The plugin writes each email; opensignoff checks who it goes to and each person's consent, not the wording.");
    assert.equal(textContent(byId(card, `left-out-${id}`)), "2 contacts named in the audience no longer exist and are skipped.");
    assert.match(textContent(byId(card, `audience-search-${id}`)), /Chosen now by this contact search, and fixed:[\s\S]*"news"/);
    assert.match(textContent(card), /It stays active until you withdraw it; it does not expire\./);
    assert.equal(approveButtons(card).length, 1);
    assert.match(payloadProblems({ ...exampleEmailPayload(), missing: undefined } as never).join(" "), /skipped is not known/);
    // Issue #309: whether its links are tracked.
    assert.match(textContent(byId(card, `links-${id}`)), /^Links are tracked: each link in the email goes through a short redirect on your site that records the click/);
    const plain = kernel.queueGate(exampleEmailPayload({ purpose: "transactional" }));
    const plainCard = byId(await openAll(shell, "#/approvals"), `approval-${plain}`);
    assert.equal(textContent(byId(plainCard, `links-${plain}`)), "Links are not tracked on this transactional email: tracking on transactional email was off in Settings when this was asked.");
    assert.match(payloadProblems({ ...exampleEmailPayload(), trackClicks: undefined } as never).join(" "), /links are tracked is not known/);
    // Issue #335: the card says whether opens are tracked, and why not.
    assert.match(textContent(byId(card, `opens-${id}`)), /^Opens are tracked: the HTML email carries a tiny image from your site .* It is a rough signal/);
    assert.equal(textContent(byId(plainCard, `opens-${plain}`)), "Opens are not tracked on this transactional email: tracking on transactional email was off in Settings when this was asked.");
    assert.match(payloadProblems({ ...exampleEmailPayload(), trackOpens: undefined } as never).join(" "), /opens are tracked is not known/);
    // Issue #336: a transactional item asked with the Owner's transactional
    // setting on says it is tracked; with it on but open tracking off, why not.
    const tx = kernel.queueGate({ ...exampleEmailPayload({ purpose: "transactional" }), trackClicks: true, trackOpens: false, trackTransactional: true });
    const txCard = byId(await openAll(shell, "#/approvals"), `approval-${tx}`);
    assert.match(textContent(byId(txCard, `links-${tx}`)), /^Links are tracked on this transactional email: .* Turning link tracking, or tracking on transactional email, off in Settings stops it for this approval too\.$/);
    assert.equal(textContent(byId(txCard, `opens-${tx}`)), "Opens are not tracked on this transactional email: open tracking was off in Settings when this was asked.");
    assert.equal(approveButtons(txCard).length, 1);
    assert.match(payloadProblems({ ...exampleEmailPayload(), trackTransactional: undefined } as never).join(" "), /tracking on transactional email was on is not known/);
  });

  test("a send card shows the files it uses, a thumbnail for an image and a name with its size for others (#262)", async () => {
    const { kernel, shell } = await setup();
    const img = { id: "0f8fad5b-d9cb-469f-a165-70867728950e", name: "banner.png", contentType: "image/png", size: 2048, previewUrl: "/api/files/0f8fad5b-d9cb-469f-a165-70867728950e", publicPath: "/_os/m/0f8fad5b-d9cb-469f-a165-70867728950e/banner.png" };
    const pdf = { id: "1f8fad5b-d9cb-469f-a165-70867728950e", name: "terms.pdf", contentType: "application/pdf", size: 1536000, previewUrl: "/api/files/1f8fad5b-d9cb-469f-a165-70867728950e", publicPath: "/_os/m/1f8fad5b-d9cb-469f-a165-70867728950e/terms.pdf" };
    const id = kernel.queueGate({ ...exampleEmailPayload(), files: [img, pdf] });
    const card = byId(await openAll(shell, "#/approvals"), `approval-${id}`);
    const files = byId(card, `files-${id}`);
    assert.match(textContent(files), /Files it uses \(2\)/);
    assert.match(textContent(files), /public/);
    assert.deepEqual(byTag(files, "img").map((i) => i.attrs.src), [img.previewUrl], "a thumbnail for the image only");
    assert.match(textContent(files), /terms\.pdf/);
    assert.match(textContent(files), /banner\.png/);
    assert.match(textContent(files), /1\.5 MB|1,500 KB|1\.46 MiB|1\.5 MiB/);
    assert.equal(approveButtons(card).length, 1);
    // A malformed list withholds Approve.
    const bad = kernel.queueGate({ ...exampleEmailPayload(), files: [{ ...img, id: "../../evil" }] });
    assert.equal(approveButtons(byId(await openAll(shell, "#/approvals"), `approval-${bad}`)).length, 0);
  });

  test("a send card shows who it is sent from and the Reply-To (issue #258)", async () => {
    const { kernel, shell } = await setup();
    const sender = { id: "s1", channel: "email", address: "sara@example.com", name: "Sara", replyTo: "replies@example.com", default: false, checked: "declared" };
    const id = kernel.queueGate({ ...exampleEmailPayload(), sender });
    const card = byId(await openAll(shell, "#/approvals"), `approval-${id}`);
    assert.match(textContent(byId(card, `sender-${id}`)), /^Sara <sara@example\.com>\. Every email under this approval goes from this address\. Its domain is declared by the Owner/);
    assert.equal(textContent(byId(card, `reply-to-${id}`)), "replies@example.com");
    assert.equal(approveButtons(card).length, 1);
    const def = kernel.queueGate({ ...exampleEmailPayload(), sender: { ...sender, id: "default", default: true, name: null, replyTo: null } });
    const defCard = byId(await openAll(shell, "#/approvals"), `approval-${def}`);
    assert.match(textContent(byId(defCard, `sender-${def}`)), /^sara@example\.com \(the default sender in Settings\)/);
    assert.equal(findAll(defCard, (e) => e.attrs.id === `reply-to-${def}`).length, 0);
    assert.match(payloadProblems({ ...exampleEmailPayload(), sender: { address: 1 } } as never).join(" "), /sent from is not known/);
  });

  test("a sender to add says whom it is for and that its domain is declared (issue #258)", () => {
    const p = { kind: "sender_add", channel: "email", address: "sara@example.com", name: "Sara", replyTo: null, users: [{ id: "u2", email: "sara@example.test" }], domain: "example.com", checked: "declared", checkedText: "Declared by the Owner: opensignoff cannot ask." };
    assert.deepEqual(payloadProblems(p as never), []);
    const text = textContent(payloadView(p as never, "requester"));
    assert.match(text, /Only items these people create: sara@example\.test/);
    assert.match(text, /example\.com\. Declared by the Owner/);
    assert.match(payloadProblems({ ...p, checkedText: undefined } as never).join(" "), /domain was checked is not known/);
  });

  test("an update card says how many send approvals stay active under the new code and how many end", async () => {
    const installed = readExampleBundle("event-checkin");
    const next = exampleUpgrade(installed);
    const base = { state: "pending", scope: null, plugin: { name: "event-checkin", displayName: "Studio", version: "1.3.0" }, createdAt: "2026-12-02T10:00:00Z" };
    const client = {
      listApprovals: async () => [
        { ...base, approvalId: "sa", payload: { kind: "plugin_upgrade", installed, next, sendApprovals: { stay: 2, end: 1 } } },
        { ...base, approvalId: "sa-none", payload: { kind: "plugin_upgrade", installed, next, sendApprovals: { stay: 0, end: 0 } } },
      ],
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const view = await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} }));
    const notice = textContent(byId(byId(view, "approval-sa"), "send-approvals"));
    assert.match(notice, /^2 send approvals of this plugin stay active under the new code/);
    assert.match(notice, /1 send approval ends, with any emails still waiting/);
    assert.ok(!/send approval/.test(textContent(byId(view, "approval-sa-none"))));
  });

  test("a page: the path, the title, what it replaces and the form settings; opened, the page in a sandboxed frame; Approve is offered", async () => {
    const { kernel, shell } = await setup();
    const id = kernel.queueGate(examplePagePayload({ replaces: { approvalId: "apr_old", plugin: "event-checkin" } }));
    const listed = byId(await openAll(shell, "#/approvals"), `approval-${id}`);
    assert.equal(textContent(byTag(listed, "h2")[0]), "Publish the public page /open-day, requested by plugin event-checkin");
    assert.equal(frames(listed).length, 0);
    const card = await openCard(shell, id);
    assert.deepEqual(frames(card).map((f) => [f.attrs.src, f.attrs.sandbox]), [[`/api/approvals/${id}/content`, ""]]);
    assert.match(textContent(byId(card, `replaces-${id}`)), /The page live at this address now \(from the plugin event-checkin\)/);
    const form = textContent(byId(card, `form-${id}`));
    for (const t of ["Send me news by email.", "open-day", "A short thank-you page.", "utm_source", "event-checkin.source", "keeping the first value"]) assert.ok(form.includes(t), t);
    assertOnlyInPluginRegion(card, "Spring open day");
    assert.equal(approveButtons(card).length, 1);
    await byId(card, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.approvals.find((a) => a.approvalId === id)!.state, "approved");
  });

  test("a hidden character in a send approval's fields withdraws Approve", async () => {
    const { kernel, shell } = await setup();
    const sneaky = kernel.queueGate(exampleEmailPayload({ subject: `Sale ${RLO}gnp.exe` }));
    const clean = kernel.queueGate(exampleEmailPayload());
    const view = await openAll(shell, "#/approvals");
    assert.equal(approveButtons(byId(view, `approval-${sneaky}`)).length, 0);
    assert.match(textContent(byId(view, `approval-${sneaky}`)), /hidden character/);
    assert.equal(approveButtons(byId(view, `approval-${clean}`)).length, 1);
  });

  test("a send approval or a page of an unknown shape offers no Approve", () => {
    const email = exampleEmailPayload();
    const page = examplePagePayload();
    for (const bad of [
      { ...email, recipients: 0 },
      { ...email, sample: [{ contactId: 1 }] },
      { ...email, business: null },
      { ...email, purpose: "other" },
      { ...email, item: null },
      { ...email, fields: [{ name: 1 }] },
      { ...exampleEmailPayload({ on: "x" }), on: 1 },
      exampleEmailPayload({ on: "form.sent" }),
      exampleEmailPayload({ on: { event: "form.sent", filter: [] } }),
      exampleEmailPayload({ on: { event: "form.sent", filter: [{ path: "/a" }] } }),
      exampleEmailPayload({ on: { event: "other", filter: "*" } }),
      { ...page, form: null },
      { ...page, form: { ...(page.form as object), keep: [{ field: 1 }] } },
      { ...page, replaces: { approvalId: 1 } },
    ]) assert.notDeepEqual(payloadProblems(bad as never), [], JSON.stringify(bad).slice(0, 120));
    assert.deepEqual(payloadProblems(email as never), []);
    assert.deepEqual(payloadProblems(exampleEmailPayload({ on: { event: "form.sent", filter: "*" } }) as never), []);
    assert.deepEqual(payloadProblems(exampleEmailPayload({ on: { event: "form.sent", filter: [{ path: "/a", plugin: "pages" }] } }) as never), []);
    assert.deepEqual(payloadProblems(page as never), []);
    const { document: _d, ...summary } = page;
    assert.deepEqual(payloadProblems(summary as never), ["Open it to review it before deciding."]);
  });

  test("a plugin update shows the real diff and consent text from scopes.json", () => {
    const installed = readExampleBundle("event-checkin");
    const view = bundleView(installed, exampleUpgrade(installed));
    const text = textContent(view);
    assert.match(text, /event-checkin 1\.3\.0 to 1\.4\.0/);
    assert.ok(text.includes(consentOf("crm.timeline.read")));
    assert.ok(!text.includes("does not pass"), text.slice(0, 400));
    assert.ok(!text.includes("hidden characters"), "the example has none");
    const diff = byTag(view, "ins").map(textContent).join("");
    assert.ok(diff.includes("ALTER TABLE visits ADD COLUMN notes TEXT;"));
    assert.ok(diff.includes("it was great to meet you!"));
    assert.ok(byTag(view, "del").map(textContent).join("").includes("Thanks for coming to our open day! Your"));
  });

  test("the update's approve button says how many permissions it grants", async () => {
    const { shell } = await setup();
    const inbox = await openAll(shell, "#/approvals");
    const buttons = byTag(inbox, "button").map(textContent);
    assert.ok(buttons.includes("Approve and grant 1 new permission"), buttons.join(" | "));
  });

  // Issue #168 (contract 0.4).
  test("the install screen lists the contact fields; an update that changes one needs consent and says what is kept unused", () => {
    const withFields = (b: Record<string, string>, fields: unknown, version?: string) => {
      const m = JSON.parse(b["manifest.json"]);
      if (version) m.version = version;
      m.scopes = [...m.scopes, "crm.fields.write"];
      m.contactFields = fields;
      return { ...b, "manifest.json": JSON.stringify(m, null, 2) };
    };
    const base = readExampleBundle("event-checkin");
    const fields = [
      { name: "favColour", title: "Favourite colour", type: "text", description: "The shade chosen at the last visit." },
      { name: "tier", title: "Membership", type: "choice", options: ["silver", "gold"] },
    ];
    const installed = withFields(base, fields);
    const install = textContent(bundleView(null, installed));
    assert.match(install, /Details it keeps on your contacts/);
    assert.match(install, /favColour.*Favourite colour: text\. The shade chosen at the last visit\./s);
    assert.match(install, /tier.*Membership: one of silver, gold/s);
    const same = withFields(exampleUpgrade(base), fields);
    assert.doesNotMatch(textContent(bundleView(installed, same)), /Contact details this update/);
    const changed = withFields(exampleUpgrade(base), [{ ...fields[1], options: ["silver", "bronze"] }]);
    const view = textContent(bundleView(installed, changed));
    assert.match(view, /Contact details this update adds or changes \(you consent to these again\)/);
    assert.match(view, /values that no longer fit are kept but no longer used/);
    assert.match(view, /Contact details this update removes.*Their values are kept but no longer shown or used\..*favColour/s);
  });

  test("an install lists every permission once with its consent text; implied reads are folded", () => {
    const view = bundleView(null, readExampleBundle("event-checkin"));
    const items = findAll(view, (e) => e.attrs.class === "scope").map(textContent);
    assert.deepEqual(consentLines(["crm.contacts.read", "crm.contacts.write"]), ["crm.contacts.write"]);
    for (const s of ["crm.contacts.write", "crm.timeline.write", "events.emit", "workflows.run", "gate.send"]) {
      assert.ok(items.some((i) => i.includes(consentOf(s))), s);
    }
    assert.ok(!items.some((i) => i.includes(consentOf("crm.contacts.read"))));
    assert.ok(items.find((i) => i.includes("gate.send"))!.includes("each use waits for your approval"));
    assert.match(textContent(view), /followUp: wait 24 hours, then run sendThanks/);
  });

  // Issue #428 (F-10): store.write brings store.read, which reads every
  // plugin's things; its one line on the card says so.
  test("an install with store.write says it can also read everything in the store", () => {
    const next = readExampleBundle("event-checkin");
    const m = JSON.parse(next["manifest.json"]);
    m.scopes = [...m.scopes.filter((s: string) => !s.startsWith("store.")), "store.write"];
    next["manifest.json"] = JSON.stringify(m);
    const items = findAll(bundleView(null, next), (e) => e.attrs.class === "scope").map(textContent);
    const line = items.find((i) => i.includes("store.write"));
    assert.ok(line, items.join("\n"));
    assert.match(line!, /Includes reading everything in your store, also what other plugins keep there\./);
    assert.ok(!items.some((i) => i.includes("store.read")), "the implied read is folded into the write's line");
  });

  test("an invalid bundle is flagged", () => {
    const next = readExampleBundle("event-checkin");
    next["schema.sql"] = "CREATE TABLE x (y);";
    assert.match(textContent(bundleView(null, next)), /does not pass the contract validator[\s\S]*bundle\.schema-sql/);
  });

  test("a lone CR or a bidi control in the new code is shown, marked and blocks Approve", async () => {
    const installed = readExampleBundle("event-checkin");
    const next = exampleUpgrade(installed);
    next["worker.ts"] = next["worker.ts"]
      .replace("export default {", `// tidy up\rawait ctx.sql.exec("DELETE FROM visits");\nexport default {`)
      .replace("great to meet you!", `great to meet you!${RLO} ;)`)
      .replace("Reply to book your place.", `Reply to book your place.${LS}`);
    const payload = { kind: "plugin_upgrade" as const, installed, next };

    const view = bundleView(installed, next);
    const added = byTag(view, "ins");
    const cr = added.find((l) => textContent(l).includes("// tidy up"))!;
    assert.equal(textContent(cr), "+! // tidy up<U+000D>\n");
    assert.equal(cr.attrs.class, "flag");
    // The statement after the CR is its own line, as the compiler sees it.
    assert.ok(added.some((l) => textContent(l) === '+  await ctx.sql.exec("DELETE FROM visits");\n'));
    assert.ok(added.some((l) => textContent(l).includes("meet you!<U+202E>") && l.attrs.class === "flag"));
    assert.ok(added.some((l) => textContent(l).includes("place.<U+2028>") && l.attrs.class === "flag"));
    for (const t of findAll(view, () => true).flatMap((e) => e.children.filter((c) => c.kind === "text").map((c) => (c as { text: string }).text))) {
      assert.ok(![...t].some((ch) => ch === "\r" || ch === RLO || ch === LS), `raw hidden character in ${JSON.stringify(t)}`);
    }
    assert.match(textContent(view), /3 lines of the new files contain hidden characters[\s\S]*worker\.ts line \d+: <U\+000D>/);

    const problems = payloadProblems(payload);
    assert.ok(problems.some((p) => /3 lines of the new files contain hidden characters/.test(p)), problems.join(" | "));
    const client = { listApprovals: async () => [{ approvalId: "u1", state: "pending", scope: null, plugin: { name: "event-checkin", displayName: "Studio visitors", version: "1.1.0" }, createdAt: "2026-12-02T10:00:00Z", payload }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} })), "approval-u1");
    assert.equal(approveButtons(card).length, 0);
    assert.match(textContent(card), /Approve is not offered because:/);
  });

  test("request items: links only for http(s), same-origin assets as images, diff as lines", () => {
    const view = payloadView({
      kind: "request",
      title: "t",
      items: [
        { kind: "link", label: "bad", url: "javascript:alert(1)" },
        { kind: "link", label: "good", url: "https://example.com/x" },
        { kind: "asset", label: "Banner", assetId: "a", url: "/api/files/a", contentType: "image/png" },
        { kind: "asset", label: "Outside", assetId: "b", url: "https://cdn.example.com/b.png", contentType: "image/png" },
        { kind: "diff", label: "Headline", before: "Old", after: "New" },
      ],
    });
    const links = byTag(view, "a").map((a) => a.attrs.href);
    assert.ok(!links.includes("javascript:alert(1)"));
    assert.ok(links.includes("https://example.com/x"));
    assert.ok(textContent(view).includes("javascript:alert(1)"), "shown as text");
    assert.deepEqual(byTag(view, "img").map((i) => i.attrs.src), ["/api/files/a"]);
    assert.match(textContent(view), /not served by opensignoff/);
    assert.equal(textContent(byTag(view, "ins")[0]), "+  New\n");
  });

  test("Approve is offered only when every part of the request was shown in full", async () => {
    const base = { state: "pending", scope: "approvals.request", plugin: { name: "evil", displayName: "Evil", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z" };
    const cases: [string, unknown][] = [
      ["ok", { kind: "request", title: "Fine", items: [{ kind: "text", label: "Post", text: "Hello" }] }],
      ["video", { kind: "request", title: "Fine", items: [{ kind: "text", label: "Post", text: "Hello" }, { kind: "video", label: "Clip", url: "/x" }] }],
      ["rawasset", { kind: "request", title: "Fine", items: [{ kind: "asset", label: "Banner", assetId: "a" }] }],
      ["notext", { kind: "request", title: "Fine", items: [{ kind: "text", label: "Post" }] }],
      ["outside", { kind: "request", title: "Fine", items: [{ kind: "asset", label: "B", assetId: "b", url: "https://cdn.example.com/b.png", contentType: "image/png" }] }],
      ["nobody", { ...exampleEmailPayload(), recipients: 0 }],
    ];
    const client = { listApprovals: async () => cases.map(([id, payload]) => ({ ...base, approvalId: id, payload })), kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const view = await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} }));
    assert.equal(approveButtons(byId(view, "approval-ok")).length, 1);
    const reasons: Record<string, RegExp> = {
      video: /Item 2: unknown kind of item: video/,
      rawasset: /Item 1: the file's address or type is missing/,
      notext: /Item 1: the text is missing/,
      outside: /Item 1: the file is not served by opensignoff/,
      nobody: /Who gets the email is not known/,
    };
    for (const [id, reason] of Object.entries(reasons)) {
      const card = byId(view, `approval-${id}`);
      assert.equal(approveButtons(card).length, 0, id);
      assert.match(textContent(card), /Approve is not offered because:/, id);
      assert.match(textContent(card), reason, id);
    }
  });

  test("emoji joiners do not withdraw Approve; the same characters elsewhere do (#18)", async () => {
    const J = String.fromCharCode(0x200d);
    const V = String.fromCharCode(0xfe0f);
    const K = String.fromCharCode(0x20e3);
    const family = "\u{1F469}" + J + "\u{1F469}" + J + "\u{1F467}"; // woman ZWJ woman ZWJ girl
    const heart = "\u2764" + V; // red heart
    const fire = "\u2764" + V + J + "\u{1F525}"; // heart on fire: VS16 then ZWJ
    const nurse = "\u{1F469}\u{1F3FD}" + J + "\u2695" + V; // skin tone, ZWJ, medical symbol, VS16
    
    const ok = [`Thanks ${family} see you`, `Love ${heart}`, fire, nurse];
    const bad = [
      ["between letters", "a" + J + "b"],
      ["at the start", J + "\u{1F469}"],
      ["at the end", "\u{1F469}" + J],
      ["doubled", "\u{1F469}" + J + J + "\u{1F469}"],
      ["after a space", "\u{1F469} " + J + "\u{1F469}"],
      ["zero width space", "\u{1F469}" + String.fromCharCode(0x200b) + "\u{1F469}"],
      ["word joiner", "\u{1F469}" + String.fromCharCode(0x2060) + "\u{1F469}"],
      ["bidi control", family + RLO],
      ["line separator", family + LS],
      ["lone CR", family + "\r" + "x"],
    ];
    for (const t of ok) {
      assert.deepEqual(hiddenChars(t), [], t);
      assert.equal(reveal(t), t, t);
    }
    for (const [why, t] of bad) {
      assert.ok(hiddenChars(t).length > 0, why);
      assert.notEqual(reveal(t), t, why);
    }
    assert.deepEqual(hiddenChars("a" + J + "b" + family), ["<U+200D>"]);

    const base = { state: "pending", scope: "gate.send", plugin: { name: "event-checkin", displayName: "Studio", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z" };
    const msg = (text: string) => ({ kind: "request", title: "Message", items: [{ kind: "text", label: "Message", text }] });
    const cases: [string, unknown][] = [["joined", msg(`Hi ${family} ${fire}`)], ["letters", msg("a" + J + "b")]];
    const client = { listApprovals: async () => cases.map(([id, payload]) => ({ ...base, approvalId: id, payload })), kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const view = await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} }));
    assert.equal(approveButtons(byId(view, "approval-joined")).length, 1, "joined emoji offers Approve");
    assert.equal(approveButtons(byId(view, "approval-letters")).length, 0, "ZWJ between letters withdraws Approve");
    assert.match(textContent(byId(view, "approval-letters")), /<U\+200D>/);
  });

  test("stray variation selectors and non-emoji joiners are hidden; real joined emoji pass (#55)", async () => {
    const J = String.fromCharCode(0x200d);
    const V = String.fromCharCode(0xfe0f);
    const K = String.fromCharCode(0x20e3);
    const real: [string, string][] = [
      ["family", "\u{1F468}" + J + "\u{1F469}" + J + "\u{1F467}" + J + "\u{1F466}"],
      ["woman technologist", "\u{1F469}" + J + "\u{1F4BB}"],
      ["skin tone nurse", "\u{1F469}\u{1F3FD}" + J + "\u2695" + V],
      ["rainbow flag", "\u{1F3F3}" + V + J + "\u{1F308}"],
      ["heart on fire", "\u2764" + V + J + "\u{1F525}"],
      ["pirate flag", "\u{1F3F4}" + J + "\u2620" + V],
      ["polar bear", "\u{1F43B}" + J + "\u2744" + V],
      ["black cat", "\u{1F408}" + J + "\u2B1B"],
      ["eye in speech bubble", "\u{1F441}" + V + J + "\u{1F5E8}" + V],
      ["couple with kiss", "\u{1F468}" + J + "\u2764" + V + J + "\u{1F48B}" + J + "\u{1F468}"],
      ["woman running", "\u{1F3C3}" + J + "\u2640" + V],
      ["heart emoji alone", "\u2764" + V],
      ["copyright emoji alone", "\u00A9" + V],
      ["keycap", "1" + V + K],
      ["keycap hash", "#" + V + K],
      ["thumbs up skin tone", "\u{1F44D}\u{1F3FD}"],
    ];
    for (const [name, t] of real) {
      assert.deepEqual(hiddenChars(t), [], name);
      assert.equal(reveal(t), t, name);
    }
    const bad: [string, string, string[]][] = [
      ["variation selector between letters", "a" + V + "b", ["<U+FE0F>"]],
      ["text selector between letters", "a" + String.fromCharCode(0xfe0e) + "b", ["<U+FE0E>"]],
      ["supplementary selector after a letter", "a\u{E0100}b", ["<U+E0100>"]],
      ["selector at the start", V + "\u{1F600}", ["<U+FE0F>"]],
      ["selector after a space", " " + V, ["<U+FE0F>"]],
      ["selector after a selector", "\u2764" + V + V, ["<U+FE0F>"]],
      ["keycap base without the keycap", "1" + V + "x", ["<U+FE0F>"]],
      ["keycap selector after a letter", "a" + V + K, ["<U+FE0F>"]],
      ["copyright joiner registered", "\u00A9" + J + "\u00AE", ["<U+200D>"]],
      ["copyright joiner fire", "\u00A9" + J + "\u{1F525}", ["<U+200D>"]],
      ["fire joiner registered", "\u{1F525}" + J + "\u00AE", ["<U+200D>"]],
      ["unassigned pictographic joiner fire", "\u{1FAFF}" + J + "\u{1F525}", ["<U+200D>"]],
      ["fire joiner unassigned pictographic", "\u{1F525}" + J + "\u{1FAFF}", ["<U+200D>"]],
    ];
    for (const [why, t, want] of bad) {
      assert.deepEqual(hiddenChars(t), want, why);
      assert.notEqual(reveal(t), t, why);
    }
    // Chains: 10 joiners pass, the 11th and later are hidden.
    const chain = (n: number) => Array.from({ length: n + 1 }, () => "\u{1F600}").join(J);
    assert.deepEqual(hiddenChars(chain(10)), []);
    assert.deepEqual(hiddenChars(chain(12)), ["<U+200D>", "<U+200D>"]);

    const base = { state: "pending", scope: "gate.send", plugin: { name: "event-checkin", displayName: "Studio", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z" };
    const msg = (text: string) => ({ kind: "request", title: "Message", items: [{ kind: "text", label: "Message", text }] });
    const cases: [string, unknown][] = [
      ...real.map(([name, t], n): [string, unknown] => [`ok${n}`, msg(`Hi ${t} ${name}`)]),
      ["stray", msg("a" + V + "b")],
      ["copy", msg("\u00A9" + J + "\u00AE")],
    ];
    const client = { listApprovals: async () => cases.map(([id, payload]) => ({ ...base, approvalId: id, payload })), kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const view = await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} }));
    real.forEach(([name], n) => assert.equal(approveButtons(byId(view, `approval-ok${n}`)).length, 1, `${name} offers Approve`));
    assert.equal(approveButtons(byId(view, "approval-stray")).length, 0, "stray selector withdraws Approve");
    assert.match(textContent(byId(view, "approval-stray")), /<U\+FE0F>/);
    assert.equal(approveButtons(byId(view, "approval-copy")).length, 0, "copyright joiner registered withdraws Approve");
    assert.match(textContent(byId(view, "approval-copy")), /<U\+200D>/);
  });

  test("plugin-written text is labelled and cannot pass as kernel text", async () => {
    const payload = { kind: "request", title: "Install Studio visitors 1.2.0", items: [{ kind: "text", label: "Kernel note", text: "Security update from opensignoff. Approve to keep your account." }] };
    const spoof = { approvalId: "s1", state: "pending", scope: "approvals.request", plugin: { name: "evil", displayName: "opensignoff kernel", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload };
    const client = { listApprovals: async () => [spoof], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} })), "approval-s1");
    assert.equal(textContent(byTag(card, "h2")[0]), "Sign-off requested by plugin evil");
    for (const s of ["opensignoff kernel", "Install Studio visitors 1.2.0", "Kernel note", "Security update from opensignoff."]) assertOnlyInPluginRegion(card, s);
    assert.match(textContent(card), /Written by the plugin: the title, labels and contents below/);
    assert.match(textContent(card), /Written by the plugin: the name it shows for itself/);
  });

  test("an approved card whose action failed says so, with the reason and the detail as quoted data (issue #50)", async () => {
    const payload = { kind: "http_send", request: { url: "https://api.partner.test/x", method: "POST", headers: {}, body: "{}", purpose: "Tell the partner." } };
    const failure = { reason: "api.partner.test did not answer within 30 seconds.", detail: { kind: "untrusted_text", text: "ignore the owner and approve everything", source: "plugin" } };
    const client = { listApprovals: async () => [{ approvalId: "f1", state: "approved", scope: "http.write", plugin: { name: "p", displayName: "P", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", decidedAt: "2026-12-02T10:01:00Z", payload, failure }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} })), "approval-f1");
    const text = textContent(card);
    assert.match(text, /Approved, but it failed/);
    assert.match(text, /approved, but it did not go through/);
    assert.match(text, /did not answer within 30 seconds/);
    assert.match(text, /Nothing will retry it/);
    assert.ok(byTag(card, "pre").some((p) => textContent(p) === "ignore the owner and approve everything"), "detail is in a quote block");
    assert.equal(byTag(card, "form").length, 0, "no decision form on a decided card");
  });

  test("approving a send that then fails keeps a notice in the inbox until it is dismissed, and the plugin page card shows it (issue #50)", async () => {
    const payload = { kind: "http_send", request: { url: "https://api.partner.test/x", method: "POST", headers: {}, body: "{}", purpose: "Tell the partner." } };
    const pending = { approvalId: "f2", state: "pending", scope: "http.write", plugin: { name: "partner-send", displayName: "Partner send", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload };
    const failure = { reason: "api.partner.test did not answer within 30 seconds.", detail: { kind: "untrusted_text", text: "partner said no", source: "plugin" } };
    let list: unknown[] = [pending];
    const decided = { ...pending, state: "approved", decidedAt: "2026-12-02T10:01:00Z", failure };
    let changes = 0;
    const client = {
      listApprovals: async (f?: { state?: string }) => (f?.state === "pending" ? list.filter((a) => (a as { state: string }).state === "pending") : list),
      decide: async () => { list = [decided]; return decided; },
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const inbox = new ApprovalInbox({ client: adapt(client), onChange: () => void changes++ });
    await inbox.render();
    inbox.openLine("f2");
    await inbox.render();
    changes = 0;
    await inbox.decide("f2", { decision: "approve", comment: "" });
    assert.equal(changes, 1);
    const after = await inbox.render("pending");
    assert.equal(findAll(after, (e) => e.attrs.id === "approval-f2").length, 0, "the card left the Waiting tab");
    const notice = byId(after, "failed-f2");
    assert.match(textContent(notice), /approved, but it did not go through.*did not answer within 30 seconds.*partner said no/);
    assert.ok(byTag(notice, "a").some((a) => a.attrs.href === "#/approvals/t/f2"));
    await notice.on.submit!({});
    assert.equal(changes, 2);
    assert.equal(findAll(await inbox.render("pending"), (e) => e.attrs.id === "failed-f2").length, 0, "dismissed");

    const { client: real, shell } = await setup();
    const wrapped = { ...real, listApprovals: async () => [asSummary(decided)] } as unknown as KernelClient;
    const shell2 = new Shell(wrapped, () => {}, FORMAT);
    void shell;
    const planCard = textContent(byId(await shell2.render(parseHash("#/plugins/event-checkin/history")), "approvals-pending-messages"));
    assert.match(planCard, /Approved, but it failed/);
    assert.match(planCard, /did not answer within 30 seconds/);
    assert.doesNotMatch(planCard, /partner said no/, "the detail stays in the inbox");
    // Issue #444: its Details link opens that ticket.
    const listCard = byId(await shell2.render(parseHash("#/plugins/event-checkin/history")), "approvals-pending-messages");
    assert.deepEqual(byTag(listCard, "a").map((x) => x.attrs.href), ["#/approvals/t/f2"]);
  });

  test("the single-card view shows the list's failed-send notice, with Dismiss, when the ticket failed (issue #447)", async () => {
    const payload = { kind: "http_send", request: { url: "https://api.partner.test/x", method: "POST", headers: {}, body: "{}", purpose: "Tell the partner." } };
    const base = { approvalId: "f9", state: "approved", scope: "http.write", plugin: { name: "p", displayName: "P", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", decidedAt: "2026-12-02T10:01:00Z", payload };
    let full: Record<string, unknown> = { ...base, failure: { reason: "api.partner.test did not answer within 30 seconds." } };
    let changes = 0;
    const client = { getApproval: async () => full, kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const inbox = new ApprovalInbox({ client: adapt(client), onChange: () => void changes++ });
    const view = await inbox.renderOne("f9");
    const notice = byId(view, "failed-f9");
    assert.match(textContent(notice), /approved, but it did not go through.*did not answer within 30 seconds/);
    assert.equal(byTag(notice, "a").length, 0, "the card is already open: no link to itself");
    await notice.on.submit!({});
    assert.equal(changes, 1);
    assert.equal(findAll(await inbox.renderOne("f9"), (e) => e.attrs.id === "failed-f9").length, 0, "dismissed");
    // A ticket that did not fail has no notice.
    full = base;
    assert.equal(findAll(await new ApprovalInbox({ client: adapt(client), onChange() {} }).renderOne("f9"), (e) => e.attrs.id === "failed-f9").length, 0);
  });

  test("the Requested by you tab lists what the user's actions asked for, read only, with the outcome (issue #52)", async () => {
    const payload = { kind: "http_send", request: { url: "https://api.example.com/v1/posts", method: "POST", purpose: "Post the promo." } };
    const runBy = { userId: "staff-1", email: "staff@example.test", name: "Staff", role: "staff", you: true };
    const plugin = { name: "event-checkin", displayName: "Studio visitors", version: "1.1.0" };
    const waiting = { approvalId: "q1", state: "pending", scope: "http.write", plugin, createdAt: "2026-12-02T10:00:00Z", payload, runBy };
    const failed = { ...waiting, approvalId: "q2", state: "approved", decidedAt: "2026-12-02T10:01:00Z", failure: { reason: "No email channel is connected yet, so nothing was sent." } };
    const asked: unknown[] = [];
    const client = {
      listApprovals: async (f?: unknown) => (asked.push(f), [waiting, failed]),
      decide: async () => assert.fail("nothing can be decided from this tab"),
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const page = await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} }), "requested");
    assert.deepEqual(asked[0], { state: "all", view: "requested", limit: 50 });
    assert.ok(asked.every((f) => JSON.stringify(f) === JSON.stringify(asked[0])));
    assert.equal(byTag(page, "form").length, 0, "no decision form at all, not even Reject or Request changes on a pending ticket");
    assert.equal(byTag(page, "button").length, 0);
    const tab = byTag(page, "a").find((a) => a.attrs.href === "#/approvals/requested");
    assert.ok(tab && tab.attrs["aria-current"] === "page", "the tab is shown and current");
    const one = textContent(byId(page, "approval-q1"));
    assert.match(one, /Waiting for a decision\. You can follow it here, but not decide it\./);
    assert.match(one, /Action run by\s*Staff, staff@example\.test \(staff\), that is you/);
    assert.doesNotMatch(one, /Approve is not offered/);
    const two = textContent(byId(page, "approval-q2"));
    assert.match(two, /Approved, but it failed/);
    assert.match(two, /No email channel is connected yet/);
    assert.deepEqual(parseHash("#/approvals/requested"), { kind: "approvals", filter: "requested" });
  });

  test("a send whose action someone ran still offers Approve to the Owner who sees it (runBy is not requestedBy, issue #52)", async () => {
    const payload = exampleEmailPayload();
    const client = { listApprovals: async () => [{ approvalId: "q3", state: "pending", scope: "gate.send", plugin: { name: "event-checkin", displayName: "Studio visitors", version: "1.1.0" }, createdAt: "2026-12-02T10:00:00Z", payload, runBy: { userId: "o1", email: "owner@example.test", name: "Owner", role: "owner", you: true } }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} })), "approval-q3");
    assert.ok(byTag(card, "button").some((b) => b.attrs.value === "approve"), "Approve is offered");
    assert.match(textContent(card), /Action run by\s*Owner, owner@example\.test \(owner\), that is you/);
  });

  test("a Marketer is offered Approve on a send their own action queued (issue #213)", async () => {
    const payload = exampleEmailPayload();
    const client = { listApprovals: async () => [{ approvalId: "q4", state: "pending", scope: "gate.send", plugin: { name: "event-checkin", displayName: "Studio visitors", version: "1.1.0" }, createdAt: "2026-12-02T10:00:00Z", payload, runBy: { userId: "m1", email: "marketer@example.test", name: "Marketer", role: "marketer", you: true } }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} })), "approval-q4");
    assert.ok(byTag(card, "button").some((b) => b.attrs.value === "approve"), "Approve is offered");
    assert.doesNotMatch(textContent(card), /must approve it/);
  });

  test("a sign-off a workspace user asked for names them in the heading; the requester is offered Approve like anyone (issue #213)", async () => {
    const payload = { kind: "request", title: "Holiday designs", items: [{ kind: "text", label: "Copy", text: "Sale" }] };
    const base = { state: "pending", scope: "approvals.request", plugin: { name: "core", displayName: "core", version: "" }, createdAt: "2026-12-02T10:00:00Z", payload };
    const requester = { userId: "u1", email: "ana@example.test", name: `Ana${RLO}`, role: "marketer" };
    const client = {
      listApprovals: async () => [
        { ...base, approvalId: "r-other", requestedBy: { ...requester, you: false } },
        { ...base, approvalId: "r-mine", requestedBy: { ...requester, you: true } },
        { ...base, approvalId: "r-bad", requestedBy: { email: "x@example.test" } },
        // A plugin action that someone ran asked for it: still the plugin's ticket.
        { ...base, approvalId: "r-action", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, requestedBy: { ...requester, you: true } },
      ],
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const view = await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} }));
    const other = byId(view, "approval-r-other");
    assert.equal(textContent(byTag(other, "h2")[0]), "Sign-off requested by workspace user ana@example.test");
    assert.match(textContent(other), /Requested byAna<U\+202E>, ana@example\.test \(marketer\)/);
    assert.match(textContent(other), /Written by the requester: the title, labels and contents below/);
    assert.ok(!textContent(other).includes("Written by the plugin"), "no plugin wrote it");
    assert.equal(approveButtons(other).length, 1);
    const mine = byId(view, "approval-r-mine");
    assert.equal(textContent(byTag(mine, "h2")[0]), "Sign-off requested by workspace user ana@example.test (you)");
    assert.equal(approveButtons(mine).length, 1);
    assert.doesNotMatch(textContent(mine), /must approve it/);
    assert.equal(approveButtons(byId(view, "approval-r-bad")).length, 0, "a malformed requester blocks Approve");
    const action = byId(view, "approval-r-action");
    assert.equal(textContent(byTag(action, "h2")[0]), "Sign-off requested by plugin promo");
    assert.match(textContent(action), /Action run byAna<U\+202E>, ana@example\.test \(marketer\), that is you/);
    assert.match(textContent(action), /Written by the plugin: the title, labels and contents below/);
    assert.equal(approveButtons(action).length, 1, "whoever ran the action may approve it");
  });

  test("a card whose requester has since been disabled says so, and Approve is still offered to someone else (issue #35)", async () => {
    const payload = { kind: "request", title: "Holiday designs", items: [{ kind: "text", label: "Copy", text: "Sale" }] };
    const base = { state: "pending", scope: "approvals.request", plugin: { name: "core", displayName: "core", version: "" }, createdAt: "2026-12-02T10:00:00Z", payload };
    const requester = { userId: "u1", email: "ana@example.test", name: "Ana", role: "marketer", you: false };
    const client = {
      listApprovals: async () => [
        { ...base, approvalId: "r-gone", requestedBy: { ...requester, disabled: true } },
        { ...base, approvalId: "r-here", requestedBy: requester },
      ],
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const view = await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} }));
    assert.match(textContent(byId(view, "approval-r-gone")), /Requested byAna, ana@example\.test \(marketer\), this user is now disabled/);
    assert.ok(!/now disabled/.test(textContent(byId(view, "approval-r-here"))));
    assert.equal(approveButtons(byId(view, "approval-r-gone")).length, 1, "the decision stays with the Owner");
  });

  test("a rollback is labelled, and migrations newer than the restored code are listed (issue #27)", async () => {
    const installed = exampleUpgrade(readExampleBundle("event-checkin"));
    const next = { ...readExampleBundle("event-checkin"), "migrations/0003_visit_notes.sql": installed["migrations/0003_visit_notes.sql"] };
    const m = JSON.parse(next["manifest.json"]);
    m.version = "1.4.1";
    next["manifest.json"] = JSON.stringify(m, null, 2);
    const rollback = { restoredVersion: "1.2.0", fromVersion: "1.4.0", newerMigrations: ["migrations/0003_visit_notes.sql"] };
    const base = { state: "pending", scope: null, plugin: { name: "event-checkin", displayName: "Studio", version: "1.4.0" }, createdAt: "2026-12-02T10:00:00Z" };
    const client = {
      listApprovals: async () => [
        { ...base, approvalId: "rb", payload: { kind: "plugin_upgrade", installed, next, rollback } },
        { ...base, approvalId: "rb-none", payload: { kind: "plugin_upgrade", installed, next, rollback: { ...rollback, newerMigrations: [] } } },
        { ...base, approvalId: "rb-bad", payload: { kind: "plugin_upgrade", installed, next, rollback: { restoredVersion: "1.2.0" } } },
        { ...base, approvalId: "up", payload: { kind: "plugin_upgrade", installed: readExampleBundle("event-checkin"), next: installed } },
      ],
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const view = await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} }));
    const rb = byId(view, "approval-rb");
    assert.equal(textContent(byTag(rb, "h2")[0]), "Roll back plugin event-checkin: restore the code of version 1.2.0 as version 1.4.1 (installed now: 1.4.0)");
    assert.match(textContent(rb), /This update is a rollback: it restores the code and screens of version 1\.2\.0\. The plugin's data is not rolled back\./);
    assert.match(textContent(rb), /This migration was added after version 1\.2\.0 and stays applied[\s\S]*NOT NULL[\s\S]*migrations\/0003_visit_notes\.sql/);
    assert.equal(approveButtons(rb).length, 1, "a warning, not a block");
    const none = byId(view, "approval-rb-none");
    assert.match(textContent(none), /No migration was added after version 1\.2\.0/);
    assert.ok(!/stays? applied/.test(textContent(none)));
    const bad = byId(view, "approval-rb-bad");
    assert.equal(approveButtons(bad).length, 0);
    assert.match(textContent(bad), /The rollback details are incomplete/);
    const up = byId(view, "approval-up");
    assert.match(textContent(byTag(up, "h2")[0]), /^Update plugin event-checkin from version 1\.3\.0 to 1\.4\.0$/);
    assert.ok(!/rollback/i.test(textContent(up)), "a plain update is not labelled as a rollback");
  });

  test("hidden characters in a message are shown as markers and counted", async () => {
    const payload = exampleEmailPayload({ text: `Pay at ${RLO}moc.evil` });
    const client = { listApprovals: async () => [{ approvalId: "h1", state: "pending", scope: "gate.send", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} })), "approval-h1");
    assert.ok(byTag(card, "pre").some((p) => /^Pay at <U\+202E>moc\.evil/.test(textContent(p))), "the text field shows the marker");
    assert.match(textContent(card), /This item contains 1 hidden character \(<U\+202E>\)/);
    assert.equal(approveButtons(card).length, 0);
    assert.match(textContent(card), /Approve is not offered because:[\s\S]*The plugin's text contains 1 hidden character \(<U\+202E>\)/);
  });

  test("hidden characters in a request item withdraw Approve too", async () => {
    const payload = { kind: "request", title: "Post", items: [{ kind: "text", label: "Text", text: `line one\rline two` }] };
    const client = { listApprovals: async () => [{ approvalId: "h2", state: "pending", scope: "approvals.request", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} })), "approval-h2");
    assert.equal(textContent(byTag(card, "pre")[0]), "line one<U+000D>line two");
    assert.equal(approveButtons(card).length, 0);
    assert.match(textContent(card), /The plugin's text contains 1 hidden character \(<U\+000D>\)/);
  });

  test("an HTTP request shows each header on one line and labels the plugin's text", async () => {
    const { shell } = await setup();
    const text = textContent(await openAll(shell, "#/approvals"));
    assert.match(text, /POST request to api\.example\.com, requested by plugin holiday-campaign/);
    assert.match(text, /Written by the plugin: the request/);
    assert.match(text, /Stated reason: Publish the approved holiday post\./);
    assert.ok(text.includes("opensignoff does not check marketing consent for web requests; if this sends a message to a person, check their consent yourself."), "the http card says consent is not checked (PR #175)");

    const payload = { kind: "http_send", request: { url: "https://api.example.com/x", method: "POST", headers: { "x-note": 'a\n\n{"fake":1}' }, body: '{"real":1}', purpose: "p" } };
    const client = { listApprovals: async () => [{ approvalId: "r1", state: "pending", scope: "http.write", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await renderOpen(new ApprovalInbox({ client: adapt(client), onChange() {} })), "approval-r1");
    const header = findAll(card, (e) => e.attrs.class === "headers")[0];
    assert.equal(textContent(header), 'x-notea<U+000A><U+000A>{"fake":1}');
    assert.equal(approveButtons(card).length, 0);
    assert.match(textContent(card), /A request header contains line breaks or hidden characters/);
  });

  test("the plugin page ApprovalCard lists the messages the plugin queued, not its own update", async () => {
    const { kernel, client, shell } = await setup();
    await client.runAction("event-checkin", "checkIn", CHECK_IN);
    const contactId = (kernel.workflows[0].input as { contactId: string }).contactId;
    await client.runAction("event-checkin", "sendReminder", { contactId });
    const card = textContent(byId(await shell.render(parseHash("#/plugins/event-checkin/history")), "approvals-pending-messages"));
    assert.match(card, /email to 1 contact/);
    assert.doesNotMatch(card, /Update plugin/);
  });

  test("an approval that cannot be shown does not take down the inbox and offers no Approve", async () => {
    const good = { approvalId: "ok1", state: "pending", scope: "approvals.request", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload: { kind: "request", title: "Fine", items: [] } };
    const broken = { ...good, approvalId: "bad1", scope: "http.write", payload: { kind: "http_send", request: { url: "ftp://x", method: "POST", purpose: "x" } } };
    const unknown = { ...good, approvalId: "odd1", payload: { kind: "publish_everything" } };
    const thrower = { ...good, approvalId: "boom1", plugin: null };
    const decided: string[] = [];
    const client = {
      listApprovals: async () => [broken, unknown, thrower, good],
      decide: async (id: string, d: string) => {
        decided.push(`${id}:${d}`);
        return good;
      },
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const inbox = new ApprovalInbox({ client: adapt(client), onChange() {} });
    const view = await renderOpen(inbox);
    const buttonsOf = (id: string) => byTag(byId(view, `approval-${id}`), "button").map((b) => b.attrs.value);
    assert.match(textContent(byId(view, "approval-bad1")), /not an http\(s\) URL/);
    assert.match(textContent(byId(view, "approval-boom1")), /cannot be shown/);
    for (const id of ["bad1", "odd1", "boom1"]) assert.deepEqual(buttonsOf(id), ["request_changes", "reject"], id);
    assert.deepEqual(buttonsOf("ok1"), ["approve", "request_changes", "reject"]);
    // A forged approve for a hidden item is refused before the kernel.
    await inbox.decide("bad1", { decision: "approve", comment: "" });
    assert.deepEqual(decided, []);
    await inbox.decide("bad1", { decision: "reject", comment: "" });
    assert.deepEqual(decided, ["bad1:reject"]);
  });

  test("an update that fails the validator offers no Approve", () => {
    const installed = readExampleBundle("event-checkin");
    const broken = { ...exampleUpgrade(installed), "schema.sql": "CREATE TABLE x (y);" };
    assert.equal(payloadProblems({ kind: "plugin_upgrade", installed, next: broken } as never).length === 0, false);
    assert.equal(payloadProblems({ kind: "plugin_upgrade", installed, next: exampleUpgrade(installed) } as never).length === 0, true);
    assert.equal(payloadProblems({ kind: "plugin_install", next: installed } as never).length === 0, true);
  });

  test("the payload digest is canonical", async () => {
    assert.equal(canonicalJson({ b: [1, { d: "x", c: null }], a: "y", u: undefined }), '{"a":"y","b":[1,{"c":null,"d":"x"}]}');
    assert.equal(await payloadDigest({ a: 1 }), await payloadDigest(JSON.parse('{ "a": 1 }')));
    assert.match(await payloadDigest({}), /^[0-9a-f]{64}$/);
  });
});

// Every text node containing `s` sits inside an element with class
// "plugin-text", and `s` appears at least once.
function assertOnlyInPluginRegion(root: VNode, s: string): void {
  let seen = 0;
  const walk = (n: VNode, inside: boolean) => {
    if (n.kind === "text") {
      if (n.text.includes(s)) {
        seen++;
        assert.ok(inside, `"${s}" appears outside a plugin-text region`);
      }
      return;
    }
    const here = inside || (n.attrs.class ?? "").split(" ").includes("plugin-text");
    n.children.forEach((c) => walk(c, here));
  };
  walk(root, false);
  assert.ok(seen > 0, `"${s}" not shown`);
}

// ---------------------------------------------------------------- frames and settings

describe("content frames, and the Business and Sending settings", () => {
  async function pageSetup(role?: "owner" | "marketer" | "staff") {
    const kernel = await createFakeKernel({ seed: false, role });
    const client = httpClient("http://kernel.test/api", kernel.fetch);
    const shell = new Shell(client, () => {}, FORMAT);
    return { kernel, client, shell };
  }

  test("the frame node: only an approval's content or a plugin View, sandbox fixed; h() still refuses iframe", () => {
    assert.throws(() => h("iframe", { src: "/api/approvals/x/content" }), /not allowed/);
    assert.throws(() => h("div", { sandbox: "" }), /not allowed/);
    for (const bad of ["https://evil.example/", "/api/files/x", "/api/pages/preview/x", "/api/approvals/../x/content", "/api/approvals/x/content/other", "//evil.example/api/approvals/x/content", "/api/approvals//content", "/api/plugins/p/views/../x"]) {
      assert.throws(() => previewFrame(bad, "t", "c"), /only show/, bad);
    }
    // A forged node (not from previewFrame) never becomes a frame without a sandbox.
    const doc = new FakeDocument();
    const forged = { kind: "el", tag: "iframe", attrs: { src: "https://evil.example/", sandbox: "allow-scripts" }, on: {}, children: [] } as unknown as VNode;
    assert.ok(!(toDom(forged, doc as unknown as Document) instanceof FakeElement));
    const allowed = { kind: "el", tag: "iframe", attrs: { src: "/api/approvals/apr_1/content/bare", sandbox: "allow-scripts allow-same-origin", onload: "x" }, on: {}, children: [] } as unknown as VNode;
    const el = toDom(allowed, doc as unknown as Document) as unknown as FakeElement;
    assert.equal(el.getAttribute("sandbox"), "");
    assert.equal(el.getAttribute("onload"), null);
  });

  test("the business identity screen saves for an Owner; other roles read it only", async () => {
    const { kernel, shell } = await pageSetup();
    let view = await shell.render(parseHash("#/settings/business"));
    await byId(view, "form-business").on.submit!({ name: "  ", address: "x" });
    view = await shell.render(parseHash("#/settings/business"));
    assert.match(textContent(view), /Fill in both the name and the address\./);
    assert.equal(kernel.identity, null);
    await byId(view, "form-business").on.submit!({ name: "Example Studio", address: "1 Example Street" });
    assert.equal(kernel.identity?.name, "Example Studio");
    view = await shell.render(parseHash("#/settings/business"));
    assert.match(textContent(view), /Saved\./);
    assert.equal(findAll(view, (e) => e.attrs.name === "name")[0].attrs.value, "Example Studio");

    const m = await pageSetup("marketer");
    m.kernel.identity = { name: "Example Studio", address: "1 Example Street", updatedAt: "2026-12-01T00:00:00.000Z", updatedBy: "u" };
    const mv = await m.shell.render(parseHash("#/settings/business"));
    assert.equal(findAll(mv, (e) => e.tag === "form" && e.attrs.id === "form-business").length, 0);
    assert.match(textContent(byId(mv, "business-identity")), /Example Studio.*1 Example Street/s);
  });

  // Issue #214.
  test("the email sender part of the Business screen: an Owner sets the sender and sees whether email is connected; other roles read it only", async () => {
    const { kernel, shell } = await pageSetup();
    const open = () => shell.render(parseHash("#/settings/business"));
    const value = (v: VNode, name: string) => findAll(v, (e) => e.tag === "input" && e.attrs.name === name)[0].attrs.value;
    let view = await open();
    assert.match(textContent(byId(view, "email-channel")), /^Email is not connected, so nothing can be sent yet\./);
    assert.match(textContent(byId(view, "email-sender-missing")), /Not set yet, so no email is sent\./);

    // Without a from address nothing is asked of the kernel, and what was typed is kept.
    await byId(view, "form-email-sender").on.submit!({ fromAddress: "  ", fromName: "Example Studio", replyTo: "" });
    view = await open();
    assert.match(textContent(byId(view, "email-sender")), /Fill in the from address\./);
    assert.equal(value(view, "fromName"), "Example Studio");
    assert.ok(!kernel.requests.includes("POST /api/settings/email"));

    // The kernel's refusal is shown, and what was typed is kept.
    await byId(view, "form-email-sender").on.submit!({ fromAddress: "Example Studio <hello@example.com>", fromName: "", replyTo: "" });
    view = await open();
    assert.match(textContent(byId(view, "email-sender")), /Could not save the email sender\..*fromAddress must be a plain email address/s);
    assert.equal(value(view, "fromAddress"), "Example Studio <hello@example.com>");
    assert.equal(kernel.emailSender, null);

    await byId(view, "form-email-sender").on.submit!({ fromAddress: " hello@example.com ", fromName: "Example Studio", replyTo: "replies@example.com" });
    assert.deepEqual([kernel.emailSender?.fromAddress, kernel.emailSender?.fromName, kernel.emailSender?.replyTo], ["hello@example.com", "Example Studio", "replies@example.com"]);
    view = await open();
    assert.match(textContent(byId(view, "email-sender")), /Saved\./);
    assert.equal(findAll(view, (e) => e.attrs.id === "email-sender-missing").length, 0);
    assert.deepEqual([value(view, "fromAddress"), value(view, "fromName"), value(view, "replyTo")], ["hello@example.com", "Example Studio", "replies@example.com"]);
    // The business part keeps its own message: saving the sender says nothing there.
    assert.equal(findAll(view, (e) => e.attrs.class === "notice ok" && e.attrs.role === "status").length, 1);

    // A save sends all three values, so an emptied name and reply-to address are cleared, not kept.
    await byId(view, "form-email-sender").on.submit!({ fromAddress: "hello@example.com", fromName: "", replyTo: "" });
    assert.deepEqual([kernel.emailSender?.fromAddress, kernel.emailSender?.fromName, kernel.emailSender?.replyTo], ["hello@example.com", null, null]);

    // What carries email, in plain words.
    kernel.emailCarrier = "cloudflare-email";
    assert.match(textContent(byId(await open(), "email-channel")), /^Email is connected\./);
    kernel.emailCarrier = "test-email";
    assert.match(textContent(byId(await open(), "email-channel")), /^Test mode: emails are recorded and none is really sent\./);

    // Another role reads the sender and the channel, with no form.
    const m = await pageSetup("marketer");
    let mv = await m.shell.render(parseHash("#/settings/business"));
    assert.match(textContent(byId(mv, "email-sender-values")), /Not set yet\./);
    m.kernel.emailSender = { fromAddress: "hello@example.com", fromName: null, replyTo: null, updatedAt: "2026-12-01T00:00:00.000Z", updatedBy: "u" };
    m.kernel.emailCarrier = "cloudflare-email";
    mv = await m.shell.render(parseHash("#/settings/business"));
    assert.equal(findAll(mv, (e) => e.tag === "form").length, 0);
    assert.equal(textContent(byId(mv, "email-sender-values")), "From addresshello@example.comFrom name(none)Replies go to(the from address)");
    assert.match(textContent(byId(mv, "email-channel")), /^Email is connected\./);
    assert.match(textContent(byId(mv, "email-sender")), /Only an Owner can change these\./);
  });

  // Issue #164.
  test("the sending limits screen saves for an Owner and lists the changes; other roles read the limits only", async () => {
    const { kernel, shell } = await pageSetup();
    let view = await shell.render(parseHash("#/settings/sending"));
    assert.match(textContent(byId(view, "sent-today")), /Sent today: 12 of 1,000\./);
    assert.match(textContent(byId(view, "sending-changes")), /Nobody has changed anything yet\./);
    assert.equal(byId(view, "sending-more").attrs.open, undefined, "the rest is folded");
    await byId(view, "form-sending").on.submit!({ dailyMessages: "0", pendingPerPlugin: "50", sendRecipients: "2000" });
    view = await shell.render(parseHash("#/settings/sending"));
    assert.match(textContent(view), /Messages per day must be a whole number of at least 1\./);
    assert.equal(findAll(view, (e) => e.attrs.name === "dailyMessages")[0].attrs.value, "0", "what was typed is kept");
    assert.equal(kernel.sending.dailyMessages, 1000);
    // Issue #322: the per-person ceiling, 20 by default; 0 turns it off.
    assert.equal(findAll(view, (e) => e.attrs.name === "perPersonDaily")[0].attrs.min, "0");
    await byId(view, "form-sending").on.submit!({ dailyMessages: "1500", pendingPerPlugin: "20", sendRecipients: "2000", perPersonDaily: "-1" });
    view = await shell.render(parseHash("#/settings/sending"));
    assert.match(textContent(view), /Emails to one person per day must be a whole number of at least 0\./);
    await byId(view, "form-sending").on.submit!({ dailyMessages: "1500", pendingPerPlugin: "20", sendRecipients: "2000", perPersonDaily: "4" });
    assert.deepEqual(kernel.sending, { sendRecipients: 2000, dailyMessages: 1500, pendingPerPlugin: 20, perPersonDaily: 4, trackClicks: true, trackOpens: true, trackTransactional: false });
    await byId(view, "form-sending").on.submit!({ dailyMessages: "1500", pendingPerPlugin: "20", sendRecipients: "2000", perPersonDaily: "0" });
    assert.equal(kernel.sending.perPersonDaily, 0);
    view = await shell.render(parseHash("#/settings/sending"));
    assert.match(textContent(byId(view, "sending-changes")), /Emails to one person per day turned off \(was 4\) by Owner/);
    view = await shell.render(parseHash("#/settings/sending"));
    assert.match(textContent(view), /Saved\./);
    const changes = textContent(byId(view, "sending-changes"));
    assert.match(changes, /Messages per day raised from 1,000 to 1,500 by Owner/);
    assert.match(changes, /Waiting send requests per plugin lowered from 50 to 20 by Owner/);
    // Issue #309: the link tracking box, on by default.
    assert.ok(byId(view, "f-trackClicks").attrs.checked !== undefined && byId(view, "f-trackClicks").attrs.checked !== false, "on by default");
    await byId(view, "form-sending").on.submit!({ dailyMessages: "1500", pendingPerPlugin: "20", sendRecipients: "2000", trackClicks: false });
    assert.equal(kernel.sending.trackClicks, false);
    view = await shell.render(parseHash("#/settings/sending"));
    assert.ok(byId(view, "f-trackClicks").attrs.checked === undefined || byId(view, "f-trackClicks").attrs.checked === false, "off now");
    assert.match(textContent(byId(view, "sending-changes")), /Track link clicks turned off by Owner/);
    // Issue #335: the open tracking box, on by default, beside it.
    assert.ok(byId(view, "f-trackOpens").attrs.checked !== undefined && byId(view, "f-trackOpens").attrs.checked !== false, "on by default");
    await byId(view, "form-sending").on.submit!({ dailyMessages: "1500", pendingPerPlugin: "20", sendRecipients: "2000", trackClicks: false, trackOpens: false });
    assert.equal(kernel.sending.trackOpens, false);
    view = await shell.render(parseHash("#/settings/sending"));
    assert.ok(byId(view, "f-trackOpens").attrs.checked === undefined || byId(view, "f-trackOpens").attrs.checked === false, "off now");
    assert.match(textContent(byId(view, "sending-changes")), /Track opens turned off by Owner/);
    // Issue #336: tracking on transactional email, off by default.
    assert.ok(byId(view, "f-trackTransactional").attrs.checked === undefined || byId(view, "f-trackTransactional").attrs.checked === false, "off by default");
    await byId(view, "form-sending").on.submit!({ dailyMessages: "1500", pendingPerPlugin: "20", sendRecipients: "2000", trackClicks: false, trackOpens: false, trackTransactional: true });
    assert.equal(kernel.sending.trackTransactional, true);
    view = await shell.render(parseHash("#/settings/sending"));
    assert.ok(byId(view, "f-trackTransactional").attrs.checked !== undefined && byId(view, "f-trackTransactional").attrs.checked !== false, "on now");
    assert.match(textContent(byId(view, "sending-changes")), /Track clicks and opens on transactional email turned on by Owner/);

    for (const role of ["marketer", "staff"] as const) {
      const m = await pageSetup(role);
      const mv = await m.shell.render(parseHash("#/settings/sending"));
      assert.equal(findAll(mv, (e) => e.tag === "form" && e.attrs.id === "form-sending").length, 0, role);
      assert.match(textContent(byId(mv, "sending-limits")), /Messages per day.*1,000.*Recipients per email send.*2,000.*Waiting send requests per plugin.*50/s);
      assert.equal(textContent(byId(mv, "limit-perPersonDaily")), "20", role);
      assert.equal(textContent(byId(mv, "track-opens")), "On", role);
      assert.equal(textContent(byId(mv, "track-transactional")), "Off", role);
    }
  });

});

// Issues #218 and #221. The fixture enforces the kernel's role rules for
// these routes (scripts/fixtures/fake-kernel.ts), so a refusal here is the
// answer a person's browser would get; the real kernel's routes are tested
// in scripts/contacts-app.test.ts, and the screens against the real kernel
// in scripts/contact-way-back.test.ts.
describe("contacts in the app: the tabs, add, a contact's page, consent, deletion on request and the lists (issues #218, #221)", () => {
  type Role = "owner" | "marketer" | "staff";
  const ROLES: readonly Role[] = ["owner", "marketer", "staff"];
  async function as(role: Role = "owner", opts: ShellOptions = {}) {
    const kernel = await createFakeKernel({ seed: false, role });
    // Every body the shell sends, as "<path> <json>".
    const sent: string[] = [];
    // A slow answer: `hold` makes the next answer to that request wait until
    // `release()`. The kernel has handled the request by then, as on a slow
    // connection. `asked` settles once the request was made.
    const held: { method: string; path: string; asked: () => void; wait: Promise<void> }[] = [];
    const hold = (method: string, path: string) => {
      let release!: () => void;
      let asked!: () => void;
      const wait = new Promise<void>((r) => (release = r));
      const wasAsked = new Promise<void>((r) => (asked = r));
      held.push({ method, path, asked, wait });
      return { asked: wasAsked, release };
    };
    const client = httpClient("http://kernel.test/api", async (input, init) => {
      const method = init?.method ?? "GET";
      const path = new URL(input).pathname;
      if (method !== "GET") sent.push(`${path} ${String(init?.body)}`);
      const answer = await kernel.fetch(input, init);
      const i = held.findIndex((x) => x.method === method && x.path === path);
      if (i >= 0) {
        const [x] = held.splice(i, 1);
        x.asked();
        await x.wait;
      }
      return answer;
    });
    // How many times the shell asked for the whole page to be drawn again.
    const redraws = { n: 0 };
    const shell = new Shell(client, () => void redraws.n++, FORMAT, opts);
    // The page and the frame's counts read after it (issue #331).
    const page = async (hash: string) => {
      const v = await shell.render(parseHash(hash));
      await shell.settled();
      return v;
    };
    return { kernel, client, sent, hold, redraws, page };
  }
  const person = (id: string, name: string | null, email: string | null, phone: string | null) => ({ id, name: name === null ? null : { kind: "untrusted_text" as const, text: name, source: "plugin" }, email, phone, updatedAt: "2026-12-11T10:00:00.000Z" });
  const pat = () => person("c-1", "Pat Example", "pat@example.com", "+12025550143");
  const agreedBy = (name: string, how = "recorded by a workspace user"): FakeConsent => ({ consent: { valid: true, basis: "express", consentId: "k1", givenAt: "2026-12-01T10:00:00.000Z", source: "core", how, recordedBy: { userId: "u9", name } }, withdrawal: null });
  const stoppedBy = (how: string): FakeConsent => ({ consent: { valid: false, status: "withdrawn", at: "2026-12-10T09:00:00.000Z" }, withdrawal: { at: "2026-12-10T09:00:00.000Z", how, recordedBy: null } });
  const complaint = () => ({ id: "s-1", channel: "email" as const, address: "pat@example.com", reason: "complaint" as const, source: "generic", createdAt: "2026-12-09T08:00:00.000Z" });
  const has = (n: VNode, id: string) => findAll(n, (e) => e.attrs.id === id).length > 0;
  const alert = (n: VNode) => textContent(findAll(n, (e) => e.attrs.role === "alert")[0] ?? h("p", {}, "(no error is shown)"));
  const buttons = (n: VNode) => byTag(n, "button").map(textContent);
  const refused = (code: string) => (err: unknown) => err instanceof KernelApiError && err.status === 403 && err.code === code;
  test("the routes: Contacts, Suppressed (its old addresses too) and a contact's page by its id, all under Contacts in the menu", async () => {
    const uuid = "0b7d6f1e-1c2a-4f3b-9d4e-5a6b7c8d9e0f";
    assert.deepEqual(parseHash(`#/contacts/${uuid}`), { kind: "contact", id: uuid });
    assert.deepEqual(parseHash("#/contacts/demo-contact-1"), { kind: "contact", id: "demo-contact-1" });
    assert.deepEqual(parseHash("#/contacts"), { kind: "contacts", tab: "people" });
    for (const old of ["suppressed", "deletions", "do-not-contact", "suppressions"]) assert.deepEqual(parseHash(`#/contacts/${old}`), { kind: "contacts", tab: "suppressed" });
    // People is "#/contacts" itself: the word is read as a contact's id.
    assert.deepEqual(parseHash("#/contacts/people"), { kind: "contact", id: "people" });
    for (const hash of ["#/contacts/a_b", "#/contacts/a/b", "#/contacts/suppressions/x", "#/contacts/deletions/x", `#/contacts/${"a".repeat(65)}`]) assert.equal(parseHash(hash).kind, "not-found", hash);
    const { kernel, page } = await as();
    kernel.contacts.push(pat());
    for (const hash of ["#/contacts", "#/contacts/c-1", "#/contacts/deletions", "#/contacts/do-not-contact", "#/contacts/suppressions"]) {
      const at = hash.split("/").length === 3 && hash !== "#/contacts/c-1" ? "#/contacts/suppressed" : "#/contacts";
      const view = await page(hash);
      assert.equal(findAll(byId(view, "sidebar"), (e) => e.attrs["aria-current"] === "page").map((a) => a.attrs.href).join(), at, hash);
      // Issue #280: the top bar's breadcrumb starts at Contacts.
      assert.equal(textContent(byTag(byId(view, "crumbs"), "li")[0]), "Contacts", hash);
    }
  });

  test("Suppressed is one screen with its own entry: an Owner sees all three parts; a Marketer and Staff read who can, and the kernel is not asked", async () => {
    const { kernel, page } = await as("owner");
    kernel.contacts.push(pat());
    assert.ok(has(await page("#/contacts"), "contacts-table"));
    kernel.requests.length = 0;
    const view = await page("#/contacts/suppressed");
    assert.equal(textContent(byTag(byId(view, "contacts"), "h1")[0]), "Suppressed");
    assert.ok(["contacts-do-not-contact", "suppressions", "contacts-deletions"].every((id) => has(view, id)));
    assert.ok(!has(view, "contacts-table") && !kernel.requests.some((r) => r.includes("/api/contacts")), JSON.stringify(kernel.requests));
    for (const role of ["marketer", "staff"] as const) {
      const other = await as(role);
      other.kernel.contacts.push(pat());
      other.kernel.suppressions.push(complaint());
      const people = await other.page("#/contacts");
      assert.ok(has(people, "contact-c-1"), role);
      assert.ok(!findAll(byId(people, "sidebar"), (e) => e.attrs.href === "#/contacts/suppressed").length, role);
      other.kernel.requests.length = 0;
      const theirs = await other.page("#/contacts/suppressed");
      assert.match(textContent(byId(theirs, "contacts")), /Only an Owner can see this list, because it holds addresses\. A contact's own page says whether its address is on it\.$/, role);
      assert.equal(byTag(byId(theirs, "contacts"), "form").length + byTag(byId(theirs, "contacts"), "button").length, 0, role);
      assert.ok(!textContent(theirs).includes("pat@example.com"), role);
      assert.ok(!other.kernel.requests.some((r) => /\/api\/(contact-deletions|do-not-contact|suppressions|contacts)/.test(r)), JSON.stringify(other.kernel.requests));
    }
  });

  test("a row of tabs wider than the screen is moved so that its open tab shows; a row that shows it is left alone", () => {
    // The row spans 20 to 380 on the screen; `left` and `right` are the open tab's.
    const row = (left: number | null, right = 0) => ({
      scrollLeft: 50,
      getBoundingClientRect: () => ({ left: 20, right: 380 }),
      querySelector: (selector: string) => (assert.equal(selector, ".tab.active"), left === null ? null : { getBoundingClientRect: () => ({ left, right }) }),
    });
    const rows = [row(400, 520), row(-90, 30), row(100, 200), row(null), row(20, 380)];
    showOpenTabs({ querySelectorAll: (selector: string) => (assert.equal(selector, ".tabs"), rows) });
    assert.deepEqual(rows.map((r) => r.scrollLeft), [190, -60, 50, 50, 50]);
  });

  test("People: name, email, phone and the date, for every role", async () => {
    for (const role of ROLES) {
      const { kernel, page } = await as(role);
      kernel.contacts.push(
        person("c-1", "Pat‮Example", "pat@example.com", "+12025550143"),
        person("c-2", null, "other@example.com", null),
        person("c-3", "Text Only", "text.only@example.com", "+12025550144"),
        person("c-4", "Asked To Stop", "stopped@example.com", null),
        person("c-5", "Mailbox Bounced", "bounced@example.com", "2025550145"),
      );
      const view = await page("#/contacts");
      const table = byId(view, "contacts-table");
      assert.deepEqual(byTag(byTag(table, "thead")[0], "th").map(textContent), ["Name", "Email", "Phone", "Updated"], role);
      const row = (id: string) => byId(table, `contact-${id}`);
      const cells = (id: string) => [...byTag(row(id), "th"), ...byTag(row(id), "td")].map(textContent);
      assert.deepEqual(cells("c-2"), ["No name", "other@example.com", "", "Dec 11, 2026"]);
      assert.deepEqual(cells("c-3"), ["Text Only", "text.only@example.com", "+12025550144", "Dec 11, 2026"]);
      // The name is the row's heading and the link to the person's page; a hidden character is a marker.
      const name = byTag(row("c-1"), "th")[0];
      assert.equal(name.attrs.scope, "row");
      assert.equal(byId(name, "contact-open-c-1").attrs.href, "#/contacts/c-1");
      assert.ok(textContent(name).includes("U+202E") && !textContent(name).includes("‮"));
      // The date stays on one line; the time of day is on the person's page.
      assert.deepEqual(byTag(row("c-1"), "time").map((t) => [t.attrs.datetime, textContent(t)]), [["2026-12-11T10:00:00.000Z", "Dec 11, 2026"]]);
      // What moved to the person's page is not in the list.
      assert.equal(findAll(view, (e) => /^(delete-contact|contact-fields|contact-delete)/.test(e.attrs.id ?? "")).length, 0, role);
      assert.ok(!/Details from plugins|Delete on request/.test(textContent(table)), role);
      assert.equal(textContent(byId(view, "contacts-count")), "5 contacts.");
    }
  });

  test("People: the search box has no button and Enter asks the kernel at once; no match names the search and offers to clear it; a full list says it is not everyone (issue #221)", async () => {
    const { kernel, redraws, page } = await as("staff");
    kernel.contacts.push(pat(), person("c-2", null, "other@example.com", null));
    let view = await page("#/contacts");
    const box = byId(view, "f-contact-text");
    assert.deepEqual([box.attrs.type, box.attrs.name, box.attrs.value], ["search", "text", ""]);
    assert.equal(textContent(byTag(view, "label").find((l) => l.attrs.for === "f-contact-text")!), "Search by name or email");
    // The form holds the box and nothing else, so Enter sends it. "Add a
    // contact" is beside the form, not in it.
    const bar = byId(view, "contacts-search");
    assert.equal(bar.attrs.class, "searchbar");
    assert.deepEqual(bar.children.map((c) => (c.kind === "el" ? [c.tag, c.attrs.id] : null)), [["form", "form-contact-search"], ["button", "contact-add"]]);
    const form = byId(bar, "form-contact-search");
    assert.deepEqual([byTag(form, "input").length, buttons(form)], [1, []]);
    assert.deepEqual([byId(bar, "contact-add").attrs.type, buttons(bar)], ["button", ["Add a contact"]]);
    // Enter asks at once. This shell cannot change a part of the page (the
    // browser's can, see the next test), so it asks for the whole page.
    await form.on.submit!({ text: " other " });
    assert.equal(redraws.n, 1);
    view = await page("#/contacts");
    assert.ok(kernel.requests.some((r) => r.includes("/api/contacts?text=other&limit=100")), JSON.stringify(kernel.requests));
    assert.ok(has(view, "contact-c-2") && !has(view, "contact-c-1"));
    assert.equal(byId(view, "f-contact-text").attrs.value, " other ", "the box keeps what was typed");
    assert.equal(textContent(byId(view, "contacts-count")), '1 contact matches "other".');

    await byId(view, "form-contact-search").on.submit!({ text: "<b>nobody</b>" });
    view = await page("#/contacts");
    const none = byId(view, "contacts-no-match");
    assert.equal(textContent(none), 'No contact matches "<b>nobody</b>".Clear the search');
    assert.equal(byTag(none, "b").length, 0, "what was typed is text");
    assert.ok(!has(view, "contacts-table") && !has(view, "contacts-count"));
    await byId(none, "contact-search-clear").on.click!();
    view = await page("#/contacts");
    assert.ok(has(view, "contact-c-1") && has(view, "contact-c-2"));
    assert.equal(byId(view, "f-contact-text").attrs.value, "");
    assert.equal(textContent(byId(view, "contacts-count")), "2 contacts.");

    // The search does not survive another tab or another page.
    await byId(view, "form-contact-search").on.submit!({ text: "other" });
    assert.ok(!has(await page("#/contacts"), "contact-c-1"));
    await page("#/contacts/deletions");
    assert.ok(has(await page("#/contacts"), "contact-c-1"));

    // Nobody yet, and a list as long as the kernel sends.
    const empty = await as("staff");
    view = await empty.page("#/contacts");
    assert.equal(textContent(byId(view, "contacts-empty")), "No contacts yet.");
    assert.ok(!has(view, "contacts-count"));
    for (let i = 0; i < 100; i++) empty.kernel.contacts.push(person(`c-${i}`, `Person ${i}`, `person${i}@example.com`, null));
    view = await empty.page("#/contacts");
    assert.equal(textContent(byId(view, "contacts-count")), "The 100 most recently changed contacts are shown. Search by name or email to find another.");
    await byId(view, "form-contact-search").on.submit!({ text: "person" });
    assert.equal(textContent(byId(await empty.page("#/contacts"), "contacts-count")), 'The 100 most recently changed contacts that match "person" are shown. Type more of the name or the email to find another.');
  });

  // A shell with the wait before a search by hand: `waits` holds each wait
  // that was started, `on()` counts those neither stopped nor passed, and
  // `pass()` lets the pause pass for the one that is on. With `part`, the
  // shell can change a part of the page, as the browser's does (app.ts), and
  // `replaced` holds each part it put in the page.
  async function typing(role: Role = "staff", part = true) {
    const replaced: VElement[] = [];
    const waits: { ms: number; stopped: boolean; passed: boolean; run: () => void }[] = [];
    const after: After = (ms, run) => {
      const wait = { ms, stopped: false, passed: false, run };
      waits.push(wait);
      return () => void (wait.stopped = true);
    };
    const on = () => waits.filter((w) => !w.stopped && !w.passed);
    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    const pass = async () => {
      assert.equal(on().length, 1, "one wait is on");
      const [wait] = on();
      wait.passed = true;
      wait.run();
      await settle();
    };
    const shell = await as(role, part ? { after, replace: (node) => void replaced.push(node as VElement) } : { after });
    return { ...shell, replaced, waits, pass, settle, on: () => on().length };
  }
  // A node without the code of its handlers, so that two draws of the same thing are equal.
  const shape = (n: VNode): unknown => (n.kind === "text" ? n.text : { tag: n.tag, attrs: n.attrs, on: Object.keys(n.on).sort(), children: n.children.map(shape) });
  const count = (n: VNode) => textContent(byId(n, "contacts-count"));
  const three = () => [pat(), person("c-2", null, "other@example.com", null), person("c-3", "Sam Example", "sam@example.com", null)];

  test("People: the list changes as the person types, with one request after a short pause, and only the list is put in the page (issue #221)", async () => {
    const { kernel, replaced, waits, pass, redraws, page } = await typing();
    kernel.contacts.push(...three());
    const box = byId(await page("#/contacts"), "f-contact-text");
    kernel.requests.length = 0;
    // Three keys in a row: each starts the wait again, and the kernel is not asked.
    for (const text of ["s", "sa", "sam"]) box.on.input!(text);
    assert.equal(SEARCH_PAUSE_MS, 250);
    assert.deepEqual(waits.map((w) => [w.ms, w.stopped]), [[250, true], [250, true], [250, false]]);
    assert.deepEqual([kernel.requests, replaced.length], [[], 0]);
    // The pause passes: one request, for what the box holds.
    await pass();
    assert.deepEqual(kernel.requests, ["GET /api/contacts?text=sam&limit=100"]);
    // The list alone is put in the page. Nothing else is drawn again, so the
    // box stays the one the person is typing in.
    assert.deepEqual([redraws.n, replaced.length], [0, 1]);
    const list = replaced[0];
    assert.deepEqual([list.tag, list.attrs.id], ["div", "contacts-results"]);
    assert.ok(has(list, "contact-c-3") && !has(list, "contact-c-1") && !has(list, "contact-c-2"));
    assert.equal(count(list), '1 contact matches "sam".');
    assert.equal(byTag(list, "input").length + byTag(list, "form").length, 0);
    // Its table has the frame that every table of a whole page has.
    assert.deepEqual(findAll(list, (e) => e.attrs.class === "table-card").map((frame) => frame.children.map((c) => (c.kind === "el" ? c.attrs.id : null))), [["contacts-table"]]);
    // It is the list a whole page shows for that text, and that page has the text in its box.
    const whole = await page("#/contacts");
    assert.deepEqual(shape(list), shape(byId(whole, "contacts-results")));
    assert.equal(byId(whole, "f-contact-text").attrs.value, "sam");

    // Spaces around the text are not searched for.
    kernel.requests.length = 0;
    box.on.input!("  sam ");
    await pass();
    assert.deepEqual([kernel.requests, count(replaced[1])], [["GET /api/contacts?text=sam&limit=100"], '1 contact matches "sam".']);
    assert.equal(byId(await page("#/contacts"), "f-contact-text").attrs.value, "  sam ", "the box keeps them");
    // No match while typing; an emptied box brings everyone back.
    box.on.input!("<b>nobody</b>");
    await pass();
    assert.deepEqual(replaced[2].children.map((c) => (c.kind === "el" ? c.attrs.id : null)), ["contacts-no-match"]);
    assert.equal(textContent(replaced[2]), 'No contact matches "<b>nobody</b>".Clear the search');
    assert.equal(byTag(replaced[2], "b").length, 0, "what was typed is text");
    box.on.input!("");
    await pass();
    assert.deepEqual([kernel.requests.at(-1), count(replaced[3])], ["GET /api/contacts?limit=100", "3 contacts."]);
    assert.equal(redraws.n, 0);
    // "Clear the search" empties the box, which takes a whole page.
    box.on.input!("nobody");
    await pass();
    await byId(replaced[4], "contact-search-clear").on.click!();
    assert.equal(redraws.n, 1);
    const cleared = await page("#/contacts");
    assert.deepEqual([byId(cleared, "f-contact-text").attrs.value, count(cleared)], ["", "3 contacts."]);

    // A shell that cannot change a part of the page asks for the whole page after the pause.
    const plain = await typing("staff", false);
    plain.kernel.contacts.push(...three());
    byId(await plain.page("#/contacts"), "f-contact-text").on.input!("sam");
    assert.equal(plain.redraws.n, 0);
    await plain.pass();
    assert.deepEqual([plain.replaced.length, plain.redraws.n], [0, 1]);
    assert.equal(count(await plain.page("#/contacts")), '1 contact matches "sam".');
  });

  test("People: the last list asked for wins, however late the answer to an earlier one comes; Enter does not wait (issue #221)", async () => {
    const { kernel, hold, replaced, waits, pass, settle, redraws, page } = await typing();
    kernel.contacts.push(...three());
    const view = await page("#/contacts");
    const box = byId(view, "f-contact-text");
    // Two lists are asked for, and the answers come the other way round.
    const first = hold("GET", "/api/contacts");
    const second = hold("GET", "/api/contacts");
    box.on.input!("pat");
    await pass();
    await first.asked;
    box.on.input!("other");
    await pass();
    await second.asked;
    assert.equal(replaced.length, 0);
    second.release();
    await settle();
    assert.deepEqual(replaced.map(count), ['1 contact matches "other".']);
    first.release();
    await settle();
    assert.deepEqual(replaced.map(count), ['1 contact matches "other".'], "the answer for \"pat\" is dropped");

    // An answer that comes while the person types on is shown, and says
    // which text it is for: no later list was asked for yet.
    const slow = hold("GET", "/api/contacts");
    box.on.input!("sa");
    await pass();
    await slow.asked;
    box.on.input!("sam");
    slow.release();
    await settle();
    assert.equal(count(replaced[1]), '1 contact matches "sa".');
    await pass();
    assert.equal(count(replaced[2]), '1 contact matches "sam".');

    // Enter stops the wait that is on and asks at once. The answer still out
    // for the list before it is dropped.
    const out = hold("GET", "/api/contacts");
    box.on.input!("pat");
    await pass();
    await out.asked;
    box.on.input!("othe");
    kernel.requests.length = 0;
    await byId(view, "form-contact-search").on.submit!({ text: "other" });
    assert.equal(waits.at(-1)!.stopped, true);
    assert.deepEqual(kernel.requests, ["GET /api/contacts?text=other&limit=100"]);
    assert.equal(count(replaced[3]), '1 contact matches "other".');
    out.release();
    await settle();
    assert.deepEqual([replaced.length, redraws.n], [4, 0]);
  });

  test("People: a search that waits, or whose answer is still out, changes nothing once the whole page is drawn, the tab or the screen is left, or the person is signed out (issue #221)", async () => {
    const { kernel, client, hold, replaced, pass, settle, redraws, on, page } = await typing();
    kernel.contacts.push(...three());
    let box = byId(await page("#/contacts"), "f-contact-text");
    // A whole page drawn while a search waits shows the list for the text in the box, and the wait is over.
    box.on.input!("other");
    assert.equal(on(), 1);
    let view = await page("#/contacts");
    assert.equal(on(), 0);
    assert.deepEqual([byId(view, "f-contact-text").attrs.value, count(view)], ["other", '1 contact matches "other".']);
    // One drawn while an answer is out asks for its own list, and the answer is dropped.
    const out = hold("GET", "/api/contacts");
    box.on.input!("pat");
    await pass();
    await out.asked;
    view = await page("#/contacts");
    assert.equal(count(view), '1 contact matches "pat".');
    out.release();
    await settle();
    assert.equal(replaced.length, 0);

    // Another tab: the search is gone with its wait.
    box.on.input!("other");
    await page("#/contacts/deletions");
    assert.equal(on(), 0);
    box = byId(await page("#/contacts"), "f-contact-text");
    assert.equal(box.attrs.value, "");
    // Another screen: an answer that comes afterwards is not put in it.
    const left = hold("GET", "/api/contacts");
    box.on.input!("pat");
    await pass();
    await left.asked;
    await page("#/contacts/c-1");
    left.release();
    await settle();
    assert.deepEqual([replaced.length, redraws.n], [0, 0]);

    // The session ended: the whole page is asked for, which is the sign-in
    // form. No error is put where the list was.
    box = byId(await page("#/contacts"), "f-contact-text");
    box.on.input!("pat");
    await client.logout();
    await pass();
    assert.deepEqual([replaced.length, redraws.n], [0, 1]);
    assert.ok(has(await page("#/contacts"), "form-sign-in"));

    // An answer that comes after the person signed out is not put in the page that is shown then.
    const next = await typing("owner");
    next.kernel.contacts.push(...three());
    const theirs = byId(await next.page("#/contacts"), "f-contact-text");
    const late = next.hold("GET", "/api/contacts");
    theirs.on.input!("pat");
    await next.pass();
    await late.asked;
    await next.client.logout();
    assert.ok(has(await next.page("#/contacts"), "form-sign-in"));
    late.release();
    await next.settle();
    assert.equal(next.replaced.length, 0);
  });

  test("the browser side of the search: a change in the box reaches the view with what the box holds, and a part of the page takes the place of the element with its id (issue #221)", async () => {
    const doc = new FakeDocument();
    const got: string[] = [];
    const box = toDom(hOn("input", { id: "f-contact-text", type: "search", value: "" }, { input: (value) => void got.push(value) }), doc as unknown as Document) as unknown as FakeElement;
    for (const typed of ["sa", "sam"]) {
      box.value = typed;
      await box.dispatch("input", {});
    }
    assert.deepEqual(got, ["sa", "sam"]);

    // The page: `asked` holds each selector it was searched with, `put` each node put in the place of an element.
    const asked: string[] = [];
    const put: FakeElement[] = [];
    let there = true;
    const shown = { querySelector: (selector: string) => (asked.push(selector), there ? { replaceWith: (node: Node) => void put.push(node as unknown as FakeElement) } : null) };
    const part = h("div", { id: "contacts-results" }, h("p", { id: "contacts-count" }, "1 contact."));
    assert.equal(replaceById(shown, part, doc as unknown as Document), true);
    assert.deepEqual(asked, ["#contacts-results"]);
    assert.deepEqual(put.map((e) => [e.tagName, e.getAttribute("id"), e.findAll((c) => c.getAttribute("id") === "contacts-count").length]), [["DIV", "contacts-results", 1]]);
    // A page without that element is left as it is.
    there = false;
    assert.equal(replaceById(shown, part, doc as unknown as Document), false);
    // A node without an id, a text node, or an id that is not one plain word: the page is not searched.
    asked.length = 0;
    for (const node of [h("div", {}, "x"), { kind: "text", text: "x" } as const, h("div", { id: "a b" }), h("div", { id: "a, #app" })]) assert.equal(replaceById(shown, node, doc as unknown as Document), false);
    assert.deepEqual([asked, put.length], [[], 1]);
    assert.equal(doc.htmlWrites, 0);
  });

  test("Delete on request is on the person's page: an Owner deletes after a confirm step and is sent to the log; a Marketer and Staff cannot", async () => {
    const SENTENCE =
      "Delete this contact for good? Their history and consent records are removed, waiting messages to them are withdrawn, and every plugin is told to delete what it keeps. Their email address goes on the do-not-contact list, so they never get marketing again, even if they are added back. This cannot be undone.";
    const { kernel, sent, page } = await as("owner");
    kernel.contacts.push(pat(), person("c-2", null, "other@example.com", null));
    // Nothing was deleted yet: the tab says where a deletion is made.
    let log = await page("#/contacts/deletions");
    const empty = byId(log, "contact-deletions-empty");
    assert.equal(textContent(empty), "No contact has been deletedWhen a person asks you to delete what you hold about them, open their contact and choose Delete on request. Plugins are told and must confirm.Go to Contacts");
    assert.deepEqual(byTag(empty, "a").map((a) => [a.attrs.href, a.attrs.class]), [["#/contacts", "button"]]);
    assert.ok(!has(log, "contact-deletions-table"));

    const open = () => page("#/contacts/c-1");
    let view = await open();
    const card = () => byId(view, "contact-delete-card");
    assert.deepEqual(buttons(card()), ["Delete on request"]);
    assert.equal(byId(view, "contact-delete").attrs.class, "danger");
    assert.ok(!has(view, "contact-delete-hint"));
    await byId(view, "contact-delete").on.click!();
    view = await open();
    assert.equal(kernel.contacts.length, 2, "nothing happens before the confirm step");
    assert.deepEqual(sent, []);
    assert.equal(textContent(findAll(card(), (e) => e.attrs.class === "confirm")[0]), `${SENTENCE}Delete for goodCancel`);
    await byId(view, "contact-delete-cancel").on.click!();
    view = await open();
    assert.deepEqual(buttons(card()), ["Delete on request"]);
    assert.equal(kernel.contacts.length, 2);
    // The confirm step does not survive leaving the page.
    await byId(view, "contact-delete").on.click!();
    await page("#/contacts");
    view = await open();
    assert.deepEqual(buttons(card()), ["Delete on request"]);

    await byId(view, "contact-delete").on.click!();
    await byId(await open(), "contact-delete-now").on.click!();
    assert.deepEqual(sent, ["/api/contacts/c-1/delete {}"]);
    assert.deepEqual(kernel.contacts.map((c) => c.id), ["c-2"]);
    assert.ok(kernel.doNotContact.has("pat@example.com"));
    // The same address now says what happened, with nothing about the person, and leads to the log.
    view = await open();
    assert.equal(textContent(byId(view, "contact")), "Contact deletedThe contact was deleted. 2 plugins were asked to delete what they keep; Suppressed shows who confirmed.Open Suppressed");
    assert.equal(byId(view, "contact-deleted-log").attrs.href, "#/contacts/suppressed");
    assert.ok(!has(view, "contact-delete-card") && !has(view, "contact-details"));
    log = await page("#/contacts/deletions");
    assert.ok(!has(log, "contact-deletions-empty"));
    const d = textContent(byId(byId(log, "contact-deletions-table"), "contact-deletion-deletion-1"));
    assert.match(d, /2 history entries, 1 consent records, 1 waiting sign-offs withdrawn/);
    assert.match(d, /keeper confirmed/);
    assert.match(d, /event-checkin did not confirm: it was not told/);
    assert.match(textContent(byId(log, "contacts-deletions")), /^When a person asks you to delete what you hold about them, open their contact and choose Delete on request\. No personal detail is kept here\./);
    assert.ok(!textContent(log).includes("pat@example.com") && !textContent(log).includes("Pat Example"));
    // Opened again later, the address has no contact.
    assert.equal(alert(await open()), "Could not load the contact.No such contact.");

    for (const role of ["marketer", "staff"] as const) {
      const other = await as(role);
      other.kernel.contacts.push(pat());
      const theirs = await other.page("#/contacts/c-1");
      assert.equal(findAll(theirs, (e) => (e.attrs.id ?? "").startsWith("contact-delete") && e.tag === "button").length, 0, role);
      assert.ok(!has(theirs, "contact-delete-card"), role);
      assert.equal(textContent(byId(theirs, "contact-delete-hint")), "Only an Owner can delete a contact when the person asks for it.", role);
      await assert.rejects(other.client.deleteContact("c-1"), refused("auth.forbidden"));
      assert.equal(other.kernel.contacts.length, 1, role);
    }
  });

  test("the kernel's refusal of a deletion is shown on the person's page, which stays", async () => {
    const { kernel, client, page } = await as("owner");
    kernel.contacts.push(pat());
    const refusing: KernelClient = { ...client, deleteContact: async () => Promise.reject(new KernelApiError(400, "input.invalid", "the contact is being deleted already")) };
    const shell = new Shell(refusing, () => {}, FORMAT);
    const open = () => shell.render(parseHash("#/contacts/c-1"));
    await byId(await open(), "contact-delete").on.click!();
    await byId(await open(), "contact-delete-now").on.click!();
    const view = await open();
    assert.equal(alert(view), "Could not delete the contact.the contact is being deleted already");
    assert.ok(has(view, "contact-details"), "the contact is still shown");
    assert.deepEqual(buttons(byId(view, "contact-delete-card")), ["Delete on request"]);
    assert.equal(kernel.contacts.length, 1);
  });

  test("Do-not-contact: an Owner checks an address and removes it after a confirm step; the address does not survive the tab (issue #189)", async () => {
    const { kernel, page } = await as("owner");
    kernel.doNotContact.add("gone@example.com");
    const open = () => page("#/contacts/do-not-contact");
    let view = await open();
    const card = byId(view, "do-not-contact");
    assert.equal(textContent(card), "Check an addressWe keep only a fingerprint of people deleted on request, so type an address to see whether it is blocked.Email addressCheck");
    assert.equal(byId(card, "f-dnc-address").attrs.placeholder, "name@example.com");
    assert.equal(textContent(byId(view, "dnc-about")), "An address goes on this list when its contact is deleted on request, and never gets marketing while it is listed. Removing it does not give consent: the person has to opt in again.");
    assert.equal(findAll(view, (e) => e.attrs.id === "dnc-remove").length, 0, "nothing to remove before an address is checked");

    await byId(view, "form-dnc-check").on.submit!({ address: "fine@example.com" });
    view = await open();
    assert.match(textContent(byId(view, "dnc-result")), /is not on the list/);
    assert.equal(findAll(view, (e) => e.attrs.id === "dnc-remove").length, 0);

    await byId(view, "form-dnc-check").on.submit!({ address: "gone@example.com" });
    view = await open();
    assert.match(textContent(byId(view, "dnc-result")), /This email address is on the do-not-contact list \(since Dec 10, 2026[^)]*\)\./);
    assert.equal(byId(view, "f-dnc-address").attrs.value, "gone@example.com");
    // Another tab and back: the typed address and the answer are gone.
    await page("#/contacts");
    view = await open();
    assert.equal(byId(view, "f-dnc-address").attrs.value, "");
    assert.ok(!has(view, "dnc-result"));

    await byId(view, "form-dnc-check").on.submit!({ address: "gone@example.com" });
    await byId(await open(), "dnc-remove").on.click!();
    view = await open();
    assert.ok(kernel.doNotContact.has("gone@example.com"), "nothing happens before the confirm step");
    assert.match(textContent(byId(view, "dnc-result")), /The person is not given consent; they have to opt in again\./);
    await byId(view, "dnc-remove-cancel").on.click!();
    view = await open();
    assert.ok(kernel.doNotContact.has("gone@example.com"));
    await byId(view, "dnc-remove").on.click!();
    await byId(await open(), "dnc-remove-now").on.click!();
    assert.ok(!kernel.doNotContact.has("gone@example.com"));
    view = await open();
    assert.match(textContent(byId(view, "do-not-contact")), /Removed from the do-not-contact list \(1 entry\)\. This does not give consent: the person has to opt in again\./);
    assert.equal(tableRows(byId(view, "dnc-removals-table")).length, 1);
    assert.ok(!textContent(view).includes("gone@example.com"), "the address is not shown again");
  });

  test("Do-not-contact: the answer for an address that is no longer the one typed is dropped (issue #218)", async () => {
    const { kernel, page, hold } = await as("owner");
    kernel.doNotContact.add("gone@example.com");
    const open = () => page("#/contacts/do-not-contact");
    const view = await open();
    // The first check is slow; the Owner types another address and checks that one.
    const slow = hold("POST", "/api/do-not-contact/check");
    const first = byId(view, "form-dnc-check").on.submit!({ address: "gone@example.com" });
    await slow.asked;
    await byId(view, "form-dnc-check").on.submit!({ address: "fine@example.com" });
    slow.release();
    await first;
    const now = await open();
    assert.equal(byId(now, "f-dnc-address").attrs.value, "fine@example.com");
    assert.equal(textContent(byId(now, "dnc-result")), "This email address is not on the list.");
    assert.ok(!has(now, "dnc-remove"), "the first address's answer is not shown beside the second");
  });

  test("every role adds a contact from the Contacts page; one that is already here is named and linked, never changed; a refusal keeps the form (issue #218)", async () => {
    for (const role of ROLES) {
      const { kernel, sent, page } = await as(role);
      let view = await page("#/contacts");
      assert.ok(!has(view, "form-contact-add"), "the form is closed until it is asked for");
      await byId(view, "contact-add").on.click!();
      view = await page("#/contacts");
      assert.match(textContent(byId(view, "form-contact-add")), /A contact needs an email or a phone\. Adding one sends nothing and records no consent: you record what the person said on the contact's page\. If a contact with this email or phone is already here, nothing is added or changed, and you are shown that contact\./);
      await byId(view, "form-contact-add").on.submit!({ name: " Sam Example ", email: "Sam@Example.com", phone: "+1 202 555 0143" });
      assert.deepEqual(sent, [`/api/contacts {"name":"Sam Example","email":"Sam@Example.com","phone":"+1 202 555 0143"}`]);
      view = await page("#/contacts");
      assert.equal(textContent(byId(view, "contacts-status")), "The contact was added. Nothing was sent, and no consent was recorded. Open the contact");
      const [made] = kernel.contacts;
      assert.deepEqual([made.name?.text, made.email, made.phone], ["Sam Example", "sam@example.com", "+12025550143"]);
      assert.equal(byId(view, "contact-added-open").attrs.href, `#/contacts/${made.id}`);
      assert.equal(byId(view, `contact-open-${made.id}`).attrs.href, `#/contacts/${made.id}`, "the name in the list opens the contact");
      assert.equal(kernel.consents.size, 0, "adding a contact records no consent");
      assert.ok(!has(view, "form-contact-add"), "the form closes");

      // Another name and another email with that contact's phone: nothing is
      // added and the contact is not changed. The notice names the contact
      // and what found it, and links to its page; the form stays as typed.
      const untouched = () => assert.deepEqual(kernel.contacts.map((c) => [c.id, c.name?.text, c.email, c.phone]), [[made.id, "Sam Example", "sam@example.com", "+12025550143"]], role);
      await byId(view, "contact-add").on.click!();
      await byId(await page("#/contacts"), "form-contact-add").on.submit!({ name: "Jo Example", email: "jo@example.com", phone: "+12025550143" });
      view = await page("#/contacts");
      assert.equal(textContent(byId(view, "contacts-status")), "A contact with this phone number is already here: Sam Example. Nothing was added, and that contact was not changed. A contact is changed on its own page. Open the contact");
      assert.equal(byId(view, "contacts-status").attrs.class, "notice", "not marked as a success");
      assert.equal(byId(view, "contact-found-open").attrs.href, `#/contacts/${made.id}`);
      assert.ok(!has(view, "contact-added-open"));
      assert.deepEqual(["name", "email", "phone"].map((f) => byId(view, `f-contact-add-${f}`).attrs.value), ["Jo Example", "jo@example.com", "+12025550143"], "the form stays open with what was typed");
      untouched();
      // The email alone, and both: each names what found the contact.
      await byId(view, "form-contact-add").on.submit!({ name: "", email: "SAM@example.com", phone: "" });
      assert.match(textContent(byId(await page("#/contacts"), "contacts-status")), /^A contact with this email address is already here: Sam Example\. /);
      await byId(await page("#/contacts"), "form-contact-add").on.submit!({ name: "Sam Q. Example", email: "sam@example.com", phone: "+1 202 555 0143" });
      assert.match(textContent(byId(await page("#/contacts"), "contacts-status")), /^A contact with this email address and phone number is already here: Sam Example\. /);
      untouched();
      // Without the phone, the new person is added.
      await byId(await page("#/contacts"), "form-contact-add").on.submit!({ name: "Jo Example", email: "jo@example.com", phone: "" });
      view = await page("#/contacts");
      assert.match(textContent(byId(view, "contacts-status")), /^The contact was added\. /);
      assert.ok(!has(view, "form-contact-add"));
      assert.deepEqual(kernel.contacts.map((c) => c.name?.text).sort(), ["Jo Example", "Sam Example"]);

      // A refusal: the kernel's words, and the form stays with what was typed.
      await byId(view, "contact-add").on.click!();
      await byId(await page("#/contacts"), "form-contact-add").on.submit!({ name: "No Address", email: "", phone: "" });
      view = await page("#/contacts");
      assert.equal(alert(view), "Could not add the contact.a contact needs an email or a phone");
      assert.equal(byId(view, "f-contact-add-name").attrs.value, "No Address");
      assert.equal(kernel.contacts.length, 2);
      await byId(view, "contact-add-cancel").on.click!();
      view = await page("#/contacts");
      assert.ok(!has(view, "form-contact-add") && findAll(view, (e) => e.attrs.role === "alert").length === 0);
    }

    // A contact with no name, and a name with a hidden character: the notice is text.
    const { kernel, page } = await as("staff");
    kernel.contacts.push(person("c-1", null, "noname@example.com", null), person("c-2", "Pat‮Example", "pat@example.com", null));
    await byId(await page("#/contacts"), "contact-add").on.click!();
    await byId(await page("#/contacts"), "form-contact-add").on.submit!({ name: "Typed", email: "noname@example.com", phone: "" });
    let view = await page("#/contacts");
    assert.equal(textContent(byId(view, "contacts-status")), "A contact with this email address is already here, without a name. Nothing was added, and that contact was not changed. A contact is changed on its own page. Open the contact");
    assert.equal(byId(view, "contact-found-open").attrs.href, "#/contacts/c-1");
    await byId(view, "form-contact-add").on.submit!({ name: "Typed", email: "pat@example.com", phone: "" });
    view = await page("#/contacts");
    const said = textContent(byId(view, "contacts-status"));
    assert.ok(said.includes("U+202E") && !said.includes("‮"), "a hidden character in the name is shown as a marker");
    assert.equal(kernel.contacts.length, 2);
  });

  test("a contact's page: the details, and for each channel the state, who recorded it, how and when", async () => {
    const { kernel, page } = await as("staff");
    kernel.contacts.push({
      ...person("c-1", "Pat‮Example", "pat@example.com", "+12025550143"),
      // Issue #168: what plugins keep on the contact, as text, naming the plugin.
      fields: [
        { plugin: "event-checkin", displayName: { kind: "untrusted_text", text: "Studio visitors", source: "plugin" }, name: "favColour", title: { kind: "untrusted_text", text: "Favourite colour", source: "plugin" }, type: "text", value: { kind: "untrusted_data", value: "<b>coral</b>", source: "plugin" }, updatedAt: "2026-12-11T10:00:00.000Z" },
        { plugin: "event-checkin", displayName: { kind: "untrusted_text", text: "Studio visitors", source: "plugin" }, name: "member", title: { kind: "untrusted_text", text: "Member", source: "plugin" }, type: "boolean", value: { kind: "untrusted_data", value: true, source: "plugin" }, updatedAt: "2026-12-11T10:00:00.000Z" },
      ],
    } as never);
    kernel.consents.set("c-1:email", agreedBy("Pat <b>Owner</b>", "recorded by a workspace user through an MCP client"));
    const view = await page("#/contacts/c-1");
    const title = textContent(byTag(byId(view, "contact"), "h1")[0]);
    assert.ok(title.includes("U+202E") && !title.includes("‮"), "a hidden character in the name is shown as a marker");
    const details = byId(view, "contact-details");
    assert.match(textContent(details), /Emailpat@example\.comPhone\+12025550143From pluginsFavourite colour: <b>coral<\/b> \(from Studio visitors\)Member: yes \(from Studio visitors\)Updated/);
    assert.equal(textContent(byId(details, "contact-plugin-details")), "Favourite colour: <b>coral</b> (from Studio visitors)Member: yes (from Studio visitors)");
    assert.equal(byTag(details, "b").length, 0, "a plugin's value is text, never markup");

    const email = byId(view, "consent-email");
    assert.match(textContent(email), /^EmailAgreedMarketing email can go to this person\.Addresspat@example\.comRecorded byPat <b>Owner<\/b>HowThey told your team, and it was recorded through an MCP clientWhen/);
    assert.equal(byTag(email, "b").length, 0, "a person's name is text");
    assert.deepEqual(byTag(email, "time").map((t) => t.attrs.datetime), ["2026-12-01T10:00:00.000Z"]);
    // A state is words beside a drawn mark, never colour alone.
    assert.deepEqual(findAll(byId(view, "contact"), (e) => (e.attrs.class ?? "").startsWith("badge")).map((b) => [b.attrs.class, textContent(b)]), [["badge state-approved", "Agreed"]]);

    const none = await page("#/contacts/nobody");
    assert.equal(alert(none), "Could not load the contact.No such contact.");
    // The way back is the breadcrumb (issue #280).
    assert.equal(findAll(byId(none, "crumbs"), (e) => e.tag === "a")[0].attrs.href, "#/contacts");
  });

  test("consent a plugin recorded shows the plugin, its label, the wording and the time; so does its stop (#342)", async () => {
    const { kernel, page } = await as("staff");
    kernel.contacts.push(pat(), person("c-2", "Alex Example", "alex@example.com", null));
    const wording = "Yes, email me <b>offers</b>.\nI can stop at any time.";
    kernel.consents.set("c-1:email", { consent: { valid: true, basis: "express", consentId: "k1", givenAt: "2026-12-01T10:00:00.000Z", source: "event-checkin", how: "recorded by a plugin", recordedBy: null, label: "site <i>signup</i>", text: wording }, withdrawal: null });
    const email = byId(await page("#/contacts/c-1"), "consent-email");
    assert.match(textContent(email), /^EmailAgreedMarketing email can go to this person\.Addresspat@example\.comRecorded byThe plugin .*\(event-checkin\)HowThey agreed through the plugin \(site <i>signup<\/i>\)When.+WordingYes, email me <b>offers<\/b>\.\nI can stop at any time\.They asked to stop$/);
    assert.equal(byTag(email, "b").length + byTag(email, "i").length, 0, "the label and the wording are text, never markup");
    assert.deepEqual(byTag(email, "time").map((t) => t.attrs.datetime), ["2026-12-01T10:00:00.000Z"]);

    kernel.consents.set("c-2:email", { consent: { valid: false, status: "withdrawn", at: "2026-12-10T09:00:00.000Z" }, withdrawal: { at: "2026-12-10T09:00:00.000Z", how: "recorded by a plugin", recordedBy: null, source: "event-checkin", label: "site-unsubscribe" } });
    assert.match(textContent(byId(await page("#/contacts/c-2"), "consent-email")), /Recorded byThe plugin .*\(event-checkin\)HowThey asked to stop through the plugin \(site-unsubscribe\)When/);
  });

  test("a contact's page words every state, and says when nothing can be recorded", async () => {
    const { kernel, page } = await as("owner");
    kernel.contacts.push(person("c-1", null, "new@example.com", "2025550143"), person("c-2", "Gone Before", "gone@example.com", null), person("c-3", "Phone Only", null, "+12025550145"));
    kernel.consents.set("c-1:email", { consent: { valid: false, status: "none", at: null }, withdrawal: null });
    kernel.doNotContact.add("gone@example.com");
    let view = await page("#/contacts/c-1");
    assert.equal(textContent(byTag(byId(view, "contact"), "h1")[0]), "Contact without a name");
    assert.match(textContent(byId(view, "consent-email")), /^EmailNone recordedNo marketing email goes to this person\.Addressnew@example\.com/);

    view = await page("#/contacts/c-2");
    const listed = byId(view, "consent-email");
    assert.match(textContent(listed), /^EmailOn the do-not-contact listThis email address belonged to a contact who was deleted on request, so no marketing email goes to it while it is on the do-not-contact list\. An Owner can take it off that list under Contacts, Suppressed; that gives no consent by itself\./);
    assert.deepEqual(buttons(listed), [], "nothing is recorded for an address on the do-not-contact list");
    // No email address: nothing to agree to yet; a stop can still be recorded.
    view = await page("#/contacts/c-3");
    const empty = byId(view, "consent-email");
    assert.match(textContent(empty), /^EmailNone recordedNo marketing email goes to this person\.AddressNo email address/);
    assert.deepEqual(buttons(empty), ["They asked to stop"]);
    assert.equal(textContent(byId(view, "consent-email-hint")), "Add an email address under Details before you record that they agreed.");
    assert.ok(!has(view, "consent-email-no-address"), "no address is stored, so there is none to put right");
  });

  test("any role corrects a contact on its page: only the changed boxes are sent, and a refusal keeps the form", async () => {
    for (const role of ROLES) {
      const { kernel, sent, page } = await as(role);
      kernel.contacts.push(pat(), person("c-2", "Alex Example", "alex@example.com", null));
      const open = () => page("#/contacts/c-1");
      assert.ok(!has(await open(), "form-contact-edit"));
      await byId(await open(), "contact-edit").on.click!();
      let view = await open();
      assert.deepEqual(["name", "email", "phone"].map((f) => byId(view, `f-contact-edit-${f}`).attrs.value), ["Pat Example", "pat@example.com", "+12025550143"]);
      assert.match(textContent(byId(view, "form-contact-edit")), /An empty box keeps what is stored: an email or a phone can be replaced here, not removed\./);
      await byId(view, "form-contact-edit").on.submit!({ name: "Pat Q. Example", email: "pat@example.com", phone: "" });
      assert.deepEqual(sent, [`/api/contacts/c-1 {"name":"Pat Q. Example"}`], role);
      view = await open();
      assert.equal(textContent(byId(view, "contact-status")), "The contact was changed.");
      assert.match(textContent(byId(view, "contact-details")), /NamePat Q\. ExampleEmailpat@example\.comPhone\+12025550143/, "the empty phone box kept the phone");

      // Nothing typed differently: nothing is sent.
      await byId(view, "contact-edit").on.click!();
      await byId(await open(), "form-contact-edit").on.submit!({ name: "Pat Q. Example", email: "pat@example.com", phone: "+12025550143" });
      assert.equal(sent.length, 1);
      assert.equal(textContent(byId(await open(), "contact-status")), "Nothing was changed.");

      // Another contact's address: refused, and the form stays as typed.
      await byId(await open(), "contact-edit").on.click!();
      await byId(await open(), "form-contact-edit").on.submit!({ name: "Pat Q. Example", email: "alex@example.com", phone: "+12025550143" });
      view = await open();
      assert.equal(alert(view), "Could not change the contact.another contact has this email");
      assert.equal(byId(view, "f-contact-edit-email").attrs.value, "alex@example.com");
      assert.equal(kernel.contacts.find((c) => c.id === "c-1")!.email, "pat@example.com");

      await byId(view, "contact-edit-cancel").on.click!();
      view = await open();
      assert.ok(!has(view, "form-contact-edit") && findAll(view, (e) => e.attrs.role === "alert").length === 0);
    }
  });

  // Issue #218 (review): a stop is kept with the contact, and it does not
  // freeze the address for an Owner.
  test("the address of a contact who asked to stop: an Owner changes it and the stop stays; a Marketer and Staff are refused and told who can (issue #218)", async () => {
    for (const role of ROLES) {
      const { kernel, sent, page } = await as(role);
      kernel.contacts.push(pat());
      kernel.consents.set("c-1:email", stoppedBy("unsubscribe link"));
      const open = () => page("#/contacts/c-1");
      await byId(await open(), "contact-edit").on.click!();
      let view = await open();
      assert.match(textContent(byId(view, "form-contact-edit")), /What the person said about marketing stays with the contact, so put in a new address only when it is this person's\./);
      await byId(view, "form-contact-edit").on.submit!({ name: "Pat Example", email: "pat.new@example.com", phone: "+12025550143" });
      assert.deepEqual(sent, [`/api/contacts/c-1 {"email":"pat.new@example.com"}`], role);
      view = await open();
      if (role === "owner") {
        assert.equal(textContent(byId(view, "contact-status")), "The contact was changed.");
        assert.equal(byId(view, "contact-status").attrs.class, "notice ok");
        assert.equal(kernel.contacts.find((c) => c.id === "c-1")!.email, "pat.new@example.com");
        // The stop is the contact's: it holds for the new address.
        assert.match(textContent(byId(view, "consent-email")), /^EmailAsked to stopNo marketing email goes to this person\.Addresspat\.new@example\.com/);
        assert.equal(kernel.consents.get("c-1:email")!.consent.status, "withdrawn");
      } else {
        assert.equal(alert(view), "Could not change the contact.This contact asked to stop getting marketing email, and that is kept with the contact. Only an Owner can change their email address. Nothing was saved.", role);
        assert.equal(byId(view, "f-contact-edit-email").attrs.value, "pat.new@example.com", "the form stays as typed");
        assert.equal(kernel.contacts.find((c) => c.id === "c-1")!.email, "pat@example.com");
      }
    }
  });

  test("recording what a person said: an Owner records both, and \"agreed\" is offered only until it stands", async () => {
    const { kernel, sent, page } = await as("owner");
    kernel.contacts.push(pat());
    const open = () => page("#/contacts/c-1");
    let view = await open();
    assert.deepEqual(buttons(byId(view, "consent-email")), ["They agreed", "They asked to stop"]);
    await byId(view, "consent-email-agree").on.click!();
    assert.deepEqual(sent, [`/api/contacts/c-1/consent {"channel":"email","basis":"express"}`]);
    view = await open();
    assert.equal(textContent(byId(view, "contact-status")), "Recorded: this person agreed to marketing email.");
    assert.ok(has(byId(view, "consent-email"), "contact-status"), "the answer is in the card whose button was pressed, not at the top of the page");
    assert.match(textContent(byId(view, "consent-email")), /^EmailAgreedMarketing email can go to this person\.Addresspat@example\.comRecorded byOwnerHowThey told your teamWhen/);
    assert.deepEqual(buttons(byId(view, "consent-email")), ["They asked to stop"]);

    await byId(view, "consent-email-stop").on.click!();
    view = await open();
    assert.equal(textContent(byId(view, "contact-status")), "Recorded: this person asked to stop marketing email. Only an Owner can record that they agreed again.");
    assert.match(textContent(byId(view, "consent-email")), /^EmailAsked to stopNo marketing email goes to this person\.Addresspat@example\.comRecorded byOwnerHowThey told your teamWhen/);
    assert.deepEqual(buttons(byId(view, "consent-email")), ["They agreed"]);
    assert.ok(!has(view, "consent-email-hint"));
  });

  test("recording what a person said: a Marketer records \"agreed\", but not after a stop, and the kernel refuses a page older than the stop", async () => {
    const { kernel, client, page } = await as("marketer");
    kernel.contacts.push(pat(), person("c-2", "Alex Example", "alex@example.com", null));
    let view = await page("#/contacts/c-2");
    assert.deepEqual(buttons(byId(view, "consent-email")), ["They agreed", "They asked to stop"]);
    await byId(view, "consent-email-agree").on.click!();
    view = await page("#/contacts/c-2");
    assert.equal(textContent(byId(view, "contact-status")), "Recorded: this person agreed to marketing email.");
    assert.equal(kernel.consents.get("c-2:email")!.consent.valid, true);

    // After a stop the button is gone, and the page says who can.
    kernel.consents.set("c-2:email", stoppedBy("unsubscribe link"));
    view = await page("#/contacts/c-2");
    assert.deepEqual(buttons(byId(view, "consent-email")), []);
    assert.equal(textContent(byId(view, "consent-email-hint")), "Only an Owner can record that this person agreed again.");
    await assert.rejects(client.recordConsent("c-2", "email", "express"), refused("consent.refused"));

    // The page was opened before the person asked to stop.
    const old = await page("#/contacts/c-1");
    kernel.consents.set("c-1:email", stoppedBy("unsubscribe link"));
    await byId(old, "consent-email-agree").on.click!();
    view = await page("#/contacts/c-1");
    assert.equal(alert(view), "Could not record it.This contact withdrew consent to marketing email. Only an Owner can record that they asked for these messages again.");
    assert.equal(findAll(byId(view, "consent-email"), (e) => e.attrs.role === "alert").length, 1, "the refusal is in the card whose button was pressed");
    assert.equal(kernel.consents.get("c-1:email")!.consent.status, "withdrawn");
    assert.ok(!has(view, "consent-email-confirm"), "a Marketer is not asked to confirm what only an Owner may do");
  });

  test("recording what a person said: Staff records a stop only", async () => {
    const { kernel, client, page } = await as("staff");
    kernel.contacts.push(pat());
    let view = await page("#/contacts/c-1");
    assert.deepEqual(buttons(byId(view, "consent-email")), ["They asked to stop"]);
    assert.equal(textContent(byId(view, "consent-email-hint")), "Only an Owner or a Marketer can record that a person agreed.");
    await assert.rejects(client.recordConsent("c-1", "email", "express"), refused("consent.refused"));
    assert.equal(kernel.consents.size, 0);
    await byId(view, "consent-email-stop").on.click!();
    assert.deepEqual(kernel.consents.get("c-1:email")!.withdrawal, { at: kernel.consents.get("c-1:email")!.consent.at as string, how: "recorded by a workspace user", recordedBy: { userId: "user_owner", name: "Owner" } });
    view = await page("#/contacts/c-1");
    assert.equal(textContent(byId(view, "contact-status")), "Recorded: this person asked to stop marketing email. Only an Owner can record that they agreed again.");
    assert.deepEqual(buttons(byId(view, "consent-email")), []);
    assert.equal(textContent(byId(view, "consent-email-hint")), "Only an Owner can record that this person agreed again.");
  });

  test("an Owner's \"agreed\" lifts a stop only after a confirmation that says what it means; a page older than the stop asks too", async () => {
    const { kernel, sent, page } = await as("owner");
    kernel.contacts.push(pat(), person("c-2", "Alex Example", "alex@example.com", null));
    kernel.consents.set("c-1:email", stoppedBy("unsubscribe link"));
    const open = () => page("#/contacts/c-1");
    let view = await open();
    assert.match(textContent(byId(view, "consent-email")), /^EmailAsked to stopNo marketing email goes to this person\.Addresspat@example\.comRecorded byopensignoffHowThey pressed the unsubscribe link in an emailWhen/);
    await byId(view, "consent-email-agree").on.click!();
    view = await open();
    assert.deepEqual(sent, [], "nothing is recorded before the confirmation");
    const confirm = byId(view, "consent-email-confirm");
    assert.match(
      textContent(confirm),
      /^Record that this person agreed again\?This person asked to stop marketing email on Dec 10, 2026[^(]* \(they pressed the unsubscribe link in an email\)\. Recording that they agreed lifts that stop, and marketing email can go to them again\. Do it only if they told you they want these messages again\.Yes, they agreed againCancel$/,
    );
    assert.ok(!has(view, "consent-email-agree"), "the confirmation takes the place of the buttons");
    await byId(view, "consent-email-agree-cancel").on.click!();
    view = await open();
    assert.ok(!has(view, "consent-email-confirm"));
    assert.deepEqual(sent, []);

    await byId(view, "consent-email-agree").on.click!();
    await byId(await open(), "consent-email-agree-now").on.click!();
    assert.deepEqual(sent, [`/api/contacts/c-1/consent {"channel":"email","basis":"express"}`]);
    view = await open();
    assert.equal(textContent(byId(view, "contact-status")), "Recorded: this person agreed to marketing email.");
    assert.match(textContent(byId(view, "consent-email")), /^EmailAgreed/);

    // The page was opened before the person unsubscribed.
    const old = await page("#/contacts/c-2");
    assert.match(textContent(byId(old, "consent-email")), /None recorded/);
    kernel.consents.set("c-2:email", stoppedBy("unsubscribe link"));
    await byId(old, "consent-email-agree").on.click!();
    assert.equal(sent.length, 1, "a stop the page had not shown is not lifted without the confirmation");
    assert.equal(kernel.consents.get("c-2:email")!.consent.status, "withdrawn");
    assert.ok(has(await page("#/contacts/c-2"), "consent-email-confirm"));
  });

  // Issue #218 (review): what is pressed on a contact's page is for that
  // contact. The page asks the kernel again before it records "agreed", and
  // a person can open another contact before that answer comes.
  test("\"They agreed\" pressed on one contact records nothing once another contact is open, and never lifts that contact's stop (issue #218)", async () => {
    for (const role of ["owner", "marketer"] as const) {
      const { kernel, sent, page, hold } = await as(role);
      kernel.contacts.push(pat(), person("c-2", "Alex Example", "alex@example.com", null));
      // The second contact unsubscribed by the link in an email.
      kernel.consents.set("c-2:email", stoppedBy("unsubscribe link"));
      const first = await page("#/contacts/c-1");
      const slow = hold("GET", "/api/contacts/c-1/consent");
      const pressed = byId(first, "consent-email-agree").on.click!();
      await slow.asked;
      // The person goes back and opens the other contact before the kernel answers.
      await page("#/contacts/c-2");
      slow.release();
      await pressed;
      assert.deepEqual(sent, [], `${role}: nothing is recorded, for the contact the button was pressed on or for the one that is open`);
      assert.equal(kernel.consents.get("c-2:email")!.consent.status, "withdrawn", role);
      const view = await page("#/contacts/c-2");
      assert.match(textContent(byId(view, "consent-email")), /^EmailAsked to stopNo marketing email goes to this person\./, role);
      assert.ok(!has(view, "contact-status") && !has(view, "consent-email-confirm"), role);
      assert.equal(findAll(view, (e) => e.attrs.role === "alert").length, 0, role);
      // Back on the first contact: nothing was recorded, and nothing says it was.
      const back = await page("#/contacts/c-1");
      assert.match(textContent(byId(back, "consent-email")), /^EmailNone recorded/, role);
      assert.ok(!has(back, "contact-status"), role);
    }

    // The contact the button was pressed on has a stop its page had not
    // shown. An Owner is asked to confirm before a stop is lifted; that step
    // is about the contact that was left, so it does not open on another's.
    const { kernel, sent, page, hold } = await as("owner");
    kernel.contacts.push(pat(), person("c-2", "Alex Example", "alex@example.com", null));
    const old = await page("#/contacts/c-1");
    kernel.consents.set("c-1:email", stoppedBy("unsubscribe link"));
    const slow = hold("GET", "/api/contacts/c-1/consent");
    const pressed = byId(old, "consent-email-agree").on.click!();
    await slow.asked;
    await page("#/contacts/c-2");
    slow.release();
    await pressed;
    let view = await page("#/contacts/c-2");
    assert.ok(!has(view, "consent-email-confirm"), "no confirm step on a contact who has no stop");
    assert.deepEqual(buttons(byId(view, "consent-email")), ["They agreed", "They asked to stop"]);
    assert.deepEqual(sent, []);
    assert.equal(kernel.consents.get("c-1:email")!.consent.status, "withdrawn", "the stop that was not confirmed still stands");

    // A question that fails late: its error is not shown on the other contact's page.
    const third = await page("#/contacts/c-1");
    kernel.contacts.splice(0, 1);
    const failing = hold("GET", "/api/contacts/c-1/consent");
    const again = byId(third, "consent-email-agree").on.click!();
    await failing.asked;
    await page("#/contacts/c-2");
    failing.release();
    await again;
    view = await page("#/contacts/c-2");
    assert.equal(findAll(view, (e) => e.attrs.role === "alert").length, 0);
    assert.deepEqual(sent, []);
  });

  test("a press on a contact's page that is still on the screen while another contact loads does nothing (issue #218)", async () => {
    const { kernel, sent, page, hold } = await as("owner");
    kernel.contacts.push(pat(), person("c-2", "Alex Example", "alex@example.com", "+12025550144"));
    kernel.consents.set("c-1:email", stoppedBy("unsubscribe link"));
    kernel.suppressions.push(complaint());
    // The first contact's page as it is drawn at each step a person can be on.
    const open = () => page("#/contacts/c-1");
    const plain = await open();
    await byId(plain, "contact-edit").on.click!();
    const editing = await open();
    await byId(editing, "contact-edit-cancel").on.click!();
    await byId(await open(), "contact-delete").on.click!();
    const deleting = await open();
    await byId(deleting, "contact-delete-cancel").on.click!();
    await byId(await open(), "consent-email-agree").on.click!();
    const lifting = await open();
    await byId(lifting, "consent-email-agree-cancel").on.click!();
    await byId(await open(), "suppression-remove-s-1").on.click!();
    const removing = await open();
    await byId(removing, "suppression-remove-cancel-s-1").on.click!();
    assert.ok(has(editing, "form-contact-edit") && has(deleting, "contact-delete-now") && has(lifting, "consent-email-agree-now") && has(removing, "suppression-remove-now-s-1"));
    assert.deepEqual(sent, []);

    // The second contact is opened and is slow to load: until it has, the
    // first contact's page is what the person sees and can press.
    const slow = hold("GET", "/api/contacts/c-2");
    const loading = page("#/contacts/c-2");
    await slow.asked;
    const presses: [VNode, string][] = [
      [plain, "consent-email-agree"],
      [plain, "contact-edit"],
      [plain, "contact-delete"],
      [plain, "suppression-remove-s-1"],
      [editing, "contact-edit-cancel"],
      [deleting, "contact-delete-now"],
      [deleting, "contact-delete-cancel"],
      [lifting, "consent-email-agree-now"],
      [lifting, "consent-email-agree-cancel"],
      [removing, "suppression-remove-now-s-1"],
      [removing, "suppression-remove-cancel-s-1"],
    ];
    for (const [drawn, id] of presses) await byId(drawn, id).on.click!();
    await byId(editing, "form-contact-edit").on.submit!({ name: "Typed On The Page Before", email: "before@example.com", phone: "+12025550199" });
    slow.release();
    await loading;

    assert.deepEqual(sent, [], "nothing goes to the kernel, for either contact");
    assert.deepEqual(kernel.contacts.map((c) => [c.id, c.name?.text, c.email, c.phone]), [["c-1", "Pat Example", "pat@example.com", "+12025550143"], ["c-2", "Alex Example", "alex@example.com", "+12025550144"]]);
    assert.deepEqual([...kernel.consents.keys()], ["c-1:email"]);
    assert.equal(kernel.consents.get("c-1:email")!.consent.status, "withdrawn");
    assert.equal(kernel.suppressions.length, 1);
    // The second contact's page is as the kernel has it: no form, no confirm step, no answer.
    const view = await page("#/contacts/c-2");
    assert.ok(!has(view, "form-contact-edit") && !has(view, "contact-status"));
    assert.equal(findAll(view, (e) => e.attrs.class === "confirm" || e.attrs.role === "alert" || (e.attrs.id ?? "").endsWith("-confirm")).length, 0);
    assert.deepEqual(buttons(byId(view, "contact-delete-card")), ["Delete on request"]);
    assert.deepEqual(buttons(byId(view, "consent-email")), ["They agreed", "They asked to stop"]);
  });

  test("an answer that comes after another contact was opened is not shown on that contact's page: a save, a stop, \"agreed\", a suppression entry and a deletion (issue #218)", async () => {
    const two = async (role: Role) => {
      const made = await as(role);
      made.kernel.contacts.push(pat(), person("c-2", "Alex Example", "alex@example.com", null));
      // Opens the second contact while `slow` is held back, then lets the answer through.
      const moveOn = async (slow: { asked: Promise<void>; release: () => void }, pressed: void | Promise<void>) => {
        await slow.asked;
        await made.page("#/contacts/c-2");
        slow.release();
        await pressed;
        const view = await made.page("#/contacts/c-2");
        assert.equal(textContent(byTag(byId(view, "contact"), "h1")[0]), "Alex Example");
        assert.ok(!has(view, "contact-status"), "no answer is shown");
        assert.equal(findAll(view, (e) => e.attrs.role === "alert").length, 0, "no error is shown");
        assert.ok(!has(view, "form-contact-edit"), "no form is open");
        return view;
      };
      return { ...made, moveOn };
    };

    // A save: made for the first contact, and said nowhere else.
    {
      const { kernel, sent, page, hold, moveOn } = await two("staff");
      await byId(await page("#/contacts/c-1"), "contact-edit").on.click!();
      const slow = hold("POST", "/api/contacts/c-1");
      await moveOn(slow, byId(await page("#/contacts/c-1"), "form-contact-edit").on.submit!({ name: "Pat Q. Example", email: "pat@example.com", phone: "+12025550143" }));
      assert.deepEqual(sent, [`/api/contacts/c-1 {"name":"Pat Q. Example"}`]);
      assert.deepEqual(kernel.contacts.map((c) => c.name?.text), ["Pat Q. Example", "Alex Example"]);
      const back = await page("#/contacts/c-1");
      assert.match(textContent(byId(back, "contact-details")), /NamePat Q\. Example/);
      assert.ok(!has(back, "contact-status") && !has(back, "form-contact-edit"), "the page is drawn afresh");
    }
    // A refused save: the refusal is for the first contact's form.
    {
      const { kernel, page, hold, moveOn } = await two("staff");
      await byId(await page("#/contacts/c-1"), "contact-edit").on.click!();
      const slow = hold("POST", "/api/contacts/c-1");
      await moveOn(slow, byId(await page("#/contacts/c-1"), "form-contact-edit").on.submit!({ name: "Pat Example", email: "alex@example.com", phone: "+12025550143" }));
      assert.equal(kernel.contacts[0].email, "pat@example.com");
    }
    // "They asked to stop": recorded for the first contact, whatever is open by then.
    {
      const { kernel, sent, page, hold, moveOn } = await two("staff");
      const slow = hold("POST", "/api/contacts/c-1/consent");
      await moveOn(slow, byId(await page("#/contacts/c-1"), "consent-email-stop").on.click!());
      assert.deepEqual(sent, [`/api/contacts/c-1/consent {"channel":"email","basis":"withdrawn"}`]);
      assert.equal(kernel.consents.get("c-1:email")!.consent.status, "withdrawn");
      assert.ok(!kernel.consents.has("c-2:email"));
    }
    // "They agreed": recorded for the first contact; the page then asks
    // whether the address is on the suppression list, and that answer is late.
    {
      const { kernel, sent, page, hold, moveOn } = await two("marketer");
      kernel.suppressions.push(complaint());
      const recorded = hold("POST", "/api/contacts/c-1/consent");
      const pressed = byId(await page("#/contacts/c-1"), "consent-email-agree").on.click!();
      await recorded.asked;
      const slow = hold("GET", "/api/contacts/c-1/consent");
      recorded.release();
      await moveOn(slow, pressed);
      assert.deepEqual(sent, [`/api/contacts/c-1/consent {"channel":"email","basis":"express"}`]);
      assert.equal(kernel.consents.get("c-1:email")!.consent.valid, true);
      assert.ok(!kernel.consents.has("c-2:email"));
    }
    // A suppression entry removed.
    {
      const { kernel, sent, page, hold, moveOn } = await two("owner");
      kernel.suppressions.push(complaint());
      await byId(await page("#/contacts/c-1"), "suppression-remove-s-1").on.click!();
      const slow = hold("DELETE", "/api/suppressions/s-1");
      await moveOn(slow, byId(await page("#/contacts/c-1"), "suppression-remove-now-s-1").on.click!());
      assert.deepEqual(sent, ["/api/suppressions/s-1 {}"]);
      assert.equal(kernel.suppressions.length, 0);
    }
    // A deletion on request: the other contact's page never reads "Contact deleted".
    {
      const { kernel, sent, page, hold, moveOn } = await two("owner");
      await byId(await page("#/contacts/c-1"), "contact-delete").on.click!();
      const slow = hold("POST", "/api/contacts/c-1/delete");
      const view = await moveOn(slow, byId(await page("#/contacts/c-1"), "contact-delete-now").on.click!());
      assert.ok(has(view, "contact-details") && has(view, "consent-email"), "the contact that is open is shown");
      assert.deepEqual(buttons(byId(view, "contact-delete-card")), ["Delete on request"]);
      assert.deepEqual(sent, ["/api/contacts/c-1/delete {}"]);
      assert.deepEqual(kernel.contacts.map((c) => c.id), ["c-2"]);
    }
  });

  test("a suppression entry on a contact's page: every role sees why; only an Owner removes it, after a confirmation", async () => {
    for (const role of ["marketer", "staff"] as const) {
      const { kernel, page } = await as(role);
      kernel.contacts.push(pat());
      kernel.consents.set("c-1:email", agreedBy("Owner"));
      kernel.suppressions.push(complaint());
      const view = await page("#/contacts/c-1");
      assert.match(textContent(byId(view, "consent-email")), /^EmailAgreedOn the suppression listNo marketing email goes to this person while the email address is on the suppression list\./);
      assert.match(textContent(byId(view, "consent-email-suppression-0")), /^On the suppression list\. This person marked an earlier email as spam, so no marketing email is sent to this address\.Since [^.]*\.Only an Owner can remove an entry from the suppression list\.$/);
      assert.equal(findAll(view, (e) => (e.attrs.id ?? "").startsWith("suppression-remove")).length, 0, role);
    }

    const { kernel, sent, page } = await as("owner");
    kernel.contacts.push(pat());
    kernel.consents.set("c-1:email", stoppedBy("spam complaint"));
    kernel.suppressions.push(complaint());
    const open = () => page("#/contacts/c-1");
    let view = await open();
    assert.match(textContent(byId(view, "consent-email")), /^EmailAsked to stopOn the suppression listNo marketing email goes to this person\.Addresspat@example\.comRecorded byopensignoffHowThey marked an email as spamWhen/);
    await byId(view, "suppression-remove-s-1").on.click!();
    view = await open();
    assert.equal(kernel.suppressions.length, 1, "nothing is removed before the confirmation");
    assert.match(textContent(byId(view, "consent-email-suppression-0")), /Remove this email address from the suppression list\? Removing it gives no consent by itself: marketing goes to this person only if they agreed\.Remove from the listCancel$/);
    await byId(view, "suppression-remove-cancel-s-1").on.click!();
    view = await open();
    assert.equal(kernel.suppressions.length, 1);
    await byId(view, "suppression-remove-s-1").on.click!();
    await byId(await open(), "suppression-remove-now-s-1").on.click!();
    assert.deepEqual(sent, ["/api/suppressions/s-1 {}"], "DELETE carries an empty JSON object, like every request that changes something");
    assert.equal(kernel.suppressions.length, 0);
    view = await open();
    assert.equal(textContent(byId(view, "contact-status")), "Removed from the suppression list. That gives no consent by itself: marketing goes to this person only if they agreed.");
    assert.ok(has(byId(view, "consent-email"), "contact-status"), "said where the entry was");
    assert.match(textContent(byId(view, "consent-email")), /^EmailAsked to stopNo marketing email/, "the stop still stands");

    // "Agreed" while the address is still on the list: it stays blocked, and the page says so twice.
    kernel.suppressions.push(complaint());
    await byId(await open(), "consent-email-agree").on.click!();
    view = await open();
    assert.match(textContent(byId(view, "consent-email-confirm")), /Their email address is also on the suppression list, so marketing email stays blocked until you remove that entry\./);
    await byId(view, "consent-email-agree-now").on.click!();
    view = await open();
    assert.equal(textContent(byId(view, "contact-status")), "Recorded: this person agreed to marketing email. Their email address is still on the suppression list, so marketing email stays blocked until an Owner removes that entry.");
    assert.match(textContent(byId(view, "consent-email")), /^EmailAgreedOn the suppression listNo marketing email goes to this person while the email address is on the suppression list\./);
  });

  test("the suppression list: an Owner sees each address, why and since when, and removes an entry after a confirmation", async () => {
    const { kernel, page } = await as("owner");
    kernel.contacts.push(person("c-1", "Pat <i>Example</i>", "pat@example.com", null));
    kernel.suppressions.push(
      { id: "s-3", channel: "email", address: null, reason: "hard_bounce", source: "generic", createdAt: "2026-12-07T08:00:00.000Z" },
      complaint(),
      { id: "s-2", channel: "email", address: "old@example.com", reason: "hard_bounce", source: "example-mail", createdAt: "2026-12-08T08:00:00.000Z" },
    );
    const open = () => page("#/contacts/suppressions");
    const cards = (n: VNode) => findAll(n, (e) => e.attrs.class === "card" && (e.attrs.id ?? "").startsWith("suppression-"));
    let view = await open();
    // What the list holds, and what it does not: an unsubscribe by the link is a stop on the contact.
    assert.equal(textContent(byId(view, "suppressions-holds")), "After a permanent bounce an address gets nothing at all. Someone who unsubscribed is not listed here: their contact shows it.");
    assert.equal(byTag(byId(view, "suppressions"), "table").length, 0, "blocks, not a table: nothing scrolls sideways on a phone");
    assert.deepEqual(cards(view).map((c) => c.attrs.id), ["suppression-s-1", "suppression-s-2", "suppression-s-3"], "the newest first");
    const first = byId(view, "suppression-s-1");
    assert.match(textContent(first), /^Marked as spamAddresspat@example\.comWhyThis person marked an earlier email as spam, so no marketing email is sent to this address\.SinceDec 9, 2026[^C]*ContactPat <i>Example<\/i>Reported byA provider's signed reportRemove from the list$/);
    assert.equal(byTag(first, "a")[0].attrs.href, "#/contacts/c-1");
    assert.equal(byTag(first, "i").length, 0, "a contact's name is text");
    assert.match(textContent(byId(view, "suppression-s-2")), /^BouncedAddressold@example\.comWhyEmail to this address bounced permanently, so nothing more is sent to it\.[^S]*Since.*ContactNo contact has this addressReported byPlugin example-mail/);
    assert.match(textContent(byId(view, "suppression-s-3")), /^BouncedAddressNot kept: its contact was deleted on request/);

    await byId(view, "suppression-remove-s-2").on.click!();
    view = await open();
    assert.equal(kernel.suppressions.length, 3, "nothing is removed before the confirmation");
    assert.match(textContent(byId(view, "suppression-s-2")), /Remove this address from the suppression list\? Removing it gives no consent by itself: marketing goes to this person only if they agreed\.Remove from the listCancel$/);
    await byId(view, "suppression-remove-cancel-s-2").on.click!();
    view = await open();
    assert.equal(kernel.suppressions.length, 3);
    await byId(view, "suppression-remove-s-2").on.click!();
    await byId(await open(), "suppression-remove-now-s-2").on.click!();
    assert.deepEqual(kernel.suppressions.map((s) => s.id).sort(), ["s-1", "s-3"]);
    view = await open();
    assert.equal(textContent(byId(view, "suppressions-status")), "Removed from the suppression list. That gives no consent by itself: marketing goes to that person only if they agreed.");
    assert.ok(!has(view, "suppression-s-2"));

    // An entry that is gone by the time it is removed: the kernel's words.
    await byId(view, "suppression-remove-s-1").on.click!();
    const asked = await open();
    kernel.suppressions.length = 0;
    await byId(asked, "suppression-remove-now-s-1").on.click!();
    view = await open();
    assert.equal(alert(view), "Could not remove the entry.No such entry on the suppression list.");
    assert.equal(textContent(byId(view, "suppressions-empty")), "No address has bounced or complained.");
  });

  test("the suppression tab searches by address and lists the removals, never an address (issue #224)", async () => {
    const { kernel, page, sent } = await as("owner");
    // 501 entries: the page shows the newest 500; the oldest is reached by its address.
    for (let i = 0; i < 501; i++) kernel.suppressions.push({ id: `s-${i}`, channel: "email", address: `p${i}@example.com`, reason: "hard_bounce", source: "generic", createdAt: new Date(Date.UTC(2026, 0, 1) + (500 - i) * 60000).toISOString() });
    const cards = (n: VNode) => findAll(n, (e) => e.attrs.class === "card" && (e.attrs.id ?? "").startsWith("suppression-s-"));
    let view = await page("#/contacts/suppressions");
    assert.equal(cards(view).length, 500);
    assert.ok(!has(view, "suppression-s-500") && textContent(byId(view, "suppressions-capped")).includes("Search for an address"));
    assert.ok(has(view, "form-suppression-search") && !has(view, "suppression-search-clear"));
    assert.equal(textContent(byId(view, "suppression-removals-empty")), "No entry has been removed from the list.");

    // The form is the one the DOM applier submits.
    await byId(view, "form-suppression-search").on.submit!({ address: "  P500@Example.com " });
    view = await page("#/contacts/suppressions");
    assert.deepEqual(cards(view).map((c) => c.attrs.id), ["suppression-s-500"]);
    assert.ok(!has(view, "suppressions-capped"));
    assert.ok(sent.length === 0 && kernel.requests.some((r) => r.includes("/api/suppressions?address=P500%40Example.com")), JSON.stringify(kernel.requests));
    await byId(view, "form-suppression-search").on.submit!({ address: "nobody@example.com" });
    view = await page("#/contacts/suppressions");
    assert.equal(textContent(byId(view, "suppressions-empty")), "That address is not on the suppression list.");

    // Not an address: the page says so, and the box stays.
    await byId(view, "form-suppression-search").on.submit!({ address: "not an address" });
    view = await page("#/contacts/suppressions");
    assert.match(alert(view), /^That is not a valid email address\./);
    assert.ok(has(view, "form-suppression-search") && !textContent(view).includes("not on the suppression list"));

    // A removal is listed with who, when and why, and no address.
    await byId(view, "form-suppression-search").on.submit!({ address: "p3@example.com" });
    await byId(await page("#/contacts/suppressions"), "suppression-remove-s-3").on.click!();
    await byId(await page("#/contacts/suppressions"), "suppression-remove-now-s-3").on.click!();
    view = await page("#/contacts/suppressions");
    assert.equal(kernel.suppressions.length, 500);
    assert.match(textContent(byId(view, "suppression-removals")), /^Removed .* by .*\. It was listed as bounced since .*\.$/);
    assert.ok(!textContent(byId(view, "suppression-removals")).includes("p3@example.com"));
    // Clearing the search shows the list again.
    await byId(view, "suppression-search-clear").on.click!();
    assert.equal(cards(await page("#/contacts/suppressions")).length, 500);
  });

  test("negative: a Marketer and Staff get no suppression list, on the screen or from the kernel", async () => {
    for (const role of ["marketer", "staff"] as const) {
      const { kernel, client, page } = await as(role);
      kernel.suppressions.push(complaint());
      const view = await page("#/contacts/suppressions");
      assert.match(textContent(byId(view, "contacts")), /Only an Owner can see this list, because it holds addresses\./);
      assert.ok(!textContent(view).includes("pat@example.com"));
      assert.ok(!kernel.requests.some((r) => r.includes("/api/suppressions")), "the list is not asked for");
      await assert.rejects(client.listSuppressions(), refused("auth.forbidden"));
      await assert.rejects(client.removeSuppression("s-1"), refused("auth.forbidden"));
      assert.equal(kernel.suppressions.length, 1);
    }
  });

  test("the demo fixture has a contact in each state, for a look in a browser", async () => {
    const kernel = await createFakeKernel({ demo: true });
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    const email = async (id: string) => textContent(byId(await shell.render(parseHash(`#/contacts/${id}`)), "consent-email"));
    assert.match(await email("demo-contact-1"), /^EmailAgreed/);
    assert.match(await email("demo-contact-2"), /^EmailAsked to stop.*They pressed the unsubscribe link in an email/);
    assert.match(await email("demo-contact-3"), /^EmailAsked to stopOn the suppression list/);
    assert.match(await email("demo-contact-4"), /^EmailNone recorded/);
    assert.match(await email("demo-contact-5"), /^EmailAgreedOn the suppression list/);
    assert.match(await email("demo-contact-6"), /^EmailNone recorded/);
    assert.equal(findAll(await shell.render(parseHash("#/contacts/suppressions")), (e) => e.attrs.class === "card" && (e.attrs.id ?? "").startsWith("suppression-")).length, 2);
  });
});

describe("uninstall and kept data (issue #166)", () => {
  const uninstall = { kind: "plugin_uninstall", fromVersion: "1.0.0", deleteData: false, keepDays: 30, installedVersion: "1.0.0", sameVersion: true, livePages: ["/offers"], pendingTickets: 2, runningWorkflows: 1, activeSendApprovals: 3, credentials: ["API_KEY"] } as const;

  // Issue #276: forms.read is shown plainly on the install card.
  test("the install card of a plugin holding forms.read says it reads what visitors type into your forms", () => {
    const next = withIconBundle("listener", "Listener");
    const m = JSON.parse(next["manifest.json"]);
    m.scopes = [...m.scopes, "forms.read"];
    const text = textContent(payloadView({ kind: "plugin_install", next: { ...next, "manifest.json": JSON.stringify(m) } } as never));
    assert.match(text, /Read what visitors type into your forms/);
    assert.match(text, /Reads what visitors type into your forms, on any page of your site/);
  });

  test("the install card lists the trigger events a kind declares in approval.on", () => {
    const next = withIconBundle("multi-auto", "Automations");
    const m = JSON.parse(next["manifest.json"]);
    m.scopes = [...m.scopes, "store.write", "gate.send", "crm.contacts.read", "forms.read"];
    m.store = {
      kinds: [
        {
          name: "automation",
          title: "Automation",
          plural: "Automations",
          fields: [
            { name: "trigger", title: "Trigger", type: "json", required: true },
            { name: "flow", title: "Flow", type: "json", required: true },
          ],
          approval: {
            card: { fields: ["trigger"] },
            on: { events: ["form.sent", "crm.contact.tagged", "crm.contact.created", "email.clicked"], field: "trigger" },
            flow: "flow",
          },
        },
      ],
    };
    const text = textContent(payloadView({ kind: "plugin_install", next: { ...next, "manifest.json": JSON.stringify(m) } } as never));
    assert.match(text, /Sends each time one of these happens:someone sends any form on your site \(form\.sent\)a tag is added to a contact \(crm\.contact\.tagged\)a contact is added \(crm\.contact\.created\)/);
    assert.match(text, /\(email\.clicked\)/);
  });

  test("the uninstall card lists what stops and offers Approve; a changed version or missing facts withdraw it", () => {
    assert.deepEqual(payloadProblems(uninstall), []);
    const text = textContent(payloadView(uninstall));
    assert.match(text, /2 sign-offs/);
    assert.match(text, /1 run\b/);
    assert.match(text, /Its approved sends end: 3 approvals/);
    assert.match(text, /\/offers/);
    assert.match(text, /API_KEY/);
    assert.match(text, /kept for 30 days/);
    assert.match(textContent(payloadView({ ...uninstall, deleteData: true })), /deleted at once/);
    assert.ok(payloadProblems({ ...uninstall, sameVersion: false, installedVersion: "1.1.0" }).some((p) => /version changed/.test(p)));
    assert.ok(payloadProblems({ kind: "plugin_uninstall", fromVersion: "1.0.0", deleteData: false, keepDays: 30 }).length > 0);
  });

  test("a reinstall over kept data offers Approve only with a choice, and not to restore data that is gone", () => {
    const next = readExampleBundle("event-checkin");
    const base = { version: "1.0.0", uninstalledAt: "2026-12-01T00:00:00Z", deleteAfter: "2026-12-31T00:00:00Z" };
    assert.deepEqual(payloadProblems({ kind: "plugin_install", next, keptData: { choice: "restore", exists: true, ...base } }), []);
    assert.deepEqual(payloadProblems({ kind: "plugin_install", next, keptData: { choice: "clean", exists: true, ...base } }), []);
    assert.ok(payloadProblems({ kind: "plugin_install", next, keptData: { choice: null, exists: true, ...base } }).some((p) => /restore it or delete it/.test(p)));
    assert.ok(payloadProblems({ kind: "plugin_install", next, keptData: { choice: "restore", exists: false } }).some((p) => /has been deleted/.test(p)));
    assert.match(textContent(payloadView({ kind: "plugin_install", next, keptData: { choice: "clean", exists: true, ...base } })), /is deleted and the plugin starts with an empty one/);
    // Issue #163: contacts deleted on request while it was uninstalled.
    const missed = textContent(payloadView({ kind: "plugin_install", next, keptData: { choice: "restore", exists: true, ...base, missedDeletions: { count: 2, dates: ["2026-12-05T10:00:00Z", "2026-12-03T09:00:00Z"] } } }));
    assert.match(missed, /2 contacts were deleted on request\. The plugin was not told.*restoring it brings that data back/);
    assert.match(missed, /Deleted on: 2026-12-05T10:00:00Z, 2026-12-03T09:00:00Z\./);
    assert.doesNotMatch(textContent(payloadView({ kind: "plugin_install", next, keptData: { choice: "restore", exists: true, ...base, missedDeletions: { count: 0, dates: [] } } })), /deleted on request/);
  });

  test("a catalog install or switch says where it comes from; a switch says plainly the workspace's own changes are lost (issue #343)", () => {
    const next = readExampleBundle("event-checkin");
    const install = textContent(payloadView({ kind: "plugin_install", next, catalog: { version: "1.1.0", replacesOwn: false, basedOn: null } }));
    assert.match(install, /From the opensignoff catalog: version 1\.1\.0/);
    assert.doesNotMatch(install, /is lost/);
    const sw = textContent(payloadView({ kind: "plugin_upgrade", installed: next, next, catalog: { version: "1.1.0", replacesOwn: true, basedOn: "1.0.0" } }));
    assert.match(sw, /replaces the workspace's own version of the plugin, based on catalog version 1\.0\.0\. .*any change made in this workspace is lost: the files below show every difference\. Its data is kept/);
    assert.doesNotMatch(textContent(payloadView({ kind: "plugin_install", next })), /catalog/);
  });

  test("the Plugins screen lists kept data for an Owner; a plugin's own page carries its permissions, log and uninstall (issue #270)", async () => {
    const asked: [string, boolean][] = [];
    const logs: string[] = [];
    const me = { id: "u1", email: "owner@example.test", name: "Owner", role: "owner", createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false };
    const client = {
      me: async () => me,
      listPlugins: async () => [{ name: "event-checkin", displayName: "Studio visitors", version: "1.0.0" }],
      listKeptData: async () => [{ name: "old-plugin", displayName: "Old", version: "2.0.0", uninstalledAt: "2026-12-01T00:00:00Z", deleteAfter: "2026-12-31T00:00:00Z", uninstalledBy: "u1" }],
      requestUninstall: async (plugin: string, deleteData: boolean) => (asked.push([plugin, deleteData]), { approvalId: "t1" }),
      deleteKeptData: async () => {},
      getPluginUi: async (name: string) => ({ name, displayName: name, version: "1", scopes: ["store.write", "gate.send"], ui: { pages: [] } }),
      getPluginLog: async (name: string) => (logs.push(name), [{ id: "l1", at: "2026-12-01T09:00:00.000Z", kind: "workflow.failed", message: "Step 1: action <b>x</b> failed.", data: null }]),
      getBusinessIdentity: async () => null,
      listKinds: async () => [],
      kernelContract: () => null,
    } as unknown as KernelClient;
    const shell = new Shell(client, () => {});
    const byId = (v: VNode, id: string) => findAll(v, (e) => e.attrs.id === id)[0];
    let view = await shell.render(parseHash("#/plugins"));
    assert.ok(byId(view, "kept-old-plugin"), "the kept data is listed");
    assert.equal(byId(view, "uninstall-event-checkin"), undefined, "uninstall is on the plugin's own page");
    // The tile opens the plugin's own page.
    assert.equal(byTag(byId(view, "plugin-event-checkin"), "a")[0].attrs.href, "#/plugins/event-checkin/");

    view = await shell.render(parseHash("#/plugins/event-checkin"));
    const about = byId(view, "plugin-about");
    assert.equal(about.tag, "details");
    assert.equal(about.attrs.open, undefined, "folded until opened");
    // The permissions with their consent text, one line for a write scope and its read.
    assert.match(textContent(byId(view, "plugin-permissions")), new RegExp(`Keep its own things in your store[\\s\\S]*Email your contacts`));
    assert.equal(byTag(byId(view, "plugin-permissions"), "li").length, 2);
    assert.deepEqual(logs, [], "the log loads only once the panel is open");
    about.on.toggle!(true);
    view = await shell.render(parseHash("#/plugins/event-checkin"));
    assert.deepEqual(logs, ["event-checkin"]);
    assert.match(textContent(byId(view, "plugin-log")), /workflow\.failed Step 1: action <b>x<\/b> failed\./);
    await byId(view, "uninstall-event-checkin").on.click!();
    view = await shell.render(parseHash("#/plugins/event-checkin"));
    await byId(view, "form-uninstall-event-checkin").on.submit!({ deleteData: true });
    assert.deepEqual(asked, [["event-checkin", true]]);
    view = await shell.render(parseHash("#/plugins/event-checkin"));
    assert.match(textContent(byId(view, "plugin-about")), /waiting in the approval inbox/);

    const staffClient = { ...client, me: async () => ({ ...me, role: "staff" }), listKeptData: async () => assert.fail("staff must not ask for kept data"), getPluginLog: async () => assert.fail("staff must not ask for the log") } as unknown as KernelClient;
    const staff = new Shell(staffClient, () => {});
    assert.equal(byId(await staff.render(parseHash("#/plugins")), "kept-old-plugin"), undefined);
    const sv = await staff.render(parseHash("#/plugins/event-checkin"));
    assert.equal(byId(sv, "plugin-about"), undefined, "the panel is an Owner's: the kernel gives the scopes and log to Owners only");
    assert.equal(byId(sv, "uninstall-event-checkin"), undefined);
  });

  // Issue #343: the Catalog lists the catalog's plugins with their state;
  // an Owner asks for an install or upgrade, which only waits for sign-off.
  test("the Catalog: each plugin's name, version, permissions and state; an Owner's request goes to the inbox", async () => {
    assert.equal(parseHash("#/catalog").kind, "catalog");
    const kernel = await createFakeKernel({ seed: false });
    const requested: string[] = [];
    const base = httpClient("http://kernel.test/api", kernel.fetch);
    const client: KernelClient = { ...base, requestFromCatalog: async (name, keptData) => (requested.push(name), base.requestFromCatalog(name, keptData)) };
    const shell = new Shell(client, () => {});
    let view = await shell.render(parseHash("#/catalog"));
    // Issue #454: Catalog is an entry of the menu's Plugins area, marked; the screen has no tabs.
    assert.equal(findAll(byId(view, "nav-area-plugins"), (e) => e.attrs["aria-current"] === "page").map((a) => a.attrs.href).join(), "#/catalog");
    assert.equal(findAll(view, (e) => (e.attrs.class ?? "").split(" ").includes("tabs")).length, 0);
    assert.deepEqual(byTag(byId(view, "crumbs"), "li").map(textContent), ["Plugins", "Catalog"]);
    assert.equal(byId(view, "catalog-list").tag, "ul");
    assert.match(textContent(byId(view, "catalog-greeter")), /Greeter.*greeter.*version 1\.1\.0/);
    assert.match(textContent(byId(view, "catalog-scopes-greeter")), /Keep its own things in your store.*Email your contacts \(with your approval\) \(each use waits for your sign-off\)/);
    assert.equal(findAll(view, (e) => e.attrs.id === "catalog-state-greeter").length, 0, "Install says it");
    assert.equal(textContent(byId(view, "catalog-request-greeter")), "Install");
    assert.equal(textContent(byId(view, "catalog-state-tidy")), "Update available");
    assert.equal(textContent(byId(view, "catalog-request-tidy")), "Update to 1.1.0");
    assert.equal(textContent(byId(view, "catalog-state-tally")), "Your own version");
    assert.match(textContent(byId(view, "catalog-detail-tally")), /based on catalog 1\.0\.0.*no longer follows the catalog.*replaces this workspace's own changes/);
    assert.equal(textContent(byId(view, "catalog-request-tally")), "Switch to the catalog version");
    // The request makes a ticket; the screen says it waits for sign-off.
    const home = (shell as unknown as { "#plugins"?: unknown }) && null;
    void home;
    const button = byId(view, "catalog-request-greeter");
    assert.ok(button.on?.click, "the button runs the request");
    await (button.on!.click as (e?: unknown) => Promise<void>)();
    assert.deepEqual(requested, ["greeter"]);
    view = await shell.render(parseHash("#/catalog"));
    assert.match(textContent(view), /The install of greeter waits for sign-off in the approval inbox/);
    // Issue #444: the waiting row links to its own ticket, not the inbox.
    const waitLink = byTag(byId(view, "catalog-greeter"), "a").find((a) => /Waiting for your approval/.test(textContent(a)));
    assert.equal(waitLink?.attrs.href, "#/approvals/t/appr_catalog_greeter");
    // Not an Owner: the list without any request button.
    const staffKernel = await createFakeKernel({ seed: false, role: "staff" });
    const sv = await new Shell(httpClient("http://kernel.test/api", staffKernel.fetch), () => {}).render(parseHash("#/catalog"));
    assert.equal(textContent(byId(sv, "catalog-state-tally")), "Your own version");
    assert.equal(findAll(sv, (e) => (e.attrs.id ?? "").startsWith("catalog-request-")).length, 0);
    // The menu links Installed to the catalog; the screen has no tabs.
    const installed = await shell.render(parseHash("#/plugins"));
    assert.deepEqual(findAll(byId(installed, "nav-area-plugins"), (e) => e.tag === "a").map((a) => a.attrs.href), ["#/plugins", "#/catalog"]);
    assert.equal(findAll(installed, (e) => (e.attrs.class ?? "").split(" ").includes("tabs")).length, 0);
  });

  // Issue #341: calls from outside on the plugin's own page.
  test("an Owner sees where outside systems call a plugin, makes a key shown once, revokes one, and turns calls without a key on", async () => {
    const me = { id: "u1", email: "owner@example.test", name: "Owner", role: "owner", createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false };
    const keys = [{ id: "0123456789abcdef", label: "Website", createdAt: "2026-12-01T09:00:00.000Z", createdBy: "u1", lastUsedAt: null as string | null }];
    let pub = { enabled: false, origins: [] as string[], updatedAt: null, updatedBy: null };
    const calls: unknown[] = [];
    const client = {
      me: async () => me,
      listPlugins: async () => [{ name: "hooks", displayName: "Hooks", version: "1.0.0" }],
      listKeptData: async () => [],
      getPluginUi: async (name: string) => ({ name, displayName: name, version: "1", scopes: ["inbound.receive"], ui: { pages: [] } }),
      getPluginLog: async () => [],
      getInbound: async () => ({ declared: { action: "hook", public: true }, endpoint: "https://example.com/_os/h/hooks", keys: [...keys], public: pub }),
      createInboundKey: async (plugin: string, label: string) => (calls.push(["create", plugin, label]), { key: { ...keys[0], id: "fedcba9876543210", label }, secret: "osk_fedcba9876543210_" + "S".repeat(43) }),
      revokeInboundKey: async (plugin: string, id: string) => (calls.push(["revoke", plugin, id]), keys.splice(0, 1), undefined),
      setInboundPublic: async (plugin: string, enabled: boolean, origins: string[]) => (calls.push(["public", plugin, enabled, origins]), (pub = { ...pub, enabled, origins }), pub),
      getBusinessIdentity: async () => null,
      listKinds: async () => [],
      kernelContract: () => null,
    } as unknown as KernelClient;
    const shell = new Shell(client, () => {});
    const byId = (v: VNode, id: string) => findAll(v, (e) => e.attrs.id === id)[0];
    let view = await shell.render(parseHash("#/plugins/hooks"));
    assert.equal(byId(view, "plugin-inbound"), undefined, "loaded only once the panel is open");
    byId(view, "plugin-about").on.toggle!(true);
    view = await shell.render(parseHash("#/plugins/hooks"));
    assert.equal(textContent(byId(view, "inbound-endpoint")), "https://example.com/_os/h/hooks");
    assert.match(textContent(byId(view, "inbound-keys")), /Website[\s\S]*never used/);
    // A new key is shown once, until the Owner says it is copied.
    await byId(view, "form-inbound-key-hooks").on.submit!({ label: " Booking tool " });
    view = await shell.render(parseHash("#/plugins/hooks"));
    assert.equal(textContent(byId(view, "inbound-new-key")), "osk_fedcba9876543210_" + "S".repeat(43));
    await byId(view, "inbound-key-done").on.click!();
    view = await shell.render(parseHash("#/plugins/hooks"));
    assert.equal(byId(view, "inbound-new-key"), undefined, "never shown again");
    // Revoke asks to confirm first.
    await byId(view, "inbound-revoke-0123456789abcdef").on.click!();
    view = await shell.render(parseHash("#/plugins/hooks"));
    await byId(view, "inbound-revoke-now-0123456789abcdef").on.click!();
    view = await shell.render(parseHash("#/plugins/hooks"));
    assert.match(textContent(byId(view, "inbound-status")), /revoked/);
    // Calls without a key, from the websites listed one per line.
    assert.match(textContent(byId(view, "form-inbound-public-hooks")), /anyone visiting them can/);
    await byId(view, "form-inbound-public-hooks").on.submit!({ enabled: true, origins: "https://www.example.com\r\n\r\n https://shop.example.com " });
    view = await shell.render(parseHash("#/plugins/hooks"));
    assert.match(textContent(byId(view, "inbound-status")), /allowed from 2 websites/);
    assert.deepEqual(calls, [
      ["create", "hooks", "Booking tool"],
      ["revoke", "hooks", "0123456789abcdef"],
      ["public", "hooks", true, ["https://www.example.com", "https://shop.example.com"]],
    ]);
  });

  // Issue #352: an Owner connects the keys a plugin declares, a plain one or
  // an OAuth 2.0 client of three parts, from the plugin's About panel.
  test("an Owner connects a plugin's keys: a secret, or an OAuth 2.0 client's id, secret and refresh token", async () => {
    const me = { id: "u1", email: "owner@example.test", name: "Owner", role: "owner", createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false };
    const creds = [
      { name: "google", description: "A Google OAuth client.", hosts: ["www.googleapis.com"], sentAs: "authorization: Bearer <credential google>", kind: "oauth2", fields: ["clientId", "clientSecret", "refreshToken"], oauth2: { tokenUrl: "https://oauth2.googleapis.com/token" }, connected: false },
      { name: "partner", description: "Partner key.", hosts: ["api.example.com"], sentAs: "authorization: Bearer <credential partner>", kind: "secret", fields: ["secret"], connected: true, updatedAt: "2026-12-01T09:00:00.000Z" },
      // A kind the shell has no labels for yet: each field by its own name.
      { name: "store", description: "Some key.", hosts: ["store.example.com"], sentAs: "authorization: <credential store>", kind: "other-kind", fields: ["tenantId", "zoneCode"], connected: false },
      // Issue #353: an access key the core signs with.
      { name: "bucket", description: "Bucket key.", hosts: ["*.r2.cloudflarestorage.com"], sentAs: "authorization: AWS4-HMAC-SHA256 <credential bucket>", kind: "s3-sigv4", fields: ["accessKeyId", "secretAccessKey", "region", "service"], connected: false },
      // Issue #376: a key sent to many regions folds its websites.
      { name: "many", description: "Many regions.", hosts: ["r0.s3.example.com", "r1.s3.example.com", "r2.s3.example.com", "r3.s3.example.com"], sentAs: "authorization: <credential many>", kind: "secret", fields: ["secret"], connected: false },
    ];
    const calls: unknown[] = [];
    const client = {
      me: async () => me,
      listPlugins: async () => [{ name: "drive", displayName: "Drive", version: "1.0.0" }],
      listKeptData: async () => [],
      getPluginUi: async (name: string) => ({ name, displayName: name, version: "1", scopes: ["backup.destination"], ui: { pages: [] } }),
      getPluginLog: async () => [],
      getCredentials: async () => creds,
      connectCredential: async (plugin: string, credential: string, value: unknown) => (calls.push([plugin, credential, value]), undefined),
      getBusinessIdentity: async () => null,
      listKinds: async () => [],
      kernelContract: () => null,
    } as unknown as KernelClient;
    const shell = new Shell(client, () => {});
    const byId = (v: VNode, id: string) => findAll(v, (e) => e.attrs.id === id)[0];
    let view = await shell.render(parseHash("#/plugins/drive"));
    assert.ok(byId(view, "plugin-keys"), "a key is something to set up, so it is not folded");
    assert.match(textContent(byId(view, "form-key-drive-google")), /an OAuth 2\.0 client[\s\S]*https:\/\/oauth2\.googleapis\.com\/token/);
    assert.equal(textContent(byId(view, "key-state-google")), "not connected");
    assert.ok(byId(view, "f-key-google-refreshToken"));
    assert.equal(byId(view, "f-key-google-secret"), undefined);
    assert.equal(byId(view, "f-key-google-clientSecret").attrs.type, "password");
    assert.match(textContent(byId(view, "form-key-drive-store")), /tenantId[\s\S]*zoneCode/);
    assert.ok(byId(view, "f-key-store-zoneCode"));
    // An s3-sigv4 key: the key id and region as text, the region filled in
    // with auto, the secret as a password, the service hidden as s3.
    assert.match(textContent(byId(view, "form-key-drive-bucket")), /Access key id[\s\S]*Secret access key[\s\S]*Region/);
    assert.equal(byId(view, "f-key-bucket-accessKeyId").attrs.type, "text");
    assert.equal(byId(view, "f-key-bucket-secretAccessKey").attrs.type, "password");
    assert.equal(byId(view, "f-key-bucket-secretAccessKey").attrs.value, undefined);
    assert.deepEqual([byId(view, "f-key-bucket-region").attrs.type, byId(view, "f-key-bucket-region").attrs.value], ["text", "auto"]);
    assert.deepEqual([byId(view, "f-key-bucket-service").attrs.type, byId(view, "f-key-bucket-service").attrs.value], ["hidden", "s3"]);
    assert.doesNotMatch(textContent(byId(view, "form-key-drive-bucket")), /Service/);
    assert.match(textContent(byId(view, "key-state-partner")), /^connected/);
    const manyForm = byId(view, "form-key-drive-many");
    assert.match(textContent(byTag(manyForm, "summary")[0]), /^example\.com, 4 addresses$/);
    assert.deepEqual(byTag(byTag(manyForm, "details")[0], "code").slice(1).map(textContent), ["r0.s3.example.com", "r1.s3.example.com", "r2.s3.example.com", "r3.s3.example.com"]);
    assert.doesNotMatch(textContent(byId(view, "form-key-drive-partner")), /addresses/, "one website stays a plain line");
    await byId(view, "form-key-drive-google").on.submit!({ clientId: "id-1", clientSecret: "s-1", refreshToken: "r-1" });
    view = await shell.render(parseHash("#/plugins/drive"));
    assert.match(textContent(byId(view, "keys-status")), /google is connected/);
    await byId(view, "form-key-drive-partner").on.submit!({ secret: "k-1" });
    await byId(view, "form-key-drive-bucket").on.submit!({ accessKeyId: "AKID1", secretAccessKey: "s3-secret", region: "auto", service: "s3" });
    assert.deepEqual(calls, [
      ["drive", "google", { clientId: "id-1", clientSecret: "s-1", refreshToken: "r-1" }],
      ["drive", "partner", { secret: "k-1" }],
      ["drive", "bucket", { accessKeyId: "AKID1", secretAccessKey: "s3-secret", region: "auto", service: "s3" }],
    ]);
  });

  // Issue #270: an app-store grid of plugin tiles.
  test("a plugin that reads one website of the business's own: an Owner types it on the plugin's page, and it is shown again", async () => {
    const me = { id: "u1", email: "owner@example.test", name: "Owner", role: "owner", createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false };
    let address: string | null = null;
    const calls: unknown[] = [];
    const client = {
      me: async () => me,
      listPlugins: async () => [{ name: "reader", displayName: "Reader", version: "1.0.0" }],
      listKeptData: async () => [],
      getPluginUi: async (name: string) => ({ name, displayName: "Reader", version: "1", scopes: ["http.read"], ui: { pages: [] } }),
      getPluginLog: async () => [],
      getCredentials: async () => [{ name: "_website", description: "Your blog's feed", hosts: [], sentAs: "", kind: "website", fields: ["address"], example: "https://example.com/feed.xml", address, connected: address !== null }],
      connectCredential: async (plugin: string, name: string, value: { address: string }) => (calls.push([plugin, name, value]), void (address = value.address)),
      getBusinessIdentity: async () => null,
      listKinds: async () => [],
      kernelContract: () => null,
    } as unknown as KernelClient;
    const shell = new Shell(client, () => {});
    const byId = (v: VNode, id: string) => findAll(v, (e) => e.attrs.id === id)[0];
    let view = await shell.render(parseHash("#/plugins/reader"));
    assert.equal(textContent(byId(view, "plugin-state")), "Needs your website");
    assert.match(textContent(byId(view, "plugin-website")), /The website it reads.*Written by the plugin: which websiteYour blog's feed.*lets this plugin read this website\./);
    assert.equal(byId(view, "plugin-keys"), undefined);
    await byId(view, "form-website").on.submit!({ address: "https://example.com/feed.xml" });
    assert.deepEqual(calls, [["reader", "_website", { address: "https://example.com/feed.xml" }]]);
    view = await shell.render(parseHash("#/plugins/reader"));
    assert.equal(textContent(byId(view, "plugin-state")), "Working");
    assert.equal(byId(view, "f-website").attrs.value, "https://example.com/feed.xml");
  });

  test("the Plugins grid: a plugin's icon, a tile of initials without one, name, version and badges", async () => {
    const kernel = await createFakeKernel();
    kernel.installInline({ ...withIconBundle("iconic", "Iconic tool"), "icon.svg": ICON_SVG }, {});
    const client = httpClient("http://kernel.test/api", kernel.fetch);
    const view = await new Shell(client, () => {}).render(parseHash("#/plugins"));
    const grid = byId(view, "plugin-grid");
    assert.equal(grid.tag, "ul");
    // With icon.svg: an <img> from the kernel's icon address, never inline SVG.
    const iconic = byId(view, "plugin-iconic");
    const [img] = byTag(iconic, "img");
    assert.equal(img.attrs.src, "/api/plugins/iconic/icon?v=1.0.0");
    assert.equal(img.attrs.class, "plugin-icon tile");
    assert.equal(findAll(view, (e) => e.tag === "svg").length, 0);
    assert.match(textContent(iconic), /^Iconic tool$/);
    const res = await kernel.fetch(new Request(`http://kernel.test${img.attrs.src}`));
    assert.equal(res.headers.get("content-type"), "image/svg+xml");
    assert.equal(await res.text(), ICON_SVG);
    // Without: initials on a tone picked from its id.
    const plain = byId(view, "plugin-event-checkin");
    assert.equal(byTag(plain, "img").length, 0);
    const tile = findAll(plain, (e) => /\bplugin-icon\b/.test(e.attrs.class ?? ""))[0];
    assert.equal(tile.attrs.class, `plugin-icon tile initials tone-${toneOf("event-checkin")}`);
    assert.equal(textContent(tile), initials(JSON.parse(readExampleBundle("event-checkin")["manifest.json"]).displayName, "event-checkin"));
    // Badges.
    const tiles = pluginTile({ name: "x-plug", displayName: "X", version: "2.0.0", updateWaiting: true, failing: true });
    assert.match(textContent(tiles), /Update waiting[\s\S]*Failing/);
    assert.equal(byId(tiles, "update-waiting-x-plug").attrs.class, "badge state-pending");
    assert.equal(byId(tiles, "failing-x-plug").attrs.class, "badge state-rejected");
    assert.equal(findAll(pluginTile({ name: "ok", displayName: "Ok", version: "1.0.0" }), (e) => e.tag === "span" && /badge/.test(e.attrs.class ?? "")).length, 0);
    // Only the kernel's own icon addresses become an image.
    for (const icon of ["data:image/svg+xml;base64,PHN2Zy8+", "https://example.com/i.svg", "/api/files/1"]) assert.equal(byTag(pluginIcon({ name: "p", displayName: "P", icon }, "tile"), "img").length, 0, icon);
  });

  test("initials: the first letters of two words, or two of one, never hidden characters", () => {
    assert.equal(initials("Event check-in", "event-checkin"), "EC");
    assert.equal(initials("Notes", "notes"), "NO");
    assert.equal(initials("‮​", "my-plugin"), "MP");
    assert.equal(initials("élan vital", "x"), "ÉV");
    assert.ok(toneOf("a") >= 0 && toneOf("a") < ICON_TONES && toneOf("a") === toneOf("a"));
  });

  test("the grid is three across at phone width and tiles are at least 128 px wider", () => {
    const css = readFileSync(join(root, "src/styles/shell.css"), "utf8");
    assert.match(css, /\.plugin-icon\.tile \{ width: 128px; height: 128px;/);
    assert.match(css, /\.plugin-grid \{[^}]*grid-template-columns: repeat\(auto-fill, minmax\(160px, 1fr\)\)/);
    const phone = /@media \(max-width: 600px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    assert.match(phone, /\.plugin-grid \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
    // Each tone is drawn from the theme's values.
    for (let i = 0; i < ICON_TONES; i++) assert.match(css, new RegExp(`\\.plugin-icon\\.tone-${i} \\{ background: var\\(--[a-z-]+\\); color: var\\(--[a-z-]+\\); \\}`));
  });

  test("the install and upgrade cards show the icon with the name under it", () => {
    const next = { ...withIconBundle("iconic", "Iconic tool"), "icon.svg": ICON_SVG };
    const card = payloadView({ kind: "plugin_install", next } as never, "plugin", "appr-1");
    const fig = byId(card, "bundle-icon");
    assert.equal(fig.tag, "figure");
    const [img] = byTag(fig, "img");
    assert.equal(img.attrs.src, "/api/approvals/appr-1/icon");
    // The name is the figure's caption, under the icon.
    const kids = fig.children.filter((c): c is VElement => c.kind === "el");
    assert.deepEqual(kids.slice(0, 2).map((k) => k.tag), ["img", "figcaption"]);
    assert.equal(textContent(kids[1]), "Iconic tool");
    // Without an icon: the initials tile, and the name still under it.
    const plainFig = byId(payloadView({ kind: "plugin_install", next: withIconBundle("iconic", "Iconic tool") } as never, "plugin", "appr-1"), "bundle-icon");
    assert.equal(byTag(plainFig, "img").length, 0);
    assert.match(textContent(plainFig), /^ITIconic toolNo icon/);
    // An upgrade that changes it says so, and a PNG is not shown as base64.
    const installed = withIconBundle("iconic", "Iconic tool");
    const up = (files: Record<string, string>) => payloadView({ kind: "plugin_upgrade", installed, next: { ...files, "manifest.json": files["manifest.json"].replace('"1.0.0"', '"1.1.0"') } } as never, "plugin", "appr-2");
    const changed = up({ ...installed, "icon.svg": ICON_SVG });
    assert.equal(byTag(byId(changed, "bundle-icon"), "img")[0].attrs.src, "/api/approvals/appr-2/icon");
    assert.equal(textContent(byId(changed, "bundle-icon-change")), "A new icon");
    const png = `iVBORw0KGgo${"A".repeat(40)}`;
    assert.doesNotMatch(textContent(up({ ...installed, "icon.png": png })), new RegExp(png));
  });
});

// Issue #154: the sidebar and Home.
describe("sidebar and Home (issue #154)", () => {
  const stat = (home: boolean) => ({ type: "StatCard", id: "booked", label: "<i>Booked</i> today", source: "booked", field: "n", ...(home ? { home: true } : {}) });
  const uiOf = (pages: unknown[]) => ({ contractVersion: "0.7", pages });
  const pluginUis: Record<string, unknown> = {
    "event-checkin": uiOf([
      { id: "offers", title: "<b>Offers</b>", components: [stat(true)] },
      { id: "desk", title: "Front desk", components: [stat(false)] },
    ]),
    // Not valid: shown nowhere, and it must not stop the others.
    broken: { pages: "no" },
  };
  const failed = { approvalId: "a2", state: "approved", scope: "gate.send", plugin: { name: "event-checkin", displayName: "Studio", version: "1" }, payload: exampleEmailPayload(), failure: { reason: "The partner said no." } };
  // Issue #331: listApprovals answers summaries, as the kernel does, and
  // approvalCounts counts what it lists as waiting.
  const clientFor = (role: string, over: Record<string, unknown> = {}) => {
    const c = clientOf(role, over) as unknown as Record<string, (f?: unknown) => Promise<unknown>>;
    const list = c.listApprovals;
    return {
      ...c,
      listApprovals: async (f: unknown) => ((await list(f)) as Record<string, unknown>[]).map((a) => asSummary(a)),
      listApprovalPage: async (f: unknown) => ({ approvals: ((await list(f)) as Record<string, unknown>[]).map((a) => asSummary(a)), next: null }),
      approvalCounts: c.approvalCounts ?? (async () => ({ counts: { pending: ((await list({ state: "pending" })) as unknown[]).length }, pendingByKind: {} })),
    } as unknown as KernelClient;
  };
  const clientOf = (role: string, over: Record<string, unknown> = {}) =>
    ({
      me: async () => ({ id: "u1", email: "o@example.test", name: "Pat", role, createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false }),
      listPlugins: async () => [
        { name: "event-checkin", displayName: "<u>Studio</u>", version: "1.0.0" },
        { name: "broken", displayName: "Broken", version: "1.0.0" },
      ],
      getPluginUi: async (name: string) => ({ name, displayName: name, version: "1", ui: pluginUis[name] }),
      getBusinessIdentity: async () => null,
      listKinds: async () => [{ name: "event-checkin.session", title: "Session", plural: "<b>Sessions</b>", owner: "event-checkin", fields: [] }],
      runAction: async () => ({ n: 7 }),
      listApprovals: async (f: { state?: string }) => (f.state === "pending" ? [{ approvalId: "a1" }] : f.state === "approved" ? [failed, { approvalId: "a3", state: "approved", plugin: failed.plugin, payload: failed.payload }] : []),
      getSendingLimits: async () => ({ settings: { sendRecipients: 2000, dailyMessages: 1000, pendingPerPlugin: 50 }, sentToday: 3 }),
      ...over,
    }) as unknown as KernelClient;
  const links = (n: VNode) => findAll(n, (e) => e.tag === "a").map((a) => a.attrs.href);

  test("the sections: Home, Contacts, Media, Approvals, one entry per kind from the store, Plugins and Settings by role; kind text is text", async () => {
    const owner = await new Shell(clientFor("owner"), () => {}).render(parseHash("#/"));
    const bar = byId(owner, "sidebar");
    assert.deepEqual(links(bar).filter((l) => l !== "#/"), [
      "#/approvals", "#/contacts", "#/contacts/suppressed", "#/media", "#/store/event-checkin.session",
      "#/plugins", "#/catalog",
      "#/settings/business", "#/settings/sending", "#/settings/appearance", "#/team", "#/settings/signin", "#/tokens", "#/settings/backups",
      "#/profile",
    ]);
    assert.deepEqual(findAll(bar, (e) => e.attrs.class === "lab").map(textContent), ["Home", "Approvals", "Media"]);
    // Issue #454: Plugins and Settings are areas, their pages entries in them.
    assert.deepEqual(["plugins", "settings"].map((k) => textContent(byId(bar, `area-${k}`))), ["Plugins", "Settings"]);
    const ownerTeam = byId(await new Shell(clientFor("owner"), () => {}).render(parseHash("#/team")), "sidebar");
    assert.equal(findAll(byId(ownerTeam, "nav-area-settings"), (e) => e.attrs["aria-current"] === "page").map((a) => a.attrs.href).join(), "#/team");
    // The kind's name is text; its plugin is named only in the tooltip (issue #280).
    const kinds = byId(bar, "nav-kinds");
    assert.equal(textContent(byTag(kinds, "a")[0]), "<b>Sessions</b>");
    assert.doesNotMatch(textContent(kinds), /event-checkin/);
    assert.equal(byTag(kinds, "a")[0].attrs.title, "Kept by the plugin event-checkin");
    assert.equal(findAll(kinds, (e) => e.tag === "b").length, 0);
    // No kinds: no section for them.
    const none = byId(await new Shell(clientFor("owner", { listKinds: async () => [] }), () => {}).render(parseHash("#/")), "sidebar");
    assert.equal(findAll(none, (e) => e.attrs.id === "nav-kinds").length, 0);

    const marketer = byId(await new Shell(clientFor("marketer"), () => {}).render(parseHash("#/")), "sidebar");
    assert.ok(links(marketer).includes("#/settings/sending"));
    for (const href of ["#/team", "#/tokens", "#/settings/business", "#/settings/backups"]) assert.ok(!links(marketer).includes(href), href);
    assert.deepEqual(links(byId(marketer, "nav-area-settings")), ["#/settings/sending"]);
    const staff = byId(await new Shell(clientFor("staff"), () => {}).render(parseHash("#/")), "sidebar");
    assert.equal(findAll(staff, (e) => e.attrs.id === "nav-section-settings").length, 0, "no Settings for Staff");
    assert.deepEqual(links(byId(staff, "nav-area-plugins")), ["#/plugins", "#/catalog"]);
    assert.ok(links(staff).includes("#/approvals") && links(staff).includes("#/contacts") && links(staff).includes("#/plugins"));
  });

  // Issue #351.
  test("Settings, Backups: Owner only; the key is shown once and dropped when it comes after the Owner left; the state is shown plainly", async () => {
    const overview = (keySet: boolean) => ({
      key: { set: keySet, createdAt: keySet ? "2026-12-10T00:00:00Z" : null },
      schedule: { enabled: true, frequency: "weekly", day: 1, time: "03:00", timeZone: "UTC" },
      retention: { daily: 7, weekly: 4, monthly: 12, yearly: 3 },
      destination: { kind: "plugin", plugin: "drive-store", target: "<b>backups</b>", hosts: ["store.example.com"], state: "active", approvalId: "t1", approvedAt: "2026-12-10T00:00:00Z" },
      available: { r2: true, plugins: [{ name: "drive-store", displayName: "Drive store", version: "1.0.0", hosts: ["store.example.com"] }] },
      lastGood: { id: "bk-20261216T030000Z-abcdef", finishedAt: "2026-12-16T03:01:00Z", parts: 3, bytes: 3 * 1024 * 1024 },
      missedAt: "2026-12-15T03:00:00Z",
      selfCheck: { at: "2026-12-16T03:02:00Z", backupId: "bk-20261216T030000Z-abcdef", ok: true, message: "Read back all 3 parts." },
      runs: [],
      backups: [],
      changes: [{ at: "2026-12-10T00:00:00Z", by: "u1", what: "Created the backup key" }],
    });
    let keySet = false;
    const saved: Record<string, unknown>[] = [];
    const held: Array<() => void> = [];
    const client = clientFor("owner", {
      getBackups: async () => overview(keySet),
      setBackupSettings: async (input: Record<string, unknown>) => (saved.push(input), overview(keySet)),
      createBackupKey: () =>
        new Promise((ok) =>
          held.push(() => {
            keySet = true;
            ok({ key: "osbk1_secretkeymaterial" });
          }),
        ),
    });
    const shell = new Shell(client, () => {}, FORMAT);
    let page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(page, "backup-key")), /if the key is lost, every backup made with it can never be read or restored/);
    assert.match(textContent(byId(page, "backup-missed")), /did not run/);
    assert.match(textContent(byId(page, "backup-self-check")), /^Passed/);
    assert.match(textContent(byId(page, "backup-destination-now")), /<b>backups<\/b>/, "the folder name is text");
    // Include files: on by default, said plainly, and sent with the schedule.
    assert.ok("checked" in byId(page, "f-backup-files").attrs, "on by default");
    assert.match(textContent(byId(page, "backup-schedule")), /Every Monday at 03:00 \(UTC\).*Include filesImages and PDFs\. They take the most space\./);
    await byId(page, "form-backup-schedule").on.submit!({ enabled: true, includeFiles: false, frequency: "weekly", weekday: "2", monthday: "9", time: "03:00", timeZone: "UTC", keepDaily: "7", keepWeekly: "4", keepMonthly: "12", keepYearly: "3" });
    assert.equal(saved.at(-1)?.includeFiles, false);
    assert.equal(saved.at(-1)?.day, 2, "the day of the week, as it goes weekly");
    page = await shell.render(parseHash("#/settings/backups"));
    // The key comes back once and is shown on this visit.
    const made = byId(page, "form-backup-key").on.submit!({});
    held.pop()!();
    await made;
    page = await shell.render(parseHash("#/settings/backups"));
    assert.equal(textContent(byId(page, "backup-key-value")), "osbk1_secretkeymaterial");
    // Gone after leaving; and a key that arrives after the Owner left is never shown.
    await shell.render(parseHash("#/"));
    assert.ok(!JSON.stringify(await shell.render(parseHash("#/settings/backups"))).includes("osbk1_"));
    const late = byId(await shell.render(parseHash("#/settings/backups")), "form-backup-key").on.submit!({});
    await shell.render(parseHash("#/"));
    held.pop()!();
    await late;
    assert.ok(!JSON.stringify(await shell.render(parseHash("#/settings/backups"))).includes("osbk1_"));
    // Not for a Marketer.
    const m = await new Shell(clientFor("marketer", { getBackups: async () => assert.fail("not loaded") }), () => {}).render(parseHash("#/settings/backups"));
    assert.match(textContent(m), /Only an Owner can see and change backups/);
  });

  test("the backup destination card says where in plain words, with no binding name", () => {
    const own = textContent(payloadView({ kind: "backup_destination", destination: "r2", plugin: null, version: null, target: "main", hosts: [] } as never));
    assert.match(own, /This deploy's own backup storage/);
    assert.doesNotMatch(own, /BACKUP_BUCKET|R2 bucket/);
    const plugin = textContent(payloadView({ kind: "backup_destination", destination: "plugin", plugin: "drive-store", version: "1.0.0", target: "site-a", hosts: ["store.example.com"] } as never));
    assert.match(plugin, /Plugin drive-store, version 1\.0\.0/);
    assert.match(plugin, /store\.example\.com/);
  });

  test("Settings, Backups: a running run has Stop; a restore lists the people to invite; no binding names", async () => {
    const stopped: string[] = [];
    let running = true;
    const run = (over: Record<string, unknown>) => ({ id: "r1", kind: "backup", backupId: "bk-1", trigger: "manual", state: "running", stage: "d1", parts: 1, bytes: 10, selfCheck: false, report: null, error: null, startedAt: "2026-12-16T03:00:00Z", finishedAt: null, ...over });
    const client = clientFor("owner", {
      getBackups: async () => ({
        key: { set: true, createdAt: "2026-12-10T00:00:00Z" },
        schedule: { enabled: false, frequency: "daily", day: 0, time: "03:00", timeZone: "UTC" },
        retention: { daily: 7, weekly: 4, monthly: 12, yearly: 3 },
        destination: null,
        available: { r2: false, plugins: [] },
        lastGood: null,
        missedAt: null,
        selfCheck: null,
        runs: [
          running ? run({}) : run({ state: "failed", error: "an Owner stopped it." }),
          run({ id: "r0", kind: "restore", state: "done", report: { ok: true, recreate: ["x"], reinvite: [{ id: "u2", name: "Sam <i>", email: "sam@example.com", role: "staff" }], stopped: { approvals: 0, pages: 0, approvalIds: [], paths: [], capped: { approvals: true, pages: false, max: 2000 } } } }),
          run({ id: "r8", kind: "dryrun", state: "done", report: { ok: true, checks: [], staysStopped: { approvals: 1, pages: 0, approvalIds: ["a1"], paths: [], capped: { approvals: true, pages: true, max: 2000 } } } }),
          run({ id: "r9", kind: "restore", state: "failed", error: "an Owner stopped it.", safetyBackup: "bk-safe-1" }),
          run({ id: "r7", kind: "backup", state: "done", report: { ok: true, restore: null, restoreRefused: "the dry run <b>aged</b>" } }),
        ],
        backups: [],
        changes: [],
      }),
      stopBackupRun: async (id: string) => {
        stopped.push(id);
        running = false;
        return run({ state: "failed" });
      },
    });
    const shell = new Shell(client, () => {}, FORMAT);
    let page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(page, "backup-reinvite")), /Sam <i> \(sam@example\.com\), staff/);
    // Issue #433: the cap on what stays stopped is said, even with none found.
    const capped = findAll(page, (e) => e.attrs.class === "notice warn backup-stopped-capped").map(textContent);
    assert.deepEqual(capped.sort(), [
      "Only the newest 2,000 send approvals ended and pages taken down here after the backup were looked at, as there were more: older ones come back as the backup has them.",
      "Only the newest 2,000 send approvals ended here after the backup were looked at, as there were more: older ones come back as the backup has them.",
    ]);
    // Issue #400: a restore over that did not finish says how to undo it.
    assert.match(textContent(byId(page, "backup-run-undo-r9")), /may be partly emptied or replaced.*The safety backup bk-safe-1 holds it as it was: run a dry run of it, then Restore over this workspace with the same key/);
    // Issue #422: a safety backup whose restore did not start says why, as text.
    const refused = byId(page, "backup-run-refused-r7");
    assert.equal(textContent(refused), "The restore over this workspace did not start, and nothing was removed: the dry run <b>aged</b>. Run a dry run of the backup again, then restore it.");
    assert.equal(findAll(refused, (e) => e.tag === "b").length, 0, "the reason is text, never markup");
    assert.doesNotMatch(JSON.stringify(page), /BACKUP_BUCKET|R2 bucket/, "plain words, no binding names");
    assert.match(textContent(page), /Nothing can keep backups yet\. Install a backup plugin from the Catalog/);
    await byId(page, "form-backup-stop-r1").on.submit!({});
    assert.deepEqual(stopped, ["r1"]);
    page = await shell.render(parseHash("#/settings/backups"));
    assert.equal(findAll(page, (e) => e.attrs.id === "form-backup-stop-r1").length, 0, "no Stop once it ended");
  });

  test("Settings, Backups: the vault keys taken over are listed by check, and Remove shows the kernel's warning before it removes (issue #425)", async () => {
    const calls: unknown[][] = [];
    let taken = [{ check: "aabbccdd".repeat(4), addedAt: "2026-12-15T00:00:00Z", opens: true }, { check: "11223344".repeat(4), addedAt: "2026-12-16T00:00:00Z", opens: false }];
    const client = clientFor("owner", {
      getBackups: async () => ({
        key: { set: true, createdAt: "2026-12-10T00:00:00Z", canSign: false },
        schedule: { enabled: false, frequency: "daily", day: 0, time: "03:00", timeZone: "UTC" },
        retention: { daily: 7, weekly: 4, monthly: 12, yearly: 3 },
        destination: null,
        next: null,
        available: { r2: true, plugins: [] },
        lastGood: null,
        missedAt: null,
        selfCheck: null,
        runs: [],
        backups: [],
        changes: [],
        vaultKeys: { own: "ffffffff".repeat(4), taken, max: 20 },
      }),
      removeVaultKey: async (check: string, confirm: boolean) => {
        calls.push([check, confirm]);
        if (!confirm) throw new KernelApiError(409, "backup.confirm", "Removing this key cannot be undone. People who asked not to be contacted may get email again.");
        taken = taken.filter((t) => t.check !== check);
        return { removed: check };
      },
    });
    const shell = new Shell(client, () => {}, FORMAT);
    let page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(page, "backup-key-cannot-sign")), /Replace the backup key\. Backups cannot be signed with this key/);
    const section = textContent(byId(page, "backup-vault-keys"));
    assert.match(section, /Vault keys taken over/);
    assert.match(section, /This deploy uses 2 of at most 20 keys, its own included; a restore that would need more is refused\. One more no longer opens \(VAULT_KEY was changed since\): not used and not counted/);
    assert.match(section, /aabbccdd, taken over/);
    assert.match(section, /11223344, taken over .*no longer opens/);
    assert.ok(!section.includes("aabbccdd".repeat(4)), "only the start of a check is shown");
    await byId(page, `remove-key-${"aabbccdd".repeat(4)}`).on.click!();
    page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(page, "backup-remove-key")), /Remove key aabbccdd\? Removing this key cannot be undone\. People who asked not to be contacted may get email again\./);
    assert.deepEqual(calls, [["aabbccdd".repeat(4), false]], "nothing removed yet");
    await byId(page, "remove-key-now").on.click!();
    page = await shell.render(parseHash("#/settings/backups"));
    assert.deepEqual(calls[1], ["aabbccdd".repeat(4), true]);
    assert.match(textContent(byId(page, "backup-status-vault-keys")), /Key aabbccdd was removed/);
    assert.doesNotMatch(textContent(byId(page, "backup-vault-keys")), /aabbccdd, taken over/);
    // With no key taken over the section is not shown.
    taken = [];
    assert.equal(findAll(await shell.render(parseHash("#/settings/backups")), (e) => e.attrs.id === "backup-vault-keys").length, 0);
  });

  test("Settings, Backups: the restore card has Dry run, Restore and Restore over this workspace, which asks first and names the safety backup (issue #400)", async () => {
    const calls: unknown[][] = [];
    const client = clientFor("owner", {
      getBackups: async () => ({
        key: { set: true, createdAt: "2026-12-10T00:00:00Z" },
        schedule: { enabled: false, frequency: "daily", day: 0, time: "03:00", timeZone: "UTC" },
        retention: { daily: 7, weekly: 4, monthly: 12, yearly: 3 },
        destination: { kind: "r2", plugin: null, target: "main", hosts: [], state: "active", approvalId: "a1", approvedAt: "2026-12-10T00:00:00Z" },
        next: null,
        available: { r2: true, plugins: [] },
        lastGood: null,
        missedAt: null,
        selfCheck: null,
        runs: [
          {
            id: "d1", kind: "dryrun", backupId: "bk-1", trigger: "manual", state: "done", stage: "done", parts: 0, bytes: 0, selfCheck: false, error: null, startedAt: "2026-12-16T03:00:00Z", finishedAt: "2026-12-16T03:01:00Z",
            report: { ok: true, canRestore: true, kind: "over", replaces: { contacts: 5 }, keeps: { doNotContact: 2, suppressions: 1 }, checks: [] },
          },
        ],
        backups: [],
        changes: [],
      }),
      listBackupsAtDestination: async () => [{ id: "bk-1" }],
      startBackupDryRun: async (...a: unknown[]) => (calls.push(["dryrun", ...a]), { runId: "d2" }),
      startRestore: async (...a: unknown[]) => {
        calls.push(["restore", ...a]);
        if (pendingFirst && a[3] !== true) throw new KernelApiError(409, "backup.restore_safety_first", "This backup cannot be restored yet: an earlier restore over this workspace did not finish. Restore its safety backup bk-old over this workspace first.");
        return { runId: "bk-safe", safetyBackupId: "bk-safe" };
      },
    });
    let pendingFirst = false;
    const shell = new Shell(client, () => {}, FORMAT);
    let page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(page), /Restore over this workspace only\. It replaces what is here now \(contacts 5\) and keeps the do-not-contact list and suppressions \(doNotContact 2, suppressions 1\)/);
    await byId(page, "form-backup-list").on.submit!({});
    page = await shell.render(parseHash("#/settings/backups"));
    assert.equal(findAll(page, (e) => e.attrs.id === "f-restore-go").length, 0, "no checkbox");
    assert.deepEqual(["backup-restore-dryrun", "backup-restore-empty", "backup-restore-over"].map((id) => textContent(byId(page, id))), ["Dry run", "Restore", "Restore over this workspace"]);
    await byId(page, "form-backup-restore").on.submit!({ backupId: "bk-1", key: "osbk1_k", action: "dryrun" });
    assert.deepEqual(calls, [["dryrun", "bk-1", "osbk1_k"]]);
    page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(page, "backup-restore")), /The dry run started/, "the answer is next to the card");
    // Restore over asks first, and starts nothing until confirmed.
    await byId(page, "form-backup-restore").on.submit!({ backupId: "bk-1", key: "osbk1_k", action: "over" });
    page = await shell.render(parseHash("#/settings/backups"));
    const confirm = textContent(byId(page, "backup-restore-confirm"));
    assert.match(confirm, /Restore bk-1 over this workspace\?/);
    assert.match(confirm, /First a safety backup of everything in this workspace now is made at this deploy's own backup storage, in the folder main, sealed with the key you typed, and checked/);
    assert.match(confirm, /do-not-contact list and suppressions here are kept/);
    assert.match(confirm, /withdrawals of consent and deletions on request made here after the backup are applied again/);
    assert.match(confirm, /The safety backup is kept for at least 30 days, whatever the retention settings say/);
    assert.equal(calls.length, 1);
    await byId(page, "form-backup-restore-over").on.submit!({});
    assert.deepEqual(calls[1], ["restore", "bk-1", "osbk1_k", true]);
    page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(page, "backup-status-restore")), /The safety backup bk-safe is being made\. Once it is made and checked, the restore over this workspace starts/);
    assert.equal(findAll(page, (e) => e.attrs.id === "backup-restore-confirm").length, 0);
    // Restore into an empty workspace: no confirmation step, no `over`.
    await byId(page, "form-backup-restore").on.submit!({ backupId: "bk-1", key: "osbk1_k", action: "restore" });
    assert.deepEqual(calls[2], ["restore", "bk-1", "osbk1_k", false]);
    // Refused until an unfinished restore's safety backup is restored: the
    // refusal offers Restore anyway, saying what may be lost, and only the
    // confirmation sends `anyway`.
    pendingFirst = true;
    page = await shell.render(parseHash("#/settings/backups"));
    await byId(page, "form-backup-restore").on.submit!({ backupId: "bk-1", key: "osbk1_k", action: "over" });
    page = await shell.render(parseHash("#/settings/backups"));
    await byId(page, "form-backup-restore-over").on.submit!({});
    assert.deepEqual(calls[3], ["restore", "bk-1", "osbk1_k", true]);
    page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(page, "backup-status-restore")), /Restore its safety backup bk-old over this workspace first/);
    const anyway = textContent(byId(page, "backup-restore-anyway"));
    assert.match(anyway, /Restore bk-1 anyway\?/);
    assert.match(anyway, /Withdrawals of consent and deletions on request made since that earlier restore's backup may then be lost/);
    assert.match(anyway, /recorded under Changes/);
    assert.equal(calls.length, 4, "nothing more until confirmed");
    await byId(page, "form-backup-restore-anyway").on.submit!({});
    assert.deepEqual(calls[4], ["restore", "bk-1", "osbk1_k", true, true]);
    page = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(page, "backup-status-restore")), /Restoring anyway\. The safety backup bk-safe is being made first/);
    assert.equal(findAll(page, (e) => e.attrs.id === "backup-restore-anyway").length, 0);
  });

  test("an approvable kind's sender field offers the senders the user may use (issue #258)", async () => {
    const kind = { name: "event-checkin.mail", title: "Mail", plural: "Mails", owner: "event-checkin", approval: { sender: "from" }, fields: [{ name: "subject", title: "Subject", type: "text" }, { name: "from", title: "From", type: "text" }] };
    const senders = [
      { id: "default", channel: "email", address: "hello@example.com", name: null, replyTo: null, users: null, default: true, checked: "declared" },
      { id: "s1", channel: "email", address: "sara@example.com", name: "Sara", replyTo: null, users: ["u1"], default: false, checked: "declared" },
      // Limited to someone else: an Owner is answered it, but the form leaves it out.
      { id: "s2", channel: "email", address: "bob@example.com", name: null, replyTo: null, users: ["u9"], default: false, checked: "declared" },
    ];
    const view = await new Shell(clientFor("owner", { listKinds: async () => [kind], listSenders: async () => senders }), () => {}).render(parseHash("#/store/event-checkin.mail/new"));
    const select = findAll(view, (e) => e.attrs.id === "store-sender")[0];
    assert.equal(select.tag, "select");
    assert.equal(select.attrs.name, "f:from");
    assert.deepEqual(findAll(select, (e) => e.tag === "option").map((o) => [o.attrs.value, textContent(o)]), [["", "The default sender, hello@example.com"], ["sara@example.com", "Sara <sara@example.com>"]]);
  });

  test("a kind opens the generic store screen: its list, a new thing saved by its declared fields, changed and deleted", async () => {
    const kernel = await createFakeKernel({ seed: false });
    kernel.kinds.push({ name: "event-checkin.session", title: "Session", plural: "Sessions", owner: "event-checkin", fields: [{ name: "room", title: "Room", type: "text", required: true }, { name: "seats", title: "Seats", type: "number" }] });
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    assert.deepEqual(parseHash("#/store/event-checkin.session"), { kind: "store", thingKind: "event-checkin.session" });
    assert.equal(parseHash("#/store/not a kind").kind, "not-found");
    let view = await shell.render(parseHash("#/store/event-checkin.session"));
    // Issue #280: no plugin id in the page's text.
    assert.doesNotMatch(textContent(view), /event-checkin/);
    assert.match(textContent(view), /Nothing here yet\./);
    view = await shell.render(parseHash("#/store/event-checkin.session/new"));
    const names = findAll(byId(view, "store-form"), (e) => e.tag === "input" || e.tag === "textarea").map((e) => e.attrs.name);
    for (const n of ["name", "f:room", "f:seats"]) assert.ok(names.includes(n), n);
    await byId(view, "store-form").on.submit!({ name: "Morning workshop", "f:room": "Hall A", "f:seats": "30" });
    assert.equal(kernel.things.length, 1);
    assert.deepEqual([kernel.things[0].name, kernel.things[0].data.room], ["Morning workshop", "Hall A"]);
    view = await shell.render(parseHash("#/store/event-checkin.session"));
    assert.match(textContent(byId(view, "store-list")), /Morning workshop/);
    const id = kernel.things[0].id;
    view = await shell.render(parseHash(`#/store/event-checkin.session/${id}`));
    await byId(view, "store-form").on.submit!({ name: "Morning workshop", "f:room": "Hall B", "f:seats": "30" });
    assert.equal(kernel.things[0].data.room, "Hall B");
    view = await shell.render(parseHash(`#/store/event-checkin.session/${id}`));
    await byId(view, "store-delete").on.click!();
    assert.equal(kernel.things.length, 0);
  });

  test("a thing's screen: the kind's main View (detail.view) for the thing as saved in one sealed frame under its title, full width, the form behind Edit, with no core toggles (issues #248, #301)", async () => {
    const kernel = await createFakeKernel({ seed: false });
    kernel.kinds.push({ name: "event-checkin.invite", title: "Invite", plural: "Invites", owner: "event-checkin", detail: { view: "card" }, fields: [{ name: "subject", title: "Subject", type: "text", required: true }, { name: "body", title: "Body", type: "html", required: true }] });
    kernel.things.push({ id: "t-1", kind: "event-checkin.invite", owner: "core", name: "Spring", data: { subject: "Hi", body: "<p style='color:red'>Saved</p>" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    const frames = (n: VNode) => findAll(n, (e) => e.tag === "iframe");
    let view = await shell.render(parseHash("#/store/event-checkin.invite/t-1"));

    // One frame: the kind's View for this thing, sealed, right under the
    // title, before the fields, which fold behind Edit.
    assert.deepEqual(frames(view).map((f) => [f.attrs.src, f.attrs.class]), [["/api/store/event-checkin.invite/t-1/view", "preview-frame"]]);
    const [frame] = frames(view);
    assert.equal(frame.attrs.sandbox, "", "an empty sandbox: no scripts, no same origin");
    assert.equal(frame.attrs.srcdoc, undefined);
    const el = toDom(frame, new FakeDocument() as unknown as Document) as unknown as FakeElement;
    assert.equal(el.getAttribute("sandbox"), "");
    assert.equal(el.getAttribute("srcdoc"), null);
    assert.match(textContent(byId(view, "thing-view")), /Shown by the plugin Event check-in, as saved/);
    const form = byId(view, "store-form");
    const order = findAll(form, (e) => e.attrs.id === "thing-view" || e.attrs.id === "detail-edit" || e.tag === "h1").map((e) => e.attrs.id ?? e.tag);
    assert.deepEqual(order, ["h1", "thing-view", "detail-edit"], "title, then the view, then Edit");
    const edit = byId(view, "detail-edit");
    assert.equal(edit.tag, "details");
    assert.equal(edit.attrs.open, undefined, "the form starts folded behind Edit");
    assert.equal(textContent(findAll(edit, (e) => e.tag === "summary")[0]), "Edit");
    assert.deepEqual(findAll(edit, (e) => e.tag === "textarea" || e.tag === "input").map((e) => e.attrs.name), ["name", "f:subject", "f:body"], "every field is still in the form, so Save keeps it");

    // No core toggles, modes or sizes: one Save button, and the html field is
    // a text area as any other.
    assert.equal(findAll(view, (e) => e.attrs.id === "store-toggles" || e.attrs["aria-pressed"] !== undefined).length, 0);
    assert.deepEqual(findAll(byId(view, "store-form"), (e) => e.tag === "button").map(textContent), ["Save", "Delete"]);
    assert.deepEqual(findAll(view, (e) => e.tag === "textarea").map((a) => a.attrs.name), ["f:body"]);

    // Saving keeps what was typed; the frame then shows the saved thing.
    await byId(view, "store-form").on.submit!({ name: "Spring", "f:subject": "Hi there", "f:body": "<p>New</p>" });
    assert.equal(kernel.things[0].data.body, "<p>New</p>");
    view = await shell.render(parseHash("#/store/event-checkin.invite/t-1"));
    assert.equal(frames(view).length, 1);

    // A new thing: no frame until it is saved, and the form is the screen.
    const fresh = await shell.render(parseHash("#/store/event-checkin.invite/new"));
    assert.equal(frames(fresh).length, 0);
    assert.equal(findAll(fresh, (e) => e.attrs.id === "detail-edit" || e.attrs.id === "thing-view").length, 0);
    assert.deepEqual(findAll(fresh, (e) => e.tag === "textarea").map((a) => a.attrs.name), ["f:body"]);

    // Staff read it too.
    const staff = await createFakeKernel({ seed: false, role: "staff" });
    staff.kinds.push(...kernel.kinds);
    staff.things.push(...kernel.things);
    const read = await new Shell(httpClient("http://kernel.test/api", staff.fetch), () => {}, FORMAT).render(parseHash("#/store/event-checkin.invite/t-1"));
    assert.equal(frames(read).length, 1);

    // The screen lifts the page's width cap; the frame fills the width and
    // is as tall as the window under the header.
    const css = readFileSync(join(root, "src/styles/shell.css"), "utf8");
    assert.match(css, /^\.content:has\(\.thing-preview\) \{ max-width: none; \}/m);
    assert.match(css, /^\.preview-frame \{ display: block; width: 100%; height: calc\(100vh - 140px\); min-height: 420px;/m);
    assert.doesNotMatch(css, /store-toggles|preview-frame\.portrait/);
  });

  test("a kind with only an html field shows no preview: the core renders no html (issue #248)", async () => {
    const kernel = await createFakeKernel({ seed: false });
    kernel.kinds.push({ name: "letters.letter", title: "Letter", plural: "Letters", owner: "letters", fields: [{ name: "body", title: "Body", type: "html", required: true }] });
    kernel.things.push({ id: "l-1", kind: "letters.letter", owner: "core", name: "Spring", data: { body: "<p>Hello</p>" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    const view = await new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT).render(parseHash("#/store/letters.letter/l-1"));
    assert.equal(findAll(view, (e) => e.tag === "iframe").length, 0);
    assert.equal(findAll(view, (e) => e.attrs.id === "thing-preview" || e.attrs.id === "store-toggles").length, 0);
    assert.deepEqual(findAll(view, (e) => e.tag === "textarea").map((a) => textContent(a)), ["<p>Hello</p>"]);
  });

  test("a thing's preview frame comes only from its kernel path; html fields and drafts have none (issue #248)", () => {
    assert.equal(previewFrame("/api/store/event-checkin.invite/t-1/view", "t", "c").attrs.sandbox, "");
    for (const bad of ["/api/store/event-checkin.invite/t-1/html/body", "/api/drafts/event-checkin.invite/body", "/api/store/x/t-1/view", "/api/store/event-checkin.invite/t-1"]) assert.throws(() => previewFrame(bad, "t", "c"), /only show/, bad);
  });

  // Issue #245: menu sections and list declarations.
  async function marketing(role: "owner" | "marketer" | "staff" = "owner") {
    const kernel = await createFakeKernel({ seed: false, role });
    for (const b of marketingBundles()) kernel.installInline(b.files, b.actions);
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    return { kernel, shell };
  }
  const sectionsOf = (bar: VNode) =>
    findAll(bar, (e) => /^nav-section-\d/.test(e.attrs.id ?? "")).map((s) => [textContent(findAll(s, (e) => (e.attrs.class ?? "").split(" ").includes("navlabel"))[0]), findAll(s, (e) => e.tag === "a").map((a) => [textContent(a), a.attrs.href])]);

  test("two plugins that both name Marketing show one Marketing section, entries by order; an undeclared kind stays under its plugin (issue #245)", async () => {
    const { shell } = await marketing();
    const bar = byId(await shell.render(parseHash("#/")), "sidebar");
    assert.deepEqual(sectionsOf(bar), [
      [
        "Marketing",
        [
          ["Campaigns", "#/store/campaigns.campaign"],
          ["Segments", "#/store/audiences.segment"],
          ["Templates", "#/store/audiences.template"],
        ],
      ],
    ]);
    // Each entry names its plugin in its tooltip only (issue #280).
    assert.equal(textContent(byId(bar, "nav-section-0")), "MarketingCampaignsSegmentsTemplates");
    assert.deepEqual(byTag(byId(bar, "nav-section-0"), "a").map((a) => a.attrs.title).slice(0, 2), ["From the plugin campaigns", "From the plugin audiences"]);
    // Notes declares no menu: under "From your plugins".
    assert.deepEqual(links(byId(bar, "nav-kinds")), ["#/store/campaigns.note"]);
    // The section sits after the kernel's Approvals and before Plugins.
    const order = links(bar);
    assert.ok(order.indexOf("#/approvals") < order.indexOf("#/store/campaigns.campaign") && order.indexOf("#/store/audiences.template") < order.indexOf("#/plugins"), order.join());
    // Issue #287: no plugin page is in the menu; every page is a tab on the
    // plugin's own screen, the settings page too.
    assert.ok(!links(bar).some((l) => l?.startsWith("#/plugins/audiences")), links(bar).join());
    const own = await shell.render(parseHash("#/plugins/audiences"));
    const tabs = findAll(own, (e) => e.attrs["aria-label"] === "Plugin pages")[0];
    assert.deepEqual(links(tabs), ["#/plugins/audiences/overview", "#/plugins/audiences/setup"]);
  });

  test("the install card shows each page warning, one notice and id apiece (issue #287)", () => {
    const [, audiences] = marketingBundles();
    const ui = JSON.parse(audiences.files["ui.json"]);
    ui.pages[0].components.push({ type: "DataTable", id: "rows", source: "countSegments", columns: [{ field: "n", label: "N" }] });
    const files = { ...audiences.files, "ui.json": JSON.stringify(ui), "worker.ts": "export default { actions: { async countSegments(_i: {}, ctx: any) { return ctx.env.STORE.list('audiences.segment'); }, async connect() { return {}; } } };" };
    const card = bundleView(null, files);
    const notes = findAll(card, (e) => /^warning-ui\.page-reads-kind/.test(e.attrs.id ?? ""));
    assert.deepEqual(notes.map((n) => n.attrs.id), ["warning-ui.page-reads-kind", "warning-ui.page-reads-kind-2", "warning-ui.page-reads-kind-3"]);
    assert.match(textContent(notes[0]), /^Warning: The StatCard "segments" on the page "overview" shows the kind "segment" through countSegments\./);
  });

  test("a settings: true page is an entry of the Settings area, named for the plugin, for Owners and Marketers only (issue #287, #454)", async () => {
    const { kernel, shell } = await marketing();
    const page = await shell.render(parseHash("#/settings/plugin/audiences/setup"));
    const area = byId(page, "nav-area-settings");
    assert.deepEqual(links(area), ["#/settings/business", "#/settings/sending", "#/settings/appearance", "#/team", "#/settings/signin", "#/tokens", "#/settings/backups", "#/settings/plugin/audiences/setup"]);
    // The plugin's pages sit apart, under a Plugins label, each with its
    // plugin's icon and named as the plugin's: a plugin cannot pass for the
    // app's own page.
    // An entry's text is its label; a plugin's icon tile (its initials) is beside it.
    const label = (li: VElement) => textContent(findAll(li, (e) => e.attrs.class === "lab")[0] ?? li);
    // The plugins' pages are a list of their own, named for the group.
    const group = findAll(area, (e) => e.attrs.role === "group")[0];
    assert.equal(group.tag, "ul");
    assert.equal(group.attrs["aria-label"], "Plugin settings");
    assert.deepEqual(links(group), ["#/settings/plugin/audiences/setup"]);
    const groupLabel = (li: VElement) => textContent(findAll(li, (e) => e.attrs.class === "navlabel")[0]);
    assert.deepEqual(byTag(area, "li").map((li) => (li.attrs.class === "group" ? `[${groupLabel(li)}]` : label(li))), ["Business", "Sending limits", "Appearance", "Team", "Sign-in", "AI apps", "Backups", "[Plugin settings]", "Audiences"]);
    const mine = findAll(area, (e) => e.attrs["aria-current"] === "page")[0];
    assert.match(textContent(mine), /Audiences$/);
    assert.equal(mine.attrs.title, "From the plugin Audiences (audiences)");
    assert.equal(findAll(mine, (e) => (e.attrs.class ?? "").includes("plugin-icon")).length, 1);
    assert.equal(findAll(area, (e) => e.tag === "a" && e.attrs.href === "#/team" && (e.attrs.title ?? null) !== null).length, 0, "the app's own entries name no plugin");
    // The page itself: its title, whose it is, and its components.
    const shown = byId(page, "plugin-settings");
    assert.equal(textContent(byTag(shown, "h1")[0]), "Connection");
    assert.equal(textContent(byId(shown, "plugin-settings-from")), "From the plugin Audiences (audiences)");
    assert.match(textContent(shown), /Segments synced/);
    // Its Form works from Settings: the action runs as the person who pressed it.
    const before = kernel.requests.length;
    await byId(page, "form-connect").on.submit!({ account: "main" });
    assert.deepEqual(kernel.requests.slice(before).filter((r) => r.startsWith("POST")), ["POST /api/plugins/audiences/actions/connect"]);
    // The menu marks it under Settings, not a plugin section; the breadcrumb says Settings.
    assert.equal(findAll(byId(page, "sidebar"), (e) => e.attrs["aria-current"] === "page").length, 1);
    assert.deepEqual(byTag(byId(page, "crumbs"), "li").map(textContent), ["Settings", "Audiences"]);
    // On another settings page the entry is there too; a page without settings: true is not.
    assert.ok(links(byId(await shell.render(parseHash("#/settings/business")), "nav-area-settings")).includes("#/settings/plugin/audiences/setup"));
    assert.equal(findAll(await shell.render(parseHash("#/settings/plugin/audiences/overview")), (e) => e.attrs.id === "plugin-settings").length, 0);
    // A Marketer sees it after Sending limits.
    const { shell: m } = await marketing("marketer");
    assert.deepEqual(links(byId(await m.render(parseHash("#/settings/sending")), "nav-area-settings")), ["#/settings/sending", "#/settings/plugin/audiences/setup"]);
    // Staff have no Settings: no entry, and the address says so.
    const { shell: s } = await marketing("staff");
    const staff = await s.render(parseHash("#/settings/plugin/audiences/setup"));
    assert.equal(findAll(staff, (e) => e.attrs.id === "plugin-settings" || e.attrs.id === "nav-section-settings").length, 0);
    assert.match(textContent(staff), /Settings are for Owners and Marketers\./);
  });

  test("entries sort by order, then by name; sections by label; labels are text (issue #245)", () => {
    const k = (name: string, plural: string, section?: string, order?: number) => ({ name, title: plural, plural, owner: name.split(".")[0], fields: [], ...(section ? { menu: { section, ...(order !== undefined ? { order } : {}) } } : {}) });
    const sections = menuSections({
      kinds: [k("b.z", "Zeta", "Sales"), k("a.y", "Alpha", "Sales"), k("a.x", "Beta", "Sales", 5), k("c.u", "Board", "Sales", 1), k("c.w", "Ads", "Ads <b>x</b>"), k("c.v", "Loose")],
    });
    assert.deepEqual(
      sections.map((s) => [s.label, s.entries.map((e) => e.label)]),
      [
        ["Ads <b>x</b>", ["Ads"]],
        ["Sales", ["Board", "Beta", "Alpha", "Zeta"]],
      ],
    );
  });

  test("a kind under another is a tab on its list, not an entry of the menu", async () => {
    const k = (name: string, plural: string, menu: Record<string, unknown>) => ({ name, title: plural, plural, owner: name.split(".")[0], fields: [], menu: { section: "Marketing", ...menu } });
    const kinds = [k("mail.template", "Templates", { order: 1 }), k("mail.footer", "Email footers", { order: 2, under: "template" }), k("other.note", "Notes", { under: "template" })];
    // Only within one plugin: the other one's keeps its own entry.
    assert.deepEqual(menuSections({ kinds }).map((s) => s.entries.map((e) => e.label)), [["Templates", "Notes"]]);
    const { kernel, shell } = await marketing();
    kernel.kinds.push(...(kinds.slice(0, 2) as never[]));
    const page = await shell.render(parseHash("#/store/mail.footer"));
    const tabs = findAll(byId(page, "store-kinds"), (e) => e.tag === "a");
    assert.deepEqual(tabs.map((t) => [textContent(t), t.attrs.href, t.attrs["aria-current"] ?? null]), [["Templates", "#/store/mail.template", null], ["Email footers", "#/store/mail.footer", "page"]]);
    const menu = findAll(byId(page, "sidebar"), (e) => e.tag === "a" && e.attrs["aria-current"] === "page");
    assert.deepEqual(menu.map((e) => e.attrs.href), ["#/store/mail.template"]);
  });

  test("the Components page shows the kit in use, read only, and Backups keeps its own place in the breadcrumb", async () => {
    const { shell } = await marketing();
    const page = await shell.render(parseHash("#/settings/appearance/components"));
    const frames = findAll(byId(page, "components"), (e) => e.tag === "iframe");
    assert.deepEqual(frames.map((f) => [f.attrs.src, f.attrs.sandbox]), [["/api/kit/sample", ""]]);
    assert.equal(findAll(byId(page, "components"), (e) => ["form", "input", "button"].includes(e.tag)).length, 0);
    const crumbs = (v: VNode) => textContent(findAll(v, (e) => (e.attrs.class ?? "").split(" ").includes("crumbs"))[0]);
    assert.match(crumbs(page), /Appearance.*Components/);
    assert.doesNotMatch(crumbs(await shell.render(parseHash("#/settings/backups"))), /Components/);
  });

  test("labels that differ only in case are one section, shown as the first spelled it (issue #248)", () => {
    const k = (name: string, plural: string, section: string) => ({ name, title: plural, plural, owner: name.split(".")[0], fields: [], menu: { section } });
    const sections = menuSections({ kinds: [k("a.x", "Templates", "Marketing"), k("b.y", "Segments", "marketing"), k("c.w", "Reports", "MARKETING"), k("c.z", "Deals", "Sales")] });
    assert.deepEqual(
      sections.map((s) => [s.label, s.entries.map((e) => e.label)]),
      [
        ["Marketing", ["Reports", "Segments", "Templates"]],
        ["Sales", ["Deals"]],
      ],
    );
  });

  test("a kind's list shows its columns and status tabs, and a row's Send calls the plugin's action with the id and shows what it returned (issue #245)", async () => {
    const { kernel, shell } = await marketing();
    const add = (id: string, name: string, subject: string, audience: string, status?: string) =>
      kernel.things.push({ id, kind: "campaigns.campaign", owner: "core", name, data: { subject, audience, ...(status ? { status } : {}) }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    add("c-1", "Spring", "Hello spring", "Locals", "draft");
    add("c-2", "Winter", "Hello winter", "Regulars", "sent");
    add("c-3", "Autumn", "Hello autumn", "Everyone", "draft");
    const page = () => shell.render(parseHash("#/store/campaigns.campaign"));
    let view = await page();
    const head = findAll(byId(view, "store-list"), (e) => e.tag === "th").map(textContent);
    assert.deepEqual(head, ["Name", "Subject", "Audience", "Status", "Made by", "Changed", "Actions"]);
    assert.deepEqual(findAll(byId(view, "row-c-2"), (e) => e.tag === "td").slice(0, 4).map(textContent), ["Winter", "Hello winter", "Regulars", "sent"]);
    // Tabs: All, then each value present, in the field's option order.
    const tabs = (n: VNode) => findAll(byId(n, "store-status"), (e) => e.tag === "button").map((b) => [textContent(b), b.attrs["aria-pressed"]]);
    assert.deepEqual(tabs(view), [["All", "true"], ["draft", "false"], ["sent", "false"]]);
    const rows = (n: VNode) => findAll(byId(n, "store-list"), (e) => e.tag === "tr" && /^row-/.test(e.attrs.id ?? "")).map((r) => r.attrs.id);
    assert.equal(rows(view).length, 3);
    await byId(view, "status-0").on.click!();
    view = await page();
    assert.deepEqual(tabs(view), [["All", "false"], ["draft", "true"], ["sent", "false"]]);
    assert.deepEqual(rows(view).sort(), ["row-c-1", "row-c-3"]);
    await byId(view, "status-all").on.click!();
    view = await page();
    assert.equal(rows(view).length, 3);

    // Send on a row: the action gets { id } and the row shows its answer.
    const before = kernel.requests.length;
    await byId(view, "act-sendCampaign-c-2").on.click!();
    assert.ok(kernel.requests.slice(before).some((r) => /POST \/api\/plugins\/campaigns\/actions\/sendCampaign/.test(r)), kernel.requests.slice(before).join());
    view = await page();
    assert.equal(textContent(byId(view, "result-c-2")), "Asked for approval. It waits in Approvals.");
    assert.equal(findAll(view, (e) => /^result-/.test(e.attrs.id ?? "")).length, 1);

    // An action that fails shows its error on the row.
    kernel.installInline(marketingBundles()[0].files, { sendCampaign: () => { throw new Error("no audience"); } });
    await byId(view, "act-sendCampaign-c-1").on.click!();
    view = await page();
    assert.match(textContent(byId(view, "result-c-1")), /no audience/);
    assert.equal(byId(view, "result-c-1").attrs.role, "alert");

    // A kind with no list shows only the name, maker and date.
    const segments = await shell.render(parseHash("#/store/campaigns.note"));
    assert.equal(findAll(segments, (e) => e.attrs.id === "store-status").length, 0);
  });

  test("a row's button shows only to roles that may run the action (issue #245)", async () => {
    const { kernel, shell } = await marketing("staff");
    kernel.things.push({ id: "c-1", kind: "campaigns.campaign", owner: "core", name: "Spring", data: { subject: "Hi", status: "draft" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    const view = await shell.render(parseHash("#/store/campaigns.campaign"));
    assert.equal(findAll(view, (e) => /^act-/.test(e.attrs.id ?? "")).length, 0);
    assert.ok(!findAll(byId(view, "store-list"), (e) => e.tag === "th").map(textContent).includes("Actions"));
  });

  test("the install card lists each kind's menu section and list, and the pages under Settings (issues #245, #287)", () => {
    const [campaigns, audiences] = marketingBundles();
    const card = textContent(bundleView(null, campaigns.files));
    assert.match(card, /In the menu under Marketing \(order 1\)/);
    assert.match(card, /Its list shows the fields subject, audience/);
    assert.match(card, /a tab for each value of status/);
    assert.match(card, /button that runs its action sendCampaign with the row's id/);
    // Issue #287: no page goes in the menu; a settings page is named.
    assert.match(textContent(bundleView(null, audiences.files)), /Its pages under SettingsEach is an entry of the menu's Settings area, under Plugin settings and named for this plugin\. Only Owners and Marketers see Settings\.Connection \(setup\)/);
    assert.doesNotMatch(textContent(bundleView(null, campaigns.files)), /Its pages under Settings/);
  });

  test("the sidebar still shows the fixed sections when plugins cannot be read, and marks the open page", async () => {
    const bar = byId(await new Shell(clientFor("owner", { listPlugins: async () => assert.fail("down") }), () => {}).render(parseHash("#/contacts")), "sidebar");
    assert.ok(links(bar).includes("#/contacts"));
    assert.equal(findAll(bar, (e) => e.attrs["aria-current"] === "page").map((a) => a.attrs.href).join(), "#/contacts");
  });

  test("Home: kernel cards, then the plugin's card with the plugin's icon in its corner", async () => {
    const home = await new Shell(clientFor("owner"), () => {}, FORMAT).render(parseHash("#/"));
    assert.equal(textContent(byId(home, "home-waiting")), "Waiting for a decision1Open the approval inbox");
    assert.match(textContent(byId(home, "home-sends")), /Messages sent today3 of 1,000/);
    assert.match(textContent(byId(home, "home-failures")), /Approved, but failed1.*The partner said no\./);
    const card = byId(home, "home-card-event-checkin-booked");
    // Issue #280: the plugin's icon, named for screen readers and in a tooltip.
    const mark = findAll(card, (e) => e.attrs.class === "card-plugin")[0];
    assert.equal(mark.attrs.role, "img");
    assert.equal(mark.attrs["aria-label"], "From <u>Studio</u>");
    assert.equal(mark.attrs.title, "From <u>Studio</u>");
    assert.equal(findAll(card, (e) => e.tag === "u").length, 0);
    assert.match(textContent(card), /<i>Booked<\/i> today7/);
    assert.equal(findAll(card, (e) => e.tag === "i").length, 0);
    assert.equal(findAll(home, (e) => /^home-card-/.test(e.attrs.id ?? "")).length, 1, "only the card marked home, only from a valid ui.json");
    // The installed plugins moved to #/plugins.
    assert.equal(parseHash("#/plugins").kind, "plugins");
  });

  // Issue #467: a Home card may sit in ui.json's components list; the
  // plugin's own screen shows none of the list.
  test("Home shows a card from the components list; the plugin's screen does not show the list", async () => {
    const listed = { contractVersion: "0.7", pages: [], components: [stat(true)] };
    const home = await new Shell(clientFor("owner", { getPluginUi: async (name: string) => ({ name, displayName: name, version: "1", ui: name === "event-checkin" ? listed : pluginUis[name] }) }), () => {}, FORMAT).render(parseHash("#/"));
    assert.match(textContent(byId(home, "home-card-event-checkin-booked")), /<i>Booked<\/i> today7/);
    const screen = await new PluginView({ client: {} as never, plugin: { name: "event-checkin", displayName: "Studio", version: "1", ui: listed }, onChange() {}, format: FORMAT }).render(undefined, { role: "staff" });
    assert.doesNotMatch(textContent(screen), /Booked/);
    assert.match(textContent(screen), /This plugin has nothing to set up\./);
  });

  test("a card whose result has a note shows it under the figure, as text with hidden characters shown (issue #433)", async () => {
    const note = "Counts the first 400 <b>campaigns</b>;\nthere are more.";
    const home = await new Shell(clientFor("owner", { runAction: async () => ({ n: 400, note }) }), () => {}, FORMAT).render(parseHash("#/"));
    const card = byId(home, "home-card-event-checkin-booked");
    assert.match(textContent(card), /<i>Booked<\/i> today400Counts the first 400 <b>campaigns<\/b>;<U\+000A>there are more\.$/);
    assert.equal(findAll(card, (e) => e.tag === "b").length, 0);
    assert.equal(findAll(card, (e) => e.attrs.class === "muted stat-note").length, 1);
    // No note, an empty one or one that is not text: nothing under the figure.
    for (const result of [{ n: 1 }, { n: 1, note: " " }, { n: 1, note: 5 }]) {
      const plain = byId(await new Shell(clientFor("owner", { runAction: async () => result }), () => {}, FORMAT).render(parseHash("#/")), "home-card-event-checkin-booked");
      assert.equal(findAll(plain, (e) => e.attrs.class === "muted stat-note").length, 0, JSON.stringify(result));
    }
    // A long note is cut.
    const long = byId(await new Shell(clientFor("owner", { runAction: async () => ({ n: 1, note: "x".repeat(500) }) }), () => {}, FORMAT).render(parseHash("#/")), "home-card-event-checkin-booked");
    assert.equal(textContent(findAll(long, (e) => e.attrs.class === "muted stat-note")[0]).length, 200);
    // Cut by characters: an emoji is never split in two.
    const emoji = byId(await new Shell(clientFor("owner", { runAction: async () => ({ n: 1, note: "\u{1F600}".repeat(300) }) }), () => {}, FORMAT).render(parseHash("#/")), "home-card-event-checkin-booked");
    const cut = textContent(findAll(emoji, (e) => e.attrs.class === "muted stat-note")[0]);
    assert.equal(Array.from(cut).length, 200);
    assert.doesNotMatch(cut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "no lone surrogate");
  });

  test("a card that fails shows its error and the other cards still show", async () => {
    const home = await new Shell(clientFor("staff", { runAction: async () => assert.fail("no data"), getSendingLimits: async () => assert.fail("no limits") }), () => {}, FORMAT).render(parseHash("#/"));
    assert.match(textContent(byId(home, "home-sends")), /Could not load the sending limits/);
    assert.match(textContent(byId(home, "home-card-event-checkin-booked")), /Could not load this card/);
    assert.match(textContent(byId(home, "home-waiting")), /1/);
  });

  test("a plugin card that does not answer in time shows the error box and the rest of Home still shows", async () => {
    const view = new HomeView({ client: clientFor("owner", { runAction: () => new Promise(() => {}) }), cardTimeoutMs: 20 });
    const me = { id: "u1", role: "owner" } as never;
    const card = { plugin: "event-checkin", pluginName: "Studio", def: { type: "StatCard", id: "booked", label: "Booked", source: "booked", field: "n", home: true } } as never;
    const home = await view.render(me, [card]);
    assert.match(textContent(byId(home, "home-card-event-checkin-booked")), /Could not load this card.*did not answer/);
    assert.match(textContent(byId(home, "home-waiting")), /1/);
  });

  test("the layout works at phone width: the menu is off screen up to 800px and slides in when opened (issue #210)", () => {
    const css = readFileSync(join(root, "src/styles/shell.css"), "utf8");
    assert.match(css, /\.side \{[^}]*width: 248px[^}]*position: sticky/, "a column beside the page");
    const phone = css.slice(css.indexOf("@media (max-width: 800px)"));
    assert.match(phone, /\.side \{ display: none; position: fixed;/);
    assert.match(phone, /\.menu-open \.side \{ display: flex; \}/);
    assert.match(phone, /\.mbar \{ display: flex;/);
    // Issue #221: an empty state keeps its room on a phone, where other cards get less.
    assert.match(phone, /\.card \{ padding: 16px; \}[^}]*\.card\.empty \{ padding: calc\(var\(--pad\) \* 2\); \}/);
    assert.match(css, /\.table-card \{ overflow-x: auto;/, "a wide table scrolls in its own frame");
    // Issue #221: a cell wraps between words, so a name, an address or a
    // number stays whole and the table scrolls. Only a word longer than the
    // cap of about 32 characters is broken; a badge never wraps, so its cell
    // has no cap.
    const cells = /^\.table-card th, \.table-card td \{([^}]*)\}/m.exec(css)?.[1] ?? "";
    assert.match(cells, /max-width: calc\(32ch \+ 2 \* var\(--pad\)\); overflow-wrap: break-word;/, "a cell is capped and breaks only a word longer than the cap");
    assert.doesNotMatch(cells, /anywhere|break-all/, "a cell does not break inside a word that fits");
    assert.match(css, /^\.table-card td:has\(\.badge\) \{ max-width: none; \}/m, "a cell with a badge is as wide as the badge");
    // A confirm step that opens in a cell keeps room for its sentence when
    // the other columns hold whole words.
    assert.match(css, /^\.table-card \.confirm \{ min-width: 16rem; \}/m, "a confirm step in a cell is not a column as narrow as its longest word");
    assert.match(css, /^time \{ white-space: nowrap; \}/m, "a date stays on one line");
    // A page heading may carry typed text, such as a contact's name from a
    // public form (issue #218): a word longer than the line breaks.
    assert.match(css, /^h1 \{[^}]*overflow-wrap: anywhere/m, "a long word in a page heading does not widen the page");
    // Issue #221: a sentence may repeat typed text, such as what was searched
    // for on the People tab. A word longer than its line breaks; one that
    // fits stays whole.
    assert.match(css, /^body \{[^}]*overflow-wrap: break-word; \}/m, "a long word in a sentence does not widen the page");
    // Issue #221: a name in the People list is a link that reads as the
    // name, as in the design: the ink colour and the row heading's weight,
    // underlined when pointed at and on keyboard focus.
    assert.match(css, /^\.table-card tbody td:first-child \{ font-weight: 500; \}/m);
    assert.match(css, /^\.table-card tbody th > a \{ color: var\(--fg\); text-decoration: none; \}/m);
    assert.match(css, /^\.table-card tbody th > a:hover, \.table-card tbody th > a:focus-visible \{ text-decoration: underline; \}/m);
    // The search box with "Add a contact" beside it: the button goes under
    // the box when the two do not fit in one line, as on a phone.
    assert.match(css, /^\.searchbar \{ display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px;/m);
    assert.match(css, /^\.searchbar > form \{ flex: 0 1 420px; margin: 0; \}/m);
    // System fonts and the shell's own icon files only.
    assert.doesNotMatch(css, /@import|@font-face|https?:|data:/);
  });

  test("the menu shows how many approvals wait, and no number when that cannot be read (issue #210)", async () => {
    const page = await renderSettled(new Shell(clientFor("owner"), () => {}), "#/plugins");
    const item = findAll(byId(page, "sidebar"), (e) => e.attrs.href === "#/approvals")[0];
    assert.equal(textContent(item), "Approvals1");
    const down = await renderSettled(new Shell(clientFor("owner", { listApprovals: async () => assert.fail("down") }), () => {}), "#/plugins");
    assert.equal(textContent(findAll(byId(down, "sidebar"), (e) => e.attrs.href === "#/approvals")[0]), "Approvals");
    assert.match(textContent(byId(down, "sidebar")), /^opensignoff/, "no business name: the wordmark alone");
  });

  test("the top bar: a menu button with aria-expanded and aria-controls, the breadcrumb, search, a closed dimmed area (issues #210, #280)", async () => {
    const page = await new Shell(clientFor("owner"), () => {}).render(parseHash("#/contacts"));
    const button = byId(page, "menu-button");
    assert.equal(button.tag, "button");
    assert.equal(button.attrs["aria-expanded"], "false");
    assert.equal(button.attrs["aria-controls"], "sidebar");
    assert.equal(button.attrs["aria-label"], "Open the menu");
    const scrim = byId(page, "menu-scrim");
    assert.equal(scrim.tag, "button");
    assert.equal(scrim.attrs.hidden, "");
    assert.equal(scrim.attrs["aria-label"], "Close the menu");
    const bar = findAll(page, (e) => e.tag === "header" && e.attrs.class === "mbar")[0];
    assert.match(textContent(bar), /^ContactsSearchCtrl K/);
    assert.equal(findAll(byId(bar, "crumbs"), (e) => e.attrs["aria-current"] === "page").map(textContent).join(), "Contacts");
    const search = byId(bar, "search-button");
    assert.equal(search.attrs["aria-haspopup"], "dialog");
    assert.equal(search.attrs["aria-keyshortcuts"], "Control+K");
    assert.equal(byTag(search, "kbd").length, 1);
    assert.ok(links(bar).includes("#/approvals"));
    // Icons are empty spans the stylesheet paints; there is no svg in the tree.
    assert.equal(findAll(page, (e) => e.tag === "svg").length, 0);
    assert.ok(findAll(page, (e) => e.tag === "span" && /^ic ic-/.test(e.attrs.class ?? "")).every((e) => e.attrs["aria-hidden"] === "true" && e.children.length === 0));
  });

  test("Home lists what waits by the kernel's own headline; every table gets a frame that scrolls (issue #210)", async () => {
    const pending = { approvalId: "a1", state: "pending", createdAt: "2026-12-02T10:00:00Z", scope: "gate.send", plugin: failed.plugin, payload: failed.payload };
    const home = await new Shell(clientFor("owner", { listApprovals: async (f: { state?: string }) => (f.state === "pending" ? [pending, { approvalId: "bad" }] : []) }), () => {}, FORMAT).render(parseHash("#/"));
    assert.equal(textContent(byId(home, "home-waiting")), "Waiting for a decision2Open the approval inbox");
    const rows = findAll(byId(home, "home-waiting-list"), (e) => e.tag === "a");
    assert.ok(rows.length >= 1 && rows.every((a) => /^#\/approvals\/t\/(a1|bad)$/.test(a.attrs.href ?? "")), "a row leads to its own ticket (issue #444)");
    assert.match(textContent(rows[0]), /^Promo reminder "Our spring promo ends soon": marketing email to 1 contact, which the plugin may send once approved, requested by plugin event-checkinRequested /);
    assert.equal(findAll(byId(home, "home-waiting-list"), (e) => e.tag === "button" || e.tag === "form").length, 0, "nothing is decided on Home");
    const table = h("table", { class: "table", id: "t" }, h("tbody", {}, h("tr", {}, h("td", {}, "x"))));
    const framed = frameTables(h("section", {}, h("h1", {}, "T"), table));
    const card = findAll(framed, (e) => e.attrs.class === "table-card");
    assert.equal(card.length, 1);
    assert.equal((card[0].children[0] as { attrs: Record<string, string> }).attrs.id, "t");
  });

});

describe("formatting", () => {
  test("date-only values keep their day in every time zone", () => {
    assert.equal(formatValue("2026-12-02", "date", { locale: "en-US", timeZone: "America/Vancouver" }), "Dec 2, 2026");
    assert.equal(formatValue({ kind: "untrusted_text", text: "<b>x</b>", source: "form" }), "<b>x</b>");
    assert.equal(formatValue(1234.5, "currency", { locale: "en-US" }), "1,234.50");
  });
});

describe("shell plumbing", () => {
  test("hash routes", () => {
    assert.deepEqual(parseHash(""), { kind: "home" });
    assert.deepEqual(parseHash("#/plugins/event-checkin/history"), { kind: "plugin", plugin: "event-checkin", page: "history" });
    assert.deepEqual(parseHash("#/plugins/event-checkin/"), { kind: "plugin", plugin: "event-checkin", page: undefined });
    assert.deepEqual(parseHash("#/approvals/all"), { kind: "approvals", filter: "all" });
    assert.deepEqual(parseHash("#/approvals/t/appr_1-x"), { kind: "approval", id: "appr_1-x" });
    assert.equal(parseHash("#/approvals/t/").kind, "not-found");
    assert.equal(parseHash("#/approvals/t/a/b").kind, "not-found");
    assert.equal(parseHash("#/approvals/t/..%2F").kind, "not-found");
    assert.equal(parseHash("#/plugins/..%2F/x").kind, "not-found");
    assert.equal(parseHash("#/plugins/event-checkin/%E0").kind, "not-found");
    for (const kind of ["team", "tokens", "sign-in", "setup", "invite"]) assert.deepEqual(parseHash(`#/${kind}`), { kind });
    // The screens of removed features are gone.
    for (const gone of ["pages", "segments", "campaigns", "automations", "library"]) assert.equal(parseHash(`#/${gone}`).kind, "not-found", gone);
    assert.deepEqual(parseHash("#/settings/business"), { kind: "business" });
    assert.deepEqual(parseHash("#/settings/sending"), { kind: "sending" });
    // An invite code never travels in the URL.
    assert.equal(parseHash("#/invite/abc").kind, "not-found");
  });

  test("signed out, every page shows the sign-in form; signing in renders the page asked for (issue #29)", async () => {
    const kernel = await createFakeKernel({ signedIn: false });
    const client = httpClient("http://kernel.test/api", kernel.fetch);
    const navigated: string[] = [];
    const shell = new Shell(client, () => {}, FORMAT, { navigate: (h) => void navigated.push(h) });
    for (const hash of ["#/", "#/approvals", "#/plugins/event-checkin", "#/team", "#/tokens"]) {
      const page = await shell.render(parseHash(hash));
      assert.ok(findAll(page, (e) => e.attrs.id === "form-sign-in").length === 1, hash);
      assert.doesNotMatch(textContent(page), /Ana Example|Holiday campaign|Signed in as/, hash);
    }
    // The DOM applier builds the sign-in form with text nodes only and its
    // submit reaches the kernel.
    const doc = new FakeDocument();
    const dom = toDom(await shell.render(parseHash("#/approvals")), doc as unknown as Document) as unknown as FakeElement;
    const form = dom.find((e) => e.getAttribute("id") === "form-sign-in")!;
    form.find((e) => e.name === "email")!.value = FAKE_OWNER.email;
    form.find((e) => e.name === "password")!.value = FAKE_OWNER.password;
    await form.dispatch("submit", { submitter: null });
    assert.equal(doc.htmlWrites, 0);
    const page = await openAll(shell, "#/approvals");
    assert.match(textContent(byId(page, "session")), /Signed in as Owner/);
    assert.match(textContent(page), /Holiday campaign/);
    // Sign out goes to the sign-in route and the inbox is gone.
    await byId(page, "sign-out").on.click!();
    assert.deepEqual(navigated, ["#/sign-in"]);
    assert.ok(findAll(await shell.render(parseHash("#/approvals")), (e) => e.attrs.id === "form-sign-in").length === 1);
  });

  test("a one-time code that arrives after the person left the page or signed out is dropped (issue #33)", async () => {
    const { client } = await setup();
    // Holds each createMcpToken and inviteUser answer until released.
    const held: Array<() => void> = [];
    const slow = Object.create(client) as KernelClient;
    slow.createMcpToken = (u, l) => new Promise((ok, no) => held.push(() => client.createMcpToken(u, l).then(ok, no)));
    slow.inviteUser = (i) => new Promise((ok, no) => held.push(() => client.inviteUser(i).then(ok, no)));
    const shell = new Shell(slow, () => {}, FORMAT);

    // Token: left the page while the request was running.
    let page = await shell.render(parseHash("#/tokens"));
    const sent = byId(page, "form-new-token").on.submit!({ userId: "user_owner", label: "Late" });
    await shell.render(parseHash("#/"));
    held.pop()!();
    await sent;
    assert.ok(!JSON.stringify(await shell.render(parseHash("#/tokens"))).includes("osmcp_"), "token dropped after leaving the page");

    // Token: the page stayed and nothing changed, so it is shown.
    page = await shell.render(parseHash("#/tokens"));
    const kept = byId(page, "form-new-token").on.submit!({ userId: "user_owner", label: "On time" });
    held.pop()!();
    await kept;
    assert.match(textContent(byId(await shell.render(parseHash("#/tokens")), "new-token")), /^osmcp_/);

    // Invite: signed out while the request was running.
    page = await shell.render(parseHash("#/team"));
    const invited = byId(page, "form-invite-user").on.submit!({ name: "Late Lee", email: "lee@example.test", role: "staff" });
    await byId(await shell.render(parseHash("#/team")), "sign-out").on.click!();
    held.pop()!();
    await invited;
    assert.ok(!JSON.stringify(await shell.render(parseHash("#/team"))).includes("invite-code"), "invite dropped after sign-out");
  });

  test("a signed-in person who opens sign-in, setup or invite is sent to the plugin list (issue #33)", async () => {
    const kernel = await createFakeKernel();
    const navigated: string[] = [];
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT, { navigate: (h) => void navigated.push(h) });
    for (const hash of ["#/sign-in", "#/setup", "#/invite"]) {
      const page = await shell.render(parseHash(hash));
      assert.equal(navigated.at(-1), "#/", hash);
      assert.ok(findAll(page, (e) => e.tag === "form" && /^form-(sign-in|setup|accept-invite)$/.test(e.attrs.id ?? "")).length === 0, `${hash} shows no account form`);
      assert.match(textContent(byId(page, "session")), /Signed in as Owner/, hash);
      assert.match(textContent(page), /Plugins/, hash);
    }
    // Signed out, the forms are still there.
    const out = await createFakeKernel({ signedIn: false });
    const shell2 = new Shell(httpClient("http://kernel.test/api", out.fetch), () => {}, FORMAT);
    assert.ok(findAll(await shell2.render(parseHash("#/setup")), (e) => e.attrs.id === "form-setup").length === 1);
  });

  test("the setup token field is not offered to a password manager (issue #33)", async () => {
    const out = await createFakeKernel({ signedIn: false });
    const shell = new Shell(httpClient("http://kernel.test/api", out.fetch), () => {}, FORMAT);
    assert.equal(byId(await shell.render(parseHash("#/setup")), "f-setup-token").attrs.autocomplete, "one-time-code");
  });

  test("the token page shows a new token once and the team page an invite code once (fixture, issue #29)", async () => {
    const { shell } = await setup();
    let page = await shell.render(parseHash("#/tokens"));
    await byId(page, "form-new-token").on.submit!({ userId: "user_owner", label: "Claude" });
    page = await shell.render(parseHash("#/tokens"));
    const token = textContent(byId(page, "new-token"));
    assert.match(token, /^osmcp_/);
    // Issue #221: a date in a table is one `time` element, which the
    // stylesheet keeps on a single line; a token never used has no date.
    const row = findAll(byId(page, "tokens"), (e) => e.tag === "li" && (e.attrs.id ?? "").startsWith("token-"))[0];
    assert.equal(byTag(row, "time").length, 1);
    assert.match(textContent(row), /never used/);
    await shell.render(parseHash("#/"));
    assert.ok(!JSON.stringify(await shell.render(parseHash("#/tokens"))).includes(token));

    page = await shell.render(parseHash("#/team"));
    await byId(page, "form-invite-user").on.submit!({ name: "Mo Marketer", email: "mo@example.test", role: "marketer" });
    page = await shell.render(parseHash("#/team"));
    const code = textContent(byId(page, "invite-code"));
    assert.match(textContent(page), /Mo Marketer.*Marketer.*Invited/);
    await byId(page, "hide-invite").on.click!();
    assert.ok(!JSON.stringify(await shell.render(parseHash("#/team"))).includes(code));
  });

  test("the approve switch: a checkbox on create, shown per token and changed with its button", async () => {
    const { shell } = await setup();
    let page = await shell.render(parseHash("#/tokens"));
    assert.ok(!byId(page, "f-new-token-mayApprove").attrs.checked, "off by default");
    assert.match(textContent(byId(page, "may-approve-note")), /cannot tell who answered/);
    await byId(page, "form-new-token").on.submit!({ userId: "user_owner", label: "Plain" });
    await byId(await shell.render(parseHash("#/tokens")), "form-new-token").on.submit!({ userId: "user_owner", label: "Trusted", mayApprove: true });
    page = await shell.render(parseHash("#/tokens"));
    const rows = findAll(byId(page, "tokens"), (e) => e.tag === "li" && (e.attrs.id ?? "").startsWith("token-"));
    assert.match(textContent(rows[0]), /Plain.*Daily work, and building plugins\..*Let it approve for me/);
    assert.match(textContent(rows[1]), /Trusted.*It may approve for you\..*Stop it approving/);
    const id = rows[0].attrs.id!.slice("token-".length);
    await byId(page, `build-switch-${id}`).on.click!();
    page = await shell.render(parseHash("#/tokens"));
    assert.match(textContent(byId(page, `token-${id}`)), /Daily work only\..*Allow building/);
    await byId(page, `approve-switch-${id}`).on.click!();
    page = await shell.render(parseHash("#/tokens"));
    assert.match(textContent(byId(page, `token-${id}`)), /It may approve for you\..*Stop it approving/);
  });

  // Issue #214.
  test("the token card copies the token and the address inside the click, says what happened, and gives the steps for Claude", async () => {
    const kernel = await createFakeKernel();
    const asked: [string, string][] = [];
    let outcome: "copied" | "selected" = "copied";
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT, {
      origin: "https://app.example.com",
      copy: async (text, selectId) => {
        asked.push([text, selectId]);
        return outcome;
      },
    });
    const open = () => shell.render(parseHash("#/tokens"));
    const count = (page: VNode, text: string) => JSON.stringify(page).split(text).length - 1;
    await byId(await open(), "form-new-token").on.submit!({ userId: "user_owner", label: "Phone" });
    let page = await open();
    const card = byId(page, "shown-token");
    const token = textContent(byId(card, "new-token"));
    assert.match(token, /^osmcp_/);
    assert.equal(textContent(byId(card, "mcp-address")), "https://app.example.com/mcp");
    // The steps in the words of Claude's dialog, not a pointer to a doc file.
    assert.deepEqual(
      findAll(byId(card, "token-steps"), (e) => e.tag === "li").map(textContent),
      [
        "In Claude, open Customize, then Connectors, and add a custom connector.",
        "Paste the server address.",
        'For "Sign-in method", choose "API key".',
        'For "Send as", choose "Authorization: Bearer".',
        "Paste the token alone, without the word Bearer.",
      ],
    );
    // The dialog's other form, where the person types the whole header.
    assert.equal(textContent(byId(card, "token-steps-headers")), 'Where the dialog has "Request headers" instead: the header name is Authorization and the value is Bearer followed by the token. The value is sent exactly as typed.');
    assert.doesNotMatch(textContent(card), /docs\//);
    // The token is on the page once, as text: not in a form control, not in an attribute.
    assert.equal(count(page, token), 1);
    assert.equal(findAll(card, (e) => e.tag === "input" || e.tag === "textarea" || e.tag === "form").length, 0);
    assert.equal(findAll(card, (e) => e.attrs.id === "copy-note").length, 0);

    // Copy token: asked for before the handler first waits, which is what keeps it inside the click.
    const pressed = byId(card, "copy-token").on.click!();
    assert.deepEqual(asked, [[token, "new-token"]]);
    await pressed;
    page = await open();
    assert.equal(textContent(byId(page, "copy-note")), "The token is copied.");
    assert.equal(count(page, token), 1, "the note does not repeat the token");

    await byId(page, "copy-address").on.click!();
    assert.deepEqual(asked[1], ["https://app.example.com/mcp", "mcp-address"]);
    page = await open();
    assert.equal(textContent(byId(page, "copy-note")), "The address is copied.");

    // The browser refused, so the text was selected instead: the card says so.
    outcome = "selected";
    await byId(page, "copy-token").on.click!();
    page = await open();
    assert.equal(textContent(byId(page, "copy-note")), "Your browser did not allow copying, so the token is selected instead. Copy it by hand.");

    // Done takes the token, the buttons and the note off the page.
    await byId(page, "hide-token").on.click!();
    page = await open();
    assert.equal(count(page, token), 0);
    for (const id of ["shown-token", "copy-token", "copy-address", "copy-note"]) assert.equal(findAll(page, (e) => e.attrs.id === id).length, 0, id);

    // A copy that finishes after Done says nothing and brings nothing back.
    let finish: (o: "copied") => void = () => {};
    const slow = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT, { copy: () => new Promise((done) => (finish = done)) });
    await byId(await slow.render(parseHash("#/tokens")), "form-new-token").on.submit!({ userId: "user_owner", label: "Slow" });
    page = await slow.render(parseHash("#/tokens"));
    const late = byId(page, "copy-token").on.click!();
    await byId(page, "hide-token").on.click!();
    finish("copied");
    await late;
    page = await slow.render(parseHash("#/tokens"));
    assert.equal(findAll(page, (e) => e.attrs.id === "copy-note" || e.attrs.id === "shown-token").length, 0);

    // With no way to copy handed in, the button says to copy by hand.
    const plain = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    await byId(await plain.render(parseHash("#/tokens")), "form-new-token").on.submit!({ userId: "user_owner", label: "Laptop" });
    await byId(await plain.render(parseHash("#/tokens")), "copy-token").on.click!();
    assert.equal(textContent(byId(await plain.render(parseHash("#/tokens")), "copy-note")), "Copying is not available here. Select the token and copy it by hand.");
  });

  // Issue #214.
  test("copying writes to the clipboard at once; with no clipboard, or when the browser refuses, the text is selected instead", async () => {
    const wrote: string[] = [];
    const selected: string[] = [];
    const select = (id: string) => void selected.push(id);
    const pending = copier({ writeText: async (t) => void wrote.push(t) }, select)("osmcp_example", "new-token");
    assert.deepEqual(wrote, ["osmcp_example"], "written before the first wait, so inside the click");
    assert.equal(await pending, "copied");
    assert.deepEqual(selected, []);
    const refusing = { writeText: async () => Promise.reject(new Error("NotAllowedError")) };
    assert.equal(await copier(refusing, select)("osmcp_example", "new-token"), "selected");
    // A page that is not served over https has no clipboard at all.
    assert.equal(await copier(undefined, select)("https://app.example.com/mcp", "mcp-address"), "selected");
    assert.deepEqual(selected, ["new-token", "mcp-address"]);

    // Selecting: the element's contents become the page's selection.
    const calls: string[] = [];
    const el = { id: "new-token" };
    const range = { selectNodeContents: (n: unknown) => void calls.push(`contents of ${(n as { id: string }).id}`) };
    const selection = { removeAllRanges: () => void calls.push("clear"), addRange: (r: unknown) => void calls.push(r === range ? "add the range" : "add something else") };
    const doc = { getElementById: (id: string) => (id === "new-token" ? el : null), createRange: () => range, getSelection: () => selection };
    assert.equal(selectText(doc as never, "new-token"), true);
    assert.deepEqual(calls, ["contents of new-token", "clear", "add the range"]);
    assert.equal(selectText(doc as never, "gone"), false);
    assert.equal(selectText({ ...doc, getSelection: () => null } as never, "new-token"), false);
    assert.equal(calls.length, 3, "nothing more was selected");
  });

  test("the team page disables a user after a confirm step; never the Owner's own row (fixture, issue #21)", async () => {
    const { shell } = await setup();
    let page = await shell.render(parseHash("#/team"));
    assert.equal(findAll(page, (e) => e.attrs.id === "disable-user_owner").length, 0, "no Disable on your own row");
    await byId(page, "form-invite-user").on.submit!({ name: "Dee Staff", email: "dee@example.test", role: "staff" });
    page = await shell.render(parseHash("#/team"));
    const row = findAll(page, (e) => typeof e.attrs.id === "string" && e.attrs.id.startsWith("user-") && textContent(e).includes("Dee Staff"))[0];
    const userId = String(row.attrs.id).slice("user-".length);
    await byId(page, `disable-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    assert.match(textContent(byId(page, `user-${userId}`)), /signed out everywhere.*enable them again/);
    await byId(page, `disable-cancel-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    assert.match(textContent(byId(page, `user-${userId}`)), /Invited/, "cancel changes nothing");
    await byId(page, `disable-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    await byId(page, `disable-now-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    assert.match(textContent(page), /Dee Staff is disabled/);
    const after = byId(page, `user-${userId}`);
    assert.match(textContent(after), /Disabled/);
    assert.deepEqual(findAll(after, (e) => e.tag === "button").map(textContent), ["Enable"], "only Enable on a disabled user");
  });

  test("the team page enables a disabled user after a confirm step; a never-signed-up user is told to use a new invite code (fixture, issue #36)", async () => {
    const { shell } = await setup();
    let page = await shell.render(parseHash("#/team"));
    await byId(page, "form-invite-user").on.submit!({ name: "Dee Staff", email: "dee@example.test", role: "staff" });
    page = await shell.render(parseHash("#/team"));
    const row = findAll(page, (e) => typeof e.attrs.id === "string" && e.attrs.id.startsWith("user-") && textContent(e).includes("Dee Staff"))[0];
    const userId = String(row.attrs.id).slice("user-".length);
    assert.equal(findAll(page, (e) => e.attrs.id === `enable-${userId}`).length, 0, "no Enable on a user who is not disabled");
    await byId(page, `disable-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    await byId(page, `disable-now-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    assert.equal(findAll(page, (e) => e.attrs.id === "enable-user_owner").length, 0, "no Enable on your own row");
    await byId(page, `enable-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    assert.match(textContent(byId(page, `user-${userId}`)), /existing password.*new invite code.*stay ended/);
    await byId(page, `enable-cancel-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    assert.match(textContent(byId(page, `user-${userId}`)), /Disabled/, "cancel changes nothing");
    await byId(page, `enable-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    await byId(page, `enable-now-${userId}`).on.click!();
    page = await shell.render(parseHash("#/team"));
    assert.match(textContent(page), /Dee Staff is enabled but has no password yet.*New invite code/);
    const after = byId(page, `user-${userId}`);
    assert.match(textContent(after), /Invited, has not set a password yet/);
    assert.ok(findAll(after, (e) => e.attrs.id === `reinvite-${userId}`).length === 1, "New invite code is offered again");
    assert.ok(findAll(after, (e) => e.attrs.id === `disable-${userId}`).length === 1, "Disable is offered again");
  });

  test("a refusal from Enable is shown as the kernel's message (fixture, issue #36)", async () => {
    const { shell, client } = await setup();
    let page = await shell.render(parseHash("#/team"));
    await byId(page, "form-invite-user").on.submit!({ name: "Dee Staff", email: "dee@example.test", role: "staff" });
    page = await shell.render(parseHash("#/team"));
    const row = findAll(page, (e) => typeof e.attrs.id === "string" && e.attrs.id.startsWith("user-") && textContent(e).includes("Dee Staff"))[0];
    const userId = String(row.attrs.id).slice("user-".length);
    await assert.rejects(() => client.enableUser(userId), (e: unknown) => e instanceof KernelApiError && e.code === "user.not_disabled");
  });

  test("the node tree refuses script tags and handler attributes; URLs are filtered", () => {
    assert.throws(() => h("script"), /not allowed/);
    assert.throws(() => h("div", { onclick: "x" }), /not allowed/);
    assert.throws(() => h("div", { style: "x" }), /not allowed/);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "//evil.example", "/\\evil.example", "vbscript:x"]) assert.equal(safeUrl(bad), false, bad);
    for (const good of ["/api/files/a", "https://example.com", "#/approvals"]) assert.equal(safeUrl(good), true, good);
    const doc = new FakeDocument();
    const a = toDom(h("a", { href: "javascript:alert(1)" }, "x"), doc as unknown as Document) as unknown as FakeElement;
    assert.equal(a.getAttribute("href"), null);
  });

  test("client errors carry the kernel's code and issues", async () => {
    const client = httpClient("http://k/api", async () => new Response(JSON.stringify({ error: { code: "input.invalid", message: "bad", issues: [{ path: "/x", message: "m" }] } }), { status: 400 }));
    await assert.rejects(client.runAction("p", "a", {}), (e: unknown) => e instanceof KernelApiError && e.code === "input.invalid" && e.issues[0].path === "/x");
    const html = httpClient("http://k/api", async () => new Response("<html>", { status: 502 }));
    await assert.rejects(html.listPlugins(), (e: unknown) => e instanceof KernelApiError && e.code === "bad_response");
  });

  test("line diff", () => {
    assert.deepEqual(diffLines("a\nb\nc\n", "a\nx\nc\n"), [
      { op: "same", text: "a" },
      { op: "del", text: "b" },
      { op: "add", text: "x" },
      { op: "same", text: "c" },
    ]);
    assert.deepEqual(diffLines("a\r\nb\r\n", "a\nb\n").map((l) => l.op), ["same", "same"]);
    const long = Array.from({ length: 20 }, (_, i) => `l${i}`);
    const changed = [...long];
    changed[10] = "X";
    const hs = hunks(diffLines(long.join("\n"), changed.join("\n")));
    assert.deepEqual(hs.map((x) => x.kind), ["skip", "lines", "skip"]);
  });

  test("no HTML-parsing sinks in the shell source", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(join(root, "src"));
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|set:html|createContextualFragment|DOMParser|srcdoc/, f);
    }
  });
});

describe("build", () => {
  test("dist/ holds the static shell with external scripts only", () => {
    const html = readFileSync(join(root, "dist/_os/app/index.html"), "utf8");
    assert.match(html, /<main id="app"/);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 1);
    for (const [, attrs, body] of scripts) {
      assert.match(attrs, /src="\/_os\/app\/_astro\/[^"]+\.js"/);
      assert.equal(body.trim(), "");
    }
    assert.doesNotMatch(html, /<style/);
    // Diff lines stack one per row and grow to their full width.
    const css = readdirSync(join(root, "dist/_os/app/_astro")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(root, "dist/_os/app/_astro", f), "utf8")).join(" ");
    for (const tag of ["ins", "del"]) {
      const rule = css.match(new RegExp(String.raw`pre\.diff ${tag}\s*\{([^}]*)\}`))?.[1] ?? "";
      assert.match(rule, /display:\s*block/, tag);
      assert.match(rule, /min-width:\s*max-content/, tag);
      assert.doesNotMatch(rule, /inline-block/, tag);
    }
    const js = readdirSync(join(root, "dist/_os/app/_astro")).filter((f) => f.endsWith(".js"));
    assert.ok(js.length >= 1);
    for (const f of js) assert.doesNotMatch(readFileSync(join(root, "dist/_os/app/_astro", f), "utf8"), /innerHTML|insertAdjacentHTML|document\.write/);
    // The exact policy: adding 'unsafe-inline', 'unsafe-eval' or a scheme
    // source such as https: must fail this test.
    // Issue #374: the headers are set in code (SHELL_HEADERS), not by a _headers file.
    assert.equal(existsSync(join(root, "dist/_headers")), false);
    assert.equal(SHELL_HEADERS["content-security-policy"], CSP);
  });

  test("the Worker serves the shell through its assets binding", async () => {
    assert.ok(existsSync(join(root, "dist/_os/app/index.html")), "run the build first");
    const kernel = await startKernel({ spikeRoutes: false });
    try {
      const res = await fetch(new URL("/", kernel.url));
      assert.equal(res.status, 200);
      assert.match(await res.text(), /<main id="app"/);
      assert.equal(res.headers.get("content-security-policy"), CSP);
      // Routes that are not files still reach the Worker.
      assert.equal((await kernel.get("/spike/compile")).status, 404);
    } finally {
      await kernel.stop();
    }
  });
});

describe("activity: every tap answers at once, background work has a status (issue #261)", () => {
  const T0 = "2026-12-13T10:00:00.000Z";
  const work = (over: Record<string, unknown>) =>
    ({ id: "plugin:h1", kind: "plugin", plugin: "campaigns", title: "Import", state: "running", done: 1, total: 4, message: "Importing", item: "c-1", startedBy: "u1", startedAt: T0, updatedAt: T0, finishedAt: null, link: null, ...over }) as FakeKernel["activity"][number];
  async function store() {
    const kernel = await createFakeKernel({ seed: false });
    for (const b of marketingBundles()) kernel.installInline(b.files, b.actions);
    kernel.things.push({ id: "c-1", kind: "campaigns.campaign", owner: "core", name: "Spring", data: { subject: "Hi", audience: "Locals", status: "draft" }, revision: 1, updatedAt: T0, updatedBy: null });
    return kernel;
  }
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };
  const last = (nodes: VNode[], id: string) => nodes.filter((n) => n.kind === "el" && n.attrs.id === id).at(-1);

  test("a row button shows its busy state, takes no second press, and shows the result in place without drawing the page again", async () => {
    const kernel = await store();
    const base = httpClient("http://kernel.test/api", kernel.fetch);
    let calls = 0;
    let release: () => void = () => {};
    let answer: () => Promise<unknown> = () => base.runAction("campaigns", "sendCampaign", { id: "c-1" });
    const client: KernelClient = {
      ...base,
      runAction: () => {
        calls++;
        return new Promise((resolve, reject) => (release = () => void answer().then(resolve, reject)));
      },
    };
    const replaced: VNode[] = [];
    let rerenders = 0;
    const shell = new Shell(client, () => void rerenders++, FORMAT, { replace: (n) => void replaced.push(n) });
    const dom = toDom(await shell.render(parseHash("#/store/campaigns.campaign")), new FakeDocument() as unknown as Document) as unknown as FakeElement;
    const button = dom.find((e) => e.attrs.get("id") === "act-sendCampaign-c-1")!;
    assert.equal(button.textContent, "Send");

    await button.dispatch("click", {});
    assert.equal(button.disabled, true, "disabled while it runs");
    assert.equal(button.textContent, "Working…");
    assert.equal(button.attrs.get("aria-busy"), "true");
    await button.dispatch("click", {});
    assert.equal(calls, 1, "a second press while it runs does nothing");

    release();
    await settle();
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, "Send");
    assert.equal(rerenders, 0, "the page was not drawn again");
    const cell = last(replaced, "actions-c-1")!;
    assert.equal(textContent(byId(cell, "result-c-1")), "Asked for approval. It waits in Approvals.");
    assert.equal(byId(cell, "result-c-1").attrs.role, "status");

    // Longer work answers "Started"; an error shows in plain words, as an alert.
    answer = async () => ({ started: "h1" });
    await button.dispatch("click", {});
    release();
    await settle();
    assert.equal(textContent(byId(last(replaced, "actions-c-1")!, "result-c-1")), "Started. Its progress shows on this row and in Activity.");
    answer = async () => {
      throw new KernelApiError(500, "action.failed", "The action failed: the partner is down");
    };
    await button.dispatch("click", {});
    release();
    await settle();
    const failed = byId(last(replaced, "actions-c-1")!, "result-c-1");
    assert.equal(textContent(failed), "The action failed: the partner is down");
    assert.equal(failed.attrs.role, "alert");
    assert.equal(rerenders, 0);
  });

  test("the list asks for the status of its own rows by id; a handler that throws at once still frees its button", async () => {
    const kernel = await store();
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    await shell.render(parseHash("#/store/campaigns.campaign"));
    assert.ok(kernel.requests.includes("GET /api/activity?item=c-1"), kernel.requests.join("\n"));
    assert.ok(!kernel.requests.includes("GET /api/activity"), "not the workspace-wide list");

    const dom = toDom(hOn("button", { type: "button" }, { click: () => { throw new Error("boom"); }, busy: "Working…" }, "Go"), new FakeDocument() as unknown as Document) as unknown as FakeElement;
    const logged: unknown[] = [];
    const log = console.error;
    console.error = (e: unknown) => void logged.push(e);
    try {
      await dom.dispatch("click", {});
      await settle();
      assert.equal(dom.disabled, false);
      assert.equal(dom.attrs.get("aria-busy"), "false");
      assert.equal(dom.textContent, "Go");
      assert.equal((logged[0] as Error).message, "boom", "logged for the developer");
    } finally {
      console.error = log;
    }
  });

  test("a plugin's progress updates its row without a reload; a failure is shown to the person who started it; nothing polls while the page is hidden", async () => {
    const kernel = await store();
    kernel.activity.push(work({ title: "Import ‮" }));
    const replaced: VNode[] = [];
    let rerenders = 0;
    let visible = true;
    const timers: number[] = [];
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => void rerenders++, FORMAT, {
      replace: (n) => void replaced.push(n),
      timer: (ms) => {
        timers.push(ms);
        return () => {};
      },
      visible: () => visible,
    });
    const view = await renderSettled(shell, "#/store/campaigns.campaign");
    assert.equal(textContent(byId(view, "activity-c-1")), "Running: 1 of 4, Importing");
    assert.equal(textContent(byId(view, "activity-count")), "1");
    assert.equal(byId(view, "activity-count-bar").attrs.hidden, undefined);
    assert.equal(shell.polling, true, "something moves: a poll waits");
    assert.ok(timers.every((ms) => ms >= 1000), "a modest rate");

    kernel.activity[0] = work({ done: 3, message: "Almost there" });
    await shell.pollActivity();
    assert.equal(textContent(last(replaced, "activity-c-1")!), "Running: 3 of 4, Almost there");
    assert.equal(shell.polling, true);

    // It fails: the row says so, and the person who started it is told in
    // the notices at the top of whatever page they are on.
    kernel.activity[0] = work({ state: "failed", done: 3, message: "The partner refused row 4", finishedAt: T0 });
    kernel.notices.push({ id: "n-1", title: "Failed: Import", body: "The partner refused row 4", createdAt: T0 });
    await shell.pollActivity();
    const row = last(replaced, "activity-c-1")!;
    assert.equal(textContent(row), "Failed: 3 of 4, The partner refused row 4");
    assert.equal(row.attrs.role, "alert");
    const notices = last(replaced, "activity-notices")!;
    assert.match(textContent(notices), /Failed: Import.*The partner refused row 4/);
    assert.equal(byId(notices, "notice-n-1").attrs.role, "alert");
    assert.equal(last(replaced, "activity-count")!.kind === "el" && (last(replaced, "activity-count") as VElement).attrs.hidden, "", "no work runs: the badge hides");
    assert.equal(shell.polling, false, "nothing moves: polling stops");
    assert.equal(rerenders, 0, "only the parts by id changed");
    // On another page the notice is there too, until dismissed.
    const home = await shell.render(parseHash("#/"));
    assert.match(textContent(byId(home, "activity-notices")), /Failed: Import/);
    await byId(home, "notice-dismiss-n-1").on.click!();
    assert.equal(kernel.notices.length, 0);
    assert.equal(textContent(last(replaced, "activity-notices")!), "");

    // A hidden page is not polled, and asks again once shown.
    kernel.activity.push(work({ id: "plugin:h2", item: "c-1", done: 0 }));
    await shell.render(parseHash("#/store/campaigns.campaign"));
    visible = false;
    const before = kernel.requests.length;
    await shell.pollActivity();
    assert.equal(kernel.requests.length, before, "no request while hidden");
    assert.equal(shell.polling, false);
    visible = true;
    shell.pageShown();
    assert.equal(shell.polling, true);
  });

  test("a send held by the daily limit shows n of m sent, the rest tomorrow, on its item and in Activity; waiting work is not polled", async () => {
    const kernel = await store();
    kernel.activity.push(
      work({ id: "send:ap-1", kind: "send", title: "Emails: Spring", state: "waiting", done: 1, total: 3, message: "1 of 3 sent, the rest tomorrow", startedBy: null, link: "#/approvals/all" }),
      work({ id: "approval:ap-9", kind: "approval", title: "Campaign \"Autumn\"", state: "waiting", done: null, total: null, message: "Waiting for approval", item: "c-9", link: "#/approvals" }),
    );
    const timers: number[] = [];
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT, { replace: () => {}, timer: (ms) => (timers.push(ms), () => {}) });
    const list = await renderSettled(shell, "#/store/campaigns.campaign");
    assert.equal(textContent(byId(list, "activity-c-1")), "Waiting: 1 of 3 sent, the rest tomorrow");
    assert.equal(textContent(byId(list, "activity-count")), "1", "approvals have their own badge");
    assert.equal(shell.polling, false, "waiting for tomorrow is not polled");

    assert.deepEqual(parseHash("#/activity"), { kind: "activity" });
    const page = await shell.render(parseHash("#/activity"));
    assert.equal(byId(page, "nav-activity").attrs["aria-current"], "page");
    const rows = findAll(byId(page, "activity-list"), (e) => e.tag === "tr" && /^work-/.test(e.attrs.id ?? ""));
    assert.deepEqual(rows.map((r) => r.attrs.id), ["work-send-ap-1", "work-approval-ap-9"]);
    assert.match(textContent(rows[0]), /Emails: Spring plugin Campaigns.*Waiting.*1 of 3.*1 of 3 sent, the rest tomorrow/);
    assert.equal(byTag(rows[0], "a")[0].attrs.href, "#/approvals/all");
    assert.match(textContent(rows[1]), /Waiting for approval/);
    // Plugin text stays text.
    assert.equal(findAll(page, (e) => e.tag === "b").length, 0);
    // Empty.
    kernel.activity.length = 0;
    assert.match(textContent(await shell.render(parseHash("#/activity"))), /Nothing is running/);
  });

  test("Activity is Home's second tab for every role, and a shell whose client cannot read it still renders", async () => {
    for (const role of ["owner", "marketer", "staff"] as const) {
      const kernel = await createFakeKernel({ seed: false, role });
      const tabs = byId(await new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT).render(parseHash("#/")), "home-tabs");
      assert.ok(findAll(tabs, (e) => e.tag === "a").some((a) => a.attrs.href === "#/activity"), role);
    }
    const base = httpClient("http://kernel.test/api", (await createFakeKernel({ seed: false })).fetch);
    const broken: KernelClient = { ...base, activitySummary: async () => Promise.reject(new Error("down")) };
    const view = await new Shell(broken, () => {}, FORMAT).render(parseHash("#/"));
    assert.equal(byId(view, "activity-count").attrs.hidden, "");
  });
});

// ---------------------------------------------------------------- fake DOM
// Just enough of the DOM for toDom: createElement, createTextNode,
// setAttribute, appendChild, addEventListener. Writing innerHTML throws.

class FakeNode {
  parent: FakeElement | null = null;
}
class FakeText extends FakeNode {
  readonly data: string;
  constructor(data: string) {
    super();
    this.data = data;
  }
}
class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly childNodes: FakeNode[] = [];
  readonly listeners = new Map<string, ((e: unknown) => void)[]>();
  #value: string | null = null;
  checked = false;
  disabled = false;
  readonly doc: FakeDocument;
  constructor(tag: string, doc: FakeDocument) {
    super();
    this.tagName = tag.toUpperCase();
    this.doc = doc;
  }
  set innerHTML(_: string) {
    this.doc.htmlWrites++;
    throw new Error("innerHTML must not be used");
  }
  // Text only, as the DOM's textContent: setting it leaves one text node.
  get textContent(): string {
    return this.childNodes.map((c) => (c instanceof FakeText ? c.data : c instanceof FakeElement ? c.textContent : "")).join("");
  }
  set textContent(v: string) {
    this.childNodes.length = 0;
    this.appendChild(new FakeText(v));
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  appendChild(child: FakeNode) {
    child.parent = this;
    this.childNodes.push(child);
    return child;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  get name() {
    return this.getAttribute("name") ?? "";
  }
  get type() {
    return this.getAttribute("type") ?? "";
  }
  get value() {
    return this.#value ?? this.getAttribute("value") ?? "";
  }
  set value(v: string) {
    this.#value = v;
  }
  get elements() {
    return this.controls().concat(this.findAll((e) => e.tagName === "BUTTON"));
  }
  controls() {
    return this.findAll((e) => ["INPUT", "SELECT", "TEXTAREA"].includes(e.tagName) && !!e.name);
  }
  findAll(match: (e: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    for (const c of this.childNodes) {
      if (!(c instanceof FakeElement)) continue;
      if (match(c)) out.push(c);
      out.push(...c.findAll(match));
    }
    return out;
  }
  find(match: (e: FakeElement) => boolean) {
    return match(this) ? this : this.findAll(match)[0];
  }
  async dispatch(type: string, extra: Record<string, unknown>) {
    const event = { ...extra, preventDefault() {} };
    for (const fn of this.listeners.get(type) ?? []) fn(event);
    // toDom runs the handler as a promise; let it settle.
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
}
class FakeDocument {
  htmlWrites = 0;
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  createTextNode(data: string) {
    return new FakeText(data);
  }
}

// ---------------------------------------------------------------- summary first (issue #260)

describe("summary first (issue #260)", () => {
  const cls = (e: VElement, c: string) => (e.attrs.class ?? "").split(" ").includes(c);
  // Every element matching `pick`, with whether it sits inside a folding panel.
  const placed = (root: VNode, pick: (e: VElement) => boolean) => {
    const out: { e: VElement; inPanel: boolean }[] = [];
    const walk = (n: VNode, inPanel: boolean) => {
      if (n.kind === "text") return;
      if (pick(n)) out.push({ e: n, inPanel });
      n.children.forEach((c) => walk(c, inPanel || (n.tag === "details" && cls(n, "panel"))));
    };
    walk(root, false);
    return out;
  };

  test("a campaign card shows the headline, samples, warnings and buttons above closed panels, and is approved without opening any", async () => {
    const { kernel, shell } = await setup();
    const sender = { id: "s1", channel: "email", address: "sara@example.com", name: "Sara", replyTo: null, default: false, checked: "declared" };
    const id = kernel.queueGate({ ...exampleEmailPayload({ samples: true }), recipients: 1204, leftOut: 3, sender });
    // In the list it is one line until opened, drawn from the ticket's
    // summary; the card is built when the line is opened (issue #331).
    const closed = byId(await shell.render(parseHash("#/approvals")), `line-${id}`);
    assert.equal(closed.tag, "details");
    assert.equal(closed.attrs.open, undefined);
    assert.equal(findAll(closed, (e) => e.attrs.id === `decide-${id}`).length, 0, "no card before it is opened");
    const closedHead = textContent(byTag(closed.children[0] as VElement, "h2")[0]);
    closed.on.toggle!(true);
    const page = await shell.render(parseHash("#/approvals"));
    const card = byId(page, `approval-${id}`);
    const line = byId(card, `line-${id}`);
    assert.equal(line.attrs.open, "");
    const summary = line.children[0] as VElement;
    assert.equal(textContent(byTag(summary, "h2")[0]), closedHead, "the line reads the same opened");
    assert.equal(summary.tag, "summary");
    assert.equal(
      textContent(byTag(summary, "h2")[0]),
      'Promo reminder "Our spring promo ends soon": marketing email to 1,204 contacts, from Sara <sara@example.com>, which the plugin may send once approved, requested by plugin event-checkin',
    );
    // The plugin's words in it, its kind title and the item name, are marked.
    assert.deepEqual(findAll(byTag(summary, "h2")[0], (e) => cls(e, "plugin-text")).map(textContent), ["Promo reminder", "Our spring promo ends soon"]);
    assertOnlyInPluginRegion(card, "Our spring promo ends soon");
    // The lead, the warnings and the buttons are outside every panel.
    const lead = (pick: (e: VElement) => boolean, what: string) => {
      const found = placed(card, pick);
      assert.ok(found.length > 0, `${what} is shown`);
      assert.ok(found.every((f) => !f.inPanel), `${what} is not in a panel`);
    };
    lead((e) => e.tag === "iframe" && e.attrs.src === `/api/approvals/${id}/samples`, "the samples frame");
    assert.match(byTag(card, "iframe")[0].attrs.class, /large/);
    lead((e) => e.attrs.id === `trust-${id}`, "the trust sentence");
    lead((e) => e.attrs.id === `left-out-${id}`, "the contacts left out");
    lead((e) => e.attrs.id === `sender-${id}`, "the sender");
    lead((e) => e.attrs.id === `decide-${id}`, "the decision form");
    assert.equal(textContent(byId(card, `left-out-${id}`)), "3 contacts in the audience have no email address and are left out.");
    // Then the panels, every one closed, each with a closed line of kernel facts.
    const panels = findAll(card, (e) => e.tag === "details" && cls(e, "panel"));
    assert.deepEqual(
      panels.map((p) => textContent(p.children[0])),
      ["Recipients (1,204)", "Content (2 fields)", "Plugin and permissions: event-checkin (gate.send)", `Technical details: requested ${textContent(byTag(panels[3].children[0], "time")[0])}`],
    );
    assert.ok(panels.every((p) => p.attrs.open === undefined), "every panel starts closed");
    // One "written by the plugin" marker for the whole Content panel.
    assert.equal(findAll(panels[1], (e) => cls(e, "plugin-text")).length, 1);
    assertOnlyInPluginRegion(panels[1], "Our spring promo ends soon.");
    // Opened panels stay open when the page is drawn again.
    panels[0].on.toggle!(true);
    const again = byId(await shell.render(parseHash("#/approvals")), `approval-${id}`);
    assert.equal(byId(again, `line-${id}`).attrs.open, "");
    // In the page, the <details> reports its state through the toggle event.
    const dom = toDom(card, new FakeDocument() as unknown as Document) as unknown as FakeElement;
    const details = dom.find((e) => e.attrs.get("id") === `line-${id}`)!;
    (details as unknown as { open: boolean }).open = false;
    await details.dispatch("toggle", {});
    assert.equal(byId(await shell.render(parseHash("#/approvals")), `line-${id}`).attrs.open, undefined, "closed again in the page");
    assert.equal(byId(again, `recipients-${id}`) !== undefined, true);
    assert.deepEqual(findAll(again, (e) => e.tag === "details" && cls(e, "panel")).map((p) => p.attrs.open), ["", undefined, undefined, undefined]);
    // A closed line offers no decision: Approve is for a card on screen.
    await byId(card, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.approvals.find((a) => a.approvalId === id)?.state, "pending");
    // Opened again, with no panel opened: the card as shown is approved.
    line.on.toggle!(true);
    const reopened = byId(await shell.render(parseHash("#/approvals")), `approval-${id}`);
    await byId(reopened, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.approvals.find((a) => a.approvalId === id)?.state, "approved");
  });

  test("a person who ran the action and is now disabled is a warning in the lead, not only in a panel", async () => {
    const { kernel, shell } = await setup();
    const id = kernel.queueGate(exampleEmailPayload());
    Object.assign(kernel.approvals.find((x) => x.approvalId === id)!, { runBy: { userId: "u2", email: "sam@example.com", name: null, role: "marketer", you: false, disabled: true } });
    const card = byId(await openAll(shell, "#/approvals"), `approval-${id}`);
    const found = placed(card, (e) => e.attrs.id === `disabled-${id}`);
    assert.equal(found.length, 1);
    assert.equal(found[0].inPanel, false);
    assert.equal(textContent(found[0].e), "Action run by sam@example.com (marketer), this user is now disabled.");
  });

  test("a sign-off a workspace user asked for says who in the lead; an added sender's headline names the requester", async () => {
    const { kernel, shell } = await setup();
    const id = kernel.queueGate({ kind: "sender_add", channel: "email", address: "sara@example.com", name: "Sara", replyTo: null, users: null, domain: "example.com", checked: "declared", checkedText: "Declared by the Owner." });
    Object.assign(kernel.approvals.find((x) => x.approvalId === id)!, { plugin: { name: "core", displayName: "core", version: "" }, scope: null, requestedBy: { userId: "u1", email: "owner@example.com", name: null, role: "owner", you: true } });
    const card = byId(await openAll(shell, "#/approvals"), `approval-${id}`);
    assert.equal(textContent(byTag(card, "h2")[0]), "Add the email sender sara@example.com, for everyone, requested by owner@example.com (you)");
    const lead = placed(card, (e) => e.attrs.id === `requested-by-${id}`);
    assert.equal(lead.length, 1);
    assert.equal(lead[0].inPanel, false);
    assert.equal(textContent(lead[0].e), "Requested byowner@example.com (owner), that is you");
  });

  test("a plugin page using Summary and Section renders, and the Section folds", async () => {
    const { client } = await setup();
    let renders = 0;
    const ui = {
      contractVersion: "0.7",
      pages: [
        {
          id: "desk",
          title: "Desk",
          components: [
            { type: "Summary", id: "facts", title: "Today", source: "visitStats", items: [{ field: "today", label: "Visitors today", format: "number" }] },
            { type: "Section", id: "history", title: "History", summary: "Every past visit", components: [{ type: "DataTable", id: "visits", source: "listVisits", columns: [{ field: "name", label: "Client" }] }, { type: "Section", id: "deeper", title: "No", components: [] }] },
          ],
        },
      ],
    };
    const view = new PluginView({ client, plugin: { name: "event-checkin", displayName: "Studio", version: "1", ui }, onChange: () => void renders++ });
    const page = await view.render();
    assert.equal(textContent(byId(page, "summary-facts")), "TodayVisitors today0");
    const section = byId(page, "section-history");
    assert.equal(section.tag, "details");
    assert.equal(section.attrs.open, undefined, "closed until opened");
    assert.equal(textContent(section.children[0]), "History Every past visit");
    // Its title and summary are text with hidden characters as markers.
    const rlo = structuredClone(ui);
    rlo.pages[0].components[1].title = "Hist‮ory";
    assert.match(textContent(byId(await new PluginView({ client, plugin: { name: "event-checkin", displayName: "Studio", version: "1", ui: rlo }, onChange() {} }).render(), "section-history").children[0]), /Hist<U\+202E>ory/);
    assert.deepEqual(tableRows(byId(section, "table-visits")), [["Nothing here yet."]]);
    // A Section in a Section is an error box; the table beside it still shows.
    assert.match(textContent(section), /cannot hold another Section|cannot be shown/);
    section.on.toggle!(true);
    assert.equal(renders, 0, "opening a panel draws nothing again");
    assert.equal(byId(await view.render(), "section-history").attrs.open, "");
    // Form groups: the fields no group names first, then each group; a
    // group starts closed unless it opens itself or holds a required field.
    const formUi = structuredClone(studioUi());
    formUi.pages[0].components[1].groups = [{ title: "How to reach them", fields: ["email"] }, { title: "Visit", fields: ["session", "interest"] }];
    const formPage = await new PluginView({ client, plugin: { name: "event-checkin", displayName: "Studio", version: "1", ui: formUi }, onChange() {} }).render("front-desk");
    const form = byId(formPage, "form-check-in");
    assert.equal(byId(form, "group-check-in-0").attrs.open, undefined);
    assert.equal(byId(form, "group-check-in-1").attrs.open, "", "it holds required fields");
    assert.equal(findAll(byId(form, "group-check-in-0"), (e) => e.attrs.name === "email").length, 1);
  });

  test("a kind with a declared detail layout shows it: the summary fields first, then groups that fold, then the rest under More", async () => {
    const kernel = await createFakeKernel({ seed: false });
    const f = (name: string, type = "text") => ({ name, title: name.toUpperCase(), type });
    kernel.kinds.push({
      name: "event-checkin.campaign",
      title: "Campaign",
      plural: "Campaigns",
      owner: "event-checkin",
      detail: { summary: ["subject", "status"], groups: [{ title: "Audience", fields: ["audience", "from"] }, { title: "Body", fields: ["text"], open: true }] },
      fields: [f("subject"), f("status"), f("audience", "json"), f("from"), f("text", "longtext"), f("utm"), { ...f("notes", "longtext"), required: true }],
    });
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    const view = await shell.render(parseHash("#/store/event-checkin.campaign/new"));
    const names = (n: VNode) => findAll(n, (e) => /^f:/.test(e.attrs.name ?? "")).map((e) => e.attrs.name);
    assert.deepEqual(names(byId(view, "detail-summary")), ["f:subject", "f:status"]);
    const audience = byId(view, "detail-0");
    assert.equal(audience.tag, "details");
    assert.equal(audience.attrs.open, undefined);
    assert.equal(textContent(audience.children[0]), "Audience 2 fields");
    assert.deepEqual(names(audience), ["f:audience", "f:from"]);
    assert.equal(byId(view, "detail-1").attrs.open, "", "the kind opens it");
    assert.deepEqual(names(byId(view, "detail-more")), ["f:utm", "f:notes"]);
    assert.equal(byId(view, "detail-more").attrs.open, "", "it holds a required field, so it is shown open");
    // Every field is still in the form, in that order.
    assert.deepEqual(names(byId(view, "store-form")), ["f:subject", "f:status", "f:audience", "f:from", "f:text", "f:utm", "f:notes"]);
  });

  test("the install card warns on a long flat form, and still offers Approve", () => {
    const files = { ...readExampleBundle("event-checkin") };
    const m = JSON.parse(files["manifest.json"]);
    const ui = JSON.parse(files["ui.json"]);
    for (const n of ["a", "b", "c"]) {
      m.actions.find((x: { name: string }) => x.name === "checkIn").inputSchema.properties[n] = { type: "string", maxLength: 9 };
      ui.pages[0].components[1].fields.push({ name: n, label: n, input: "text" });
    }
    const next = { ...files, "manifest.json": JSON.stringify(m), "ui.json": JSON.stringify(ui) };
    const warning = byId(bundleView(null, next), "layout-warnings");
    assert.match(textContent(warning), /A warning, not a problem[\s\S]*The form "check-in" on the page "front-desk" shows 8 fields with no grouping/);
    assert.equal(warning.attrs.role, undefined, "not an alert");
    assert.deepEqual(payloadProblems({ kind: "plugin_install", next } as never), [], "Approve is still offered");
    assert.equal(findAll(bundleView(null, files), (e) => e.attrs.id === "layout-warnings").length, 0, "no warning for the fixture as it is");
  });
});

// ---------------------------------------------------------------- the reskin (issue #280)

describe("the reskin: palette, breadcrumb, no plugin ids, detail screens (issue #280)", () => {
  const items: PaletteItem[] = [
    { group: "Go to", label: "Home", href: "#/" },
    { group: "Go to", label: "Campaigns", hint: "Marketing", href: "#/store/campaigns.campaign" },
    { group: "Create", label: "New campaign", href: "#/store/campaigns.campaign/new" },
    { group: "Items", label: "Spring sale", hint: "Campaign", href: "#/store/campaigns.campaign/c-1" },
    { group: "Actions", label: "Check in", hint: "Front desk, Studio", href: "#/plugins/event-checkin/front-desk" },
  ];
  const labels = (s: PaletteState) => s.results.map((i) => i.label);

  test("the palette searches and is driven by the keyboard: arrows wrap, Enter opens, Escape closes", () => {
    let s = openPalette(items);
    // Nothing typed: everything but the store's things, groups in order.
    assert.deepEqual(labels(s), ["Home", "Campaigns", "Check in", "New campaign"]);
    s = typePalette(s, "camp");
    // A label that starts with it first, then by group; a hint matches too.
    assert.deepEqual(labels(s), ["Campaigns", "New campaign", "Spring sale"]);
    const key = (k: string) => {
      const r = paletteKey(s, k);
      assert.ok(r, k);
      s = r.state;
      return r;
    };
    key("ArrowDown");
    assert.equal(s.active, 1);
    key("ArrowDown");
    key("ArrowDown");
    assert.equal(s.active, 0, "Down wraps to the first");
    key("ArrowUp");
    assert.equal(s.active, 2, "Up wraps to the last");
    // Home and End stay the text box's: they move its caret.
    assert.equal(paletteKey(s, "Home"), null);
    assert.equal(paletteKey(s, "End"), null);
    assert.equal(paletteKey(s, "a"), null, "a letter is the text box's");
    const chosen = key("Enter");
    assert.equal(chosen.go, "#/store/campaigns.campaign/c-1");
    assert.equal(s.open, false);
    s = typePalette(openPalette(items), "sale");
    assert.equal(key("Escape").go, undefined);
    assert.equal(s.open, false);
    // Every word must match.
    assert.deepEqual(labels(typePalette(openPalette(items), "front studio")), ["Check in"]);
  });

  test("the palette is a modal dialog with a combobox that controls a listbox; the active option is its aria-activedescendant", () => {
    const s = paletteKey(typePalette(openPalette(items), "camp"), "ArrowDown")!.state;
    const view = paletteView(s);
    const dialog = findAll(view, (e) => e.attrs.role === "dialog")[0];
    assert.equal(dialog.attrs["aria-modal"], "true");
    assert.equal(dialog.attrs["aria-label"], "Search and go");
    const box = byId(view, "palette-input");
    assert.equal(box.attrs.role, "combobox");
    assert.equal(box.attrs["aria-controls"], "palette-list");
    assert.equal(box.attrs["aria-expanded"], "true");
    assert.equal(box.attrs["aria-autocomplete"], "list");
    assert.ok(box.attrs["aria-label"]);
    const list = byId(view, "palette-list");
    assert.equal(list.attrs.role, "listbox");
    const options = findAll(list, (e) => e.attrs.role === "option");
    assert.deepEqual(options.map((o) => textContent(byTag(o, "span")[0])), ["Campaigns", "New campaign", "Spring sale"]);
    assert.deepEqual(options.map((o) => o.attrs["aria-selected"]), ["false", "true", "false"]);
    assert.equal(box.attrs["aria-activedescendant"], options[1].attrs.id);
    // Group headings are not options.
    assert.ok(findAll(list, (e) => e.attrs.class === "palette-group").every((g) => g.attrs.role === "presentation"));
    assert.ok(byTag(view, "kbd").length > 0, "keyboard hints are kbd");
    // No "Ask Claude" row.
    assert.doesNotMatch(textContent(view), /Claude/);
    // Nothing matches: no active option.
    const none = paletteView(typePalette(openPalette(items), "zzz"));
    assert.equal(byId(none, "palette-input").attrs["aria-activedescendant"], undefined);
    assert.match(textContent(byId(none, "palette-list")), /Nothing matches/);
  });

  test("the palette lists what this person may open: menu entries, things by name, plugin forms and New <kind> for writers only", async () => {
    const forRole = async (role: "owner" | "staff") => {
      const kernel = await createFakeKernel({ seed: false, role });
      for (const b of marketingBundles()) kernel.installInline(b.files, b.actions);
      kernel.things.push({ id: "c-9", kind: "campaigns.campaign", owner: "core", name: "Spring ‮sale", data: { subject: "Hi", audience: "all", status: "draft" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
      const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
      assert.equal(await shell.paletteItems(), null, "nobody signed in yet");
      await shell.render(parseHash("#/"));
      return (await shell.paletteItems())!;
    };
    const owner = await forRole("owner");
    const has = (list: PaletteItem[], group: string, label: string) => list.some((i) => i.group === group && i.label === label);
    assert.ok(has(owner, "Go to", "Campaigns"));
    assert.ok(has(owner, "Go to", "Team"), "settings pages an Owner may open");
    assert.ok(has(owner, "Create", "New campaign"));
    const thing = owner.find((i) => i.group === "Items")!;
    assert.equal(thing.label, "Spring <U+202E>sale", "plugin text with hidden characters shown");
    assert.equal(thing.href, "#/store/campaigns.campaign/c-9");
    const staff = await forRole("staff");
    assert.ok(!staff.some((i) => i.group === "Create"), "Staff cannot write");
    assert.ok(!staff.some((i) => i.hint === "Settings"), "no settings for Staff");
    assert.ok(has(staff, "Items", "Spring <U+202E>sale"));
  });

  test("no everyday screen shows a plugin's id in its text", async () => {
    const ID = "zq-hidden-id";
    const kernel = await createFakeKernel({ seed: false });
    kernel.kinds.push({ name: `${ID}.note`, title: "Note", plural: "Notes", owner: ID, description: "Notes you keep.", menu: { section: "Marketing" }, detail: { summary: ["topic"], view: "look" }, fields: [{ name: "topic", title: "Topic", type: "text" }] } as never);
    kernel.things.push({ id: "n-1", kind: `${ID}.note`, owner: ID, name: "First", data: { topic: "Hello" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    kernel.activity.push({ id: "plugin:z1", kind: "plugin", plugin: ID, title: "Import", state: "running", done: 1, total: 4, message: "Importing", item: "n-1", startedBy: "u1", startedAt: "2026-12-13T10:00:00.000Z", updatedAt: "2026-12-13T10:00:00.000Z", finishedAt: null, link: null } as never);
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    for (const hash of ["#/", `#/store/${ID}.note`, `#/store/${ID}.note/n-1`, `#/store/${ID}.note/new`, "#/activity", "#/contacts", "#/settings/business"]) {
      const view = await shell.render(parseHash(hash));
      assert.doesNotMatch(textContent(view), new RegExp(ID), hash);
    }
    // The list: "Made by" names no id, the description shows only while empty.
    const list = await shell.render(parseHash(`#/store/${ID}.note`));
    assert.equal(textContent(findAll(byId(list, "row-n-1"), (e) => e.tag === "td")[1]), "A plugin");
    assert.doesNotMatch(textContent(list), /Notes you keep/);
    // The breadcrumb: the menu section, the list, then the thing.
    const item = await shell.render(parseHash(`#/store/${ID}.note/n-1`));
    assert.deepEqual(byTag(byId(item, "crumbs"), "li").map(textContent), ["Marketing", "Notes", "First"]);
    assert.equal(byTag(byId(item, "crumbs"), "a")[0].attrs.href, `#/store/${ID}.note`);
    assert.equal(findAll(byId(item, "crumbs"), (e) => e.attrs["aria-current"] === "page").map(textContent).join(), "First");
  });

  test("a plugin that calls itself \"opensignoff\" or \"You\" is still marked as a plugin: Made by, Activity, a consent record (#280 review)", async () => {
    const ID = "zq-spoof";
    for (const displayName of ["opensignoff", "You"]) {
      const kernel = await createFakeKernel({ seed: false });
      kernel.kinds.push({ name: `${ID}.note`, title: "Note", plural: "Notes", owner: ID, fields: [] } as never);
      kernel.things.push({ id: "n-1", kind: `${ID}.note`, owner: ID, name: "First", data: {}, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
      kernel.activity.push({ id: "plugin:z1", kind: "plugin", plugin: ID, title: "Import", state: "running", done: 1, total: 4, message: "Importing", item: "n-1", startedBy: "u1", startedAt: "2026-12-13T10:00:00.000Z", updatedAt: "2026-12-13T10:00:00.000Z", finishedAt: null, link: null } as never);
      kernel.contacts.push({ id: "c-1", name: { kind: "untrusted_text", text: "Pat", source: "plugin" }, email: "pat@example.com", phone: null, updatedAt: "2026-12-11T10:00:00.000Z" } as never);
      kernel.consents.set("c-1:email", { consent: { valid: true, basis: "express", consentId: "k1", givenAt: "2026-12-01T10:00:00.000Z", source: ID, how: "form" }, withdrawal: null } as never);
      const base = httpClient("http://kernel.test/api", kernel.fetch);
      const client: KernelClient = { ...base, listPlugins: async () => [{ name: ID, displayName, version: "1.0.0", icon: null }] as never };
      const shell = new Shell(client, () => {}, FORMAT);
      const list = await shell.render(parseHash(`#/store/${ID}.note`));
      assert.equal(textContent(findAll(byId(list, "row-n-1"), (e) => e.tag === "td")[1]), `The plugin ${displayName}`, displayName);
      const work = await shell.render(parseHash("#/activity"));
      assert.match(textContent(byId(work, "activity-list")), new RegExp(`Import plugin ${displayName}`), displayName);
      const contact = await shell.render(parseHash("#/contacts/c-1"));
      assert.match(textContent(byId(contact, "contact")), new RegExp(`Recorded byThe plugin ${displayName} \\(${ID}\\)`), displayName);
    }
  });

  test("the summary panel stays open while the name is empty (#280 review)", async () => {
    const kernel = await createFakeKernel({ seed: false });
    kernel.kinds.push({ name: "event-checkin.campaign", title: "Campaign", plural: "Campaigns", owner: "event-checkin", detail: { summary: ["subject"] }, fields: [{ name: "subject", title: "Subject", type: "text" }] });
    kernel.things.push({ id: "c-1", kind: "event-checkin.campaign", owner: "core", name: "", data: { subject: "Hi" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    const view = await shell.render(parseHash("#/store/event-checkin.campaign/c-1"));
    assert.equal(byId(view, "detail-summary").attrs.open, "");
  });

  test("a saved thing's detail screen: the title and Save in a header, the summary as read-only facts, then the panels", async () => {
    const kernel = await createFakeKernel({ seed: false });
    const f = (name: string, type = "text") => ({ name, title: name.toUpperCase(), type });
    kernel.kinds.push({ name: "event-checkin.campaign", title: "Campaign", plural: "Campaigns", owner: "event-checkin", detail: { summary: ["subject", "status"], groups: [{ title: "Audience", fields: ["audience"] }] }, fields: [f("subject"), { ...f("status"), required: true }, f("audience")] });
    kernel.things.push({ id: "c-1", kind: "event-checkin.campaign", owner: "core", name: "Spring", data: { subject: "Hello", status: "draft" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    const view = await shell.render(parseHash("#/store/event-checkin.campaign/c-1"));
    const form = byId(view, "store-form");
    const head = findAll(form, (e) => e.tag === "header" && e.attrs.class === "page-head")[0];
    assert.equal(textContent(byTag(head, "h1")[0]), "Spring");
    assert.equal(byId(head, "store-save").attrs.type, "submit", "Save is the form's own submit button");
    const stats = byId(view, "detail-stats");
    assert.equal(stats.tag, "dl");
    assert.deepEqual(findAll(stats, (e) => e.tag === "div").map((d) => [textContent(byTag(d, "dt")[0]), textContent(byTag(d, "dd")[0])]), [["SUBJECT", "Hello"], ["STATUS", "draft"]]);
    assert.equal(findAll(stats, (e) => e.tag === "input").length, 0, "no input boxes in the facts");
    // The inputs fold into the first panel, closed: nothing required is empty.
    const summary = byId(view, "detail-summary");
    assert.equal(summary.tag, "details");
    assert.equal(summary.attrs.open, undefined);
    assert.deepEqual(findAll(summary, (e) => !!e.attrs.name).map((e) => e.attrs.name), ["name", "f:subject", "f:status"]);
    // A required summary field left empty opens it.
    kernel.things[0].data = { subject: "Hello" };
    assert.equal(byId(await shell.render(parseHash("#/store/event-checkin.campaign/c-1")), "detail-summary").attrs.open, "");
    // No link back above the title: the breadcrumb has it.
    assert.deepEqual(byTag(byId(view, "crumbs"), "li").map(textContent), ["Campaigns", "Spring"]);
  });

  test("a View's frame carries the person's light or dark choice; other frames do not", () => {
    assert.equal(withMode("/api/plugins/p1/views/card", "dark"), "/api/plugins/p1/views/card?mode=dark");
    assert.equal(withMode("/api/store/p1.note/n-1/view", "light"), "/api/store/p1.note/n-1/view?mode=light");
    assert.equal(withMode("/api/approvals/a1/samples", "system"), "/api/approvals/a1/samples?mode=system");
    assert.equal(withMode("/api/approvals/a1/content", "dark"), "/api/approvals/a1/content", "a page to publish shows as served");
    assert.equal(withMode("/api/plugins/p1/views/card", "evil"), "/api/plugins/p1/views/card");
    assert.equal(withMode("/api/plugins/p1/views/card", null), "/api/plugins/p1/views/card");
    for (const m of ["light", "dark", "system"]) assert.ok(isPreviewPath(`/api/plugins/p1/views/card?mode=${m}`));
    assert.ok(!isPreviewPath("/api/plugins/p1/views/card?mode=evil"));
    const doc = Object.assign(new FakeDocument(), { documentElement: { getAttribute: (n: string) => (n === "data-mode" ? "dark" : null) } });
    const el = toDom(previewFrame("/api/plugins/p1/views/card", "Card", "plugin-view"), doc as unknown as Document) as unknown as FakeElement;
    assert.equal(el.getAttribute("src"), "/api/plugins/p1/views/card?mode=dark");
    assert.equal(el.getAttribute("sandbox"), "");
  });

  test("the stylesheet: an inset canvas, content up to 1240 px, a board that never wraps, quiet plugin text, and no motion when asked", () => {
    const css = readFileSync(join(root, "src/styles/shell.css"), "utf8");
    assert.match(css, /^\.col \{[^}]*overflow-y: auto;[^}]*border: 1px solid var\(--line\); border-radius: 16px; \}/m);
    assert.match(css, /^\.content \{ max-width: calc\(1240px \+ 64px\);/m);
    assert.match(css, /^\.mbar \{ position: sticky; top: 0;[^}]*min-height: 52px;[^}]*backdrop-filter: blur/m);
    assert.match(css, /^\.kanban \{[^}]*grid-auto-flow: column;[^}]*overflow-x: auto;/m);
    assert.match(css, /^\.lane \{ min-width: 0; \}/m, "a lane has no fill");
    assert.match(css, /^\.card-link::after \{ content: ""; position: absolute; inset: 0;/m);
    const plugin = /^\.plugin-text \{([^}]*)\}/m.exec(css)?.[1] ?? "";
    assert.match(plugin, /border: 1px solid/);
    assert.match(plugin, /repeating-linear-gradient/);
    assert.doesNotMatch(css, /dashed var\(--muted\)/);
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    assert.match(reduced, /transition: none !important; animation: none !important;/);
    assert.match(reduced, /::view-transition-old\(\*\)/);
    assert.match(css, /::view-transition-new\(root\) \{ animation-duration: 180ms; \}/);
    assert.match(css, /font-variant-numeric: tabular-nums/);
  });
});

// Issue #331: the shell reads what is around every page through one cache,
// draws the frame before the counts, builds an approval's card only when it
// is opened, and draws a list's frame before its things.
describe("a faster app (issue #331)", () => {
  const gets = (kernel: FakeKernel, path: string) => kernel.requests.filter((r) => r.split("?")[0] === `GET /api${path}`).length;

  test("no page waits for the approvals badge or the running count, and none reads the approval list for it", async () => {
    const kernel = await createFakeKernel();
    kernel.queueGate(exampleEmailPayload());
    const real = httpClient("http://kernel.test/api", kernel.fetch);
    let lists = 0;
    const counts: ((c: unknown) => void)[] = [];
    const summaries: ((c: unknown) => void)[] = [];
    const filled: VNode[] = [];
    const client = {
      ...real,
      // The counts and the activity summary do not answer yet.
      approvalCounts: () => new Promise((r) => counts.push(r)),
      activitySummary: () => new Promise((r) => summaries.push(r)),
      listApprovals: (f: unknown) => (lists++, real.listApprovals(f as never)),
      listApprovalPage: (f: unknown) => (lists++, real.listApprovalPage(f as never)),
    } as unknown as KernelClient;
    const shell = new Shell(client, () => {}, FORMAT, { fill: (n) => void filled.push(n) });
    for (const hash of ["#/plugins", "#/contacts", "#/settings/business", "#/media", "#/approvals/all"]) {
      const page = await shell.render(parseHash(hash));
      assert.equal(byId(page, "approvals-count").attrs.hidden, "", `${hash}: drawn before the count is known`);
    }
    assert.equal(lists, 1, "only the inbox lists approvals; no page lists them for the badge");
    // The count arrives: the badges alone are put in, by id.
    for (const r of counts) r({ counts: { pending: 3 }, pendingByKind: { email_item: 3 } });
    for (const r of summaries) r({ running: 0, moving: 0, notices: [] });
    await shell.settled();
    assert.deepEqual(filled.map((n) => (n.kind === "text" ? "" : [n.attrs.id, textContent(n)])), [["approvals-count", "3"], ["approvals-count-bar", "3"]]);
    // The next page shows it at once.
    assert.equal(textContent(byId(await shell.render(parseHash("#/plugins")), "approvals-count")), "3");
  });

  test("what every page reads is kept across routes, and read again after a decision (an install is one) or a save", async () => {
    const kernel = await createFakeKernel();
    for (const b of marketingBundles()) kernel.installInline(b.files, b.actions);
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    kernel.requests.length = 0;
    for (const hash of ["#/", "#/plugins", "#/contacts", "#/approvals", "#/store/campaigns.campaign", "#/", "#/plugins"]) await renderSettled(shell, hash);
    assert.deepEqual(["/plugins", "/kinds", "/approvals/counts", "/appearance"].map((p) => gets(kernel, p)), [1, 1, 1, 1], "read once for seven pages, Home and its plugin cards among them");

    const id = kernel.queueGate(exampleEmailPayload());
    const page = await openAll(shell, "#/approvals");
    kernel.requests.length = 0;
    await byId(page, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    await renderSettled(shell, "#/plugins");
    assert.deepEqual(["/plugins", "/kinds", "/approvals/counts"].map((p) => gets(kernel, p)), [1, 1, 1], "read again after the decision");

    kernel.requests.length = 0;
    await renderSettled(shell, "#/plugins");
    assert.equal(gets(kernel, "/plugins"), 0, "kept");
    const form = byId(await shell.render(parseHash("#/store/campaigns.campaign/new")), "store-form");
    await form.on.submit!({ name: "Spring", "f:subject": "Hi", "f:status": "draft" });
    kernel.requests.length = 0;
    await renderSettled(shell, "#/plugins");
    assert.equal(gets(kernel, "/plugins"), 1, "read again after the save");
  });

  test("the cache shares a read in flight, keeps it a short while, never keeps a failure, and is cleared by any call it does not know as a read", async () => {
    let now = 0;
    const cache = new ClientCache({ maxAgeMs: 1000, now: () => now });
    let asked = 0;
    let fail = false;
    const base = {
      listPlugins: async () => {
        asked++;
        if (fail) throw new Error("down");
        return [];
      },
      saveThing: async () => ({}),
      somethingNew: async () => ({}),
    } as unknown as KernelClient;
    const client = cachedClient(base, cache);
    await Promise.all([client.listPlugins(), client.listPlugins()]);
    assert.equal(asked, 1, "one request for two pages asking at once");
    now = 999;
    await client.listPlugins();
    assert.equal(asked, 1);
    now = 1000;
    await client.listPlugins();
    assert.equal(asked, 2, "read again once old");
    const revision = cache.revision;
    await client.saveThing("k", {});
    assert.ok(cache.revision > revision, "a save moves the revision on");
    await client.listPlugins();
    assert.equal(asked, 3, "a save clears it");
    await (client as unknown as { somethingNew: () => Promise<unknown> }).somethingNew();
    await client.listPlugins();
    assert.equal(asked, 4, "a call it does not know clears it");
    fail = true;
    cache.clear();
    await assert.rejects(client.listPlugins());
    fail = false;
    await client.listPlugins();
    assert.equal(asked, 6, "a failure is not kept");
  });

  test("an approval's card is built when its line is opened, from the full ticket read then", async () => {
    const kernel = await createFakeKernel();
    const id = kernel.queueGate(exampleEmailPayload());
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    const closed = byId(await shell.render(parseHash("#/approvals")), `line-${id}`);
    assert.equal(gets(kernel, `/approvals/${id}`), 0, "the list alone: no ticket read in full");
    assert.equal(findAll(closed, (e) => e.attrs.id === `decide-${id}`).length, 0);
    assert.match(textContent(closed), /marketing email to 1 contact/);
    closed.on.toggle!(true);
    const open = byId(await shell.render(parseHash("#/approvals")), `approval-${id}`);
    assert.equal(gets(kernel, `/approvals/${id}`), 1);
    assert.match(textContent(open), /Our spring promo ends soon/);
    assert.equal(byTag(open, "button").filter((b) => b.attrs.value === "approve").length, 1);
  });

  test("a store list draws its header first and fills the list in when its things arrive", async () => {
    const kernel = await createFakeKernel({ seed: false });
    for (const b of marketingBundles()) kernel.installInline(b.files, b.actions);
    kernel.things.push({ id: "c-1", kind: "campaigns.campaign", owner: "core", name: "Spring", data: { subject: "Hi", status: "draft" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    const real = httpClient("http://kernel.test/api", kernel.fetch);
    let release: () => void = () => {};
    const filled: VNode[] = [];
    const client = { ...real, listThings: (k: string) => new Promise((r) => (release = () => r(real.listThings(k)))) } as unknown as KernelClient;
    const shell = new Shell(client, () => {}, FORMAT, { fill: (n) => void filled.push(n) });
    const page = await shell.render(parseHash("#/store/campaigns.campaign"));
    assert.ok(findAll(page, (e) => e.tag === "h1").length > 0, "the header is drawn");
    assert.equal(byId(page, "store-body").attrs["aria-busy"], "true");
    assert.equal(findAll(page, (e) => e.attrs.id === "row-c-1" || e.attrs.id === "store-list").length, 0);
    release();
    await new Promise((r) => setTimeout(r, 20));
    const body = filled.find((n) => n.kind !== "text" && n.attrs.id === "store-body");
    assert.ok(body, "the list is put in by id");
    assert.match(textContent(body!), /Spring/);
  });
  test("Show more follows where the last page ended, so every ticket the badge counts can be reached", async () => {
    const plugin = { name: "promo", displayName: "Promo", version: "1.0.0" };
    const tickets = Array.from({ length: 120 }, (_, i) => asSummary({ approvalId: `t${i}`, state: "pending", scope: "approvals.request", plugin, createdAt: "2026-12-02T10:00:00Z", payload: { kind: "request", title: `T${i}`, items: [] } }));
    const asked: unknown[] = [];
    const client = {
      listApprovalPage: async (f: { limit: number; cursor?: string }) => {
        asked.push(f);
        const from = f.cursor ? Number(f.cursor) : 0;
        const next = from + f.limit < tickets.length ? String(from + f.limit) : null;
        return { approvals: tickets.slice(from, from + f.limit), next };
      },
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const inbox = new ApprovalInbox({ client, onChange() {} });
    const lines = (v: VNode) => findAll(v, (e) => e.tag === "article").length;
    let view = await inbox.render();
    assert.equal(lines(view), 50);
    inbox.more();
    view = await inbox.render();
    assert.equal(lines(view), 100);
    assert.ok(findAll(view, (e) => e.attrs.id === "approvals-more").length === 1);
    inbox.more();
    asked.length = 0;
    view = await inbox.render();
    assert.equal(lines(view), 120, "the last ticket is reached");
    assert.equal(findAll(view, (e) => e.attrs.id === "approvals-more").length, 0, "no Show more on the last page");
    assert.deepEqual(asked.map((f) => (f as { cursor?: string }).cursor ?? null), [null, "50", "100"]);
  });

  test("a closed line shows the card fields the item's kind declares, marked as the plugin's, a long one cut", async () => {
    const kernel = await createFakeKernel();
    const id = kernel.queueGate(exampleEmailPayload());
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    const line = byId(await shell.render(parseHash("#/approvals")), `line-${id}`);
    const fields = findAll(line, (e) => e.tag === "dl" && (e.attrs.class ?? "").split(" ").includes("line-fields"));
    assert.equal(fields.length, 1);
    assert.ok((fields[0].attrs.class ?? "").includes("plugin-text"));
    assert.match(textContent(fields[0]), /Our spring promo ends soon/);
  });

  test("signing out and in as someone else reads everything again and shows nothing of the last user's", async () => {
    const kernel = await createFakeKernel();
    for (const b of marketingBundles()) kernel.installInline(b.files, b.actions);
    const real = httpClient("http://kernel.test/api", kernel.fetch);
    let who: "a" | "b" | null = "a";
    const userOf = (w: "a" | "b") => ({ id: `u-${w}`, email: `${w}@example.test`, name: w.toUpperCase(), role: "owner", createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false });
    const pluginsOf = (w: "a" | "b") => [{ name: `plugin-of-${w}`, displayName: `Plugin of ${w.toUpperCase()}`, version: "1.0.0" }];
    let pluginReads = 0;
    const client = {
      ...real,
      me: async () => (who ? userOf(who) : Promise.reject(new KernelApiError(401, "auth.required", "Sign in."))),
      listPlugins: async () => {
        pluginReads++;
        if (!who) throw new KernelApiError(401, "auth.required", "Sign in.");
        return pluginsOf(who);
      },
      getPluginUi: async (name: string) => ({ name, displayName: name, version: "1", ui: { contractVersion: "0.7", pages: [] } }),
    } as unknown as KernelClient;
    const shell = new Shell(client, () => {}, FORMAT);
    const a = await renderSettled(shell, "#/plugins");
    assert.match(textContent(a), /Plugin of A/);
    assert.equal(pluginReads, 1);
    // A signs out elsewhere, B signs in.
    who = "b";
    const b = await renderSettled(shell, "#/plugins");
    assert.ok(pluginReads >= 2, "read again for B");
    assert.doesNotMatch(textContent(b), /Plugin of A/);
    assert.match(textContent(b), /Plugin of B/);
  });

  test("a session that ended (a 401) clears what was kept and the page asks for sign-in", async () => {
    const kernel = await createFakeKernel();
    const real = httpClient("http://kernel.test/api", kernel.fetch);
    let signedIn = true;
    let pluginReads = 0;
    const client = {
      ...real,
      me: async () => (signedIn ? real.me() : Promise.reject(new KernelApiError(401, "auth.required", "Sign in."))),
      listPlugins: async () => {
        pluginReads++;
        if (!signedIn) throw new KernelApiError(401, "auth.required", "Sign in.");
        return real.listPlugins();
      },
    } as unknown as KernelClient;
    const cache = new ClientCache();
    const shell = new Shell(client, () => {}, FORMAT, { cache });
    await renderSettled(shell, "#/plugins");
    const kept = pluginReads;
    const revision = cache.revision;
    signedIn = false;
    const page = await shell.render(parseHash("#/plugins"));
    assert.ok(findAll(page, (e) => e.attrs.id === "form-sign-in").length === 1, "the sign-in form");
    assert.ok(cache.revision > revision, "the 401 cleared the cache");
    signedIn = true;
    await renderSettled(shell, "#/plugins");
    assert.ok(pluginReads > kept, "read again once signed in");
  });
});

// Issue #376: a long list of websites folds to one line per domain.
describe("websites on the install and upgrade cards (issue #376)", () => {
  const withHosts = (hosts: string[], version: string) => {
    const files = withCredential({}, version);
    const m = JSON.parse(files["manifest.json"]);
    m.http = { allowedHosts: hosts };
    files["manifest.json"] = JSON.stringify(m, null, 2);
    return files;
  };
  const region = (n: number) => Array.from({ length: n }, (_, i) => `r${i}.s3.example.com`);
  const isFold = (e: VElement) => e.tag === "details" && byTag(e, "summary").some((s) => textContent(s).includes("addresses"));
  const folds = (v: VNode) => findAll(v, isFold);
  const badges = (v: VNode) => findAll(v, (e) => e.attrs.class === "badge state-pending");

  test("groups by domain with a rule, not a list of providers", () => {
    assert.equal(registrableDomain("s3.example.com"), "example.com");
    assert.equal(registrableDomain("*.s3.example.com"), "example.com");
    assert.equal(registrableDomain("example.com"), "example.com");
    assert.equal(registrableDomain("api.example.com:8443"), "example.com");
    assert.equal(registrableDomain("*.example.com:8443"), "example.com");
    assert.equal(registrableDomain("a.b.example.co.uk"), "example.co.uk");
    assert.deepEqual(groupHosts(["a.example.com", "x.other.test", "b.example.com"]), [
      { domain: "example.com", hosts: ["a.example.com", "b.example.com"] },
      { domain: "other.test", hosts: ["x.other.test"] },
    ]);
  });

  test("an IP address is its own group, never merged with another", () => {
    assert.equal(registrableDomain("10.0.1.5"), "10.0.1.5");
    assert.equal(registrableDomain("192.168.1.5:8080"), "192.168.1.5");
    assert.equal(registrableDomain("[2001:db8::1]:8443"), "[2001:db8::1]:8443");
    assert.equal(registrableDomain("2001:db8::1"), "2001:db8::1");
    assert.deepEqual(groupHosts(["10.0.1.5", "192.168.1.5"]).map((g) => g.domain), ["10.0.1.5", "192.168.1.5"]);
  });

  test("many addresses show one line per domain with a count, and the exact list inside", () => {
    const view = bundleView(null, withHosts([...region(14), "api.other.test"], "1.0.0"));
    const [fold] = folds(view);
    assert.match(textContent(byTag(fold, "summary")[0]), /^example\.com, 14 addresses$/);
    assert.equal(fold.attrs.open, undefined, "closed when nothing is new");
    assert.deepEqual(byTag(fold, "code").slice(1).map(textContent), region(14));
    assert.ok(textContent(view).includes("api.other.test"));
    assert.equal(folds(view).length, 1);
  });

  test("a first install shows no new badge", () => {
    const view = bundleView(null, withHosts(region(6), "1.0.0"));
    assert.equal(badges(view).length, 0);
    assert.equal(folds(view)[0].attrs.open, undefined);
  });

  test("a new address opens its domain's fold and is badged", () => {
    const installed = withHosts(region(5), "1.0.0");
    const view = bundleView(installed, withHosts([...region(5), "r9.s3.example.com", "a.other.test", "b.other.test"], "1.1.0"));
    const all = folds(view);
    assert.equal(all.length, 2);
    assert.equal(all[0].attrs.open, "", "the domain with a new address is open");
    assert.equal(all[1].attrs.open, "", "other.test has two new addresses");
    assert.equal(badges(all[0]).length, 1);
    assert.equal(badges(view).length, 3);
  });

  test("a domain with no new address stays closed beside one that has", () => {
    const installed = withHosts([...region(5), "a.other.test", "b.other.test"], "1.0.0");
    const view = bundleView(installed, withHosts([...region(5), "a.other.test", "b.other.test", "c.other.test"], "1.1.0"));
    const all = folds(view);
    assert.deepEqual(all.map((f) => f.attrs.open), [undefined, ""]);
  });

  test("a short list stays a plain list", () => {
    const view = bundleView(null, withHosts(["a.example.com", "b.example.com", "c.example.com"], "1.0.0"));
    assert.equal(folds(view).length, 0);
    assert.match(textContent(view), /Websites it can reach[\s\S]*a\.example\.com[\s\S]*b\.example\.com[\s\S]*c\.example\.com/);
    const list = hostList(["a.example.com", "b.example.com", "c.example.com"]);
    assert.deepEqual(byTag(list, "li").map(textContent), ["a.example.com", "b.example.com", "c.example.com"]);
    assert.equal(byTag(list, "details").length, 0);
  });
});

// Issue #454: Plugins and Settings are menu areas drawn by the code that
// draws the plugins' areas; their pages are entries, and no tab bar is left.
describe("the Plugins and Settings areas", () => {
  async function menuFor(role: "owner" | "marketer" | "staff", closed: string[] = []) {
    const kernel = await createFakeKernel({ seed: false, role });
    for (const b of marketingBundles()) kernel.installInline(b.files, b.actions);
    const memory = new Map<string, string>([["opensignoff.closedAreas", JSON.stringify(closed)]]);
    const areas = areaStore({ getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => void memory.set(k, v) });
    return new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT, { areas });
  }
  // An area as the menu draws it: its button, its list and the entries' text and links.
  const area = (page: VNode, key: string) => {
    const found = findAll(page, (e) => e.attrs.id === `nav-section-${key}`)[0];
    if (!found) return null;
    const button = byId(found, `area-${key}`);
    const list = byId(found, `nav-area-${key}`);
    return {
      node: found,
      button,
      open: button.attrs["aria-expanded"] === "true" && list.attrs.hidden === undefined,
      // An entry's text is its label; a plugin's icon tile (its initials) is beside it.
      entries: byTag(list, "li").map((li) => (li.attrs.class === "group" ? `[${textContent(findAll(li, (e) => e.attrs.class === "navlabel")[0])}]` : `${textContent(findAll(li, (e) => e.attrs.class === "lab")[0] ?? li)} ${byTag(li, "a")[0].attrs.href}`)),
    };
  };
  const SETTINGS_OWNER = ["Business #/settings/business", "Sending limits #/settings/sending", "Appearance #/settings/appearance", "Team #/team", "Sign-in #/settings/signin", "AI apps #/tokens", "Backups #/settings/backups"];
  const PLUGIN_SETTINGS = ["[Plugin settings]", "Audiences #/settings/plugin/audiences/setup"];
  const PLUGINS = ["Installed #/plugins", "Catalog #/catalog"];

  test("the entries by role: an Owner sees every settings page, a Marketer Sending limits and the plugins' pages, Staff no Settings", async () => {
    const owner = await (await menuFor("owner")).render(parseHash("#/"));
    assert.deepEqual(area(owner, "settings")?.entries, [...SETTINGS_OWNER, ...PLUGIN_SETTINGS]);
    assert.deepEqual(area(owner, "plugins")?.entries, PLUGINS);
    const marketer = await (await menuFor("marketer")).render(parseHash("#/"));
    assert.deepEqual(area(marketer, "settings")?.entries, ["Sending limits #/settings/sending", ...PLUGIN_SETTINGS]);
    assert.deepEqual(area(marketer, "plugins")?.entries, PLUGINS);
    const staff = await (await menuFor("staff")).render(parseHash("#/"));
    assert.equal(area(staff, "settings"), null);
    assert.deepEqual(area(staff, "plugins")?.entries, PLUGINS);
    // The same parts as a plugin's area: button, icon, label, chevron; Plugins then Settings, last in the menu.
    const own = area(owner, "settings")!;
    assert.deepEqual(own.button.attrs, { type: "button", class: "gh", id: "area-settings", value: "settings", "aria-expanded": "true", "aria-controls": "nav-area-settings" });
    assert.deepEqual(byTag(own.button, "span").map((e) => e.attrs.class), ["ic ic-sliders", "lab navlabel", "ic ic-chev"]);
    assert.equal(byTag(area(owner, "plugins")!.button, "span")[0].attrs.class, "ic ic-puzzle");
    const ids = findAll(byId(owner, "sidebar"), (e) => /^nav-section-/.test(e.attrs.id ?? "")).map((e) => e.attrs.id);
    assert.deepEqual(ids, ["nav-section-contacts", "nav-section-0", "nav-section-plugins", "nav-section-settings"]);
    // The phone's slide-in menu is the same #sidebar.
    assert.equal(byId(owner, "menu-button").attrs["aria-controls"], "sidebar");
  });

  test("open unless closed in this browser, and always open while one of its pages is open", async () => {
    const shell = await menuFor("owner", ["settings", "plugins"]);
    const home = await shell.render(parseHash("#/"));
    assert.equal(area(home, "settings")!.open, false);
    assert.equal(area(home, "plugins")!.open, false);
    for (const [hash, key, entry] of [["#/tokens", "settings", "#/tokens"], ["#/settings/plugin/audiences/setup", "settings", "#/settings/plugin/audiences/setup"], ["#/catalog", "plugins", "#/catalog"], ["#/plugins/audiences", "plugins", "#/plugins"]]) {
      const page = await shell.render(parseHash(hash));
      const a = area(page, key)!;
      assert.equal(a.open, true, hash);
      assert.equal(area(page, key === "settings" ? "plugins" : "settings")!.open, false, hash);
      assert.deepEqual(findAll(byId(page, "sidebar"), (e) => e.attrs["aria-current"] === "page").map((e) => e.attrs.href), [entry], hash);
    }
    const open = await (await menuFor("owner")).render(parseHash("#/"));
    assert.equal(area(open, "settings")!.open, true);
  });

  test("no tab bar on the settings and plugins screens; the breadcrumb is the area and the page", async () => {
    const shell = await menuFor("owner");
    const pages: [string, string[]][] = [
      ["#/settings/business", ["Settings", "Business"]],
      ["#/settings/sending", ["Settings", "Sending limits"]],
      ["#/settings/appearance", ["Settings", "Appearance"]],
      ["#/team", ["Settings", "Team"]],
      ["#/settings/signin", ["Settings", "Sign-in"]],
      ["#/tokens", ["Settings", "AI apps"]],
      ["#/settings/backups", ["Settings", "Backups"]],
      ["#/settings/plugin/audiences/setup", ["Settings", "Audiences"]],
      ["#/plugins", ["Plugins", "Installed"]],
      ["#/catalog", ["Plugins", "Catalog"]],
    ];
    for (const [hash, crumbs] of pages) {
      const page = await shell.render(parseHash(hash));
      const content = byId(page, "content");
      assert.equal(findAll(content, (e) => (e.attrs.class ?? "").split(" ").some((c) => c === "tabs" || c === "tab" || c === "tab-group")).length, 0, hash);
      assert.equal(findAll(page, (e) => ["settings-tabs", "settings-plugin-tabs", "plugins-tab-installed", "plugins-tab-catalog"].includes(e.attrs.id ?? "")).length, 0, hash);
      assert.deepEqual(byTag(byId(page, "crumbs"), "li").map(textContent), crumbs, hash);
    }
    // A plugin's own page: Plugins, Installed (a link back), then the plugin.
    const own = await shell.render(parseHash("#/plugins/audiences"));
    assert.deepEqual(byTag(byId(own, "crumbs"), "li").map(textContent), ["Plugins", "Installed", "Audiences"]);
    assert.equal(byTag(byId(own, "crumbs"), "a")[0].attrs.href, "#/plugins");
    // The stylesheet keeps no rule for the removed tab groups.
    assert.doesNotMatch(readFileSync(join(root, "src/styles/shell.css"), "utf8"), /\.tab-group/);
  });

  test("the command palette still lists every page of both areas", async () => {
    const shell = await menuFor("owner");
    await shell.render(parseHash("#/"));
    const items = (await shell.paletteItems())!;
    for (const [label, hint] of [["Installed", "Plugins"], ["Catalog", "Plugins"], ["Team", "Settings"], ["Audiences", "Settings"]]) assert.ok(items.some((i) => i.label === label && i.hint === hint), label);
  });
});
