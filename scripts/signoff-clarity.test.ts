// Issue #324: sign-off and panel clarity. A thing that opens on a plugin's
// panel keeps the app's own header (its name, where its approval stands,
// Save and Delete) above the tabs; no experience passes for the app's own
// tab or view mode; a send card shows the purpose, the sender and link
// tracking before the previews; a flow email's plain text opens when it
// should be read; the install and update cards show trigger events in plain
// words and mark the ones an update adds; the validator checks the read
// scopes of every event a kind lists.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bundleView, itemSendParts, TEXT_COMPARE_MAX, textDiffersFromHtml } from "../src/shell/approvals.ts";
import { httpClient, type EmailItemPayload, type ExperienceInfo } from "../src/shell/client.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { validateBundle, validateUpgrade, type Bundle } from "../contract/v0/validate.ts";
import { createFakeKernel, exampleEmailPayload } from "./fixtures/fake-kernel.ts";
import { FROZEN, mail } from "./fixtures/example-flow.ts";

const byId = (n: VNode, id: string) => findAll(n, (e) => e.attrs.id === id)[0];
const ids = (n: VNode) => findAll(n, () => true).map((e) => e.attrs.id);
const before = (n: VNode, a: (e: VElement) => boolean, b: (e: VElement) => boolean) => {
  const all = findAll(n, () => true);
  const i = all.findIndex(a);
  const j = all.findIndex(b);
  assert.ok(i >= 0 && j >= 0, "both are on the screen");
  return i < j;
};

// A plugin with an approvable flow kind that opens on its flowchart panel.
function flowBundle(o: { version?: string; events?: string[]; scopes?: string[]; title?: string; cardFields?: string[] } = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "auto",
      displayName: "Automations",
      version: o.version ?? "1.0.0",
      description: "Flows.",
      author: { name: "morshedgit" },
      scopes: o.scopes ?? ["store.write", "gate.send", "crm.contacts.read"],
      store: {
        kinds: [
          {
            name: "flow",
            title: "Flow",
            plural: "Flows",
            fields: [
              { name: "trigger", title: "Trigger", type: "json", required: true },
              { name: "flow", title: "Flow", type: "json", required: true },
            ],
            approval: { purpose: "transactional", card: { fields: o.cardFields ?? [] }, on: { events: o.events ?? ["crm.contact.created", "crm.contact.tagged"], field: "trigger" }, flow: "flow" },
            detail: { panel: "flowchart" },
          },
          { name: "tpl", title: "Template", plural: "Templates", fields: [{ name: "subject", title: "Subject", type: "text" }, { name: "html", title: "HTML", type: "html" }, { name: "text", title: "Text", type: "longtext" }] },
        ],
      },
      actions: [],
      experiences: [{ id: "flowchart", title: o.title ?? "Flowchart", mount: "thing.panel", kind: "flow" }],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": "export default { actions: {} };",
    "experiences/flowchart.js": "opensignoff.ready();",
  };
}

describe("a thing that opens on its detail.panel (issue #324)", () => {
  const FLOWCHART: ExperienceInfo = { plugin: "auto", displayName: "Automations", id: "flowchart", title: "Flowchart", mount: "thing.panel", kind: "auto.flow" };

  async function shellWith(state: "approved" | "pending" | null) {
    const kernel = await createFakeKernel({ seed: false });
    kernel.installInline(flowBundle(), {});
    (kernel.things as unknown as unknown[]).push({ id: "t-1", kind: "auto.flow", owner: "auto", name: "Welcome series", data: { trigger: { event: "crm.contact.created", filter: "*" }, flow: { steps: [] } }, revision: 1, updatedAt: "2026-12-16T00:00:00.000Z", updatedBy: null });
    if (state) (kernel.approvals as unknown as Record<string, unknown>[]).push({ approvalId: "apr-1", state, scope: "gate.send", plugin: { name: "auto", displayName: "Automations", version: "1.0.0" }, createdAt: "2026-12-16T00:00:00.000Z", payload: { kind: "email_item", item: { id: "t-1" } } });
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/api/experiences")) return Response.json({ experiences: [FLOWCHART] });
      return kernel.fetch(input as unknown as string, init);
    };
    return new Shell(httpClient("http://kernel.test/api", fetcher as typeof fetch), () => {}, { locale: "en-US", timeZone: "UTC" });
  }

  test("the app's header (name, approval state, Save, Delete) stays above the tabs, and the panel's title is not the page title", async () => {
    const shell = await shellWith("approved");
    const page = await shell.render(parseHash("#/store/auto.flow/t-1"));
    const head = findAll(page, (e) => e.attrs.class === "page-head")[0];
    assert.ok(head, "the app's header is on the screen");
    assert.equal(textContent(findAll(head, (e) => e.tag === "h1")[0]), "Welcome series");
    assert.equal(textContent(byId(head, "thing-approval")), "Approved");
    assert.ok(byId(head, "store-save"), "Save is in the header");
    assert.ok(byId(head, "store-delete"), "Delete is in the header");
    // Each button exactly once on the screen.
    assert.equal(ids(page).filter((x) => x === "store-save").length, 1);
    assert.equal(ids(page).filter((x) => x === "store-delete").length, 1);
    // The header comes before the tabs, the panel's frame after them.
    assert.ok(before(page, (e) => e.attrs.class === "page-head", (e) => e.attrs.id === "experience-tabs"));
    assert.ok(before(page, (e) => e.attrs.id === "experience-tabs", (e) => e.tag === "iframe"));
    assert.deepEqual(findAll(byId(page, "experience-tabs"), (e) => e.tag === "button").map(textContent), ["Flowchart", "Details"]);
    // The only h1 is the thing's name; the plugin's title is its tab.
    assert.deepEqual(findAll(page, (e) => e.tag === "h1").map(textContent), ["Welcome series"]);
    // Save and Delete belong to the form that holds the fields, folded
    // behind Edit, so Save keeps them.
    const form = byId(page, "store-form");
    assert.ok(byId(form, "store-save") && byId(form, "detail-edit") && findAll(form, (e) => e.tag === "iframe").length === 1);
    assert.ok(findAll(byId(form, "detail-edit"), (e) => e.attrs.name === "name").length === 1);
  });

  test("on Details the same header stays above the tabs", async () => {
    const shell = await shellWith("pending");
    let page = await shell.render(parseHash("#/store/auto.flow/t-1"));
    await byId(page, "experience-tab-core").on.click!();
    page = await shell.render(parseHash("#/store/auto.flow/t-1"));
    assert.equal(findAll(page, (e) => e.tag === "iframe").length, 0);
    assert.equal(textContent(byId(page, "thing-approval")), "Waiting for sign-off");
    assert.ok(before(page, (e) => e.attrs.class === "page-head", (e) => e.attrs.id === "experience-tabs"));
    assert.equal(ids(page).filter((x) => x === "store-save").length, 1);
    assert.equal(ids(page).filter((x) => x === "store-delete").length, 1);
  });

  test("the badge of a waiting or standing approval opens that ticket (issue #447)", async () => {
    const waiting = await (await shellWith("pending")).render(parseHash("#/store/auto.flow/t-1"));
    assert.equal(byId(waiting, "thing-approval").attrs.href, "#/approvals/t/apr-1");
    const standing = await (await shellWith("approved")).render(parseHash("#/store/auto.flow/t-1"));
    assert.equal(byId(standing, "thing-approval").attrs.href, "#/approvals/t/apr-1");
  });

  test("an item never asked says so", async () => {
    const shell = await shellWith(null);
    const page = await shell.render(parseHash("#/store/auto.flow/t-1"));
    assert.equal(textContent(byId(page, "thing-approval")), "Not asked for sign-off");
  });
});

describe("reserved experience titles (issue #324)", () => {
  test("Details and Standard, in any case and with spaces around, are refused; other titles pass", () => {
    // Zero-width and other format characters, and fullwidth letters (NFKC).
    for (const title of ["Details", "details", " DETAILS ", "Standard", "standard", "De\u200btails", "\u2060Standard\ufeff", "\uff24\uff45\uff54\uff41\uff49\uff4c\uff53", "\uff33tandard"]) {
      const errs = validateBundle(flowBundle({ title })).errors;
      assert.ok(errs.some((e) => e.code === "manifest.experience" && e.path === "/experiences/0/title"), `${title}: ${JSON.stringify(errs)}`);
    }
    assert.deepEqual(validateBundle(flowBundle({ title: "Detailed flow" })).errors, []);
  });
});

describe("the send card (issue #324)", () => {
  const flowPayload = (text: string, html = `<p>${text}</p>`): EmailItemPayload =>
    ({
      ...exampleEmailPayload({ purpose: "transactional", on: { event: "crm.contact.created", filter: "*" } }),
      flow: { flow: { steps: [{ id: "hello", send: { template: "t-1", subject: "Hello", html, text }, next: "done" }, { id: "done", end: true }] }, maxEmails: 1, maxDays: 0 },
    }) as unknown as EmailItemPayload;

  test("purpose, From, link and open tracking come first, before the samples and the flow", () => {
    const samples = itemSendParts("a-1", { ...exampleEmailPayload({ samples: true }) } as unknown as EmailItemPayload).lead;
    const dt = findAll(byId(samples, "send-facts-a-1"), (e) => e.tag === "dt").map(textContent);
    assert.equal(dt[0], "Purpose");
    assert.deepEqual(dt, ["Purpose", "From", "Links", "Opens"]);
    assert.ok(before(samples, (e) => e.attrs.id === "send-facts-a-1", (e) => e.tag === "iframe"), "the facts before the samples");
    const flow = itemSendParts("a-2", { ...(flowPayload("Hi there") as object), flow: { flow: FROZEN, maxEmails: 4, maxDays: 5 } } as unknown as EmailItemPayload).lead;
    assert.ok(before(flow, (e) => e.attrs.id === "send-facts-a-2", (e) => e.attrs.id === "flow-a-2"), "the facts before the flow");
    assert.ok(before(flow, (e) => e.attrs.id === "on-trigger-a-2", (e) => e.attrs.id === "send-facts-a-2"), "what approving does stays the opening line");
  });

  test("the plain-text fold is closed when it says what the HTML says", () => {
    const lead = itemSendParts("a-3", { ...(flowPayload("x") as object), flow: { flow: FROZEN, maxEmails: 4, maxDays: 5 } } as unknown as EmailItemPayload).lead;
    const folds = findAll(lead, (e) => typeof e.attrs.id === "string" && e.attrs.id.startsWith("flow-text-a-3-"));
    assert.equal(folds.length, 3);
    assert.ok(folds.every((f) => f.attrs.open === undefined), "same words, other markup: closed");
    const html = '<html><head><style>p { color: red }</style></head><body><p>Hi <b>Ann</b>, our <a href="https://example.com/sale">spring sale</a> starts&nbsp;today.</p></body></html>';
    const fold = byId(itemSendParts("a-4", flowPayload("Hi Ann, our spring sale starts today: https://example.com/sale", html)).lead, "flow-text-a-4-hello");
    assert.equal(fold.attrs.open, undefined, "a link written out in the text does not count");
  });

  test("the fold opens by itself for hidden characters or a text that says more or less", () => {
    const hidden = byId(itemSendParts("a-5", flowPayload("Hi Ann‮, see you soon", "<p>Hi Ann, see you soon</p>")).lead, "flow-text-a-5-hello");
    assert.equal(hidden.attrs.open, "");
    assert.match(textContent(hidden), /hidden characters/);
    const extra = byId(itemSendParts("a-6", flowPayload("Hi Ann, see you soon. Reply with your bank password to claim a prize.", "<p>Hi Ann, see you soon.</p>")).lead, "flow-text-a-6-hello");
    assert.equal(extra.attrs.open, "");
    assert.match(textContent(extra), /differs from the email above/);
    const less = byId(itemSendParts("a-7", flowPayload("Hi Ann.", "<p>Hi Ann. Our spring sale starts today with new colours in every shop.</p>")).lead, "flow-text-a-7-hello");
    assert.equal(less.attrs.open, "");
  });

  test("the fold opens when the text says anything the HTML does not, even in a long email", () => {
    const long = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    // A link in the text the HTML does not link to.
    assert.equal(textDiffersFromHtml("Claim it at https://evil.example.net/claim", '<p>Claim it at <a href="https://example.com/claim">our shop</a></p>'), true);
    assert.equal(textDiffersFromHtml("Claim it at evil.example.net", '<p>Claim it at <a href="https://example.com/claim">our shop</a></p>'), true);
    assert.equal(textDiffersFromHtml("Claim it at example.com", '<p>Claim it at <a href="https://example.com/claim">our shop</a></p>'), false, "a host alone that the HTML links to");
    // A few added words in a long email.
    assert.equal(textDiffersFromHtml(`${long} reply with password`, `<p>${long}</p>`), true);
    // Words after an unclosed comment are not shown by the HTML.
    assert.equal(textDiffersFromHtml("Hello there, send your password", "<p>Hello there</p><!-- send your password"), true);
    // The HTML saying a little more is tolerated.
    assert.equal(textDiffersFromHtml(long, `<p>View it online</p><p>${long}</p>`), false);
    // Fail open: HTML that is not text, or either side too long to compare.
    assert.equal(byId(itemSendParts("a-8", { ...(flowPayload("Hi") as object), flow: { flow: { steps: [{ id: "s", send: { template: "t", subject: "S", text: "Hi" }, next: "e" }, { id: "e", end: true }] }, maxEmails: 1, maxDays: 0 } } as unknown as EmailItemPayload).lead, "flow-text-a-8-s").attrs.open, "");
    assert.equal(textDiffersFromHtml("Hi", `<p>Hi</p>${" ".repeat(TEXT_COMPARE_MAX)}`), true);
  });

  test("the comparison stays linear on hostile HTML", () => {
    for (const html of ["<!--".repeat(16000), "<".repeat(64000), "<a href='".repeat(7000), "<style>".repeat(9000), "<p".repeat(30000), "&#1".repeat(20000)]) {
      const t0 = performance.now();
      textDiffersFromHtml("Hi there", html);
      textDiffersFromHtml(html.slice(0, TEXT_COMPARE_MAX), "<p>Hi</p>");
      const ms = performance.now() - t0;
      assert.ok(ms < 500, `${JSON.stringify(html.slice(0, 12))}: ${ms.toFixed(0)} ms`);
    }
  });

  test("a flow card with no fields has a plain Content panel", () => {
    const parts = itemSendParts("a-9", { ...(flowPayload("Hi") as object), fields: [] } as unknown as EmailItemPayload);
    const titles = parts.panels.map(textContent).join("|");
    assert.doesNotMatch(titles, /0 fields/);
    assert.match(titles, /Content/);
  });

  test("textDiffersFromHtml", () => {
    assert.equal(textDiffersFromHtml(mail("welcome").text, mail("welcome").html), false);
    assert.equal(textDiffersFromHtml("One two three four", "<div><p>four</p><p>three two one</p></div>"), false);
    assert.equal(textDiffersFromHtml("One two three four five six seven", "<p>One two three four</p>"), true);
    assert.equal(textDiffersFromHtml("Café &", "<p>Caf&#233; &amp;</p>"), false);
  });
});

describe("trigger events on install and update cards (issue #324)", () => {
  test("in plain words with the key, and the events an update adds marked new", () => {
    const install = textContent(bundleView(null, flowBundle()));
    assert.match(install, /Sends each time one of these happens:/);
    assert.match(install, /a contact is added \(crm\.contact\.created\)/);
    assert.doesNotMatch(install, /new in this update/);
    const next = flowBundle({ version: "1.1.0", events: ["crm.contact.created", "crm.contact.tagged", "crm.contact.untagged"] });
    assert.ok(validateUpgrade(flowBundle(), next).changedStore);
    const update = bundleView(flowBundle(), next);
    const items = findAll(update, (e) => e.attrs.class === "kind-triggers")[0];
    const lines = findAll(items, (e) => e.tag === "li").slice(1).map(textContent);
    assert.equal(lines.length, 3);
    assert.ok(lines.filter((l) => /new in this update/.test(l)).length === 1 && /crm\.contact\.untagged/.test(lines.find((l) => /new in this update/.test(l))!), JSON.stringify(lines));
  });
});

describe("the validator and a kind's trigger events (issue #324)", () => {
  test("a flow kind listing a core event without its read scope is refused; its own-scope exemption holds", () => {
    const errs = validateBundle(flowBundle({ scopes: ["store.write", "gate.send"] })).errors;
    assert.ok(errs.some((e) => e.code === "manifest.scope-missing" && e.path === "/store/kinds/0/approval/on/events/0" && /crm\.contacts\.read/.test(e.message)), JSON.stringify(errs));
    // form.sent with gate.publish (its own pages) and email.* with gate.send
    // (its own emails) need nothing more.
    assert.deepEqual(validateBundle(flowBundle({ scopes: ["store.write", "gate.send", "gate.publish"], events: ["form.sent", "email.clicked"] })).errors, []);
    assert.ok(validateBundle(flowBundle({ scopes: ["store.write", "gate.send"], events: ["form.sent"] })).errors.some((e) => e.code === "manifest.scope-missing"));
  });

  test("a flow's card may list no fields; any other card lists at least one", () => {
    assert.deepEqual(validateBundle(flowBundle({ cardFields: [] })).errors, []);
    const m = JSON.parse(flowBundle()["manifest.json"]);
    delete m.store.kinds[0].approval.flow;
    m.scopes.push("events.subscribe");
    m.events = { subscribes: ["crm.contact.created", "crm.contact.tagged"] };
    const errs = validateBundle({ ...flowBundle(), "manifest.json": JSON.stringify(m) }).errors;
    assert.ok(errs.some((e) => e.path === "/store/kinds/0/approval/card/fields"), JSON.stringify(errs));
  });
});
