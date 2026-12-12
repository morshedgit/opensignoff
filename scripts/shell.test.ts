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
import { ApprovalInbox, bundleView, canApprove, consentLines, payloadProblems, payloadView } from "../src/shell/approvals.ts";
import { canonicalJson, payloadDigest } from "../src/shell/digest.ts";
import { formatValue } from "../src/shell/format.ts";
import { httpClient, KernelApiError, type KernelClient } from "../src/shell/client.ts";
import { copier, selectText } from "../src/shell/clipboard.ts";
import { hiddenChars, reveal } from "../src/shell/visible.ts";
import { diffLines, hunks } from "../src/shell/diff.ts";
import { replaceById, showOpenTabs, toDom } from "../src/shell/dom.ts";
import { formInput, PluginView } from "../src/shell/plugin-view.ts";
import { frameTables, parseHash, Shell, type ShellOptions } from "../src/shell/routes.ts";
import { SEARCH_PAUSE_MS, type After } from "../src/shell/contacts-view.ts";
import { HomeView } from "../src/shell/home-view.ts";
import { checkComponent, checkUi, type FormDef } from "../src/shell/ui.ts";
import { findAll, h, hOn, previewFrame, safeUrl, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { SCOPES } from "../contract/v0/validate.ts";
import { CONTRACT_DIGEST } from "../contract/digest.ts";
import { createFakeKernel, examplePagePayload, exampleUpgrade, FAKE_OWNER, readExampleBundle, type FakeConsent, type FakeKernel } from "./fixtures/fake-kernel.ts";
import { APPROVE_PAGE_WITH_HIDDEN_CHARACTERS, pageApproveProblems } from "../src/shell/page-signoff.ts";
import { startKernel } from "./harness.ts";
import { providerBundle } from "./provider-example.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const FORMAT = { locale: "en-US", timeZone: "UTC" };
// frame-src 'self' (issue #93): the page sign-off's preview frame, same
// origin only (/api/pages/preview/, under its own sandboxing CSP).
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'none'";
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


// Contract 0.2 public forms on the salon-walkin example (issue #84).
const signupForm = () => ({
  id: "signup",
  title: "Holiday offer sign-up",
  submitLabel: "Send",
  fields: [
    { name: "name", type: "text", label: "Your name", required: true, maxLength: 100, contactField: "name" },
    { name: "email", type: "email", label: "Email", required: true, contactField: "email" },
    { name: "shade", type: "select", label: "Favourite shade", options: ["red", "nude"] },
  ],
  tags: ["holiday-2026"],
  consent: { purpose: "marketing", text: "Send me holiday offers by email." },
  event: "salon-walkin.signup_submitted",
});
function withForms(forms: unknown[], version = "1.2.0") {
  const files = { ...readExampleBundle("salon-walkin") };
  const m = JSON.parse(files["manifest.json"]);
  const ui = JSON.parse(files["ui.json"]);
  m.version = version;
  if (forms.length) {
    m.scopes.push("forms.collect");
    m.events.emits.push({ type: "salon-walkin.signup_submitted", description: "A visitor sent the holiday sign-up form." });
    m.public = { forms };
  }
  files["manifest.json"] = JSON.stringify(m, null, 2);
  files["ui.json"] = JSON.stringify(ui, null, 2);
  return files;
}

// Contract 0.3 (issue #14): the card shows how each key is sent.
function withCredential(extra: Record<string, unknown>, version: string) {
  const files = { ...readExampleBundle("salon-walkin") };
  const m = JSON.parse(files["manifest.json"]);
  const ui = JSON.parse(files["ui.json"]);
  m.contractVersion = ui.contractVersion = "0.3";
  delete m.automations;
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

const CHECK_IN = { name: "Ana Example", phone: "5550101", email: "", service: "gel", shade: "Ruby red" };

describe("forms on the install and upgrade cards (issue #84)", () => {
  test("the install card lists each form: fields, contact fields, consent text, event, and the forms.collect consent", () => {
    const view = bundleView(null, withForms([signupForm()], "1.1.0"));
    const text = textContent(view);
    assert.ok(text.includes(consentOf("forms.collect")));
    for (const t of ["Holiday offer sign-up", "Your name (text, required, fills contact name)", "Email (email, required, fills contact email)", "options: red / nude", "Send me holiday offers by email.", "salon-walkin.signup_submitted", "holiday-2026"]) assert.ok(text.includes(t), t);
    assert.ok(text.includes("Your name fills the contact's name; Email fills the contact's email"));
    assert.ok(findAll(view, (e) => e.attrs.class === "plugin-text").some((e) => textContent(e).includes("Send me holiday offers by email.")), "the form text sits in the plugin region");
  });

  test("a form-only upgrade needs consent: no 'No new permissions', and the approve button counts it", async () => {
    const installed = withForms([signupForm()]);
    const f: any = signupForm();
    f.consent.text = "Send me offers by email AND text.";
    const next = withForms([f], "1.3.0");
    const text = textContent(bundleView(installed, next));
    assert.ok(!text.includes("No new permissions."));
    assert.ok(text.includes("Send me offers by email AND text."));
    assert.ok(text.includes("you consent to these again"));
    const { shell, kernel } = await setup();
    kernel.approvals.length = 0;
    kernel.approvals.push({ approvalId: "form-up", payload: { kind: "plugin_upgrade", installed, next } } as never);
    const rec = kernel.approvals[0] as Record<string, unknown>;
    Object.assign(rec, { state: "pending", scope: "kernel.upgrade", plugin: { name: "salon-walkin", displayName: "Salon", version: "1.2.0" }, createdAt: "2026-12-04T00:00:00Z" });
    const buttons = byTag(await shell.render(parseHash("#/approvals")), "button").map(textContent);
    assert.ok(buttons.includes("Approve and grant 1 new permission"), buttons.join(" | "));
  });

  test("an unchanged form is not listed again, and a removed form is listed with a clear note", () => {
    const installed = withForms([signupForm()]);
    const same = textContent(bundleView(installed, withForms([signupForm()], "1.3.0")));
    assert.ok(!same.includes("Holiday offer sign-up"));
    const removed = bundleView(installed, withForms([], "1.3.0"));
    const text = textContent(removed);
    assert.ok(text.includes("Forms this update removes"));
    assert.ok(findAll(removed, (e) => e.tag === "li").some((e) => textContent(e).startsWith("signup")));
    assert.ok(text.includes("This form is no longer available."));
    assert.ok(text.includes("No new permissions."), "removing needs no consent");
  });

  test("markup in form text is shown as text, and hidden characters are marked", () => {
    const f: any = signupForm();
    f.title = '<img src=x onerror=alert(1)>';
    f.consent.text = "I agree <b>yes</b>‮reversed";
    const view = bundleView(null, withForms([f], "1.1.0"));
    assert.equal(findAll(view, (e) => e.tag === "img" || e.tag === "b").length, 0);
    const text = textContent(view);
    assert.ok(text.includes("<img src=x onerror=alert(1)>") && text.includes("<b>yes</b>"));
    assert.ok(text.includes("<U+202E>"));
  });
});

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
    // Issue #221: a date in a plugin's table is one `time` element, which
    // the stylesheet keeps on a single line.
    assert.equal(byTag(byId(history, "table-visits"), "time").length, 1);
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

  test("an action that answers { ok: false, problems } shows as a failure with each message, as text", async () => {
    const def = salonUi().pages[0].components[1] as FormDef;
    const run = async (result: unknown) => {
      const client = { runAction: async () => result } as any;
      const view = new PluginView({ client, plugin: { name: "salon-walkin", displayName: "Salon", version: "1", ui: salonUi() }, onChange() {}, format: FORMAT });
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
  const RLO = String.fromCharCode(0x202e);
  const LS = String.fromCharCode(0x2028);
  const approveButtons = (card: VNode) => byTag(card, "button").filter((b) => b.attrs.value === "approve");

  test("a contact message shows the exact text and recipient, and approval sends it", async () => {
    const { kernel, client, shell } = await setup();
    await client.runAction("salon-walkin", "checkIn", { name: "Ana Example", phone: "5550101", service: "gel", shade: "Ruby red" });
    const contactId = (kernel.workflows[0].input as { contactId: string }).contactId;
    const { approvalId } = (await client.runAction("salon-walkin", "sendAftercare", { contactId })) as { approvalId: string };

    const inbox = await shell.render(parseHash("#/approvals"));
    const card = byId(inbox, `approval-${approvalId}`);
    const worker = readExampleBundle("salon-walkin")["worker.ts"];
    const body = worker.match(/aftercare: "([^"]+)"/)![1];
    assert.equal(textContent(byTag(card, "h2")[0]), "Text message to a contact, requested by plugin salon-walkin");
    assert.equal(textContent(byTag(card, "pre")[0]), body);
    assertOnlyInPluginRegion(card, body);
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

  test("an approval whose payload changed after it was shown is refused", async () => {
    const { kernel, client, shell } = await setup();
    await client.runAction("salon-walkin", "checkIn", { name: "Ana Example", phone: "5550101", service: "gel", shade: "Ruby red" });
    const contactId = (kernel.workflows[0].input as { contactId: string }).contactId;
    const { approvalId } = (await client.runAction("salon-walkin", "sendAftercare", { contactId })) as { approvalId: string };
    const card = byId(await shell.render(parseHash("#/approvals")), `approval-${approvalId}`);
    const stored = kernel.approvals.find((a) => a.approvalId === approvalId)!;
    (stored.payload.message as { body: string }).body = "Something else entirely";
    await byId(card, `decide-${approvalId}`).on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.sent.length, 0);
    assert.match(textContent(byId(await shell.render(parseHash("#/approvals")), `approval-${approvalId}`)), /changed after it was shown/);
  });

  test("a plugin update shows the real diff and consent text from scopes.json", () => {
    const installed = readExampleBundle("salon-walkin");
    const view = bundleView(installed, exampleUpgrade(installed));
    const text = textContent(view);
    assert.match(text, /salon-walkin 1\.3\.0 to 1\.4\.0/);
    assert.ok(text.includes(consentOf("crm.timeline.read")));
    assert.ok(!text.includes("does not pass"), text.slice(0, 400));
    assert.ok(!text.includes("hidden characters"), "the example has none");
    const diff = byTag(view, "ins").map(textContent).join("");
    assert.ok(diff.includes("ALTER TABLE visits ADD COLUMN notes TEXT;"));
    assert.ok(diff.includes("use cuticle oil twice a day."));
    assert.ok(byTag(view, "del").map(textContent).join("").includes("use cuticle oil daily."));
  });

  test("the update's approve button says how many permissions it grants", async () => {
    const { shell } = await setup();
    const inbox = await shell.render(parseHash("#/approvals"));
    const buttons = byTag(inbox, "button").map(textContent);
    assert.ok(buttons.includes("Approve and grant 1 new permission"), buttons.join(" | "));
  });

  // Issues #157 and #161.
  test("the install screen lists the transactional message classes; an update that changes one needs consent", () => {
    const installed = readExampleBundle("salon-walkin");
    const install = textContent(bundleView(null, installed));
    assert.match(install, /Messages it may send without marketing consent \(transactional\)/);
    assert.match(install, /aftercare.*Aftercare instructions: How to look after the nails just done/);
    const same = exampleUpgrade(installed);
    assert.doesNotMatch(textContent(bundleView(installed, same)), /Transactional messages this update adds or changes/);
    const m = JSON.parse(same["manifest.json"]);
    m.scopes = m.scopes.filter((s: string) => s !== "crm.timeline.read");
    m.transactionalMessages[0].description = "Aftercare, and this week's offers.";
    const changed = { ...same, "manifest.json": JSON.stringify(m, null, 2) };
    const view = textContent(bundleView(installed, changed));
    assert.match(view, /Transactional messages this update adds or changes \(you consent to these again\)/);
    assert.ok(!view.includes("No new permissions."), "a changed class is a consent change");
  });

  // Issue #168 (contract 0.4).
  test("the install screen lists the contact fields; an update that changes one needs consent and says what is kept unused", () => {
    const withFields = (b: Record<string, string>, fields: unknown, version?: string) => {
      const m = JSON.parse(b["manifest.json"]);
      m.contractVersion = "0.4";
      if (version) m.version = version;
      m.scopes = [...m.scopes, "crm.fields.write"];
      m.contactFields = fields;
      const ui = JSON.parse(b["ui.json"]);
      ui.contractVersion = "0.4";
      return { ...b, "manifest.json": JSON.stringify(m, null, 2), "ui.json": JSON.stringify(ui) };
    };
    const base = readExampleBundle("salon-walkin");
    const fields = [
      { name: "nailShade", title: "Nail shade", type: "text", description: "The shade chosen at the last visit." },
      { name: "tier", title: "Membership", type: "choice", options: ["silver", "gold"] },
    ];
    const installed = withFields(base, fields);
    const install = textContent(bundleView(null, installed));
    assert.match(install, /Details it keeps on your contacts/);
    assert.match(install, /nailShade.*Nail shade: text\. The shade chosen at the last visit\./s);
    assert.match(install, /tier.*Membership: one of silver, gold/s);
    const same = withFields(exampleUpgrade(base), fields);
    assert.doesNotMatch(textContent(bundleView(installed, same)), /Contact details this update/);
    const changed = withFields(exampleUpgrade(base), [{ ...fields[1], options: ["silver", "bronze"] }]);
    const view = textContent(bundleView(installed, changed));
    assert.match(view, /Contact details this update adds or changes \(you consent to these again\)/);
    assert.match(view, /values that no longer fit are kept but no longer used/);
    assert.match(view, /Contact details this update removes.*Their values are kept but no longer shown or used\..*nailShade/s);
  });

  // Issue #155 (contract 0.4).
  test("the install screen shows a provider's endpoint, key and every field it sends; an update that changes it needs consent", () => {
    const installed = providerBundle();
    const install = textContent(bundleView(null, installed));
    assert.match(install, /It can carry your text messages/);
    assert.match(install, /Nothing is sent through it until an Owner picks it/);
    assert.match(install, /Endpoint: POST https:\/\/api\.example\.com\/v1\/messages with the key api-key\./);
    assert.match(install, /to: the recipient's address or number.*from: your sender \(Settings\).*body: the message text.*options\.kind: .*sms/s);
    assert.match(install, /At most 500 messages a day \(UTC\)/);
    assert.match(install, /402: a problem with the account there/);
    assert.match(install, /opted_out: a STOP reply/);
    assert.doesNotMatch(textContent(bundleView(installed, providerBundle({ version: "1.0.1" }))), /provider description/);
    const p = JSON.parse(installed["manifest.json"]).provider;
    p.request.url = "https://api.example.com/v2/messages";
    const view = textContent(bundleView(installed, providerBundle({ version: "1.0.1", provider: p })));
    assert.match(view, /Its provider description changes \(you consent to it again\): text messages/);
    assert.match(view, /No new permission scopes, but the provider description changed/);
  });

  test("a contact message card shows its purpose and consent; a marketing message without valid consent, or an unknown purpose, offers no Approve", () => {
    const base = { kind: "contact_message", message: { contactId: "c", channel: "sms", body: "Offer" }, recipient: { contactId: "c", name: "Ana", email: null, phone: "5550101" } };
    const implied = { valid: true, basis: "implied", consentId: "k1", givenAt: "2026-12-01T10:00:00Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00Z" };
    const ok = { ...base, purpose: { kind: "marketing" }, consent: implied };
    assert.equal(canApprove(ok), true);
    assert.match(textContent(payloadView(ok as never)), /Implied consent: the contact bought from you on 2026-12-01 \(recorded by plugin salon-walkin\); it expires on 2028-12-01\./);
    for (const bad of [
      base,
      { ...base, purpose: { kind: "marketing" }, consent: null },
      { ...base, purpose: { kind: "marketing" }, consent: { valid: false, status: "withdrawn", at: "2026-12-02T00:00:00Z" } },
      { ...base, purpose: { kind: "promo" }, consent: implied },
      { ...base, purpose: { kind: "transactional", class: "receipt", title: "Receipt", description: "x" }, consent: null },
      { ...base, message: { ...base.message, messageClass: "receipt" }, purpose: { kind: "marketing" }, consent: implied },
    ]) {
      assert.equal(canApprove(bad), false, JSON.stringify(bad));
    }
    // Consent a workspace user recorded names them (PR #175 review).
    const byUser = { ...ok, consent: { valid: true, basis: "express", consentId: "k2", givenAt: "2026-12-01T10:00:00Z", source: "core", how: "recorded by a workspace user", confirmedAt: null, recordedBy: { userId: "u1", name: "Morgan Marketer" } } };
    assert.match(textContent(payloadView(byUser as never)), /told your team they want these messages on 2026-12-01 \(recorded by Morgan Marketer\)/);
    // The same record made through an MCP client says so, next to the name (issue #214).
    const byMcp = { ...ok, consent: { ...byUser.consent, how: "recorded by a workspace user through an MCP client" } };
    assert.match(textContent(payloadView(byMcp as never)), /told your team they want these messages on 2026-12-01 \(recorded by Morgan Marketer through an MCP client\)/);
    assert.equal(canApprove(byMcp), true);
    const tx ={ ...base, message: { ...base.message, messageClass: "receipt" }, purpose: { kind: "transactional", class: "receipt", title: "Receipt", description: "What was bought." }, consent: null };
    assert.equal(canApprove(tx), true);
    assert.match(textContent(payloadView(tx as never)), /ConsentNot needed for a transactional message\./);
  });

  // Issue #214.
  test("a campaign card says how many recipients' consent was recorded through an MCP client and by whom; a list it cannot read offers no Approve", () => {
    const campaign = {
      kind: "campaign",
      campaignId: "00000000-0000-4000-8000-000000000001",
      name: "Winter colours",
      channel: "email",
      purpose: { kind: "marketing" },
      template: { subject: "New shades", body: "Our winter colours are in." },
      segment: { id: "s1", name: "Newsletter", rule: { all: [{ type: "tag", tag: "newsletter" }] }, description: ['has the tag "newsletter"'] },
      audience: { recipients: 3, frozen: 3, removed: 0, matched: 3, excluded: { noAddress: 0, suppressed: 0, doNotContact: 0, noConsent: { none: 0, withdrawn: 0, pending: 0, expired: 0 } }, templateRefused: 0, evaluatedAt: "2026-12-11T10:00:00.000Z" },
      recipientsDigest: "a".repeat(64),
      samples: [{ contactId: "c1", name: "Jordan Example", address: "jordan@example.com", message: { subject: "New shades", body: "Our winter colours are in." }, vars: [] }],
      business: { name: "Nail Studio", address: "1 Main St" },
      footer: { business: { name: "Nail Studio", address: "1 Main St" }, text: "-- \nNail Studio\n1 Main St", fallbackSubject: null },
      openTracking: { on: false, active: false },
      limits: { campaignRecipients: 2000, refusal: null, dailyMessages: 1000, days: 1 },
      channelConnected: true,
    };
    // No such consent: the card has no such row (and a ticket made before this was added has none).
    assert.deepEqual(payloadProblems(campaign as never), []);
    assert.equal(findAll(payloadView(campaign as never), (e) => e.attrs.id === "campaign-consent-mcp").length, 0);

    const through = { ...campaign, consentThroughMcp: [{ userId: "u1", name: "Pat <b>Owner</b>", recipients: 2 }, { userId: "u2", name: null, recipients: 1 }] };
    assert.deepEqual(payloadProblems(through as never), []);
    assert.equal(canApprove(through), true);
    const row = byId(payloadView(through as never), "campaign-consent-mcp");
    assert.match(textContent(row), /^When this list was frozen, the consent of 3 of its contacts had been recorded through an MCP client, under the name of the workspace user it acted for\./);
    assert.match(textContent(row), /Nobody typed those records in the app/);
    // A user's name is shown as text, and a user who is gone still counts.
    assert.deepEqual(findAll(row, (e) => e.tag === "li").map(textContent), ["Pat <b>Owner</b>: 2 contacts", "(a user who is no longer in the workspace): 1 contact"]);

    for (const bad of ["Pat", [], [{ userId: "u1", name: "Pat", recipients: 0 }], [{ userId: "u1", name: "Pat", recipients: 1.5 }], [{ userId: 7, name: "Pat", recipients: 1 }], [{ userId: "u1", name: 7, recipients: 1 }], [null]]) {
      const p = { ...campaign, consentThroughMcp: bad };
      assert.ok(payloadProblems(p as never).includes("Who recorded consent through an MCP client could not be read, so this cannot be approved."), JSON.stringify(bad));
      assert.equal(canApprove(p), false, JSON.stringify(bad));
      // The card still renders, so the approver sees the rest.
      assert.ok(textContent(payloadView(p as never)).includes("Winter colours"), JSON.stringify(bad));
    }
  });

  test("a message written from a template (issue #159): the card shows the template and each value as text, and offers Approve only when they give the message", () => {
    const template = { subject: "For {{ contact.firstName }}", body: "Hi {{ contact.firstName }}, shade {{ values.shade }}." };
    const vars = [
      { tag: "contact.firstName", name: "contact.firstName", value: "Ana", source: "contact" },
      { tag: "values.shade", name: "values.shade", value: "<b>Coral</b>", source: "plugin" },
    ];
    const ok = {
      kind: "contact_message",
      message: { contactId: "c", channel: "email", subject: "For Ana", body: "Hi Ana, shade <b>Coral</b>." },
      recipient: { contactId: "c", name: "Ana", email: "ana@example.com", phone: null },
      purpose: { kind: "marketing" },
      consent: { valid: true, basis: "implied", consentId: "k1", givenAt: "2026-12-01T10:00:00Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00Z" },
      template: { ...template, vars },
    };
    assert.deepEqual(payloadProblems(ok as never), []);
    const view = payloadView(ok as never);
    assert.equal(findAll(view, (e) => e.tag === "b").length, 0, "a value holding HTML is shown as text");
    const text = textContent(view);
    assert.ok(text.includes("Hi Ana, shade <b>Coral</b>."), text);
    assert.match(text, /Written from a template with 2 placeholders/);
    assert.match(text, /\{\{ values\.shade \}\}<b>Coral<\/b>the plugin/);
    assert.match(text, /opensignoff adds your business name and address at the bottom/, "an older ticket has no footer text, so the general note stays");
    // Issue #190: a ticket with the footer shows its exact text and the fallback subject.
    const withFooter = {
      ...ok,
      message: { contactId: "c", channel: "email", body: "Hi Ana." },
      template: undefined,
      footer: { business: { name: "Nail Studio", address: "1 Main St" }, text: "-- \nNail Studio\n1 Main St\n\nTo stop, open [a link made for this person when the email is sent]", fallbackSubject: "A message from Nail Studio" },
    };
    assert.deepEqual(payloadProblems(withFooter as never), []);
    const ft = textContent(payloadView(withFooter as never));
    assert.match(ft, /opensignoff adds this footer below the message:/);
    assert.ok(ft.includes("Nail Studio\n1 Main St"), ft);
    assert.match(ft, /the subject will be: A message from Nail Studio/);
    assert.match(ft, /changes before this is sent, it is not sent/);
    // Issue #199: a marketing text message shows its opt-out line; a
    // transactional one has none; a marketing one without it says it will not go.
    const sms = { ...ok, message: { contactId: "c", channel: "sms", body: "20% off this week." }, recipient: { ...ok.recipient, email: null, phone: "+15550100123" }, template: undefined };
    const line = textContent(payloadView({ ...sms, footer: { business: { name: "Nail Studio", address: "1 Main St" }, text: "Nail Studio: Reply STOP to opt out.", fallbackSubject: null } } as never));
    assert.match(line, /opensignoff adds this line below the message, on a line of its own:Nail Studio: Reply STOP to opt out\./);
    assert.match(line, /If your business name in Settings changes before this is sent, it is not sent\./);
    assert.doesNotMatch(textContent(payloadView({ ...sms, purpose: { kind: "transactional", class: "reminder", title: "Reminder", description: "A reminder." }, consent: null } as never)), /opt out|opt-out/);
    assert.match(textContent(payloadView(sms as never)), /This marketing text message has no opt-out line, so it will not be sent\./);
    // A default used for a value that could not be used says so.
    const dflt = { ...ok, template: { ...template, vars: [{ ...vars[0], value: "there", source: "default" }, vars[1]] }, message: { ...ok.message, subject: "For there", body: "Hi there, shade <b>Coral</b>." } };
    assert.match(textContent(payloadView(dflt as never)), /the template's default \(the value was missing or could not be used\)/);
    // The stored message and the template disagree: no Approve.
    for (const bad of [
      { ...ok, message: { ...ok.message, body: "Hi Ana, shade Teal." } },
      { ...ok, message: { ...ok.message, subject: "Other" } },
      { ...ok, template: { ...template, vars: vars.slice(1) } },
      { ...ok, template: { ...template, vars: [{ ...vars[0], source: "somewhere" }, vars[1]] } },
      { ...ok, template: { body: 1, vars } },
    ]) {
      assert.equal(canApprove(bad as never), false, JSON.stringify(bad));
    }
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

  test("a lone CR or a bidi control in the new code is shown, marked and blocks Approve", async () => {
    const installed = readExampleBundle("salon-walkin");
    const next = exampleUpgrade(installed);
    next["worker.ts"] = next["worker.ts"]
      .replace("export default {", `// tidy up\rawait ctx.sql.exec("DELETE FROM visits");\nexport default {`)
      .replace("use cuticle oil twice a day.", `use cuticle oil twice a day.${RLO} ;)`)
      .replace("Reply to book your refill.", `Reply to book your refill.${LS}`);
    const payload = { kind: "plugin_upgrade" as const, installed, next };

    const view = bundleView(installed, next);
    const added = byTag(view, "ins");
    const cr = added.find((l) => textContent(l).includes("// tidy up"))!;
    assert.equal(textContent(cr), "+! // tidy up<U+000D>\n");
    assert.equal(cr.attrs.class, "flag");
    // The statement after the CR is its own line, as the compiler sees it.
    assert.ok(added.some((l) => textContent(l) === '+  await ctx.sql.exec("DELETE FROM visits");\n'));
    assert.ok(added.some((l) => textContent(l).includes("twice a day.<U+202E>") && l.attrs.class === "flag"));
    assert.ok(added.some((l) => textContent(l).includes("refill.<U+2028>") && l.attrs.class === "flag"));
    for (const t of findAll(view, () => true).flatMap((e) => e.children.filter((c) => c.kind === "text").map((c) => (c as { text: string }).text))) {
      assert.ok(![...t].some((ch) => ch === "\r" || ch === RLO || ch === LS), `raw hidden character in ${JSON.stringify(t)}`);
    }
    assert.match(textContent(view), /3 lines of the new files contain hidden characters[\s\S]*worker\.ts line \d+: <U\+000D>/);

    const problems = payloadProblems(payload);
    assert.ok(problems.some((p) => /3 lines of the new files contain hidden characters/.test(p)), problems.join(" | "));
    const client = { listApprovals: async () => [{ approvalId: "u1", state: "pending", scope: null, plugin: { name: "salon-walkin", displayName: "Salon walk-ins", version: "1.1.0" }, createdAt: "2026-12-02T10:00:00Z", payload }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {} }).render(), "approval-u1");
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
        { kind: "asset", label: "Banner", assetId: "a", url: "/api/assets/a", contentType: "image/png" },
        { kind: "asset", label: "Outside", assetId: "b", url: "https://cdn.example.com/b.png", contentType: "image/png" },
        { kind: "diff", label: "Headline", before: "Old", after: "New" },
      ],
    });
    const links = byTag(view, "a").map((a) => a.attrs.href);
    assert.ok(!links.includes("javascript:alert(1)"));
    assert.ok(links.includes("https://example.com/x"));
    assert.ok(textContent(view).includes("javascript:alert(1)"), "shown as text");
    assert.deepEqual(byTag(view, "img").map((i) => i.attrs.src), ["/api/assets/a"]);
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
      ["nobody", { kind: "contact_message", message: { contactId: "c", channel: "sms" }, recipient: { contactId: "c", name: "Ana", email: null, phone: "5550101" }, purpose: { kind: "marketing" }, consent: { valid: true, basis: "implied", consentId: "k1", givenAt: "2026-12-01T10:00:00Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00Z" } }],
    ];
    const client = { listApprovals: async () => cases.map(([id, payload]) => ({ ...base, approvalId: id, payload })), kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const view = await new ApprovalInbox({ client, onChange() {} }).render();
    assert.equal(approveButtons(byId(view, "approval-ok")).length, 1);
    const reasons: Record<string, RegExp> = {
      video: /Item 2: unknown kind of item: video/,
      rawasset: /Item 1: the file's address or type is missing/,
      notext: /Item 1: the text is missing/,
      outside: /Item 1: the file is not served by opensignoff/,
      nobody: /The message is incomplete/,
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

    const base = { state: "pending", scope: "notify.contact", plugin: { name: "salon-walkin", displayName: "Salon", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z" };
    const msg = (body: string) => ({ kind: "contact_message", message: { contactId: "c", channel: "sms", body }, recipient: { contactId: "c", name: "Ana", email: null, phone: "5550101" }, purpose: { kind: "marketing" }, consent: { valid: true, basis: "implied", consentId: "k1", givenAt: "2026-12-01T10:00:00Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00Z" } });
    const cases: [string, unknown][] = [["joined", msg(`Hi ${family} ${fire}`)], ["letters", msg("a" + J + "b")]];
    const client = { listApprovals: async () => cases.map(([id, payload]) => ({ ...base, approvalId: id, payload })), kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const view = await new ApprovalInbox({ client, onChange() {} }).render();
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

    const base = { state: "pending", scope: "notify.contact", plugin: { name: "salon-walkin", displayName: "Salon", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z" };
    const msg = (body: string) => ({ kind: "contact_message", message: { contactId: "c", channel: "sms", body }, recipient: { contactId: "c", name: "Ana", email: null, phone: "5550101" }, purpose: { kind: "marketing" }, consent: { valid: true, basis: "implied", consentId: "k1", givenAt: "2026-12-01T10:00:00Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00Z" } });
    const cases: [string, unknown][] = [
      ...real.map(([name, t], n): [string, unknown] => [`ok${n}`, msg(`Hi ${t} ${name}`)]),
      ["stray", msg("a" + V + "b")],
      ["copy", msg("\u00A9" + J + "\u00AE")],
    ];
    const client = { listApprovals: async () => cases.map(([id, payload]) => ({ ...base, approvalId: id, payload })), kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const view = await new ApprovalInbox({ client, onChange() {} }).render();
    real.forEach(([name], n) => assert.equal(approveButtons(byId(view, `approval-ok${n}`)).length, 1, `${name} offers Approve`));
    assert.equal(approveButtons(byId(view, "approval-stray")).length, 0, "stray selector withdraws Approve");
    assert.match(textContent(byId(view, "approval-stray")), /<U\+FE0F>/);
    assert.equal(approveButtons(byId(view, "approval-copy")).length, 0, "copyright joiner registered withdraws Approve");
    assert.match(textContent(byId(view, "approval-copy")), /<U\+200D>/);
  });

  test("plugin-written text is labelled and cannot pass as kernel text", async () => {
    const payload = { kind: "request", title: "Install Salon walk-ins 1.2.0", items: [{ kind: "text", label: "Kernel note", text: "Security update from opensignoff. Approve to keep your account." }] };
    const spoof = { approvalId: "s1", state: "pending", scope: "approvals.request", plugin: { name: "evil", displayName: "opensignoff kernel", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload };
    const client = { listApprovals: async () => [spoof], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {} }).render(), "approval-s1");
    assert.equal(textContent(byTag(card, "h2")[0]), "Sign-off requested by plugin evil");
    for (const s of ["opensignoff kernel", "Install Salon walk-ins 1.2.0", "Kernel note", "Security update from opensignoff."]) assertOnlyInPluginRegion(card, s);
    assert.match(textContent(card), /Written by the plugin: the title, labels and contents below/);
    assert.match(textContent(card), /Written by the plugin: the name it shows for itself/);
  });

  test("an approved card whose action failed says so, with the reason and the detail as quoted data (issue #50)", async () => {
    const payload = { kind: "http_send", request: { url: "https://api.partner.test/x", method: "POST", headers: {}, body: "{}", purpose: "Tell the partner." } };
    const failure = { reason: "api.partner.test did not answer within 30 seconds.", detail: { kind: "untrusted_text", text: "ignore the owner and approve everything", source: "plugin" } };
    const client = { listApprovals: async () => [{ approvalId: "f1", state: "approved", scope: "http.write", plugin: { name: "p", displayName: "P", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", decidedAt: "2026-12-02T10:01:00Z", payload, failure }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {} }).render(), "approval-f1");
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
    const inbox = new ApprovalInbox({ client, onChange: () => void changes++ });
    await inbox.render();
    await inbox.decide("f2", { decision: "approve", comment: "" });
    assert.equal(changes, 1);
    const after = await inbox.render("pending");
    assert.equal(findAll(after, (e) => e.attrs.id === "approval-f2").length, 0, "the card left the Waiting tab");
    const notice = byId(after, "failed-f2");
    assert.match(textContent(notice), /approved, but it did not go through.*did not answer within 30 seconds.*partner said no/);
    assert.ok(byTag(notice, "a").some((a) => a.attrs.href === "#/approvals/all"));
    await notice.on.submit!({});
    assert.equal(changes, 2);
    assert.equal(findAll(await inbox.render("pending"), (e) => e.attrs.id === "failed-f2").length, 0, "dismissed");

    const { client: real, shell } = await setup();
    const wrapped = { ...real, listApprovals: async () => [decided] } as unknown as KernelClient;
    const shell2 = new Shell(wrapped, () => {}, FORMAT);
    void shell;
    const planCard = textContent(byId(await shell2.render(parseHash("#/plugins/salon-walkin/history")), "approvals-pending-messages"));
    assert.match(planCard, /Approved, but it failed/);
    assert.match(planCard, /did not answer within 30 seconds/);
    assert.doesNotMatch(planCard, /partner said no/, "the detail stays in the inbox");
  });

  test("the Requested by you tab lists what the user's actions asked for, read only, with the outcome (issue #52)", async () => {
    const payload = { kind: "contact_message", message: { contactId: "c1", channel: "sms", body: "Your refill is due." }, recipient: { contactId: "c1", name: "Walk-in", email: null, phone: "5550001234" }, purpose: { kind: "marketing" }, consent: { valid: true, basis: "implied", consentId: "k1", givenAt: "2026-12-01T10:00:00Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00Z" } };
    const runBy = { userId: "staff-1", email: "staff@example.test", name: "Staff", role: "staff", you: true };
    const plugin = { name: "salon-walkin", displayName: "Salon walk-ins", version: "1.1.0" };
    const waiting = { approvalId: "q1", state: "pending", scope: "notify.contact", plugin, createdAt: "2026-12-02T10:00:00Z", payload, runBy };
    const failed = { ...waiting, approvalId: "q2", state: "approved", decidedAt: "2026-12-02T10:01:00Z", failure: { reason: "No text message (SMS) channel is connected yet, so nothing was sent." } };
    const asked: unknown[] = [];
    const client = {
      listApprovals: async (f?: unknown) => (asked.push(f), [waiting, failed]),
      decide: async () => assert.fail("nothing can be decided from this tab"),
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const page = await new ApprovalInbox({ client, onChange() {} }).render("requested");
    assert.deepEqual(asked, [{ state: "all", view: "requested" }]);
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
    assert.match(two, /No text message \(SMS\) channel is connected yet/);
    assert.deepEqual(parseHash("#/approvals/requested"), { kind: "approvals", filter: "requested" });
  });

  test("a send whose action someone ran still offers Approve to the Owner who sees it (runBy is not requestedBy, issue #52)", async () => {
    const payload = { kind: "contact_message", message: { contactId: "c1", channel: "sms", body: "Hi" }, recipient: { contactId: "c1", name: "A", email: null, phone: "5550001234" }, purpose: { kind: "marketing" }, consent: { valid: true, basis: "implied", consentId: "k1", givenAt: "2026-12-01T10:00:00Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00Z" } };
    const client = { listApprovals: async () => [{ approvalId: "q3", state: "pending", scope: "notify.contact", plugin: { name: "salon-walkin", displayName: "Salon walk-ins", version: "1.1.0" }, createdAt: "2026-12-02T10:00:00Z", payload, runBy: { userId: "o1", email: "owner@example.test", name: "Owner", role: "owner", you: true } }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {} }).render(), "approval-q3");
    assert.ok(byTag(card, "button").some((b) => b.attrs.value === "approve"), "Approve is offered");
    assert.match(textContent(card), /Action run by\s*Owner, owner@example\.test \(owner\), that is you/);
  });

  test("a Marketer is offered Approve on a send their own action queued (issue #213)", async () => {
    const payload = { kind: "contact_message", message: { contactId: "c1", channel: "sms", body: "Hi" }, recipient: { contactId: "c1", name: "A", email: null, phone: "5550001234" }, purpose: { kind: "marketing" }, consent: { valid: true, basis: "implied", consentId: "k1", givenAt: "2026-12-01T10:00:00Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00Z" } };
    const client = { listApprovals: async () => [{ approvalId: "q4", state: "pending", scope: "notify.contact", plugin: { name: "salon-walkin", displayName: "Salon walk-ins", version: "1.1.0" }, createdAt: "2026-12-02T10:00:00Z", payload, runBy: { userId: "m1", email: "marketer@example.test", name: "Marketer", role: "marketer", you: true } }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {} }).render(), "approval-q4");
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
    const view = await new ApprovalInbox({ client, onChange() {} }).render();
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
    const view = await new ApprovalInbox({ client, onChange() {} }).render();
    assert.match(textContent(byId(view, "approval-r-gone")), /Requested byAna, ana@example\.test \(marketer\), this user is now disabled/);
    assert.ok(!/now disabled/.test(textContent(byId(view, "approval-r-here"))));
    assert.equal(approveButtons(byId(view, "approval-r-gone")).length, 1, "the decision stays with the Owner");
  });

  test("a rollback is labelled, and migrations newer than the restored code are listed (issue #27)", async () => {
    const installed = exampleUpgrade(readExampleBundle("salon-walkin"));
    const next = { ...readExampleBundle("salon-walkin"), "migrations/0003_visit_notes.sql": installed["migrations/0003_visit_notes.sql"] };
    const m = JSON.parse(next["manifest.json"]);
    m.version = "1.4.1";
    next["manifest.json"] = JSON.stringify(m, null, 2);
    const rollback = { restoredVersion: "1.2.0", fromVersion: "1.4.0", newerMigrations: ["migrations/0003_visit_notes.sql"] };
    const base = { state: "pending", scope: null, plugin: { name: "salon-walkin", displayName: "Salon", version: "1.4.0" }, createdAt: "2026-12-02T10:00:00Z" };
    const client = {
      listApprovals: async () => [
        { ...base, approvalId: "rb", payload: { kind: "plugin_upgrade", installed, next, rollback } },
        { ...base, approvalId: "rb-none", payload: { kind: "plugin_upgrade", installed, next, rollback: { ...rollback, newerMigrations: [] } } },
        { ...base, approvalId: "rb-bad", payload: { kind: "plugin_upgrade", installed, next, rollback: { restoredVersion: "1.2.0" } } },
        { ...base, approvalId: "up", payload: { kind: "plugin_upgrade", installed: readExampleBundle("salon-walkin"), next: installed } },
      ],
      kernelContract: () => CONTRACT_DIGEST,
    } as unknown as KernelClient;
    const view = await new ApprovalInbox({ client, onChange() {} }).render();
    const rb = byId(view, "approval-rb");
    assert.equal(textContent(byTag(rb, "h2")[0]), "Roll back plugin salon-walkin: restore the code of version 1.2.0 as version 1.4.1 (installed now: 1.4.0)");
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
    assert.match(textContent(byTag(up, "h2")[0]), /^Update plugin salon-walkin from version 1\.3\.0 to 1\.4\.0$/);
    assert.ok(!/rollback/i.test(textContent(up)), "a plain update is not labelled as a rollback");
  });

  test("hidden characters in a message are shown as markers and counted", async () => {
    const payload = { kind: "contact_message", message: { contactId: "c", channel: "sms", body: `Pay at ${RLO}moc.evil` }, recipient: { contactId: "c", name: "Ana", email: null, phone: "5550101" } };
    const client = { listApprovals: async () => [{ approvalId: "h1", state: "pending", scope: "notify.contact", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {} }).render(), "approval-h1");
    assert.equal(textContent(byTag(card, "pre")[0]), "Pay at <U+202E>moc.evil");
    assert.match(textContent(card), /This item contains 1 hidden character \(<U\+202E>\)/);
    assert.equal(approveButtons(card).length, 0);
    assert.match(textContent(card), /Approve is not offered because:[\s\S]*The plugin's text contains 1 hidden character \(<U\+202E>\)/);
  });

  test("hidden characters in a request item withdraw Approve too", async () => {
    const payload = { kind: "request", title: "Post", items: [{ kind: "text", label: "Text", text: `line one\rline two` }] };
    const client = { listApprovals: async () => [{ approvalId: "h2", state: "pending", scope: "approvals.request", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {} }).render(), "approval-h2");
    assert.equal(textContent(byTag(card, "pre")[0]), "line one<U+000D>line two");
    assert.equal(approveButtons(card).length, 0);
    assert.match(textContent(card), /The plugin's text contains 1 hidden character \(<U\+000D>\)/);
  });

  test("an HTTP request shows each header on one line and labels the plugin's text", async () => {
    const { shell } = await setup();
    const text = textContent(await shell.render(parseHash("#/approvals")));
    assert.match(text, /POST request to api\.example\.com, requested by plugin holiday-campaign/);
    assert.match(text, /Written by the plugin: the request/);
    assert.match(text, /Stated reason: Publish the approved holiday post\./);
    assert.ok(text.includes("opensignoff does not check marketing consent for web requests; if this sends a message to a person, check their consent yourself."), "the http card says consent is not checked (PR #175)");

    const payload = { kind: "http_send", request: { url: "https://api.example.com/x", method: "POST", headers: { "x-note": 'a\n\n{"fake":1}' }, body: '{"real":1}', purpose: "p" } };
    const client = { listApprovals: async () => [{ approvalId: "r1", state: "pending", scope: "http.write", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {} }).render(), "approval-r1");
    const header = findAll(card, (e) => e.attrs.class === "headers")[0];
    assert.equal(textContent(header), 'x-notea<U+000A><U+000A>{"fake":1}');
    assert.equal(approveButtons(card).length, 0);
    assert.match(textContent(card), /A request header contains line breaks or hidden characters/);
  });

  test("the plugin page ApprovalCard lists the messages the plugin queued, not its own update", async () => {
    const { kernel, client, shell } = await setup();
    await client.runAction("salon-walkin", "checkIn", { name: "Ana Example", phone: "5550101", service: "gel", shade: "Ruby red" });
    const contactId = (kernel.workflows[0].input as { contactId: string }).contactId;
    await client.runAction("salon-walkin", "sendAftercare", { contactId });
    const card = textContent(byId(await shell.render(parseHash("#/plugins/salon-walkin/history")), "approvals-pending-messages"));
    assert.match(card, /Text message to a contact/);
    assert.doesNotMatch(card, /Update plugin/);
  });

  test("an approval that cannot be shown does not take down the inbox and offers no Approve", async () => {
    const good = { approvalId: "ok1", state: "pending", scope: "approvals.request", plugin: { name: "promo", displayName: "Promo", version: "1.0.0" }, createdAt: "2026-12-02T10:00:00Z", payload: { kind: "request", title: "Fine", items: [] } };
    const broken = { ...good, approvalId: "bad1", scope: "notify.contact", payload: { kind: "contact_message", message: { contactId: "c", channel: "sms", body: "hi" } } };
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
    const inbox = new ApprovalInbox({ client, onChange() {} });
    const view = await inbox.render();
    const buttonsOf = (id: string) => byTag(byId(view, `approval-${id}`), "button").map((b) => b.attrs.value);
    assert.match(textContent(byId(view, "approval-bad1")), /The recipient is missing/);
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
    const installed = readExampleBundle("salon-walkin");
    const broken = { ...exampleUpgrade(installed), "schema.sql": "CREATE TABLE x (y);" };
    assert.equal(canApprove({ kind: "plugin_upgrade", installed, next: broken }), false);
    assert.equal(canApprove({ kind: "plugin_upgrade", installed, next: exampleUpgrade(installed) }), true);
    assert.equal(canApprove({ kind: "plugin_install", next: installed }), true);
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

// ---------------------------------------------------------------- issue #93

describe("page sign-off card, preview frame and Pages view (issue #93)", () => {
  const RLO = String.fromCharCode(0x202e);
  const approveButtons = (card: VNode) => byTag(card, "button").filter((b) => b.attrs.value === "approve");

  async function pageSetup(payload = examplePagePayload(), role?: "owner" | "marketer" | "staff") {
    const kernel = await createFakeKernel({ seed: false, role });
    const client = httpClient("http://kernel.test/api", kernel.fetch);
    const shell = new Shell(client, () => {}, FORMAT);
    const id = kernel.queuePage(payload);
    return { kernel, client, shell, id };
  }

  // The card as the approver sees it after pressing Open.
  async function openCard(shell: Shell, id: string, hash = "#/approvals"): Promise<VElement> {
    const listed = byId(await shell.render(parseHash(hash)), `approval-${id}`);
    await byId(listed, `open-${id}`).on.click!();
    return byId(await shell.render(parseHash(hash)), `approval-${id}`);
  }

  test("the inbox list carries a summary only; the card offers no decision until it is opened", async () => {
    const { kernel, client, shell, id } = await pageSetup();
    const [listed] = await client.listApprovals();
    assert.deepEqual(Object.keys(listed.payload).sort(), ["kind", "path", "title", "url"]);
    assert.equal(listed.payload.kind, "page_publish_summary");
    const card = byId(await shell.render(parseHash("#/approvals")), `approval-${id}`);
    assert.equal(textContent(byTag(card, "h2")[0]), "Publish the public page /holidays, requested by plugin holiday-campaign");
    assert.equal(byTag(card, "iframe").length, 0, "no page in the list");
    assert.equal(findAll(card, (e) => e.attrs.id === `decide-${id}`).length, 0, "no decision form before the page is seen");
    assert.ok(!kernel.requests.some((r) => r === `GET /api/approvals/${id}`), "the full ticket is not loaded yet");
    assertOnlyInPluginRegion(card, "Holiday nails");
  });

  test("opened, the card shows the address, the page at two widths, the diff, links, forms and images; Approve publishes it", async () => {
    const { kernel, shell, id } = await pageSetup();
    const card = await openCard(shell, id);
    assert.ok(kernel.requests.includes(`GET /api/approvals/${id}`));
    const text = textContent(card);
    assert.match(text, /https:\/\/example\.com\/holidays/);

    // The preview: two frames of the kernel's preview route, sandboxed.
    const frames = byTag(card, "iframe");
    assert.equal(frames.length, 2);
    for (const f of frames) {
      assert.equal(f.attrs.src, `/api/pages/preview/${id}`);
      assert.equal(f.attrs.sandbox, "");
    }
    assert.deepEqual(frames.map((f) => f.attrs.class), ["preview-frame desktop", "preview-frame phone"]);

    // The diff: a new page, every line added, as text.
    assert.match(text, /New page: nothing is live/);
    const added = byTag(card, "ins").map(textContent).join("");
    assert.ok(added.includes("<h1>Holiday nails</h1>"), "the HTML lines");
    assert.ok(added.includes("h1 { color: #b3261e; }"), "the CSS");
    assertOnlyInPluginRegion(card, '<a href="https://booking.example.net/salon"');

    // Links: the off-site host, mailto and tel, and the same-site link that is not a published page.
    const links = findAll(card, (e) => (e.attrs.class ?? "").includes("page-links"))[0];
    const lt = textContent(links);
    assert.match(lt, /Other websites it links to \(1\)/);
    assert.ok(lt.includes("booking.example.net"));
    assert.ok(lt.includes("Email: mailto:hello@example.com") && lt.includes("Phone: tel:+15550101"));
    const flagged = byId(card, "links-not-published");
    assert.ok(textContent(flagged).includes("/gift-cards"));
    assert.ok(!textContent(flagged).includes("/about"), "a link to a published page is not flagged");
    assert.match(lt, /Links to published pages on your site.*\/about/s);

    // Forms: fields and consent text word for word; the business identity.
    assert.ok(text.includes("Send me holiday offers by email."));
    assert.ok(text.includes("Email (email, required, fills contact email)"));
    assert.ok(text.includes("Example Salon"));
    // Images: shown from the kernel's asset route, with their hash.
    const img = byTag(card, "img").find((e) => e.attrs.src === "/api/assets/asset_banner");
    assert.ok(img, "the image is shown");
    assert.ok(text.includes("a".repeat(64)));

    // No hidden characters: Approve is offered and publishes the page.
    assert.equal(approveButtons(card).length, 1);
    await byId(card, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    assert.deepEqual(kernel.livePages.map((p) => p.path), ["/holidays"]);
  });

  test("against a live page the diff shows what is removed and what is added", async () => {
    const live = { plugin: "holiday-campaign", title: "Fall nails", description: null, fragment: "<h1>Fall nails</h1>\n<p>Book now.</p>", css: "", document: "<!doctype html>", approvalId: "apr_0000", publishedAt: "2026-11-01T10:00:00.000Z" };
    const { shell, id } = await pageSetup(examplePagePayload({ live }));
    const card = await openCard(shell, id);
    assert.match(textContent(card), /Changes against the page live at this address now/);
    assert.match(textContent(card), /published by plugin holiday-campaign/);
    const removed = byTag(card, "del").map(textContent).join("");
    assert.ok(removed.includes("<h1>Fall nails</h1>") && removed.includes("Fall nails"));
    assert.ok(byTag(card, "ins").map(textContent).join("").includes("<h1>Holiday nails</h1>"));
  });

  test("hidden characters: markers in the diff, a notice beside the frame with 'and N more', and Approve kept as the warning (a23 answered)", async () => {
    const fragment = `<h1>Holiday nails</h1>\n<p>abc${RLO}def</p>`;
    const hidden = [{ field: "html", line: 2, column: 7, marker: "<U+202E>" }];
    const { kernel, shell, id } = await pageSetup(examplePagePayload({ fragment, hidden, hiddenCount: 250 }));
    const card = await openCard(shell, id);
    // The frame still shows the exact served page.
    assert.equal(byTag(card, "iframe").length, 2);
    const notice = byId(card, `hidden-${id}`);
    const nt = textContent(notice);
    assert.match(nt, /This page contains 250 hidden characters/);
    assert.ok(nt.includes("HTML, line 2, column 7: <U+202E>"));
    assert.match(nt, /and 249 more\./);
    // The notice sits beside the frames, in the same preview block.
    const preview = findAll(card, (e) => e.attrs.class === "page-preview")[0];
    assert.ok(findAll(preview, (e) => e.attrs.id === `hidden-${id}`).length === 1);
    // The diff marks the line and shows the marker, never the raw character.
    const flaggedLine = byTag(card, "ins").find((e) => e.attrs.class === "flag");
    assert.ok(flaggedLine && textContent(flaggedLine).includes("abc<U+202E>def"));
    assert.ok(!textContent(card).includes(RLO));
    // a23 answered (2026-12-09): Approve stays by default, with the notice and markers as the warning.
    assert.equal(APPROVE_PAGE_WITH_HIDDEN_CHARACTERS, true);
    assert.equal(approveButtons(card).length, 1);
    assert.doesNotMatch(textContent(card), /Approve is not offered/);
    assert.equal(byTag(card, "button").filter((b) => b.attrs.value === "reject").length, 1);
    // The rule itself, both branches.
    const payload = kernel.approvals.find((a) => a.approvalId === id)!.payload as never;
    assert.deepEqual(pageApproveProblems(payload), []);
    assert.deepEqual(pageApproveProblems(payload, true), []);
    assert.equal(pageApproveProblems(payload, false).length, 1);
    await byId(card, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    assert.deepEqual(kernel.livePages.map((p) => p.path), ["/holidays"]);
  });

  test("a23 other branch (switch off): through the inbox option, Approve is withdrawn and a forced approve is refused", async () => {
    const fragment = `<h1>Holiday nails</h1>\n<p>abc${RLO}def</p>`;
    const { kernel, client, id } = await pageSetup(examplePagePayload({ fragment, hidden: [{ field: "html", line: 2, column: 7, marker: "<U+202E>" }] }));
    const inbox = new ApprovalInbox({ client, onChange: () => {}, format: FORMAT, approvePageWithHiddenCharacters: false });
    await byId(await inbox.render(), `open-${id}`).on.click!();
    const card = byId(await inbox.render(), `approval-${id}`);
    assert.match(textContent(byId(card, `hidden-${id}`)), /1 hidden character/);
    assert.ok(byTag(card, "ins").some((e) => e.attrs.class === "flag" && textContent(e).includes("abc<U+202E>def")));
    assert.equal(approveButtons(card).length, 0);
    assert.match(textContent(card), /Approve is not offered because:.*1 hidden character/s);
    await byId(card, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.livePages.length, 0, "a forced approve is refused in the shell");
  });

  test("an open card keeps the loaded page across renders; reopening or a failed decision loads it again", async () => {
    const { kernel, shell, id } = await pageSetup();
    const loads = () => kernel.requests.filter((r) => r === `GET /api/approvals/${id}`).length;
    const card = await openCard(shell, id);
    await shell.render(parseHash("#/approvals"));
    await shell.render(parseHash("#/approvals"));
    assert.equal(loads(), 1, "loaded once while the card stays open");
    // The ticket changes: the approve with the old digest fails, and the next render loads it again.
    const stored = kernel.approvals.find((a) => a.approvalId === id)!;
    stored.payload = { ...stored.payload, fragment: "<p>Changed</p>" };
    await byId(card, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    const again = byId(await shell.render(parseHash("#/approvals")), `approval-${id}`);
    assert.equal(loads(), 2);
    assert.ok(byTag(again, "ins").some((e) => textContent(e).includes("<p>Changed</p>")));
    // Close and reopen: loaded again.
    await byId(again, `close-${id}`).on.click!();
    await openCard(shell, id);
    assert.equal(loads(), 3);
  });

  test("hidden characters the kernel did not list are still counted; the old live page's do not block a clean page", async () => {
    const sneaky = await pageSetup(examplePagePayload({ title: `Sale ${RLO}gnp.exe` }));
    const card = await openCard(sneaky.shell, sneaky.id);
    assert.equal(approveButtons(card).length, 1, "kept, with the notice as the warning");
    assert.match(textContent(byId(card, `hidden-${sneaky.id}`)), /1 hidden character/);
    // With the switch off the same page is withdrawn (counted by the shell itself).
    assert.equal(pageApproveProblems(sneaky.kernel.approvals.find((a) => a.approvalId === sneaky.id)!.payload as never, false).length, 1);

    const live = { plugin: "holiday-campaign", title: `Old${RLO}`, description: null, fragment: `<p>old${RLO}</p>`, css: "", document: `<p>old${RLO}</p>`, approvalId: "apr_0000", publishedAt: "2026-11-01T10:00:00.000Z" };
    const clean = await pageSetup(examplePagePayload({ live }));
    const card2 = await openCard(clean.shell, clean.id);
    assert.equal(findAll(card2, (e) => e.attrs.id === `hidden-${clean.id}`).length, 0);
    assert.equal(approveButtons(card2).length, 1, "what is replaced does not withdraw Approve");
  });

  test("plugin HTML is text: no element is made from it, and the DOM gets a sandboxed frame and text nodes only", async () => {
    const fragment = '<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n<iframe src="https://evil.example"></iframe>';
    const { shell, id } = await pageSetup(examplePagePayload({ fragment }));
    const card = await openCard(shell, id);
    assert.equal(findAll(card, (e) => e.tag === "script").length, 0);
    assert.ok(byTag(card, "iframe").every((f) => f.attrs.src === `/api/pages/preview/${id}`));
    assert.ok(textContent(card).includes('<iframe src="https://evil.example"></iframe>'));
    const doc = new FakeDocument();
    const root = toDom(card, doc as unknown as Document) as unknown as FakeElement;
    assert.equal(doc.htmlWrites, 0);
    const iframes = root.findAll((e) => e.tagName === "IFRAME");
    assert.equal(iframes.length, 2);
    for (const f of iframes) {
      assert.equal(f.getAttribute("sandbox"), "");
      assert.equal(f.getAttribute("src"), `/api/pages/preview/${id}`);
    }
  });

  test("the frame node: only a preview path, sandbox fixed; h() still refuses iframe", () => {
    assert.throws(() => h("iframe", { src: "/api/pages/preview/x" }), /not allowed/);
    assert.throws(() => h("div", { sandbox: "" }), /not allowed/);
    for (const bad of ["https://evil.example/", "/api/assets/x", "/api/pages/preview/../x", "/api/pages/preview/p/x", "//evil.example/api/pages/preview/x", "/api/pages/preview/"]) {
      assert.throws(() => previewFrame(bad, "t", "c"), /only show/, bad);
    }
    // A forged node (not from previewFrame) never becomes a frame without a sandbox.
    const doc = new FakeDocument();
    const forged = { kind: "el", tag: "iframe", attrs: { src: "https://evil.example/", sandbox: "allow-scripts" }, on: {}, children: [] } as unknown as VNode;
    assert.ok(!(toDom(forged, doc as unknown as Document) instanceof FakeElement));
    const allowed = { kind: "el", tag: "iframe", attrs: { src: "/api/pages/preview/apr_1", sandbox: "allow-scripts allow-same-origin", onload: "x" }, on: {}, children: [] } as unknown as VNode;
    const el = toDom(allowed, doc as unknown as Document) as unknown as FakeElement;
    assert.equal(el.getAttribute("sandbox"), "");
    assert.equal(el.getAttribute("onload"), null);
  });

  test("a payload that cannot be shown in full offers no Approve: another preview address, an undeclared form, a missing diff", async () => {
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ["preview", { ...examplePagePayload(), preview: "/api/pages/preview/someone-else" }, /preview address is not the one for this approval/],
      ["form", { ...examplePagePayload(), forms: [{ id: "signup", declaration: null }] }, /not declared by the plugin's installed version/],
      ["live", { ...examplePagePayload(), live: { fragment: 1 } }, /diff cannot be shown/],
      ["links", { ...examplePagePayload(), links: [{ kind: "javascript", url: "javascript:x" }] }, /links are missing or not in a known shape/],
    ];
    for (const [name, payload, problem] of cases) {
      const { shell, id } = await pageSetup(payload);
      const listed = byId(await shell.render(parseHash("#/approvals")), `approval-${id}`);
      await byId(listed, `open-${id}`).on.click!();
      const card = byId(await shell.render(parseHash("#/approvals")), `approval-${id}`);
      assert.equal(approveButtons(card).length, 0, name);
      assert.match(textContent(card), problem, name);
    }
  });

  test("Approve sends the digest of the full page as shown; a page changed since is refused", async () => {
    const { kernel, shell, id } = await pageSetup();
    const card = await openCard(shell, id);
    const stored = kernel.approvals.find((a) => a.approvalId === id)!;
    stored.payload = { ...stored.payload, fragment: "<p>Something else</p>" };
    await byId(card, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    assert.equal(kernel.livePages.length, 0);
    assert.match(textContent(byId(await shell.render(parseHash("#/approvals")), `approval-${id}`)), /changed after it was shown/);
  });

  test("the Pages view lists live pages and unpublishes after a confirm step; Staff cannot", async () => {
    const { kernel, shell, id } = await pageSetup();
    await byId(await openCard(shell, id), `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    let view = await shell.render(parseHash("#/pages"));
    const row = byId(view, "page-/holidays");
    assert.ok(textContent(row).includes("https://example.com/holidays"));
    assert.ok(textContent(row).includes("Holiday nails"));
    await byId(row, "unpublish-/holidays").on.click!();
    view = await shell.render(parseHash("#/pages"));
    assert.equal(kernel.unpublished.length, 0, "nothing happens before the confirm step");
    await byId(view, "unpublish-now-/holidays").on.click!();
    assert.deepEqual(kernel.unpublished, ["/holidays"]);
    view = await shell.render(parseHash("#/pages"));
    assert.match(textContent(view), /The page \/holidays is no longer public\./);
    assert.match(textContent(view), /No page is live\./);

    const staff = await pageSetup(examplePagePayload(), "staff");
    staff.kernel.livePages.push({ path: "/x", url: "https://example.com/x", plugin: "p", title: "X", publishedAt: "2026-12-01T00:00:00.000Z", approvalId: "a", approvedBy: "u", forms: [] });
    const sv = await staff.shell.render(parseHash("#/pages"));
    assert.ok(byId(sv, "page-/x"));
    assert.equal(findAll(sv, (e) => (e.attrs.id ?? "").startsWith("unpublish-")).length, 0);
  });

  test("the Pages view lists draft previews for Owners and Marketers, read-only, each linking to its preview route; Staff gets no list", async () => {
    const { kernel, shell } = await pageSetup();
    let view = await shell.render(parseHash("#/pages"));
    assert.match(textContent(view), /Draft previews.*No draft preview is open\./s);
    const id = "0b7d6f1e-1c2a-4f3b-9d4e-5a6b7c8d9e0f";
    kernel.draftPreviews.push({ id, plugin: "pages", path: "/offers", createdBy: "u", createdAt: "2026-12-01T10:00:00.000Z", expiresAt: "2026-12-01T11:00:00.000Z", preview: `/api/pages/preview/p/${id}` });
    view = await shell.render(parseHash("#/pages"));
    const row = byId(view, `draft-preview-${id}`);
    assert.ok(textContent(row).includes("/offers"));
    assert.ok(textContent(row).includes("pages"));
    const link = byId(row, `open-preview-${id}`);
    assert.equal(link.tag, "a");
    assert.equal(link.attrs.href, `/api/pages/preview/p/${id}`);
    assert.equal(link.attrs.target, "_blank");
    assert.match(String(link.attrs.rel), /noopener/);
    assert.equal(findAll(row, (e) => e.tag === "button" || e.tag === "form").length, 0, "read-only");

    const m = await pageSetup(examplePagePayload(), "marketer");
    m.kernel.draftPreviews.push({ id, plugin: "pages", path: "/offers", createdBy: "u", createdAt: "2026-12-01T10:00:00.000Z", expiresAt: "2026-12-01T11:00:00.000Z", preview: `/api/pages/preview/p/${id}` });
    assert.ok(byId(await m.shell.render(parseHash("#/pages")), `draft-preview-${id}`));

    const staff = await pageSetup(examplePagePayload(), "staff");
    const sv = await staff.shell.render(parseHash("#/pages"));
    assert.doesNotMatch(textContent(sv), /Draft previews/);
    assert.ok(!staff.kernel.requests.some((r) => r.includes("/api/pages/previews")), "Staff never asks for the list");
  });

  test("the business identity screen saves for an Owner; other roles read it only", async () => {
    const { kernel, shell } = await pageSetup();
    let view = await shell.render(parseHash("#/settings/business"));
    await byId(view, "form-business").on.submit!({ name: "  ", address: "x" });
    view = await shell.render(parseHash("#/settings/business"));
    assert.match(textContent(view), /Fill in both the name and the address\./);
    assert.equal(kernel.identity, null);
    await byId(view, "form-business").on.submit!({ name: "Example Salon", address: "1 Example Street" });
    assert.equal(kernel.identity?.name, "Example Salon");
    view = await shell.render(parseHash("#/settings/business"));
    assert.match(textContent(view), /Saved\./);
    assert.equal(findAll(view, (e) => e.attrs.name === "name")[0].attrs.value, "Example Salon");

    const m = await pageSetup(examplePagePayload(), "marketer");
    m.kernel.identity = { name: "Example Salon", address: "1 Example Street", updatedAt: "2026-12-01T00:00:00.000Z", updatedBy: "u" };
    const mv = await m.shell.render(parseHash("#/settings/business"));
    assert.equal(findAll(mv, (e) => e.tag === "form" && e.attrs.id === "form-business").length, 0);
    assert.match(textContent(byId(mv, "business-identity")), /Example Salon.*1 Example Street/s);
  });

  // Issue #214.
  test("the email sender part of the Business screen: an Owner sets the sender and sees whether email is connected; other roles read it only", async () => {
    const { kernel, shell } = await pageSetup();
    const open = () => shell.render(parseHash("#/settings/business"));
    const value = (v: VNode, name: string) => findAll(v, (e) => e.tag === "input" && e.attrs.name === name)[0].attrs.value;
    let view = await open();
    assert.match(textContent(byId(view, "email-channel")), /^Email channel: not connected, so no email can be sent yet\./);
    assert.match(textContent(byId(view, "email-sender-missing")), /No sender address is set yet\./);

    // Without a from address nothing is asked of the kernel, and what was typed is kept.
    await byId(view, "form-email-sender").on.submit!({ fromAddress: "  ", fromName: "Nail Studio", replyTo: "" });
    view = await open();
    assert.match(textContent(byId(view, "email-sender")), /Fill in the from address\./);
    assert.equal(value(view, "fromName"), "Nail Studio");
    assert.ok(!kernel.requests.includes("POST /api/settings/email"));

    // The kernel's refusal is shown, and what was typed is kept.
    await byId(view, "form-email-sender").on.submit!({ fromAddress: "Nail Studio <hello@example.com>", fromName: "", replyTo: "" });
    view = await open();
    assert.match(textContent(byId(view, "email-sender")), /Could not save the email sender\..*fromAddress must be a plain email address/s);
    assert.equal(value(view, "fromAddress"), "Nail Studio <hello@example.com>");
    assert.equal(kernel.emailSender, null);

    await byId(view, "form-email-sender").on.submit!({ fromAddress: " hello@example.com ", fromName: "Nail Studio", replyTo: "replies@example.com" });
    assert.deepEqual([kernel.emailSender?.fromAddress, kernel.emailSender?.fromName, kernel.emailSender?.replyTo], ["hello@example.com", "Nail Studio", "replies@example.com"]);
    view = await open();
    assert.match(textContent(byId(view, "email-sender")), /Saved\./);
    assert.equal(findAll(view, (e) => e.attrs.id === "email-sender-missing").length, 0);
    assert.deepEqual([value(view, "fromAddress"), value(view, "fromName"), value(view, "replyTo")], ["hello@example.com", "Nail Studio", "replies@example.com"]);
    // The business part keeps its own message: saving the sender says nothing there.
    assert.equal(findAll(view, (e) => e.attrs.class === "notice ok" && e.attrs.role === "status").length, 1);

    // A save sends all three values, so an emptied name and reply-to address are cleared, not kept.
    await byId(view, "form-email-sender").on.submit!({ fromAddress: "hello@example.com", fromName: "", replyTo: "" });
    assert.deepEqual([kernel.emailSender?.fromAddress, kernel.emailSender?.fromName, kernel.emailSender?.replyTo], ["hello@example.com", null, null]);

    // What carries email, in plain words.
    kernel.emailCarrier = "cloudflare-email";
    assert.match(textContent(byId(await open(), "email-channel")), /^Email channel: connected\. Emails go out through Cloudflare Email Service/);
    kernel.emailCarrier = "plugin:example-mail";
    assert.match(textContent(byId(await open(), "email-channel")), /^Email channel: connected\. Emails go out through the provider plugin example-mail\.$/);
    kernel.emailCarrier = "test-email";
    assert.match(textContent(byId(await open(), "email-channel")), /^Email channel: a test channel\./);

    // Another role reads the sender and the channel, with no form.
    const m = await pageSetup(examplePagePayload(), "marketer");
    let mv = await m.shell.render(parseHash("#/settings/business"));
    assert.match(textContent(byId(mv, "email-sender-values")), /Not set yet\./);
    m.kernel.emailSender = { fromAddress: "hello@example.com", fromName: null, replyTo: null, updatedAt: "2026-12-01T00:00:00.000Z", updatedBy: "u" };
    m.kernel.emailCarrier = "cloudflare-email";
    mv = await m.shell.render(parseHash("#/settings/business"));
    assert.equal(findAll(mv, (e) => e.tag === "form").length, 0);
    assert.equal(textContent(byId(mv, "email-sender-values")), "From addresshello@example.comFrom name(none)Replies go to(the from address)");
    assert.match(textContent(byId(mv, "email-channel")), /^Email channel: connected\./);
    assert.match(textContent(byId(mv, "email-sender")), /Only an Owner can change these\./);
  });

  // Issue #164.
  test("the sending limits screen saves for an Owner and lists the changes; other roles read the limits only", async () => {
    const { kernel, shell } = await pageSetup();
    let view = await shell.render(parseHash("#/settings/sending"));
    assert.match(textContent(byId(view, "sent-today")), /Messages sent today \(UTC\): 12 of 1,000\./);
    assert.match(textContent(byId(view, "sending-changes")), /No changes yet; the defaults apply\./);
    await byId(view, "form-sending").on.submit!({ dailyMessages: "0", pendingPerPlugin: "50", campaignRecipients: "2000" });
    view = await shell.render(parseHash("#/settings/sending"));
    assert.match(textContent(view), /Messages per day must be a whole number of at least 1\./);
    assert.equal(findAll(view, (e) => e.attrs.name === "dailyMessages")[0].attrs.value, "0", "what was typed is kept");
    assert.equal(kernel.sending.dailyMessages, 1000);
    await byId(view, "form-sending").on.submit!({ dailyMessages: "1500", pendingPerPlugin: "20", campaignRecipients: "2000" });
    assert.deepEqual(kernel.sending, { campaignRecipients: 2000, dailyMessages: 1500, pendingPerPlugin: 20 });
    view = await shell.render(parseHash("#/settings/sending"));
    assert.match(textContent(view), /Saved\./);
    const changes = textContent(byId(view, "sending-changes"));
    assert.match(changes, /Messages per day raised from 1,000 to 1,500 by Owner/);
    assert.match(changes, /Waiting send requests per plugin lowered from 50 to 20 by Owner/);

    for (const role of ["marketer", "staff"] as const) {
      const m = await pageSetup(examplePagePayload(), role);
      const mv = await m.shell.render(parseHash("#/settings/sending"));
      assert.equal(findAll(mv, (e) => e.tag === "form" && e.attrs.id === "form-sending").length, 0, role);
      assert.match(textContent(byId(mv, "sending-limits")), /Messages per day.*1,000.*Waiting send requests per plugin.*50.*Recipients per campaign.*2,000/s);
    }
  });

  // Issue #158.
  test("the segments screen builds a rule clause by clause, counts it, saves it and counts it again; Staff only reads", async () => {
    const { kernel, shell } = await pageSetup();
    let view = await shell.render(parseHash("#/segments"));
    assert.match(textContent(byId(view, "segments-empty")), /No segments yet/);
    const add = async (v: Record<string, string | boolean>) => {
      await byId(view, "form-segment-clause").on.submit!({ type: "tag", op: "is", when: "ever", channel: "email", ...v });
      view = await shell.render(parseHash("#/segments"));
    };
    await add({ type: "tag", tag: "salon" });
    await add({ type: "field", field: "salon-walkin.tier", op: "is", value: "platinum" });
    assert.match(textContent(view), /"platinum" is not one of them/, "the same check as the kernel");
    await add({ type: "field", field: "salon-walkin.tier", op: "in", value: "gold, silver" });
    await add({ type: "event", source: "salon-walkin", kind: "salon.visit", when: "lastOlderThanDays", days: "30" });
    await add({ type: "consent", channel: "email" });
    assert.deepEqual(byTag(byId(view, "segment-draft"), "li").map((li) => textContent(li).replace(/Remove$/, "").trim()), [
      'has the tag "salon"',
      'Membership (Salon walk-ins) is one of "gold", "silver"',
      'has a "salon.visit" entry from salon-walkin, the latest over 30 days ago',
      "can be sent marketing email (consent, not unsubscribed, not suppressed, not on the do-not-contact list)",
    ]);
    await byId(view, "count-draft").on.click!();
    view = await shell.render(parseHash("#/segments"));
    assert.match(textContent(byId(view, "segment-draft-count")), /2 contacts in this segment now\..*2 of 3 matching contacts can get marketing email now; left out: 1 without consent\..*Example Client/s);
    await byId(view, "form-segment-save").on.submit!({ name: "" });
    view = await shell.render(parseHash("#/segments"));
    assert.match(textContent(view), /Give the segment a name\./);
    await byId(view, "form-segment-save").on.submit!({ name: "Lapsed members" });
    assert.equal(kernel.segments.length, 1);
    assert.equal(kernel.segments[0].rule.all.length, 4);
    view = await shell.render(parseHash("#/segments"));
    assert.match(textContent(view), /Saved Lapsed members\./);
    await byId(view, "count-segment-seg-1").on.click!();
    view = await shell.render(parseHash("#/segments"));
    assert.match(textContent(byId(view, "segment-count-seg-1")), /2 contacts in this segment now/);

    const s = await pageSetup(examplePagePayload(), "staff");
    s.kernel.segments.push({ id: "seg-9", name: "Everyone tagged", rule: { all: [{ type: "tag", tag: "salon" }] }, plugin: "salon-walkin" });
    const sv = await s.shell.render(parseHash("#/segments"));
    assert.match(textContent(byId(sv, "segment-seg-9")), /Everyone tagged made by the plugin salon-walkin.*has the tag "salon"/s);
    assert.equal(findAll(sv, (e) => e.attrs.id === "segment-builder" || e.attrs.id === "delete-segment-seg-9").length, 0);
    assert.match(textContent(sv), /Only an Owner or a Marketer can make segments\./);

    await byId(view, "delete-segment-seg-1").on.click!();
    view = await shell.render(parseHash("#/segments"));
    await byId(view, "delete-segment-now-seg-1").on.click!();
    assert.equal(kernel.segments.length, 0);
    assert.deepEqual(parseHash("#/segments"), { kind: "segments" });
  });

  test("an approved message waiting for the daily sending limit says when it goes, and offers no decision", async () => {
    const payload = { kind: "contact_message", message: { contactId: "c1", channel: "sms", body: "Hi" }, recipient: { contactId: "c1", name: "N", email: null, phone: "5550100000" }, purpose: { kind: "marketing" }, consent: null };
    const client = { listApprovals: async () => [{ approvalId: "w1", state: "approved", scope: "notify.contact", plugin: { name: "p", displayName: "P", version: "1.0.0" }, createdAt: "2026-12-11T10:00:00Z", decidedAt: "2026-12-11T10:01:00Z", payload, deferredUntil: "2026-12-12T00:00:00.000Z" }], kernelContract: () => CONTRACT_DIGEST } as unknown as KernelClient;
    const card = byId(await new ApprovalInbox({ client, onChange() {}, format: FORMAT }).render(), "approval-w1");
    const text = textContent(card);
    assert.match(text, /Approved, waiting to send/);
    assert.match(textContent(byId(card, "waiting-w1")), /approved, but it has not been sent yet\..*goes out after .*Nothing is lost\./s);
    assert.ok(findAll(card, (e) => e.tag === "time" && e.attrs.datetime === "2026-12-12T00:00:00.000Z").length === 1);
    assert.equal(byTag(card, "form").length, 0);
  });

  test("the upgrade card lists the live pages that place a removed form (affectedPages)", () => {
    const installed = withForms([signupForm()]);
    const view = payloadView({ kind: "plugin_upgrade", installed, next: withForms([], "1.3.0"), affectedPages: [{ path: "/holidays", forms: ["signup"] }] });
    assert.match(textContent(byId(view, "affected-pages")), /1 live page places a form this update removes:.*\/holidays \(form signup\)/s);
    const none = payloadView({ kind: "plugin_upgrade", installed, next: withForms([], "1.3.0") });
    assert.match(textContent(none), /No live page places these forms\./);
    assert.ok(payloadProblems({ kind: "plugin_upgrade", installed, next: withForms([], "1.3.0"), affectedPages: [{ path: 1 }] } as never).some((p) => /not in a known shape/.test(p)));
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
    return { kernel, client, sent, hold, redraws, page: (hash: string) => shell.render(parseHash(hash)) };
  }
  const person = (id: string, name: string | null, email: string | null, phone: string | null) => ({ id, name: name === null ? null : { kind: "untrusted_text" as const, text: name, source: "plugin" }, email, phone, updatedAt: "2026-12-11T10:00:00.000Z" });
  const pat = () => person("c-1", "Pat Example", "pat@example.com", "+12025550143");
  const agreedBy = (name: string, how = "recorded by a workspace user"): FakeConsent => ({ consent: { valid: true, basis: "express", consentId: "k1", givenAt: "2026-12-01T10:00:00.000Z", source: "core", how, confirmedAt: null, recordedBy: { userId: "u9", name } }, withdrawal: null });
  const stoppedBy = (how: string): FakeConsent => ({ consent: { valid: false, status: "withdrawn", at: "2026-12-10T09:00:00.000Z" }, withdrawal: { at: "2026-12-10T09:00:00.000Z", how, recordedBy: null } });
  const complaint = () => ({ id: "s-1", channel: "email" as const, address: "pat@example.com", reason: "complaint" as const, source: "generic", createdAt: "2026-12-09T08:00:00.000Z" });
  // The kernel's reason when a phone number is kept as typed, without a country code (consent.ts notAnAddress).
  const NO_COUNTRY = "This contact's phone number is not in full international form, and no default country is set to complete it, so there is no address to record consent to marketing text messages for.";
  const has = (n: VNode, id: string) => findAll(n, (e) => e.attrs.id === id).length > 0;
  const alert = (n: VNode) => textContent(findAll(n, (e) => e.attrs.role === "alert")[0] ?? h("p", {}, "(no error is shown)"));
  const buttons = (n: VNode) => byTag(n, "button").map(textContent);
  const refused = (code: string) => (err: unknown) => err instanceof KernelApiError && err.status === 403 && err.code === code;
  // The Contacts screen's tabs as [address, label], and the address of the open one.
  const tabs = (n: VNode) => byTag(byId(n, "contacts-tabs"), "a").map((a) => [a.attrs.href, textContent(a)]);
  const openTab = (n: VNode) => byTag(byId(n, "contacts-tabs"), "a").filter((a) => a.attrs["aria-current"] === "page" && a.attrs.class === "tab active").map((a) => a.attrs.href);
  const OWNER_TABS = [
    ["#/contacts", "People"],
    ["#/contacts/deletions", "Deletions on request"],
    ["#/contacts/do-not-contact", "Do-not-contact"],
    ["#/contacts/suppressions", "Suppression list"],
  ];

  test("the routes: each tab of Contacts and a contact's page by its id, all under Contacts in the menu", async () => {
    const uuid = "0b7d6f1e-1c2a-4f3b-9d4e-5a6b7c8d9e0f";
    assert.deepEqual(parseHash(`#/contacts/${uuid}`), { kind: "contact", id: uuid });
    assert.deepEqual(parseHash("#/contacts/demo-contact-1"), { kind: "contact", id: "demo-contact-1" });
    assert.deepEqual(parseHash("#/contacts"), { kind: "contacts", tab: "people" });
    for (const tab of ["deletions", "do-not-contact", "suppressions"]) assert.deepEqual(parseHash(`#/contacts/${tab}`), { kind: "contacts", tab });
    // People is "#/contacts" itself: the word is read as a contact's id.
    assert.deepEqual(parseHash("#/contacts/people"), { kind: "contact", id: "people" });
    for (const hash of ["#/contacts/a_b", "#/contacts/a/b", "#/contacts/suppressions/x", "#/contacts/deletions/x", `#/contacts/${"a".repeat(65)}`]) assert.equal(parseHash(hash).kind, "not-found", hash);
    const { kernel, page } = await as();
    kernel.contacts.push(pat());
    for (const hash of ["#/contacts", "#/contacts/c-1", "#/contacts/deletions", "#/contacts/do-not-contact", "#/contacts/suppressions"]) {
      const view = await page(hash);
      assert.equal(findAll(byId(view, "sidebar"), (e) => e.attrs["aria-current"] === "page").map((a) => a.attrs.href).join(), "#/contacts", hash);
      // The phone's top bar names the screen.
      assert.equal(textContent(byTag(findAll(view, (e) => e.attrs.class === "mbar-title")[0], "strong")[0]), "Contacts", hash);
    }
  });

  test("the tabs: an Owner gets four, each with its own address and the open one marked; a Marketer and Staff get People", async () => {
    const { kernel, page } = await as("owner");
    kernel.contacts.push(pat());
    for (const [hash, part] of [
      ["#/contacts", "contacts-people"],
      ["#/contacts/deletions", "contacts-deletions"],
      ["#/contacts/do-not-contact", "contacts-do-not-contact"],
      ["#/contacts/suppressions", "suppressions"],
    ]) {
      const view = await page(hash);
      assert.equal(textContent(byTag(byId(view, "contacts"), "h1")[0]), "Contacts", hash);
      assert.deepEqual(tabs(view), OWNER_TABS, hash);
      assert.deepEqual(openTab(view), [hash], hash);
      // Only the open tab's part is on the page.
      assert.deepEqual(["contacts-people", "contacts-deletions", "contacts-do-not-contact", "suppressions"].filter((id) => has(view, id)), [part], hash);
      assert.ok(!has(view, "suppressions-link"), "the tab replaces the button");
    }
    // People holds the list; the other tabs do not ask for it.
    assert.ok(has(await page("#/contacts"), "contacts-table"));
    kernel.requests.length = 0;
    for (const hash of ["#/contacts/deletions", "#/contacts/do-not-contact", "#/contacts/suppressions"]) assert.ok(!has(await page(hash), "contacts-table"), hash);
    assert.ok(!kernel.requests.some((r) => r.includes("/api/contacts")), JSON.stringify(kernel.requests));

    for (const role of ["marketer", "staff"] as const) {
      const other = await as(role);
      other.kernel.contacts.push(pat());
      other.kernel.suppressions.push(complaint());
      const people = await other.page("#/contacts");
      assert.deepEqual(tabs(people), [["#/contacts", "People"]], role);
      assert.deepEqual(openTab(people), ["#/contacts"], role);
      assert.ok(has(people, "contact-c-1"), role);
      // At an Owner's tab: who can, nothing of the list, and the kernel is not asked.
      other.kernel.requests.length = 0;
      for (const [hash, part, says] of [
        ["#/contacts/deletions", "contacts-deletions", "Only an Owner can delete a contact on request and see the deletions."],
        ["#/contacts/do-not-contact", "contacts-do-not-contact", "Only an Owner can check the do-not-contact list. A contact's own page says whether its address is on the list."],
        ["#/contacts/suppressions", "suppressions", "Only an Owner can see the suppression list, because it holds addresses. A contact's own page says whether its address is on the list."],
      ]) {
        const view = await other.page(hash);
        assert.equal(textContent(byId(view, part)), says, `${role} ${hash}`);
        assert.deepEqual(tabs(view), [["#/contacts", "People"]], `${role} ${hash}`);
        assert.deepEqual(openTab(view), [], `${role} ${hash}`);
        assert.equal(byTag(byId(view, "contacts"), "form").length + byTag(byId(view, "contacts"), "button").length, 0, `${role} ${hash}`);
        assert.ok(!textContent(view).includes("pat@example.com"), `${role} ${hash}`);
      }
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

  test("People: name, email, phone, one marketing consent label from the kernel and the date, for every role", async () => {
    for (const role of ROLES) {
      const { kernel, page } = await as(role);
      kernel.contacts.push(
        person("c-1", "Pat‮Example", "pat@example.com", "+12025550143"),
        person("c-2", null, "other@example.com", null),
        person("c-3", "Text Only", "text.only@example.com", "+12025550144"),
        person("c-4", "Asked To Stop", "stopped@example.com", null),
        person("c-5", "Mailbox Bounced", "bounced@example.com", "2025550145"),
      );
      // c-1 agreed to both. c-3 asked to stop email and agreed to text messages.
      kernel.consents.set("c-1:email", agreedBy("Owner"));
      kernel.consents.set("c-1:sms", agreedBy("Owner"));
      kernel.consents.set("c-3:email", stoppedBy("unsubscribe link"));
      kernel.consents.set("c-3:sms", agreedBy("Owner"));
      kernel.consents.set("c-4:email", stoppedBy("unsubscribe link"));
      // c-5 agreed to both, then the mailbox bounced; the number has no country code.
      kernel.consents.set("c-5:email", agreedBy("Owner"));
      kernel.consents.set("c-5:sms", agreedBy("Owner"));
      kernel.suppressions.push({ ...complaint(), reason: "hard_bounce", address: "bounced@example.com" });
      const view = await page("#/contacts");
      const table = byId(view, "contacts-table");
      assert.deepEqual(byTag(byTag(table, "thead")[0], "th").map(textContent), ["Name", "Email", "Phone", "Marketing consent", "Updated"], role);
      const row = (id: string) => byId(table, `contact-${id}`);
      const cells = (id: string) => [...byTag(row(id), "th"), ...byTag(row(id), "td")].map(textContent);
      assert.deepEqual(cells("c-2"), ["No name", "other@example.com", "", "None recorded", "Dec 11, 2026"]);
      assert.deepEqual(cells("c-3"), ["Text Only", "text.only@example.com", "+12025550144", "Text", "Dec 11, 2026"]);
      assert.deepEqual(cells("c-4").slice(3, 4), ["Withdrawn"]);
      assert.deepEqual(cells("c-5").slice(3, 4), ["None recorded"], "no channel is open (a bounced address, a number without a country code), and no stop is recorded");
      // The name is the row's heading and the link to the person's page; a hidden character is a marker.
      const name = byTag(row("c-1"), "th")[0];
      assert.equal(name.attrs.scope, "row");
      assert.equal(byId(name, "contact-open-c-1").attrs.href, "#/contacts/c-1");
      assert.ok(textContent(name).includes("U+202E") && !textContent(name).includes("‮"));
      // One label per person, as a badge: words, with the design's three looks.
      assert.deepEqual(
        findAll(table, (e) => (e.attrs.class ?? "").startsWith("badge")).map((b) => [b.attrs.class, textContent(b)]),
        [["badge tone-ok", "Email, text"], ["badge", "None recorded"], ["badge tone-ok", "Text"], ["badge tone-bad", "Withdrawn"], ["badge", "None recorded"]],
      );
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
      "Delete this contact for good? Their history, deals and consent records are removed, waiting messages to them are withdrawn, and every plugin is told to delete what it keeps. Their email and phone go on the do-not-contact list, so they never get marketing again, even if they are added back. This cannot be undone.";
    const { kernel, sent, page } = await as("owner");
    kernel.contacts.push(pat(), person("c-2", null, "other@example.com", null));
    // Nothing was deleted yet: the tab says where a deletion is made.
    let log = await page("#/contacts/deletions");
    const empty = byId(log, "contact-deletions-empty");
    assert.equal(textContent(empty), "No contact has been deletedWhen a person asks you to delete what you hold about them, open them under People and choose Delete on request. Plugins are told and must confirm.Go to People");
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
    assert.equal(textContent(byId(view, "contact")), "Contact deletedAll contactsThe contact was deleted. 2 plugins were asked to delete what they keep; Deletions on request shows who confirmed.Open Deletions on request");
    assert.equal(byId(view, "contact-deleted-log").attrs.href, "#/contacts/deletions");
    assert.ok(!has(view, "contact-delete-card") && !has(view, "contact-details"));
    log = await page("#/contacts/deletions");
    assert.ok(!has(log, "contact-deletions-empty"));
    const d = textContent(byId(byId(log, "contact-deletions-table"), "contact-deletion-deletion-1"));
    assert.match(d, /2 history entries, 0 deals, 1 consent records, 1 waiting sign-offs withdrawn/);
    assert.match(d, /keeper confirmed/);
    assert.match(d, /salon-walkin did not confirm: it was not told/);
    assert.match(textContent(byId(log, "contacts-deletions")), /^When a person asks you to delete what you hold about them, open them under People and choose Delete on request\. No personal detail is kept here\./);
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
    assert.equal(textContent(card), "Do-not-contact listHolds only fingerprints, so type an address to see whether it is on the list.Email address or phone numberCheck");
    assert.equal(byId(card, "f-dnc-address").attrs.placeholder, "name@example.com");
    assert.equal(textContent(byId(view, "dnc-about")), "An address goes on this list when its contact is deleted on request, and never gets marketing while it is listed. Removing it does not give consent: the person has to opt in again.");
    assert.match(textContent(view), /RemovalsNo address has been removed from the list\./);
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
      // The other tabs hold what only an Owner may see.
      assert.deepEqual(tabs(view), role === "owner" ? OWNER_TABS : [["#/contacts", "People"]], role);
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
        { plugin: "salon-walkin", displayName: { kind: "untrusted_text", text: "Salon walk-ins", source: "plugin" }, name: "nailShade", title: { kind: "untrusted_text", text: "Nail shade", source: "plugin" }, type: "text", value: { kind: "untrusted_data", value: "<b>coral</b>", source: "plugin" }, updatedAt: "2026-12-11T10:00:00.000Z" },
        { plugin: "salon-walkin", displayName: { kind: "untrusted_text", text: "Salon walk-ins", source: "plugin" }, name: "member", title: { kind: "untrusted_text", text: "Member", source: "plugin" }, type: "boolean", value: { kind: "untrusted_data", value: true, source: "plugin" }, updatedAt: "2026-12-11T10:00:00.000Z" },
      ],
    } as never);
    kernel.consents.set("c-1:email", agreedBy("Pat <b>Owner</b>", "recorded by a workspace user through an MCP client"));
    kernel.consents.set("c-1:sms", { consent: { valid: true, basis: "implied", consentId: "k2", givenAt: "2026-12-02T10:00:00.000Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00.000Z", recordedBy: null }, withdrawal: null });
    const view = await page("#/contacts/c-1");
    const title = textContent(byTag(byId(view, "contact"), "h1")[0]);
    assert.ok(title.includes("U+202E") && !title.includes("‮"), "a hidden character in the name is shown as a marker");
    const details = byId(view, "contact-details");
    assert.match(textContent(details), /Emailpat@example\.comPhone\+12025550143From pluginsNail shade: <b>coral<\/b> \(from Salon walk-ins\)Member: yes \(from Salon walk-ins\)Updated/);
    assert.equal(textContent(byId(details, "contact-plugin-details")), "Nail shade: <b>coral</b> (from Salon walk-ins)Member: yes (from Salon walk-ins)");
    assert.equal(byTag(details, "b").length, 0, "a plugin's value is text, never markup");

    const email = byId(view, "consent-email");
    assert.match(textContent(email), /^EmailAgreedMarketing email can go to this person\.Addresspat@example\.comRecorded byPat <b>Owner<\/b>HowThey told your team, and it was recorded through an MCP clientWhen/);
    assert.equal(byTag(email, "b").length, 0, "a person's name is text");
    assert.deepEqual(byTag(email, "time").map((t) => t.attrs.datetime), ["2026-12-01T10:00:00.000Z"]);
    const sms = byId(view, "consent-sms");
    assert.match(textContent(sms), /^Text messagesImplied consentMarketing text messages can go to this person\.Number\+12025550143Recorded byPlugin salon-walkinHowThey bought from youWhen.*Runs out/);
    assert.deepEqual(byTag(sms, "time").map((t) => t.attrs.datetime), ["2026-12-02T10:00:00.000Z", "2028-12-01T10:00:00.000Z"]);
    // A state is words beside a drawn mark, never colour alone.
    assert.deepEqual(findAll(byId(view, "contact"), (e) => (e.attrs.class ?? "").startsWith("badge")).map((b) => [b.attrs.class, textContent(b)]), [["badge state-approved", "Agreed"], ["badge state-approved", "Implied consent"]]);

    const none = await page("#/contacts/nobody");
    assert.equal(alert(none), "Could not load the contact.No such contact.");
    assert.equal(findAll(byId(none, "contact"), (e) => e.tag === "a")[0].attrs.href, "#/contacts");
  });

  test("a contact's page words every state, and says when nothing can be recorded", async () => {
    const { kernel, page } = await as("owner");
    kernel.contacts.push(person("c-1", null, "new@example.com", "2025550143"), person("c-2", "Gone Before", "gone@example.com", null));
    kernel.consents.set("c-1:email", { consent: { valid: false, status: "pending", at: "2026-12-10T09:00:00.000Z" }, withdrawal: null });
    kernel.consents.set("c-1:sms", { consent: { valid: false, status: "expired", at: "2026-11-01T00:00:00.000Z" }, withdrawal: null });
    kernel.doNotContact.add("gone@example.com");
    let view = await page("#/contacts/c-1");
    assert.equal(textContent(byTag(byId(view, "contact"), "h1")[0]), "Contact without a name");
    assert.match(textContent(byId(view, "consent-email")), /^EmailWaiting for their confirmationNo marketing email goes to this person until they press the link in the confirmation email\.Addressnew@example\.comSigned up/);
    const sms = textContent(byId(view, "consent-sms"));
    assert.match(sms, /^Text messagesImplied consent ran outNo marketing text message goes to this person\.Number2025550143Ran out/);
    // A number kept as typed, without a country code: the kernel's reason, and what puts it right.
    assert.equal(textContent(byId(view, "consent-sms-no-address")), `${NO_COUNTRY} Write the number with + and the country code under Details.`);
    assert.ok(!has(view, "consent-sms-hint"));

    view = await page("#/contacts/c-2");
    const listed = byId(view, "consent-email");
    assert.match(textContent(listed), /^EmailOn the do-not-contact listThis email address belonged to a contact who was deleted on request, so no marketing email goes to it while it is on the do-not-contact list\. An Owner can take it off that list on the Do-not-contact tab of Contacts; that gives no consent by itself\./);
    assert.deepEqual(buttons(listed), [], "nothing is recorded for an address on the do-not-contact list");
    // No phone number: nothing to agree to yet; a stop can still be recorded.
    const empty = byId(view, "consent-sms");
    assert.match(textContent(empty), /^Text messagesNone recordedNo marketing text message goes to this person\.NumberNo phone number/);
    assert.deepEqual(buttons(empty), ["They asked to stop"]);
    assert.equal(textContent(byId(view, "consent-sms-hint")), "Add a phone number under Details before you record that they agreed.");
    assert.ok(!has(view, "consent-sms-no-address"), "no number is stored, so there is none to put right");
  });

  // Issue #218 (review): "agreed" is recorded for an address a message can
  // go to. Whether the contact has one is the kernel's answer
  // (`stops.<channel>.noAddress`), never worked out by the page.
  test('"They agreed" is offered only when the kernel says the contact has an address a message can go to; the page gives the kernel\'s reason (issue #218)', async () => {
    for (const role of ["owner", "marketer"] as const) {
      const { kernel, client, sent, page } = await as(role);
      // c-1: a number in full. c-2: the number as typed, without a country code. c-3: no number.
      kernel.contacts.push(pat(), person("c-2", "Kept As Typed", "typed@example.com", "2025550144"), person("c-3", "No Number", "none@example.com", null));
      assert.deepEqual(buttons(byId(await page("#/contacts/c-1"), "consent-sms")), ["They agreed", "They asked to stop"], role);
      for (const id of ["c-2", "c-3"]) {
        const card = byId(await page(`#/contacts/${id}`), "consent-sms");
        assert.deepEqual(buttons(card), ["They asked to stop"], `${role} ${id}`);
        assert.ok(!has(card, "consent-sms-agree"), `${role} ${id}`);
        // Email has an address: nothing changes there.
        assert.deepEqual(buttons(byId(await page(`#/contacts/${id}`), "consent-email")), ["They agreed", "They asked to stop"], `${role} ${id}`);
      }
      // The kernel refuses what the page does not offer, in the same words.
      await assert.rejects(client.recordConsent("c-2", "sms", "express"), (err: unknown) => err instanceof KernelApiError && err.status === 403 && err.code === "consent.refused" && err.message === NO_COUNTRY);
      await assert.rejects(client.recordConsent("c-3", "sms", "express"), (err: unknown) => err instanceof KernelApiError && err.code === "consent.refused" && err.message === "This contact has no phone number, so consent to marketing text messages has nothing to be recorded for.");
      assert.ok(!kernel.consents.has("c-2:sms") && !kernel.consents.has("c-3:sms"), role);
      // A stop is recorded all the same.
      await byId(await page("#/contacts/c-3"), "consent-sms-stop").on.click!();
      assert.equal(sent.at(-1), '/api/contacts/c-3/consent {"channel":"sms","basis":"withdrawn"}', role);
      assert.equal(kernel.consents.get("c-3:sms")?.consent.status, "withdrawn", role);
    }
  });

  test("consent on record with no address a message can go to: the page says that no message goes, and why (issue #218)", async () => {
    const { kernel, page } = await as("staff");
    const implied: FakeConsent = { consent: { valid: true, basis: "implied", consentId: "k2", givenAt: "2026-12-01T10:00:00.000Z", source: "salon-walkin", how: "purchase", expiresAt: "2028-12-01T10:00:00.000Z", recordedBy: null }, withdrawal: null };
    kernel.contacts.push(person("c-1", "Kept As Typed", "typed@example.com", "2025550144"), person("c-2", "No Number", "none@example.com", null), person("c-3", "In Full", "full@example.com", "+12025550145"));
    for (const id of ["c-1", "c-2", "c-3"]) kernel.consents.set(`${id}:sms`, implied);
    // The number as typed: the consent is shown, and it is not said that messages can go.
    let card = byId(await page("#/contacts/c-1"), "consent-sms");
    assert.equal(textContent(byId(card, "consent-sms-line")), "No marketing text message goes to this person: there is no phone number a message can go to.");
    assert.match(textContent(card), /Recorded byPlugin salon-walkinHowThey bought from you/);
    assert.equal(textContent(byId(card, "consent-sms-no-address")), `${NO_COUNTRY} Write the number with + and the country code under Details.`);
    // No number at all.
    card = byId(await page("#/contacts/c-2"), "consent-sms");
    assert.equal(textContent(byId(card, "consent-sms-line")), "No marketing text message goes to this person: there is no phone number a message can go to.");
    assert.ok(!has(card, "consent-sms-no-address"));
    // A number in full: messages can go.
    card = byId(await page("#/contacts/c-3"), "consent-sms");
    assert.equal(textContent(byId(card, "consent-sms-line")), "Marketing text messages can go to this person.");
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

  test("a number stored without a country code, for a contact who asked to stop text messages: written another way by a Marketer or Staff it stays as stored, and the page says who can change it (issue #218)", async () => {
    for (const role of ROLES) {
      const { kernel, sent, page } = await as(role);
      kernel.contacts.push(person("c-1", "Pat Example", "pat@example.com", "2025550143"));
      kernel.consents.set("c-1:sms", stoppedBy("STOP reply"));
      const open = () => page("#/contacts/c-1");
      let view = await open();
      // The kernel's reason, and who can write the number in full, are said beside it.
      assert.equal(
        textContent(byId(view, "consent-sms-no-address")),
        role === "owner"
          ? `${NO_COUNTRY} Write the number with + and the country code under Details.`
          : `${NO_COUNTRY} This person asked to stop marketing text messages, so only an Owner can write the number with + and the country code under Details.`,
        role,
      );
      await byId(view, "contact-edit").on.click!();
      // The same digits with "+" in front: the stored number written another way.
      await byId(await open(), "form-contact-edit").on.submit!({ name: "Pat Q. Example", email: "pat@example.com", phone: "+2025550143" });
      assert.deepEqual(sent, [`/api/contacts/c-1 {"name":"Pat Q. Example","phone":"+2025550143"}`], role);
      view = await open();
      assert.ok(!has(view, "form-contact-edit"), "the save went through, so the form is closed");
      const status = byId(view, "contact-status");
      if (role === "owner") {
        assert.equal(textContent(status), "The contact was changed.");
        assert.equal(status.attrs.class, "notice ok");
        assert.equal(kernel.contacts.find((c) => c.id === "c-1")!.phone, "+2025550143");
      } else {
        assert.equal(textContent(status), "The contact was changed. The phone number stays as it is stored: this person asked to stop marketing text messages, and only an Owner can change their phone number.", role);
        assert.equal(status.attrs.class, "notice", "said plainly, not as a success");
        assert.equal(kernel.contacts.find((c) => c.id === "c-1")!.phone, "2025550143");
        assert.equal(kernel.contacts.find((c) => c.id === "c-1")!.name!.text, "Pat Q. Example", "the rest was saved");

        // The number alone: nothing is changed, and the page says why.
        await byId(view, "contact-edit").on.click!();
        await byId(await open(), "form-contact-edit").on.submit!({ name: "Pat Q. Example", email: "pat@example.com", phone: "002025550143" });
        view = await open();
        assert.equal(textContent(byId(view, "contact-status")), "Nothing was changed. The phone number stays as it is stored: this person asked to stop marketing text messages, and only an Owner can change their phone number.", role);
        assert.equal(kernel.contacts.find((c) => c.id === "c-1")!.phone, "2025550143");

        // Another number is refused.
        await byId(view, "contact-edit").on.click!();
        await byId(await open(), "form-contact-edit").on.submit!({ name: "Pat Q. Example", email: "pat@example.com", phone: "+12025550199" });
        view = await open();
        assert.equal(alert(view), "Could not change the contact.This contact asked to stop getting marketing text messages, and that is kept with the contact. Only an Owner can change their phone number. Nothing was saved.", role);
        assert.equal(kernel.contacts.find((c) => c.id === "c-1")!.phone, "2025550143");
      }
      assert.equal(kernel.consents.get("c-1:sms")!.consent.status, "withdrawn", "the stop stays with the contact");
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
    assert.match(textContent(byId(view, "consent-sms")), /None recorded/, "the other channel is untouched");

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
    let view = await page("#/contacts/c-1");
    assert.deepEqual(buttons(byId(view, "consent-sms")), ["They agreed", "They asked to stop"]);
    await byId(view, "consent-sms-agree").on.click!();
    view = await page("#/contacts/c-1");
    assert.equal(textContent(byId(view, "contact-status")), "Recorded: this person agreed to marketing text messages.");
    assert.equal(kernel.consents.get("c-1:sms")!.consent.valid, true);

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
    assert.equal(alert(view), "Could not record it.This contact withdrew consent to marketing email. Only an Owner can record that they asked for these messages again, or the contact can sign up again through a form and confirm it.");
    assert.equal(findAll(byId(view, "consent-email"), (e) => e.attrs.role === "alert").length, 1, "the refusal is in the card whose button was pressed");
    assert.equal(kernel.consents.get("c-1:email")!.consent.status, "withdrawn");
    assert.ok(!has(view, "consent-email-confirm"), "a Marketer is not asked to confirm what only an Owner may do");
  });

  test("recording what a person said: Staff records a stop only", async () => {
    const { kernel, client, page } = await as("staff");
    kernel.contacts.push(pat());
    let view = await page("#/contacts/c-1");
    for (const channel of ["email", "sms"]) {
      assert.deepEqual(buttons(byId(view, `consent-${channel}`)), ["They asked to stop"], channel);
      assert.equal(textContent(byId(view, `consent-${channel}-hint`)), "Only an Owner or a Marketer can record that a person agreed.");
    }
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
    kernel.consents.set("c-1:sms", stoppedBy("STOP reply"));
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
    await byId(await open(), "consent-sms-agree").on.click!();
    const lifting = await open();
    await byId(lifting, "consent-sms-agree-cancel").on.click!();
    await byId(await open(), "suppression-remove-s-1").on.click!();
    const removing = await open();
    await byId(removing, "suppression-remove-cancel-s-1").on.click!();
    assert.ok(has(editing, "form-contact-edit") && has(deleting, "contact-delete-now") && has(lifting, "consent-sms-agree-now") && has(removing, "suppression-remove-now-s-1"));
    assert.deepEqual(sent, []);

    // The second contact is opened and is slow to load: until it has, the
    // first contact's page is what the person sees and can press.
    const slow = hold("GET", "/api/contacts/c-2");
    const loading = page("#/contacts/c-2");
    await slow.asked;
    const presses: [VNode, string][] = [
      [plain, "consent-email-agree"],
      [plain, "consent-email-stop"],
      [plain, "contact-edit"],
      [plain, "contact-delete"],
      [plain, "suppression-remove-s-1"],
      [editing, "contact-edit-cancel"],
      [deleting, "contact-delete-now"],
      [deleting, "contact-delete-cancel"],
      [lifting, "consent-sms-agree-now"],
      [lifting, "consent-sms-agree-cancel"],
      [removing, "suppression-remove-now-s-1"],
      [removing, "suppression-remove-cancel-s-1"],
    ];
    for (const [drawn, id] of presses) await byId(drawn, id).on.click!();
    await byId(editing, "form-contact-edit").on.submit!({ name: "Typed On The Page Before", email: "before@example.com", phone: "+12025550199" });
    slow.release();
    await loading;

    assert.deepEqual(sent, [], "nothing goes to the kernel, for either contact");
    assert.deepEqual(kernel.contacts.map((c) => [c.id, c.name?.text, c.email, c.phone]), [["c-1", "Pat Example", "pat@example.com", "+12025550143"], ["c-2", "Alex Example", "alex@example.com", "+12025550144"]]);
    assert.deepEqual([...kernel.consents.keys()], ["c-1:sms"]);
    assert.equal(kernel.suppressions.length, 1);
    // The second contact's page is as the kernel has it: no form, no confirm step, no answer.
    const view = await page("#/contacts/c-2");
    assert.ok(!has(view, "form-contact-edit") && !has(view, "contact-status"));
    assert.equal(findAll(view, (e) => e.attrs.class === "confirm" || e.attrs.role === "alert" || (e.attrs.id ?? "").endsWith("-confirm")).length, 0);
    assert.deepEqual(buttons(byId(view, "contact-delete-card")), ["Delete on request"]);
    for (const channel of ["email", "sms"]) assert.deepEqual(buttons(byId(view, `consent-${channel}`)), ["They agreed", "They asked to stop"], channel);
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
      kernel.suppressions.push(complaint(), { id: "s-2", channel: "sms", address: "+12025550143", reason: "hard_bounce", source: "generic", createdAt: "2026-12-08T08:00:00.000Z" });
      const view = await page("#/contacts/c-1");
      assert.match(textContent(byId(view, "consent-email")), /^EmailAgreedOn the suppression listNo marketing email goes to this person while the email address is on the suppression list\./);
      assert.match(textContent(byId(view, "consent-email-suppression-0")), /^On the suppression list\. This person marked an earlier email as spam, so no marketing email is sent to this address\.Since [^.]*\.Only an Owner can remove an entry from the suppression list\.$/);
      // The kernel's words for a bounce already say who can remove it.
      assert.match(textContent(byId(view, "consent-sms-suppression-0")), /^On the suppression list\. Text messages to this number failed permanently, so nothing more is sent to it\. An Owner can remove it from the suppression list once the number works again\.Since [^.]*\.$/);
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
      { id: "s-2", channel: "sms", address: "+12025550150", reason: "stop", source: "example-sms", createdAt: "2026-12-08T08:00:00.000Z" },
    );
    const open = () => page("#/contacts/suppressions");
    const cards = (n: VNode) => findAll(n, (e) => e.attrs.class === "card" && (e.attrs.id ?? "").startsWith("suppression-"));
    let view = await open();
    // What the list holds, and what it does not: an unsubscribe by the link is a stop on the contact.
    assert.equal(textContent(byId(view, "suppressions-holds")), "The addresses a provider reported: a permanent bounce, a spam complaint or a STOP reply. An address on this list gets no marketing, whatever its contact agreed to; after a permanent bounce it gets nothing at all.");
    assert.equal(textContent(byId(view, "suppressions-not-unsubscribes")), "An unsubscribe by the link in an email is not on this list. It is kept with the contact as a stop: open the contact to see it, or to record that they agreed again.");
    assert.equal(textContent(byId(view, "suppressions-no-consent")), "Removing an entry gives no consent by itself: marketing goes to that person only if they agreed.");
    assert.equal(byTag(byId(view, "suppressions"), "table").length, 0, "blocks, not a table: nothing scrolls sideways on a phone");
    assert.deepEqual(cards(view).map((c) => c.attrs.id), ["suppression-s-1", "suppression-s-2", "suppression-s-3"], "the newest first");
    const first = byId(view, "suppression-s-1");
    assert.match(textContent(first), /^EmailMarked as spamAddresspat@example\.comWhyThis person marked an earlier email as spam, so no marketing email is sent to this address\.SinceDec 9, 2026[^C]*ContactPat <i>Example<\/i>Reported byA provider's signed reportRemove from the list$/);
    assert.equal(byTag(first, "a")[0].attrs.href, "#/contacts/c-1");
    assert.equal(byTag(first, "i").length, 0, "a contact's name is text");
    assert.match(textContent(byId(view, "suppression-s-2")), /^Text messagesReplied STOPAddress\+12025550150WhyThis person replied STOP, so no marketing text messages are sent to this number\.Since.*ContactNo contact has this addressReported byPlugin example-sms/);
    assert.match(textContent(byId(view, "suppression-s-3")), /^EmailBouncedAddressNot kept: its contact was deleted on request/);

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
    assert.equal(textContent(byId(view, "suppressions-empty")), "No address is on the suppression list.");
  });

  test("negative: a Marketer and Staff get no suppression list, on the screen or from the kernel", async () => {
    for (const role of ["marketer", "staff"] as const) {
      const { kernel, client, page } = await as(role);
      kernel.suppressions.push(complaint());
      const view = await page("#/contacts/suppressions");
      assert.match(textContent(byId(view, "suppressions")), /Only an Owner can see the suppression list, because it holds addresses\./);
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
    assert.match(await email("demo-contact-4"), /^EmailWaiting for their confirmation/);
    assert.match(await email("demo-contact-5"), /^EmailAgreedOn the suppression list/);
    assert.match(await email("demo-contact-6"), /^EmailNone recorded/);
    assert.equal(findAll(await shell.render(parseHash("#/contacts/suppressions")), (e) => e.attrs.class === "card" && (e.attrs.id ?? "").startsWith("suppression-")).length, 3);
    // The list's one label per person (issue #221): a channel that is open,
    // else "Withdrawn" after a stop, else "None recorded".
    const list = byId(await shell.render(parseHash("#/contacts")), "contacts-table");
    assert.deepEqual(
      byTag(byTag(list, "tbody")[0], "tr").map((tr) => [textContent(byTag(tr, "th")[0]), textContent(byTag(tr, "td")[2])]),
      [
        ["Sample Client", "Email, text"],
        ["Walk In", "Withdrawn"],
        ["Regular Guest", "Text"],
        ["New Visitor", "None recorded"],
        ["Refill Due", "Withdrawn"],
        ["Gift Card", "None recorded"],
        ["Sample Visitor", "None recorded"],
      ],
    );
  });
});

describe("uninstall and kept data (issue #166)", () => {
  const uninstall = { kind: "plugin_uninstall", fromVersion: "1.0.0", deleteData: false, keepDays: 30, installedVersion: "1.0.0", sameVersion: true, livePages: ["/offers"], pendingTickets: 2, runningWorkflows: 1, credentials: ["API_KEY"] } as const;

  test("the uninstall card lists what stops and offers Approve; a changed version or missing facts withdraw it", () => {
    assert.deepEqual(payloadProblems(uninstall), []);
    const text = textContent(payloadView(uninstall));
    assert.match(text, /2 sign-offs/);
    assert.match(text, /1 run\b/);
    assert.match(text, /\/offers/);
    assert.match(text, /API_KEY/);
    assert.match(text, /kept for 30 days/);
    assert.match(textContent(payloadView({ ...uninstall, deleteData: true })), /deleted at once/);
    assert.ok(payloadProblems({ ...uninstall, sameVersion: false, installedVersion: "1.1.0" }).some((p) => /version changed/.test(p)));
    assert.ok(payloadProblems({ kind: "plugin_uninstall", fromVersion: "1.0.0", deleteData: false, keepDays: 30 }).length > 0);
  });

  test("a reinstall over kept data offers Approve only with a choice, and not to restore data that is gone", () => {
    const next = readExampleBundle("salon-walkin");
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

  test("the Plugins screen: an Owner asks to uninstall and sees kept data; others see neither", async () => {
    const asked: [string, boolean][] = [];
    const me = { id: "u1", email: "owner@example.test", name: "Owner", role: "owner", createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false };
    const client = {
      me: async () => me,
      listPlugins: async () => [{ name: "salon-walkin", displayName: "Salon walk-ins", version: "1.0.0" }],
      listKeptData: async () => [{ name: "old-plugin", displayName: "Old", version: "2.0.0", uninstalledAt: "2026-12-01T00:00:00Z", deleteAfter: "2026-12-31T00:00:00Z", uninstalledBy: "u1" }],
      requestUninstall: async (plugin: string, deleteData: boolean) => (asked.push([plugin, deleteData]), { approvalId: "t1" }),
      deleteKeptData: async () => {},
      kernelContract: () => null,
    } as unknown as KernelClient;
    const shell = new Shell(client, () => {});
    const byId = (v: VNode, id: string) => findAll(v, (e) => e.attrs.id === id)[0];
    let view = await shell.render(parseHash("#/plugins"));
    assert.ok(byId(view, "kept-old-plugin"), "the kept data is listed");
    const open = byId(view, "uninstall-salon-walkin");
    await open.on.click!();
    view = await shell.render(parseHash("#/plugins"));
    const form = byId(view, "form-uninstall-salon-walkin");
    await form.on.submit!({ deleteData: true });
    assert.deepEqual(asked, [["salon-walkin", true]]);
    view = await shell.render(parseHash("#/plugins"));
    assert.match(textContent(view), /waiting in the approval inbox/);

    const staffClient = { ...client, me: async () => ({ ...me, role: "staff" }), listKeptData: async () => assert.fail("staff must not ask for kept data") } as unknown as KernelClient;
    const sv = await new Shell(staffClient, () => {}).render(parseHash("#/plugins"));
    assert.equal(byId(sv, "uninstall-salon-walkin"), undefined);
    assert.equal(byId(sv, "kept-old-plugin"), undefined);
  });
});

// Issue #154: the sidebar and Home.
describe("sidebar and Home (issue #154)", () => {
  const stat = (home: boolean) => ({ type: "StatCard", id: "booked", label: "<i>Booked</i> today", source: "booked", field: "n", ...(home ? { home: true } : {}) });
  const uiOf = (pages: unknown[]) => ({ contractVersion: "0.4", pages });
  const pluginUis: Record<string, unknown> = {
    "salon-walkin": uiOf([
      { id: "offers", title: "<b>Offers</b>", group: "marketing", components: [stat(true)] },
      { id: "desk", title: "Front desk", components: [stat(false)] },
    ]),
    // Not valid: shown nowhere, and it must not stop the others.
    broken: { contractVersion: "0.4", pages: "no" },
  };
  const failed = { approvalId: "a2", state: "approved", scope: "notify.contact", plugin: { name: "salon-walkin", displayName: "Salon", version: "1" }, payload: { kind: "contact_message", message: { channel: "email" } }, failure: { reason: "The partner said no." } };
  const clientFor = (role: string, over: Record<string, unknown> = {}) =>
    ({
      me: async () => ({ id: "u1", email: "o@example.test", name: "Pat", role, createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false }),
      listPlugins: async () => [
        { name: "salon-walkin", displayName: "<u>Salon</u>", version: "1.0.0" },
        { name: "broken", displayName: "Broken", version: "1.0.0" },
      ],
      getPluginUi: async (name: string) => ({ name, displayName: name, version: "1", ui: pluginUis[name] }),
      runAction: async () => ({ n: 7 }),
      listApprovals: async (f: { state?: string }) => (f.state === "pending" ? [{ approvalId: "a1" }] : f.state === "approved" ? [failed, { approvalId: "a3", state: "approved", plugin: failed.plugin, payload: failed.payload }] : []),
      getSendingLimits: async () => ({ settings: { campaignRecipients: 2000, dailyMessages: 1000, pendingPerPlugin: 50 }, sentToday: 3 }),
      ...over,
    }) as unknown as KernelClient;
  const links = (n: VNode) => findAll(n, (e) => e.tag === "a").map((a) => a.attrs.href);

  test("fixed sections by role; a group appears only when a plugin fills it, with the plugin text as text", async () => {
    const owner = await new Shell(clientFor("owner"), () => {}).render(parseHash("#/"));
    const bar = byId(owner, "sidebar");
    // Issue #210: Settings is one entry; the four settings pages are tabs to each other.
    for (const href of ["#/", "#/approvals", "#/contacts", "#/pages", "#/plugins", "#/settings/business"]) assert.ok(links(bar).includes(href), href);
    assert.equal(byId(bar, "nav-settings").attrs.href, "#/settings/business");
    const ownerTabs = byId(await new Shell(clientFor("owner"), () => {}).render(parseHash("#/team")), "settings-tabs");
    assert.deepEqual(links(ownerTabs), ["#/settings/business", "#/settings/sending", "#/team", "#/tokens"]);
    assert.equal(findAll(ownerTabs, (e) => e.attrs["aria-current"] === "page").map((a) => a.attrs.href).join(), "#/team");
    assert.equal(findAll(owner, (e) => e.attrs.id === "settings-tabs").length, 0, "no settings tabs on Home");
    assert.ok(byId(bar, "nav-group-marketing"), "the group a plugin filled");
    for (const g of ["automations", "sales", "library", "analytics"]) assert.equal(findAll(bar, (e) => e.attrs.id === `nav-group-${g}`).length, 0, `${g} stays hidden`);
    // The title and the plugin name are text, with a marker that they come from the plugin.
    const entry = byId(bar, "nav-group-marketing");
    assert.equal(textContent(byTag(entry, "a")[0]), "<b>Offers</b>");
    assert.match(textContent(entry), /plugin: <u>Salon<\/u>/);
    assert.equal(findAll(entry, (e) => e.tag === "b" || e.tag === "u").length, 0);
    assert.equal(byTag(entry, "a")[0].attrs.href, "#/plugins/salon-walkin/offers");

    const marketer = byId(await new Shell(clientFor("marketer"), () => {}).render(parseHash("#/")), "sidebar");
    assert.ok(links(marketer).includes("#/settings/sending"));
    for (const href of ["#/team", "#/tokens", "#/settings/business"]) assert.ok(!links(marketer).includes(href), href);
    assert.deepEqual(links(byId(await new Shell(clientFor("marketer"), () => {}).render(parseHash("#/settings/sending")), "settings-tabs")), ["#/settings/sending"]);
    const staff = byId(await new Shell(clientFor("staff"), () => {}).render(parseHash("#/")), "sidebar");
    assert.equal(findAll(staff, (e) => e.attrs.id === "nav-settings").length, 0, "no Settings group for Staff");
    assert.ok(links(staff).includes("#/approvals") && links(staff).includes("#/contacts"));
  });

  test("the sidebar still shows the fixed sections when plugins cannot be read, and marks the open page", async () => {
    const bar = byId(await new Shell(clientFor("owner", { listPlugins: async () => assert.fail("down") }), () => {}).render(parseHash("#/contacts")), "sidebar");
    assert.ok(links(bar).includes("#/contacts"));
    assert.equal(findAll(bar, (e) => e.attrs["aria-current"] === "page").map((a) => a.attrs.href).join(), "#/contacts");
    assert.equal(findAll(bar, (e) => /^nav-group-/.test(e.attrs.id ?? "")).length, 0);
  });

  test("Home: kernel cards, then the plugin's card inside the plugin frame", async () => {
    const home = await new Shell(clientFor("owner"), () => {}, FORMAT).render(parseHash("#/"));
    assert.equal(textContent(byId(home, "home-waiting")), "Waiting for a decision1Open the approval inbox");
    assert.match(textContent(byId(home, "home-sends")), /Messages sent today3 of 1,000/);
    assert.match(textContent(byId(home, "home-failures")), /Approved, but failed1.*The partner said no\./);
    const card = byId(home, "home-card-salon-walkin-booked");
    assert.match(textContent(card), /Written by the plugin: <u>Salon<\/u>, a card on Home/);
    assert.match(textContent(card), /<i>Booked<\/i> today7/);
    assert.equal(findAll(card, (e) => e.tag === "i").length, 0);
    assert.equal(findAll(home, (e) => /^home-card-/.test(e.attrs.id ?? "")).length, 1, "only the card marked home, only from a valid ui.json");
    // The installed plugins moved to #/plugins.
    assert.equal(parseHash("#/plugins").kind, "plugins");
  });

  test("a card that fails shows its error and the other cards still show", async () => {
    const home = await new Shell(clientFor("staff", { runAction: async () => assert.fail("no data"), getSendingLimits: async () => assert.fail("no limits") }), () => {}, FORMAT).render(parseHash("#/"));
    assert.match(textContent(byId(home, "home-sends")), /Could not load the sending limits/);
    assert.match(textContent(byId(home, "home-card-salon-walkin-booked")), /Could not load this card/);
    assert.match(textContent(byId(home, "home-waiting")), /1/);
  });

  test("Segments for every role; the kernel's Automations only for Owner and Marketer; the plugin group is Workflows", async () => {
    for (const [role, auto] of [["owner", true], ["marketer", true], ["staff", false]] as const) {
      const bar = byId(await new Shell(clientFor(role), () => {}).render(parseHash("#/")), "sidebar");
      assert.ok(links(bar).includes("#/segments"), `${role} sees Segments`);
      assert.equal(links(bar).includes("#/automations"), auto, `${role} Automations`);
      assert.equal(links(bar).includes("#/campaigns"), auto, `${role} Campaigns`);
    }
    const ui = { contractVersion: "0.4", pages: [{ id: "flows", title: "Flows", group: "workflows", components: [stat(false)] }] };
    const bar = byId(await new Shell(clientFor("owner", { getPluginUi: async (name: string) => ({ name, displayName: name, version: "1", ui }) }), () => {}).render(parseHash("#/")), "sidebar");
    assert.match(textContent(byId(bar, "nav-group-workflows")), /^Workflows/);
    assert.equal(parseHash("#/automations").kind, "automations");
    const index = await new Shell(clientFor("owner"), () => {}).render(parseHash("#/automations"));
    assert.ok(links(byId(index, "automations-index")).includes("#/automations/salon-walkin"));
  });

  test("a plugin card that does not answer in time shows the error box and the rest of Home still shows", async () => {
    const view = new HomeView({ client: clientFor("owner", { runAction: () => new Promise(() => {}) }), cardTimeoutMs: 20 });
    const me = { id: "u1", role: "owner" } as never;
    const card = { plugin: "salon-walkin", pluginName: "Salon", def: { type: "StatCard", id: "booked", label: "Booked", source: "booked", field: "n", home: true } } as never;
    const home = await view.render(me, [card]);
    assert.match(textContent(byId(home, "home-card-salon-walkin-booked")), /Could not load this card.*did not answer/);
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
    assert.match(css, /^\.table-card tbody th, \.table-card tbody td:first-child \{ font-weight: 500; \}/m);
    assert.match(css, /^\.table-card tbody th > a \{ color: var\(--fg\); text-decoration: none; \}/m);
    assert.match(css, /^\.table-card tbody th > a:hover, \.table-card tbody th > a:focus-visible \{ text-decoration: underline; \}/m);
    // The search box with "Add a contact" beside it: the button goes under
    // the box when the two do not fit in one line, as on a phone.
    assert.match(css, /^\.searchbar \{ display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px;/m);
    assert.match(css, /^\.searchbar > form \{ flex: 0 1 420px; margin: 0; \}/m);
    // System fonts and the shell's own icon files only.
    assert.doesNotMatch(css, /@import|@font-face|https?:|data:/);
  });

  test("the menu: business areas that fold, one open, with the open page's area open (issue #210)", async () => {
    const page = await new Shell(clientFor("owner", { getBusinessIdentity: async () => ({ name: "<b>Nail</b> Studio", address: "1 Example Street" }) }), () => {}).render(parseHash("#/contacts"));
    const bar = byId(page, "sidebar");
    assert.equal(bar.tag, "nav");
    // The business name is text, over the word opensignoff.
    assert.match(textContent(bar), /^<b>Nail<\/b> Studioopensignoff/);
    assert.equal(findAll(bar, (e) => e.tag === "b").length, 0);
    const heads = findAll(bar, (e) => e.tag === "button" && /\bgh\b/.test(e.attrs.class ?? ""));
    assert.deepEqual(heads.map((b) => textContent(b)), ["Marketing", "Sales", "Ads", "Analytics", "SEO and GEO"]);
    for (const b of heads) {
      assert.equal(b.attrs.type, "button");
      const list = byId(bar, b.attrs["aria-controls"]);
      // aria-expanded and the list's hidden attribute always agree.
      assert.equal(b.attrs["aria-expanded"], list.attrs.hidden === undefined ? "true" : "false", textContent(b));
    }
    assert.deepEqual(heads.filter((b) => b.attrs["aria-expanded"] === "true").map((b) => textContent(b)), ["Sales"], "only the open page's area is open");
    // Existing screens sit where the design puts them.
    assert.deepEqual(links(byId(bar, "nav-area-marketing")), ["#/campaigns", "#/automations", "#/segments", "#/store/template", "#/store/form", "#/store", "#/pages", "#/plugins/salon-walkin/offers"]);
    assert.deepEqual(links(byId(bar, "nav-area-sales")), ["#/sales/pipeline", "#/sales/deals", "#/contacts"]);
    assert.deepEqual(links(byId(bar, "nav-area-ads")), ["#/ads/campaigns", "#/ads/audiences", "#/ads/creatives", "#/ads/spend"]);
    assert.equal(links(byId(bar, "nav-area-analytics")).length, 4);
    assert.equal(links(byId(bar, "nav-area-seo")).length, 5);
    assert.match(textContent(byId(bar, "nav-area-sales")), /Pipelinesoon/);
    // The signed-in person and Sign out are the foot of the menu.
    assert.ok(byId(bar, "session") && byId(bar, "sign-out"));
    // The area's name stands above the page.
    assert.equal(findAll(page, (e) => /\bcrumb\b/.test(e.attrs.class ?? "")).map(textContent).join(), "Sales");
    // Staff: no Campaigns or Automations in Marketing, as before.
    const staff = byId(await new Shell(clientFor("staff"), () => {}).render(parseHash("#/")), "sidebar");
    assert.deepEqual(links(byId(staff, "nav-area-marketing")).slice(0, 2), ["#/segments", "#/store/template"]);
  });

  test("the menu shows how many approvals wait, and no number when that cannot be read (issue #210)", async () => {
    const page = await new Shell(clientFor("owner"), () => {}).render(parseHash("#/plugins"));
    const item = findAll(byId(page, "sidebar"), (e) => e.attrs.href === "#/approvals")[0];
    assert.equal(textContent(item), "Approvals1");
    const down = await new Shell(clientFor("owner", { listApprovals: async () => assert.fail("down") }), () => {}).render(parseHash("#/plugins"));
    assert.equal(textContent(findAll(byId(down, "sidebar"), (e) => e.attrs.href === "#/approvals")[0]), "Approvals");
    assert.match(textContent(byId(down, "sidebar")), /^opensignoff/, "no business name: the wordmark alone");
  });

  test("the phone's top bar: a menu button with aria-expanded and aria-controls, the page's name, a closed dimmed area (issue #210)", async () => {
    const page = await new Shell(clientFor("owner"), () => {}).render(parseHash("#/segments"));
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
    assert.match(textContent(bar), /^Segmentsopensignoff/);
    assert.ok(links(bar).includes("#/approvals"));
    // Icons are empty spans the stylesheet paints; there is no svg in the tree.
    assert.equal(findAll(page, (e) => e.tag === "svg").length, 0);
    assert.ok(findAll(page, (e) => e.tag === "span" && /^ic ic-/.test(e.attrs.class ?? "")).every((e) => e.attrs["aria-hidden"] === "true" && e.children.length === 0));
  });

  test("a screen that does not exist yet is fixed text and asks the kernel for nothing more (issue #210)", async () => {
    assert.deepEqual(parseHash("#/sales/pipeline"), { kind: "soon", area: "sales", id: "pipeline" });
    assert.deepEqual(parseHash("#/seo/ai-visibility"), { kind: "soon", area: "seo", id: "ai-visibility" });
    for (const hash of ["#/sales/contacts", "#/sales/nope", "#/marketing/campaigns", "#/ads", "#/ads/spend/x"]) assert.equal(parseHash(hash).kind, "not-found", hash);
    const calls: string[] = [];
    const base = clientFor("owner") as unknown as Record<string, (...a: unknown[]) => unknown>;
    const client = new Proxy(base, { get: (t, k: string) => (typeof t[k] === "function" ? (...a: unknown[]) => (calls.push(k), t[k](...a)) : t[k]) }) as unknown as KernelClient;
    const shell = new Shell(client, () => {});
    await shell.render(parseHash("#/segments"));
    const before = [...new Set(calls)].sort();
    calls.length = 0;
    const page = await shell.render(parseHash("#/ads/spend"));
    assert.deepEqual([...new Set(calls)].sort().filter((c) => !before.includes(c)), [], "nothing beyond what the frame asks on any page");
    const view = byId(page, "soon-ads-spend");
    assert.match(textContent(view), /^SpendNot installed yetArrives as a pluginWhat was spent, where, against the budgets you approved\.What will live here:/);
    const fold = findAll(view, (e) => e.tag === "button")[0];
    assert.equal(fold.attrs["aria-expanded"], "false");
    assert.equal(byId(view, fold.attrs["aria-controls"]).attrs.hidden, "");
    assert.match(textContent(byId(view, fold.attrs["aria-controls"])), /Only an Owner can approve it\..*under Ads, marked with the plugin's name\./);
    assert.deepEqual(links(view), ["#/ads/campaigns", "#/ads/audiences", "#/ads/creatives"]);
    assert.equal(findAll(byId(page, "sidebar"), (e) => e.attrs["aria-current"] === "page").map((a) => a.attrs.href).join(), "#/ads/spend");
  });

  test("Home lists what waits by the kernel's own headline; every table gets a frame that scrolls (issue #210)", async () => {
    const pending = { approvalId: "a1", state: "pending", createdAt: "2026-12-02T10:00:00Z", scope: "notify.contact", plugin: failed.plugin, payload: failed.payload };
    const home = await new Shell(clientFor("owner", { listApprovals: async (f: { state?: string }) => (f.state === "pending" ? [pending, { approvalId: "bad" }] : []) }), () => {}, FORMAT).render(parseHash("#/"));
    assert.equal(textContent(byId(home, "home-waiting")), "Waiting for a decision2Open the approval inbox");
    const rows = findAll(byId(home, "home-waiting-list"), (e) => e.tag === "a");
    assert.ok(rows.length >= 1 && rows.every((a) => a.attrs.href === "#/approvals"), "rows only lead to the inbox");
    assert.match(textContent(rows[0]), /^Email to a contact, requested by plugin salon-walkinRequested /);
    assert.equal(findAll(byId(home, "home-waiting-list"), (e) => e.tag === "button" || e.tag === "form").length, 0, "nothing is decided on Home");
    const table = h("table", { class: "table", id: "t" }, h("tbody", {}, h("tr", {}, h("td", {}, "x"))));
    const framed = frameTables(h("section", {}, h("h1", {}, "T"), table));
    const card = findAll(framed, (e) => e.attrs.class === "table-card");
    assert.equal(card.length, 1);
    assert.equal((card[0].children[0] as { attrs: Record<string, string> }).attrs.id, "t");
  });

  test("the campaign list is a table: the state as a badge, Stop in the row's first cell for a sending campaign only (issue #210)", async () => {
    const wrap = (text: string) => ({ kind: "untrusted_text", text, source: "user" });
    const campaign = (campaignId: string, state: string, counts: Record<string, number>) => ({
      campaignId, approvalId: "ap-" + campaignId, name: wrap("Name " + campaignId), channel: "email", message: { body: wrap("Hello") }, openTracking: { on: false, active: false },
      state, reason: null, createdBy: "user_owner", createdAt: "2026-12-02T10:00:00Z", approvedBy: "user_owner", approvedAt: "2026-12-02T11:00:00Z", stoppedBy: null, finishedAt: null, waitingUntil: null,
      counts: { queued: 0, sending: 0, sent: 0, skipped: 0, failed: 0, unknown: 0, cancelled: 0, total: 0, ...counts },
    });
    const stopped: string[] = [];
    const list = [campaign("c1", "sending", { sent: 3, queued: 2, total: 5 }), campaign("c2", "stopped", { sent: 1, cancelled: 4, total: 5 })];
    const client = clientFor("owner", { listCampaigns: async () => list, listSegments: async () => ({ segments: [] }), stopCampaign: async (id: string) => void stopped.push(id) });
    const page = await new Shell(client, () => {}, FORMAT).render(parseHash("#/campaigns"));
    assert.equal(findAll(byId(page, "campaigns-table"), (e) => e.tag === "tr").length, 3, "a header and two campaigns");
    assert.equal(findAll(page, (e) => e.attrs.id === "campaigns-empty").length, 0);
    const cells = (id: string) => (byId(page, "campaign-" + id).children as VElement[]).filter((e) => e.kind === "el");
    const [head, state] = cells("c1");
    assert.equal(byId(page, "campaign-c1").tag, "tr");
    assert.equal(head.tag, "th");
    const stop = findAll(head, (e) => e.attrs.id === "campaign-stop-c1");
    assert.equal(stop.length, 1, "Stop sits in the row's first cell, in view on a phone");
    assert.equal(findAll(page, (e) => typeof e.attrs.id === "string" && e.attrs.id.startsWith("campaign-stop-")).length, 1, "only the sending campaign can be stopped");
    assert.equal(findAll(byId(page, "campaign-c2"), (e) => e.tag === "form" || e.tag === "button").length, 0);
    assert.equal(textContent(findAll(state, (e) => e.attrs.class?.split(" ").includes("badge") === true)[0]), "Sending");
    assert.equal(textContent(findAll(cells("c2")[1], (e) => e.attrs.class?.split(" ").includes("badge") === true)[0]), "Stopped");
    assert.match(textContent(byId(page, "campaign-state-c1")), /^3 sent.*\(of 5\)\.$/);
    assert.match(textContent(byId(page, "campaign-state-c2")), /^1 sent, 4 not sent \(of 5\)\.$/);
    await stop[0].on.submit!({});
    assert.deepEqual(stopped, ["c1"], "its submit asks the kernel to stop that campaign");

    const none = await new Shell(clientFor("owner", { listCampaigns: async () => [], listSegments: async () => ({ segments: [] }) }), () => {}, FORMAT).render(parseHash("#/campaigns"));
    assert.equal(textContent(byId(none, "campaigns-empty")).length > 0, true);
    assert.equal(findAll(none, (e) => e.attrs.id === "campaigns-table").length, 0);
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
    for (const kind of ["team", "tokens", "pages", "sign-in", "setup", "invite"]) assert.deepEqual(parseHash(`#/${kind}`), { kind });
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
    for (const hash of ["#/", "#/approvals", "#/plugins/salon-walkin", "#/team", "#/tokens"]) {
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
    const page = await shell.render(parseHash("#/approvals"));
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
    const row = findAll(byId(page, "tokens"), (e) => e.tag === "tr" && (e.attrs.id ?? "").startsWith("token-"))[0];
    assert.equal(byTag(row, "time").length, 1);
    assert.match(textContent(row), /Never.*Active/);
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
    // Diff lines stack one per row and grow to their full width.
    const css = readdirSync(join(root, "dist/_astro")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(root, "dist/_astro", f), "utf8")).join(" ");
    for (const tag of ["ins", "del"]) {
      const rule = css.match(new RegExp(String.raw`pre\.diff ${tag}\s*\{([^}]*)\}`))?.[1] ?? "";
      assert.match(rule, /display:\s*block/, tag);
      assert.match(rule, /min-width:\s*max-content/, tag);
      assert.doesNotMatch(rule, /inline-block/, tag);
    }
    const js = readdirSync(join(root, "dist/_astro")).filter((f) => f.endsWith(".js"));
    assert.ok(js.length >= 1);
    for (const f of js) assert.doesNotMatch(readFileSync(join(root, "dist/_astro", f), "utf8"), /innerHTML|insertAdjacentHTML|document\.write/);
    // The exact policy: adding 'unsafe-inline', 'unsafe-eval' or a scheme
    // source such as https: must fail this test.
    const csp = readFileSync(join(root, "dist/_headers"), "utf8").match(/^\s*Content-Security-Policy: (.*)$/m)?.[1]?.trim();
    assert.equal(csp, CSP);
  });

  test("the Worker serves the shell through its assets binding", async () => {
    assert.ok(existsSync(join(root, "dist/index.html")), "run the build first");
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

describe("what the shell says after asking for a campaign or an automation (issue #213)", () => {
  const me = { id: "u1", email: "ana@example.test", name: "Ana", role: "marketer" } as never;
  test("both messages say an Owner or a Marketer approves it, and never that someone else must", async () => {
    const { CampaignsView } = await import("../src/shell/campaigns-view.ts");
    const { AutomationsView } = await import("../src/shell/automations-view.ts");
    const camp = new CampaignsView({
      client: {
        listCampaigns: async () => [],
        listSegments: async () => ({ segments: [] }),
        createCampaign: async () => ({ campaignId: "c1", recipients: 3, ticket: { status: "pending_approval", approvalId: "t1" } }),
      } as unknown as KernelClient,
      onChange() {},
    });
    await camp.create({ name: "Winter", segmentId: "s1", channel: "email", body: "Hello" });
    const campText = textContent(await camp.render(me));
    assert.match(campText, /Asked\. 3 recipients are on its list; it waits for sign-off in the inbox \(t1\)\. An Owner or a Marketer approves it\./);
    const auto = new AutomationsView({
      client: {
        listAutomations: async () => [{ name: "followUp", title: "Follow up", description: "d", workflow: "aftercare", trigger: { action: "checkIn" }, steps: [], messages: [], current: null, pendingApprovalId: "t2" }],
        requestAutomation: async () => ({ approvalId: "t2" }),
      } as unknown as KernelClient,
      onChange() {},
    });
    await auto.request("salon-walkin", "followUp", { dailyCap: "5", endsAt: "2099-01-01" });
    const autoText = textContent(await auto.render(me, "salon-walkin"));
    assert.match(autoText, /Asked\. It waits for sign-off in the inbox \(t2\); an Owner or a Marketer approves it\./);
    for (const text of [campText, autoText]) assert.doesNotMatch(text, /someone else must approve/i);
  });
});
