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
import { ApprovalInbox, bundleView, canApprove, consentLines, payloadView } from "../src/shell/approvals.ts";
import { formatValue } from "../src/shell/format.ts";
import { httpClient, KernelApiError, type KernelClient } from "../src/shell/client.ts";
import { diffLines, hunks } from "../src/shell/diff.ts";
import { toDom } from "../src/shell/dom.ts";
import { formInput, PluginView } from "../src/shell/plugin-view.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { checkComponent, checkUi, type FormDef } from "../src/shell/ui.ts";
import { findAll, h, safeUrl, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { SCOPES } from "../contract/v0/validate.ts";
import { createFakeKernel, exampleUpgrade, readExampleBundle, type FakeKernel } from "./fixtures/fake-kernel.ts";
import { startKernel } from "./harness.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const FORMAT = { locale: "en-US", timeZone: "UTC" };
const salonUi = () => JSON.parse(readExampleBundle("salon-walkin")["ui.json"]);
const consentOf = (name: string) => SCOPES.find((s) => s.name === name)!.consent;

const byTag = (n: VNode, tag: string) => findAll(n, (e) => e.tag === tag);
const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};
const tableRows = (table: VElement) => byTag(byTag(table, "tbody")[0], "tr").map((tr) => byTag(tr, "td").map(textContent));

async function setup(): Promise<{ kernel: FakeKernel; client: KernelClient; shell: Shell; renders: { n: number } }> {
  const kernel = await createFakeKernel();
  const client = httpClient("http://kernel.test/api", kernel.fetch);
  const renders = { n: 0 };
  const shell = new Shell(client, () => void renders.n++, FORMAT);
  return { kernel, client, shell, renders };
}

const CHECK_IN = { name: "Ana Example", phone: "5550101", email: "", service: "gel", shade: "Ruby red" };

describe("ui.json validation", () => {
  test("the salon-walkin ui.json passes and every component is renderable", () => {
    const checked = checkUi(salonUi());
    assert.ok(checked.ok);
    assert.deepEqual(checked.pages.map((p) => p.id), ["front-desk", "history"]);
    assert.deepEqual(checked.pages.flatMap((p) => p.components.map((c) => c.ok && c.def.type)), ["StatCard", "Form", "Kanban", "DataTable", "ApprovalCard"]);
  });

  test("an unknown component becomes an error with its type as text, and the rest of the page still renders", async () => {
    const ui = salonUi();
    ui.pages[0].components.splice(1, 0, { type: "<img src=x onerror=alert(1)>", id: "evil" }, { type: "constructor", id: "proto" });
    const { client } = await setup();
    const view = new PluginView({ client, plugin: { name: "salon-walkin", displayName: "Salon walk-ins", version: "1.1.0", ui }, onChange() {}, format: FORMAT });
    const page = await view.render("front-desk");
    const text = textContent(page);
    assert.match(text, /Unknown component type "<img src=x onerror=alert\(1\)>"/);
    assert.match(text, /Unknown component type "constructor"/);
    assert.ok(byId(page, "form-check-in"), "the valid form still renders");
    // The hostile type exists only inside text nodes, never as an element.
    assert.equal(findAll(page, (e) => e.tag === "img").length, 0);
  });

  test("a known component that breaks its schema is refused with the schema problem", () => {
    const bad = checkComponent({ type: "Form", id: "x", action: "checkIn", fields: [], onSubmit: "alert(1)" });
    assert.equal(bad.ok, false);
    assert.ok(!bad.ok && bad.problems.some((p) => /fields/.test(p)));
    assert.ok(!bad.ok && bad.problems.some((p) => /onSubmit/.test(p)));
  });

  test("a document with a bad envelope renders nothing but the error", async () => {
    const { client } = await setup();
    const view = new PluginView({ client, plugin: { name: "salon-walkin", displayName: "Salon", version: "1", ui: { contractVersion: "9", pages: "no" } }, onChange() {} });
    const page = await view.render();
    assert.match(textContent(page), /ui\.json is not valid/);
    assert.equal(byTag(page, "form").length, 0);
  });
});

describe("salon-walkin round trip", () => {
  test("check-in form submits, then the history table shows the row", async () => {
    const { kernel, shell, renders } = await setup();
    const before = await shell.render(parseHash("#/plugins/salon-walkin/history"));
    assert.deepEqual(tableRows(byId(before, "table-visits")), [["Nothing here yet."]]);

    const front = await shell.render(parseHash("#/plugins/salon-walkin/front-desk"));
    assert.equal(textContent(byId(front, "stat-today")), "Walk-ins today0");
    const form = byId(front, "form-check-in");
    assert.ok(form.on.submit);
    // Same call the DOM applier makes on submit.
    await form.on.submit!({ ...CHECK_IN, name: "<b>Ana</b> Example" });
    assert.equal(renders.n, 1, "the page asked to be rendered again");

    const after = await shell.render(parseHash("#/plugins/salon-walkin/front-desk"));
    assert.match(textContent(byId(after, "form-check-in")), /Saved\./);
    assert.equal(textContent(byId(after, "stat-today")), "Walk-ins today1");
    assert.match(textContent(byId(after, "kanban-chairs")), /Waiting \(1\)<b>Ana<\/b> Example/);

    const history = await shell.render(parseHash("#/plugins/salon-walkin/history"));
    const rows = tableRows(byId(history, "table-visits"));
    assert.equal(rows.length, 1);
    const [when, client, service, shade] = rows[0];
    assert.match(when, /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}/);
    // Markup typed into the form is shown as the literal text.
    assert.equal(client, "<b>Ana</b> Example");
    assert.equal(service, "gel");
    assert.equal(shade, "Ruby red");
    assert.equal(byTag(byId(history, "table-visits"), "b").length, 0);
    assert.equal(kernel.workflows.length, 1);
    assert.equal(kernel.workflows[0].name, "aftercare");
  });

  test("a Kanban move sends the row's own integer id", async () => {
    const { shell } = await setup();
    await byId(await shell.render(parseHash("#/plugins/salon-walkin/front-desk")), "form-check-in").on.submit!(CHECK_IN);
    const page = await shell.render(parseHash("#/plugins/salon-walkin/front-desk"));
    const move = findAll(byId(page, "kanban-chairs"), (e) => e.tag === "form")[0];
    await move.on.submit!({ to: "in_chair" });
    const after = textContent(byId(await shell.render(parseHash("#/plugins/salon-walkin/front-desk")), "kanban-chairs"));
    assert.match(after, /Waiting \(0\)/);
    assert.match(after, /In the chair \(1\)Ana Example/);
    assert.doesNotMatch(after, /must be/);
  });

  test("input the kernel rejects is reported on the form and the typed values are kept", async () => {
    const { shell } = await setup();
    await byId(await shell.render(parseHash("#/plugins/salon-walkin/front-desk")), "form-check-in").on.submit!({ ...CHECK_IN, phone: "12" });
    const page = await shell.render(parseHash("#/plugins/salon-walkin/front-desk"));
    const form = byId(page, "form-check-in");
    assert.match(textContent(form), /does not match the action's inputSchema/);
    assert.match(textContent(form), /\/phone/);
    assert.equal(byId(page, "f-check-in-shade").attrs.value, "Ruby red");
    assert.equal(textContent(byId(page, "stat-today")), "Walk-ins today0");
  });

  test("missing required fields are caught before the kernel is called", () => {
    const def = salonUi().pages[0].components[1] as FormDef;
    const { input, problems } = formInput(def, { name: " ", phone: "5550101", service: "nails", shade: "x" });
    assert.deepEqual(problems, ["Name is required.", "Service: choose one of the listed options."]);
    assert.equal(input.email, undefined, "empty optional fields are left out");
  });

  test("the DOM applier builds text nodes only and its submit path reaches the kernel", async () => {
    const { shell } = await setup();
    const front = await shell.render(parseHash("#/plugins/salon-walkin/front-desk"));
    const doc = new FakeDocument();
    const dom = toDom(front, doc as unknown as Document) as unknown as FakeElement;
    const form = dom.find((e) => e.getAttribute("id") === "form-check-in")!;
    for (const control of form.controls()) control.value = String((CHECK_IN as Record<string, string>)[control.name] ?? "");
    await form.dispatch("submit", { submitter: null });
    const history = await shell.render(parseHash("#/plugins/salon-walkin/history"));
    assert.equal(tableRows(byId(history, "table-visits"))[0][1], "Ana Example");
    assert.equal(doc.htmlWrites, 0);
  });
});

describe("approval inbox", () => {
  test("a contact message shows the exact text and recipient, and approval sends it", async () => {
    const { kernel, client, shell } = await setup();
    await client.runAction("salon-walkin", "checkIn", { name: "Ana Example", phone: "5550101", service: "gel", shade: "Ruby red" });
    const contactId = (kernel.workflows[0].input as { contactId: string }).contactId;
    const { approvalId } = (await client.runAction("salon-walkin", "sendAftercare", { contactId })) as { approvalId: string };

    const inbox = await shell.render(parseHash("#/approvals"));
    const card = byId(inbox, `approval-${approvalId}`);
    const worker = readExampleBundle("salon-walkin")["worker.ts"];
    const body = worker.match(/aftercare: "([^"]+)"/)![1];
    assert.equal(textContent(byTag(card, "pre")[0]), body);
    assert.match(textContent(card), /Text message to Ana Example/);
    assert.match(textContent(card), /Ana Example, 5550101/);
    assert.match(textContent(card), /notify\.contact/);

    const form = byId(card, `decide-${approvalId}`);
    await form.on.submit!({ decision: "request_changes", comment: "" });
    assert.match(textContent(byId(await shell.render(parseHash("#/approvals")), `approval-${approvalId}`)), /Say what should change/);
    assert.equal(kernel.sent.length, 0);

    await form.on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.sent.length, 1);
    assert.equal((kernel.sent[0].payload as { message: { body: string } }).message.body, body);
    const after = await shell.render(parseHash("#/approvals"));
    assert.equal(findAll(after, (e) => e.attrs.id === `approval-${approvalId}`).length, 0, "no longer waiting");
    assert.match(textContent(byId(await shell.render(parseHash("#/approvals/all")), `approval-${approvalId}`)), /Approved/);
  });

  test("a plugin update shows the real diff and consent text from scopes.json", () => {
    const installed = readExampleBundle("salon-walkin");
    const view = bundleView(installed, exampleUpgrade(installed));
    const text = textContent(view);
    assert.match(text, /salon-walkin 1\.1\.0 to 1\.2\.0/);
    assert.ok(text.includes(consentOf("crm.timeline.read")));
    assert.ok(!text.includes("This bundle does not pass"), text.slice(0, 400));
    const diff = byTag(view, "ins").map(textContent).join("");
    assert.ok(diff.includes("+ ALTER TABLE visits ADD COLUMN notes TEXT;"));
    assert.ok(diff.includes("use cuticle oil twice a day."));
    assert.ok(byTag(view, "del").map(textContent).join("").includes("use cuticle oil daily."));
  });

  test("the update's approve button says how many permissions it grants", async () => {
    const { shell } = await setup();
    const inbox = await shell.render(parseHash("#/approvals"));
    const buttons = byTag(inbox, "button").map(textContent);
    assert.ok(buttons.includes("Approve and grant 1 new permission"), buttons.join(" | "));
  });

  test("an install lists every permission once with its consent text; implied reads are folded", () => {
    const view = bundleView(null, readExampleBundle("salon-walkin"));
    const items = findAll(view, (e) => e.attrs.class === "scope").map(textContent);
    assert.deepEqual(consentLines(["crm.contacts.read", "crm.contacts.write"]), ["crm.contacts.write"]);
    for (const s of ["crm.contacts.write", "crm.timeline.write", "events.emit", "workflows.run", "notify.contact"]) {
      assert.ok(items.some((i) => i.includes(consentOf(s))), s);
    }
    assert.ok(!items.some((i) => i.includes(consentOf("crm.contacts.read"))));
    assert.ok(items.find((i) => i.includes("notify.contact"))!.includes("each use waits for your approval"));
    assert.match(textContent(view), /aftercare: wait 24 hours, then run sendAftercare/);
  });

  test("an invalid bundle is flagged", () => {
    const next = readExampleBundle("salon-walkin");
    next["schema.sql"] = "CREATE TABLE x (y);";
    assert.match(textContent(bundleView(null, next)), /does not pass the contract validator[\s\S]*bundle\.schema-sql/);
  });

  test("request items: links only for http(s), assets as images, diff as lines", () => {
    const view = payloadView({
      kind: "request",
      title: "t",
      items: [
        { kind: "link", label: "bad", url: "javascript:alert(1)" },
        { kind: "link", label: "good", url: "https://example.com/x" },
        { kind: "asset", label: "Banner", assetId: "a", url: "/api/assets/a", contentType: "image/png" },
        { kind: "diff", label: "Headline", before: "Old", after: "New" },
      ],
    });
    const links = byTag(view, "a").map((a) => a.attrs.href);
    assert.ok(!links.includes("javascript:alert(1)"));
    assert.ok(links.includes("https://example.com/x"));
    assert.ok(textContent(view).includes("javascript:alert(1)"), "shown as text");
    assert.equal(byTag(view, "img")[0].attrs.src, "/api/assets/a");
    assert.equal(textContent(byTag(view, "ins")[0]), "+ New\n");
  });

  test("seeded http request shows the full request and labels the plugin's reason", async () => {
    const { shell } = await setup();
    const text = textContent(await shell.render(parseHash("#/approvals")));
    assert.match(text, /POST https:\/\/api\.example\.com\/v1\/posts\ncontent-type: application\/json\n\n\{"text"/);
    assert.match(text, /The plugin's stated reason \(written by the plugin\): Publish the approved holiday post\./);
  });

  test("the plugin page ApprovalCard lists the messages the plugin queued, not its own update", async () => {
    const { kernel, client, shell } = await setup();
    await client.runAction("salon-walkin", "checkIn", { name: "Ana Example", phone: "5550101", service: "gel", shade: "Ruby red" });
    const contactId = (kernel.workflows[0].input as { contactId: string }).contactId;
    await client.runAction("salon-walkin", "sendAftercare", { contactId });
    const card = textContent(byId(await shell.render(parseHash("#/plugins/salon-walkin/history")), "approvals-pending-messages"));
    assert.match(card, /Text message to Ana Example/);
    assert.doesNotMatch(card, /Update Salon walk-ins/);
  });

  test("an approval that cannot be shown does not take down the inbox and offers no Approve", async () => {
    const good = { approvalId: "ok1", state: "pending", scope: "approvals.request", plugin: { name: "p", displayName: "P", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload: { kind: "request", title: "Fine", items: [] } };
    const broken = { ...good, approvalId: "bad1", scope: "notify.contact", payload: { kind: "contact_message", message: { contactId: "c", channel: "sms", body: "hi" } } };
    const unknown = { ...good, approvalId: "odd1", payload: { kind: "publish_everything" } };
    let decided: string[] = [];
    const client = {
      listApprovals: async () => [broken, unknown, good],
      decide: async (id: string, d: string) => {
        decided.push(`${id}:${d}`);
        return good;
      },
    } as unknown as KernelClient;
    const inbox = new ApprovalInbox({ client, onChange() {} });
    const view = await inbox.render();
    const buttonsOf = (id: string) => byTag(byId(view, `approval-${id}`), "button").map((b) => b.attrs.value);
    assert.match(textContent(byId(view, "approval-bad1")), /cannot be shown/);
    assert.deepEqual(buttonsOf("bad1"), ["request_changes", "reject"]);
    assert.deepEqual(buttonsOf("odd1"), ["request_changes", "reject"]);
    assert.deepEqual(buttonsOf("ok1"), ["approve", "request_changes", "reject"]);
    // A forged approve for a hidden item is refused before the kernel.
    await inbox.decide("bad1", { decision: "approve", comment: "" });
    assert.deepEqual(decided, []);
    await inbox.decide("bad1", { decision: "reject", comment: "" });
    assert.deepEqual(decided, ["bad1:reject"]);
  });

  test("an update that fails the validator offers no Approve", () => {
    const installed = readExampleBundle("salon-walkin");
    const broken = { ...exampleUpgrade(installed), "schema.sql": "CREATE TABLE x (y);" };
    assert.equal(canApprove({ kind: "plugin_upgrade", installed, next: broken }), false);
    assert.equal(canApprove({ kind: "plugin_upgrade", installed, next: exampleUpgrade(installed) }), true);
    assert.equal(canApprove({ kind: "plugin_install", next: installed }), true);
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
    assert.deepEqual(parseHash("#/plugins/salon-walkin/history"), { kind: "plugin", plugin: "salon-walkin", page: "history" });
    assert.deepEqual(parseHash("#/plugins/salon-walkin/"), { kind: "plugin", plugin: "salon-walkin", page: undefined });
    assert.deepEqual(parseHash("#/approvals/all"), { kind: "approvals", filter: "all" });
    assert.equal(parseHash("#/plugins/..%2F/x").kind, "not-found");
    assert.equal(parseHash("#/plugins/salon-walkin/%E0").kind, "not-found");
  });

  test("the node tree refuses script tags and handler attributes; URLs are filtered", () => {
    assert.throws(() => h("script"), /not allowed/);
    assert.throws(() => h("div", { onclick: "x" }), /not allowed/);
    assert.throws(() => h("div", { style: "x" }), /not allowed/);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "//evil.example", "/\\evil.example", "vbscript:x"]) assert.equal(safeUrl(bad), false, bad);
    for (const good of ["/api/assets/a", "https://example.com", "#/approvals"]) assert.equal(safeUrl(good), true, good);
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
    const html = readFileSync(join(root, "dist/index.html"), "utf8");
    assert.match(html, /<main id="app"/);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 1);
    for (const [, attrs, body] of scripts) {
      assert.match(attrs, /src="\/_astro\/[^"]+\.js"/);
      assert.equal(body.trim(), "");
    }
    assert.doesNotMatch(html, /<style/);
    const js = readdirSync(join(root, "dist/_astro")).filter((f) => f.endsWith(".js"));
    assert.ok(js.length >= 1);
    for (const f of js) assert.doesNotMatch(readFileSync(join(root, "dist/_astro", f), "utf8"), /innerHTML|insertAdjacentHTML|document\.write/);
    assert.match(readFileSync(join(root, "dist/_headers"), "utf8"), /Content-Security-Policy: default-src 'self'; script-src 'self'/);
  });

  test("the Worker serves the shell through its assets binding", async () => {
    assert.ok(existsSync(join(root, "dist/index.html")), "run the build first");
    const kernel = await startKernel({ spikeRoutes: false });
    try {
      const res = await fetch(new URL("/", kernel.url));
      assert.equal(res.status, 200);
      assert.match(await res.text(), /<main id="app"/);
      assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self'/);
      // Routes that are not files still reach the Worker.
      assert.equal((await kernel.get("/spike/compile")).status, 404);
    } finally {
      await kernel.stop();
    }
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
